"use client";

import Link from "next/link";
import { useState, type SubmitEvent } from "react";

import { Button, buttonVariants } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { requestPasswordReset } from "@/features/auth/api";
import { ApiError } from "@/lib/api-client";

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export default function ForgotPasswordPage() {
  const [email, setEmail] = useState("");
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [apiError, setApiError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [doneMessage, setDoneMessage] = useState<string | null>(null);

  async function handleSubmit(event: SubmitEvent) {
    event.preventDefault();
    setApiError(null);

    if (!EMAIL_REGEX.test(email)) {
      setFieldError("Enter a valid email address.");
      return;
    }
    setFieldError(null);
    setIsSubmitting(true);

    try {
      const result = await requestPasswordReset({ email });
      // The backend gives the same answer whether or not the account exists,
      // so this screen never reveals it either.
      setDoneMessage(result.message);
    } catch (err) {
      setApiError(
        err instanceof ApiError ? err.message : "Something went wrong. Please try again."
      );
    } finally {
      setIsSubmitting(false);
    }
  }

  if (doneMessage) {
    return (
      <Card className="gap-4 p-6">
        <div className="flex flex-col gap-1">
          <h1 className="text-2xl font-semibold tracking-tight">Check your email</h1>
          <p className="text-sm text-muted-foreground">{doneMessage}</p>
          <p className="text-sm text-muted-foreground">
            The link works once and expires in 30 minutes. If nothing arrives, check
            your spam folder or try again in a minute.
          </p>
        </div>
        <Link href="/login" className={buttonVariants({})}>
          Back to sign in
        </Link>
      </Card>
    );
  }

  return (
    <Card className="gap-6 p-6">
      <div className="flex flex-col gap-1">
        <h1 className="text-2xl font-semibold tracking-tight">Forgot your password?</h1>
        <p className="text-sm text-muted-foreground">
          Enter your account&apos;s email and we&apos;ll send you a link to choose a new password.
        </p>
      </div>

      <form onSubmit={handleSubmit} noValidate className="flex flex-col gap-4">
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="email">Email</Label>
          <Input
            id="email"
            name="email"
            type="email"
            autoComplete="email"
            value={email}
            onChange={(event) => setEmail(event.target.value)}
          />
        </div>

        {(fieldError ?? apiError) && (
          <p role="alert" className="text-sm text-destructive">
            {fieldError ?? apiError}
          </p>
        )}

        <Button type="submit" disabled={isSubmitting}>
          {isSubmitting ? "Sending..." : "Send reset link"}
        </Button>
      </form>

      <p className="text-sm text-muted-foreground">
        Remembered it?{" "}
        <Link href="/login" className="font-medium text-primary underline-offset-4 hover:underline">
          Sign in
        </Link>
      </p>
    </Card>
  );
}
