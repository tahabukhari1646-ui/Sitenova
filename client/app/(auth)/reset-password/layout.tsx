import type { Metadata } from "next";
import type { ReactNode } from "react";

// Stage A: page-level protection for the reset link. Metadata only works in
// Server Components, so it lives here rather than in the (client) page.
//  - referrer "no-referrer": the browser sends no Referer header from this page.
//  - robots noindex: search engines never list a page that only makes sense
//    with a private, one-time link.
export const metadata: Metadata = {
  title: "Reset your password",
  referrer: "no-referrer",
  robots: { index: false, follow: false },
};

export default function ResetPasswordLayout({ children }: { children: ReactNode }) {
  return children;
}
