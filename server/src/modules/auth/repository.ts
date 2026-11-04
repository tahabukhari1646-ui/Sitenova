import { prisma } from "../../config/prisma";
import { Prisma } from "../../generated/prisma/client";
import { CreateUserData } from "./types";

// SELECT ... FOR UPDATE: holds this user's row until the transaction ends,
// so every reset operation for one user runs one at a time.
async function lockUser(tx: Prisma.TransactionClient, userId: string): Promise<void> {
  await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;
}

export const authRepository = {
  findByEmail: (email: string) => {
    return prisma.user.findUnique({ where: { email } });
  },
  create: async (data: CreateUserData) => {
    try {
      return await prisma.user.create({ data });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
        return null;
      }
      throw error;
    }
  },
  // Stage A: the user's current session number, read on every authenticated
  // request. Primary-key lookup, one column. null = the user no longer exists.
  findSessionVersion: async (userId: string): Promise<number | null> => {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { sessionVersion: true },
    });
    return user?.sessionVersion ?? null;
  },

  // --- Stage A: password-reset links ------------------------------------
  // Lock order everywhere: the users row FIRST, then auth_tokens rows. Every
  // function that touches both follows it, so two operations on the same
  // user can never deadlock.

  // Issues a new link unless the cooldown or hourly limit applies. All
  // requests for one user queue on the row lock, so "count, then insert"
  // can never interleave. Returns null when no link may be issued.
  issuePasswordResetToken: (input: {
    userId: string;
    tokenHash: string;
    now: Date;
    expiresAt: Date;
    cooldownMs: number;
    hourlyLimit: number;
  }) => {
    return prisma.$transaction(async (tx) => {
      await lockUser(tx, input.userId);

      const oneHourAgo = new Date(input.now.getTime() - 60 * 60 * 1000);
      const recent = await tx.authToken.findMany({
        where: { userId: input.userId, type: "PASSWORD_RESET", createdAt: { gt: oneHourAgo } },
        orderBy: { createdAt: "desc" },
        select: { createdAt: true },
      });
      if (recent.length >= input.hourlyLimit) return null;
      if (recent[0] && input.now.getTime() - recent[0].createdAt.getTime() < input.cooldownMs) return null;

      // A new link cancels every older one that is still usable.
      await tx.authToken.updateMany({
        where: { userId: input.userId, type: "PASSWORD_RESET", usedAt: null, revokedAt: null },
        data: { revokedAt: input.now },
      });

      return tx.authToken.create({
        data: {
          userId: input.userId,
          type: "PASSWORD_RESET",
          tokenHash: input.tokenHash,
          expiresAt: input.expiresAt,
          createdAt: input.now,
        },
        select: { id: true },
      });
    });
  },

  // Cancels one link whose email could not be sent, so no live link exists
  // that nobody received. A no-op if it was already used or cancelled.
  revokePasswordResetToken: async (id: string, now: Date): Promise<void> => {
    await prisma.authToken.updateMany({
      where: { id, usedAt: null, revokedAt: null },
      data: { revokedAt: now },
    });
  },

  // Uses a link and sets the new password, all-or-nothing. Returns false for
  // any unusable link (unknown, expired, used, cancelled) -- the caller shows
  // one generic message. Concurrent attempts on the same link: the second
  // waits for the user lock, then re-checks and finds it used.
  consumePasswordResetToken: (input: { tokenHash: string; passwordHash: string; now: Date }) => {
    return prisma.$transaction(async (tx) => {
      const found = await tx.authToken.findUnique({
        where: { tokenHash: input.tokenHash },
        select: { userId: true },
      });
      if (!found) return false;

      await lockUser(tx, found.userId);

      const claimed = await tx.authToken.updateMany({
        where: {
          tokenHash: input.tokenHash,
          type: "PASSWORD_RESET",
          usedAt: null,
          revokedAt: null,
          expiresAt: { gt: input.now },
        },
        data: { usedAt: input.now },
      });
      if (claimed.count !== 1) return false;

      // New password + every existing session invalidated, in one step.
      await tx.user.update({
        where: { id: found.userId },
        data: { passwordHash: input.passwordHash, sessionVersion: { increment: 1 } },
      });

      // Any other outstanding reset link for this user stops working too.
      await tx.authToken.updateMany({
        where: { userId: found.userId, type: "PASSWORD_RESET", usedAt: null, revokedAt: null },
        data: { revokedAt: input.now },
      });

      return true;
    });
  },
};
