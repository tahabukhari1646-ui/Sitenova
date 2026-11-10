import type { RedirectHop, SafeFetchErrorCode } from "../../utils/safeFetch";

// Stage L1: what one checked link means. Pure -- no network, no database.
// "Broken" requires certainty: only a definite 404/410 answer is broken at
// once; temporary-looking failures are warnings until they repeat in the
// next completed scan (confirmWithPreviousScan). L2's database enum must use
// exactly these names.
export type LinkStatus =
  | "OK"
  | "REDIRECT"
  | "BROKEN"
  | "HTTP_ERROR" // the site answered with an error (5xx, or an unexpected 4xx)
  | "UNREACHABLE" // no answer: DNS failure, timeout, connection failure
  | "RESTRICTED" // blocked to robots (401, 403, 429, 999), not broken
  | "SKIPPED_UNSAFE" // private/internal address or unsafe redirect -- refused
  | "REDIRECT_LOOP";

// The final result of checking one link: either the answer safeFetch
// returned (after following redirects), or the error code it threw.
export type LinkCheckOutcome =
  | { kind: "response"; statusCode: number; requestedUrl: string; finalUrl: string; redirectChain: RedirectHop[] }
  | { kind: "error"; errorCode: SafeFetchErrorCode };

const GONE_STATUS_CODES = new Set([404, 410]);
// 999 is LinkedIn's (and some others') answer to automated requests.
const RESTRICTED_STATUS_CODES = new Set([401, 403, 429, 999]);
const REQUEST_TIMEOUT_STATUS = 408;
export const LONG_REDIRECT_CHAIN = 3;

function isSuccess(statusCode: number): boolean {
  return statusCode >= 200 && statusCode < 300;
}

function classifyError(code: SafeFetchErrorCode): LinkStatus {
  switch (code) {
    case "BLOCKED_DESTINATION":
    case "INVALID_URL":
    case "UNSUPPORTED_PROTOCOL":
    case "CREDENTIALS_NOT_ALLOWED":
      return "SKIPPED_UNSAFE";
    case "TOO_MANY_REDIRECTS":
      return "REDIRECT_LOOP";
    case "INVALID_REDIRECT":
      return "HTTP_ERROR"; // the site answered with a redirect we cannot follow
    case "DNS_FAILURE":
    case "TIMEOUT":
    case "NETWORK_FAILURE":
      return "UNREACHABLE";
    case "RESPONSE_TOO_LARGE":
    case "DISALLOWED_CONTENT_TYPE":
      // Cannot happen for link checks (headers only, no content-type filter);
      // kept safe anyway: a warning, never "broken".
      return "UNREACHABLE";
  }
}

export function classifyLinkCheck(outcome: LinkCheckOutcome): LinkStatus {
  if (outcome.kind === "error") return classifyError(outcome.errorCode);

  const { statusCode } = outcome;
  if (isSuccess(statusCode)) return outcome.redirectChain.length > 0 ? "REDIRECT" : "OK";
  if (GONE_STATUS_CODES.has(statusCode)) return "BROKEN";
  if (RESTRICTED_STATUS_CODES.has(statusCode)) return "RESTRICTED";
  if (statusCode === REQUEST_TIMEOUT_STATUS) return "UNREACHABLE";
  return "HTTP_ERROR";
}

// HEAD is only trusted when it clearly succeeded (2xx, after any redirects).
// Anything else is asked again with GET, and the GET result is what counts --
// many servers answer HEAD wrongly (405, 501, even a false 404). Refused
// (unsafe) addresses are not retried: GET would be refused the same way.
export function shouldRetryHeadWithGet(headOutcome: LinkCheckOutcome): boolean {
  if (headOutcome.kind === "response") return !isSuccess(headOutcome.statusCode);
  return classifyError(headOutcome.errorCode) !== "SKIPPED_UNSAFE";
}

// Failures that may be temporary: retried once within the scan, and only
// confirmed as broken by the next scan.
export function isTemporaryFailure(status: LinkStatus): boolean {
  return status === "HTTP_ERROR" || status === "UNREACHABLE";
}

// A temporary failure becomes BROKEN when the same address was already
// failing in the previous COMPLETED scan -- with the same warning, or
// already confirmed BROKEN. Every other status is returned unchanged.
export function confirmWithPreviousScan(current: LinkStatus, previous: LinkStatus | null): LinkStatus {
  if (!isTemporaryFailure(current)) return current;
  return previous === current || previous === "BROKEN" ? "BROKEN" : current;
}

export type RedirectWarning = "LONG_CHAIN" | "HTTPS_DOWNGRADE" | "CROSS_HOST";

// Worth showing on a working redirect: 3+ hops, ending on http:// after
// starting on https://, or ending on a different host.
export function redirectWarnings(outcome: LinkCheckOutcome): RedirectWarning[] {
  if (outcome.kind !== "response" || outcome.redirectChain.length === 0) return [];

  const requested = new URL(outcome.requestedUrl);
  const final = new URL(outcome.finalUrl);
  const warnings: RedirectWarning[] = [];
  if (outcome.redirectChain.length >= LONG_REDIRECT_CHAIN) warnings.push("LONG_CHAIN");
  if (requested.protocol === "https:" && final.protocol === "http:") warnings.push("HTTPS_DOWNGRADE");
  if (requested.hostname.toLowerCase() !== final.hostname.toLowerCase()) warnings.push("CROSS_HOST");
  return warnings;
}
