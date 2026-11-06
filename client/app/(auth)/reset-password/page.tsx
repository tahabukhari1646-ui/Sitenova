"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState, useSyncExternalStore, type SubmitEvent } from "react";

import { Button, buttonVariants } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { resetPassword } from "@/features/auth/api";
import { useAuth } from "@/features/auth/AuthContext";
import { ApiError } from "@/lib/api-client";

const MIN_PASSWORD_LENGTH = 8;
const TOKEN_IN_HASH = /^#token=([A-Za-z0-9_-]{43})$/;

// The token lives after "#" -- browser-only, never sent to any server. It is
// remembered here once read, because the address bar is cleaned right after.
let rememberedToken: string | null = null;

function getTokenSnapshot(): string | null {
  const match = TOKEN_IN_HASH.exec(window.location.hash);
  if (match) rememberedToken = match[1];
  return rememberedToken;
}

// undefined = "not read yet" (server render and first hydration pass).
function getServerTokenSnapshot(): string | null | undefined {
  return undefined;
}

function subscribeNever() {
  return () => {};
}

export default function ResetPasswordPage() {
  const router = useRouter();
  const { logout } = useAuth();
  const token = useSyncExternalStore<string | null | undefined>(
    subscribeNever,
    getTokenSnapshot,
    getServerTokenSnapshot
  );
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [apiError, setApiError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  // Remove "#token=..." from the address bar (and so from this history entry)
  // as soon as it has been read.
  useEffect(() => {
    if (token && window.location.hash) {
      window.history.replaceState(null, "", window.location.pathname);
    }
  }, [token]);

  async function handleSubmit(event: SubmitEvent) {
    event.preventDefault();
    if (!token) return;
    setApiError(null);

    if (password.length < MIN_PASSWORD_LENGTH) {
      setFieldError(`Password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
      return;
    }
    if (password !== confirm) {
      setFieldError("The two passwords do not match.");
      return;
    }
    setFieldError(null);
    setIsSubmitting(true);

    try {
      await resetPassword({ token, password });
      rememberedToken = null;
      // Every existing session was just invalidated by the backend; clear this
      // browser's copy too, then sign in fresh with the new password.
      logout();
      router.replace("/login?reset=success");
    } catch (err) {
      setApiError(
        err instanceof ApiError ? err.message : "Something went wrong. Please try again."
      );
      setIsSubmitting(false);
    }
  }

  if (token === undefined) {
    return (
      <Card className="gap-2 p-6">
        <p className="text-sm text-muted-foreground">Checking your link...</p>
      </Card>
    );
  }

  if (token === null) {
    return (
      <Card className="gap-4 p-6">
        <div className="flex flex-col gap-1">
          <h1 className="text-2xl font-semibold tracking-tight">Link not valid</h1>
          <p className="text-sm text-muted-foreground">
            This reset link is invalid or has expired. Please request a new one.
          </p>
        </div>
        <Link href="/forgot-password" className={buttonVariants({})}>
          Request a new link
        </Link>
      </Card>
    );
  }

  return (
    <Card className="gap-6 p-6">
      <div className="flex flex-col gap-1">
        <h1 className="text-2xl font-semibold tracking-tight">Choose a new password</h1>
        <p className="text-sm text-muted-foreground">
          After this, you will be signed out everywhere and can sign in with the new password.
        </p>
      </div>

      <form onSubmit={handleSubmit} noValidate className="flex flex-col gap-4">
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="password">New password</Label>
          <Input
            id="password"
            name="password"
            type="password"
            autoComplete="new-password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
          />
          <p className="text-xs text-muted-foreground">At least {MIN_PASSWORD_LENGTH} characters.</p>
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="confirm">Confirm new password</Label>
          <Input
            id="confirm"
            name="confirm"
            type="password"
            autoComplete="new-password"
            value={confirm}
            onChange={(event) => setConfirm(event.target.value)}
          />
        </div>

        {(fieldError ?? apiError) && (
          <p role="alert" className="text-sm text-destructive">
            {fieldError ?? apiError}
          </p>
        )}

        <Button type="submit" disabled={isSubmitting}>
          {isSubmitting ? "Saving..." : "Set new password"}
        </Button>
      </form>

      <p className="text-sm text-muted-foreground">
        Link not working?{" "}
        <Link href="/forgot-password" className="font-medium text-primary underline-offset-4 hover:underline">
          Request a new one
        </Link>
      </p>
    </Card>
  );
}
