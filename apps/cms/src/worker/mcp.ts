import {
  contentSlugSchema,
  groupInputSchema,
  memoCreateSchema,
  memoInputSchema,
  memoLocationPrecisionSchema,
  memoStatusSchema,
  postInputSchema,
  postStatusSchema,
  slugify,
  videoProviderSchema
} from "@cf-blog/contracts";
import type {
  GroupDetail,
  GroupSummary,
  PostDetail,
  PostSummary
} from "@cf-blog/contracts";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { createMcpHandler } from "agents/mcp";
import { z } from "zod";
import {
  assertGroupPostsEligible,
  createGroup,
  deleteGroup,
  getBlogOverview,
  getGroupById,
  getGroupDetailForAdmin,
  getPostById,
  getPostBySlug,
  listPosts,
  replaceGroupPosts,
  updateGroup
} from "./db";
import type { OverviewMemoRecord, PostDetailWithLength } from "./db";
import { AppError } from "./http";
import {
  createMemo,
  deleteMemo,
  getMemoById,
  listMemosForMcp,
  requireMemosEnabled,
  updateMemo
} from "./memo-service";
import type { McpMemoListItem } from "./memo-service";
import {
  createPost,
  deletePost,
  updatePost
} from "./post-service";

interface McpRequestTiming {
  tool?: string;
  toolMs?: number;
  payloadBytes?: number;
}

interface McpRequestContext {
  db: D1Database;
  mediaBaseUrl: string;
  actor: string;
  timing?: McpRequestTiming;
}

const OVERVIEW_MEMO_MAX_CHARS = 200;
const SEARCH_EXCERPT_MAX_CHARS = 120;
const textEncoder = new TextEncoder();

const MCP_INSTRUCTIONS = [
  "概览与系列：查博客统计、全部系列列表或最近动态优先调 get_overview；查单个系列内的有序文章调 get_series（支持 limit/offset 分页）；create_series/update_series 可一步管理系列信息与文章顺序。",
  "文章：search_posts 默认返回紧凑摘要（不含正文与摘要，传 includeExcerpt=true 可带截断摘要），改状态或删除直接复用返回的 id 和 version；读正文用 get_post（长文可先 outlineOnly=true 查目录，再用 contentOffset/maxContentChars 分段读取；仅查元数据传 includeContent=false）；create_post 默认建草稿，显式传 status=published 可一步发布；update_post 支持仅传变更字段并可一步改 status。",
  "碎念：list_memos 默认返回紧凑列表（超 500 字截断，媒体仅返回计数；传 includeMedia=true 查附件详情），create_memo 默认直接发布，标签写在正文 #标签 中，update_memo 支持仅传变更字段。",
  "并发与删除：文章/碎念修改或删除传最近读取的 expectedVersion（新建默认 0）；遇 VERSION_CONFLICT 先重读再操作。删除文章/系列需传与当前标题/名称完全一致的确认字段。"
].join("\n");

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

const strictUuidSchema = z.string().uuid();
const mcpUuidSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .refine((value) => strictUuidSchema.safeParse(value).success, {
    message: "请输入有效的 UUID"
  });

const mcpCoverUrlSchema = z.string().trim().max(2048);

const expectedVersionSchema = z
  .number()
  .int()
  .nonnegative()
  .default(0)
  .describe("版本号（新建默认 0；已有内容传最近读取的 version）");

const mcpMemoLocationSchema = z
  .object({
    name: z.string().trim().min(1).max(120).describe("位置名称"),
    latitude: z.number().finite().min(-90).max(90).describe("纬度（-90 到 90）"),
    longitude: z.number().finite().min(-180).max(180).describe("经度（-180 到 180）"),
    precision: memoLocationPrecisionSchema
      .default("approximate")
      .describe("精度：approximate（默认粗略）或 exact（精确）")
  })
  .strict()
  .describe("可选位置标签");

const getOverviewInputSchema = z
  .object({
    recentLimit: z
      .number()
      .int()
      .min(0)
      .max(20)
      .default(5)
      .describe("返回的最近文章和碎念条数（0-20，默认 5；传 0 仅查统计与系列列表）"),
    includeTags: z
      .boolean()
      .default(false)
      .describe("是否附带已发布文章的标签统计（默认 false）")
  })
  .strict();

const searchPostsInputSchema = z
  .object({
    query: z.string().trim().min(1).max(200).optional().describe("按标题或摘要搜索的关键词"),
    status: postStatusSchema.optional().describe("按状态过滤：draft/published/archived"),
    tag: z.string().trim().min(1).max(40).optional().describe("按标签精确过滤（不区分大小写）"),
    groupId: mcpUuidSchema.optional().describe("按所属系列 UUID 过滤"),
    limit: z.number().int().min(1).max(50).default(10).describe("返回条数（1-50，默认 10）"),
    offset: z.number().int().min(0).max(1000).default(0).describe("分页偏移量（默认 0）"),
    includeExcerpt: z
      .boolean()
      .default(false)
      .describe("是否附带截断摘要（最多 120 字，默认 false）")
  })
  .strict();

const getPostInputSchema = z
  .object({
    postId: mcpUuidSchema.optional().describe("文章 UUID（与 slug 二选一）"),
    slug: contentSlugSchema.optional().describe("文章 slug（与 postId 二选一）"),
    includeContent: z
      .boolean()
      .default(true)
      .describe("是否返回 Markdown 正文，默认 true；仅查元数据或版本时传 false"),
    outlineOnly: z
      .boolean()
      .default(false)
      .describe("仅返回 Markdown 标题大纲与字符数，不返回正文（默认 false）"),
    contentOffset: z
      .number()
      .int()
      .min(0)
      .default(0)
      .describe("正文切片起始字符偏移量（默认 0）"),
    maxContentChars: z
      .number()
      .int()
      .min(200)
      .max(50_000)
      .optional()
      .describe("可选正文最大返回字符数；超长时截断并返回 contentTruncated 与 nextContentOffset")
  })
  .strict()
  .refine(({ postId, slug }) => Boolean(postId) !== Boolean(slug), {
    message: "postId 和 slug 必须且只能提供一个"
  });

