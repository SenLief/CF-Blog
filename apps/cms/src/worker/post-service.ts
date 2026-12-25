import type {
  GroupReference,
  PostDetail,
  PostInput,
  PostStatus
} from "@cf-blog/contracts";
import {
  isStandalonePageSlug,
  slugify
} from "@cf-blog/contracts";
import { markdownToPlainText, renderMarkdown } from "@cf-blog/markdown";
import {
  createRevision,
  getGroupById,
  getPostById,
  prepareGroupPositionCompaction,
  prepareRevisionStatements,
  resolveTagIds
} from "./db";
import { AppError, nowIso } from "./http";
import { assertPublishablePost } from "./post-validation";

export interface CreateDraftInput {
  title?: string;
  slug?: string;
  excerpt?: string;
  contentMarkdown?: string;
  coverUrl?: string;
  tags?: string[];
  status?: "draft" | "published";
  groupId?: string | null;
}

export type PostStatusAction = "publish" | "unpublish" | "archive";

function assertExpectedVersion(post: PostDetail, expectedVersion: number): void {
  if (post.version !== expectedVersion) {
    throw new AppError(409, "VERSION_CONFLICT", "文章已在其他页面中更新", {
      serverVersion: post.version
    });
  }
}

async function requirePost(db: D1Database, id: string): Promise<PostDetail> {
  const post = await getPostById(db, id);
  if (!post) {
    throw new AppError(404, "POST_NOT_FOUND", "找不到文章");
  }
  return post;
}

async function assertUniqueSlug(
  db: D1Database,
  slug: string,
  excludePostId?: string
): Promise<void> {
  const duplicate = excludePostId
    ? await db
        .prepare(
          "SELECT id FROM posts WHERE slug = ? COLLATE NOCASE AND id != ?"
        )
        .bind(slug, excludePostId)
        .first<{ id: string }>()
    : await db
        .prepare("SELECT id FROM posts WHERE slug = ? COLLATE NOCASE")
        .bind(slug)
        .first<{ id: string }>();
  if (duplicate) {
    throw new AppError(409, "SLUG_CONFLICT", "该 slug 已被其他文章使用");
  }
}

const EMPTY_RENDERED_MARKDOWN = {
  html: "",
  plainText: "",
  excerpt: "",
  readingMinutes: 1
};

function normalizeTagNames(tags: readonly string[]): string[] {
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const raw of tags) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = trimmed.toLocaleLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    normalized.push(trimmed);
  }
  return normalized;
}

function sameTagSet(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  const rightSet = new Set(right.map((tag) => tag.toLocaleLowerCase()));
  return left.every((tag) => rightSet.has(tag.toLocaleLowerCase()));
}

