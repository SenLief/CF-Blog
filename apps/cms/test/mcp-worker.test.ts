import type {
  Memo,
  MemoCreateInput,
  MemoInput,
  PostDetail,
  PostInput
} from "@cf-blog/contracts";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("agents/mcp", () => ({ createMcpHandler: vi.fn() }));

const mocks = vi.hoisted(() => ({
  changePostStatus: vi.fn(),
  createDraft: vi.fn(),
  createMemo: vi.fn(),
  deleteMemo: vi.fn(),
  deletePost: vi.fn(),
  getMemoById: vi.fn(),
  getPostById: vi.fn(),
  getPostBySlug: vi.fn(),
  listMemos: vi.fn(),
  listPosts: vi.fn(),
  requireMemosEnabled: vi.fn(),
  updateMemo: vi.fn(),
  updatePost: vi.fn()
}));

vi.mock("../src/worker/db", () => ({
  getPostById: mocks.getPostById,
  getPostBySlug: mocks.getPostBySlug,
  listPosts: mocks.listPosts
}));

vi.mock("../src/worker/post-service", () => ({
  changePostStatus: mocks.changePostStatus,
  createDraft: mocks.createDraft,
  deletePost: mocks.deletePost,
  updatePost: mocks.updatePost
}));

vi.mock("../src/worker/memo-service", () => ({
  createMemo: mocks.createMemo,
  deleteMemo: mocks.deleteMemo,
  getMemoById: mocks.getMemoById,
  listMemos: mocks.listMemos,
  requireMemosEnabled: mocks.requireMemosEnabled,
  updateMemo: mocks.updateMemo
}));

import { AppError } from "../src/worker/http";
import { createBlogMcpServer } from "../src/worker/mcp";

const POST_ID = "926a73a9-9432-4d52-8073-76f057929cb0";
const MEMO_ID = "7d6e60a2-1f6d-40c0-9843-76d3f1244551";
const NOW = "2026-07-21T08:00:00.000Z";

let currentPost: PostDetail | null;
let currentMemo: Memo | null;
let memosEnabled: boolean;
const openClients: Client[] = [];
const openServers: McpServer[] = [];

function makeMemo(overrides: Partial<Memo> = {}): Memo {
  return {
    id: MEMO_ID,
    content: "今天下雨了 #日常",
    tags: ["日常"],
    images: [],
    videos: [],
    location: null,
    status: "published",
    isPinned: false,
    publishedAt: NOW,
    createdAt: NOW,
    updatedAt: NOW,
    version: 0,
    ...overrides
  };
}

function makePost(overrides: Partial<PostDetail> = {}): PostDetail {
  return {
    id: POST_ID,
    slug: "mcp-draft",
    title: "MCP 草稿",
    excerpt: "摘要",
    coverUrl: "",
    status: "draft",
    tags: ["mcp"],
    group: null,
    groupPosition: null,
    readingMinutes: 1,
    publishedAt: null,
    createdAt: NOW,
    updatedAt: NOW,
    version: 0,
    contentMarkdown: "初始正文",
    contentHtml: "<p>初始正文</p>",
    ...overrides
  };
}

function requireCurrentPost(): PostDetail {
  if (!currentPost) {
    throw new AppError(404, "POST_NOT_FOUND", "找不到文章");
  }
  return currentPost;
}

function assertVersion(expectedVersion: number): PostDetail {
  const post = requireCurrentPost();
  if (post.version !== expectedVersion) {
    throw new AppError(409, "VERSION_CONFLICT", "文章已在其他页面中更新", {
      serverVersion: post.version
    });
  }
  return post;
}

async function connectClient(): Promise<Client> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createBlogMcpServer({
    db: {} as D1Database,
    mediaBaseUrl: "https://blog.example.com/media",
    actor: "codex-service-token"
  });
  const client = new Client({ name: "cf-blog-test", version: "1.0.0" });
  await Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport)
  ]);
  openClients.push(client);
  openServers.push(server);
  return client;
}

function structuredData(result: Awaited<ReturnType<Client["callTool"]>>) {
  return (result.structuredContent as { data?: unknown; error?: unknown }) ?? {};
}