const createPostInputSchema = z
  .object({
    title: postInputSchema.shape.title.describe("文章标题"),
    slug: contentSlugSchema.optional().describe("可选 slug；省略时由标题生成"),
    excerpt: postInputSchema.shape.excerpt.optional().describe("可选摘要；省略时由正文提取"),
    contentMarkdown: postInputSchema.shape.contentMarkdown
      .optional()
      .describe("Markdown 正文；创建草稿时可省略，直接发布时必填且图片需含 alt 文本"),
    coverUrl: mcpCoverUrlSchema.optional().describe("可选封面 HTTPS URL"),
    tags: postInputSchema.shape.tags.optional().describe("可选标签列表（最多 20 个）"),
    status: z
      .enum(["draft", "published"])
      .default("draft")
      .describe("初始状态：draft（默认草稿）或 published（直接校验并发布）"),
    groupId: mcpUuidSchema
      .optional()
      .describe("可选所属系列 UUID（仅 status=published 且非独立页时可用）")
  })
  .strict();

const updatePostInputSchema = z
  .object({
    postId: mcpUuidSchema.describe("文章 UUID"),
    expectedVersion: expectedVersionSchema,
    title: postInputSchema.shape.title.optional().describe("新标题（省略保持不变）"),
    slug: contentSlugSchema.optional().describe("新 slug（省略保持不变）"),
    excerpt: postInputSchema.shape.excerpt.optional().describe("新摘要（省略保持不变）"),
    contentMarkdown: postInputSchema.shape.contentMarkdown
      .optional()
      .describe("新 Markdown 正文（省略保持不变）"),
    tags: postInputSchema.shape.tags
      .optional()
      .describe("完整新标签列表；替换原标签（省略保持不变）"),
    status: postStatusSchema
      .optional()
      .describe("目标状态：published（发布）/draft（撤回草稿）/archived（归档）；省略保持原状态")
  })
  .strict();

const deletePostInputSchema = z
  .object({
    postId: mcpUuidSchema.describe("文章 UUID"),
    expectedVersion: expectedVersionSchema,
    confirmTitle: postInputSchema.shape.title.describe("必须与当前文章标题完全一致")
  })
  .strict();

const getSeriesInputSchema = z
  .object({
    groupId: mcpUuidSchema.optional().describe("系列 UUID（与 slug 二选一）"),
    slug: contentSlugSchema.optional().describe("系列 slug（与 groupId 二选一）"),
    limit: z
      .number()
      .int()
      .min(1)
      .max(100)
      .default(20)
      .describe("返回系列文章条数（1-100，默认 20）"),
    offset: z
      .number()
      .int()
      .min(0)
      .max(1000)
      .default(0)
      .describe("系列文章分页偏移量（默认 0）")
  })
  .strict()
  .refine(({ groupId, slug }) => Boolean(groupId) !== Boolean(slug), {
    message: "groupId 和 slug 必须且只能提供一个"
  });

const createSeriesInputSchema = z
  .object({
    name: groupInputSchema.shape.name.describe("系列名称"),
    slug: contentSlugSchema.optional().describe("可选系列 slug；省略时由名称自动生成"),
    description: groupInputSchema.shape.description
      .default("")
      .describe("可选系列简介"),
    postIds: z
      .array(mcpUuidSchema)
      .max(100)
      .optional()
      .describe("可选初始已发布文章 UUID 顺序列表（独立页或已属其他系列的文章会被拒绝）")
  })
  .strict();

const updateSeriesInputSchema = z
  .object({
    groupId: mcpUuidSchema.describe("系列 UUID"),
    name: groupInputSchema.shape.name.optional().describe("新系列名称（省略保持不变）"),
    slug: contentSlugSchema.optional().describe("新系列 slug（省略保持不变）"),
    description: groupInputSchema.shape.description
      .optional()
      .describe("新系列简介（省略保持不变）"),
    postIds: z
      .array(mcpUuidSchema)
      .max(100)
      .optional()
      .describe("完整的新文章 UUID 顺序列表（仅限已发布非独立页文章；传空数组清空系列；省略保持不变）")
  })
  .strict();

const deleteSeriesInputSchema = z
  .object({
    groupId: mcpUuidSchema.describe("系列 UUID"),
    confirmName: groupInputSchema.shape.name.describe("必须与当前系列名称完全一致")
  })
  .strict();

const listMemosInputSchema = z
  .object({
    query: z.string().trim().min(1).max(200).optional().describe("按正文或标签搜索的关键词"),
    tag: z.string().trim().min(1).max(40).optional().describe("按标签精确过滤（不区分大小写）"),
    status: memoStatusSchema.optional().describe("按状态过滤：draft/published"),
    limit: z.number().int().min(1).max(50).default(10).describe("返回条数（1-50，默认 10）"),
    offset: z.number().int().min(0).max(1000).default(0).describe("分页偏移量（默认 0）"),
    includeMedia: z
      .boolean()
      .default(false)
      .describe("是否返回图片与视频附件详情（默认 false，仅在存在附件时返回 imageCount/videoCount）"),
    maxContentChars: z
      .number()
      .int()
      .min(50)
      .max(20_000)
      .default(500)
      .describe("每条碎念正文最大返回字符数（默认 500）")
  })
  .strict();

const createMemoInputSchema = z
  .object({
    content: z
      .string()
      .max(20_000)
      .default("")
      .describe("碎念纯文本正文，可直接写 #标签（最多 8 个）"),
    status: memoStatusSchema
      .default("published")
      .describe("published（默认直接发布）或 draft（草稿）"),
    imageIds: z
      .array(mcpUuidSchema)
      .max(9)
      .optional()
      .describe("可选媒体库图片 UUID 列表（最多 9 张）"),
    videoUrls: z
      .array(z.string().trim().min(1).max(2048))
      .max(4)
      .optional()
      .describe("可选视频链接（YouTube/Bilibili/Vimeo/HTTPS MP4/WebM，最多 4 个）"),
    location: mcpMemoLocationSchema.optional()
  })
  .strict();

