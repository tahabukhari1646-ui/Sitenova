import { monitorService } from "./service";
import { hasInternetConnectivity } from "./connectivity";
import { isNoAnswerFailure } from "./status";
import type { CheckResult } from "./types";

// Stage U1: at most this many websites are checked at the same time. Keeps a
// cycle short when many websites time out (each check can wait up to
// REQUEST_TIMEOUT_MS), without opening a burst of connections at once.
const MAX_PARALLEL_CHECKS = 5;

// Stage U1b: "mass failure" rule for an UNSTABLE connection. When SiteNova's
// internet flickers, the "is SiteNova online?" check can get lucky (one
// reference address answers in a good second) while most websites got no
// answer. Many unrelated websites never all go silent in the same minute, so
// when at least MASS_FAILURE_MIN_WEBSITES got no answer AND they are at least
// half of everything checked, the problem is our connection: those no-answer
// results are discarded even if the online check passed. Below 3 websites
// the rule can't tell "us" from "them", so only the online check decides.
const MASS_FAILURE_MIN_WEBSITES = 3;

function isMassNoAnswerFailure(results: CheckResult[]): boolean {
  const noAnswer = results.filter(isNoAnswerFailure).length;
  return noAnswer >= MASS_FAILURE_MIN_WEBSITES && noAnswer * 2 >= results.length;
}

// Stage U1: same-process overlap guard, mirroring seo/worker.ts. If a cycle
// is still running when the next minute's tick fires, the new tick is
// skipped -- two cycles saving results for the same website at once would
// interleave consecutiveFailures updates out of checkedAt order. Like the
// SEO guard, it does not cover several server processes (that would need a
// distributed lock).
let isCycleRunning = false;

interface CycleChecks {
  results: CheckResult[];
  // Started the moment the first no-answer failure arrives, while the other
  // websites are still being checked -- so "is SiteNova online?" is measured
  // in the same seconds as the failures. null = nothing failed without an
  // answer, so no extra request was made.
  connectivity: Promise<boolean> | null;
}

async function checkAllWebsites(websites: { id: string; url: string }[]): Promise<CycleChecks> {
  const results: CheckResult[] = [];
  let connectivity: Promise<boolean> | null = null;
  let nextIndex = 0;

  // Each lane takes the next unchecked website until none are left, so at
  // most MAX_PARALLEL_CHECKS requests are in flight at any moment.
  async function lane(): Promise<void> {
    while (nextIndex < websites.length) {
      const website = websites[nextIndex++];
      try {
        const result = await monitorService.checkWebsite(website.id, website.url);
        results.push(result);
        if (connectivity === null && isNoAnswerFailure(result)) {
          connectivity = hasInternetConnectivity();
        }
      } catch (error) {
        console.error(
          `Monitoring check failed for website ${website.id}:`,
          error instanceof Error ? error.message : "Unknown error"
        );
      }
    }
  }

  const laneCount = Math.min(MAX_PARALLEL_CHECKS, websites.length);
  await Promise.all(Array.from({ length: laneCount }, () => lane()));

  return { results, connectivity };
}

// Stage 15.8 (kept): one website's failure never stops the cycle for the
// others -- a save can genuinely throw (the incidents_website_open_unique
// index rejects a losing transaction, fully rolled back), and any
// single-website error must stay isolated. Only the message is logged,
// never a raw driver/Prisma error object.
//
// Stage U1: check every website FIRST, then decide, then save. If anything
// got no answer and SiteNova itself turned out to be offline, those
// no-answer results say nothing about the websites and are discarded --
// never saved, never counted toward an incident. Real answers (2xx-5xx) are
// always kept.
export async function runMonitoringCycle(): Promise<void> {
  if (isCycleRunning) {
    console.log("Monitoring cycle skipped: previous cycle is still running.");
    return;
  }

  isCycleRunning = true;
  try {
    const websites = await monitorService.getActiveWebsites();
    const { results, connectivity } = await checkAllWebsites(websites);

    let toSave = results;
    if (connectivity !== null) {
      const reason = isMassNoAnswerFailure(results)
        ? "most websites got no answer at the same time, so this server's connection is unstable"
        : !(await connectivity)
          ? "this server has no internet connection"
          : null;
      if (reason !== null) {
        toSave = results.filter((result) => !isNoAnswerFailure(result));
        console.warn(`Monitoring: ${results.length - toSave.length} check(s) discarded -- ${reason}.`);
      }
    }

    for (const result of toSave) {
      try {
        await monitorService.saveCheckResult(result);
      } catch (error) {
        console.error(
          `Monitoring check failed for website ${result.websiteId}:`,
          error instanceof Error ? error.message : "Unknown error"
        );
      }
    }
  } finally {
    isCycleRunning = false;
  }
}
