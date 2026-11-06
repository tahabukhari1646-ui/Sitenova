import type { User } from "@/types";

export interface RegisterInput {
  name: string;
  email: string;
  password: string;
}

export interface LoginInput {
  email: string;
  password: string;
}

export interface RegisterResult {
  user: User;
}

export interface AuthResult {
  user: User;
  token: string;
}

// Stage A: password reset. Both endpoints answer with a fixed message only --
// never a token (the user logs in again after resetting).
export interface ForgotPasswordInput {
  email: string;
}

export interface ResetPasswordInput {
  token: string;
  password: string;
}

export interface MessageResult {
  message: string;
}
