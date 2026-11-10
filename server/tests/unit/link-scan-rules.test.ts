// Stage L1: broken link checker building blocks -- address matching, the
// parallel-request limiter, result classification, robots.txt and sitemap
// parsing, and link extraction (shared with the SEO counts). Pure: no
// database, no network.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MAX_LINK_URL_LENGTH, normalizeLinkUrl } from "../../src/utils/linkUrl";
import { createKeyedLimiter, createLimiter } from "../../src/utils/concurrency";
import {
  classifyLinkCheck,
  confirmWithPreviousScan,
  isTemporaryFailure,
  redirectWarnings,
  shouldRetryHeadWithGet,
  type LinkCheckOutcome,
  type LinkStatus,
} from "../../src/modules/link-scan/classify";
import { parseRobotsTxt } from "../../src/modules/link-scan/robots";
import { parseSitemapXml } from "../../src/modules/link-scan/sitemap";
import { extractLinks, parseSeoHtml } from "../../src/modules/seo/parser";
import type { SafeFetchErrorCode } from "../../src/utils/safeFetch";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("normalizeLinkUrl", () => {
  const BASE = "https://example.com/dir/page";

  it("resolves relative links, drops the fragment and the default port, lowercases scheme and host", () => {
    assert.equal(normalizeLinkUrl("/a/./b/../c#top", "https://Example.COM:443/x"), "https://example.com/a/c");
    assert.equal(normalizeLinkUrl("HTTP://EXAMPLE.com:80", BASE), "http://example.com/");
    assert.equal(normalizeLinkUrl("other", BASE), "https://example.com/dir/other");
    assert.equal(normalizeLinkUrl("https://bücher.example/", BASE), "https://xn--bcher-kva.example/");
  });

  it("tidies percent-encoding without changing meaning", () => {
    assert.equal(
      normalizeLinkUrl("https://example.com/%7euser/%2fpath%3f?q=%41%2f", BASE),
      "https://example.com/~user/%2Fpath%3F?q=A%2F"
    );
  });

  it("keeps everything that can be a different page", () => {
    const same = (href: string) => normalizeLinkUrl(href, BASE);
    assert.notEqual(same("http://example.com/about"), same("https://example.com/about"));
    assert.notEqual(same("https://www.example.com/about"), same("https://example.com/about"));
    assert.notEqual(same("/about/"), same("/about"));
    assert.notEqual(same("/About"), same("/about"));
    assert.equal(same("/list?b=2&a=1&utm_source=x"), "https://example.com/list?b=2&a=1&utm_source=x");
    assert.equal(same("https://example.com"), same("https://example.com/"), "the site root is the one exception");
  });

  it("drops an empty trailing ?", () => {
    assert.equal(normalizeLinkUrl("/page?", BASE), "https://example.com/page");
  });

  it("rejects links that are not checkable http(s) addresses", () => {
    for (const href of [
      "mailto:a@b.example",
      "tel:123",
      "javascript:void(0)",
      "ftp://files.example/x",
      "   ",
      "http://[bad",
      "https://user:pass@example.com/",
      `https://example.com/${"a".repeat(MAX_LINK_URL_LENGTH)}`,
    ]) {
      assert.equal(normalizeLinkUrl(href, BASE), null, href);
    }
  });
});

describe("createLimiter / createKeyedLimiter", () => {
  it("never runs more than the limit at once, and returns each task's own result", async () => {
    const limit = createLimiter(2);
    let active = 0;
    let maxActive = 0;
    const results = await Promise.all(
      [1, 2, 3, 4, 5, 6].map((n) =>
        limit(async () => {
          active++;
          maxActive = Math.max(maxActive, active);
          await wait(5);
          active--;
          return n * 10;
        })
      )
    );
    assert.equal(maxActive, 2);
    assert.deepEqual(results, [10, 20, 30, 40, 50, 60]);
  });

  it("starts waiting tasks first come, first served", async () => {
    const limit = createLimiter(1);
    const started: number[] = [];
    await Promise.all(
      [0, 1, 2, 3, 4].map((n) =>
        limit(async () => {
          started.push(n);
          await wait(1);
        })
      )
    );
    assert.deepEqual(started, [0, 1, 2, 3, 4]);
  });

  it("a failing task passes its error back and frees its slot", async () => {
    const limit = createLimiter(1);
    const failing = limit(async () => {
      throw new Error("boom");
    });
    const next = limit(async () => "still runs");
    await assert.rejects(failing, /boom/);
    assert.equal(await next, "still runs");
  });

  it("limits each key separately", async () => {
    const limit = createKeyedLimiter(1);
    const active = new Map<string, number>();
    let maxPerKey = 0;
    let maxOverall = 0;
    const run = (key: string) =>
      limit(key, async () => {
        active.set(key, (active.get(key) ?? 0) + 1);
        maxPerKey = Math.max(maxPerKey, active.get(key)!);
        maxOverall = Math.max(maxOverall, [...active.values()].reduce((a, b) => a + b, 0));
        await wait(5);
        active.set(key, active.get(key)! - 1);
      });
    await Promise.all([run("a"), run("a"), run("b"), run("b")]);
    assert.equal(maxPerKey, 1, "never two at once for the same key");
    assert.equal(maxOverall, 2, "different keys run side by side");
  });

  it("rejects limits that are not positive whole numbers", () => {
    for (const bad of [0, -1, 1.5, Number.NaN]) {
      assert.throws(() => createLimiter(bad), RangeError, String(bad));
      assert.throws(() => createKeyedLimiter(bad), RangeError, String(bad));
    }
  });
});

