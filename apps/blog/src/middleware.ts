import { defineMiddleware } from "astro:middleware";
import { waitUntil } from "cloudflare:workers";
import {
  cacheControlForPath,
  isCacheable,
  isEtagEligible,
  matchesEtag,
  weakEtagForBytes
} from "@/lib/cache";

function getEdgeCache(): Cache | null {
  if (typeof caches !== "undefined" && "default" in caches) {
    return (caches as CacheStorage & { default: Cache }).default;
  }
  return null;
}

export const onRequest = defineMiddleware(async (context, next) => {
  const isPreview = context.url.pathname.startsWith("/__preview/");
  const method = context.request.method;
  const ifNoneMatch = context.request.headers.get("If-None-Match");
  const edgeCache =
    !isPreview && (method === "GET" || method === "HEAD")
      ? getEdgeCache()
      : null;
  const cacheKey = edgeCache
    ? new Request(context.url.href, { method: "GET" })
    : null;

  if (edgeCache && cacheKey) {
    const cached = await edgeCache.match(cacheKey);
    if (cached) {
      if (matchesEtag(ifNoneMatch, cached.headers.get("ETag"))) {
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
    headers.set("Cache-Control", cacheControlForPath(context.url.pathname));
  }
  headers.set("X-Content-Type-Options", "nosniff");
  if (!isPreview) {
    headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  }

  if (!isPreview && isEtagEligible(response, headers)) {
    const body = await response.arrayBuffer();
    const etag = await weakEtagForBytes(body);
    headers.set("ETag", etag);

    const cacheableResponse = new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers
    });

    if (edgeCache && cacheKey && method === "GET") {
      waitUntil(
        edgeCache.put(cacheKey, cacheableResponse.clone()).catch(() => undefined)
      );
    }

    if (matchesEtag(ifNoneMatch, etag)) {
      return new Response(null, { status: 304, headers });
    }
    if (method === "HEAD") {
      return new Response(null, {
        status: response.status,
        statusText: response.statusText,
        headers
      });
    }
    return cacheableResponse;
  }

  const finalResponse = new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  });

  if (
    edgeCache &&
    cacheKey &&
    method === "GET" &&
    isCacheable(finalResponse, headers)
  ) {
    waitUntil(
      edgeCache.put(cacheKey, finalResponse.clone()).catch(() => undefined)
    );
  }

  return finalResponse;
});
