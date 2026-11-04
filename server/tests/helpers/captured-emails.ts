// Stage A: records what the app asks the MOCK email provider to send, so
// tests can read a reset email and follow its link. Test-only: no app code
// changes, nothing leaves the process (the real mock still runs underneath),
// and stop() always restores the original method.
import { MockEmailProvider } from "../../src/integrations/email/mock-provider";
import type { EmailSendInput } from "../../src/integrations/email/provider";

export interface EmailCapture {
  emails: EmailSendInput[];
  stop(): void;
}

export function captureMockEmails(): EmailCapture {
  const original = MockEmailProvider.prototype.send;
  const emails: EmailSendInput[] = [];

  MockEmailProvider.prototype.send = async function (this: MockEmailProvider, input: EmailSendInput) {
    emails.push({ ...input });
    return original.call(this, input);
  };

  return {
    emails,
    stop: () => {
      MockEmailProvider.prototype.send = original;
    },
  };
}

// The raw token from a reset email's link (".../reset-password#token=<43 chars>").
export function resetTokenFrom(email: EmailSendInput): string {
  const match = /#token=([A-Za-z0-9_-]{43})/.exec(email.text ?? "");
  if (!match) throw new Error("No reset link found in the captured email.");
  return match[1];
}
