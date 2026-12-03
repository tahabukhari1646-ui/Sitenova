// Stage 19.2: uptime monitoring end to end, against a fake website on this
// computer -- checks, incidents, alerts, notifications and email intents.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { prisma } from "../../src/config/prisma";
import { monitorService } from "../../src/modules/monitor/service";
import { runMonitoringCycle } from "../../src/modules/monitor/worker";
import { createUser, createWebsite, disconnectDatabase, HOUR } from "../helpers/factories";
import { startFakeWebsite, UNREACHABLE_URL, type FakeWebsite } from "../helpers/fake-website";
import { startTestServer, tokenFor, type TestServer } from "../helpers/http";
import { assertNoExternalRequests, withEnv } from "../helpers/safety";

describe("uptime monitoring", () => {
  let api: TestServer;
  let site: FakeWebsite;
  let userId: string;
  let token: string;

  before(async () => {
    api = await startTestServer();
    site = await startFakeWebsite();
    // Email on, so each alert should also produce one email intent.
    const user = await prisma.user.update({
      where: { id: (await createUser("uptime")).id },
      data: { emailNotificationsEnabled: true },
    });
    userId = user.id;
    token = tokenFor(user);
  });
  after(async () => {
    await site.close();
    await api.close();
    await disconnectDatabase();
  });

  // One real check of `url` (fetch + the same save transaction the
  // scheduler uses).
  async function check(websiteId: string, url: string) {
    return monitorService.saveCheckResult(await monitorService.checkWebsite(websiteId, url));
  }
  const snapshot = async (websiteId: string) => ({
    website: await prisma.website.findUniqueOrThrow({ where: { id: websiteId } }),
    incidents: await prisma.incident.findMany({ where: { websiteId }, orderBy: { startedAt: "asc" } }),
    alerts: await prisma.alert.findMany({ where: { websiteId }, orderBy: { createdAt: "asc" } }),
    notifications: await prisma.notification.count({ where: { alert: { websiteId } } }),
    emails: await prisma.emailDelivery.count({ where: { alert: { websiteId } } }),
  });

  it("a healthy site is checked for real and reported UP", async () => {
    const websiteId = (await createWebsite(userId, { url: site.url })).id;
    const before = site.requestCount();
    const saved = await check(websiteId, site.url);
    assert.equal(site.requestCount() - before, 1, "the fake site was actually contacted");
    assert.equal(saved.success, true);
    assert.equal(saved.statusCode, 200);

    const latest = await api.request("GET", `/websites/${websiteId}/latest`, { token });
    assert.equal(latest.status, 200);
    assert.equal(latest.json.status, "UP");
    assert.equal(latest.json.check.id, saved.id);
  });

  it("full outage cycle: 1 failure -> nothing, 2 -> incident + alert + notification + email, recovery -> resolved", async () => {
    const websiteId = (await createWebsite(userId, { url: UNREACHABLE_URL })).id;

    const first = await check(websiteId, UNREACHABLE_URL);
    let state = await snapshot(websiteId);
    assert.equal(first.success, false);
    assert.equal(first.statusCode, null);
    assert.equal(state.website.consecutiveFailures, 1);
    assert.equal(state.incidents.length, 0, "one failure is not yet an incident");
    assert.equal((await api.request("GET", `/websites/${websiteId}/latest`, { token })).json.status, "UNKNOWN");

    await check(websiteId, UNREACHABLE_URL);
    state = await snapshot(websiteId);
    assert.equal(state.incidents.length, 1);
    assert.equal(state.incidents[0].status, "OPEN");
    assert.equal(state.incidents[0].startedAt.getTime(), first.checkedAt.getTime(), "dated from the first failure");
    assert.deepEqual(state.alerts.map((a) => [a.type, a.severity, a.source]), [["INCIDENT_OPENED", "ERROR", "UPTIME"]]);
    assert.equal(state.notifications, 1);
    assert.equal(state.emails, 1);
    assert.equal((await api.request("GET", `/websites/${websiteId}/latest`, { token })).json.status, "DOWN");

    await check(websiteId, UNREACHABLE_URL);
    state = await snapshot(websiteId);
    assert.equal(state.incidents.length, 1, "a third failure does not open a second incident");
    assert.equal(state.alerts.length, 1);

    const recovered = await check(websiteId, site.url);
    state = await snapshot(websiteId);
    assert.equal(state.website.consecutiveFailures, 0);
    assert.equal(state.incidents[0].status, "RESOLVED");
    assert.equal(state.incidents[0].resolvedAt?.getTime(), recovered.checkedAt.getTime());
    assert.deepEqual(state.alerts.map((a) => [a.type, a.severity]), [["INCIDENT_OPENED", "ERROR"], ["INCIDENT_RESOLVED", "INFO"]]);
    assert.equal(state.notifications, 2);
    assert.equal(state.emails, 2);
  });

  // Stage 20.2: a 5xx answer means the server is failing -> counts as DOWN.
  it("a 500 server error is a failed check, and its status code is recorded", async () => {
    const websiteId = (await createWebsite(userId, { url: site.url })).id;
    site.respondWith(500);
    try {
      const saved = await check(websiteId, site.url);
      assert.equal(saved.success, false);
      assert.equal(saved.statusCode, 500);
      assert.equal((await snapshot(websiteId)).website.consecutiveFailures, 1);
    } finally {
      site.respondWith(200);
    }
  });

  it("server errors open an incident + alert, and a 200 resolves it", async () => {
    const websiteId = (await createWebsite(userId, { url: site.url })).id;
    try {
      site.respondWith(503);
      await check(websiteId, site.url);
      site.respondWith(502);
      await check(websiteId, site.url);
      let state = await snapshot(websiteId);
      assert.equal(state.incidents.length, 1);
      assert.equal(state.incidents[0].status, "OPEN");
      assert.deepEqual(state.alerts.map((a) => a.type), ["INCIDENT_OPENED"]);
      assert.equal(state.notifications, 1);
      assert.equal(state.emails, 1);
      const latest = await api.request("GET", `/websites/${websiteId}/latest`, { token });
      assert.equal(latest.json.status, "DOWN");
      assert.equal(latest.json.check.statusCode, 502);

      site.respondWith(200);
      await check(websiteId, site.url);
      state = await snapshot(websiteId);
      assert.equal(state.incidents[0].status, "RESOLVED");
      assert.deepEqual(state.alerts.map((a) => a.type), ["INCIDENT_OPENED", "INCIDENT_RESOLVED"]);
    } finally {
      site.respondWith(200);
    }
  });

  it("4xx answers (404, 401, 403, 429) still count as UP -- no incident", async () => {
    const websiteId = (await createWebsite(userId, { url: site.url })).id;
    try {
      for (const code of [404, 401, 403, 429]) {
        site.respondWith(code);
        const saved = await check(websiteId, site.url);
        assert.equal(saved.success, true, String(code));
        assert.equal(saved.statusCode, code);
      }
      const state = await snapshot(websiteId);
      assert.equal(state.website.consecutiveFailures, 0);
      assert.equal(state.incidents.length, 0);
      assert.equal(state.alerts.length, 0);
    } finally {
      site.respondWith(200);
    }
  });

  it("a failed save rolls back completely -- no half-written check, incident or alert", async () => {
    const websiteId = (await createWebsite(userId, { url: UNREACHABLE_URL })).id;
    await check(websiteId, UNREACHABLE_URL);
    // The second failure would save a check, bump the counter, open an
    // incident and then create an alert -- make that LAST write fail.
    const original = prisma.$transaction.bind(prisma);
    (prisma as any).$transaction = (fn: (tx: any) => Promise<unknown>) =>
      original(async (tx: any) => {
        tx.alert.create = async () => {
          throw new Error("simulated alert insert failure");
        };
        return fn(tx);
      });
    const checksBefore = await prisma.monitoringCheck.count({ where: { websiteId } });
    try {
      await assert.rejects(check(websiteId, UNREACHABLE_URL));
    } finally {
      (prisma as any).$transaction = original;
    }
    const state = await snapshot(websiteId);
    assert.equal(await prisma.monitoringCheck.count({ where: { websiteId } }), checksBefore, "no check saved");
    assert.equal(state.website.consecutiveFailures, 1, "counter not incremented");
    assert.equal(state.incidents.length, 0);
    assert.equal(state.alerts.length, 0);
  });

  it("one broken website never stops the cycle for the others", async () => {
    const broken = await createWebsite(userId, { url: site.url, isActive: true });
    const healthy = await createWebsite(userId, { url: site.url, isActive: true });
    const originalActive = monitorService.getActiveWebsites;
    const originalSave = monitorService.saveCheckResult;
    const errors: string[] = [];
    const consoleError = console.error;
    try {
      // Only these two sites, so the cycle never touches other tests' data.
      (monitorService as any).getActiveWebsites = async () => [broken, healthy];
      (monitorService as any).saveCheckResult = async (result: { websiteId: string }) => {
        if (result.websiteId === broken.id) throw new Error("simulated database failure");
        return originalSave(result as never);
      };
      console.error = (...args: unknown[]) => errors.push(args.map(String).join(" "));
      await runMonitoringCycle();
    } finally {
      console.error = consoleError;
      (monitorService as any).getActiveWebsites = originalActive;
      (monitorService as any).saveCheckResult = originalSave;
    }
    assert.equal(await prisma.monitoringCheck.count({ where: { websiteId: healthy.id } }), 1);
    assert.equal(await prisma.monitoringCheck.count({ where: { websiteId: broken.id } }), 0);
    assert.ok(errors.some((line) => line.includes(broken.id) && line.includes("simulated database failure")));
  });

  // Stage U1: the preload switches the internet check off ("always online").
  // These switch it back on, pointed at the local fake website (online) or
  // at a closed port (offline) -- never the real internet.
  const online = <T>(fn: () => Promise<T>) =>
    withEnv({ MONITOR_CONNECTIVITY_CHECK: undefined, MONITOR_CONNECTIVITY_URLS: site.url }, fn);
  const offline = <T>(fn: () => Promise<T>) =>
    withEnv({ MONITOR_CONNECTIVITY_CHECK: undefined, MONITOR_CONNECTIVITY_URLS: UNREACHABLE_URL }, fn);

  // One real cycle over exactly these websites (never other tests' data),
  // returning what it logged.
  async function cycleFor(websites: { id: string; url: string }[]): Promise<string[]> {
    const originalActive = monitorService.getActiveWebsites;
    const logs: string[] = [];
    const consoleWarn = console.warn;
    const consoleLog = console.log;
    try {
      (monitorService as any).getActiveWebsites = async () => websites;
      console.warn = (...args: unknown[]) => logs.push(args.map(String).join(" "));
      console.log = (...args: unknown[]) => logs.push(args.map(String).join(" "));
      await runMonitoringCycle();
    } finally {
      console.warn = consoleWarn;
      console.log = consoleLog;
      (monitorService as any).getActiveWebsites = originalActive;
    }
    return logs;
  }
  const checkCount = (websiteId: string) => prisma.monitoringCheck.count({ where: { websiteId } });
  const DISCARDED_LOG = "check(s) discarded -- this server has no internet connection.";
  const OFFLINE_MESSAGE =
    "SiteNova couldn't reach the internet, so it couldn't check this website. Nothing was recorded.";

  it("offline: no-answer failures are discarded across 3 cycles -- no incident, alert, notification or email", async () => {
    const down = await createWebsite(userId, { url: UNREACHABLE_URL });
    const logs: string[] = [];
    await offline(async () => {
      for (let i = 0; i < 3; i++) logs.push(...(await cycleFor([down])));
    });
    const state = await snapshot(down.id);
    assert.equal(await checkCount(down.id), 0, "nothing saved");
    assert.equal(state.website.consecutiveFailures, 0, "counter untouched");
    assert.equal(state.incidents.length, 0);
    assert.equal(state.alerts.length, 0);
    assert.equal(state.notifications, 0);
    assert.equal(state.emails, 0);
    assert.equal(logs.filter((line) => line.includes(`1 ${DISCARDED_LOG}`)).length, 3, "one log line per cycle");
  });

  it("offline: real answers (a 500 and a healthy 200) are still saved and counted", async () => {
    const erroring = await createWebsite(userId, { url: `${site.url}server-error` });
    const healthy = await createWebsite(userId, { url: site.url });
    const down = await createWebsite(userId, { url: UNREACHABLE_URL });
    site.setPage("/server-error", { status: 500 });
    try {
      await offline(() => cycleFor([erroring, healthy, down]));
    } finally {
      site.setPage("/server-error", null);
    }
    const saved = async (websiteId: string) =>
      (await prisma.monitoringCheck.findMany({ where: { websiteId } })).map((c) => [c.success, c.statusCode]);
    assert.deepEqual(await saved(erroring.id), [[false, 500]], "a 5xx is a real outage, even while offline");
    assert.equal((await snapshot(erroring.id)).website.consecutiveFailures, 1);
    assert.deepEqual(await saved(healthy.id), [[true, 200]]);
    assert.equal(await checkCount(down.id), 0, "only the no-answer failure was discarded");
  });

  it("online: no-answer failures are saved, and 2 in a row open an incident", async () => {
    const down = await createWebsite(userId, { url: UNREACHABLE_URL });
    const logs = await online(async () => [...(await cycleFor([down])), ...(await cycleFor([down]))]);
    const state = await snapshot(down.id);
    assert.equal(await checkCount(down.id), 2);
    assert.equal(state.website.consecutiveFailures, 2);
    assert.equal(state.incidents.length, 1);
    assert.equal(state.incidents[0].status, "OPEN");
    assert.deepEqual(state.alerts.map((a) => a.type), ["INCIDENT_OPENED"]);
    assert.ok(!logs.some((line) => line.includes(DISCARDED_LOG)), "nothing discarded");
  });

  // Stage U1b: the mass-failure rule. The internet check reports "online" in
  // all three, so only the rule decides what is discarded.
  const MASS_LOG =
    "check(s) discarded -- most websites got no answer at the same time, so this server's connection is unstable.";

  it("mass failure: 3 of 5 websites without an answer are discarded even while online; real answers (200, 500) are saved", async () => {
    const downs = await Promise.all(Array.from({ length: 3 }, () => createWebsite(userId, { url: UNREACHABLE_URL })));
    const healthy = await createWebsite(userId, { url: site.url });
    const erroring = await createWebsite(userId, { url: `${site.url}server-error` });
    site.setPage("/server-error", { status: 500 });
    let logs: string[];
    try {
      logs = await online(() => cycleFor([...downs, healthy, erroring]));
    } finally {
      site.setPage("/server-error", null);
    }
    for (const down of downs) {
      const state = await snapshot(down.id);
      assert.equal(await checkCount(down.id), 0, "nothing saved");
      assert.equal(state.website.consecutiveFailures, 0, "counter untouched");
      assert.equal(state.incidents.length, 0);
      assert.equal(state.alerts.length, 0);
      assert.equal(state.notifications, 0);
      assert.equal(state.emails, 0);
    }
    assert.equal(await checkCount(healthy.id), 1, "the 200 is saved");
    const errorChecks = await prisma.monitoringCheck.findMany({ where: { websiteId: erroring.id } });
    assert.deepEqual(errorChecks.map((c) => [c.success, c.statusCode]), [[false, 500]], "the 500 is saved");
    assert.ok(logs.some((line) => line.includes(`3 ${MASS_LOG}`)), logs.join("\n"));
  });

  it("under half: 3 of 7 websites without an answer are still saved while online", async () => {
    const downs = await Promise.all(Array.from({ length: 3 }, () => createWebsite(userId, { url: UNREACHABLE_URL })));
    const healthy = await Promise.all(Array.from({ length: 4 }, () => createWebsite(userId, { url: site.url })));
    const logs = await online(() => cycleFor([...downs, ...healthy]));
    for (const down of downs) assert.equal(await checkCount(down.id), 1, "a real outage is recorded");
    assert.ok(!logs.some((line) => line.includes("discarded")), logs.join("\n"));
  });

  it("fewer than 3: 2 of 2 websites without an answer are still saved while online", async () => {
    const downs = await Promise.all(Array.from({ length: 2 }, () => createWebsite(userId, { url: UNREACHABLE_URL })));
    const logs = await online(() => cycleFor(downs));
    for (const down of downs) assert.equal(await checkCount(down.id), 1);
    assert.ok(!logs.some((line) => line.includes("discarded")), logs.join("\n"));
  });

  it("more websites than parallel checks: each is checked and saved exactly once", async () => {
    const websites = await Promise.all(Array.from({ length: 7 }, () => createWebsite(userId, { url: site.url })));
    const before = site.requestCount();
    await cycleFor(websites);
    assert.equal(site.requestCount() - before, 7);
    for (const website of websites) assert.equal(await checkCount(website.id), 1);
  });

  it("a cycle that starts while another is still running is skipped", async () => {
    const website = await createWebsite(userId, { url: site.url });
    const originalActive = monitorService.getActiveWebsites;
    const consoleLog = console.log;
    const logs: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    try {
      // The first cycle waits here until released, so it is still running
      // when the second one starts.
      (monitorService as any).getActiveWebsites = async () => {
        await gate;
        return [website];
      };
      console.log = (...args: unknown[]) => logs.push(args.map(String).join(" "));
      const first = runMonitoringCycle();
      await runMonitoringCycle();
      release();
      await first;
    } finally {
      console.log = consoleLog;
      (monitorService as any).getActiveWebsites = originalActive;
    }
    assert.ok(logs.includes("Monitoring cycle skipped: previous cycle is still running."));
    assert.equal(await checkCount(website.id), 1, "only the first cycle checked and saved");

    await cycleFor([website]);
    assert.equal(await checkCount(website.id), 2, "the guard is released once a cycle finishes");
  });

  it("manual check while offline: 503 with a clear message, nothing recorded", async () => {
    const down = await createWebsite(userId, { url: UNREACHABLE_URL });
    const res = await offline(() => api.request("POST", `/websites/${down.id}/check`, { token }));
    assert.equal(res.status, 503);
    assert.equal(res.json.error, OFFLINE_MESSAGE);
    assert.equal(await checkCount(down.id), 0);
    assert.equal((await snapshot(down.id)).website.consecutiveFailures, 0);
  });

  it("manual check while offline still records a real 500 answer (201)", async () => {
    const erroring = await createWebsite(userId, { url: `${site.url}server-error` });
    site.setPage("/server-error", { status: 500 });
    let res;
    try {
      res = await offline(() => api.request("POST", `/websites/${erroring.id}/check`, { token }));
    } finally {
      site.setPage("/server-error", null);
    }
    assert.equal(res.status, 201);
    assert.equal(res.json.check.success, false);
    assert.equal(res.json.check.statusCode, 500);
  });

  it("manual check while online records a no-answer failure as before (201)", async () => {
    const down = await createWebsite(userId, { url: UNREACHABLE_URL });
    const res = await online(() => api.request("POST", `/websites/${down.id}/check`, { token }));
    assert.equal(res.status, 201);
    assert.equal(res.json.check.success, false);
    assert.equal(res.json.check.statusCode, null);
    assert.equal(await checkCount(down.id), 1);
  });

  describe("read routes", () => {
    let websiteId: string;

    before(async () => {
      websiteId = (await createWebsite(userId, { url: site.url })).id;
      const now = Date.now();
      await prisma.monitoringCheck.createMany({
        data: [
          { websiteId, success: true, statusCode: 200, responseTimeMs: 100, checkedAt: new Date(now - 1 * HOUR) },
          { websiteId, success: false, statusCode: null, responseTimeMs: 300, checkedAt: new Date(now - 2 * HOUR) },
          { websiteId, success: true, statusCode: 200, responseTimeMs: 200, checkedAt: new Date(now - 3 * 24 * HOUR) },
        ],
      });
      const open = await prisma.incident.create({ data: { websiteId, status: "OPEN", startedAt: new Date(now - HOUR) } });
      const resolved = await prisma.incident.create({
        data: { websiteId, status: "RESOLVED", startedAt: new Date(now - 5 * HOUR), resolvedAt: new Date(now - 4 * HOUR) },
      });
      await prisma.alert.createMany({
        data: [
          { websiteId, incidentId: open.id, type: "INCIDENT_OPENED", source: "UPTIME", severity: "ERROR" },
          { websiteId, incidentId: resolved.id, type: "INCIDENT_RESOLVED", source: "UPTIME", severity: "INFO" },
          { websiteId, type: "SEO_ISSUE_OPENED", source: "SEO", severity: "WARNING", code: "H1_MISSING" },
        ],
      });
    });

    it("history returns checks and stats for the chosen range", async () => {
      const day = await api.request("GET", `/websites/${websiteId}/checks`, { token });
      assert.equal(day.status, 200);
      assert.equal(day.json.checks.length, 2, "default range is 24h");
      assert.equal(day.json.stats.total, 2);
      assert.equal(day.json.stats.successful, 1);
      assert.equal(day.json.stats.failed, 1);
      assert.equal(day.json.stats.uptimePercentage, 50);
      assert.equal(day.json.stats.averageResponseTimeMs, 200);

      const week = await api.request("GET", `/websites/${websiteId}/checks?range=7d`, { token });
      assert.equal(week.json.checks.length, 3);
      assert.equal((await api.request("GET", `/websites/${websiteId}/checks?range=1y`, { token })).status, 400);
    });

    it("incidents can be filtered by status", async () => {
      const all = await api.request("GET", `/websites/${websiteId}/incidents`, { token });
      const open = await api.request("GET", `/websites/${websiteId}/incidents?status=OPEN`, { token });
      assert.equal(all.json.incidents.length, 2);
      assert.deepEqual(open.json.incidents.map((i: { status: string }) => i.status), ["OPEN"]);
      assert.equal((await api.request("GET", `/websites/${websiteId}/incidents?status=CLOSED`, { token })).status, 400);
    });

    it("alerts can be filtered by source, severity and type", async () => {
      const all = await api.request("GET", `/websites/${websiteId}/alerts`, { token });
      assert.equal(all.json.total, 3);
      assert.equal(all.json.truncated, false);
      assert.equal((await api.request("GET", `/websites/${websiteId}/alerts?source=SEO`, { token })).json.total, 1);
      assert.equal((await api.request("GET", `/websites/${websiteId}/alerts?severity=ERROR`, { token })).json.total, 1);
      assert.equal((await api.request("GET", `/websites/${websiteId}/alerts?type=INCIDENT_RESOLVED`, { token })).json.total, 1);
      assert.equal((await api.request("GET", `/websites/${websiteId}/alerts?source=EMAIL`, { token })).status, 400);
    });

    it("a manual check runs a real check and returns 201", async () => {
      const res = await api.request("POST", `/websites/${websiteId}/check`, { token });
      assert.equal(res.status, 201);
      assert.equal(res.json.check.success, true);
      assert.equal(res.json.check.statusCode, 200);
    });

    it("every monitoring route is private to the owner", async () => {
      const stranger = tokenFor(await createUser("uptime-stranger"));
      for (const [method, path] of [
        ["GET", "checks"],
        ["GET", "latest"],
        ["POST", "check"],
        ["GET", "incidents"],
        ["GET", "alerts"],
      ]) {
        assert.equal((await api.request(method, `/websites/${websiteId}/${path}`)).status, 401, `${path} no token`);
        assert.equal((await api.request(method, `/websites/${websiteId}/${path}`, { token: stranger })).status, 404, `${path} stranger`);
      }
    });
  });

  it("made no outside network requests", () => {
    assertNoExternalRequests();
  });
});
