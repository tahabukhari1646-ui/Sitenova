import jwt from "jsonwebtoken";

const JWT_SECRET = process.env.JWT_SECRET as string;
const ACCESS_TOKEN_EXPIRES_IN = "1h";
// The only algorithm SiteNova signs with, so verification accepts nothing else.
const ALGORITHM = "HS256";

export interface AccessTokenPayload {
  userId: string;
  email: string;
  // Stage A: the user's sessionVersion when this token was issued. A password
  // reset increments the stored value, so every older token stops matching.
  sessionVersion: number;
}

export function signAccessToken(payload: AccessTokenPayload): string {
  // Only these three fields are signed, never whatever extra properties the
  // caller's object happens to have (e.g. a full user row).
  const { userId, email, sessionVersion } = payload;
  return jwt.sign({ userId, email, sessionVersion }, JWT_SECRET, {
    algorithm: ALGORITHM,
    expiresIn: ACCESS_TOKEN_EXPIRES_IN,
  });
}

function isAccessTokenPayload(value: unknown): value is AccessTokenPayload {
  if (typeof value !== "object" || value === null) return false;
  const { userId, email, sessionVersion } = value as Record<string, unknown>;
  return (
    typeof userId === "string" &&
    userId.length > 0 &&
    typeof email === "string" &&
    Number.isInteger(sessionVersion) &&
    (sessionVersion as number) >= 0
  );
}

export function verifyAccessToken(token: string): AccessTokenPayload {
  // Signature and expiry are checked by jwt.verify exactly as before.
  const decoded = jwt.verify(token, JWT_SECRET, { algorithms: [ALGORITHM] });

  // Stage A: a token without a valid sessionVersion (issued before this
  // change, or malformed) is rejected outright -- never treated as 0.
  if (!isAccessTokenPayload(decoded)) {
    throw new Error("Access token payload is invalid.");
  }

  return { userId: decoded.userId, email: decoded.email, sessionVersion: decoded.sessionVersion };
}
