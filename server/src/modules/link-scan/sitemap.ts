import { load } from "cheerio";
import { MAX_LINK_URL_LENGTH } from "../../utils/linkUrl";

// Stage L1: sitemap reader (sitemaps.org protocol). Pure -- the file is
// fetched by the crawler (L2), which also keeps only the website's own
// pages and applies its page limits. Handles both forms:
//   <urlset><url><loc>…</loc></url>…</urlset>              -> page addresses
//   <sitemapindex><sitemap><loc>…</loc></sitemap>…</sitemapindex> -> more sitemaps
// Compressed .xml.gz sitemaps are not supported in V1 (the crawler skips them).

// Per file. A sitemap may legally list 50,000 addresses; the crawler only
// ever uses a few of them as starting points.
export const MAX_SITEMAP_ENTRIES = 1_000;

export type ParsedSitemap =
  | { kind: "urlset"; urls: string[] }
  | { kind: "index"; sitemaps: string[] }
  | { kind: "unknown" }; // not a sitemap at all (e.g. an HTML error page)

// "urlset", "sm:urlset" and "URLSET" are all the same element.
function localName(tagName: unknown): string {
  const lower = typeof tagName === "string" ? tagName.toLowerCase() : "";
  return lower.slice(lower.lastIndexOf(":") + 1);
}

// Sitemap addresses must be absolute http(s) URLs (the protocol requires it);
// anything else is skipped rather than guessed at.
function absoluteHttpUrl(loc: string): string | null {
  if (loc.length === 0 || loc.length > MAX_LINK_URL_LENGTH) return null;
  try {
    const url = new URL(loc);
    return url.protocol === "http:" || url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}

export function parseSitemapXml(xml: string, maxEntries = MAX_SITEMAP_ENTRIES): ParsedSitemap {
  const $ = load(xml, { xml: true });
  const root = $.root().children().first();
  const rootName = localName(root.prop("tagName"));
  const entryName = rootName === "urlset" ? "url" : rootName === "sitemapindex" ? "sitemap" : null;
  if (!entryName) return { kind: "unknown" };

  // De-duplicated, in file order, stopping at maxEntries.
  const entries = new Set<string>();
  root.children().each((_, entry) => {
    if (entries.size >= maxEntries) return false;
    if (localName($(entry).prop("tagName")) !== entryName) return;
    const loc = $(entry)
      .children()
      .filter((_, child) => localName($(child).prop("tagName")) === "loc")
      .first()
      .text()
      .trim();
    const url = absoluteHttpUrl(loc);
    if (url) entries.add(url);
  });

  return rootName === "urlset"
    ? { kind: "urlset", urls: [...entries] }
    : { kind: "index", sitemaps: [...entries] };
}
