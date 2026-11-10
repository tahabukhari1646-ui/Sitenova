// Stage L1: robots.txt rules (RFC 9309), used ONLY to decide which of the
// customer's own pages the crawler may open to look for more links. Every
// link found is still checked; a disallowed page is simply not crawled.
// Pure -- the file itself is fetched by the crawler (L2).

// Matched case-insensitively against each "User-agent:" line. Our requests
// identify as "SentinelAI/1.0 Website Monitor" (safeFetch DEFAULT_USER_AGENT).
export const CRAWLER_USER_AGENT_TOKEN = "sentinelai";

// Longer patterns are ignored: no real rule needs them, and they would only
// make matching slower.
const MAX_PATTERN_LENGTH = 1_024;

interface RobotsRule {
  allow: boolean;
  pattern: string;
}

interface RobotsGroup {
  agents: string[];
  rules: RobotsRule[];
}

export interface RobotsRules {
  // pathAndQuery: the URL's path plus its query string, e.g. "/shop?page=2".
  isAllowed(pathAndQuery: string): boolean;
}

// "*" matches any run of characters; a final "$" means "the path ends here".
// Without "$", a pattern matches any path that starts with it. Iterative
// (no regular expressions), so a hostile pattern cannot cause runaway
// backtracking.
function patternMatches(pattern: string, path: string): boolean {
  const anchored = pattern.endsWith("$");
  const p = anchored ? pattern.slice(0, -1) : `${pattern}*`;

  let pi = 0;
  let si = 0;
  let star = -1;
  let mark = 0;
  while (si < path.length) {
    if (pi < p.length && p[pi] === "*") {
      star = pi++;
      mark = si;
    } else if (pi < p.length && p[pi] === path[si]) {
      pi++;
      si++;
    } else if (star !== -1) {
      pi = star + 1;
      si = ++mark;
    } else {
      return false;
    }
  }
  while (pi < p.length && p[pi] === "*") pi++;
  return pi === p.length;
}

export function parseRobotsTxt(text: string, userAgentToken = CRAWLER_USER_AGENT_TOKEN): RobotsRules {
  const groups: RobotsGroup[] = [];
  let current: RobotsGroup | null = null;
  let collectingAgents = false;

  for (const rawLine of text.split(/\r\n|\r|\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    const colon = line.indexOf(":");
    if (colon === -1) continue;
    const field = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();

    if (field === "user-agent") {
      // Consecutive User-agent lines share one group of rules.
      if (!current || !collectingAgents) {
        current = { agents: [], rules: [] };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
      collectingAgents = true;
    } else if (field === "allow" || field === "disallow") {
      collectingAgents = false;
      // Rules before any User-agent line belong to no group; an empty
      // "Disallow:" means "nothing is disallowed".
      if (!current || value === "" || value.length > MAX_PATTERN_LENGTH) continue;
      current.rules.push({ allow: field === "allow", pattern: value });
    }
    // Sitemap:, Crawl-delay: and unknown fields neither add rules nor end a group.
  }

  // Our own group(s) if any name us, otherwise the "*" group(s). Groups for
  // the same agent are combined.
  const token = userAgentToken.toLowerCase();
  const ours = groups.filter((group) => group.agents.includes(token));
  const chosen = ours.length > 0 ? ours : groups.filter((group) => group.agents.includes("*"));
  const rules = chosen.flatMap((group) => group.rules);

  return {
    isAllowed(pathAndQuery: string): boolean {
      if (pathAndQuery === "/robots.txt") return true;
      // The most specific (longest) matching rule wins; on a tie, Allow wins.
      let best: RobotsRule | null = null;
      for (const rule of rules) {
        if (!patternMatches(rule.pattern, pathAndQuery)) continue;
        if (
          !best ||
          rule.pattern.length > best.pattern.length ||
          (rule.pattern.length === best.pattern.length && rule.allow)
        ) {
          best = rule;
        }
      }
      return best ? best.allow : true;
    },
  };
}
