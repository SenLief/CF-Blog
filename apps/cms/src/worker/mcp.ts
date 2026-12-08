import {
  contentSlugSchema,
  memoCreateSchema,
  memoInputSchema,
  memoLocationPrecisionSchema,
  memoStatusSchema,
  postInputSchema,
  postStatusSchema
} from "@cf-blog/contracts";
import type { PostDetail } from "@cf-blog/contracts";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createMcpHandler } from "agents/mcp";
import { z } from "zod";
import {
  getPostById,
  getPostBySlug,
  listPosts
} from "./db";
import { AppError } from "./http";
import {
  createMemo,
  deleteMemo,
  getMemoById,
  listMemos,
  requireMemosEnabled,
  updateMemo
} from "./memo-service";
import {
  changePostStatus,
  createDraft,
  deletePost,
  updatePost
} from "./post-service";

interface McpRequestContext {
  db: D1Database;
  mediaBaseUrl: string;
  actor: string;
}

const readOnlyAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false
} as const;

const createAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false
} as const;

const destructiveAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false
} as const;

const createDraftInputSchema = z.object({
  title: postInputSchema.shape.title.describe("文章标题"),
  slug: contentSlugSchema.optional().describe("可选文章 slug；省略时由标题生成"),
  excerpt: postInputSchema.shape.excerpt.optional().describe("可选摘要"),
  contentMarkdown: postInputSchema.shape.contentMarkdown
    .optional()
    .describe("Markdown 正文；省略时创建空草稿"),
  coverUrl: postInputSchema.shape.coverUrl.optional().describe("可选封面 URL"),
  tags: postInputSchema.shape.tags.optional().describe("可选标签列表")
});

const editablePostSchema = postInputSchema
  .omit({ groupId: true, version: true })
  .describe("文章的完整可编辑字段；请先 get_post，避免覆盖未读取的值");

const expectedVersionSchema = z
  .number()
  .int()
  .nonnegative()
  .default(0)
  .describe("并发控制版本；新建内容默认为 0，已有内容应使用最近一次读取的版本");

const mcpMemoLocationSchema = z
  .object({
    name: z.string().trim().min(1).max(120).describe("位置显示名称"),
    latitude: z.number().finite().min(-90).max(90).describe("纬度（-90 到 90）"),
    longitude: z.number().finite().min(-180).max(180).describe("经度（-180 到 180）"),
    precision: memoLocationPrecisionSchema
      .default("approximate")
      .describe("坐标精度：approximate（默认粗略坐标）或 exact（精确坐标）")
  })
  .describe("可选位置标签");

function parseOrAppError<T>(
  result: ReturnType<z.ZodType<T>["safeParse"]>,
  code: string
): T {
  if (result.success) return result.data;
  const message = result.error.issues[0]?.message ?? "输入参数无效";
  throw new AppError(422, code, message);
}

async function requireExistingMemo(
  context: McpRequestContext,
  memoId: string
) {
  await requireMemosEnabled(context.db);
  const existing = await getMemoById(
    context.db,
    memoId,
    context.mediaBaseUrl
  );
  if (!existing) {
    throw new AppError(404, "MEMO_NOT_FOUND", "找不到这条碎念");
  }
  return existing;
}

function publicPost(post: PostDetail): Omit<PostDetail, "contentHtml"> {
  const { contentHtml: _contentHtml, ...result } = post;
  return result;
}

function successResult(data: unknown) {
  const payload = { data };
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(payload, null, 2)
      }
    ],
    structuredContent: payload
  };
}

function errorResult(error: unknown) {
  const normalized =
    error instanceof AppError
      ? error
      : new AppError(500, "INTERNAL_ERROR", "服务器发生错误");
  const payload = {
    error: {
      code: normalized.code,
      message: normalized.message,
      ...(normalized.details === undefined
        ? {}
        : { details: normalized.details })
    }
  };
  return {
    isError: true,
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(payload, null, 2)
      }
    ],
    structuredContent: payload
  };
}

async function runTool(
  context: McpRequestContext,
  tool: string,
  resource: { postId?: string; memoId?: string } | undefined,
  operation: () => Promise<unknown>
) {
  try {
    const data = await operation();
    const resultId =
      data &&
      typeof data === "object" &&
      "id" in data &&
      typeof data.id === "string"
        ? data.id
        : undefined;
    const isMemoTool = tool.includes("memo");
    const postId = resource?.postId ?? (!isMemoTool ? resultId : undefined);
    const memoId = resource?.memoId ?? (isMemoTool ? resultId : undefined);
    console.log(
      JSON.stringify({
        message: "mcp_tool",
        actor: context.actor,
        tool,
        ...(postId ? { postId } : {}),
        ...(memoId ? { memoId } : {}),
        outcome: "success"
      })
    );
    return successResult(data);
  } catch (error) {
    const code = error instanceof AppError ? error.code : "INTERNAL_ERROR";
    console.error(
      JSON.stringify({
        message: "mcp_tool",
        actor: context.actor,
        tool,
        ...(resource?.postId ? { postId: resource.postId } : {}),
        ...(resource?.memoId ? { memoId: resource.memoId } : {}),
        outcome: "error",
        code
      })
    );
    return errorResult(error);
  }
}

