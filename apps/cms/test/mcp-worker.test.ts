import type {
  GroupDetail,
  GroupInput,
  GroupSummary,
  Memo,
  MemoCreateInput,
  MemoInput,
  PostDetail,
  PostInput,
  PostStatus
} from "@cf-blog/contracts";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("agents/mcp", () => ({ createMcpHandler: vi.fn() }));

const mocks = vi.hoisted(() => ({
  assertGroupPostsEligible: vi.fn(),
  createGroup: vi.fn(),
  createMemo: vi.fn(),
  createPost: vi.fn(),
  deleteGroup: vi.fn(),
  deleteMemo: vi.fn(),
  deletePost: vi.fn(),
  getBlogOverview: vi.fn(),
  getGroupById: vi.fn(),
  getGroupDetailForAdmin: vi.fn(),
  getMemoById: vi.fn(),
  getPostById: vi.fn(),
  getPostBySlug: vi.fn(),
  listMemosForMcp: vi.fn(),
  listPosts: vi.fn(),
  replaceGroupPosts: vi.fn(),
  requireMemosEnabled: vi.fn(),
  updateGroup: vi.fn(),
  updateMemo: vi.fn(),
  updatePost: vi.fn()
}));

vi.mock("../src/worker/db", () => ({
  assertGroupPostsEligible: mocks.assertGroupPostsEligible,
  createGroup: mocks.createGroup,
  deleteGroup: mocks.deleteGroup,
  getBlogOverview: mocks.getBlogOverview,
  getGroupById: mocks.getGroupById,
  getGroupDetailForAdmin: mocks.getGroupDetailForAdmin,
  getPostById: mocks.getPostById,
  getPostBySlug: mocks.getPostBySlug,
  listPosts: mocks.listPosts,
  replaceGroupPosts: mocks.replaceGroupPosts,
  updateGroup: mocks.updateGroup
}));

vi.mock("../src/worker/post-service", () => ({
  createPost: mocks.createPost,
  deletePost: mocks.deletePost,
  updatePost: mocks.updatePost
}));

vi.mock("../src/worker/memo-service", () => ({
  createMemo: mocks.createMemo,
  deleteMemo: mocks.deleteMemo,
  getMemoById: mocks.getMemoById,
  listMemosForMcp: mocks.listMemosForMcp,
  requireMemosEnabled: mocks.requireMemosEnabled,
  updateMemo: mocks.updateMemo
}));

import { createMcpHandler } from "agents/mcp";
import { AppError } from "../src/worker/http";
import { createBlogMcpServer, handleMcpRequest } from "../src/worker/mcp";

const POST_ID = "926a73a9-9432-4d52-8073-76f057929cb0";
const MEMO_ID = "7d6e60a2-1f6d-40c0-9843-76d3f1244551";
const GROUP_ID = "5b3e70b4-21f4-4c4f-b6d4-8e2f24d47c11";
const NOW = "2026-07-21T08:00:00.000Z";

let currentPost: PostDetail | null;
let currentMemo: Memo | null;
let currentGroup: GroupSummary | null;
let currentGroupPostIds: string[];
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
    coverUrl: "https://blog.example.com/media/cover.png",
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

function makeGroup(overrides: Partial<GroupSummary> = {}): GroupSummary {
  return {
    id: GROUP_ID,
    name: "Cloudflare 实战",
    slug: "cloudflare-shi-zhan",
    description: "边缘计算笔记",
    sortOrder: 0,
    postCount: 0,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides
  };
}

function makeGroupDetail(group: GroupSummary): GroupDetail {
  const posts =
    currentPost && currentGroupPostIds.includes(currentPost.id)
      ? [
          {
            id: currentPost.id,
            slug: currentPost.slug,
            title: currentPost.title,
            excerpt: currentPost.excerpt,
            coverUrl: currentPost.coverUrl,
            status: currentPost.status,
            tags: currentPost.tags,
            group: { id: group.id, name: group.name, slug: group.slug },
            groupPosition: 0,
            readingMinutes: currentPost.readingMinutes,
            publishedAt: currentPost.publishedAt,
            createdAt: currentPost.createdAt,
            updatedAt: currentPost.updatedAt,
            version: currentPost.version
          }
        ]
      : [];
  return {
    ...group,
    postCount: posts.length,
    posts
  };
}