describe("classifyLinkCheck", () => {
  const response = (
    statusCode: number,
    hops = 0,
    requestedUrl = "https://a.example/x",
    finalUrl = requestedUrl
  ): LinkCheckOutcome => ({
    kind: "response",
    statusCode,
    requestedUrl,
    finalUrl,
    redirectChain: Array.from({ length: hops }, (_, i) => ({ url: `https://a.example/hop${i}`, statusCode: 301 })),
  });
  const error = (errorCode: SafeFetchErrorCode): LinkCheckOutcome => ({ kind: "error", errorCode });

  it("classifies every kind of HTTP answer", () => {
    const cases: [number, LinkStatus][] = [
      [200, "OK"],
      [204, "OK"],
      [404, "BROKEN"],
      [410, "BROKEN"],
      [401, "RESTRICTED"],
      [403, "RESTRICTED"],
      [429, "RESTRICTED"],
      [999, "RESTRICTED"],
      [408, "UNREACHABLE"],
      [500, "HTTP_ERROR"],
      [502, "HTTP_ERROR"],
      [503, "HTTP_ERROR"],
      [400, "HTTP_ERROR"],
      [405, "HTTP_ERROR"],
      [422, "HTTP_ERROR"],
      [301, "HTTP_ERROR"], // a redirect with no Location to follow
    ];
    for (const [code, expected] of cases) assert.equal(classifyLinkCheck(response(code)), expected, String(code));
    assert.equal(classifyLinkCheck(response(200, 1)), "REDIRECT");
    assert.equal(classifyLinkCheck(response(404, 2)), "BROKEN", "a redirect to a missing page is broken");
  });

  it("classifies every safeFetch error code", () => {
    const cases: [SafeFetchErrorCode, LinkStatus][] = [
      ["BLOCKED_DESTINATION", "SKIPPED_UNSAFE"],
      ["INVALID_URL", "SKIPPED_UNSAFE"],
      ["UNSUPPORTED_PROTOCOL", "SKIPPED_UNSAFE"],
      ["CREDENTIALS_NOT_ALLOWED", "SKIPPED_UNSAFE"],
      ["TOO_MANY_REDIRECTS", "REDIRECT_LOOP"],
      ["INVALID_REDIRECT", "HTTP_ERROR"],
      ["DNS_FAILURE", "UNREACHABLE"],
      ["TIMEOUT", "UNREACHABLE"],
      ["NETWORK_FAILURE", "UNREACHABLE"],
      ["RESPONSE_TOO_LARGE", "UNREACHABLE"],
      ["DISALLOWED_CONTENT_TYPE", "UNREACHABLE"],
    ];
    for (const [code, expected] of cases) assert.equal(classifyLinkCheck(error(code)), expected, code);
  });

  it("trusts HEAD only when it clearly succeeded; otherwise asks again with GET", () => {
    assert.equal(shouldRetryHeadWithGet(response(200)), false);
    assert.equal(shouldRetryHeadWithGet(response(200, 2)), false);
    for (const code of [404, 405, 501, 500, 403]) assert.equal(shouldRetryHeadWithGet(response(code)), true, String(code));
    assert.equal(shouldRetryHeadWithGet(error("TIMEOUT")), true);
    assert.equal(shouldRetryHeadWithGet(error("TOO_MANY_REDIRECTS")), true);
    assert.equal(shouldRetryHeadWithGet(error("BLOCKED_DESTINATION")), false, "GET would be refused the same way");
  });

  it("only HTTP_ERROR and UNREACHABLE are temporary", () => {
    const all: LinkStatus[] = ["OK", "REDIRECT", "BROKEN", "HTTP_ERROR", "UNREACHABLE", "RESTRICTED", "SKIPPED_UNSAFE", "REDIRECT_LOOP"];
    assert.deepEqual(all.filter(isTemporaryFailure), ["HTTP_ERROR", "UNREACHABLE"]);
  });

  it("a temporary failure is confirmed broken only by the previous completed scan", () => {
    assert.equal(confirmWithPreviousScan("UNREACHABLE", "UNREACHABLE"), "BROKEN");
    assert.equal(confirmWithPreviousScan("HTTP_ERROR", "HTTP_ERROR"), "BROKEN");
    assert.equal(confirmWithPreviousScan("UNREACHABLE", "BROKEN"), "BROKEN", "still failing after being confirmed");
    assert.equal(confirmWithPreviousScan("UNREACHABLE", "HTTP_ERROR"), "UNREACHABLE", "failing differently");
    assert.equal(confirmWithPreviousScan("UNREACHABLE", null), "UNREACHABLE", "first time seen");
    assert.equal(confirmWithPreviousScan("UNREACHABLE", "OK"), "UNREACHABLE");
    assert.equal(confirmWithPreviousScan("OK", "BROKEN"), "OK", "fixed links are never kept broken");
    assert.equal(confirmWithPreviousScan("BROKEN", null), "BROKEN");
    assert.equal(confirmWithPreviousScan("RESTRICTED", "RESTRICTED"), "RESTRICTED");
  });

  it("flags long chains, https -> http downgrades and moves to another host", () => {
    assert.deepEqual(redirectWarnings(response(200)), []);
    assert.deepEqual(redirectWarnings(error("TIMEOUT")), []);
    assert.deepEqual(redirectWarnings(response(200, 1, "https://a.example/x", "https://a.example/y")), []);
    assert.deepEqual(redirectWarnings(response(200, 3, "https://a.example/x", "https://a.example/y")), ["LONG_CHAIN"]);
    assert.deepEqual(redirectWarnings(response(200, 1, "https://a.example/x", "http://a.example/x")), ["HTTPS_DOWNGRADE"]);
    assert.deepEqual(redirectWarnings(response(200, 1, "https://a.example/x", "https://B.example/x")), ["CROSS_HOST"]);
  });
});

