import type { APIRoute } from "astro";
import { env } from "cloudflare:workers";

export const GET: APIRoute = async ({ params, request }) => {
  if (!params.key) {
    return new Response("Media not found", { status: 404 });
  }

  const encodedKey = params.key
    .split("/")
    .map(encodeURIComponent)
    .join("/");
  const forwardHeaders = new Headers();
  const ifNoneMatch = request.headers.get("If-None-Match");
  if (ifNoneMatch) forwardHeaders.set("If-None-Match", ifNoneMatch);
  const ifModifiedSince = request.headers.get("If-Modified-Since");
  if (ifModifiedSince) forwardHeaders.set("If-Modified-Since", ifModifiedSince);

  const upstream = await env.CMS.fetch(
    new Request(`https://cms.internal/media/${encodedKey}`, {
      method: request.method === "HEAD" ? "HEAD" : "GET",
      headers: forwardHeaders
    })
  );

  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: upstream.headers
  });
};

export const HEAD = GET;
