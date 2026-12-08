import { describe, expect, it } from "vitest";
import {
  cacheControlForPath,
  isCacheable,
  isEtagEligible,
  matchesEtag,
  weakEtagForBytes
} from "./cache";

describe("blog edge cache helpers", () => {
  it("assigns tiered s-maxage Cache-Control headers by route", () => {
    expect(cacheControlForPath("/")).toContain("s-maxage=300");
    expect(cacheControlForPath("/memos")).toContain("s-maxage=300");
    expect(cacheControlForPath("/memos/")).toContain("s-maxage=300");
    expect(cacheControlForPath("/posts/hello-world")).toContain("s-maxage=1800");
    expect(cacheControlForPath("/rss.xml")).toContain("s-maxage=1800");
    expect(cacheControlForPath("/sitemap.xml")).toContain("s-maxage=1800");
    expect(cacheControlForPath("/search-index.json")).toContain("s-maxage=1800");
    expect(cacheControlForPath("/robots.txt")).toContain("s-maxage=86400");
  });

  it("matches strong, weak, comma-separated, and wildcard ETags", () => {
    expect(matchesEtag('W/"abcd1234"', 'W/"abcd1234"')).toBe(true);
    expect(matchesEtag('"abcd1234"', 'W/"abcd1234"')).toBe(true);
    expect(matchesEtag('"other", W/"abcd1234"', 'W/"abcd1234"')).toBe(true);
    expect(matchesEtag("*", 'W/"abcd1234"')).toBe(true);
    expect(matchesEtag('"different"', 'W/"abcd1234"')).toBe(false);
    expect(matchesEtag(null, 'W/"abcd1234"')).toBe(false);
  });

  it("generates deterministic weak ETags for response bytes", async () => {
    const encoder = new TextEncoder();
    const first = await weakEtagForBytes(encoder.encode("<h1>Hello</h1>").buffer);
    const second = await weakEtagForBytes(encoder.encode("<h1>Hello</h1>").buffer);
    const different = await weakEtagForBytes(encoder.encode("<h1>World</h1>").buffer);

    expect(first).toMatch(/^W\/"[0-9a-f]{16}"$/);
    expect(first).toBe(second);
    expect(first).not.toBe(different);
  });

  it("restricts ETag generation to cacheable text, HTML, XML, and JSON 200 responses", () => {
    const htmlHeaders = new Headers({
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "public, max-age=60, s-maxage=300"
    });
    const okHtml = new Response("ok", { status: 200, headers: htmlHeaders });
    expect(isCacheable(okHtml, htmlHeaders)).toBe(true);
    expect(isEtagEligible(okHtml, htmlHeaders)).toBe(true);

    const existingEtag = new Headers(htmlHeaders);
    existingEtag.set("ETag", '"upstream"');
    expect(isEtagEligible(okHtml, existingEtag)).toBe(false);

    const imageHeaders = new Headers({
      "Content-Type": "image/webp",
      "Cache-Control": "public, max-age=31536000, immutable"
    });
    expect(isEtagEligible(new Response(null, { status: 200 }), imageHeaders)).toBe(false);

    const privateHeaders = new Headers({
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "private, no-store"
    });
    expect(isEtagEligible(new Response("secret", { status: 200 }), privateHeaders)).toBe(
      false
    );

    const notFound = new Response("missing", { status: 404, headers: htmlHeaders });
    expect(isCacheable(notFound, htmlHeaders)).toBe(false);
    expect(isEtagEligible(notFound, htmlHeaders)).toBe(false);
  });
});