beforeEach(() => {
  currentPost = null;
  currentMemo = null;
  memosEnabled = true;
  vi.clearAllMocks();
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);

  mocks.requireMemosEnabled.mockImplementation(async () => {
    if (!memosEnabled) {
      throw new AppError(404, "MEMOS_DISABLED", "碎念功能未启用");
    }
  });
  mocks.listMemos.mockImplementation(async () => (currentMemo ? [currentMemo] : []));
  mocks.getMemoById.mockImplementation(async (_db, id: string) =>
    currentMemo?.id === id ? currentMemo : null
  );
  mocks.createMemo.mockImplementation(
    async (_db, _mediaBaseUrl: string, input: MemoCreateInput) => {
      currentMemo = makeMemo({
        content: input.content,
        tags: input.tags,
        location: input.location,
        status: input.status,
        publishedAt: input.status === "published" ? NOW : null,
        version: 0
      });
      return currentMemo;
    }
  );
  mocks.updateMemo.mockImplementation(
    async (_db, id: string, _mediaBaseUrl: string, input: MemoInput) => {
      if (!currentMemo || currentMemo.id !== id) {
        throw new AppError(404, "MEMO_NOT_FOUND", "找不到这条碎念");
      }
      if (currentMemo.version !== input.version) {
        throw new AppError(409, "VERSION_CONFLICT", "碎念已在其他页面中更新", {
          serverVersion: currentMemo.version
        });
      }
      currentMemo = {
        ...currentMemo,
        content: input.content,
        tags: input.tags,
        location: input.location,
        status: input.status,
        isPinned: input.isPinned,
        publishedAt:
          input.status === "published" ? currentMemo.publishedAt ?? NOW : null,
        version: currentMemo.version + 1,
        updatedAt: NOW
      };
      return currentMemo;
    }
  );
  mocks.deleteMemo.mockImplementation(async (_db, id: string) => {
    if (!currentMemo || currentMemo.id !== id) {
      throw new AppError(404, "MEMO_NOT_FOUND", "找不到这条碎念");
    }
    currentMemo = null;
  });

  mocks.listPosts.mockImplementation(async () =>
    currentPost
      ? [
          {
            ...currentPost,
            contentMarkdown: undefined,
            contentHtml: undefined
          }
        ]
      : []
  );
  mocks.getPostById.mockImplementation(async (_db, id: string) =>
    currentPost?.id === id ? currentPost : null
  );
  mocks.getPostBySlug.mockImplementation(async (_db, slug: string) =>
    currentPost?.slug === slug ? currentPost : null
  );
  mocks.createDraft.mockImplementation(async (_db, input) => {
    if (currentPost?.slug === input.slug) {
      throw new AppError(409, "SLUG_CONFLICT", "该 slug 已被其他文章使用");
    }
    currentPost = makePost({
      title: input.title,
      slug: input.slug ?? "mcp-draft",
      excerpt: input.excerpt ?? "",
      contentMarkdown: input.contentMarkdown ?? "",
      tags: input.tags ?? []
    });
    return currentPost;
  });
  mocks.updatePost.mockImplementation(
    async (_db, _id: string, input: PostInput) => {
      const post = assertVersion(input.version);
      currentPost = {
        ...post,
        ...input,
        group: post.group,
        version: post.version + 1,
        updatedAt: NOW
      };
      return currentPost;
    }
  );
  mocks.changePostStatus.mockImplementation(
    async (_db, _id: string, expectedVersion: number, action: string) => {
      const post = assertVersion(expectedVersion);
      const status =
        action === "publish"
          ? "published"
          : action === "unpublish"
            ? "draft"
            : "archived";
      currentPost = {
        ...post,
        status,
        publishedAt: status === "published" ? NOW : post.publishedAt,
        version: post.version + 1,
        updatedAt: NOW
      };
      return currentPost;
    }
  );
  mocks.deletePost.mockImplementation(
    async (_db, _id: string, expectedVersion: number, confirmTitle: string) => {
      const post = assertVersion(expectedVersion);
      if (post.title !== confirmTitle) {
        throw new AppError(
          422,
          "POST_TITLE_MISMATCH",
          "确认标题与当前文章标题不一致"
        );
      }
      currentPost = null;
      return { id: post.id, title: post.title, deleted: true };
    }
  );
});

afterEach(async () => {
  await Promise.all([
    ...openClients.splice(0).map((client) => client.close()),
    ...openServers.splice(0).map((server) => server.close())
  ]);
  vi.restoreAllMocks();
});

