// Stage A: password reset end to end -- real HTTP against the test database.
// Emails go to the mock provider and are read with captureMockEmails().
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import jwt from "jsonwebtoken";
import { prisma } from "../../src/config/prisma";
import { authRepository } from "../../src/modules/auth/repository";
import { flushPendingAuthEmails } from "../../src/modules/auth/service";
import { generateResetToken, hashResetToken } from "../../src/modules/auth/reset-tokens";
import { INVALID_RESET_LINK_MESSAGE } from "../../src/modules/auth/validation";
import { createUser, disconnectDatabase, uniqueTag } from "../helpers/factories";
import { aiPaths, startTestServer, tokenFor, type TestServer } from "../helpers/http";
import { assertNoExternalRequests, withEnv } from "../helpers/safety";
import { captureMockEmails, resetTokenFrom, type EmailCapture } from "../helpers/captured-emails";

const FORGOT_MESSAGE = "If an account exists for that email, a password reset link has been sent.";
const RESET_SUBJECT = "Reset your Sentinel AI password";
const OLD_PASSWORD = "old-password-123";
const NEW_PASSWORD = "brand-new-password-456";

describe("password reset", () => {
  let api: TestServer;
  let capture: EmailCapture;

  before(async () => {
    api = await startTestServer();
    capture = captureMockEmails();
  });
  after(async () => {
    capture.stop();
    await api.close();
    await disconnectDatabase();
  });

  // A real account (registered through the API) with a known password.
  async function registeredUser() {
    const email = `reset-${uniqueTag()}@example.invalid`;
    const res = await api.request("POST", "/auth/register", {
      body: { name: "Reset tester", email, password: OLD_PASSWORD },
    });
    assert.equal(res.status, 201);
    return { id: res.json.user.id as string, email };
  }

  async function requestReset(email: string) {
    const res = await api.request("POST", "/auth/forgot-password", { body: { email } });
    await flushPendingAuthEmails();
    return res;
  }

  function resetEmailsTo(email: string) {
    return capture.emails.filter((e) => e.to === email && e.subject === RESET_SUBJECT);
  }

  function login(email: string, password: string) {
    return api.request("POST", "/auth/login", { body: { email, password } });
  }

  function silence<T>(method: "error" | "log", fn: () => Promise<T>) {
    const lines: string[] = [];
    const original = console[method];
    console[method] = (...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    };
    return fn()
      .then((value) => ({ value, lines }))
      .finally(() => {
        console[method] = original;
      });
  }

  describe("requesting a reset", () => {
    it("answers known and unknown emails identically", async () => {
      const user = await registeredUser();
      const known = await requestReset(user.email);
      const unknown = await requestReset(`nobody-${uniqueTag()}@example.invalid`);

      assert.equal(known.status, 200);
      assert.equal(unknown.status, 200);
      assert.equal(known.raw, unknown.raw);
      assert.deepEqual(known.json, { success: true, message: FORGOT_MESSAGE });
      assert.equal(resetEmailsTo(user.email).length, 1);
    });

    it("stores only the hash of the token, never the token itself", async () => {
      const user = await registeredUser();
      await requestReset(user.email);
      const token = resetTokenFrom(resetEmailsTo(user.email)[0]);

      const rows = await prisma.authToken.findMany({ where: { userId: user.id } });
      assert.equal(rows.length, 1);
      assert.equal(rows[0].tokenHash, hashResetToken(token));
      assert.ok(!JSON.stringify(rows).includes(token));
    });

    it("sends nothing again within the 60-second cooldown", async () => {
      const user = await registeredUser();
      await requestReset(user.email);
      const second = await requestReset(user.email);

      assert.deepEqual(second.json, { success: true, message: FORGOT_MESSAGE });
      assert.equal(resetEmailsTo(user.email).length, 1);
      assert.equal(await prisma.authToken.count({ where: { userId: user.id } }), 1);
    });

    it("after the cooldown, a new link cancels the old one", async () => {
      const user = await registeredUser();
      await requestReset(user.email);
      const firstToken = resetTokenFrom(resetEmailsTo(user.email)[0]);
      await prisma.authToken.updateMany({
        where: { userId: user.id },
        data: { createdAt: new Date(Date.now() - 61_000) },
      });

      await requestReset(user.email);
      assert.equal(resetEmailsTo(user.email).length, 2);

      const reuseOld = await api.request("POST", "/auth/reset-password", {
        body: { token: firstToken, password: NEW_PASSWORD },
      });
      assert.equal(reuseOld.status, 400);
      assert.equal(reuseOld.json.error, INVALID_RESET_LINK_MESSAGE);
    });

    it("stops after 5 links in an hour", async () => {
      const user = await registeredUser();
      for (let i = 0; i < 5; i++) {
        await prisma.authToken.create({
          data: {
            userId: user.id,
            type: "PASSWORD_RESET",
            tokenHash: hashResetToken(generateResetToken()),
            expiresAt: new Date(Date.now() + 60_000),
            createdAt: new Date(Date.now() - (10 + i) * 60_000),
          },
        });
      }
      await requestReset(user.email);
      assert.equal(resetEmailsTo(user.email).length, 0);
      assert.equal(await prisma.authToken.count({ where: { userId: user.id } }), 5);
    });

    it("10 simultaneous requests send exactly one email", async () => {
      const user = await registeredUser();
      const responses = await Promise.all(
        Array.from({ length: 10 }, () => api.request("POST", "/auth/forgot-password", { body: { email: user.email } }))
      );
      await flushPendingAuthEmails();

      assert.ok(responses.every((r) => r.status === 200 && r.raw === responses[0].raw));
      assert.equal(resetEmailsTo(user.email).length, 1);
      assert.equal(await prisma.authToken.count({ where: { userId: user.id } }), 1);
    });

    it("a failing email provider cancels the link and logs only a code", async () => {
      const user = await registeredUser();
      const { lines } = await silence("error", () =>
        withEnv({ EMAIL_PROVIDER: "not-a-real-provider" }, () => requestReset(user.email))
      );

      const row = await prisma.authToken.findFirstOrThrow({ where: { userId: user.id } });
      assert.ok(row.revokedAt, "the unsent link is cancelled");
      assert.deepEqual(lines, ["Password reset email failed: CONFIGURATION_ERROR"]);
      assert.ok(!lines.join(" ").includes(user.email));
    });

    it("creates nothing in production without a safe APP_BASE_URL", async () => {
      const user = await registeredUser();
      const { lines } = await silence("error", () =>
        withEnv({ NODE_ENV: "production", APP_BASE_URL: undefined, EMAIL_PROVIDER: "mock" }, () =>
          requestReset(user.email)
        )
      );

      assert.equal(resetEmailsTo(user.email).length, 0);
      assert.equal(await prisma.authToken.count({ where: { userId: user.id } }), 0);
      assert.equal(lines.length, 1);
      assert.match(lines[0], /CONFIGURATION_ERROR/);
    });

    it("prints the dev-only link only when NODE_ENV is exactly 'development'", async () => {
      const devUser = await registeredUser();
      const dev = await silence("log", () => withEnv({ NODE_ENV: "development" }, () => requestReset(devUser.email)));
      assert.equal(dev.lines.length, 1);
      assert.match(dev.lines[0], new RegExp(`^\\[dev only\\] Password reset link for user ${devUser.id}: http`));
      assert.ok(!dev.lines[0].includes(devUser.email));

      const testUser = await registeredUser();
      const inTests = await silence("log", () => requestReset(testUser.email));
      assert.equal(inTests.lines.length, 0, "NODE_ENV=test prints nothing");
    });
  });

  describe("using a reset link", () => {
    it("sets the new password, once, and never logs the user in", async () => {
      const user = await registeredUser();
      await requestReset(user.email);
      const token = resetTokenFrom(resetEmailsTo(user.email)[0]);

      const res = await api.request("POST", "/auth/reset-password", { body: { token, password: NEW_PASSWORD } });
      assert.equal(res.status, 200);
      assert.deepEqual(res.json, { success: true, message: "Your password has been reset. Please log in." });
      assert.ok(!("token" in res.json));

      assert.equal((await login(user.email, OLD_PASSWORD)).status, 401);
      assert.equal((await login(user.email, NEW_PASSWORD)).status, 200);

      const again = await api.request("POST", "/auth/reset-password", { body: { token, password: "another-pass-789" } });
      assert.equal(again.status, 400);
      assert.equal(again.json.error, INVALID_RESET_LINK_MESSAGE);
    });

    it("gives expired, cancelled, unknown and malformed links the same answer", async () => {
      const user = await createUser("reset-bad-links");
      const expired = generateResetToken();
      const revoked = generateResetToken();
      await prisma.authToken.createMany({
        data: [
          { userId: user.id, type: "PASSWORD_RESET", tokenHash: hashResetToken(expired), expiresAt: new Date(Date.now() - 1000) },
          { userId: user.id, type: "PASSWORD_RESET", tokenHash: hashResetToken(revoked), expiresAt: new Date(Date.now() + 60_000), revokedAt: new Date() },
        ],
      });

      const answers = [];
      for (const token of [expired, revoked, generateResetToken(), "not-a-token"]) {
        answers.push(await api.request("POST", "/auth/reset-password", { body: { token, password: NEW_PASSWORD } }));
      }
      for (const res of answers) {
        assert.equal(res.status, 400);
        assert.equal(res.raw, answers[0].raw);
        assert.equal(res.json.error, INVALID_RESET_LINK_MESSAGE);
      }
    });

    it("a weak password is refused and the link still works afterwards", async () => {
      const user = await registeredUser();
      await requestReset(user.email);
      const token = resetTokenFrom(resetEmailsTo(user.email)[0]);

      const weak = await api.request("POST", "/auth/reset-password", { body: { token, password: "short" } });
      assert.equal(weak.status, 400);
      assert.match(weak.json.error, /at least 8 characters/);

      const ok = await api.request("POST", "/auth/reset-password", { body: { token, password: NEW_PASSWORD } });
      assert.equal(ok.status, 200);
    });

    it("5 simultaneous uses of one link: exactly one succeeds", async () => {
      const user = await registeredUser();
      await requestReset(user.email);
      const token = resetTokenFrom(resetEmailsTo(user.email)[0]);

      const results = await Promise.all(
        Array.from({ length: 5 }, (_, i) =>
          api.request("POST", "/auth/reset-password", { body: { token, password: `parallel-pass-${i}` } })
        )
      );
      assert.equal(results.filter((r) => r.status === 200).length, 1);
      assert.equal(results.filter((r) => r.status === 400).length, 4);
    });

    it("is all-or-nothing: a failed password update leaves the link unused", async () => {
      const user = await createUser("reset-rollback");
      const token = generateResetToken();
      await prisma.authToken.create({
        data: { userId: user.id, type: "PASSWORD_RESET", tokenHash: hashResetToken(token), expiresAt: new Date(Date.now() + 60_000) },
      });

      // PostgreSQL refuses text containing a NUL byte, so the user update fails
      // inside the transaction.
      await assert.rejects(
        authRepository.consumePasswordResetToken({ tokenHash: hashResetToken(token), passwordHash: "bad\u0000hash", now: new Date() })
      );

      const row = await prisma.authToken.findUniqueOrThrow({ where: { tokenHash: hashResetToken(token) } });
      assert.equal(row.usedAt, null);
      const stored = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
      assert.equal(stored.passwordHash, "not-a-real-hash");
      assert.equal(stored.sessionVersion, 0);
    });

    it("requesting and using links for one user at the same time never deadlocks", async () => {
      const user = await createUser("reset-deadlock");
      const tokens = Array.from({ length: 10 }, () => generateResetToken());
      await prisma.authToken.createMany({
        data: tokens.map((t) => ({
          userId: user.id,
          type: "PASSWORD_RESET" as const,
          tokenHash: hashResetToken(t),
          expiresAt: new Date(Date.now() + 60_000),
        })),
      });

      await Promise.all(
        tokens.flatMap((t) => [
          authRepository.consumePasswordResetToken({ tokenHash: hashResetToken(t), passwordHash: "x", now: new Date() }),
          authRepository.issuePasswordResetToken({
            userId: user.id,
            tokenHash: hashResetToken(generateResetToken()),
            now: new Date(),
            expiresAt: new Date(Date.now() + 60_000),
            cooldownMs: 0,
            hourlyLimit: 1000,
          }),
        ])
      );
    });
  });

  describe("sessions after a reset", () => {
    it("every token issued before the reset stops working", async () => {
      const user = await registeredUser();
      const before = (await login(user.email, OLD_PASSWORD)).json.token as string;
      assert.equal((await api.request("GET", "/websites", { token: before })).status, 200);

      await requestReset(user.email);
      const token = resetTokenFrom(resetEmailsTo(user.email)[0]);
      await api.request("POST", "/auth/reset-password", { body: { token, password: NEW_PASSWORD } });

      const stale = await api.request("GET", "/websites", { token: before });
      assert.equal(stale.status, 401);
      assert.equal(stale.json.error, "Invalid or expired token.");

      const fresh = (await login(user.email, NEW_PASSWORD)).json.token as string;
      assert.equal((await api.request("GET", "/websites", { token: fresh })).status, 200);
    });

    it("a token without sessionVersion (issued before Stage A) gets 401", async () => {
      const user = await createUser("reset-old-token");
      const old = jwt.sign({ userId: user.id, email: user.email }, process.env.JWT_SECRET as string, { expiresIn: "1h" });
      const res = await api.request("GET", "/websites", { token: old });
      assert.equal(res.status, 401);
      assert.equal(res.json.error, "Invalid or expired token.");
    });

    it("a deleted user's token gets 401", async () => {
      const user = await createUser("reset-deleted");
      const token = tokenFor(user);
      await prisma.user.delete({ where: { id: user.id } });
      assert.equal((await api.request("GET", "/websites", { token })).status, 401);
    });

    it("a database failure during the check is a 500, not a logout, and logs no token", async () => {
      const user = await createUser("reset-db-down");
      const token = tokenFor(user);
      const original = authRepository.findSessionVersion;
      authRepository.findSessionVersion = async () => {
        throw new Error("database unavailable");
      };
      try {
        const { value: res, lines } = await silence("error", () => api.request("GET", "/websites", { token }));
        assert.equal(res.status, 500);
        assert.ok(!lines.join(" ").includes(token));
      } finally {
        authRepository.findSessionVersion = original;
      }
    });

    it("checks the session once per request, even on the fifth /websites router", async () => {
      const user = await createUser("reset-one-lookup");
      const token = tokenFor(user);
      const original = authRepository.findSessionVersion;
      let calls = 0;
      authRepository.findSessionVersion = async (userId) => {
        calls++;
        return original(userId);
      };
      try {
        await api.request("GET", `${aiPaths.seo("no-such-site", "no-such-check")}/latest`, { token });
        assert.equal(calls, 1);
      } finally {
        authRepository.findSessionVersion = original;
      }
    });
  });

  describe("request bodies are never logged", () => {
    it("malformed JSON on login and reset is a 400 and prints nothing", async () => {
      const token = generateResetToken();
      const { value, lines } = await silence("error", async () => [
        await api.request("POST", "/auth/login", { rawBody: '{"email":"a@b.c","password":"Secret-Pass-123"' }),
        await api.request("POST", "/auth/reset-password", { rawBody: `{"token":"${token}","password":"Secret-Pass-123"` }),
      ]);
      for (const res of value) {
        assert.equal(res.status, 400);
        assert.equal(res.json.error, "Request body must be valid JSON.");
      }
      assert.equal(lines.length, 0);
    });

    it("an oversized body is a 413 and prints nothing", async () => {
      const { value: res, lines } = await silence("error", () =>
        api.request("POST", "/auth/login", { rawBody: JSON.stringify({ email: "a@b.c", password: "x".repeat(200_000) }) })
      );
      assert.equal(res.status, 413);
      assert.equal(res.json.error, "Invalid request body.");
      assert.equal(lines.length, 0);
    });
  });

  it("made no outside network requests", () => {
    assertNoExternalRequests();
  });
});
