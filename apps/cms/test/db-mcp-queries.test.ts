import { describe, expect, it, vi } from "vitest";
import {
  getBlogOverview,
  getGroupDetailForAdmin,
  getPostById,
  getPostBySlug
} from "../src/worker/db";

function statement(firstValue: unknown = null) {
  const value = {
    bind: vi.fn(),
    first: vi.fn().mockResolvedValue(firstValue),
    all: vi.fn().mockResolvedValue({ results: [] }),
    run: vi.fn().mockResolvedValue({ meta: { changes: 1 } })
  };
  value.bind.mockReturnValue(value);
  return value;
}

describe("MCP D1 query optimizations", () => {
  it("fetches getBlogOverview in a single db.batch without querying memo_images", async () => {
    const queries: string[] = [];
    const db = {
      prepare: vi.fn((sql: string) => {
        queries.push(sql);
        return statement();
      }),
      batch: vi.fn().mockResolvedValue([
        { results: [{ enable_memos: 1 }] },
        { results: [{ total: 12, drafts: 0, published: 12, archived: 0 }] },
        { results: [{ total: 21, drafts: 0, published: 21 }] },
        { results: [] },
        { results: [] },
        {
          results: [
            {
              id: "memo-1",
              content_markdown: "一条碎念",
              status: "published",
              is_pinned: 0,
              version: 0,
              published_at: "2026-12-22T12:06:25.626Z",
              created_at: "2026-12-22T12:06:25.626Z",
              updated_at: "2026-12-22T12:06:25.626Z",
              tags: "每日\u001f日出"
            }
          ]
        }
      ])
    } as unknown as D1Database;

    const overview = await getBlogOverview(db, {
      recentLimit: 5,
      includeTags: false
    });

    expect(db.batch).toHaveBeenCalledTimes(1);
    expect(queries.some((sql) => sql.includes("memo_images"))).toBe(false);
    expect(overview.posts.total).toBe(12);
    expect(overview.memos).toEqual({
      enabled: true,
      total: 21,
      drafts: 0,
      published: 21
    });
    expect(overview.recentMemos[0]?.tags).toEqual(["日出", "每日"]);
  });

  it("skips reading p.content_markdown when getPostById/Slug receives includeContent=false", async () => {
    const queries: string[] = [];
    const db = {
      prepare: vi.fn((sql: string) => {
        queries.push(sql);
        return statement({
          id: "post-1",
          slug: "demo",
          title: "演示",
          excerpt: "摘要",
          cover_url: "",
          status: "published",
          reading_minutes: 3,
          version: 1,
          published_at: "2026-12-11T00:00:00.000Z",
          created_at: "2026-12-11T00:00:00.000Z",
          updated_at: "2026-12-11T00:00:00.000Z",
          tags: "Cloudflare",
          group_id: null,
          group_position: null,
          group_name: null,
          group_slug: null,
          content_markdown: "",
          content_html: "",
          content_length: 9638
        });
      })
    } as unknown as D1Database;

    const byId = await getPostById(db, "post-1", {
      includeHtml: false,
      includeContent: false
    });
    const bySlug = await getPostBySlug(db, "demo", {
      includeHtml: false,
      includeContent: false
    });

    expect(byId?.contentLength).toBe(9638);
    expect(bySlug?.contentLength).toBe(9638);
    for (const sql of queries) {
      expect(sql).toContain("length(p.content_markdown) AS content_length");
      expect(sql).toContain("'' AS content_markdown");
    }
  });

  it("fetches getGroupDetailForAdmin in a single db.batch with pagination for both groupId and slug", async () => {
    const groupRow = {
      id: "group-1",
      name: "专题",
      slug: "series-1",
      description: "",
      sort_order: 0,
      post_count: 1,
      created_at: "2026-12-01T00:00:00.000Z",
      updated_at: "2026-12-01T00:00:00.000Z"
    };
    const db = {
      prepare: vi.fn(() => statement()),
      batch: vi
        .fn()
        .mockResolvedValue([{ results: [groupRow] }, { results: [] }])
    } as unknown as D1Database;

    const byId = await getGroupDetailForAdmin(db, {
      groupId: "group-1",
      limit: 21,
      offset: 0
    });
    const bySlug = await getGroupDetailForAdmin(db, {
      slug: "series-1",
      limit: 21,
      offset: 20
    });

    expect(byId?.id).toBe("group-1");
    expect(bySlug?.slug).toBe("series-1");
    expect(db.batch).toHaveBeenCalledTimes(2);
  });
});
