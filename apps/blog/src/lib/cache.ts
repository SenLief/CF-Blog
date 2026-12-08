const SHORT_EDGE_PATHS = new Set(["/", "/memos", "/memo"]);
const ETAG_CONTENT_TYPE_PATTERN =
  /^(?:text\/|application\/(?:json|rss\+xml|xml))/i;

function normalizePath(pathname: string): string {
  const trimmed = pathname.replace(/\/+$/, "");
  return trimmed || "/";
}

export function cacheControlForPath(pathname: string): string {
  const normalized = normalizePath(pathname);
  if (normalized === "/robots.txt") {
    return "public, max-age=3600, s-maxage=86400, stale-while-revalidate=86400";
  }
  if (SHORT_EDGE_PATHS.has(normalized)) {
    return "public, max-age=60, s-maxage=300, stale-while-revalidate=86400, stale-if-error=86400";
  }
  return "public, max-age=60, s-maxage=1800, stale-while-revalidate=86400, stale-if-error=86400";
}

export function matchesEtag(
  ifNoneMatch: string | null,
  etag: string | null
): boolean {
  if (!ifNoneMatch || !etag) return false;
  const normalizedTarget = etag.trim().replace(/^W\//, "");
  return ifNoneMatch.split(",").some((candidate) => {
    const trimmed = candidate.trim();
    return (
      trimmed === "*" || trimmed.replace(/^W\//, "") === normalizedTarget
    );
  });
}

export function isCacheable(response: Response, headers: Headers): boolean {
  if (response.status !== 200 && response.status !== 308) return false;
  if (headers.has("Set-Cookie")) return false;
  if (headers.get("Vary") === "*") return false;
  const cacheControl = headers.get("Cache-Control") ?? "";
  return !/\b(?:private|no-store)\b/i.test(cacheControl);
}

export function isEtagEligible(response: Response, headers: Headers): boolean {
  if (response.status !== 200 || headers.has("ETag")) return false;
  if (!isCacheable(response, headers)) return false;
  const contentType = headers.get("Content-Type") ?? "";
  return ETAG_CONTENT_TYPE_PATTERN.test(contentType);
}

export async function weakEtagForBytes(bytes: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const hash = [...new Uint8Array(digest).slice(0, 8)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  return `W/"${hash}"`;
}
