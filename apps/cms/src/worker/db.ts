import type {
  GroupDetail,
  GroupInput,
  GroupReference,
  GroupSummary,
  MediaItem,
  PostBulkAction,
  PostBulkActionResult,
  PostDetail,
  PostNavigation,
  PublicPostDetail,
  PostRevision,
  PostStatus,
  PostSummary,
  SeriesNavigation,
  SiteSettings,
  TagSummary
} from "@cf-blog/contracts";
import {
  ABOUT_PAGE_SLUG,
  PUBLIC_MEMOS_PATH,
  isStandalonePageSlug,
  normalizeVideoSource,
  slugify
} from "@cf-blog/contracts";
import { renderMarkdown } from "@cf-blog/markdown";
import { AppError, nowIso } from "./http";
import { assertPublishablePost } from "./post-validation";

interface SiteRow {
  title: string;
  description: string;
  author_name: string;
  author_bio: string;
  locale: string;
  timezone: string;
  accent: string;
  default_theme: "system" | "light" | "dark";
  show_toc: number;
  show_reading_time: number;
  enable_memos: number;
  memo_description: string;
  favicon_media_id: string | null;
  favicon_object_key: string | null;
  nav_json: string;
  social_json: string;
  seo_image_url: string;
  updated_at: string;
}

interface PostSummaryRow {
  id: string;
  slug: string;
  title: string;
  excerpt: string;
  cover_url: string;
  status: PostStatus;
  reading_minutes: number;
  version: number;
  published_at: string | null;
  created_at: string;
  updated_at: string;
  tags: string | null;
  group_id: string | null;
  group_position: number | null;
  group_name: string | null;
  group_slug: string | null;
}

interface PostRow extends PostSummaryRow {
  content_markdown: string;
  content_html: string;
  content_length?: number;
}

export type PostDetailWithLength = PostDetail & {
  contentLength?: number;
};

interface GroupRow {
  id: string;
  name: string;
  slug: string;
  description: string;
  sort_order: number;
  post_count: number;
  created_at: string;
  updated_at: string;
}

interface RevisionRow {
  id: string;
  post_id: string;
  version: number;
  title: string;
  slug: string;
  excerpt: string;
  content_markdown: string;
  reason: "manual" | "publish" | "unpublish" | "restore";
  created_at: string;
}

type RevisionSource = Pick<
  PostDetail,
  "id" | "slug" | "title" | "excerpt" | "contentMarkdown" | "version"
>;

interface BulkPostRow extends RevisionSource {
  status: PostStatus;
  group_id: string | null;
}

interface MediaRow {
  id: string;
  object_key: string;
  filename: string;
  mime_type: string;
  bytes: number;
  width: number | null;
  height: number | null;
  alt: string;
  created_at: string;
}

interface ExternalVideoRow {
  id: string;
  title: string;
  source_url: string;
  provider: string;
  provider_key: string;
  created_at: string;
}

const POST_SUMMARY_COLUMNS = `
  p.id, p.slug, p.title, p.excerpt, p.cover_url, p.status,
  p.reading_minutes, p.version, p.published_at, p.created_at, p.updated_at,
  p.group_id, p.group_position
`;
const POST_METADATA_COLUMNS = `
  COALESCE(group_concat(t.name, char(31)), '') AS tags,
  g.name AS group_name,
  g.slug AS group_slug
`;
const POST_METADATA_JOINS = `
  LEFT JOIN post_tags pt ON pt.post_id = p.id
  LEFT JOIN tags t ON t.id = pt.tag_id
  LEFT JOIN "groups" g ON g.id = p.group_id
`;
const POST_SELECT = `
  SELECT p.*, ${POST_METADATA_COLUMNS}
  FROM posts p
  ${POST_METADATA_JOINS}
`;
const POST_EDIT_SELECT = `
  SELECT ${POST_SUMMARY_COLUMNS}, p.content_markdown, '' AS content_html, ${POST_METADATA_COLUMNS}
  FROM posts p
  ${POST_METADATA_JOINS}
`;
const POST_SUMMARY_ONLY_SELECT = `
  SELECT ${POST_SUMMARY_COLUMNS}, '' AS content_markdown, '' AS content_html,
    length(p.content_markdown) AS content_length, ${POST_METADATA_COLUMNS}
  FROM posts p
  ${POST_METADATA_JOINS}
`;

const GROUP_SELECT = `
  SELECT
    g.*,
    COUNT(p.id) AS post_count
  FROM "groups" g
  LEFT JOIN posts p
    ON p.group_id = g.id
    AND p.status = 'published'
    AND p.slug != '${ABOUT_PAGE_SLUG}' COLLATE NOCASE
`;

function parseJsonArray<T>(input: string): T[] {
  try {
    const value: unknown = JSON.parse(input);
    return Array.isArray(value) ? (value as T[]) : [];
  } catch {
    return [];
  }
}