describe("parseRobotsTxt", () => {
  it("allows everything when there are no rules for us", () => {
    assert.equal(parseRobotsTxt("").isAllowed("/anything"), true);
    assert.equal(parseRobotsTxt("User-agent: googlebot\nDisallow: /").isAllowed("/"), true);
    assert.equal(parseRobotsTxt("User-agent: *\nDisallow:").isAllowed("/anything"), true, "empty Disallow");
  });

  it("Disallow is a prefix match", () => {
    const robots = parseRobotsTxt("User-agent: *\nDisallow: /private");
    assert.equal(robots.isAllowed("/private/x"), false);
    assert.equal(robots.isAllowed("/privateer"), false);
    assert.equal(robots.isAllowed("/public"), true);
  });

  it("the most specific rule wins, and Allow wins a tie", () => {
    const robots = parseRobotsTxt("User-agent: *\nDisallow: /blog\nAllow: /blog/public");
    assert.equal(robots.isAllowed("/blog/x"), false);
    assert.equal(robots.isAllowed("/blog/public/1"), true);
    assert.equal(parseRobotsTxt("User-agent: *\nDisallow: /page\nAllow: /page").isAllowed("/page"), true);
  });

  it("supports * wildcards and a final $", () => {
    const pdf = parseRobotsTxt("User-agent: *\nDisallow: /*.pdf$");
    assert.equal(pdf.isAllowed("/files/a.pdf"), false);
    assert.equal(pdf.isAllowed("/files/a.pdf?x=1"), true);
    assert.equal(pdf.isAllowed("/files/a.pdfx"), true);
    const sort = parseRobotsTxt("User-agent: *\nDisallow: /*?sort=");
    assert.equal(sort.isAllowed("/shop?sort=price"), false);
    assert.equal(sort.isAllowed("/shop"), true);
  });

  it("uses our own section over the * section, and consecutive User-agent lines share one", () => {
    const own = parseRobotsTxt("User-agent: *\nDisallow: /\n\nUser-agent: SentinelAI\nDisallow: /admin");
    assert.equal(own.isAllowed("/page"), true);
    assert.equal(own.isAllowed("/admin"), false);
    const shared = parseRobotsTxt("User-agent: googlebot\nUser-agent: sentinelai\nDisallow: /x");
    assert.equal(shared.isAllowed("/x"), false);
    const withSitemap = parseRobotsTxt("User-agent: a\nSitemap: https://x.example/s.xml\nUser-agent: sentinelai\nDisallow: /y");
    assert.equal(withSitemap.isAllowed("/y"), false, "a Sitemap line does not end the group");
  });

  it("ignores comments, case and Windows line endings", () => {
    const robots = parseRobotsTxt("USER-AGENT: *  # everyone\r\nDISALLOW: /secret # hidden\r\n");
    assert.equal(robots.isAllowed("/secret"), false);
    assert.equal(robots.isAllowed("/open"), true);
  });

  it("robots.txt itself is always allowed", () => {
    const robots = parseRobotsTxt("User-agent: *\nDisallow: /");
    assert.equal(robots.isAllowed("/robots.txt"), true);
    assert.equal(robots.isAllowed("/"), false);
  });

  it("a hostile wildcard pattern cannot make matching hang", () => {
    const robots = parseRobotsTxt(`User-agent: *\nDisallow: /${"*a".repeat(500)}b`);
    const started = Date.now();
    assert.equal(robots.isAllowed(`/${"a".repeat(2_000)}`), true);
    assert.ok(Date.now() - started < 1_000, "finished quickly");
  });
});

