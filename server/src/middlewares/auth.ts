import { Request, Response, NextFunction } from "express";
import { verifyAccessToken, type AccessTokenPayload } from "../utils/jwt";
import { UnauthorizedError } from "../errors/AppError";
import { authRepository } from "../modules/auth/repository";

export const authenticate = async (req: Request, res: Response, next: NextFunction) => {
  // Several routers share the /websites prefix and each runs this middleware.
  // req.user is only ever set below, after THIS request's token passed every
  // check -- so a second run on the same request has nothing new to verify.
  if (req.user) {
    next();
    return;
  }

  const authHeader = req.headers.authorization;

  if (!authHeader) {
    throw new UnauthorizedError("Authorization header is missing.");
  }

  const [scheme, token] = authHeader.split(" ");

  if (scheme !== "Bearer" || !token) {
    throw new UnauthorizedError("Authorization header must be in the format 'Bearer <token>'.");
  }

  let payload: AccessTokenPayload;
  try {
    payload = verifyAccessToken(token);
  } catch {
    throw new UnauthorizedError("Invalid or expired token.");
  }

  // Stage A: the token must carry the user's CURRENT session number. A
  // password reset increments it, so every older token fails here. A deleted
  // user (null) fails too. Same message as every other bad token.
  const currentVersion = await authRepository.findSessionVersion(payload.userId);
  if (currentVersion === null || currentVersion !== payload.sessionVersion) {
    throw new UnauthorizedError("Invalid or expired token.");
  }

  req.user = payload;
  next();
};