describe("stateless blog MCP", () => {
  it("initializes and discovers the annotated post and memo tools", async () => {
    const client = await connectClient();
    const result = await client.listTools();

    expect(result.tools.map((tool) => tool.name)).toEqual([
      "search_posts",
      "get_post",
      "create_draft",
      "update_post",
      "change_post_status",
      "delete_post",
      "list_memos",
      "create_memo",
      "update_memo",
      "delete_memo"
    ]);
    expect(
      result.tools.find((tool) => tool.name === "get_post")?.annotations
    ).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(
      result.tools.find((tool) => tool.name === "delete_post")?.annotations
    ).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(
      result.tools.find((tool) => tool.name === "list_memos")?.annotations
    ).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(
      result.tools.find((tool) => tool.name === "create_memo")?.annotations
    ).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(
      result.tools.find((tool) => tool.name === "delete_memo")?.annotations
    ).toMatchObject({ readOnlyHint: false, destructiveHint: true });
  });

  it("emits portable tool input schemas without \\u regex escapes", async () => {
    const client = await connectClient();
    const result = await client.listTools();

    for (const tool of result.tools) {
      expect(JSON.stringify(tool.inputSchema)).not.toContain("\\u");
    }

    const getPostSlugSchema = (
      result.tools.find((tool) => tool.name === "get_post")?.inputSchema
        .properties as Record<string, { pattern?: string }>
    ).slug;
    expect(getPostSlugSchema?.pattern).toBe(
      "^[a-z0-9\u4e00-\u9fff]+(?:-[a-z0-9\u4e00-\u9fff]+)*$"
    );
  });

  it("validates mutually exclusive post locators", async () => {
    const client = await connectClient();

    const missingLocator = await client.callTool({
      name: "get_post",
      arguments: {}
    });
    const duplicateLocator = await client.callTool({
      name: "get_post",
      arguments: { postId: POST_ID, slug: "mcp-draft" }
    });

    expect(missingLocator).toMatchObject({ isError: true });
    expect(missingLocator.content).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          text: expect.stringContaining("postId 和 slug 必须且只能提供一个")
        })
      ])
    );
    expect(duplicateLocator).toMatchObject({ isError: true });
    expect(duplicateLocator.content).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          text: expect.stringContaining("postId 和 slug 必须且只能提供一个")
        })
      ])
    );
  });

  it("returns structured version conflicts", async () => {
    currentPost = makePost({ version: 3 });
    const client = await connectClient();
    const result = await client.callTool({
      name: "update_post",
      arguments: {
        postId: POST_ID,
        expectedVersion: 2,
        editableFields: {
          title: "MCP 草稿",
          slug: "mcp-draft",
          excerpt: "摘要",
          contentMarkdown: "正文",
          coverUrl: "",
          tags: ["mcp"]
        }
      }
    });

    expect(result.isError).toBe(true);
    expect(structuredData(result)).toEqual({
      error: {
        code: "VERSION_CONFLICT",
        message: "文章已在其他页面中更新",
        details: { serverVersion: 3 }
      }
    });
  });

  it("supports a stateless create, update, publish, read, and delete flow", async () => {
    const client = await connectClient();
    const created = await client.callTool({
      name: "create_draft",
      arguments: {
        title: "MCP 草稿",
        slug: "mcp-draft",
        contentMarkdown: "初始正文",
        tags: ["mcp"]
      }
    });
    expect(structuredData(created)).toMatchObject({
      data: { id: POST_ID, status: "draft", version: 0 }
    });

    const updated = await client.callTool({
      name: "update_post",
      arguments: {
        postId: POST_ID,
        expectedVersion: 0,
        editableFields: {
          title: "MCP 草稿（已修改）",
          slug: "mcp-draft",
          excerpt: "新摘要",
          contentMarkdown: "修改后的正文",
          coverUrl: "",
          tags: ["mcp", "codex"]
        }
      }
    });
    expect(structuredData(updated)).toMatchObject({
      data: { title: "MCP 草稿（已修改）", version: 1 }
    });

    const published = await client.callTool({
      name: "change_post_status",
      arguments: {
        postId: POST_ID,
        expectedVersion: 1,
        action: "publish"
      }
    });
    expect(structuredData(published)).toMatchObject({
      data: { status: "published", version: 2 }
    });

    const read = await client.callTool({
      name: "get_post",
      arguments: { slug: "mcp-draft" }
    });
    expect(structuredData(read)).toMatchObject({
      data: {
        contentMarkdown: "修改后的正文",
        status: "published",
        version: 2
      }
    });

    const rejectedDelete = await client.callTool({
      name: "delete_post",
      arguments: {
        postId: POST_ID,
        expectedVersion: 2,
        confirmTitle: "错误标题"
      }
    });
    expect(structuredData(rejectedDelete)).toMatchObject({
      error: { code: "POST_TITLE_MISMATCH" }
    });

    const deleted = await client.callTool({
      name: "delete_post",
      arguments: {
        postId: POST_ID,
        expectedVersion: 2,
        confirmTitle: "MCP 草稿（已修改）"
      }
    });
    expect(structuredData(deleted)).toMatchObject({
      data: { id: POST_ID, deleted: true }
    });
  });

  it("publishes a newly created article with the default version", async () => {
    const client = await connectClient();
    const created = await client.callTool({
      name: "create_draft",
      arguments: {
        title: "直接发布草稿",
        slug: "direct-publish-draft",
        contentMarkdown: "可以发布的正文"
      }
    });
    expect(structuredData(created)).toMatchObject({
      data: { status: "draft", version: 0 }
    });

    const published = await client.callTool({
      name: "change_post_status",
      arguments: {
        postId: POST_ID,
        action: "publish"
      }
    });

    expect(structuredData(published)).toMatchObject({
      data: { status: "published", version: 1 }
    });
    expect(mocks.changePostStatus).toHaveBeenCalledWith(
      expect.anything(),
      POST_ID,
      0,
      "publish"
    );
  });

  it("supports creating, listing, updating, and deleting memos", async () => {
    const client = await connectClient();
    const created = await client.callTool({
      name: "create_memo",
      arguments: {
        content: "傍晚散步 #日常 #上海",
        location: {
          name: "静安公园",
          latitude: 31.223456,
          longitude: 121.446789,
          precision: "approximate"
        }
      }
    });
    expect(created.isError).toBeFalsy();
    expect(structuredData(created)).toMatchObject({
      data: {
        id: MEMO_ID,
        status: "published",
        tags: ["日常", "上海"],
        location: {
          name: "静安公园",
          latitude: 31.223,
          longitude: 121.447,
          precision: "approximate"
        },
        version: 0
      }
    });

    const listed = await client.callTool({
      name: "list_memos",
      arguments: { tag: "日常" }
    });
    expect(structuredData(listed)).toMatchObject({
      data: [{ id: MEMO_ID, tags: ["日常", "上海"] }]
    });

    const updated = await client.callTool({
      name: "update_memo",
      arguments: {
        memoId: MEMO_ID,
        expectedVersion: 0,
        isPinned: true,
        status: "draft"
      }
    });
    expect(structuredData(updated)).toMatchObject({
      data: {
        id: MEMO_ID,
        content: "傍晚散步 #日常 #上海",
        isPinned: true,
        status: "draft",
        version: 1
      }
    });

    const staleDelete = await client.callTool({
      name: "delete_memo",
      arguments: {
        memoId: MEMO_ID,
        expectedVersion: 0
      }
    });
    expect(staleDelete.isError).toBe(true);
    expect(structuredData(staleDelete)).toMatchObject({
      error: {
        code: "VERSION_CONFLICT",
        details: { serverVersion: 1 }
      }
    });

    const deleted = await client.callTool({
      name: "delete_memo",
      arguments: {
        memoId: MEMO_ID,
        expectedVersion: 1
      }
    });
    expect(structuredData(deleted)).toMatchObject({
      data: { id: MEMO_ID, deleted: true }
    });
  });

  it("rejects empty memos and disabled memo tools cleanly", async () => {
    const client = await connectClient();
    const emptyMemo = await client.callTool({
      name: "create_memo",
      arguments: { content: "   " }
    });
    expect(emptyMemo.isError).toBe(true);
    expect(structuredData(emptyMemo)).toMatchObject({
      error: { code: "INVALID_MEMO_INPUT" }
    });

    memosEnabled = false;
    const disabledList = await client.callTool({
      name: "list_memos",
      arguments: {}
    });
    expect(disabledList.isError).toBe(true);
    expect(structuredData(disabledList)).toMatchObject({
      error: { code: "MEMOS_DISABLED" }
    });
  });

  it("creates a fresh MCP server for separate client sessions", async () => {
    const first = await connectClient();
    const second = await connectClient();

    const [firstTools, secondTools] = await Promise.all([
      first.listTools(),
      second.listTools()
    ]);
    expect(firstTools.tools).toHaveLength(10);
    expect(secondTools.tools).toHaveLength(10);
  });
});