export function createBlogMcpServer(context: McpRequestContext): McpServer {
  const server = new McpServer({
    name: "cf-blog",
    version: "1.0.0"
  });

  server.registerTool(
    "search_posts",
    {
      title: "搜索博客文章",
      description: "按标题或摘要搜索文章，并可按状态过滤。返回摘要，不返回正文。",
      inputSchema: z.object({
        query: z.string().trim().min(1).max(200).optional(),
        status: postStatusSchema.optional(),
        limit: z.number().int().min(1).max(50).default(20)
      }),
      annotations: readOnlyAnnotations
    },
    async ({ query, status, limit }) =>
      runTool(context, "search_posts", undefined, async () =>
        listPosts(context.db, { query, status, limit })
      )
  );

  server.registerTool(
    "get_post",
    {
      title: "读取博客文章",
      description: "通过文章 UUID 或 slug 读取完整 Markdown、元数据、状态和版本。",
      inputSchema: z
        .object({
          postId: z.string().uuid().optional(),
          slug: contentSlugSchema.optional()
        })
        .refine(({ postId, slug }) => Boolean(postId) !== Boolean(slug), {
          message: "postId 和 slug 必须且只能提供一个"
        }),
      annotations: readOnlyAnnotations
    },
    async ({ postId, slug }) =>
      runTool(context, "get_post", { postId }, async () => {
        const post = postId
          ? await getPostById(context.db, postId)
          : await getPostBySlug(context.db, slug!);
        if (!post) {
          throw new AppError(404, "POST_NOT_FOUND", "找不到文章");
        }
        return publicPost(post);
      })
  );

  server.registerTool(
    "create_draft",
    {
      title: "创建文章草稿",
      description: "创建一篇草稿。不会发布；slug 省略时由标题生成。",
      inputSchema: createDraftInputSchema,
      annotations: createAnnotations
    },
    async (input) =>
      runTool(context, "create_draft", undefined, async () =>
        publicPost(await createDraft(context.db, input))
      )
  );

  server.registerTool(
    "update_post",
    {
      title: "更新博客文章",
      description:
        "用完整字段更新文章。新建文章的 expectedVersion 可省略并默认为 0；已有文章应使用最近一次 get_post 返回的版本。如果文章已发布，本次修改会立即公开并在写入前创建版本快照。",
      inputSchema: z.object({
        postId: z.string().uuid(),
        expectedVersion: expectedVersionSchema,
        editableFields: editablePostSchema
      }),
      annotations: destructiveAnnotations
    },
    async ({ postId, expectedVersion, editableFields }) =>
      runTool(context, "update_post", { postId }, async () => {
        const existing = await getPostById(context.db, postId);
        if (!existing) {
          throw new AppError(404, "POST_NOT_FOUND", "找不到文章");
        }
        const input = postInputSchema.parse({
          ...editableFields,
          groupId: existing.group?.id ?? null,
          version: expectedVersion
        });
        const updated = await updatePost(context.db, postId, input, {
          snapshotPublished: true
        });
        return publicPost(updated);
      })
  );

  server.registerTool(
    "change_post_status",
    {
      title: "更改文章状态",
      description:
        "发布、撤回或归档文章。发布会校验标题、正文与图片替代文本；新建文章的 expectedVersion 可省略并默认为 0，已有文章应使用最近一次读取的版本。",
      inputSchema: z.object({
        postId: z.string().uuid(),
        expectedVersion: expectedVersionSchema,
        action: z.enum(["publish", "unpublish", "archive"])
      }),
      annotations: destructiveAnnotations
    },
    async ({ postId, expectedVersion, action }) =>
      runTool(context, "change_post_status", { postId }, async () =>
        publicPost(
          await changePostStatus(
            context.db,
            postId,
            expectedVersion,
            action
          )
        )
      )
  );

  server.registerTool(
    "delete_post",
    {
      title: "永久删除文章",
      description:
        "永久删除文章及其版本记录。confirmTitle 必须与当前标题完全一致；通常应优先归档。",
      inputSchema: z.object({
        postId: z.string().uuid(),
        expectedVersion: expectedVersionSchema,
        confirmTitle: postInputSchema.shape.title
      }),
      annotations: destructiveAnnotations
    },
    async ({ postId, expectedVersion, confirmTitle }) =>
      runTool(context, "delete_post", { postId }, async () =>
        deletePost(context.db, postId, expectedVersion, confirmTitle)
      )
  );

  server.registerTool(
    "list_memos",
    {
      title: "查询碎念列表",
      description: "按关键词、标签和状态查询碎念列表，包含版本号、附件、位置与时间。",
      inputSchema: z.object({
        query: z.string().trim().min(1).max(200).optional(),
        tag: z.string().trim().min(1).max(40).optional(),
        status: memoStatusSchema.optional(),
        limit: z.number().int().min(1).max(50).default(20)
      }),
      annotations: readOnlyAnnotations
    },
    async ({ query, tag, status, limit }) =>
      runTool(context, "list_memos", undefined, async () => {
        await requireMemosEnabled(context.db);
        return listMemos(context.db, context.mediaBaseUrl, {
          query,
          tag,
          status,
          limit
        });
      })
  );

  server.registerTool(
    "create_memo",
    {
      title: "发布碎念",
      description:
        "创建一条碎念。默认直接发布（status 为 published），也可设为 draft 保存草稿。正文为纯文本，可直接使用 #标签 添加最多 8 个标签。",
      inputSchema: z.object({
        content: z
          .string()
          .max(20_000)
          .default("")
          .describe("碎念纯文本正文，可直接使用 #标签 添加标签"),
        status: memoStatusSchema
          .default("published")
          .describe("published（默认直接发布）或 draft（保存为草稿）"),
        imageIds: z
          .array(z.string().uuid())
          .max(9)
          .optional()
          .describe("可选媒体库图片 UUID 列表，最多 9 张"),
        videoUrls: z
          .array(z.string().trim().min(1).max(2048))
          .max(4)
          .optional()
          .describe("可选视频链接列表（YouTube/Bilibili/Vimeo/HTTPS MP4/WebM），最多 4 个"),
        location: mcpMemoLocationSchema.nullable().optional()
      }),
      annotations: createAnnotations
    },
    async (input) =>
      runTool(context, "create_memo", undefined, async () => {
        await requireMemosEnabled(context.db);
        const parsed = parseOrAppError(
          memoCreateSchema.safeParse({
            content: input.content,
            status: input.status,
            imageIds: input.imageIds ?? [],
            videoUrls: input.videoUrls ?? [],
            location: input.location ?? null
          }),
          "INVALID_MEMO_INPUT"
        );
        return createMemo(context.db, context.mediaBaseUrl, parsed);
      })
  );

  server.registerTool(
    "update_memo",
    {
      title: "更新碎念",
      description:
        "更新已有碎念的正文、状态、置顶、附件或位置。未提供的字段将保持原值；需传入最近一次读取到的 expectedVersion。",
      inputSchema: z.object({
        memoId: z.string().uuid(),
        expectedVersion: expectedVersionSchema,
        content: z.string().max(20_000).optional(),
        status: memoStatusSchema.optional(),
        isPinned: z.boolean().optional(),
        imageIds: z.array(z.string().uuid()).max(9).optional(),
        videoUrls: z.array(z.string().trim().min(1).max(2048)).max(4).optional(),
        location: mcpMemoLocationSchema.nullable().optional()
      }),
      annotations: destructiveAnnotations
    },
    async ({
      memoId,
      expectedVersion,
      content,
      status,
      isPinned,
      imageIds,
      videoUrls,
      location
    }) =>
      runTool(context, "update_memo", { memoId }, async () => {
        const existing = await requireExistingMemo(context, memoId);
        const parsed = parseOrAppError(
          memoInputSchema.safeParse({
            content: content ?? existing.content,
            tags: existing.tags,
            imageIds: imageIds ?? existing.images.map((image) => image.id),
            videoUrls:
              videoUrls ?? existing.videos.map((video) => video.sourceUrl),
            location: location === undefined ? existing.location : location,
            status: status ?? existing.status,
            isPinned: isPinned ?? existing.isPinned,
            version: expectedVersion
          }),
          "INVALID_MEMO_INPUT"
        );
        return updateMemo(context.db, memoId, context.mediaBaseUrl, parsed);
      })
  );

  server.registerTool(
    "delete_memo",
    {
      title: "永久删除碎念",
      description:
        "永久删除一条碎念（不会删除媒体库中的原图）。需传入最近一次读取到的 expectedVersion。",
      inputSchema: z.object({
        memoId: z.string().uuid(),
        expectedVersion: expectedVersionSchema
      }),
      annotations: destructiveAnnotations
    },
    async ({ memoId, expectedVersion }) =>
      runTool(context, "delete_memo", { memoId }, async () => {
        const existing = await requireExistingMemo(context, memoId);
        if (existing.version !== expectedVersion) {
          throw new AppError(409, "VERSION_CONFLICT", "碎念已在其他页面中更新", {
            serverVersion: existing.version
          });
        }
        await deleteMemo(context.db, memoId);
        return { id: memoId, deleted: true };
      })
  );

  return server;
}

export function handleMcpRequest(
  request: Request,
  env: Env,
  executionContext: ExecutionContext,
  actor: string
): Promise<Response> {
  const server = createBlogMcpServer({
    db: env.DB,
    mediaBaseUrl: env.MEDIA_BASE_URL,
    actor
  });
  return createMcpHandler(server, {
    route: "/mcp",
    enableJsonResponse: true
  })(
    request,
    env,
    executionContext
  );
}
