import { safeFetch } from "../../utils/safeFetch";

// Stage U1: "is it the website, or is it us?" Before a failed uptime check is
// believed, SiteNova asks whether IT can reach the internet at all. Reference
// addresses are run by large providers and are almost never all down at once.
// Their hostnames need DNS too, so a broken resolver on our side also reads as
// "offline" here.
const DEFAULT_CONNECTIVITY_URLS = [
  "https://www.google.com/generate_204",
  "https://www.cloudflare.com/cdn-cgi/trace",
  "https://www.msftconnecttest.com/connecttest.txt",
];
const CONNECTIVITY_TIMEOUT_MS = 5_000;

// Optional override (comma-separated), e.g. for a deployment that prefers
// other reference addresses. Blank or empty falls back to the defaults.
function connectivityUrls(): string[] {
  const urls = (process.env.MONITOR_CONNECTIVITY_URLS ?? "")
    .split(",")
    .map((url) => url.trim())
    .filter((url) => url.length > 0);
  return urls.length > 0 ? urls : DEFAULT_CONNECTIVITY_URLS;
}

// Tests run without internet; the preload switches this check off. Honoured
// ONLY when NODE_ENV is "test" -- it can never disable the check elsewhere.
function isSwitchedOffForTests(): boolean {
  return process.env.NODE_ENV === "test" && process.env.MONITOR_CONNECTIVITY_CHECK === "off";
}

// true = at least one reference address answered with ANY HTTP status (the
// request left this server and came back). false = none answered in time.
// Every request goes through safeFetch (SSRF rules, timeout), headers only.
export async function hasInternetConnectivity(): Promise<boolean> {
  if (isSwitchedOffForTests()) return true;

  try {
    await Promise.any(
      connectivityUrls().map((url) =>
        safeFetch(url, { timeoutMs: CONNECTIVITY_TIMEOUT_MS, discardBody: true })
      )
    );
    return true;
  } catch {
    return false;
  }
}
