import type { Memo } from "@cf-blog/contracts";
import { describe, expect, it, vi } from "vitest";
import {
  createMemo,
  deleteMemo,
  listMemos,
  listMemosForMcp,
  requireMemosEnabled,
  updateMemo
} from "../src/worker/memo-service";
import { invalidateSiteSettingsCache } from "../src/worker/db";

const MEMO_ID = "80b52b6d-6a29-46d0-a11d-9fcebb2d76e3";
const NOW = "2026-07-27T08:00:00.000Z";
const MEDIA_BASE_URL = "https://media.example.com";

function memoRow(overrides: Record<string, unknown> = {}) {
  return {
    id: MEMO_ID,
    content_markdown: "一条短文",
    status: "published",
    is_pinned: 0,
    video_json: "[]",
    location_name: "",
    location_latitude: null,
    location_longitude: null,
    location_precision: "approximate",
    version: 0,
    published_at: NOW,
    created_at: NOW,
    updated_at: NOW,
    ...overrides
  };
}

function statement(options: {
  first?: unknown;
  results?: unknown[];
  changes?: number;
} = {}) {
  const value = {
    bind: vi.fn(),
    first: vi.fn().mockResolvedValue(options.first ?? null),
    all: vi.fn().mockResolvedValue({ results: options.results ?? [] }),
    run: vi.fn().mockResolvedValue({ meta: { changes: options.changes ?? 1 } })
  };
  value.bind.mockReturnValue(value);
  return value;
}

