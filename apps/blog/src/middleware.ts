import { defineMiddleware } from "astro:middleware";
import { waitUntil } from "cloudflare:workers";

function getEdgeCache(): Cache | null {
  if (typeof caches !== "undefined" && "default" in caches) {
    return (caches as CacheStorage & { default: Cache }).default;
  }
  return null;
}

function matchesEtag(ifNoneMatch: string | null, etag: string | null): boolean {
  if (!ifNoneMatch || !etag) return false;
  const normalizedTarget = etag.trim().replace(/^W\//, "");
  return ifNoneMatch.split(",").some((candidate) => {
    const trimmed = candidate.trim();
    return trimmed === "*" || trimmed.replace(/^W\//, "") === normalizedTarget;
  });
}

function isCacheable(response: Response, headers: Headers): boolean {
  if (response.status !== 200 && response.status !== 308) return false;
  if (headers.has("Set-Cookie")) return false;
  if (headers.get("Vary") === "*") return false;
  const cacheControl = headers.get("Cache-Control") ?? "";
  return !/\b(?:private|no-store)\b/i.test(cacheControl);
}

export const onRequest = defineMiddleware(async (context, next) => {
  const isPreview = context.url.pathname.startsWith("/__preview/");
  const method = context.request.method;
  const edgeCache = !isPreview && (method === "GET" || method === "HEAD")
    ? getEdgeCache()
    : null;
  const cacheKey = edgeCache
    ? new Request(context.url.href, { method: "GET" })
    : null;

  if (edgeCache && cacheKey) {
    const cached = await edgeCache.match(cacheKey);
    if (cached) {
      if (matchesEtag(context.request.headers.get("If-None-Match"), cached.headers.get("ETag"))) {
        return new Response(null, { status: 304, headers: cached.headers });
      }
      if (method === "HEAD") {
        return new Response(null, {
          status: cached.status,
          statusText: cached.statusText,
          headers: cached.headers
        });
      }
      return cached;
    }
  }

  const response = await next();
  const headers = new Headers(response.headers);

  if (isPreview) {
    headers.set("Cache-Control", "private, no-store");
    headers.set("Referrer-Policy", "origin");
    headers.set("X-Robots-Tag", "noindex, nofollow");
  } else if (
    (method === "GET" || method === "HEAD") &&
    response.status < 400 &&
    !headers.has("Cache-Control")
  ) {
    headers.set(
      "Cache-Control",
      "public, max-age=60, stale-while-revalidate=86400, stale-if-error=86400"
    );
  }
  headers.set("X-Content-Type-Options", "nosniff");
  if (!isPreview) {
    headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  }

  const finalResponse = new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  });

  if (edgeCache && cacheKey && method === "GET" && isCacheable(finalResponse, headers)) {
    waitUntil(edgeCache.put(cacheKey, finalResponse.clone()).catch(() => undefined));
  }

  return finalResponse;
});
