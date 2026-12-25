import type { PostDetail } from "@cf-blog/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  createRevision: vi.fn(),
  getGroupById: vi.fn(),
  getPostById: vi.fn(),
  prepareGroupPositionCompaction: vi.fn(),
  prepareRevisionStatements: vi.fn(() => ["rev-insert", "rev-prune"]),
  resolveTagIds: vi.fn()
}));

vi.mock("../src/worker/db", () => mocks);

import {
  changePostStatus,
  createDraft,
  createPost,
  deletePost,
  updatePost
} from "../src/worker/post-service";

const POST_ID = "dbe67962-84f4-44b4-81a7-a81fecf5ac30";

function makePost(overrides: Partial<PostDetail> = {}): PostDetail {
  return {
    id: POST_ID,
    slug: "service-test",
    title: "服务测试",
    excerpt: "",
    contentMarkdown: "正文",
    contentHtml: "<p>正文</p>",
    coverUrl: "",
    status: "draft",
    tags: [],
    group: null,
    groupPosition: null,
    readingMinutes: 1,
    publishedAt: null,
    createdAt: "2026-07-21T08:00:00.000Z",
    updatedAt: "2026-07-21T08:00:00.000Z",
    version: 2,
    ...overrides
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("post service concurrency and validation", () => {
  it("returns a structured version conflict before a write", async () => {
    mocks.getPostById.mockResolvedValue(makePost({ version: 3 }));

    await expect(
      changePostStatus({} as D1Database, POST_ID, 2, "publish")
    ).rejects.toMatchObject({
      code: "VERSION_CONFLICT",
      status: 409,
      details: { serverVersion: 3 }
    });
    expect(mocks.createRevision).not.toHaveBeenCalled();
  });

  it("blocks incomplete posts and images without alt text", async () => {
    mocks.getPostById.mockResolvedValueOnce(
      makePost({ contentMarkdown: "" })
    );
    await expect(
      changePostStatus({} as D1Database, POST_ID, 2, "publish")
    ).rejects.toMatchObject({ code: "POST_INCOMPLETE", status: 422 });

    mocks.getPostById.mockResolvedValueOnce(
      makePost({ contentMarkdown: "正文\n\n![](https://example.com/a.png)" })
    );
    await expect(
      changePostStatus({} as D1Database, POST_ID, 2, "publish")
    ).rejects.toMatchObject({ code: "IMAGE_ALT_REQUIRED", status: 422 });
    expect(mocks.createRevision).not.toHaveBeenCalled();
  });

  it("accepts D1 delete counts that include cascading rows", async () => {
    const statement = {
      bind: vi.fn(),
      run: vi.fn().mockResolvedValue({ meta: { changes: 4 } })
    };
    statement.bind.mockReturnValue(statement);
    const db = {
      prepare: vi.fn().mockReturnValue(statement)
    } as unknown as D1Database;
    mocks.getPostById.mockResolvedValue(makePost());

    await expect(deletePost(db, POST_ID, 2, "服务测试")).resolves.toEqual({
      id: POST_ID,
      title: "服务测试",
      deleted: true
    });
  });

  it("creates an empty draft in a single D1 write without re-reading", async () => {
    const insert = {
      bind: vi.fn(),
      run: vi.fn().mockResolvedValue({ meta: { changes: 1 } })
    };
    insert.bind.mockReturnValue(insert);
    const db = {
      prepare: vi.fn().mockReturnValue(insert)
    } as unknown as D1Database;

    const created = await createDraft(db, { title: "快速草稿", slug: "quick-draft" });

    expect(created).toMatchObject({
      title: "快速草稿",
      slug: "quick-draft",
      status: "draft",
      version: 0,
      contentMarkdown: "",
      contentHtml: ""
    });
    expect(db.prepare).toHaveBeenCalledTimes(1);
    expect(mocks.getPostById).not.toHaveBeenCalled();
    expect(mocks.resolveTagIds).not.toHaveBeenCalled();
  });

  it("reuses provided existing post and skips re-rendering when markdown and tags are unchanged", async () => {
    const updateStmt = {
      bind: vi.fn(),
      run: vi.fn().mockResolvedValue({ meta: { changes: 1 } })
    };
    updateStmt.bind.mockReturnValue(updateStmt);
    const db = {
      prepare: vi.fn().mockReturnValue(updateStmt)
    } as unknown as D1Database;
    const existing = makePost({
      title: "原标题",
      tags: ["cf"],
      contentHtml: "<p>保留 HTML</p>"
    });

    const updated = await updatePost(
      db,
      POST_ID,
      {
        title: "新标题",
        slug: existing.slug,
        excerpt: "新摘要",
        contentMarkdown: existing.contentMarkdown,
        coverUrl: "",
        tags: ["cf"],
        groupId: null,
        version: existing.version
      },
      { existing }
    );

    expect(updated).toMatchObject({
      title: "新标题",
      excerpt: "新摘要",
      contentHtml: "<p>保留 HTML</p>",
      version: existing.version + 1
    });
    expect(mocks.getPostById).not.toHaveBeenCalled();
    expect(mocks.resolveTagIds).not.toHaveBeenCalled();
    expect(db.prepare).toHaveBeenCalledTimes(1);
    const sql = (db.prepare as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as string;
    expect(sql).not.toContain("content_html");
  });

  it("creates and publishes a post in one batch while enforcing publishability", async () => {
    const insert = {
      bind: vi.fn(),
      run: vi.fn().mockResolvedValue({ meta: { changes: 1 } })
    };
    insert.bind.mockReturnValue(insert);
    const db = {
      prepare: vi.fn().mockReturnValue(insert),
      batch: vi.fn().mockResolvedValue([{ meta: { changes: 1 } }])
    } as unknown as D1Database;

    await expect(
      createPost(db, { title: "空发布", contentMarkdown: "", status: "published" })
    ).rejects.toMatchObject({ code: "POST_INCOMPLETE", status: 422 });
    expect(db.batch).not.toHaveBeenCalled();

    const published = await createPost(db, {
      title: "直接发布",
      slug: "direct-publish",
      contentMarkdown: "完整正文",
      status: "published"
    });
    expect(published).toMatchObject({
      title: "直接发布",
      slug: "direct-publish",
      status: "published",
      version: 0
    });
    expect(published.publishedAt).toBeTruthy();
    expect(db.batch).toHaveBeenCalledTimes(1);
  });

  it("updates fields and transitions status atomically in updatePost", async () => {
    const updateStmt = {
      bind: vi.fn(),
      run: vi.fn().mockResolvedValue({ meta: { changes: 1 } })
    };
    updateStmt.bind.mockReturnValue(updateStmt);
    const db = {
      prepare: vi.fn().mockReturnValue(updateStmt)
    } as unknown as D1Database;
    const existing = makePost({
      status: "draft",
      contentMarkdown: "",
      version: 0
    });

    const published = await updatePost(
      db,
      POST_ID,
      {
        title: "补全并发布",
        slug: existing.slug,
        excerpt: "",
        contentMarkdown: "补全后的正文",
        coverUrl: "",
        tags: [],
        groupId: null,
        version: 0
      },
      { existing, targetStatus: "published" }
    );

    expect(published).toMatchObject({
      title: "补全并发布",
      status: "published",
      version: 1
    });
    expect(published.publishedAt).toBeTruthy();
    expect(mocks.createRevision).toHaveBeenCalledWith(db, existing, "publish");
  });
});
