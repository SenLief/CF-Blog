import type { APIRoute } from "astro";

export const GET: APIRoute = ({ request }) => {
  const sitemapUrl = new URL("/sitemap.xml", request.url).href;
  const body = [
    "User-agent: *",
    "Allow: /",
    "Disallow: /__preview/",
    "",
    `Sitemap: ${sitemapUrl}`,
    ""
  ].join("\n");

  return new Response(body, {
    headers: { "Content-Type": "text/plain; charset=utf-8" }
  });
};
