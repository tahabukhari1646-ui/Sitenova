// Stage L1: one rule for "are these two links the same request?" Only merges
// addresses the web standards say are identical (RFC 3986 §6.2.2); when in
// doubt they stay separate -- one extra check is cheaper than hiding a
// broken page.

export const MAX_LINK_URL_LENGTH = 2_048;

const UNRESERVED_CHAR = /^[A-Za-z0-9\-._~]$/;

// %2f -> %2F, and %41 -> A. Only unreserved characters are decoded; reserved
// ones (%2F, %3F, %23, %26, ...) keep their meaning and stay encoded.
function normalizePercentEncoding(part: string): string {
  return part.replace(/%([0-9a-fA-F]{2})/g, (_, hex: string) => {
    const char = String.fromCharCode(parseInt(hex, 16));
    return UNRESERVED_CHAR.test(char) ? char : `%${hex.toUpperCase()}`;
  });
}

// Returns the normalised absolute URL, or null for anything that is not an
// http(s) link worth checking: mailto:, tel:, javascript:, malformed, too
// long, or carrying credentials (safeFetch would refuse those anyway).
// The URL parser itself lowercases scheme and host, drops default ports,
// converts international domains and resolves "." / ".." segments. Kept as
// written: http vs https, www vs no www, trailing slashes, path case, and the
// query string (order, values, utm_* -- all untouched).
export function normalizeLinkUrl(href: string, baseUrl: string): string | null {
  const trimmed = href.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_LINK_URL_LENGTH) return null;

  let url: URL;
  try {
    url = new URL(trimmed, baseUrl);
  } catch {
    return null;
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.username || url.password) return null;

  url.hash = ""; // never sent to the server, so not part of the request
  url.pathname = normalizePercentEncoding(url.pathname);
  url.search = normalizePercentEncoding(url.search);

  const normalized = url.toString();
  return normalized.length > MAX_LINK_URL_LENGTH ? null : normalized;
}