export async function createPost(
  db: D1Database,
  input: CreateDraftInput = {}
): Promise<PostDetail> {
  const id = crypto.randomUUID();
  const timestamp = nowIso();
  const title = input.title?.trim() || "未命名文章";
  const requestedSlug = input.slug?.trim();
  const slug =
    requestedSlug ||
    (input.title?.trim() ? slugify(title) : "") ||
    `untitled-${id.slice(0, 8)}`;
  const contentMarkdown = input.contentMarkdown ?? "";
  const tags = normalizeTagNames(input.tags ?? []);
  const coverUrl = input.coverUrl ?? "";
  const status = input.status ?? "draft";
  const requestedGroupId = isStandalonePageSlug(slug)
    ? null
    : (input.groupId ?? null);

  if (requestedGroupId && status !== "published") {
    throw new AppError(
      422,
      "GROUP_REQUIRES_PUBLISHED_POST",
      "草稿和归档文章不能加入分组"
    );
  }
  if (status === "published") {
    assertPublishablePost({ id, title, contentMarkdown });
  }

  const [rendered, tagIds, groupLookup] = await Promise.all([
    contentMarkdown
      ? renderMarkdown(contentMarkdown)
      : Promise.resolve(EMPTY_RENDERED_MARKDOWN),
    tags.length > 0 ? resolveTagIds(db, tags) : Promise.resolve<string[]>([]),
    requestedGroupId
      ? Promise.all([
          getGroupById(db, requestedGroupId),
          db
            .prepare(
              `SELECT COALESCE(MAX(group_position), -1) + 1 AS position
               FROM posts
               WHERE group_id = ? AND status = 'published'`
            )
            .bind(requestedGroupId)
            .first<{ position: number }>()
        ])
      : Promise.resolve(null)
  ]);

  let group: GroupReference | null = null;
  let groupPosition: number | null = null;
  if (requestedGroupId) {
    const resolvedGroup = groupLookup?.[0];
    if (!resolvedGroup) {
      throw new AppError(422, "GROUP_NOT_FOUND", "选择的分组不存在");
    }
    group = {
      id: resolvedGroup.id,
      name: resolvedGroup.name,
      slug: resolvedGroup.slug
    };
    groupPosition = groupLookup?.[1]?.position ?? 0;
  }

  const excerpt = input.excerpt?.trim() || rendered.excerpt;
  const publishedAt = status === "published" ? timestamp : null;

  const insertPost = db
    .prepare(
      `INSERT INTO posts (
        id, slug, title, excerpt, content_markdown, content_html,
        content_text, cover_url, status, group_id, group_position,
        reading_minutes, version, published_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`
    )
    .bind(
      id,
      slug,
      title,
      excerpt,
      contentMarkdown,
      rendered.html,
      rendered.plainText,
      coverUrl,
      status,
      group?.id ?? null,
      groupPosition,
      rendered.readingMinutes,
      publishedAt,
      timestamp,
      timestamp
    );

  const statements: D1PreparedStatement[] = [insertPost];
  if (status === "published") {
    statements.push(
      ...prepareRevisionStatements(
        db,
        { id, slug, title, excerpt, contentMarkdown, version: 0 },
        "publish",
        timestamp
      )
    );
  }
  for (const tagId of tagIds) {
    statements.push(
      db
        .prepare("INSERT INTO post_tags (post_id, tag_id) VALUES (?, ?)")
        .bind(id, tagId)
    );
  }
  if (group) {
    statements.push(
      db
        .prepare('UPDATE "groups" SET updated_at = ? WHERE id = ?')
        .bind(timestamp, group.id)
    );
  }

  try {
    if (statements.length > 1) {
      await db.batch(statements);
    } else {
      await insertPost.run();
    }
  } catch (error) {
    if (error instanceof Error && error.message.includes("UNIQUE")) {
      throw new AppError(409, "SLUG_CONFLICT", "该 slug 已被其他文章使用");
    }
    throw error;
  }

  return {
    id,
    slug,
    title,
    excerpt,
    coverUrl,
    status,
    tags,
    group,
    groupPosition,
    readingMinutes: rendered.readingMinutes,
    publishedAt,
    createdAt: timestamp,
    updatedAt: timestamp,
    version: 0,
    contentMarkdown,
    contentHtml: rendered.html
  };
}

export async function createDraft(
  db: D1Database,
  input: CreateDraftInput = {}
): Promise<PostDetail> {
  return createPost(db, { ...input, status: "draft" });
}

