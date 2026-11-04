import { Request, Response } from "express";
import { authValidation } from "./validation";
import { authService } from "./service";
import { ValidationError } from "../../errors/AppError";

// Stage A: the one response for every forgot-password request with a
// well-formed email -- known, unknown, cooldown, limit, success or failure.
const FORGOT_PASSWORD_MESSAGE =
  "If an account exists for that email, a password reset link has been sent.";
const RESET_PASSWORD_SUCCESS_MESSAGE = "Your password has been reset. Please log in.";

export const authController = {
  register: async (req: Request, res: Response) => {
    const result = authValidation.validateRegister(req.body);

    if (!result.valid) {
      throw new ValidationError(result.error);
    }

    const user = await authService.register(result.data);

    res.status(201).json({ success: true, user });
  },
  login: async (req: Request, res: Response) => {
    const result = authValidation.validateLogin(req.body);

    if (!result.valid) {
      throw new ValidationError(result.error);
    }

    const { user, token } = await authService.login(result.data);

    res.status(200).json({ success: true, user, token });
  },
  forgotPassword: async (req: Request, res: Response) => {
    const result = authValidation.validateForgotPassword(req.body);

    if (!result.valid) {
      throw new ValidationError(result.error);
    }

    // Starts the work in the background and returns at once -- the answer
    // never waits on (or reveals) the account lookup or the email send.
    authService.requestPasswordReset(result.data.email);

    res.status(200).json({ success: true, message: FORGOT_PASSWORD_MESSAGE });
  },
  resetPassword: async (req: Request, res: Response) => {
    const result = authValidation.validateResetPassword(req.body);

    if (!result.valid) {
      throw new ValidationError(result.error);
    }

    await authService.resetPassword(result.data);

    // No token is issued: the user must log in with the new password.
    res.status(200).json({ success: true, message: RESET_PASSWORD_SUCCESS_MESSAGE });
  },
};
