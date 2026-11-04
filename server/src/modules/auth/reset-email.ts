import { escapeHtml } from "../email-delivery/html";
import type { EmailSendInput } from "../../integrations/email/provider";

const BRAND = "Sentinel AI";

export interface PasswordResetEmailInput {
  to: string;
  resetLink: string; // from buildPasswordResetLink -- never null here
  expiresInMinutes: number;
  idempotencyKey: string; // the AuthToken row id, so a provider retry never sends twice
}

// Stage A: the password-reset email. Mirrors email-delivery/templates.ts:
// a single-column table, inline styles only, no scripts, images, external
// CSS/fonts or tracking pixels, and every dynamic value passed through
// escapeHtml. Deliberately contains no name, email address or account detail.
export function buildPasswordResetEmail(input: PasswordResetEmailInput): EmailSendInput {
  const subject = `Reset your ${BRAND} password`;
  const link = escapeHtml(input.resetLink);
  const minutes = escapeHtml(String(input.expiresInMinutes));

  const html = `<!doctype html>
<html>
  <body style="margin:0;padding:0;background-color:#f3f4f6;font-family:Arial,Helvetica,sans-serif;color:#111827;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="padding:24px 0;">
      <tr>
        <td align="center">
          <table role="presentation" width="480" cellpadding="0" cellspacing="0" style="background-color:#ffffff;border-radius:8px;padding:24px;">
            <tr><td style="font-size:13px;color:#6b7280;padding-bottom:16px;">${escapeHtml(BRAND)} &middot; Account security</td></tr>
            <tr><td style="font-size:18px;font-weight:bold;padding-bottom:12px;">Reset your password</td></tr>
            <tr><td style="font-size:14px;line-height:20px;padding-bottom:12px;">We received a request to reset the password for your ${escapeHtml(BRAND)} account. This link works once and expires in ${minutes} minutes.</td></tr>
            <tr><td><p style="margin:12px 0 20px 0;"><a href="${link}" style="display:inline-block;padding:10px 16px;background-color:#111827;color:#ffffff;text-decoration:none;border-radius:6px;font-size:14px;">Reset password</a></p></td></tr>
            <tr><td style="font-size:12px;line-height:18px;color:#6b7280;padding-bottom:12px;">If the button does not work, copy this link into your browser:<br>${link}</td></tr>
            <tr><td style="font-size:12px;line-height:18px;color:#6b7280;">If you did not ask to reset your password, you can ignore this email. Your password will not change.</td></tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>`;

  const text = [
    `${BRAND} - Account security`,
    "",
    "Reset your password",
    "",
    `We received a request to reset the password for your ${BRAND} account. This link works once and expires in ${input.expiresInMinutes} minutes.`,
    "",
    `Reset password: ${input.resetLink}`,
    "",
    "If you did not ask to reset your password, you can ignore this email. Your password will not change.",
  ].join("\n");

  return { to: input.to, subject, html, text, idempotencyKey: input.idempotencyKey };
}