describe("memo service", () => {
  it("filters memos by an exact case-insensitive tag while preserving pagination", async () => {
    const select = statement({ results: [] });
    const db = {
      prepare: vi.fn().mockReturnValue(select)
    } as unknown as D1Database;

    await listMemos(db, MEDIA_BASE_URL, {
      status: "published",
      tag: "Cloudflare",
      limit: 21,
      offset: 20
    });

    const query = db.prepare.mock.calls[0]?.[0] as string;
    expect(query).toContain("t.name = ? COLLATE NOCASE");
    expect(query).not.toContain("t.name LIKE ?");
    expect(select.bind).toHaveBeenCalledWith(
      "published",
      "Cloudflare",
      21,
      20
    );
  });

  it("stores memo content as escaped plain text instead of Markdown HTML", async () => {
    const insert = statement();
    const select = statement({
      first: memoRow({
        content_markdown: "<b>纯文本</b>",
        location_name: "上海 · 静安寺附近",
        location_latitude: 31.223,
        location_longitude: 121.446
      })
    });
    const relations = statement({ results: [] });
    const db = {
      prepare: vi.fn((query: string) => {
        if (query.includes("INSERT INTO memos")) return insert;
        if (query.includes("FROM memo_tags") || query.includes("FROM memo_images")) {
          return relations;
        }
        return select;
      }),
      batch: vi.fn().mockResolvedValue([{ meta: { changes: 1 } }])
    } as unknown as D1Database;

    const created = await createMemo(db, MEDIA_BASE_URL, {
      content: "<b>纯文本</b>",
      tags: [],
      imageIds: [],
      videoUrls: [],
      location: {
        name: "上海 · 静安寺附近",
        latitude: 31.223,
        longitude: 121.446,
        precision: "approximate"
      },
      status: "published"
    });

    expect(insert.bind).toHaveBeenCalledWith(
      expect.any(String),
      "<b>纯文本</b>",
      "<p>&lt;b&gt;纯文本&lt;/b&gt;</p>",
      "<b>纯文本</b>",
      "published",
      "[]",
      "上海 · 静安寺附近",
      31.223,
      121.446,
      "approximate",
      expect.any(String),
      expect.any(String),
      expect.any(String)
    );
    expect(created).toMatchObject<Partial<Memo>>({
      content: "<b>纯文本</b>",
      tags: [],
      images: [],
      videos: [],
      location: {
        name: "上海 · 静安寺附近",
        latitude: 31.223,
        longitude: 121.446,
        precision: "approximate"
      },
      status: "published",
      version: 0
    });
  });

  it("rejects a stale edit before writing relationships", async () => {
    const select = statement({ first: memoRow({ version: 3 }) });
    const relations = statement({ results: [] });
    const db = {
      prepare: vi.fn((query: string) =>
        query.includes("FROM memo_tags") || query.includes("FROM memo_images")
          ? relations
          : select
      ),
      batch: vi.fn()
    } as unknown as D1Database;

    await expect(
      updateMemo(db, MEMO_ID, MEDIA_BASE_URL, {
        content: "过期修改",
        tags: [],
        imageIds: [],
        videoUrls: [],
        location: null,
        status: "published",
        isPinned: false,
        version: 2
      })
    ).rejects.toMatchObject({
      code: "VERSION_CONFLICT",
      status: 409,
      details: { serverVersion: 3 }
    });
    expect(db.batch).not.toHaveBeenCalled();
  });

  it("deletes the current memo without rejecting a stale client version", async () => {
    const deletion = statement({ changes: 1 });
    const db = {
      prepare: vi.fn().mockReturnValue(deletion)
    } as unknown as D1Database;

    await deleteMemo(db, MEMO_ID);

    expect(db.prepare).toHaveBeenCalledWith("DELETE FROM memos WHERE id = ?");
    expect(deletion.bind).toHaveBeenCalledWith(MEMO_ID);
  });

  it("atomically enforces expectedVersion on deleteMemo and reports conflicts", async () => {
    const deleteMatch = statement({ changes: 1 });
    const dbSuccess = {
      prepare: vi.fn().mockReturnValue(deleteMatch)
    } as unknown as D1Database;
    await deleteMemo(dbSuccess, MEMO_ID, { expectedVersion: 2 });
    expect(dbSuccess.prepare).toHaveBeenCalledTimes(1);
    expect(dbSuccess.prepare).toHaveBeenCalledWith(
      "DELETE FROM memos WHERE id = ? AND version = ?"
    );
    expect(deleteMatch.bind).toHaveBeenCalledWith(MEMO_ID, 2);

    const deleteMiss = statement({ changes: 0 });
    const lookupVersion = statement({ first: { version: 4 } });
    const dbConflict = {
      prepare: vi.fn((sql: string) =>
        sql.startsWith("DELETE") ? deleteMiss : lookupVersion
      )
    } as unknown as D1Database;
    await expect(
      deleteMemo(dbConflict, MEMO_ID, { expectedVersion: 2 })
    ).rejects.toMatchObject({
      code: "VERSION_CONFLICT",
      status: 409,
      details: { serverVersion: 4 }
    });
  });

  it("caches requireMemosEnabled and refreshes after settings cache invalidation", async () => {
    const query = statement({ first: { enable_memos: 1 } });
    const db = {
      prepare: vi.fn().mockReturnValue(query)
    } as unknown as D1Database;

    await requireMemosEnabled(db);
    await requireMemosEnabled(db);
    expect(query.first).toHaveBeenCalledTimes(1);

    invalidateSiteSettingsCache(db);
    query.first.mockResolvedValueOnce({ enable_memos: 0 });
    await expect(requireMemosEnabled(db)).rejects.toMatchObject({
      code: "MEMOS_DISABLED",
      status: 404
    });
    expect(query.first).toHaveBeenCalledTimes(2);
  });

  it("skips duplicate reads and relation writes when updateMemo receives existing memo with unchanged tags and images", async () => {
    const updateStmt = statement({ changes: 1 });
    const db = {
      prepare: vi.fn().mockReturnValue(updateStmt),
      batch: vi.fn().mockResolvedValue([{ meta: { changes: 1 } }])
    } as unknown as D1Database;
    const existing: Memo = {
      id: MEMO_ID,
      content: "旧正文 #日常",
      tags: ["日常"],
      images: [],
      videos: [],
      location: null,
      status: "published",
      isPinned: false,
      publishedAt: NOW,
      createdAt: NOW,
      updatedAt: NOW,
      version: 1
    };

    const updated = await updateMemo(
      db,
      MEMO_ID,
      MEDIA_BASE_URL,
      {
        content: "新正文 #日常",
        tags: ["日常"],
        imageIds: [],
        videoUrls: [],
        location: null,
        status: "published",
        isPinned: true,
        version: 1
      },
      { existing }
    );

    expect(updated).toMatchObject({
      id: MEMO_ID,
      content: "新正文 #日常",
      tags: ["日常"],
      isPinned: true,
      version: 2
    });
    expect(db.prepare).toHaveBeenCalledTimes(1);
    expect(db.batch).toHaveBeenCalledWith([updateStmt]);
  });

  it("fetches memos for MCP in a single D1 batch and parses inline images when includeMedia is true", async () => {
    const stmts: Array<ReturnType<typeof statement>> = [];
    const queries: string[] = [];
    const db = {
      prepare: vi.fn((sql: string) => {
        queries.push(sql);
        const s = statement();
        stmts.push(s);
        return s;
      }),
      batch: vi.fn().mockResolvedValue([
        { results: [{ enable_memos: 1 }] },
        {
          results: [
            {
              ...memoRow({ content_markdown: "带图碎念 #日出" }),
              tags: "日出\u001f每日",
              images_json: JSON.stringify([
                {
                  id: "img-2",
                  object_key: "2026-12/2.jpg",
                  filename: "2.jpg",
                  mime_type: "image/jpeg",
                  bytes: 200,
                  alt: "图2",
                  width: 800,
                  height: 600,
                  sort_order: 1
                },
                {
                  id: "img-1",
                  object_key: "2026-12/1.jpg",
                  filename: "1.jpg",
                  mime_type: "image/jpeg",
                  bytes: 100,
                  alt: "图1",
                  width: 800,
                  height: 600,
                  sort_order: 0
                }
              ])
            }
          ]
        }
      ])
    } as unknown as D1Database;

    const items = await listMemosForMcp(db, MEDIA_BASE_URL, {
      includeMedia: true,
      limit: 11,
      offset: 0
    });

    expect(db.batch).toHaveBeenCalledTimes(1);
    expect(queries).toHaveLength(2);
    expect(queries[1]).toContain("json_group_array");
    expect(items).toHaveLength(1);
    expect(items[0]?.tags).toEqual(["日出", "每日"]);
    expect(items[0]?.imageCount).toBe(2);
    expect(items[0]?.images.map((img) => img.id)).toEqual(["img-1", "img-2"]);
    expect(items[0]?.images[0]?.url).toBe("https://media.example.com/2026-12/1.jpg");
  });

  it("rejects listMemosForMcp cleanly when memos are disabled", async () => {
    const db = {
      prepare: vi.fn(() => statement()),
      batch: vi.fn().mockResolvedValue([
        { results: [{ enable_memos: 0 }] },
        { results: [] }
      ])
    } as unknown as D1Database;

    await expect(
      listMemosForMcp(db, MEDIA_BASE_URL, { includeMedia: false })
    ).rejects.toMatchObject({
      code: "MEMOS_DISABLED",
      status: 404
    });
    expect(db.batch).toHaveBeenCalledTimes(1);
  });
});