const updateMemoInputSchema = z
  .object({
    memoId: mcpUuidSchema.describe("碎念 UUID"),
    expectedVersion: expectedVersionSchema,
    content: z.string().max(20_000).optional().describe("新正文（省略保持不变）"),
    status: memoStatusSchema.optional().describe("新状态：draft/published（省略保持不变）"),
    isPinned: z.boolean().optional().describe("是否置顶（省略保持不变）"),
    imageIds: z
      .array(mcpUuidSchema)
      .max(9)
      .optional()
      .describe("完整新图片 UUID 列表（省略保持不变）"),
    videoUrls: z
      .array(z.string().trim().min(1).max(2048))
      .max(4)
      .optional()
      .describe("完整新视频链接列表（省略保持不变）"),
    location: mcpMemoLocationSchema
      .nullable()
      .optional()
      .describe("新位置对象；传 null 清空（省略保持不变）")
  })
  .strict();

const deleteMemoInputSchema = z
  .object({
    memoId: mcpUuidSchema.describe("碎念 UUID"),
    expectedVersion: expectedVersionSchema
  })
  .strict();

const groupReferenceOutputSchema = z.object({
  id: z.string(),
  name: z.string(),
  slug: z.string()
});

const groupSummaryOutputSchema = z.object({
  id: z.string(),
  name: z.string(),
  slug: z.string(),
  description: z.string(),
  sortOrder: z.number(),
  postCount: z.number(),
  createdAt: z.string(),
  updatedAt: z.string()
});

const postSummaryOutputSchema = z.object({
  id: z.string(),
  slug: z.string(),
  title: z.string(),
  excerpt: z.string(),
  coverUrl: z.string(),
  status: postStatusSchema,
  tags: z.array(z.string()),
  group: groupReferenceOutputSchema.nullable(),
  groupPosition: z.number().nullable(),
  readingMinutes: z.number(),
  publishedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  version: z.number()
});

const postOutlineItemOutputSchema = z.object({
  level: z.number(),
  text: z.string(),
  offset: z.number()
});

const postDetailOutputSchema = postSummaryOutputSchema.extend({
  contentMarkdown: z.string().optional(),
  contentLength: z.number().optional(),
  contentOffset: z.number().optional(),
  contentTruncated: z.boolean().optional(),
  nextContentOffset: z.number().optional(),
  outline: z.array(postOutlineItemOutputSchema).optional()
});

const overviewPostSummaryOutputSchema = z.object({
  id: z.string(),
  slug: z.string(),
  title: z.string(),
  status: postStatusSchema,
  tags: z.array(z.string()).optional(),
  group: groupReferenceOutputSchema.optional(),
  publishedAt: z.string().optional(),
  updatedAt: z.string().optional(),
  version: z.number()
});

const compactPostSummaryOutputSchema = z.object({
  id: z.string(),
  slug: z.string(),
  title: z.string(),
  excerpt: z.string().optional(),
  coverUrl: z.string().optional(),
  status: postStatusSchema,
  tags: z.array(z.string()).optional(),
  group: groupReferenceOutputSchema.optional(),
  groupPosition: z.number().optional(),
  readingMinutes: z.number(),
  publishedAt: z.string().optional(),
  updatedAt: z.string().optional(),
  version: z.number()
});

const seriesPostSummaryOutputSchema = z.object({
  id: z.string(),
  slug: z.string(),
  title: z.string(),
  groupPosition: z.number().nullable(),
  status: postStatusSchema,
  tags: z.array(z.string()).optional(),
  readingMinutes: z.number(),
  publishedAt: z.string().optional(),
  updatedAt: z.string().optional(),
  version: z.number()
});

const overviewMemoSummaryOutputSchema = z.object({
  id: z.string(),
  content: z.string(),
  contentTruncated: z.boolean().optional(),
  tags: z.array(z.string()).optional(),
  status: memoStatusSchema,
  isPinned: z.boolean().optional(),
  publishedAt: z.string().optional(),
  updatedAt: z.string().optional(),
  version: z.number()
});

const getOverviewOutputSchema = z.object({
  data: z.object({
    posts: z.object({
      total: z.number(),
      drafts: z.number(),
      published: z.number(),
      archived: z.number()
    }),
    memos: z.object({
      enabled: z.boolean(),
      total: z.number(),
      drafts: z.number(),
      published: z.number()
    }),
    groups: z.array(groupSummaryOutputSchema),
    recentPosts: z.array(overviewPostSummaryOutputSchema),
    recentMemos: z.array(overviewMemoSummaryOutputSchema),
    tags: z
      .array(
        z.object({
          name: z.string(),
          count: z.number()
        })
      )
      .optional()
  })
});

const searchPostsOutputSchema = z.object({
  data: z.array(compactPostSummaryOutputSchema),
  count: z.number(),
  hasMore: z.boolean(),
  nextOffset: z.number().optional()
});

const getPostOutputSchema = z.object({
  data: postDetailOutputSchema
});

const postMutationOutputSchema = z.object({
  data: postSummaryOutputSchema
});

const deletePostOutputSchema = z.object({
  data: z.object({
    id: z.string(),
    title: z.string(),
    deleted: z.literal(true)
  })
});

const getSeriesOutputSchema = z.object({
  data: groupSummaryOutputSchema.extend({
    posts: z.array(seriesPostSummaryOutputSchema)
  }),
  count: z.number(),
  hasMore: z.boolean(),
  nextOffset: z.number().optional()
});

const seriesMutationOutputSchema = z.object({
  data: groupSummaryOutputSchema
});

const deleteSeriesOutputSchema = z.object({
  data: z.object({
    id: z.string(),
    name: z.string(),
    deleted: z.literal(true)
  })
});

