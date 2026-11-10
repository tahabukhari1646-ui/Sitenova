// Stage U1: the "is SiteNova online?" check used before a no-answer uptime
// failure is believed. Reference addresses are pointed at a local fake
// website, so nothing here touches the real internet.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { hasInternetConnectivity } from "../../src/modules/monitor/connectivity";
import { startFakeWebsite, UNREACHABLE_URL, type FakeWebsite } from "../helpers/fake-website";
import { assertNoExternalRequests, withEnv } from "../helpers/safety";

describe("internet connectivity check", () => {
  let site: FakeWebsite;

  before(async () => {
    site = await startFakeWebsite();
  });
  after(async () => {
    await site.close();
  });

  // The preload switches the check off; these tests switch it back on.
  const checkWith = (urls: string) =>
    withEnv({ MONITOR_CONNECTIVITY_CHECK: undefined, MONITOR_CONNECTIVITY_URLS: urls }, hasInternetConnectivity);

  it("is online when a reference address answers", async () => {
    const before = site.requestCount();
    assert.equal(await checkWith(site.url), true);
    assert.equal(site.requestCount() - before, 1, "the reference address was actually contacted");
  });

  it("any HTTP answer counts as online, even 404 or 500", async () => {
    try {
      for (const code of [404, 500]) {
        site.respondWith(code);
        assert.equal(await checkWith(site.url), true, String(code));
      }
    } finally {
      site.respondWith(200);
    }
  });

  it("is online if only one of several reference addresses answers", async () => {
    assert.equal(await checkWith(`${UNREACHABLE_URL}, ${site.url}`), true);
  });

  it("is offline when no reference address answers", async () => {
    assert.equal(await checkWith(UNREACHABLE_URL), false);
  });

  it("the test switch skips the check without any request", async () => {
    const before = site.requestCount();
    const online = await withEnv(
      { MONITOR_CONNECTIVITY_CHECK: "off", MONITOR_CONNECTIVITY_URLS: site.url },
      hasInternetConnectivity
    );
    assert.equal(online, true);
    assert.equal(site.requestCount(), before, "nothing was contacted");
  });

  it("the test switch is ignored outside NODE_ENV=test", async () => {
    const online = await withEnv(
      { NODE_ENV: "development", MONITOR_CONNECTIVITY_CHECK: "off", MONITOR_CONNECTIVITY_URLS: UNREACHABLE_URL },
      hasInternetConnectivity
    );
    assert.equal(online, false, "the switch was not honoured, so the real (failing) check ran");
  });

  it("made no outside network requests", () => {
    assertNoExternalRequests();
  });
});
