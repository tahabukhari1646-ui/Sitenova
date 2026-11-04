import bcrypt from "bcrypt";
import { authRepository } from "./repository";
import { AuthResult, LoginInput, RegisterInput, SafeUser } from "./types";
import { ConflictError, UnauthorizedError, ValidationError } from "../../errors/AppError";
import { signAccessToken } from "../../utils/jwt";
import { getEmailProvider } from "../../integrations/email/factory";
import { EmailProviderError } from "../../integrations/email/errors";
import { Prisma } from "../../generated/prisma/client";
import { buildPasswordResetEmail } from "./reset-email";
import {
  PASSWORD_RESET_TOKEN_TTL_MS,
  buildPasswordResetLink,
  generateResetToken,
  hashResetToken,
} from "./reset-tokens";
import { INVALID_RESET_LINK_MESSAGE } from "./validation";

const SALT_ROUNDS = 10;

// Stage A: one reset email per account per minute, at most 5 per hour.
const PASSWORD_RESET_COOLDOWN_MS = 60 * 1000;
const PASSWORD_RESET_HOURLY_LIMIT = 5;

// Reset emails are sent after the HTTP response (so response time never
// reveals whether an account exists). Each running send is tracked here so
// tests can wait for it; it is removed when it settles.
const pendingResetEmails = new Set<Promise<void>>();

export function flushPendingAuthEmails(): Promise<void> {
  return Promise.allSettled([...pendingResetEmails]).then(() => undefined);
}

// A short, safe code for logs -- never an error message, which could carry
// an email address or provider detail.
function errorCode(error: unknown): string {
  if (error instanceof EmailProviderError) return error.code;
  if (error instanceof Prisma.PrismaClientKnownRequestError) return error.code;
  return "UNEXPECTED";
}

async function sendPasswordResetIfAllowed(email: string): Promise<void> {
  const user = await authRepository.findByEmail(email);
  if (!user) return; // unknown email: nothing happens, same response

  const token = generateResetToken();
  const resetLink = buildPasswordResetLink(token);
  if (!resetLink) {
    // No safe APP_BASE_URL (e.g. production without it): create nothing.
    console.error("Password reset email not sent: CONFIGURATION_ERROR (no safe APP_BASE_URL).");
    return;
  }

  const now = new Date();
  const issued = await authRepository.issuePasswordResetToken({
    userId: user.id,
    tokenHash: hashResetToken(token),
    now,
    expiresAt: new Date(now.getTime() + PASSWORD_RESET_TOKEN_TTL_MS),
    cooldownMs: PASSWORD_RESET_COOLDOWN_MS,
    hourlyLimit: PASSWORD_RESET_HOURLY_LIMIT,
  });
  if (!issued) return; // cooldown or hourly limit: silently nothing

  const provider = getEmailProvider();
  try {
    await provider.send(
      buildPasswordResetEmail({
        to: user.email,
        resetLink,
        expiresInMinutes: PASSWORD_RESET_TOKEN_TTL_MS / 60_000,
        idempotencyKey: `password-reset-${issued.id}`,
      })
    );
  } catch (error) {
    // Never leave a live link that nobody received. Still counts toward the
    // hourly limit, so a failing provider is not hammered.
    await authRepository.revokePasswordResetToken(issued.id, new Date()).catch(() => undefined);
    throw error;
  }

  // Local testing only: the mock sends nothing, so print the link -- but
  // ONLY when NODE_ENV is exactly "development" AND the mock is in use.
  // Never in production or tests; never the email address.
  if (process.env.NODE_ENV === "development" && provider.name === "mock") {
    console.log(`[dev only] Password reset link for user ${user.id}: ${resetLink}`);
  }
}

function toSafeUser(user: {
  id: string;
  name: string;
  email: string;
  createdAt: Date;
  updatedAt: Date;
}): SafeUser {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
  };
}

export const authService = {
  register: async (data: RegisterInput): Promise<SafeUser> => {
    const existing = await authRepository.findByEmail(data.email);

    if (existing) {
      throw new ConflictError(`An account with email '${data.email}' already exists.`);
    }

    const passwordHash = await bcrypt.hash(data.password, SALT_ROUNDS);

    const user = await authRepository.create({
      name: data.name,
      email: data.email,
      passwordHash,
    });

    if (!user) {
      throw new ConflictError(`An account with email '${data.email}' already exists.`);
    }

    return toSafeUser(user);
  },
  login: async (data: LoginInput): Promise<AuthResult> => {
    const user = await authRepository.findByEmail(data.email);

    if (!user) {
      throw new UnauthorizedError("Invalid email or password.");
    }

    const passwordMatches = await bcrypt.compare(data.password, user.passwordHash);

    if (!passwordMatches) {
      throw new UnauthorizedError("Invalid email or password.");
    }

    const token = signAccessToken({
      userId: user.id,
      email: user.email,
      sessionVersion: user.sessionVersion,
    });

    return { user: toSafeUser(user), token };
  },

  // Returns immediately; the work happens in the background. Every outcome
  // (unknown email, cooldown, limit, success, failure) looks identical to
  // the caller.
  requestPasswordReset: (email: string): void => {
    const task: Promise<void> = sendPasswordResetIfAllowed(email)
      .catch((error) => {
        console.error(`Password reset email failed: ${errorCode(error)}`);
      })
      .finally(() => {
        pendingResetEmails.delete(task);
      });
    pendingResetEmails.add(task);
  },

  resetPassword: async (data: { token: string; password: string }): Promise<void> => {
    // Hashed BEFORE the database step: the slow work never holds a lock, and
    // valid and invalid links take the same time to answer.
    const passwordHash = await bcrypt.hash(data.password, SALT_ROUNDS);

    const consumed = await authRepository.consumePasswordResetToken({
      tokenHash: hashResetToken(data.token),
      passwordHash,
      now: new Date(),
    });

    if (!consumed) {
      throw new ValidationError(INVALID_RESET_LINK_MESSAGE);
    }
  },
};