const memoImageOutputSchema = z.object({
  id: z.string(),
  url: z.string(),
  filename: z.string(),
  mimeType: z.string(),
  bytes: z.number(),
  alt: z.string(),
  width: z.number().nullable(),
  height: z.number().nullable()
});

const memoVideoOutputSchema = z.object({
  sourceUrl: z.string(),
  provider: videoProviderSchema,
  preview: z.object({
    kind: z.enum(["iframe", "video"]),
    url: z.string(),
    mimeType: z.enum(["video/mp4", "video/webm"]).optional()
  })
});

const memoLocationOutputSchema = z.object({
  name: z.string(),
  latitude: z.number(),
  longitude: z.number(),
  precision: memoLocationPrecisionSchema
});

const memoOutputSchema = z.object({
  id: z.string(),
  content: z.string(),
  tags: z.array(z.string()),
  images: z.array(memoImageOutputSchema),
  videos: z.array(memoVideoOutputSchema),
  location: memoLocationOutputSchema.nullable(),
  status: memoStatusSchema,
  isPinned: z.boolean(),
  publishedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  version: z.number()
});

const compactMemoImageOutputSchema = z.object({
  id: z.string(),
  url: z.string(),
  alt: z.string().optional(),
  width: z.number().optional(),
  height: z.number().optional()
});

const listMemoItemOutputSchema = z.object({
  id: z.string(),
  content: z.string(),
  contentTruncated: z.boolean().optional(),
  tags: z.array(z.string()).optional(),
  images: z.array(compactMemoImageOutputSchema).optional(),
  videos: z.array(memoVideoOutputSchema).optional(),
  imageCount: z.number().optional(),
  videoCount: z.number().optional(),
  location: memoLocationOutputSchema.optional(),
  status: memoStatusSchema,
  isPinned: z.boolean().optional(),
  publishedAt: z.string().optional(),
  updatedAt: z.string().optional(),
  version: z.number()
});

const listMemosOutputSchema = z.object({
  data: z.array(listMemoItemOutputSchema),
  count: z.number(),
  hasMore: z.boolean(),
  nextOffset: z.number().optional()
});

const memoMutationOutputSchema = z.object({
  data: memoOutputSchema
});

const deleteMemoOutputSchema = z.object({
  data: z.object({
    id: z.string(),
    deleted: z.literal(true)
  })
});

interface ToolCatalogSpec {
  name: string;
  title: string;
  description: string;
  inputSchema: z.ZodType;
  outputSchema: z.ZodType;
  annotations: Tool["annotations"];
}

let cachedListToolsResult: { tools: Tool[] } | null = null;

function buildCachedListToolsResult(specs: readonly ToolCatalogSpec[]): {
  tools: Tool[];
} {
  if (!cachedListToolsResult) {
    cachedListToolsResult = {
      tools: specs.map((spec) => ({
        name: spec.name,
        title: spec.title,
        description: spec.description,
        inputSchema: z.toJSONSchema(spec.inputSchema, {
          target: "draft-7",
          io: "input"
        }) as Tool["inputSchema"],
        outputSchema: z.toJSONSchema(spec.outputSchema, {
          target: "draft-7",
          io: "output"
        }) as Tool["outputSchema"],
        annotations: spec.annotations,
        execution: { taskSupport: "forbidden" }
      }))
    };
  }
  return cachedListToolsResult;
}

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

function truncatePreview(
  text: string,
  maxChars: number
): { text: string; truncated: boolean } {
  if (text.length <= maxChars) {
    return { text, truncated: false };
  }
  let end = maxChars;
  const lastCode = text.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return { text: `${text.slice(0, end)}…`, truncated: true };
}

function sliceContent(
  markdown: string,
  offset: number,
  maxChars?: number
): {
  contentMarkdown: string;
  contentLength: number;
  contentOffset: number;
  contentTruncated: boolean;
  nextContentOffset?: number;
} {
  const contentLength = markdown.length;
  let start = Math.min(offset, contentLength);
  if (start > 0 && start < contentLength) {
    const code = markdown.charCodeAt(start);
    if (code >= 0xdc00 && code <= 0xdfff) {
      start += 1;
    }
  }
  if (maxChars === undefined) {
    return {
      contentMarkdown: start > 0 ? markdown.slice(start) : markdown,
      contentLength,
      contentOffset: start,
      contentTruncated: false
    };
  }
  let end = Math.min(start + maxChars, contentLength);
  if (end > start && end < contentLength) {
    const prevCode = markdown.charCodeAt(end - 1);
    if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
      end -= 1;
    }
  }
  const truncated = end < contentLength;
  return {
    contentMarkdown: markdown.slice(start, end),
    contentLength,
    contentOffset: start,
    contentTruncated: truncated,
    ...(truncated ? { nextContentOffset: end } : {})
  };
}

function extractMarkdownOutline(
  markdown: string
): Array<{ level: number; text: string; offset: number }> {
  const outline: Array<{ level: number; text: string; offset: number }> = [];
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;
  let offset = 0;
  for (const line of markdown.split("\n")) {
    const trimmed = line.trimStart();
    const fenceMatch = trimmed.match(/^(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      if (!inFence) {
        inFence = true;
        fenceChar = marker[0]!;
        fenceLen = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen) {
        inFence = false;
      }
    } else if (!inFence) {
      const headingMatch = line.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/);
      if (headingMatch) {
        outline.push({
          level: headingMatch[1]!.length,
          text: headingMatch[2]!.trim(),
          offset
        });
      }
    }
    offset += line.length + 1;
  }
  return outline;
}

function compactTimestamps(
  publishedAt: string | null,
  updatedAt: string
): { publishedAt?: string; updatedAt?: string } {
  return {
    ...(publishedAt ? { publishedAt } : {}),
    ...(!publishedAt || updatedAt !== publishedAt ? { updatedAt } : {})
  };
}