describe("parseSitemapXml", () => {
  it("reads page addresses: absolute http(s) only, de-duplicated, in order, entities decoded", () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
      <urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
        <url><loc> https://x.example/a </loc><lastmod>2026-01-01</lastmod></url>
        <url><loc>https://x.example/b?p=1&amp;q=2</loc></url>
        <url><loc>https://x.example/a</loc></url>
        <url><loc>/relative</loc></url>
        <url><loc>ftp://x.example/file</loc></url>
        <url></url>
      </urlset>`;
    assert.deepEqual(parseSitemapXml(xml), { kind: "urlset", urls: ["https://x.example/a", "https://x.example/b?p=1&q=2"] });
  });

  it("reads a sitemap index", () => {
    const xml = `<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
        <sitemap><loc>https://x.example/s1.xml</loc></sitemap>
        <sitemap><loc>https://x.example/s2.xml</loc></sitemap>
      </sitemapindex>`;
    assert.deepEqual(parseSitemapXml(xml), { kind: "index", sitemaps: ["https://x.example/s1.xml", "https://x.example/s2.xml"] });
  });

  it("accepts namespace prefixes and capital letters", () => {
    const prefixed = `<sm:urlset xmlns:sm="http://www.sitemaps.org/schemas/sitemap/0.9"><sm:url><sm:loc>https://x.example/p</sm:loc></sm:url></sm:urlset>`;
    assert.deepEqual(parseSitemapXml(prefixed), { kind: "urlset", urls: ["https://x.example/p"] });
    assert.deepEqual(parseSitemapXml("<URLSET><URL><LOC>https://x.example/u</LOC></URL></URLSET>"), {
      kind: "urlset",
      urls: ["https://x.example/u"],
    });
  });

  it("anything that is not a sitemap is 'unknown'", () => {
    assert.deepEqual(parseSitemapXml("<html><body>Not found</body></html>"), { kind: "unknown" });
    assert.deepEqual(parseSitemapXml(""), { kind: "unknown" });
  });

  it("stops at the entry limit", () => {
    const urls = [1, 2, 3, 4, 5].map((n) => `<url><loc>https://x.example/${n}</loc></url>`).join("");
    const parsed = parseSitemapXml(`<urlset>${urls}</urlset>`, 3);
    assert.deepEqual(parsed, { kind: "urlset", urls: ["https://x.example/1", "https://x.example/2", "https://x.example/3"] });
  });
});

describe("extractLinks (shared with the SEO link counts)", () => {
  const PAGE_URL = "https://example.com/start";
  const HTML = `<html><body>
    <a href="/about">About   us</a>
    <a href="/about">About again</a>
    <a href="https://EXAMPLE.com/contact"><img src="x.png" alt="Contact"></a>
    <a href="https://other.example/page">Other</a>
    <a href="#top">Top</a>
    <a href="mailto:a@b.example">Mail</a>
    <a href="tel:123">Call</a>
    <a href="javascript:void(0)">JS</a>
    <a href="ftp://files.example/x">FTP</a>
    <a href="http://[bad">Bad</a>
    <a href="   ">Blank</a>
    <a href="/empty"></a>
    <a>No href</a>
  </body></html>`;

  it("returns every qualifying link in page order, with its text", () => {
    assert.deepEqual(extractLinks(HTML, PAGE_URL), [
      { url: "https://example.com/about", text: "About us", isInternal: true },
      { url: "https://example.com/about", text: "About again", isInternal: true },
      { url: "https://example.com/contact", text: "Contact", isInternal: true },
      { url: "https://other.example/page", text: "Other", isInternal: false },
      { url: "https://example.com/empty", text: null, isInternal: true },
    ]);
  });

  it("the SEO counts come from the same links (repeats counted, skipped links not)", () => {
    const parsed = parseSeoHtml(HTML, PAGE_URL);
    assert.equal(parsed.internalLinkCount, 4);
    assert.equal(parsed.externalLinkCount, 1);
  });

  it("link text is cut to 200 characters", () => {
    const [link] = extractLinks(`<a href="/x">${"w".repeat(300)}</a>`, PAGE_URL);
    assert.equal(link.text?.length, 200);
  });
});
