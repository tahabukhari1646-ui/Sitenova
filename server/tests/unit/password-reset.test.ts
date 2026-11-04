// Stage A: password reset -- the pure pieces (no database, no HTTP, no network).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import jwt from "jsonwebtoken";
import type { NextFunction, Request, Response } from "express";
import { signAccessToken, verifyAccessToken } from "../../src/utils/jwt";
import {
  PASSWORD_RESET_TOKEN_TTL_MS,
  buildPasswordResetLink,
  generateResetToken,
  hashResetToken,
  isWellFormedResetToken,
} from "../../src/modules/auth/reset-tokens";
import { buildPasswordResetEmail } from "../../src/modules/auth/reset-email";
import { INVALID_RESET_LINK_MESSAGE, authValidation } from "../../src/modules/auth/validation";
import { errorHandler } from "../../src/middlewares/errorHandler";
import { ValidationError } from "../../src/errors/AppError";
import { withEnv } from "../helpers/safety";

const secret = () => process.env.JWT_SECRET as string;
const VALID_PAYLOAD = { userId: "user-1", email: "person@example.invalid", sessionVersion: 0 };

describe("access tokens carry sessionVersion", () => {
  it("signs exactly userId, email and sessionVersion -- never extra fields", () => {
    const withExtra = { ...VALID_PAYLOAD, sessionVersion: 3, passwordHash: "must-not-be-signed" };
    const decoded = jwt.decode(signAccessToken(withExtra)) as Record<string, unknown>;
    assert.deepEqual(Object.keys(decoded).sort(), ["email", "exp", "iat", "sessionVersion", "userId"]);
    assert.equal(decoded.sessionVersion, 3);
  });

  it("verifies a valid token and returns only the three fields", () => {
    assert.deepEqual(verifyAccessToken(signAccessToken(VALID_PAYLOAD)), VALID_PAYLOAD);
  });

  it("rejects a correctly signed token without sessionVersion (issued before Stage A)", () => {
    const old = jwt.sign({ userId: "user-1", email: "person@example.invalid" }, secret(), { expiresIn: "1h" });
    assert.throws(() => verifyAccessToken(old));
  });

  it("rejects invalid sessionVersion values and an empty userId", () => {
    for (const bad of [
      { sessionVersion: -1 },
      { sessionVersion: 1.5 },
      { sessionVersion: "0" },
      { sessionVersion: null },
      { userId: "" },
    ]) {
      const token = jwt.sign({ ...VALID_PAYLOAD, ...bad }, secret(), { expiresIn: "1h" });
      assert.throws(() => verifyAccessToken(token), `should reject ${JSON.stringify(bad)}`);
    }
  });

  it("accepts only HS256, even when signed with the right secret", () => {
    const hs512 = jwt.sign(VALID_PAYLOAD, secret(), { algorithm: "HS512", expiresIn: "1h" });
    assert.throws(() => verifyAccessToken(hs512));
  });

  it("still rejects expired tokens and wrong signatures", () => {
    const expired = jwt.sign({ ...VALID_PAYLOAD, exp: Math.floor(Date.now() / 1000) - 10 }, secret());
    assert.throws(() => verifyAccessToken(expired));
    const forged = jwt.sign(VALID_PAYLOAD, "a-different-secret", { expiresIn: "1h" });
    assert.throws(() => verifyAccessToken(forged));
  });
});

describe("reset tokens", () => {
  it("are 43 URL-safe characters and never repeat", () => {
    const tokens = new Set(Array.from({ length: 1000 }, () => generateResetToken()));
    assert.equal(tokens.size, 1000);
    for (const token of tokens) assert.ok(isWellFormedResetToken(token));
  });

  it("hash to the same 64-character hex string every time", () => {
    const token = generateResetToken();
    assert.match(hashResetToken(token), /^[0-9a-f]{64}$/);
    assert.equal(hashResetToken(token), hashResetToken(token));
    assert.notEqual(hashResetToken(token), token);
  });

  it("reject anything that could not be a token we issued", () => {
    const valid = generateResetToken();
    for (const bad of [valid.slice(1), `${valid}A`, `${valid.slice(0, 42)}!`, "x".repeat(10_000), "", 42, null, undefined, {}]) {
      assert.equal(isWellFormedResetToken(bad), false);
    }
  });

  it("expire after 30 minutes", () => {
    assert.equal(PASSWORD_RESET_TOKEN_TTL_MS, 30 * 60 * 1000);
  });

  it("go after # in the link, never in the query string", async () => {
    await withEnv({ APP_BASE_URL: "https://app.example.invalid/", NODE_ENV: "production" }, async () => {
      const token = "T".repeat(43);
      const link = buildPasswordResetLink(token);
      assert.equal(link, `https://app.example.invalid/reset-password#token=${token}`);
      assert.ok(!link?.includes("?"));
    });
  });

  it("build no link without a safe base address", async () => {
    const token = "T".repeat(43);
    await withEnv({ APP_BASE_URL: undefined, NODE_ENV: "production" }, async () => {
      assert.equal(buildPasswordResetLink(token), null);
    });
    await withEnv({ APP_BASE_URL: "javascript:alert(1)" }, async () => {
      assert.equal(buildPasswordResetLink(token), null);
    });
  });
});

