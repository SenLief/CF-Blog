import { describe, expect, it, vi } from "vitest";
import {
  getSiteSettings,
  invalidateSiteSettingsCache,
  isMemosEnabled
} from "../src/worker/db";

function createSiteDb() {
  const first = vi.fn().mockResolvedValue({
    title: "纸上",
    description: "",
    author_name: "",
    author_bio: "",
    locale: "zh-CN",
    timezone: "Asia/Shanghai",
    accent: "#404040",
    default_theme: "system",
    show_toc: 1,
    show_reading_time: 1,
    enable_memos: 1,
    memo_description: "",
    favicon_media_id: null,
    favicon_object_key: null,
    nav_json: "[]",
    social_json: "[]",
    seo_image_url: "",
    updated_at: "2026-07-21T08:00:00.000Z"
  });
  const db = {
    prepare: vi.fn(() => ({ first }))
  } as unknown as D1Database;
  return { db, first };
}

describe("getSiteSettings cache", () => {
  it("caches settings per database instance and refreshes after invalidation", async () => {
    const { db, first } = createSiteDb();

    const a = await getSiteSettings(db, "https://blog.example/media");
    const b = await getSiteSettings(db, "https://blog.example/media");

    expect(a).toEqual(b);
    expect(await isMemosEnabled(db)).toBe(true);
    expect(first).toHaveBeenCalledTimes(1);

    invalidateSiteSettingsCache(db);
    await getSiteSettings(db, "https://blog.example/media");
    expect(first).toHaveBeenCalledTimes(2);
  });
});