export async function updatePost(
  db: D1Database,
  id: string,
  input: PostInput,
  options: {
    snapshotPublished?: boolean;
    existing?: PostDetail;
    targetStatus?: PostStatus;
  } = {}
): Promise<PostDetail> {
  const existing = options.existing ?? (await requirePost(db, id));
  assertExpectedVersion(existing, input.version);
  const nextStatus = options.targetStatus ?? existing.status;
  const statusChanged = nextStatus !== existing.status;

  if (statusChanged && nextStatus === "published") {
    assertPublishablePost({
      id,
      title: input.title,
      contentMarkdown: input.contentMarkdown
    });
  }

  const slugChanged =
    input.slug.toLocaleLowerCase() !== existing.slug.toLocaleLowerCase();
  if (slugChanged) {
    await assertUniqueSlug(db, input.slug, id);
  }

  const groupId =
    nextStatus !== "published" || isStandalonePageSlug(input.slug)
      ? null
      : input.groupId;
  if (input.groupId && nextStatus !== "published" && !statusChanged) {
    throw new AppError(
      422,
      "GROUP_REQUIRES_PUBLISHED_POST",
      "草稿和归档文章不能加入分组"
    );
  }

  const previousGroupId = existing.group?.id ?? null;
  const groupChanged = previousGroupId !== groupId;
  let nextGroup = existing.group;
  let groupPosition: number | null = null;
  if (groupId) {
    if (!groupChanged && existing.group && existing.groupPosition !== null) {
      nextGroup = existing.group;
      groupPosition = existing.groupPosition;
    } else {
      const [group, position] = await Promise.all([
        getGroupById(db, groupId),
        db
          .prepare(
            `SELECT COALESCE(MAX(group_position), -1) + 1 AS position
             FROM posts
             WHERE group_id = ? AND status = 'published'`
          )
          .bind(groupId)
          .first<{ position: number }>()
      ]);
      if (!group) {
        throw new AppError(422, "GROUP_NOT_FOUND", "选择的分组不存在");
      }
      nextGroup = { id: group.id, name: group.name, slug: group.slug };
      groupPosition = position?.position ?? 0;
    }
  } else {
    nextGroup = null;
  }

  if (statusChanged && nextStatus === "published") {
    await createRevision(db, existing, "publish");
  } else if (statusChanged && nextStatus === "draft") {
    await createRevision(db, existing, "unpublish");
  } else if (options.snapshotPublished && existing.status === "published") {
    await createRevision(db, existing, "manual");
  }

  const contentChanged = input.contentMarkdown !== existing.contentMarkdown;
  const normalizedTags = normalizeTagNames(input.tags);
  const tagsChanged = !sameTagSet(normalizedTags, existing.tags);
  const [rendered, tagIds] = await Promise.all([
    contentChanged ? renderMarkdown(input.contentMarkdown) : Promise.resolve(null),
    tagsChanged ? resolveTagIds(db, normalizedTags) : Promise.resolve<string[]>([])
  ]);

  const excerpt =
    input.excerpt ||
    rendered?.excerpt ||
    markdownToPlainText(input.contentMarkdown).slice(0, 220);
  const updatedAt = nowIso();
  const publishedAt =
    nextStatus === "published"
      ? (existing.publishedAt ?? updatedAt)
      : existing.publishedAt;
  const nextVersion = input.version + 1;
  const updateStatement = rendered
    ? db
        .prepare(
          `UPDATE posts SET
            title = ?, slug = ?, excerpt = ?, content_markdown = ?,
            content_html = ?, content_text = ?, cover_url = ?,
            status = ?, published_at = ?,
            group_id = ?, group_position = ?, reading_minutes = ?,
            version = version + 1, updated_at = ?
           WHERE id = ? AND version = ?`
        )
        .bind(
          input.title,
          input.slug,
          excerpt,
          input.contentMarkdown,
          rendered.html,
          rendered.plainText,
          input.coverUrl,
          nextStatus,
          publishedAt,
          groupId,
          groupPosition,
          rendered.readingMinutes,
          updatedAt,
          id,
          input.version
        )
    : db
        .prepare(
          `UPDATE posts SET
            title = ?, slug = ?, excerpt = ?, cover_url = ?,
            status = ?, published_at = ?,
            group_id = ?, group_position = ?,
            version = version + 1, updated_at = ?
           WHERE id = ? AND version = ?`
        )
        .bind(
          input.title,
          input.slug,
          excerpt,
          input.coverUrl,
          nextStatus,
          publishedAt,
          groupId,
          groupPosition,
          updatedAt,
          id,
          input.version
        );

  const updateStatements: D1PreparedStatement[] = [updateStatement];
  if (groupChanged && previousGroupId) {
    updateStatements.push(
      await prepareGroupPositionCompaction(db, previousGroupId, id),
      db
        .prepare('UPDATE "groups" SET updated_at = ? WHERE id = ?')
        .bind(updatedAt, previousGroupId)
    );
  }
  if (groupChanged && groupId) {
    updateStatements.push(
      db
        .prepare('UPDATE "groups" SET updated_at = ? WHERE id = ?')
        .bind(updatedAt, groupId)
    );
  }
  if (existing.status === "published" && existing.slug !== input.slug) {
    updateStatements.push(
      db
        .prepare(
          `INSERT OR REPLACE INTO post_redirects (from_slug, post_id, created_at)
           SELECT ?, ?, ? WHERE EXISTS (
             SELECT 1 FROM posts WHERE id = ? AND version = ? AND updated_at = ?
           )`
        )
        .bind(existing.slug, id, updatedAt, id, nextVersion, updatedAt)
    );
  }
  if (tagsChanged) {
    updateStatements.push(
      db
        .prepare(
          `DELETE FROM post_tags
           WHERE post_id = ?
             AND EXISTS (
               SELECT 1 FROM posts WHERE id = ? AND version = ? AND updated_at = ?
             )`
        )
        .bind(id, id, nextVersion, updatedAt),
      ...tagIds.map((tagId) =>
        db
          .prepare(
            `INSERT INTO post_tags (post_id, tag_id)
             SELECT ?, ? WHERE EXISTS (
               SELECT 1 FROM posts WHERE id = ? AND version = ? AND updated_at = ?
             )`
          )
          .bind(id, tagId, id, nextVersion, updatedAt)
      )
    );
  }
  const results =
    updateStatements.length > 1
      ? await db.batch(updateStatements)
      : [await updateStatement.run()];
  const update = results[0];
  if (!update || (update.meta.changes ?? 0) !== 1) {
    const latest = await db
      .prepare("SELECT version FROM posts WHERE id = ?")
      .bind(id)
      .first<{ version: number }>();
    throw new AppError(409, "VERSION_CONFLICT", "文章已在其他页面中更新", {
      ...(latest ? { serverVersion: latest.version } : {})
    });
  }

  return {
    ...existing,
    title: input.title,
    slug: input.slug,
    excerpt,
    coverUrl: input.coverUrl,
    status: nextStatus,
    publishedAt,
    tags: tagsChanged ? normalizedTags : existing.tags,
    group: nextGroup,
    groupPosition,
    readingMinutes: rendered ? rendered.readingMinutes : existing.readingMinutes,
    contentMarkdown: input.contentMarkdown,
    contentHtml: rendered ? rendered.html : existing.contentHtml,
    updatedAt,
    version: nextVersion
  };
}