describe("password reset email", () => {
  const input = {
    to: "person@example.invalid",
    resetLink: `https://app.example.invalid/reset-password#token=${"A".repeat(43)}`,
    expiresInMinutes: 30,
    idempotencyKey: "password-reset-abc",
  };

  it("has the subject, link, expiry and idempotency key", () => {
    const email = buildPasswordResetEmail(input);
    assert.equal(email.to, input.to);
    assert.equal(email.subject, "Reset your Sentinel AI password");
    assert.equal(email.html.split(input.resetLink).length - 1, 2, "button + copy-paste line");
    assert.equal((email.text ?? "").split(input.resetLink).length - 1, 1);
    assert.ok(email.html.includes("30 minutes") && (email.text ?? "").includes("30 minutes"));
    assert.equal(email.idempotencyKey, "password-reset-abc");
  });

  it("escapes the link in the HTML version", () => {
    const email = buildPasswordResetEmail({ ...input, resetLink: 'https://x.invalid/"><script>&' });
    assert.ok(!email.html.includes("<script>"));
    assert.ok(email.html.includes("&lt;script&gt;"));
  });

  it("never puts the recipient's address in the body", () => {
    const email = buildPasswordResetEmail(input);
    assert.ok(!email.html.includes(input.to));
    assert.ok(!(email.text ?? "").includes(input.to));
  });
});

describe("reset request validation", () => {
  it("forgot-password lowercases a valid email, exactly like login", () => {
    assert.deepEqual(authValidation.validateForgotPassword({ email: "Person@Example.COM" }), {
      valid: true,
      data: { email: "person@example.com" },
    });
  });

  it("forgot-password only ever reports the shape of the input", () => {
    for (const body of [null, "text", {}, { email: "nope" }, { email: 42 }]) {
      const result = authValidation.validateForgotPassword(body);
      assert.equal(result.valid, false);
    }
  });

  it("reset accepts a valid token and keeps the password exactly as typed", () => {
    const token = generateResetToken();
    assert.deepEqual(authValidation.validateResetPassword({ token, password: "  spaced pass  " }), {
      valid: true,
      data: { token, password: "  spaced pass  " },
    });
  });

  it("reset gives every bad token the one generic message, even with a bad password", () => {
    for (const token of [undefined, "", "short", "x".repeat(10_000), 123]) {
      assert.deepEqual(authValidation.validateResetPassword({ token, password: "short" }), {
        valid: false,
        error: INVALID_RESET_LINK_MESSAGE,
      });
    }
  });

  it("reset applies the same 8-character rule as registration", () => {
    const result = authValidation.validateResetPassword({ token: generateResetToken(), password: "1234567" });
    assert.equal(result.valid, false);
    assert.match(!result.valid ? result.error : "", /at least 8 characters/);
  });
});

describe("errorHandler never logs request bodies", () => {
  function fakeResponse(overrides: Partial<{ headersSent: boolean; destroyed: boolean }> = {}) {
    return {
      headersSent: false,
      destroyed: false,
      writableEnded: false,
      statusCode: 0,
      body: undefined as unknown,
      status(code: number) {
        this.statusCode = code;
        return this;
      },
      json(value: unknown) {
        this.body = value;
        return this;
      },
      ...overrides,
    };
  }
  const req = { socket: { destroyed: false } } as unknown as Request;

  function run(err: unknown, res: ReturnType<typeof fakeResponse>) {
    const logged: unknown[][] = [];
    const nextCalls: unknown[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => {
      logged.push(args);
    };
    try {
      errorHandler(err, req, res as unknown as Response, ((e: unknown) => nextCalls.push(e)) as NextFunction);
    } finally {
      console.error = original;
    }
    return { logged, nextCalls };
  }

  const parseError = () =>
    Object.assign(new SyntaxError("Unexpected end of JSON input"), {
      status: 400,
      type: "entity.parse.failed",
      body: '{"password":"Secret-Pass-123"',
    });

  it("answers malformed JSON with 400 and logs nothing", () => {
    const res = fakeResponse();
    const { logged } = run(parseError(), res);
    assert.equal(res.statusCode, 400);
    assert.deepEqual(res.body, { success: false, error: "Request body must be valid JSON." });
    assert.equal(logged.length, 0);
  });

  it("answers other body-parser errors with their own 4xx and a generic message", () => {
    const res = fakeResponse();
    const { logged } = run(Object.assign(new Error("request entity too large"), { status: 413, type: "entity.too.large" }), res);
    assert.equal(res.statusCode, 413);
    assert.deepEqual(res.body, { success: false, error: "Invalid request body." });
    assert.equal(logged.length, 0);
  });

  it("keeps raw-body's own 500s on the normal logged path", () => {
    const res = fakeResponse();
    const { logged } = run(Object.assign(new Error("stream is not readable"), { status: 500, type: "stream.not.readable" }), res);
    assert.equal(res.statusCode, 500);
    assert.equal(logged.length, 1);
  });

  it("still logs unexpected errors and answers 500", () => {
    const res = fakeResponse();
    const { logged } = run(new Error("boom"), res);
    assert.equal(res.statusCode, 500);
    assert.deepEqual(res.body, { success: false, error: "Internal server error." });
    assert.equal(logged.length, 1);
  });

  it("still answers AppErrors with their own status and message, unlogged", () => {
    const res = fakeResponse();
    const { logged } = run(new ValidationError("Bad input."), res);
    assert.equal(res.statusCode, 400);
    assert.deepEqual(res.body, { success: false, error: "Bad input." });
    assert.equal(logged.length, 0);
  });

  it("hands over to Express when a response has already started", () => {
    const res = fakeResponse({ headersSent: true });
    const err = new Error("late");
    const { nextCalls } = run(err, res);
    assert.deepEqual(nextCalls, [err]);
    assert.equal(res.statusCode, 0);
  });

  it("does not answer a closed connection, but still logs unexpected errors", () => {
    const closedParse = fakeResponse({ destroyed: true });
    assert.equal(run(parseError(), closedParse).logged.length, 0);
    assert.equal(closedParse.statusCode, 0);

    const closedCrash = fakeResponse({ destroyed: true });
    assert.equal(run(new Error("boom"), closedCrash).logged.length, 1);
    assert.equal(closedCrash.statusCode, 0);
  });
});