function postSummary(post: PostDetailWithLength): PostSummary {
  const {
    contentHtml: _contentHtml,
    contentMarkdown: _contentMarkdown,
    contentLength: _contentLength,
    ...summary
  } = post;
  return summary;
}

function publicPost(post: PostDetailWithLength): Omit<PostDetail, "contentHtml"> {
  const {
    contentHtml: _contentHtml,
    contentLength: _contentLength,
    ...result
  } = post;
  return result;
}

function overviewPostSummary(post: PostSummary) {
  return {
    id: post.id,
    slug: post.slug,
    title: post.title,
    status: post.status,
    ...(post.tags.length > 0 ? { tags: post.tags } : {}),
    ...(post.group ? { group: post.group } : {}),
    ...compactTimestamps(post.publishedAt, post.updatedAt),
    version: post.version
  };
}

function compactPostSummary(
  post: PostSummary,
  options: { includeExcerpt: boolean }
) {
  const excerpt =
    options.includeExcerpt && post.excerpt
      ? truncatePreview(post.excerpt, SEARCH_EXCERPT_MAX_CHARS).text
      : undefined;
  return {
    id: post.id,
    slug: post.slug,
    title: post.title,
    ...(excerpt ? { excerpt } : {}),
    ...(post.coverUrl ? { coverUrl: post.coverUrl } : {}),
    status: post.status,
    ...(post.tags.length > 0 ? { tags: post.tags } : {}),
    ...(post.group ? { group: post.group } : {}),
    ...(post.group && post.groupPosition !== null
      ? { groupPosition: post.groupPosition }
      : {}),
    readingMinutes: post.readingMinutes,
    ...compactTimestamps(post.publishedAt, post.updatedAt),
    version: post.version
  };
}

function seriesPostSummary(post: PostSummary) {
  return {
    id: post.id,
    slug: post.slug,
    title: post.title,
    groupPosition: post.groupPosition,
    status: post.status,
    ...(post.tags.length > 0 ? { tags: post.tags } : {}),
    readingMinutes: post.readingMinutes,
    ...compactTimestamps(post.publishedAt, post.updatedAt),
    version: post.version
  };
}

function groupSummaryFromDetail(detail: GroupDetail): GroupSummary {
  const { posts: _posts, ...summary } = detail;
  return summary;
}

function overviewMemoSummary(memo: OverviewMemoRecord) {
  const preview = truncatePreview(memo.content, OVERVIEW_MEMO_MAX_CHARS);
  return {
    id: memo.id,
    content: preview.text,
    ...(preview.truncated ? { contentTruncated: true } : {}),
    ...(memo.tags.length > 0 ? { tags: memo.tags } : {}),
    status: memo.status,
    ...(memo.isPinned ? { isPinned: true } : {}),
    ...compactTimestamps(memo.publishedAt, memo.updatedAt),
    version: memo.version
  };
}

function listMemoSummary(
  memo: McpMemoListItem,
  options: { includeMedia: boolean; maxContentChars: number }
) {
  const preview = truncatePreview(memo.content, options.maxContentChars);
  const compactImages = options.includeMedia
    ? memo.images.map((image) => ({
        id: image.id,
        url: image.url,
        ...(image.alt ? { alt: image.alt } : {}),
        ...(image.width !== null ? { width: image.width } : {}),
        ...(image.height !== null ? { height: image.height } : {})
      }))
    : [];
  return {
    id: memo.id,
    content: preview.text,
    ...(preview.truncated ? { contentTruncated: true } : {}),
    ...(memo.tags.length > 0 ? { tags: memo.tags } : {}),
    ...(options.includeMedia
      ? {
          ...(compactImages.length > 0 ? { images: compactImages } : {}),
          ...(memo.videos.length > 0 ? { videos: memo.videos } : {})
        }
      : {
          ...(memo.imageCount > 0 ? { imageCount: memo.imageCount } : {}),
          ...(memo.videoCount > 0 ? { videoCount: memo.videoCount } : {})
        }),
    ...(memo.location ? { location: memo.location } : {}),
    status: memo.status,
    ...(memo.isPinned ? { isPinned: true } : {}),
    ...compactTimestamps(memo.publishedAt, memo.updatedAt),
    version: memo.version
  };
}

function paginatedPayload<T>(items: T[], limit: number, offset: number) {
  const hasMore = items.length > limit;
  const page = hasMore ? items.slice(0, limit) : items;
  return {
    data: page,
    count: page.length,
    hasMore,
    ...(hasMore ? { nextOffset: offset + page.length } : {})
  };
}

function successPayloadResult(payload: Record<string, unknown>) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(payload)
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
        text: JSON.stringify(payload)
      }
    ]
  };
}

async function runTool(
  context: McpRequestContext,
  tool: string,
  resource: { postId?: string; memoId?: string; groupId?: string } | undefined,
  operation: () => Promise<Record<string, unknown>>
) {
  const startedAt = Date.now();
  try {
    const payload = await operation();
    const result = successPayloadResult(payload);
    const durationMs = Date.now() - startedAt;
    const payloadBytes = textEncoder.encode(result.content[0]!.text).byteLength;
    if (context.timing) {
      context.timing.tool = tool;
      context.timing.toolMs = durationMs;
      context.timing.payloadBytes = payloadBytes;
    }
    const data = payload.data;
    const resultId =
      data &&
      typeof data === "object" &&
      "id" in data &&
      typeof data.id === "string"
        ? data.id
        : undefined;
    const isMemoTool = tool.includes("memo");
    const isSeriesTool = tool.includes("series");
    const postId =
      resource?.postId ?? (!isMemoTool && !isSeriesTool ? resultId : undefined);
    const memoId = resource?.memoId ?? (isMemoTool ? resultId : undefined);
    const groupId = resource?.groupId ?? (isSeriesTool ? resultId : undefined);
    console.log(
      JSON.stringify({
        message: "mcp_tool",
        actor: context.actor,
        tool,
        ...(postId ? { postId } : {}),
        ...(memoId ? { memoId } : {}),
        ...(groupId ? { groupId } : {}),
        durationMs,
        payloadBytes,
        outcome: "success"
      })
    );
    return result;
  } catch (error) {
    const durationMs = Date.now() - startedAt;
    if (context.timing) {
      context.timing.tool = tool;
      context.timing.toolMs = durationMs;
    }
    const code = error instanceof AppError ? error.code : "INTERNAL_ERROR";
    console.error(
      JSON.stringify({
        message: "mcp_tool",
        actor: context.actor,
        tool,
        ...(resource?.postId ? { postId: resource.postId } : {}),
        ...(resource?.memoId ? { memoId: resource.memoId } : {}),
        ...(resource?.groupId ? { groupId: resource.groupId } : {}),
        durationMs,
        outcome: "error",
        code
      })
    );
    return errorResult(error);
  }
}