function makePostSummary(post: PostDetail) {
  const { contentMarkdown: _md, contentHtml: _html, ...summary } = post;
  return summary;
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
  await client.listTools();
  openClients.push(client);
  openServers.push(server);
  return client;
}

function structuredData(result: Awaited<ReturnType<Client["callTool"]>>) {
  if (result.structuredContent) {
    return result.structuredContent as { data?: unknown; error?: unknown };
  }
  const text = (result.content as Array<{ text?: string }> | undefined)?.[0]?.text;
  if (text) {
    try {
      return JSON.parse(text) as { data?: unknown; error?: unknown };
    } catch {
      return {};
    }
  }
  return {};
}

beforeEach(() => {
  currentPost = null;
  currentMemo = null;
  currentGroup = null;
  currentGroupPostIds = [];
  memosEnabled = true;
  vi.clearAllMocks();
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);

  mocks.requireMemosEnabled.mockImplementation(async () => {
    if (!memosEnabled) {
      throw new AppError(404, "MEMOS_DISABLED", "碎念功能未启用");
    }
  });
  mocks.getBlogOverview.mockImplementation(
    async (_db, options: { recentLimit: number; includeTags: boolean }) => ({
      posts: {
        total: currentPost ? 1 : 0,
        drafts: currentPost?.status === "draft" ? 1 : 0,
        published: currentPost?.status === "published" ? 1 : 0,
        archived: currentPost?.status === "archived" ? 1 : 0
      },
      memos: memosEnabled
        ? {
            enabled: true,
            total: currentMemo ? 1 : 0,
            drafts: currentMemo?.status === "draft" ? 1 : 0,
            published: currentMemo?.status === "published" ? 1 : 0
          }
        : { enabled: false, total: 0, drafts: 0, published: 0 },
      groups: currentGroup
        ? [{ ...currentGroup, postCount: currentGroupPostIds.length }]
        : [],
      recentPosts:
        options.recentLimit > 0 && currentPost
          ? [makePostSummary(currentPost)]
          : [],
      recentMemos:
        options.recentLimit > 0 && memosEnabled && currentMemo
          ? [
              {
                id: currentMemo.id,
                content: currentMemo.content,
                tags: currentMemo.tags,
                status: currentMemo.status,
                isPinned: currentMemo.isPinned,
                publishedAt: currentMemo.publishedAt,
                updatedAt: currentMemo.updatedAt,
                version: currentMemo.version
              }
            ]
          : [],
      ...(options.includeTags ? { tags: [{ name: "mcp", count: 1 }] } : {})
    })
  );
  mocks.getGroupById.mockImplementation(async (_db, id: string) =>
    currentGroup?.id === id
      ? { ...currentGroup, postCount: currentGroupPostIds.length }
      : null
  );
  mocks.getGroupDetailForAdmin.mockImplementation(
    async (
      _db,
      locator: { groupId?: string; slug?: string; limit?: number; offset?: number }
    ) => {
      if (!currentGroup) return null;
      const matched =
        (locator.groupId && currentGroup.id === locator.groupId) ||
        (locator.slug && currentGroup.slug === locator.slug);
      if (!matched) return null;
      const detail = makeGroupDetail(currentGroup);
      const offset = locator.offset ?? 0;
      const limit = locator.limit ?? detail.posts.length;
      return {
        ...detail,
        posts: detail.posts.slice(offset, offset + limit)
      };
    }
  );
  mocks.assertGroupPostsEligible.mockImplementation(
    async (_db, postIds: string[]) => {
      for (const id of postIds) {
        if (!currentPost || currentPost.id !== id) {
          throw new AppError(404, "GROUP_POST_NOT_FOUND", "排序列表中包含不存在的文章");
        }
        if (currentPost.status !== "published") {
          throw new AppError(
            422,
            "GROUP_REQUIRES_PUBLISHED_POST",
            "系列只能包含已发布文章"
          );
        }
      }
    }
  );
  mocks.createGroup.mockImplementation(async (_db, input: GroupInput) => {
    currentGroup = makeGroup({
      name: input.name,
      slug: input.slug,
      description: input.description
    });
    currentGroupPostIds = [];
    return currentGroup;
  });
  mocks.updateGroup.mockImplementation(
    async (_db, id: string, input: GroupInput) => {
      if (!currentGroup || currentGroup.id !== id) {
        throw new AppError(404, "GROUP_NOT_FOUND", "找不到分组");
      }
      currentGroup = {
        ...currentGroup,
        name: input.name,
        slug: input.slug,
        description: input.description,
        updatedAt: NOW
      };
      return { ...currentGroup, postCount: currentGroupPostIds.length };
    }
  );
  mocks.replaceGroupPosts.mockImplementation(
    async (_db, id: string, postIds: string[]) => {
      if (!currentGroup || currentGroup.id !== id) {
        throw new AppError(404, "GROUP_NOT_FOUND", "找不到分组");
      }
      await mocks.assertGroupPostsEligible(_db, postIds);
      currentGroupPostIds = [...postIds];
      currentGroup = { ...currentGroup, postCount: postIds.length };
      return makeGroupDetail(currentGroup);
    }
  );
  mocks.deleteGroup.mockImplementation(
    async (_db, id: string, options?: { confirmName?: string }) => {
      if (!currentGroup || currentGroup.id !== id) {
        throw new AppError(404, "GROUP_NOT_FOUND", "找不到分组");
      }
      if (
        options?.confirmName !== undefined &&
        currentGroup.name !== options.confirmName
      ) {
        throw new AppError(
          422,
          "GROUP_NAME_MISMATCH",
          "确认名称与当前系列名称不一致"
        );
      }
      const deleted = { id: currentGroup.id, name: currentGroup.name, deleted: true as const };
      currentGroup = null;
      currentGroupPostIds = [];
      return deleted;
    }
  );

  mocks.listMemosForMcp.mockImplementation(async () => {
    if (!memosEnabled) {
      throw new AppError(404, "MEMOS_DISABLED", "碎念功能未启用");
    }
    return currentMemo
      ? [
          {
            ...currentMemo,
            imageCount: currentMemo.images.length,
            videoCount: currentMemo.videos.length
          }
        ]
      : [];
  });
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
    async (
      _db,
      id: string,
      _mediaBaseUrl: string,
      input: MemoInput,
      options?: { existing?: Memo }
    ) => {
      const target = options?.existing ?? currentMemo;
      if (!target || target.id !== id) {
        throw new AppError(404, "MEMO_NOT_FOUND", "找不到这条碎念");
      }
      if (target.version !== input.version) {
        throw new AppError(409, "VERSION_CONFLICT", "碎念已在其他页面中更新", {
          serverVersion: target.version
        });
      }
      currentMemo = {
        ...target,
        content: input.content,
        tags: input.tags,
        location: input.location,
        status: input.status,
        isPinned: input.isPinned,
        publishedAt:
          input.status === "published" ? target.publishedAt ?? NOW : null,
        version: target.version + 1,
        updatedAt: NOW
      };
      return currentMemo;
    }
  );
  mocks.deleteMemo.mockImplementation(
    async (_db, id: string, options?: { expectedVersion?: number }) => {
      if (!currentMemo || currentMemo.id !== id) {
        throw new AppError(404, "MEMO_NOT_FOUND", "找不到这条碎念");
      }
      if (
        options?.expectedVersion !== undefined &&
        currentMemo.version !== options.expectedVersion
      ) {
        throw new AppError(409, "VERSION_CONFLICT", "碎念已在其他页面中更新", {
          serverVersion: currentMemo.version
        });
      }
      currentMemo = null;
    }
  );

  mocks.listPosts.mockImplementation(async () =>
    currentPost ? [makePostSummary(currentPost)] : []
  );
  mocks.getPostById.mockImplementation(async (_db, id: string) =>
    currentPost?.id === id ? currentPost : null
  );
  mocks.getPostBySlug.mockImplementation(async (_db, slug: string) =>
    currentPost?.slug === slug ? currentPost : null
  );
  mocks.createPost.mockImplementation(async (_db, input) => {
    if (input.slug && currentPost?.slug === input.slug) {
      throw new AppError(409, "SLUG_CONFLICT", "该 slug 已被其他文章使用");
    }
    const status = input.status ?? "draft";
    if (input.groupId && status !== "published") {
      throw new AppError(
        422,
        "GROUP_REQUIRES_PUBLISHED_POST",
        "草稿和归档文章不能加入分组"
      );
    }
    const group =
      input.groupId && currentGroup?.id === input.groupId
        ? { id: currentGroup.id, name: currentGroup.name, slug: currentGroup.slug }
        : null;
    currentPost = makePost({
      title: input.title,
      slug: input.slug ?? "mcp-draft",
      excerpt: input.excerpt ?? "",
      contentMarkdown: input.contentMarkdown ?? "",
      coverUrl: input.coverUrl ?? "",
      tags: input.tags ?? [],
      status,
      publishedAt: status === "published" ? NOW : null,
      group,
      groupPosition: group ? 0 : null
    });
    return currentPost;
  });
  mocks.updatePost.mockImplementation(
    async (
      _db,
      _id: string,
      input: PostInput,
      options?: {
        snapshotPublished?: boolean;
        existing?: PostDetail;
        targetStatus?: PostStatus;
      }
    ) => {
      const post = options?.existing
        ? (() => {
            if (options.existing.version !== input.version) {
              throw new AppError(
                409,
                "VERSION_CONFLICT",
                "文章已在其他页面中更新",
                { serverVersion: options.existing.version }
              );
            }
            return options.existing;
          })()
        : assertVersion(input.version);
      const nextStatus = options?.targetStatus ?? post.status;
      const { groupId: _groupId, ...postFields } = input;
      currentPost = {
        ...post,
        ...postFields,
        status: nextStatus,
        publishedAt:
          nextStatus === "published" ? (post.publishedAt ?? NOW) : post.publishedAt,
        group: nextStatus === "published" ? post.group : null,
        groupPosition: nextStatus === "published" ? post.groupPosition : null,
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
  it("initializes with concise instructions and converged strict tool contracts", async () => {
    const client = await connectClient();
    const result = await client.listTools();

    expect(client.getInstructions()).toContain("get_overview");
    expect(result.tools.map((tool) => tool.name)).toEqual([
      "get_overview",
      "search_posts",
      "get_post",
      "create_post",
      "update_post",
      "delete_post",
      "get_series",
      "create_series",
      "update_series",
      "delete_series",
      "list_memos",
      "create_memo",
      "update_memo",
      "delete_memo"
    ]);
    for (const tool of result.tools) {
      expect(tool.inputSchema.additionalProperties).toBe(false);
      expect(tool.outputSchema).toBeDefined();
      expect(
        Object.keys(tool.inputSchema.properties ?? {}).length
      ).toBeLessThanOrEqual(8);
    }
    expect(
      result.tools.find((tool) => tool.name === "get_overview")?.annotations
    ).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(
      result.tools.find((tool) => tool.name === "get_series")?.annotations
    ).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(
      result.tools.find((tool) => tool.name === "delete_series")?.annotations
    ).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(
      result.tools.find((tool) => tool.name === "delete_post")?.annotations
    ).toMatchObject({ readOnlyHint: false, destructiveHint: true });
  });

  it("emits portable tool input schemas without \\u regex escapes or UUID regex bloat", async () => {
    const client = await connectClient();
    const result = await client.listTools();

    for (const tool of result.tools) {
      const serialized = JSON.stringify(tool.inputSchema);
      expect(serialized).not.toContain("\\u");
      expect(serialized).not.toContain("ffffffff-ffff-ffff-ffff-ffffffffffff");
    }

    const getPostSlugSchema = (
      result.tools.find((tool) => tool.name === "get_post")?.inputSchema
        .properties as Record<string, { pattern?: string }>
    ).slug;
    expect(getPostSlugSchema?.pattern).toBe(
      "^[a-z0-9\u4e00-\u9fff]+(?:-[a-z0-9\u4e00-\u9fff]+)*$"
    );
  });

  it("returns full blog overview including counts, series, recent content, and optional tags", async () => {
    currentPost = makePost({ status: "published", publishedAt: NOW });
    currentMemo = makeMemo();
    currentGroup = makeGroup({ postCount: 1 });
    currentGroupPostIds = [POST_ID];
    const client = await connectClient();

    const overview = await client.callTool({
      name: "get_overview",
      arguments: { recentLimit: 3, includeTags: true }
    });
    expect(overview.isError).toBeFalsy();
    expect(structuredData(overview)).toMatchObject({
      data: {
        posts: { total: 1, drafts: 0, published: 1, archived: 0 },
        memos: { enabled: true, total: 1, drafts: 0, published: 1 },
        groups: [{ id: GROUP_ID, name: "Cloudflare 实战", postCount: 1 }],
        recentPosts: [{ id: POST_ID }],
        recentMemos: [{ id: MEMO_ID, tags: ["日常"] }],
        tags: [{ name: "mcp", count: 1 }]
      }
    });

    memosEnabled = false;
    const overviewWithoutMemos = await client.callTool({
      name: "get_overview",
      arguments: { recentLimit: 0 }
    });
    expect(structuredData(overviewWithoutMemos)).toMatchObject({
      data: {
        memos: { enabled: false, total: 0, drafts: 0, published: 0 },
        recentPosts: [],
        recentMemos: []
      }
    });
  });

  it("validates mutually exclusive locators on get_post and get_series", async () => {
    const client = await connectClient();

    const missingPost = await client.callTool({
      name: "get_post",
      arguments: {}
    });
    const duplicatePost = await client.callTool({
      name: "get_post",
      arguments: { postId: POST_ID, slug: "mcp-draft" }
    });
    const missingSeries = await client.callTool({
      name: "get_series",
      arguments: {}
    });

    expect(missingPost).toMatchObject({ isError: true });
    expect(duplicatePost).toMatchObject({ isError: true });
    expect(missingSeries).toMatchObject({ isError: true });
    expect(missingPost.content).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          text: expect.stringContaining("postId 和 slug 必须且只能提供一个")
        })
      ])
    );
    expect(missingSeries.content).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          text: expect.stringContaining("groupId 和 slug 必须且只能提供一个")
        })
      ])
    );
  });

  it("returns structured version conflicts on update_post", async () => {
    currentPost = makePost({ version: 3 });
    const client = await connectClient();
    const result = await client.callTool({
      name: "update_post",
      arguments: {
        postId: POST_ID,
        expectedVersion: 2,
        title: "MCP 草稿（冲突）"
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

  it("supports converged create_post, one-step partial update + publish, read, and delete flow", async () => {
    const client = await connectClient();
    const created = await client.callTool({
      name: "create_post",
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
    expect(
      (structuredData(created).data as Record<string, unknown>).contentMarkdown
    ).toBeUndefined();
    const createdText = (created.content as Array<{ text: string }>)[0]?.text ?? "";
    expect(createdText).not.toContain("\n");

    const updatedAndPublished = await client.callTool({
      name: "update_post",
      arguments: {
        postId: POST_ID,
        expectedVersion: 0,
        title: "MCP 草稿（已发布）",
        excerpt: "新摘要",
        contentMarkdown: "修改后的正文",
        tags: ["mcp", "codex"],
        status: "published"
      }
    });
    expect(structuredData(updatedAndPublished)).toMatchObject({
      data: {
        title: "MCP 草稿（已发布）",
        status: "published",
        version: 1,
        tags: ["mcp", "codex"]
      }
    });
    expect(mocks.updatePost).toHaveBeenCalledWith(
      expect.anything(),
      POST_ID,
      expect.objectContaining({
        title: "MCP 草稿（已发布）",
        coverUrl: "",
        version: 0
      }),
      expect.objectContaining({
        snapshotPublished: true,
        existing: expect.objectContaining({ id: POST_ID }),
        targetStatus: "published"
      })
    );

    const metadataOnly = await client.callTool({
      name: "get_post",
      arguments: { slug: "mcp-draft", includeContent: false }
    });
    expect(structuredData(metadataOnly)).toMatchObject({
      data: { status: "published", version: 1 }
    });
    expect(
      (structuredData(metadataOnly).data as Record<string, unknown>)
        .contentMarkdown
    ).toBeUndefined();

    const read = await client.callTool({
      name: "get_post",
      arguments: { slug: "mcp-draft" }
    });
    expect(structuredData(read)).toMatchObject({
      data: {
        contentMarkdown: "修改后的正文",
        status: "published",
        version: 1
      }
    });

    const rejectedDelete = await client.callTool({
      name: "delete_post",
      arguments: {
        postId: POST_ID,
        expectedVersion: 1,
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
        expectedVersion: 1,
        confirmTitle: "MCP 草稿（已发布）"
      }
    });
    expect(structuredData(deleted)).toMatchObject({
      data: { id: POST_ID, deleted: true }
    });
  });

  it("supports one-step published create_post with series assignment", async () => {
    currentGroup = makeGroup();
    const client = await connectClient();

    const draftWithGroup = await client.callTool({
      name: "create_post",
      arguments: {
        title: "草稿入组失败",
        groupId: GROUP_ID
      }
    });
    expect(draftWithGroup.isError).toBe(true);
    expect(structuredData(draftWithGroup)).toMatchObject({
      error: { code: "GROUP_REQUIRES_PUBLISHED_POST" }
    });

    const published = await client.callTool({
      name: "create_post",
      arguments: {
        title: "一步发布文章",
        slug: "one-step-publish",
        contentMarkdown: "完整正文内容",
        status: "published",
        groupId: GROUP_ID
      }
    });
    expect(published.isError).toBeFalsy();
    expect(structuredData(published)).toMatchObject({
      data: {
        status: "published",
        group: { id: GROUP_ID, name: "Cloudflare 实战" },
        groupPosition: 0,
        version: 0
      }
    });
  });

  it("supports creating, reading, updating, and deleting series", async () => {
    currentPost = makePost({ status: "published", publishedAt: NOW });
    const client = await connectClient();

    const created = await client.callTool({
      name: "create_series",
      arguments: {
        name: "Cloudflare 实战",
        description: "边缘计算笔记",
        postIds: [POST_ID]
      }
    });
    expect(created.isError).toBeFalsy();
    expect(structuredData(created)).toMatchObject({
      data: {
        id: GROUP_ID,
        name: "Cloudflare 实战",
        postCount: 1
      }
    });

    const detail = await client.callTool({
      name: "get_series",
      arguments: { groupId: GROUP_ID }
    });
    expect(structuredData(detail)).toMatchObject({
      data: {
        id: GROUP_ID,
        posts: [{ id: POST_ID, title: "MCP 草稿", groupPosition: 0 }]
      },
      count: 1,
      hasMore: false
    });
    const seriesPost = (
      structuredData(detail).data as { posts: Array<Record<string, unknown>> }
    ).posts[0]!;
    expect(seriesPost.group).toBeUndefined();
    expect(seriesPost.excerpt).toBeUndefined();

    const updated = await client.callTool({
      name: "update_series",
      arguments: {
        groupId: GROUP_ID,
        name: "Cloudflare 深度实战",
        postIds: []
      }
    });
    expect(structuredData(updated)).toMatchObject({
      data: {
        id: GROUP_ID,
        name: "Cloudflare 深度实战",
        postCount: 0
      }
    });

    const rejectedDelete = await client.callTool({
      name: "delete_series",
      arguments: {
        groupId: GROUP_ID,
        confirmName: "错误系列名"
      }
    });
    expect(rejectedDelete.isError).toBe(true);
    expect(structuredData(rejectedDelete)).toMatchObject({
      error: { code: "GROUP_NAME_MISMATCH" }
    });

    const deleted = await client.callTool({
      name: "delete_series",
      arguments: {
        groupId: GROUP_ID,
        confirmName: "Cloudflare 深度实战"
      }
    });
    expect(structuredData(deleted)).toMatchObject({
      data: { id: GROUP_ID, name: "Cloudflare 深度实战", deleted: true }
    });
  });

  it("rejects ineligible series postIds before creating a group", async () => {
    currentPost = makePost({ status: "draft" });
    const client = await connectClient();

    const result = await client.callTool({
      name: "create_series",
      arguments: {
        name: "草稿系列",
        postIds: [POST_ID]
      }
    });
    expect(result.isError).toBe(true);
    expect(structuredData(result)).toMatchObject({
      error: { code: "GROUP_REQUIRES_PUBLISHED_POST" }
    });
    expect(mocks.createGroup).not.toHaveBeenCalled();
  });

  it("supports groupId, tag filtering, and pagination metadata on search_posts and list_memos", async () => {
    const posts = Array.from({ length: 3 }, (_, index) =>
      makePostSummary(
        makePost({
          id: `926a73a9-9432-4d52-8073-76f057929cb${index}`,
          slug: `post-${index}`,
          title: `文章 ${index}`
        })
      )
    );
    mocks.listPosts.mockResolvedValueOnce(posts);
    const memos = Array.from({ length: 3 }, (_, index) => ({
      ...makeMemo({
        id: `7d6e60a2-1f6d-40c0-9843-76d3f124455${index}`,
        content: `碎念 ${index} #日常`
      }),
      imageCount: index === 0 ? 2 : 0,
      videoCount: 0
    }));
    mocks.listMemosForMcp.mockResolvedValueOnce(memos);

    const client = await connectClient();
    const postPage = await client.callTool({
      name: "search_posts",
      arguments: { tag: "mcp", groupId: GROUP_ID, limit: 2, offset: 0 }
    });
    expect(mocks.listPosts).toHaveBeenCalledWith(expect.anything(), {
      query: undefined,
      status: undefined,
      tag: "mcp",
      groupId: GROUP_ID,
      limit: 3,
      offset: 0
    });
    expect(postPage.structuredContent).toMatchObject({
      count: 2,
      hasMore: true,
      nextOffset: 2
    });
    const firstPostItem = (
      postPage.structuredContent as { data: Array<Record<string, unknown>> }
    ).data[0]!;
    expect(firstPostItem.excerpt).toBeUndefined();
    expect(firstPostItem.createdAt).toBeUndefined();

    const memoPage = await client.callTool({
      name: "list_memos",
      arguments: { tag: "日常", limit: 2, offset: 4 }
    });
    expect(mocks.listMemosForMcp).toHaveBeenCalledWith(
      expect.anything(),
      "https://blog.example.com/media",
      {
        query: undefined,
        tag: "日常",
        status: undefined,
        limit: 3,
        offset: 4,
        includeMedia: false
      }
    );
    expect(memoPage.structuredContent).toMatchObject({
      count: 2,
      hasMore: true,
      nextOffset: 6
    });
    const firstMemoItem = (
      memoPage.structuredContent as { data: Array<Record<string, unknown>> }
    ).data[0]!;
    expect(firstMemoItem.imageCount).toBe(2);
    expect(firstMemoItem.images).toBeUndefined();
    expect(firstMemoItem.updatedAt).toBeUndefined();
  });

  it("rejects empty updates and unknown extra arguments", async () => {
    currentPost = makePost();
    currentMemo = makeMemo();
    currentGroup = makeGroup();
    const client = await connectClient();

    const emptyPostUpdate = await client.callTool({
      name: "update_post",
      arguments: { postId: POST_ID, expectedVersion: 0 }
    });
    expect(emptyPostUpdate.isError).toBe(true);
    expect(structuredData(emptyPostUpdate)).toMatchObject({
      error: { code: "INVALID_POST_UPDATE" }
    });

    const emptySeriesUpdate = await client.callTool({
      name: "update_series",
      arguments: { groupId: GROUP_ID }
    });
    expect(emptySeriesUpdate.isError).toBe(true);
    expect(structuredData(emptySeriesUpdate)).toMatchObject({
      error: { code: "INVALID_GROUP_UPDATE" }
    });

    const emptyMemoUpdate = await client.callTool({
      name: "update_memo",
      arguments: { memoId: MEMO_ID, expectedVersion: 0 }
    });
    expect(emptyMemoUpdate.isError).toBe(true);
    expect(structuredData(emptyMemoUpdate)).toMatchObject({
      error: { code: "INVALID_MEMO_UPDATE" }
    });

    const extraArg = await client.callTool({
      name: "search_posts",
      arguments: { limit: 5, unexpectedField: true }
    });
    expect(extraArg.isError).toBe(true);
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
    expect(mocks.getMemoById).toHaveBeenCalledTimes(1);
    expect(mocks.deleteMemo).toHaveBeenLastCalledWith(
      expect.anything(),
      MEMO_ID,
      { expectedVersion: 1 }
    );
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

  it("supports outlineOnly, chunked reading, and metadata-only D1 skip on get_post", async () => {
    const markdown = [
      "# 主标题",
      "",
      "引言内容",
      "",
      "```md",
      "## 代码块内非标题",
      "```",
      "",
      "## 第二节",
      "A".repeat(400)
    ].join("\n");
    currentPost = makePost({
      slug: "long-post",
      contentMarkdown: markdown,
      status: "published",
      publishedAt: NOW
    });
    const client = await connectClient();

    const meta = await client.callTool({
      name: "get_post",
      arguments: { slug: "long-post", includeContent: false }
    });
    expect(mocks.getPostBySlug).toHaveBeenLastCalledWith(
      expect.anything(),
      "long-post",
      { includeHtml: false, includeContent: false }
    );
    expect(structuredData(meta)).toMatchObject({
      data: { slug: "long-post", contentLength: markdown.length }
    });
    expect(
      (structuredData(meta).data as Record<string, unknown>).contentMarkdown
    ).toBeUndefined();

    const outline = await client.callTool({
      name: "get_post",
      arguments: { slug: "long-post", outlineOnly: true }
    });
    expect(structuredData(outline)).toMatchObject({
      data: {
        slug: "long-post",
        contentLength: markdown.length,
        outline: [
          { level: 1, text: "主标题", offset: 0 },
          { level: 2, text: "第二节" }
        ]
      }
    });
    expect(
      (structuredData(outline).data as Record<string, unknown>).contentMarkdown
    ).toBeUndefined();

    const chunk1 = await client.callTool({
      name: "get_post",
      arguments: { slug: "long-post", contentOffset: 0, maxContentChars: 200 }
    });
    const chunk1Data = structuredData(chunk1).data as {
      contentMarkdown: string;
      contentLength: number;
      contentOffset: number;
      contentTruncated: boolean;
      nextContentOffset?: number;
    };
    expect(chunk1Data.contentLength).toBe(markdown.length);
    expect(chunk1Data.contentOffset).toBe(0);
    expect(chunk1Data.contentTruncated).toBe(true);
    expect(chunk1Data.nextContentOffset).toBe(200);
    expect(chunk1Data.contentMarkdown).toBe(markdown.slice(0, 200));
  });

  it("truncates long excerpts and memos while supporting includeExcerpt and includeMedia", async () => {
    currentPost = makePost({
      excerpt: "摘".repeat(200),
      status: "published",
      publishedAt: NOW
    });
    currentMemo = makeMemo({
      content: "碎".repeat(600),
      images: [
        {
          id: "fdb9937c-e641-44d4-b00e-071c2c335c31",
          url: "https://blog.example.com/media/1.jpg",
          filename: "1.jpg",
          mimeType: "image/jpeg",
          bytes: 123456,
          alt: "日出",
          width: 4000,
          height: 3000
        }
      ]
    });
    const client = await connectClient();

    const overview = await client.callTool({
      name: "get_overview",
      arguments: { recentLimit: 1 }
    });
    const overviewData = structuredData(overview).data as {
      recentPosts: Array<Record<string, unknown>>;
      recentMemos: Array<Record<string, unknown>>;
    };
    expect(overviewData.recentPosts[0]?.excerpt).toBeUndefined();
    expect(overviewData.recentMemos[0]?.contentTruncated).toBe(true);
    expect((overviewData.recentMemos[0]?.content as string).length).toBe(201);

    const postsWithExcerpt = await client.callTool({
      name: "search_posts",
      arguments: { includeExcerpt: true }
    });
    const excerpt = (
      structuredData(postsWithExcerpt).data as Array<{ excerpt?: string }>
    )[0]?.excerpt;
    expect(excerpt?.length).toBe(121);
    expect(excerpt?.endsWith("…")).toBe(true);

    const memosWithMedia = await client.callTool({
      name: "list_memos",
      arguments: { includeMedia: true, maxContentChars: 100 }
    });
    const memoItem = (
      structuredData(memosWithMedia).data as Array<Record<string, unknown>>
    )[0]!;
    expect(memoItem.contentTruncated).toBe(true);
    expect((memoItem.content as string).length).toBe(101);
    expect(memoItem.images).toEqual([
      {
        id: "fdb9937c-e641-44d4-b00e-071c2c335c31",
        url: "https://blog.example.com/media/1.jpg",
        alt: "日出",
        width: 4000,
        height: 3000
      }
    ]);
  });

  it("appends Server-Timing header in handleMcpRequest", async () => {
    vi.mocked(createMcpHandler).mockReturnValueOnce(
      async () => new Response(JSON.stringify({ ok: true }), { status: 200 })
    );
    const response = await handleMcpRequest(
      new Request("https://admin.example.com/mcp", { method: "POST" }),
      { DB: {} as D1Database, MEDIA_BASE_URL: "https://blog.example.com/media" } as Env,
      {} as ExecutionContext,
      "tester@example.com",
      { authDurationMs: 12 }
    );
    const serverTiming = response.headers.get("Server-Timing") ?? "";
    expect(serverTiming).toContain("auth;dur=12");
    expect(serverTiming).toContain("total;dur=");
  });

  it("creates a fresh MCP server for separate client sessions", async () => {
    const first = await connectClient();
    const second = await connectClient();

    const [firstTools, secondTools] = await Promise.all([
      first.listTools(),
      second.listTools()
    ]);
    expect(firstTools.tools).toHaveLength(14);
    expect(secondTools.tools).toHaveLength(14);
  });
});