export async function changePostStatus(
  db: D1Database,
  id: string,
  expectedVersion: number,
  action: PostStatusAction
): Promise<PostDetail> {
  const post = await requirePost(db, id);
  assertExpectedVersion(post, expectedVersion);
  const targetStatus =
    action === "publish"
      ? "published"
      : action === "unpublish"
        ? "draft"
        : "archived";
  if (post.status === targetStatus) return post;

  if (action === "publish") {
    assertPublishablePost(post);
    await createRevision(db, post, "publish");
  } else if (action === "unpublish") {
    await createRevision(db, post, "unpublish");
  }

  const timestamp = nowIso();
  const update = await db
    .prepare(
      `UPDATE posts SET
        status = ?,
        published_at = CASE
          WHEN ? = 'published' THEN COALESCE(published_at, ?)
          ELSE published_at
        END,
        group_id = NULL,
        group_position = NULL,
        version = version + 1,
        updated_at = ?
       WHERE id = ? AND version = ?`
    )
    .bind(
      targetStatus,
      targetStatus,
      timestamp,
      timestamp,
      id,
      expectedVersion
    )
    .run();
  if ((update.meta.changes ?? 0) !== 1) {
    const latest = await getPostById(db, id);
    throw new AppError(409, "VERSION_CONFLICT", "文章已在其他页面中更新", {
      ...(latest ? { serverVersion: latest.version } : {})
    });
  }

  if (post.group) {
    await db.batch([
      await prepareGroupPositionCompaction(db, post.group.id, id),
      db
        .prepare('UPDATE "groups" SET updated_at = ? WHERE id = ?')
        .bind(timestamp, post.group.id)
    ]);
  }
  return {
    ...post,
    status: targetStatus,
    publishedAt:
      targetStatus === "published" ? (post.publishedAt ?? timestamp) : post.publishedAt,
    group: null,
    groupPosition: null,
    version: post.version + 1,
    updatedAt: timestamp
  };
}

export async function deletePost(
  db: D1Database,
  id: string,
  expectedVersion: number,
  confirmTitle: string
): Promise<{ id: string; title: string; deleted: true }> {
  const post = await requirePost(db, id);
  assertExpectedVersion(post, expectedVersion);
  if (post.title !== confirmTitle) {
    throw new AppError(
      422,
      "POST_TITLE_MISMATCH",
      "确认标题与当前文章标题不一致"
    );
  }

  const result = await db
    .prepare("DELETE FROM posts WHERE id = ? AND version = ?")
    .bind(id, expectedVersion)
    .run();
  // D1 may include cascading revision/tag deletions in `changes`.
  if ((result.meta.changes ?? 0) < 1) {
    const latest = await getPostById(db, id);
    throw new AppError(409, "VERSION_CONFLICT", "文章已在其他页面中更新", {
      ...(latest ? { serverVersion: latest.version } : {})
    });
  }

  if (post.group) {
    const timestamp = nowIso();
    await db.batch([
      await prepareGroupPositionCompaction(db, post.group.id, id),
      db
        .prepare('UPDATE "groups" SET updated_at = ? WHERE id = ?')
        .bind(timestamp, post.group.id)
    ]);
  }
  return { id: post.id, title: post.title, deleted: true };
}
