import { createHash, randomBytes } from "node:crypto";
import { resolveAppBaseUrl } from "../email-delivery/payload";

// Stage A: one-time password-reset links.
export const PASSWORD_RESET_TOKEN_TTL_MS = 30 * 60 * 1000; // 30 minutes

// 32 random bytes = 256 bits, written as 43 URL-safe characters.
const TOKEN_BYTES = 32;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export function generateResetToken(): string {
  return randomBytes(TOKEN_BYTES).toString("base64url");
}

// Only this hash is ever stored. A fast hash is right here: the token is pure
// randomness (not a guessable password), and a deterministic hash allows a
// direct unique-index lookup.
export function hashResetToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

// Rejects anything that could not be a token we issued -- before hashing or
// querying -- so oversized or odd input never reaches the database.
export function isWellFormedResetToken(value: unknown): value is string {
  return typeof value === "string" && TOKEN_PATTERN.test(value);
}

// The token goes after "#", which browsers never send to any server, so it
// stays out of server logs and Referer headers. null = no safe base URL
// (e.g. production without APP_BASE_URL): the caller must not send an email.
export function buildPasswordResetLink(token: string): string | null {
  const base = resolveAppBaseUrl();
  if (!base) return null;
  return `${base}/reset-password#token=${token}`;
}
