import { apiFetch } from "@/lib/api-client";
import type {
  AuthResult,
  ForgotPasswordInput,
  LoginInput,
  MessageResult,
  RegisterInput,
  RegisterResult,
  ResetPasswordInput,
} from "./types";

export function registerUser(input: RegisterInput): Promise<RegisterResult> {
  return apiFetch<RegisterResult>("/auth/register", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function loginUser(input: LoginInput): Promise<AuthResult> {
  return apiFetch<AuthResult>("/auth/login", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function requestPasswordReset(input: ForgotPasswordInput): Promise<MessageResult> {
  return apiFetch<MessageResult>("/auth/forgot-password", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

// The raw token travels ONLY here: in the body of one POST to our own backend.
export function resetPassword(input: ResetPasswordInput): Promise<MessageResult> {
  return apiFetch<MessageResult>("/auth/reset-password", {
    method: "POST",
    body: JSON.stringify(input),
  });
}