function mapSite(row: SiteRow, mediaBaseUrl: string): SiteSettings {
  const hasFavicon = Boolean(row.favicon_media_id && row.favicon_object_key);
  return {
    title: row.title,
    description: row.description,
    authorName: row.author_name,
    authorBio: row.author_bio,
    locale: row.locale,
    timezone: row.timezone,
    accent: row.accent,
    defaultTheme: row.default_theme,
    showToc: row.show_toc === 1,
    showReadingTime: row.show_reading_time === 1,
    enableMemos: row.enable_memos === 1,
    memoDescription: row.memo_description,
    faviconMediaId: hasFavicon ? row.favicon_media_id : null,
    faviconUrl:
      hasFavicon && row.favicon_object_key
        ? mediaUrl(mediaBaseUrl, row.favicon_object_key)
        : "",
    nav: parseJsonArray<SiteSettings["nav"][number]>(row.nav_json).map((item) => {
      const memoHref = typeof item?.href === "string" && item.href.match(/^\/memos?\/*([?#].*)?$/);
      if (!memoHref) return item;
      const label = typeof item.label === "string" && /^(?:短文|memos?)$/i.test(item.label.trim())
        ? "碎念"
        : item.label;
      return { ...item, href: `${PUBLIC_MEMOS_PATH}${memoHref[1] ?? ""}`, label };
    }),
    social: parseJsonArray(row.social_json),
    seoImageUrl: row.seo_image_url,
    updatedAt: row.updated_at
  };
}

function mapSummary(row: PostSummaryRow): PostSummary {
  const group: GroupReference | null =
    row.group_id && row.group_name && row.group_slug
      ? {
          id: row.group_id,
          name: row.group_name,
          slug: row.group_slug
        }
      : null;
  return {
    id: row.id,
    slug: row.slug,
    title: row.title,
    excerpt: row.excerpt,
    coverUrl: row.cover_url,
    status: row.status,
    tags: row.tags ? row.tags.split("\u001f").filter(Boolean) : [],
    group,
    groupPosition: group ? row.group_position : null,
    readingMinutes: row.reading_minutes,
    publishedAt: row.published_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    version: row.version
  };
}

function mapGroup(row: GroupRow): GroupSummary {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    description: row.description,
    sortOrder: row.sort_order,
    postCount: row.post_count,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function mapPost(row: PostRow): PostDetailWithLength {
  return {
    ...mapSummary(row),
    contentMarkdown: row.content_markdown,
    contentHtml: row.content_html,
    ...(typeof row.content_length === "number"
      ? { contentLength: row.content_length }
      : {})
  };
}

function mapRevision(row: RevisionRow): PostRevision {
  return {
    id: row.id,
    postId: row.post_id,
    version: row.version,
    title: row.title,
    slug: row.slug,
    excerpt: row.excerpt,
    contentMarkdown: row.content_markdown,
    reason: row.reason,
    createdAt: row.created_at
  };
}

const SITE_SETTINGS_CACHE_TTL_MS = 30_000;
const siteSettingsCache = new WeakMap<
  D1Database,
  Map<string, { value: SiteSettings; expiresAt: number }>
>();
const memosEnabledCache = new WeakMap<
  D1Database,
  { value: boolean; expiresAt: number }
>();

export function invalidateSiteSettingsCache(db: D1Database): void {
  siteSettingsCache.delete(db);
  memosEnabledCache.delete(db);
}

export async function isMemosEnabled(db: D1Database): Promise<boolean> {
  const now = Date.now();
  const cached = memosEnabledCache.get(db);
  if (cached && cached.expiresAt > now) {
    return cached.value;
  }
  const row = await db
    .prepare("SELECT enable_memos FROM site_settings WHERE id = 1")
    .first<{ enable_memos: number }>();
  const enabled = row?.enable_memos === 1;
  memosEnabledCache.set(db, {
    value: enabled,
    expiresAt: now + SITE_SETTINGS_CACHE_TTL_MS
  });
  return enabled;
}

export async function getSiteSettings(
  db: D1Database,
  mediaBaseUrl: string
): Promise<SiteSettings> {
  const now = Date.now();
  const cached = siteSettingsCache.get(db)?.get(mediaBaseUrl);
  if (cached && cached.expiresAt > now) {
    return cached.value;
  }

  const row = await db
    .prepare(
      `SELECT
        s.*,
        m.object_key AS favicon_object_key
       FROM site_settings s
       LEFT JOIN media m ON m.id = s.favicon_media_id
       WHERE s.id = 1`
    )
    .first<SiteRow>();
  if (!row) {
    throw new AppError(503, "SITE_NOT_INITIALIZED", "站点尚未初始化");
  }
  const settings = mapSite(row, mediaBaseUrl);
  let byBaseUrl = siteSettingsCache.get(db);
  if (!byBaseUrl) {
    byBaseUrl = new Map();
    siteSettingsCache.set(db, byBaseUrl);
  }
  byBaseUrl.set(mediaBaseUrl, {
    value: settings,
    expiresAt: now + SITE_SETTINGS_CACHE_TTL_MS
  });
  memosEnabledCache.set(db, {
    value: settings.enableMemos,
    expiresAt: now + SITE_SETTINGS_CACHE_TTL_MS
  });
  return settings;
}

export async function listPosts(
  db: D1Database,
  options: {
    status?: PostStatus;
    query?: string;
    tag?: string;
    groupId?: string;
    ungrouped?: boolean;
    excludeStandalonePages?: boolean;
    limit?: number;
    offset?: number;
  } = {}
): Promise<PostSummary[]> {
  const filters: string[] = [];
  const values: Array<string | number> = [];
  if (options.status) {
    filters.push("p.status = ?");
    values.push(options.status);
  }
  if (options.query) {
    filters.push("(p.title LIKE ? OR p.excerpt LIKE ?)");
    const query = `%${options.query}%`;
    values.push(query, query);
  }
  if (options.tag) {
    filters.push(
      `EXISTS (
        SELECT 1
        FROM post_tags pt_filter
        JOIN tags t_filter ON t_filter.id = pt_filter.tag_id
        WHERE pt_filter.post_id = p.id
          AND t_filter.name = ? COLLATE NOCASE
      )`
    );
    values.push(options.tag);
  }
  if (options.groupId) {
    filters.push("p.group_id = ?");
    values.push(options.groupId);
  } else if (options.ungrouped) {
    filters.push("p.group_id IS NULL");
  }
  if (options.excludeStandalonePages) {
    filters.push("p.slug != ? COLLATE NOCASE");
    values.push(ABOUT_PAGE_SLUG);
  }
  const where = filters.length > 0 ? `WHERE ${filters.join(" AND ")}` : "";
  const order = options.groupId
    ? "p.group_position ASC, p.published_at ASC, p.id ASC"
    : options.status === "published"
      ? "p.published_at DESC, p.id DESC"
      : "COALESCE(p.published_at, p.updated_at) DESC, p.id DESC";
  values.push(Math.min(options.limit ?? 200, 500), options.offset ?? 0);
  const result = await db
    .prepare(
      `WITH post_page AS (
         SELECT ${POST_SUMMARY_COLUMNS}
         FROM posts p
         ${where}
         ORDER BY ${order}
         LIMIT ? OFFSET ?
       )
       SELECT p.*, ${POST_METADATA_COLUMNS}
       FROM post_page p
       ${POST_METADATA_JOINS}
       GROUP BY p.id
       ORDER BY ${order}`
    )
    .bind(...values)
    .all<PostSummaryRow>();
  return result.results.map(mapSummary);
}

export async function listPublicTags(db: D1Database): Promise<TagSummary[]> {
  const result = await db
    .prepare(
      `SELECT t.name, COUNT(p.id) AS count
       FROM tags t
       JOIN post_tags pt ON pt.tag_id = t.id
       JOIN posts p ON p.id = pt.post_id
       WHERE p.status = 'published'
         AND p.slug != ? COLLATE NOCASE
       GROUP BY t.id
       HAVING COUNT(p.id) > 0
       ORDER BY t.name COLLATE NOCASE ASC`
    )
    .bind(ABOUT_PAGE_SLUG)
    .all<TagSummary>();
  return result.results;
}

export async function listGroups(
  db: D1Database,
  options: { publicOnly?: boolean } = {}
): Promise<GroupSummary[]> {
  const result = await db
    .prepare(
      `${GROUP_SELECT}
       GROUP BY g.id
       ${options.publicOnly ? "HAVING COUNT(p.id) > 0" : ""}
       ORDER BY g.sort_order ASC, g.created_at ASC`
    )
    .all<GroupRow>();
  return result.results.map(mapGroup);
}

export async function getGroupById(
  db: D1Database,
  id: string
): Promise<GroupSummary | null> {
  const row = await db
    .prepare(`${GROUP_SELECT} WHERE g.id = ? GROUP BY g.id`)
    .bind(id)
    .first<GroupRow>();
  return row ? mapGroup(row) : null;
}

export async function getGroupBySlug(
  db: D1Database,
  slug: string
): Promise<GroupSummary | null> {
  const row = await db
    .prepare(`${GROUP_SELECT} WHERE g.slug = ? COLLATE NOCASE GROUP BY g.id`)
    .bind(slug)
    .first<GroupRow>();
  return row ? mapGroup(row) : null;
}

export async function getGroupDetailById(
  db: D1Database,
  id: string
): Promise<GroupDetail | null> {
  const group = await getGroupById(db, id);
  if (!group) return null;
  return {
    ...group,
    posts: await listPosts(db, {
      status: "published",
      groupId: id,
      excludeStandalonePages: true,
      limit: 500
    })
  };
}

export async function getGroupDetailForAdmin(
  db: D1Database,
  locator: {
    groupId?: string;
    slug?: string;
    limit?: number;
    offset?: number;
  }
): Promise<GroupDetail | null> {
  const limit = Math.min(locator.limit ?? 500, 500);
  const offset = locator.offset ?? 0;

  if (locator.groupId) {
    const [groupResult, postsResult] = await db.batch([
      db
        .prepare(`${GROUP_SELECT} WHERE g.id = ? GROUP BY g.id`)
        .bind(locator.groupId),
      db
        .prepare(
          `WITH post_page AS (
             SELECT ${POST_SUMMARY_COLUMNS}
             FROM posts p
             WHERE p.status = 'published'
               AND p.group_id = ?
               AND p.slug != ? COLLATE NOCASE
             ORDER BY p.group_position ASC, p.published_at ASC, p.id ASC
             LIMIT ? OFFSET ?
           )
           SELECT p.*, ${POST_METADATA_COLUMNS}
           FROM post_page p
           ${POST_METADATA_JOINS}
           GROUP BY p.id
           ORDER BY p.group_position ASC, p.published_at ASC, p.id ASC`
        )
        .bind(locator.groupId, ABOUT_PAGE_SLUG, limit, offset)
    ]);
    const groupRow = (groupResult?.results[0] as GroupRow | undefined) ?? null;
    if (!groupRow) return null;
    const postRows = (postsResult?.results ?? []) as PostSummaryRow[];
    return {
      ...mapGroup(groupRow),
      posts: postRows.map(mapSummary)
    };
  }

  if (locator.slug) {
    const [groupResult, postsResult] = await db.batch([
      db
        .prepare(`${GROUP_SELECT} WHERE g.slug = ? COLLATE NOCASE GROUP BY g.id`)
        .bind(locator.slug),
      db
        .prepare(
          `WITH post_page AS (
             SELECT ${POST_SUMMARY_COLUMNS}
             FROM posts p
             JOIN "groups" target_g ON target_g.id = p.group_id
             WHERE target_g.slug = ? COLLATE NOCASE
               AND p.status = 'published'
               AND p.slug != ? COLLATE NOCASE
             ORDER BY p.group_position ASC, p.published_at ASC, p.id ASC
             LIMIT ? OFFSET ?
           )
           SELECT p.*, ${POST_METADATA_COLUMNS}
           FROM post_page p
           ${POST_METADATA_JOINS}
           GROUP BY p.id
           ORDER BY p.group_position ASC, p.published_at ASC, p.id ASC`
        )
        .bind(locator.slug, ABOUT_PAGE_SLUG, limit, offset)
    ]);
    const groupRow = (groupResult?.results[0] as GroupRow | undefined) ?? null;
    if (!groupRow) return null;
    const postRows = (postsResult?.results ?? []) as PostSummaryRow[];
    return {
      ...mapGroup(groupRow),
      posts: postRows.map(mapSummary)
    };
  }

  return null;
}

export interface OverviewMemoRecord {
  id: string;
  content: string;
  tags: string[];
  status: "draft" | "published";
  isPinned: boolean;
  publishedAt: string | null;
  updatedAt: string;
  version: number;
}

export interface BlogOverview {
  posts: PostStatusCounts;
  memos: MemoStatusCounts;
  groups: GroupSummary[];
  recentPosts: PostSummary[];
  recentMemos: OverviewMemoRecord[];
  tags?: TagSummary[];
}

interface OverviewMemoRow {
  id: string;
  content_markdown: string;
  status: "draft" | "published";
  is_pinned: number;
  version: number;
  published_at: string | null;
  created_at: string;
  updated_at: string;
  tags: string | null;
}

export async function getBlogOverview(
  db: D1Database,
  options: { recentLimit: number; includeTags: boolean }
): Promise<BlogOverview> {
  const recentLimit = Math.max(0, Math.min(options.recentLimit, 20));
  const statements: D1PreparedStatement[] = [
    db.prepare("SELECT enable_memos FROM site_settings WHERE id = 1"),
    db.prepare(
      `SELECT
        COUNT(*) AS total,
        COALESCE(SUM(status = 'draft'), 0) AS drafts,
        COALESCE(SUM(status = 'published'), 0) AS published,
        COALESCE(SUM(status = 'archived'), 0) AS archived
       FROM posts`
    ),
    db.prepare(
      `SELECT
        COUNT(*) AS total,
        COALESCE(SUM(status = 'draft'), 0) AS drafts,
        COALESCE(SUM(status = 'published'), 0) AS published
       FROM memos`
    ),
    db.prepare(
      `${GROUP_SELECT}
       GROUP BY g.id
       ORDER BY g.sort_order ASC, g.created_at ASC`
    )
  ];

  const recentPostsIndex = recentLimit > 0 ? statements.length : -1;
  if (recentLimit > 0) {
    statements.push(
      db
        .prepare(
          `WITH post_page AS (
             SELECT p.id, p.slug, p.title, '' AS excerpt, '' AS cover_url, p.status,
               p.reading_minutes, p.version, p.published_at, p.created_at, p.updated_at,
               p.group_id, p.group_position
             FROM posts p
             ORDER BY COALESCE(p.published_at, p.updated_at) DESC, p.id DESC
             LIMIT ?
           )
           SELECT p.*, ${POST_METADATA_COLUMNS}
           FROM post_page p
           ${POST_METADATA_JOINS}
           GROUP BY p.id
           ORDER BY COALESCE(p.published_at, p.updated_at) DESC, p.id DESC`
        )
        .bind(recentLimit)
    );
  }

  const recentMemosIndex = recentLimit > 0 ? statements.length : -1;
  if (recentLimit > 0) {
    statements.push(
      db
        .prepare(
          `WITH memo_page AS (
             SELECT id, content_markdown, status, is_pinned, version,
               published_at, created_at, updated_at
             FROM memos
             ORDER BY is_pinned DESC,
               COALESCE(published_at, created_at) DESC,
               id DESC
             LIMIT ?
           )
           SELECT m.*,
             COALESCE(group_concat(t.name, char(31)), '') AS tags
           FROM memo_page m
           LEFT JOIN memo_tags mt ON mt.memo_id = m.id
           LEFT JOIN tags t ON t.id = mt.tag_id
           GROUP BY m.id
           ORDER BY m.is_pinned DESC,
             COALESCE(m.published_at, m.created_at) DESC,
             m.id DESC`
        )
        .bind(recentLimit)
    );
  }

  const tagsIndex = options.includeTags ? statements.length : -1;
  if (options.includeTags) {
    statements.push(
      db
        .prepare(
          `SELECT t.name, COUNT(p.id) AS count
           FROM tags t
           JOIN post_tags pt ON pt.tag_id = t.id
           JOIN posts p ON p.id = pt.post_id
           WHERE p.status = 'published'
             AND p.slug != ? COLLATE NOCASE
           GROUP BY t.id
           HAVING COUNT(p.id) > 0
           ORDER BY t.name COLLATE NOCASE ASC`
        )
        .bind(ABOUT_PAGE_SLUG)
    );
  }

  const results = await db.batch(statements);
  const settingRow = results[0]?.results[0] as { enable_memos: number } | undefined;
  const memosEnabled = settingRow?.enable_memos === 1;
  memosEnabledCache.set(db, {
    value: memosEnabled,
    expiresAt: Date.now() + SITE_SETTINGS_CACHE_TTL_MS
  });

  const postCountRow = results[1]?.results[0] as PostStatusCounts | undefined;
  const posts: PostStatusCounts = {
    total: Number(postCountRow?.total ?? 0),
    drafts: Number(postCountRow?.drafts ?? 0),
    published: Number(postCountRow?.published ?? 0),
    archived: Number(postCountRow?.archived ?? 0)
  };

  const memoCountRow = results[2]?.results[0] as
    | { total: number; drafts: number; published: number }
    | undefined;
  const memos: MemoStatusCounts = memosEnabled
    ? {
        enabled: true,
        total: Number(memoCountRow?.total ?? 0),
        drafts: Number(memoCountRow?.drafts ?? 0),
        published: Number(memoCountRow?.published ?? 0)
      }
    : { enabled: false, total: 0, drafts: 0, published: 0 };

  const groups = ((results[3]?.results ?? []) as GroupRow[]).map(mapGroup);
  const recentPosts =
    recentPostsIndex >= 0
      ? ((results[recentPostsIndex]?.results ?? []) as PostSummaryRow[]).map(
          mapSummary
        )
      : [];
  const recentMemos =
    recentMemosIndex >= 0 && memosEnabled
      ? ((results[recentMemosIndex]?.results ?? []) as OverviewMemoRow[]).map(
          (row) => ({
            id: row.id,
            content: row.content_markdown,
            tags: row.tags
              ? row.tags
                  .split("\u001f")
                  .filter(Boolean)
                  .sort((a, b) => {
                    const left = a.toLowerCase();
                    const right = b.toLowerCase();
                    return left < right ? -1 : left > right ? 1 : 0;
                  })
              : [],
            status: row.status,
            isPinned: row.is_pinned === 1,
            publishedAt: row.published_at,
            updatedAt: row.updated_at,
            version: row.version
          })
        )
      : [];
  const tags =
    tagsIndex >= 0
      ? ((results[tagsIndex]?.results ?? []) as TagSummary[])
      : undefined;

  return {
    posts,
    memos,
    groups,
    recentPosts,
    recentMemos,
    ...(tags === undefined ? {} : { tags })
  };
}

export interface PostStatusCounts {
  total: number;
  drafts: number;
  published: number;
  archived: number;
}

export interface MemoStatusCounts {
  enabled: boolean;
  total: number;
  drafts: number;
  published: number;
}

export async function getPostStatusCounts(
  db: D1Database
): Promise<PostStatusCounts> {
  const row = await db
    .prepare(
      `SELECT
        COUNT(*) AS total,
        COALESCE(SUM(status = 'draft'), 0) AS drafts,
        COALESCE(SUM(status = 'published'), 0) AS published,
        COALESCE(SUM(status = 'archived'), 0) AS archived
       FROM posts`
    )
    .first<PostStatusCounts>();
  return {
    total: Number(row?.total ?? 0),
    drafts: Number(row?.drafts ?? 0),
    published: Number(row?.published ?? 0),
    archived: Number(row?.archived ?? 0)
  };
}

export async function getMemoStatusCounts(
  db: D1Database
): Promise<MemoStatusCounts> {
  const enabled = await isMemosEnabled(db);
  if (!enabled) {
    return { enabled: false, total: 0, drafts: 0, published: 0 };
  }
  const row = await db
    .prepare(
      `SELECT
        COUNT(*) AS total,
        COALESCE(SUM(status = 'draft'), 0) AS drafts,
        COALESCE(SUM(status = 'published'), 0) AS published
       FROM memos`
    )
    .first<{ total: number; drafts: number; published: number }>();
  return {
    enabled: true,
    total: Number(row?.total ?? 0),
    drafts: Number(row?.drafts ?? 0),
    published: Number(row?.published ?? 0)
  };
}

export async function getGroupDetailBySlug(
  db: D1Database,
  slug: string,
  limit: number,
  offset: number
): Promise<GroupDetail | null> {
  const group = await getGroupBySlug(db, slug);
  if (!group || group.postCount === 0) return null;
  return {
    ...group,
    posts: await listPosts(db, {
      status: "published",
      groupId: group.id,
      excludeStandalonePages: true,
      limit,
      offset
    })
  };
}

export async function getGroupRedirect(
  db: D1Database,
  fromSlug: string
): Promise<string | null> {
  const redirect = await db
    .prepare(
      `SELECT g.slug
       FROM group_redirects r
       JOIN "groups" g ON g.id = r.group_id
       WHERE r.from_slug = ? COLLATE NOCASE`
    )
    .bind(fromSlug)
    .first<{ slug: string }>();
  return redirect?.slug ?? null;
}

export async function createGroup(
  db: D1Database,
  input: GroupInput
): Promise<GroupSummary> {
  const [, position] = await Promise.all([
    assertGroupIdentityAvailable(db, input.name, input.slug),
    db
      .prepare('SELECT COALESCE(MAX(sort_order), -1) + 1 AS position FROM "groups"')
      .first<{ position: number }>()
  ]);
  const id = crypto.randomUUID();
  const timestamp = nowIso();
  const sortOrder = position?.position ?? 0;
  await db
    .prepare(
      `INSERT INTO "groups" (
        id, name, slug, description, sort_order, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      id,
      input.name,
      input.slug,
      input.description,
      sortOrder,
      timestamp,
      timestamp
    )
    .run();
  return {
    id,
    name: input.name,
    slug: input.slug,
    description: input.description,
    sortOrder,
    postCount: 0,
    createdAt: timestamp,
    updatedAt: timestamp
  };
}

export async function updateGroup(
  db: D1Database,
  id: string,
  input: GroupInput,
  options: { existing?: GroupSummary } = {}
): Promise<GroupSummary> {
  const existing = options.existing ?? (await getGroupById(db, id));
  if (!existing) {
    throw new AppError(404, "GROUP_NOT_FOUND", "找不到分组");
  }
  const identityChanged =
    existing.name.toLocaleLowerCase() !== input.name.toLocaleLowerCase() ||
    existing.slug.toLocaleLowerCase() !== input.slug.toLocaleLowerCase();
  if (identityChanged) {
    await assertGroupIdentityAvailable(db, input.name, input.slug, id);
  }
  const timestamp = nowIso();
  const statements: D1PreparedStatement[] = [];
  if (existing.slug !== input.slug) {
    statements.push(
      db
        .prepare(
          "DELETE FROM group_redirects WHERE from_slug = ? COLLATE NOCASE AND group_id = ?"
        )
        .bind(input.slug, id),
      db
        .prepare(
          `INSERT OR REPLACE INTO group_redirects (
            from_slug, group_id, created_at
          ) VALUES (?, ?, ?)`
        )
        .bind(existing.slug, id, timestamp)
    );
  }
  statements.push(
    db
      .prepare(
        `UPDATE "groups" SET
          name = ?, slug = ?, description = ?, updated_at = ?
         WHERE id = ?`
      )
      .bind(input.name, input.slug, input.description, timestamp, id)
  );
  if (statements.length > 1) {
    await db.batch(statements);
  } else {
    await statements[0]!.run();
  }
  return {
    ...existing,
    name: input.name,
    slug: input.slug,
    description: input.description,
    updatedAt: timestamp
  };
}

async function assertGroupIdentityAvailable(
  db: D1Database,
  name: string,
  slug: string,
  excludeId?: string
): Promise<void> {
  const values = excludeId ? [name, slug, excludeId] : [name, slug];
  const [duplicate, redirect] = await Promise.all([
    db
      .prepare(
        `SELECT id, name, slug FROM "groups"
         WHERE (name = ? COLLATE NOCASE OR slug = ? COLLATE NOCASE)
         ${excludeId ? "AND id != ?" : ""}
         LIMIT 1`
      )
      .bind(...values)
      .first<{ id: string; name: string; slug: string }>(),
    db
      .prepare(
        "SELECT group_id FROM group_redirects WHERE from_slug = ? COLLATE NOCASE"
      )
      .bind(slug)
      .first<{ group_id: string }>()
  ]);
  if (duplicate) {
    throw new AppError(
      409,
      duplicate.name.toLocaleLowerCase() === name.toLocaleLowerCase()
        ? "GROUP_NAME_CONFLICT"
        : "GROUP_SLUG_CONFLICT",
      duplicate.name.toLocaleLowerCase() === name.toLocaleLowerCase()
        ? "分组名称已存在"
        : "分组 Slug 已存在"
    );
  }
  if (redirect && redirect.group_id !== excludeId) {
    throw new AppError(409, "GROUP_SLUG_CONFLICT", "该 Slug 已被旧分组地址使用");
  }
}

export async function reorderGroups(
  db: D1Database,
  groupIds: string[]
): Promise<GroupSummary[]> {
  const current = await listGroups(db);
  assertExactIds(
    groupIds,
    current.map((group) => group.id),
    "GROUP_ORDER_INVALID",
    "分组排序列表与现有分组不一致"
  );
  const timestamp = nowIso();
  await db.batch(
    groupIds.map((id, position) =>
      db
        .prepare('UPDATE "groups" SET sort_order = ?, updated_at = ? WHERE id = ?')
        .bind(position, timestamp, id)
    )
  );
  return listGroups(db);
}

export async function assertGroupPostsEligible(
  db: D1Database,
  postIds: string[],
  allowedGroupId?: string
): Promise<void> {
  if (new Set(postIds).size !== postIds.length) {
    throw new AppError(422, "GROUP_POSTS_DUPLICATED", "文章排序中存在重复项");
  }
  if (postIds.length === 0) return;
  const requested = JSON.stringify(postIds);
  const rows = (
    await db
      .prepare(
        `SELECT p.id, p.slug, p.status, p.group_id
         FROM posts p
         JOIN json_each(?) requested ON requested.value = p.id`
      )
      .bind(requested)
      .all<{
        id: string;
        slug: string;
        status: PostStatus;
        group_id: string | null;
      }>()
  ).results;
  if (rows.length !== postIds.length) {
    throw new AppError(404, "GROUP_POST_NOT_FOUND", "排序列表中包含不存在的文章");
  }
  if (rows.some((post) => post.status !== "published")) {
    throw new AppError(422, "GROUP_REQUIRES_PUBLISHED_POST", "系列只能包含已发布文章");
  }
  if (rows.some((post) => isStandalonePageSlug(post.slug))) {
    throw new AppError(422, "GROUP_REJECTS_STANDALONE_PAGE", "独立页面不能加入系列");
  }
  if (rows.some((post) => post.group_id && post.group_id !== allowedGroupId)) {
    throw new AppError(409, "POST_ALREADY_GROUPED", "有文章已属于其他分组");
  }
}

export async function replaceGroupPosts(
  db: D1Database,
  groupId: string,
  postIds: string[],
  options: { existing?: GroupSummary } = {}
): Promise<GroupDetail> {
  const group = options.existing ?? (await getGroupById(db, groupId));
  if (!group) {
    throw new AppError(404, "GROUP_NOT_FOUND", "找不到分组");
  }
  await assertGroupPostsEligible(db, postIds, groupId);
  const requested = JSON.stringify(postIds);

  const timestamp = nowIso();
  await db.batch([
    db
      .prepare(
        `UPDATE posts SET
          group_id = NULL, group_position = NULL,
          version = version + 1, updated_at = ?
         WHERE group_id = ?
           AND id NOT IN (SELECT value FROM json_each(?))`
      )
      .bind(timestamp, groupId, requested),
    db
      .prepare(
        `WITH desired AS (
          SELECT value AS id, CAST(key AS INTEGER) AS position
          FROM json_each(?)
        )
        UPDATE posts SET
          group_id = ?,
          group_position = (
            SELECT desired.position FROM desired WHERE desired.id = posts.id
          ),
          version = version + 1,
          updated_at = ?
        WHERE id IN (SELECT id FROM desired)`
      )
      .bind(requested, groupId, timestamp),
    db
      .prepare('UPDATE "groups" SET updated_at = ? WHERE id = ?')
      .bind(timestamp, groupId)
  ]);
  const detail = await getGroupDetailById(db, groupId);
  if (!detail) {
    throw new AppError(500, "GROUP_UPDATE_FAILED", "分组文章保存失败");
  }
  return detail;
}

function assertExactIds(
  submitted: string[],
  expected: string[],
  code: string,
  message: string
): void {
  if (
    new Set(submitted).size !== submitted.length ||
    submitted.length !== expected.length ||
    submitted.some((id) => !expected.includes(id))
  ) {
    throw new AppError(422, code, message);
  }
}

export async function getPostById(
  db: D1Database,
  id: string,
  options: { includeHtml?: boolean; includeContent?: boolean } = {}
): Promise<PostDetailWithLength | null> {
  const select =
    options.includeContent === false
      ? POST_SUMMARY_ONLY_SELECT
      : options.includeHtml === false
        ? POST_EDIT_SELECT
        : POST_SELECT;
  const row = await db
    .prepare(`${select} WHERE p.id = ? GROUP BY p.id`)
    .bind(id)
    .first<PostRow>();
  return row ? mapPost(row) : null;
}

export async function getPostBySlug(
  db: D1Database,
  slug: string,
  options: { includeHtml?: boolean; includeContent?: boolean } = {}
): Promise<PostDetailWithLength | null> {
  const select =
    options.includeContent === false
      ? POST_SUMMARY_ONLY_SELECT
      : options.includeHtml === false
        ? POST_EDIT_SELECT
        : POST_SELECT;
  const row = await db
    .prepare(
      `${select}
       WHERE p.slug = ? COLLATE NOCASE
       GROUP BY p.id`
    )
    .bind(slug)
    .first<PostRow>();
  return row ? mapPost(row) : null;
}

export async function getPublishedPostBySlug(
  db: D1Database,
  slug: string
): Promise<PostDetail | null> {
  const row = await db
    .prepare(
      `${POST_SELECT}
       WHERE p.slug = ? AND p.status = 'published'
       GROUP BY p.id`
    )
    .bind(slug)
    .first<PostRow>();
  return row ? mapPost(row) : null;
}

function needsSyntaxHighlightUpgrade(post: PostDetail): boolean {
  return (
    post.contentHtml.includes('<code class="language-') &&
    !post.contentHtml.includes("hljs")
  );
}

export async function getPublicPostBySlug(
  db: D1Database,
  slug: string
): Promise<PublicPostDetail | null> {
  const post = await getPublishedPostBySlug(db, slug);
  if (!post) return null;
  const [seriesNavigation, postNavigation, rendered] = await Promise.all([
    getSeriesNavigation(db, post),
    getPostNavigation(db, post),
    needsSyntaxHighlightUpgrade(post)
      ? renderMarkdown(post.contentMarkdown)
      : Promise.resolve(null)
  ]);
  return {
    ...post,
    ...(rendered ? { contentHtml: rendered.html } : {}),
    seriesNavigation,
    postNavigation
  };
}

async function getSeriesNavigation(
  db: D1Database,
  post: PostDetail
): Promise<SeriesNavigation | null> {
  if (!post.group || post.groupPosition === null) return null;
  const result = await db
    .prepare(
      `SELECT id, slug, title FROM posts
       WHERE group_id = ?
         AND status = 'published'
         AND slug != ? COLLATE NOCASE
       ORDER BY group_position ASC, published_at ASC, id ASC`
    )
    .bind(post.group.id, ABOUT_PAGE_SLUG)
    .all<{ id: string; slug: string; title: string }>();
  const index = result.results.findIndex((item) => item.id === post.id);
  const posts = result.results.map(({ slug, title }) => ({ slug, title }));
  return {
    group: post.group,
    index: index >= 0 ? index : post.groupPosition,
    total: posts.length,
    previous: index > 0 ? (posts[index - 1] ?? null) : null,
    next:
      index >= 0 && index < posts.length - 1
        ? (posts[index + 1] ?? null)
        : null,
    posts
  };
}

async function getPostNavigation(
  db: D1Database,
  post: PostDetail
): Promise<PostNavigation> {
  const orderColumn = post.publishedAt
    ? "published_at"
    : "COALESCE(published_at, updated_at)";
  const publishedOrderAt = post.publishedAt ?? post.updatedAt;
  const adjacentPost = (comparison: "<" | ">") => {
    const order = comparison === "<" ? "DESC" : "ASC";
    return db
      .prepare(
        `SELECT slug, title FROM posts
         WHERE status = 'published'
           AND slug != ? COLLATE NOCASE
           AND (${orderColumn}, id) ${comparison} (?, ?)
         ORDER BY ${orderColumn} ${order}, id ${order}
         LIMIT 1`
      )
      .bind(ABOUT_PAGE_SLUG, publishedOrderAt, post.id);
  };
  const [previous, next] = await db.batch<{ slug: string; title: string }>([
    adjacentPost("<"),
    adjacentPost(">")
  ]);
  return {
    previous: previous?.results[0] ?? null,
    next: next?.results[0] ?? null
  };
}

async function prepareGroupPositionCompactionExcluding(
  db: D1Database,
  groupId: string,
  excludedPostIds: string[]
): Promise<D1PreparedStatement> {
  const result = await db
    .prepare(
      `SELECT id FROM posts
       WHERE group_id = ? AND status = 'published'
       ORDER BY group_position ASC, published_at ASC, id ASC`
    )
    .bind(groupId)
    .all<{ id: string }>();
  const excluded = new Set(excludedPostIds);
  const orderedIds = JSON.stringify(
    result.results
      .filter((post) => !excluded.has(post.id))
      .map((post) => post.id)
  );
  return db
    .prepare(
      `WITH desired AS (
        SELECT value AS id, CAST(key AS INTEGER) AS position
        FROM json_each(?)
      )
      UPDATE posts SET
        group_position = (
          SELECT desired.position FROM desired WHERE desired.id = posts.id
        )
      WHERE group_id = ? AND id IN (SELECT id FROM desired)`
    )
    .bind(orderedIds, groupId);
}

export async function prepareGroupPositionCompaction(
  db: D1Database,
  groupId: string,
  excludePostId?: string
): Promise<D1PreparedStatement> {
  return prepareGroupPositionCompactionExcluding(
    db,
    groupId,
    excludePostId ? [excludePostId] : []
  );
}

export async function deleteGroup(
  db: D1Database,
  id: string,
  options: { confirmName?: string } = {}
): Promise<{ id: string; name: string; deleted: true }> {
  const group = await getGroupById(db, id);
  if (!group) {
    throw new AppError(404, "GROUP_NOT_FOUND", "找不到分组");
  }
  if (
    options.confirmName !== undefined &&
    group.name !== options.confirmName
  ) {
    throw new AppError(
      422,
      "GROUP_NAME_MISMATCH",
      "确认名称与当前系列名称不一致"
    );
  }
  const remaining = (await listGroups(db))
    .filter((item) => item.id !== id)
    .map((item) => item.id);
  const timestamp = nowIso();
  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `UPDATE posts SET
          group_id = NULL, group_position = NULL,
          version = version + 1, updated_at = ?
         WHERE group_id = ?`
      )
      .bind(timestamp, id),
    db.prepare('DELETE FROM "groups" WHERE id = ?').bind(id),
    ...remaining.map((groupId, position) =>
      db
        .prepare('UPDATE "groups" SET sort_order = ?, updated_at = ? WHERE id = ?')
        .bind(position, timestamp, groupId)
    )
  ];
  await db.batch(statements);
  return { id: group.id, name: group.name, deleted: true };
}

export async function resolveTagIds(
  db: D1Database,
  tagNames: string[]
): Promise<string[]> {
  const normalized: string[] = [];
  const seenNames = new Set<string>();
  for (const raw of tagNames) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = trimmed.toLocaleLowerCase();
    if (seenNames.has(key)) continue;
    seenNames.add(key);
    normalized.push(trimmed);
  }
  if (normalized.length === 0) return [];

  const placeholders = normalized.map(() => "?").join(", ");
  const existing = await db
    .prepare(
      `SELECT id, name FROM tags WHERE name COLLATE NOCASE IN (${placeholders})`
    )
    .bind(...normalized)
    .all<{ id: string; name: string }>();
  const idByName = new Map(
    existing.results.map((row) => [row.name.toLocaleLowerCase(), row.id])
  );

  const missing = normalized.filter(
    (name) => !idByName.has(name.toLocaleLowerCase())
  );
  if (missing.length > 0) {
    const pending = missing.map((name) => {
      const id = crypto.randomUUID();
      return {
        id,
        name,
        baseSlug: slugify(name) || `tag-${id.slice(0, 8)}`
      };
    });
    const uniqueBaseSlugs = [
      ...new Set(pending.map((item) => item.baseSlug.toLocaleLowerCase()))
    ];
    const slugPlaceholders = uniqueBaseSlugs.map(() => "?").join(", ");
    const collisions = await db
      .prepare(
        `SELECT slug FROM tags WHERE slug COLLATE NOCASE IN (${slugPlaceholders})`
      )
      .bind(...uniqueBaseSlugs)
      .all<{ slug: string }>();
    const usedSlugs = new Set(
      collisions.results.map((row) => row.slug.toLocaleLowerCase())
    );

    const insertStatements = pending.map((item) => {
      const candidateKey = item.baseSlug.toLocaleLowerCase();
      const tagSlug = usedSlugs.has(candidateKey)
        ? `${item.baseSlug}-${item.id.slice(0, 6)}`
        : item.baseSlug;
      usedSlugs.add(tagSlug.toLocaleLowerCase());
      return db
        .prepare("INSERT OR IGNORE INTO tags (id, name, slug) VALUES (?, ?, ?)")
        .bind(item.id, item.name, tagSlug);
    });
    await db.batch(insertStatements);

    const missingPlaceholders = missing.map(() => "?").join(", ");
    const resolved = await db
      .prepare(
        `SELECT id, name FROM tags WHERE name COLLATE NOCASE IN (${missingPlaceholders})`
      )
      .bind(...missing)
      .all<{ id: string; name: string }>();
    for (const row of resolved.results) {
      idByName.set(row.name.toLocaleLowerCase(), row.id);
    }
    for (const name of missing) {
      if (!idByName.has(name.toLocaleLowerCase())) {
        throw new AppError(409, "TAG_CONFLICT", `无法创建标签“${name}”`);
      }
    }
  }

  return normalized.map((name) => idByName.get(name.toLocaleLowerCase())!);
}

export async function syncTags(
  db: D1Database,
  postId: string,
  tagNames: string[]
): Promise<void> {
  const tagIds = await resolveTagIds(db, tagNames);

  const statements = [
    db.prepare("DELETE FROM post_tags WHERE post_id = ?").bind(postId),
    ...tagIds.map((tagId) =>
      db
        .prepare("INSERT INTO post_tags (post_id, tag_id) VALUES (?, ?)")
        .bind(postId, tagId)
    )
  ];
  await db.batch(statements);
}

export async function createRevision(
  db: D1Database,
  post: PostDetail,
  reason: PostRevision["reason"]
): Promise<void> {
  await db.batch(prepareRevisionStatements(db, post, reason, nowIso()));
}

export function prepareRevisionStatements(
  db: D1Database,
  post: RevisionSource,
  reason: PostRevision["reason"],
  createdAt: string
): D1PreparedStatement[] {
  return [
    db
      .prepare(
        `INSERT INTO post_revisions (
          id, post_id, version, title, slug, excerpt, content_markdown, reason, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        crypto.randomUUID(),
        post.id,
        post.version,
        post.title,
        post.slug,
        post.excerpt,
        post.contentMarkdown,
        reason,
        createdAt
      ),
    db
      .prepare(
        `DELETE FROM post_revisions
         WHERE post_id = ?
           AND id NOT IN (
             SELECT id FROM post_revisions
             WHERE post_id = ?
             ORDER BY created_at DESC
             LIMIT 30
           )`
      )
      .bind(post.id, post.id)
  ];
}

export async function applyPostBulkAction(
  db: D1Database,
  input: PostBulkAction
): Promise<PostBulkActionResult> {
  const placeholders = input.postIds.map(() => "?").join(", ");
  const needsContent = input.action === "publish" || input.action === "draft";
  const result = await db
    .prepare(
      `SELECT
        id, slug, title, excerpt,
        ${needsContent ? "content_markdown" : "''"} AS contentMarkdown,
        status, version, group_id
       FROM posts
       WHERE id IN (${placeholders})`
    )
    .bind(...input.postIds)
    .all<BulkPostRow>();
  const postsById = new Map(result.results.map((post) => [post.id, post]));
  const missingPostIds = input.postIds.filter((id) => !postsById.has(id));
  if (missingPostIds.length > 0) {
    throw new AppError(404, "POST_NOT_FOUND", "部分文章不存在", {
      postIds: missingPostIds
    });
  }

  const posts = input.postIds.map((id) => postsById.get(id)!);
  const affectedPosts =
    input.action === "delete"
      ? posts
      : posts.filter((post) => post.status !== input.action);

  if (input.action === "publish") {
    for (const post of affectedPosts) {
      assertPublishablePost(post, { includePostContext: true });
    }
  }

  if (affectedPosts.length === 0) {
    return {
      action: input.action,
      affected: 0,
      postIds: []
    };
  }

  const timestamp = nowIso();
  const affectedGroupIds = new Set(
    affectedPosts
      .map((post) => post.group_id)
      .filter((groupId): groupId is string => groupId !== null)
  );
  const statements: D1PreparedStatement[] = [];

  if (input.action === "delete") {
    statements.push(
      db
        .prepare(`DELETE FROM posts WHERE id IN (${placeholders})`)
        .bind(...input.postIds)
    );
  } else {
    for (const post of affectedPosts) {
      if (input.action === "publish") {
        statements.push(
          ...prepareRevisionStatements(db, post, "publish", timestamp),
          db
            .prepare(
              `UPDATE posts SET
                status = 'published',
                published_at = COALESCE(published_at, ?),
                group_id = NULL,
                group_position = NULL,
                version = version + 1,
                updated_at = ?
               WHERE id = ?`
            )
            .bind(timestamp, timestamp, post.id)
        );
      } else if (input.action === "draft") {
        statements.push(
          ...prepareRevisionStatements(db, post, "unpublish", timestamp),
          db
            .prepare(
              `UPDATE posts SET
                status = 'draft',
                group_id = NULL,
                group_position = NULL,
                version = version + 1,
                updated_at = ?
               WHERE id = ?`
            )
            .bind(timestamp, post.id)
        );
      } else {
        statements.push(
          db
            .prepare(
              `UPDATE posts SET
                status = 'archived',
                group_id = NULL,
                group_position = NULL,
                version = version + 1,
                updated_at = ?
               WHERE id = ?`
            )
            .bind(timestamp, post.id)
        );
      }
    }
  }

  for (const groupId of affectedGroupIds) {
    statements.push(
      await prepareGroupPositionCompactionExcluding(
        db,
        groupId,
        affectedPosts
          .filter((post) => post.group_id === groupId)
          .map((post) => post.id)
      ),
      db
        .prepare('UPDATE "groups" SET updated_at = ? WHERE id = ?')
        .bind(timestamp, groupId)
    );
  }

  await db.batch(statements);
  return {
    action: input.action,
    affected: affectedPosts.length,
    postIds: affectedPosts.map((post) => post.id)
  };
}

export async function listRevisions(
  db: D1Database,
  postId: string
): Promise<PostRevision[]> {
  const result = await db
    .prepare(
      `SELECT * FROM post_revisions
       WHERE post_id = ?
       ORDER BY created_at DESC
       LIMIT 30`
    )
    .bind(postId)
    .all<RevisionRow>();
  return result.results.map(mapRevision);
}

export function mediaUrl(baseUrl: string, key: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/${key
    .split("/")
    .map(encodeURIComponent)
    .join("/")}`;
}

export async function listMedia(
  db: D1Database,
  baseUrl: string
): Promise<MediaItem[]> {
  const [imageResult, videoResult] = await Promise.all([
    db.prepare("SELECT * FROM media ORDER BY created_at DESC LIMIT 500").all<MediaRow>(),
    db
      .prepare("SELECT * FROM external_videos ORDER BY created_at DESC LIMIT 500")
      .all<ExternalVideoRow>()
  ]);
  const images: MediaItem[] = imageResult.results.map((row) => ({
    kind: "image",
    id: row.id,
    key: row.object_key,
    url: mediaUrl(baseUrl, row.object_key),
    filename: row.filename,
    mimeType: row.mime_type,
    bytes: row.bytes,
    width: row.width,
    height: row.height,
    alt: row.alt,
    createdAt: row.created_at
  }));
  const videos: MediaItem[] = videoResult.results.flatMap((row) => {
    const normalized = normalizeVideoSource(row.source_url);
    if (!normalized) return [];
    return [
      {
        kind: "video" as const,
        id: row.id,
        title: row.title,
        sourceUrl: normalized.sourceUrl,
        provider: normalized.provider,
        preview: normalized.preview,
        createdAt: row.created_at
      }
    ];
  });
  return [...images, ...videos]
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
    .slice(0, 500);
}

export async function restoreRevision(
  db: D1Database,
  postId: string,
  revisionId: string
): Promise<PostDetail> {
  const [post, revision] = await Promise.all([
    getPostById(db, postId),
    db
      .prepare("SELECT * FROM post_revisions WHERE id = ? AND post_id = ?")
      .bind(revisionId, postId)
      .first<RevisionRow>()
  ]);
  if (!post || !revision) {
    throw new AppError(404, "REVISION_NOT_FOUND", "找不到该文章版本");
  }
  await createRevision(db, post, "restore");
  const rendered = await renderMarkdown(revision.content_markdown);
  const timestamp = nowIso();
  const restoredAsStandalonePage = isStandalonePageSlug(revision.slug);
  const update = db.prepare(
      `UPDATE posts SET
        title = ?, slug = ?, excerpt = ?, content_markdown = ?,
        content_html = ?, content_text = ?, reading_minutes = ?,
        ${restoredAsStandalonePage ? "group_id = NULL, group_position = NULL," : ""}
        version = version + 1, updated_at = ?
       WHERE id = ?`
    )
    .bind(
      revision.title,
      revision.slug,
      revision.excerpt,
      revision.content_markdown,
      rendered.html,
      rendered.plainText,
      rendered.readingMinutes,
      timestamp,
      postId
    );
  await db.batch(
    restoredAsStandalonePage && post.group
      ? [
          update,
          await prepareGroupPositionCompaction(db, post.group.id, post.id),
          db
            .prepare('UPDATE "groups" SET updated_at = ? WHERE id = ?')
            .bind(timestamp, post.group.id)
        ]
      : [update]
  );
  const restored = await getPostById(db, postId);
  if (!restored) {
    throw new AppError(500, "RESTORE_FAILED", "版本恢复失败");
  }
  return restored;
}