export function createBlogMcpServer(context: McpRequestContext): McpServer {
  const server = new McpServer(
    {
      name: "cf-blog",
      version: "1.0.0"
    },
    {
      instructions: MCP_INSTRUCTIONS
    }
  );
  const toolSpecs: ToolCatalogSpec[] = [];
  const register = <InputSchema extends z.ZodType, OutputSchema extends z.ZodType>(
    name: string,
    config: {
      title: string;
      description: string;
      inputSchema: InputSchema;
      outputSchema: OutputSchema;
      annotations: Tool["annotations"];
    },
    handler: (
      args: z.infer<InputSchema>
    ) => Promise<
      ReturnType<typeof successPayloadResult> | ReturnType<typeof errorResult>
    >
  ) => {
    toolSpecs.push({ name, ...config });
    server.registerTool(name, config, handler as never);
  };

  register(
    "get_overview",
    {
      title: "获取博客概览",
      description:
        "一次返回文章与碎念状态计数、全部系列（专题）列表，以及紧凑的最近文章和碎念预览；可选附带已发布标签统计。查有哪些系列、整体数据或最近更新优先调此工具。",
      inputSchema: getOverviewInputSchema,
      outputSchema: getOverviewOutputSchema,
      annotations: readOnlyAnnotations
    },
    async ({ recentLimit, includeTags }) =>
      runTool(context, "get_overview", undefined, async () => {
        const overview = await getBlogOverview(context.db, {
          recentLimit,
          includeTags
        });
        return {
          data: {
            posts: overview.posts,
            memos: overview.memos,
            groups: overview.groups,
            recentPosts: overview.recentPosts.map(overviewPostSummary),
            recentMemos: overview.recentMemos.map(overviewMemoSummary),
            ...(overview.tags === undefined ? {} : { tags: overview.tags })
          }
        };
      })
  );

  register(
    "search_posts",
    {
      title: "搜索博客文章",
      description:
        "按关键词、状态、标签或系列过滤文章列表，默认返回紧凑摘要（含 id/slug/title/status/version，不含正文与摘要；传 includeExcerpt=true 可带截断摘要）。改状态或删除可直接复用返回的 id 和 version。",
      inputSchema: searchPostsInputSchema,
      outputSchema: searchPostsOutputSchema,
      annotations: readOnlyAnnotations
    },
    async ({ query, status, tag, groupId, limit, offset, includeExcerpt }) =>
      runTool(context, "search_posts", { groupId }, async () => {
        const rows = await listPosts(context.db, {
          query,
          status,
          tag,
          groupId,
          limit: limit + 1,
          offset
        });
        return paginatedPayload(
          rows.map((post) => compactPostSummary(post, { includeExcerpt })),
          limit,
          offset
        );
      })
  );

  register(
    "get_post",
    {
      title: "读取博客文章",
      description:
        "通过文章 UUID 或 slug 读取文章元数据、状态、版本与 Markdown 正文。长文可先传 outlineOnly=true 查标题大纲与字符数，再通过 contentOffset/maxContentChars 分段读取；仅查元数据时传 includeContent=false。",
      inputSchema: getPostInputSchema,
      outputSchema: getPostOutputSchema,
      annotations: readOnlyAnnotations
    },
    async ({
      postId,
      slug,
      includeContent,
      outlineOnly,
      contentOffset,
      maxContentChars
    }) =>
      runTool(context, "get_post", { postId }, async () => {
        const needsContent = includeContent || outlineOnly;
        const post = postId
          ? await getPostById(context.db, postId, {
              includeHtml: false,
              includeContent: needsContent
            })
          : await getPostBySlug(context.db, slug!, {
              includeHtml: false,
              includeContent: needsContent
            });
        if (!post) {
          throw new AppError(404, "POST_NOT_FOUND", "找不到文章");
        }
        if (outlineOnly) {
          return {
            data: {
              ...postSummary(post),
              contentLength: post.contentMarkdown.length,
              outline: extractMarkdownOutline(post.contentMarkdown)
            }
          };
        }
        if (!includeContent) {
          const contentLength =
            typeof post.contentLength === "number"
              ? post.contentLength
              : post.contentMarkdown.length;
          return {
            data: {
              ...postSummary(post),
              contentLength
            }
          };
        }
        if (contentOffset > 0 || maxContentChars !== undefined) {
          const slice = sliceContent(
            post.contentMarkdown,
            contentOffset,
            maxContentChars
          );
          return {
            data: {
              ...postSummary(post),
              contentMarkdown: slice.contentMarkdown,
              contentLength: slice.contentLength,
              contentOffset: slice.contentOffset,
              contentTruncated: slice.contentTruncated,
              ...(slice.nextContentOffset === undefined
                ? {}
                : { nextContentOffset: slice.nextContentOffset })
            }
          };
        }
        return {
          data: {
            ...publicPost(post),
            contentLength: post.contentMarkdown.length
          }
        };
      })
  );

  register(
    "create_post",
    {
      title: "创建博客文章",
      description:
        "创建文章，默认保存为草稿（status=draft）；显式传 status=published 可一步校验并发布（可选同时传 groupId 加入系列）。slug 省略时由标题生成，返回摘要与版本号（0）。",
      inputSchema: createPostInputSchema,
      outputSchema: postMutationOutputSchema,
      annotations: createAnnotations
    },
    async (input) =>
      runTool(context, "create_post", { groupId: input.groupId }, async () => {
        const coverUrl =
          input.coverUrl === undefined
            ? undefined
            : parseOrAppError(
                postInputSchema.shape.coverUrl.safeParse(input.coverUrl),
                "INVALID_POST_INPUT"
              );
        const created = await createPost(context.db, {
          ...input,
          ...(coverUrl === undefined ? {} : { coverUrl })
        });
        return { data: postSummary(created) };
      })
  );

  register(
    "update_post",
    {
      title: "更新博客文章",
      description:
        "局部更新文章字段，并可一步切换状态（status=published/draft/archived）。仅传需修改的字段，省略字段与原有封面保持不变；新建文章 expectedVersion 默认 0，已有文章传最近读取的 version。返回更新后摘要与新版本。",
      inputSchema: updatePostInputSchema,
      outputSchema: postMutationOutputSchema,
      annotations: destructiveAnnotations
    },
    async ({
      postId,
      expectedVersion,
      title,
      slug,
      excerpt,
      contentMarkdown,
      tags,
      status
    }) =>
      runTool(context, "update_post", { postId }, async () => {
        if (
          title === undefined &&
          slug === undefined &&
          excerpt === undefined &&
          contentMarkdown === undefined &&
          tags === undefined &&
          status === undefined
        ) {
          throw new AppError(
            422,
            "INVALID_POST_UPDATE",
            "请至少提供一个要更新的字段（title/slug/excerpt/contentMarkdown/tags/status）"
          );
        }
        const existing = await getPostById(context.db, postId, {
          includeHtml: false
        });
        if (!existing) {
          throw new AppError(404, "POST_NOT_FOUND", "找不到文章");
        }
        const input = parseOrAppError(
          postInputSchema.safeParse({
            title: title ?? existing.title,
            slug: slug ?? existing.slug,
            excerpt: excerpt ?? existing.excerpt,
            contentMarkdown: contentMarkdown ?? existing.contentMarkdown,
            coverUrl: existing.coverUrl,
            tags: tags ?? existing.tags,
            groupId: existing.group?.id ?? null,
            version: expectedVersion
          }),
          "INVALID_POST_INPUT"
        );
        const updated = await updatePost(context.db, postId, input, {
          snapshotPublished: true,
          existing,
          targetStatus: status
        });
        return { data: postSummary(updated) };
      })
  );

  register(
    "delete_post",
    {
      title: "永久删除文章",
      description:
        "永久删除文章及其版本记录。confirmTitle 必须与当前标题完全一致；通常应优先用 update_post(status=archived) 归档。",
      inputSchema: deletePostInputSchema,
      outputSchema: deletePostOutputSchema,
      annotations: destructiveAnnotations
    },
    async ({ postId, expectedVersion, confirmTitle }) =>
      runTool(context, "delete_post", { postId }, async () => ({
        data: await deletePost(context.db, postId, expectedVersion, confirmTitle)
      }))
  );

  register(
    "get_series",
    {
      title: "读取文章系列",
      description:
        "通过系列 UUID 或 slug 读取单个系列详情及其按顺序排列的已发布文章列表（紧凑条目，支持 limit/offset 分页）。查全部系列列表请调 get_overview。",
      inputSchema: getSeriesInputSchema,
      outputSchema: getSeriesOutputSchema,
      annotations: readOnlyAnnotations
    },
    async ({ groupId, slug, limit, offset }) =>
      runTool(context, "get_series", { groupId }, async () => {
        const series = await getGroupDetailForAdmin(context.db, {
          groupId,
          slug,
          limit: limit + 1,
          offset
        });
        if (!series) {
          throw new AppError(404, "GROUP_NOT_FOUND", "找不到分组");
        }
        const hasMore = series.posts.length > limit;
        const page = (hasMore ? series.posts.slice(0, limit) : series.posts).map(
          seriesPostSummary
        );
        return {
          data: {
            ...groupSummaryFromDetail(series),
            posts: page
          },
          count: page.length,
          hasMore,
          ...(hasMore ? { nextOffset: offset + page.length } : {})
        };
      })
  );

  register(
    "create_series",
    {
      title: "创建文章系列",
      description:
        "创建一个新的文章系列（专题）；slug 省略时由名称自动生成。可选同时传入 postIds 一步把多篇已发布文章按顺序加入系列。",
      inputSchema: createSeriesInputSchema,
      outputSchema: seriesMutationOutputSchema,
      annotations: createAnnotations
    },
    async ({ name, slug, description, postIds }) =>
      runTool(context, "create_series", undefined, async () => {
        const resolvedSlug =
          slug?.trim() || slugify(name) || `series-${crypto.randomUUID().slice(0, 8)}`;
        const parsed = parseOrAppError(
          groupInputSchema.safeParse({
            name,
            slug: resolvedSlug,
            description
          }),
          "INVALID_GROUP_INPUT"
        );
        if (postIds && postIds.length > 0) {
          await assertGroupPostsEligible(context.db, postIds);
        }
        const created = await createGroup(context.db, parsed);
        if (postIds && postIds.length > 0) {
          const detail = await replaceGroupPosts(
            context.db,
            created.id,
            postIds,
            { existing: created }
          );
          return { data: groupSummaryFromDetail(detail) };
        }
        return { data: created };
      })
  );

  register(
    "update_series",
    {
      title: "更新文章系列",
      description:
        "局部更新系列名称、slug、简介，或通过 postIds 替换/重排系列内的已发布文章顺序（省略字段保持不变）。返回更新后的系列摘要。",
      inputSchema: updateSeriesInputSchema,
      outputSchema: seriesMutationOutputSchema,
      annotations: destructiveAnnotations
    },
    async ({ groupId, name, slug, description, postIds }) =>
      runTool(context, "update_series", { groupId }, async () => {
        if (
          name === undefined &&
          slug === undefined &&
          description === undefined &&
          postIds === undefined
        ) {
          throw new AppError(
            422,
            "INVALID_GROUP_UPDATE",
            "请至少提供一个要更新的字段（name/slug/description/postIds）"
          );
        }
        const existing = await getGroupById(context.db, groupId);
        if (!existing) {
          throw new AppError(404, "GROUP_NOT_FOUND", "找不到分组");
        }
        let current = existing;
        if (
          name !== undefined ||
          slug !== undefined ||
          description !== undefined
        ) {
          const parsed = parseOrAppError(
            groupInputSchema.safeParse({
              name: name ?? existing.name,
              slug: slug ?? existing.slug,
              description: description ?? existing.description
            }),
            "INVALID_GROUP_INPUT"
          );
          current = await updateGroup(context.db, groupId, parsed, {
            existing
          });
        }
        if (postIds !== undefined) {
          const detail = await replaceGroupPosts(
            context.db,
            groupId,
            postIds,
            { existing: current }
          );
          return { data: groupSummaryFromDetail(detail) };
        }
        return { data: current };
      })
  );

  register(
    "delete_series",
    {
      title: "删除文章系列",
      description:
        "删除一个文章系列并解除旗下文章的系列关联（不会删除文章本身）。confirmName 必须与当前系列名称完全一致。",
      inputSchema: deleteSeriesInputSchema,
      outputSchema: deleteSeriesOutputSchema,
      annotations: destructiveAnnotations
    },
    async ({ groupId, confirmName }) =>
      runTool(context, "delete_series", { groupId }, async () => ({
        data: await deleteGroup(context.db, groupId, { confirmName })
      }))
  );

  register(
    "list_memos",
    {
      title: "查询碎念列表",
      description:
        "按关键词、标签或状态查询碎念列表，默认返回紧凑正文（超 500 字截断）、标签、版本号与分页状态；传 includeMedia=true 返回图片与视频附件详情。",
      inputSchema: listMemosInputSchema,
      outputSchema: listMemosOutputSchema,
      annotations: readOnlyAnnotations
    },
    async ({
      query,
      tag,
      status,
      limit,
      offset,
      includeMedia,
      maxContentChars
    }) =>
      runTool(context, "list_memos", undefined, async () => {
        const rows = await listMemosForMcp(context.db, context.mediaBaseUrl, {
          query,
          tag,
          status,
          limit: limit + 1,
          offset,
          includeMedia
        });
        return paginatedPayload(
          rows.map((memo) =>
            listMemoSummary(memo, { includeMedia, maxContentChars })
          ),
          limit,
          offset
        );
      })
  );

  register(
    "create_memo",
    {
      title: "发布碎念",
      description:
        "创建一条碎念，默认直接发布（status=published），也可传 draft 保存草稿。正文为纯文本，直接写 #标签 添加最多 8 个标签。",
      inputSchema: createMemoInputSchema,
      outputSchema: memoMutationOutputSchema,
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
        return { data: await createMemo(context.db, context.mediaBaseUrl, parsed) };
      })
  );

  register(
    "update_memo",
    {
      title: "更新碎念",
      description:
        "局部更新已有碎念的正文、状态、置顶、附件或位置（省略字段保持原值）；传最近读取的 expectedVersion。",
      inputSchema: updateMemoInputSchema,
      outputSchema: memoMutationOutputSchema,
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
        if (
          content === undefined &&
          status === undefined &&
          isPinned === undefined &&
          imageIds === undefined &&
          videoUrls === undefined &&
          location === undefined
        ) {
          throw new AppError(
            422,
            "INVALID_MEMO_UPDATE",
            "请至少提供一个要更新的字段（content/status/isPinned/imageIds/videoUrls/location）"
          );
        }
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
        return {
          data: await updateMemo(
            context.db,
            memoId,
            context.mediaBaseUrl,
            parsed,
            { existing }
          )
        };
      })
  );

  register(
    "delete_memo",
    {
      title: "永久删除碎念",
      description:
        "永久删除一条碎念（保留媒体库原图）；传最近读取的 expectedVersion。",
      inputSchema: deleteMemoInputSchema,
      outputSchema: deleteMemoOutputSchema,
      annotations: destructiveAnnotations
    },
    async ({ memoId, expectedVersion }) =>
      runTool(context, "delete_memo", { memoId }, async () => {
        await requireMemosEnabled(context.db);
        await deleteMemo(context.db, memoId, { expectedVersion });
        return { data: { id: memoId, deleted: true as const } };
      })
  );

  const listToolsResult = buildCachedListToolsResult(toolSpecs);
  server.server.setRequestHandler(ListToolsRequestSchema, () => listToolsResult);

  return server;
}

export async function handleMcpRequest(
  request: Request,
  env: Env,
  executionContext: ExecutionContext,
  actor: string,
  options?: { authDurationMs?: number }
): Promise<Response> {
  const startedAt = Date.now();
  const timing: McpRequestTiming = {};
  const server = createBlogMcpServer({
    db: env.DB,
    mediaBaseUrl: env.MEDIA_BASE_URL,
    actor,
    timing
  });
  const response = await createMcpHandler(server, {
    route: "/mcp",
    enableJsonResponse: true
  })(request, env, executionContext);

  const metrics: string[] = [];
  if (typeof options?.authDurationMs === "number") {
    metrics.push(`auth;dur=${options.authDurationMs}`);
  }
  if (typeof timing.toolMs === "number") {
    const desc = timing.tool ? `;desc="${timing.tool}"` : "";
    metrics.push(`mcp;dur=${timing.toolMs}${desc}`);
  }
  metrics.push(`total;dur=${Date.now() - startedAt}`);

  const headers = new Headers(response.headers);
  headers.append("Server-Timing", metrics.join(", "));
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  });
}
