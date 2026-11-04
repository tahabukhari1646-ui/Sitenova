import { LoginInput, RegisterInput } from "./types";
import { isWellFormedResetToken } from "./reset-tokens";

type ValidationResult =
  | { valid: true; data: RegisterInput }
  | { valid: false; error: string };

type LoginValidationResult =
  | { valid: true; data: LoginInput }
  | { valid: false; error: string };

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MIN_PASSWORD_LENGTH = 8;

// Stage A: the single message for every unusable reset link -- malformed,
// unknown, expired, used or cancelled -- so a response never reveals which.
export const INVALID_RESET_LINK_MESSAGE =
  "This reset link is invalid or has expired. Please request a new one.";

export const authValidation = {
  validateRegister: (body: unknown): ValidationResult => {
    if (typeof body !== "object" || body === null) {
      return { valid: false, error: "Request body must be an object." };
    }

    const { name, email, password } = body as Record<string, unknown>;

    if (typeof name !== "string" || name.trim().length === 0) {
      return { valid: false, error: "'name' is required and must be a non-empty string." };
    }

    if (typeof email !== "string" || !EMAIL_REGEX.test(email)) {
      return { valid: false, error: "'email' is required and must be a valid email address." };
    }

    if (typeof password !== "string" || password.length < MIN_PASSWORD_LENGTH) {
      return {
        valid: false,
        error: `'password' is required and must be at least ${MIN_PASSWORD_LENGTH} characters long.`,
      };
    }

    return {
      valid: true,
      data: { name: name.trim(), email: email.trim().toLowerCase(), password },
    };
  },
  validateLogin: (body: unknown): LoginValidationResult => {
    if (typeof body !== "object" || body === null) {
      return { valid: false, error: "Request body must be an object." };
    }

    const { email, password } = body as Record<string, unknown>;

    if (typeof email !== "string" || !EMAIL_REGEX.test(email)) {
      return { valid: false, error: "'email' is required and must be a valid email address." };
    }

    if (typeof password !== "string" || password.length === 0) {
      return { valid: false, error: "'password' is required." };
    }

    return {
      valid: true,
      data: { email: email.trim().toLowerCase(), password },
    };
  },
  validateForgotPassword: (
    body: unknown
  ): { valid: true; data: { email: string } } | { valid: false; error: string } => {
    if (typeof body !== "object" || body === null) {
      return { valid: false, error: "Request body must be an object." };
    }

    const { email } = body as Record<string, unknown>;

    if (typeof email !== "string" || !EMAIL_REGEX.test(email)) {
      return { valid: false, error: "'email' is required and must be a valid email address." };
    }

    return { valid: true, data: { email: email.trim().toLowerCase() } };
  },
  validateResetPassword: (
    body: unknown
  ): { valid: true; data: { token: string; password: string } } | { valid: false; error: string } => {
    if (typeof body !== "object" || body === null) {
      return { valid: false, error: "Request body must be an object." };
    }

    const { token, password } = body as Record<string, unknown>;

    // Checked first: a bad link is reported the same way whether or not the
    // password is also bad, and never says what was wrong with the token.
    if (!isWellFormedResetToken(token)) {
      return { valid: false, error: INVALID_RESET_LINK_MESSAGE };
    }

    if (typeof password !== "string" || password.length < MIN_PASSWORD_LENGTH) {
      return {
        valid: false,
        error: `'password' is required and must be at least ${MIN_PASSWORD_LENGTH} characters long.`,
      };
    }

    return { valid: true, data: { token, password } };
  },
};
