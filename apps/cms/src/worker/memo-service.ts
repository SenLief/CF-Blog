import type {
  Memo,
  MemoCreateInput,
  MemoImage,
  MemoInput,
  MemoStatus,
  MemoVideo
} from "@cf-blog/contracts";
import {
  extractMemoTags,
  normalizeVideoSource
} from "@cf-blog/contracts";
import { isMemosEnabled, mediaUrl, resolveTagIds } from "./db";
import { AppError, nowIso } from "./http";

interface MemoRow {
  id: string;
  content_markdown: string;
  status: MemoStatus;
  is_pinned: number;
  video_json: string;
  location_name: string;
  location_latitude: number | null;
  location_longitude: number | null;
  location_precision: "exact" | "approximate";
  version: number;
  published_at: string | null;
  created_at: string;
  updated_at: string;
}

interface MemoTagRow {
  memo_id: string;
  name: string;
}

interface MemoImageRow {
  memo_id: string;
  id: string;
  object_key: string;
  filename: string;
  mime_type: string;
  bytes: number;
  alt: string;
  width: number | null;
  height: number | null;
}

const MEMO_SELECT = `
  SELECT id, content_markdown, status, is_pinned, video_json,
    location_name, location_latitude, location_longitude, location_precision,
    version, published_at, created_at, updated_at
  FROM memos
`;

function plainTextHtml(content: string): string {
  if (!content) return "";
  const escaped = content
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
  return `<p>${escaped.replaceAll("\n", "<br />")}</p>`;
}

function normalizeVideoUrls(urls: string[]): string[] {
  return urls.flatMap((url) => {
    const source = normalizeVideoSource(url);
    return source ? [source.sourceUrl] : [];
  });
}

function parseVideos(input: string): MemoVideo[] {
  let value: unknown;
  try {
    value = JSON.parse(input);
  } catch {
    return [];
  }
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (typeof item !== "string") return [];
    const source = normalizeVideoSource(item);
    return source
      ? [{
          sourceUrl: source.sourceUrl,
          provider: source.provider,
          preview: source.preview
        }]
      : [];
  });
}

function mapMemo(
  row: MemoRow,
  tags: string[] = [],
  images: MemoImage[] = []
): Memo {
  const location: Memo["location"] =
    row.location_name.trim() &&
    typeof row.location_latitude === "number" &&
    typeof row.location_longitude === "number"
      ? {
          name: row.location_name,
          latitude: row.location_latitude,
          longitude: row.location_longitude,
          precision: row.location_precision
        }
      : null;
  return {
    id: row.id,
    content: row.content_markdown,
    tags,
    images,
    videos: parseVideos(row.video_json),
    location,
    status: row.status,
    isPinned: row.is_pinned === 1,
    publishedAt: row.published_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    version: row.version
  };
}

function chunks<T>(items: T[], size: number): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    result.push(items.slice(index, index + size));
  }
  return result;
}

async function hydrateMemos(
  db: D1Database,
  mediaBaseUrl: string,
  rows: MemoRow[]
): Promise<Memo[]> {
  if (rows.length === 0) return [];
  const tagMap = new Map<string, string[]>();
  const imageMap = new Map<string, MemoImage[]>();
  const ids = rows.map((row) => row.id);

  for (const idChunk of chunks(ids, 80)) {
    const placeholders = idChunk.map(() => "?").join(", ");
    const [tags, images] = await Promise.all([
      db
        .prepare(
          `SELECT mt.memo_id, t.name
           FROM memo_tags mt
           JOIN tags t ON t.id = mt.tag_id
           WHERE mt.memo_id IN (${placeholders})
           ORDER BY lower(t.name), t.id`
        )
        .bind(...idChunk)
        .all<MemoTagRow>(),
      db
        .prepare(
          `SELECT mi.memo_id, m.id, m.object_key, m.filename, m.mime_type,
             m.bytes, m.alt, m.width, m.height
           FROM memo_images mi
           JOIN media m ON m.id = mi.media_id
           WHERE mi.memo_id IN (${placeholders})
           ORDER BY mi.memo_id, mi.sort_order`
        )
        .bind(...idChunk)
        .all<MemoImageRow>()
    ]);
    for (const tag of tags.results) {
      const list = tagMap.get(tag.memo_id);
      if (list) {
        list.push(tag.name);
      } else {
        tagMap.set(tag.memo_id, [tag.name]);
      }
    }
    for (const image of images.results) {
      const mapped: MemoImage = {
        id: image.id,
        url: mediaUrl(mediaBaseUrl, image.object_key),
        filename: image.filename,
        mimeType: image.mime_type,
        bytes: image.bytes,
        alt: image.alt,
        width: image.width,
        height: image.height
      };
      const list = imageMap.get(image.memo_id);
      if (list) {
        list.push(mapped);
      } else {
        imageMap.set(image.memo_id, [mapped]);
      }
    }
  }

  return rows.map((row) =>
    mapMemo(row, tagMap.get(row.id) ?? [], imageMap.get(row.id) ?? [])
  );
}

export async function requireMemosEnabled(db: D1Database): Promise<void> {
  if (!(await isMemosEnabled(db))) {
    throw new AppError(404, "MEMOS_DISABLED", "碎念功能未启用");
  }
}

export interface McpMemoListItem extends Memo {
  imageCount: number;
  videoCount: number;
}

interface McpMemoListRow extends MemoRow {
  tags: string | null;
  image_count?: number;
  images_json?: string | null;
}

interface RawMemoImageJson {
  id: string;
  object_key: string;
  filename: string;
  mime_type: string;
  bytes: number;
  alt: string;
  width: number | null;
  height: number | null;
  sort_order: number;
}

function parseMemoImagesJson(
  input: string | null | undefined,
  mediaBaseUrl: string
): MemoImage[] {
  if (!input) return [];
  let value: unknown;
  try {
    value = JSON.parse(input);
  } catch {
    return [];
  }
  if (!Array.isArray(value)) return [];
  return (value as RawMemoImageJson[])
    .filter((item) => item && typeof item.id === "string")
    .sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0))
    .map((image) => ({
      id: image.id,
      url: mediaUrl(mediaBaseUrl, image.object_key),
      filename: image.filename,
      mimeType: image.mime_type,
      bytes: image.bytes,
      alt: image.alt,
      width: image.width,
      height: image.height
    }));
}

export async function listMemosForMcp(
  db: D1Database,
  mediaBaseUrl: string,
  options: {
    status?: MemoStatus;
    query?: string;
    tag?: string;
    limit?: number;
    offset?: number;
    includeMedia?: boolean;
  } = {}
): Promise<McpMemoListItem[]> {
  const filters: string[] = [];
  const values: Array<string | number> = [];
  if (options.status) {
    filters.push("status = ?");
    values.push(options.status);
  }
  if (options.query) {
    filters.push(
      `(content_text LIKE ? OR EXISTS (
        SELECT 1 FROM memo_tags mt
        JOIN tags t ON t.id = mt.tag_id
        WHERE mt.memo_id = memos.id AND t.name LIKE ?
      ))`
    );
    values.push(`%${options.query}%`, `%${options.query}%`);
  }
  if (options.tag) {
    filters.push(
      `EXISTS (
        SELECT 1 FROM memo_tags mt
        JOIN tags t ON t.id = mt.tag_id
        WHERE mt.memo_id = memos.id AND t.name = ? COLLATE NOCASE
      )`
    );
    values.push(options.tag);
  }
  const where = filters.length > 0 ? `WHERE ${filters.join(" AND ")}` : "";
  values.push(Math.min(options.limit ?? 100, 200), options.offset ?? 0);

  const mediaColumn = options.includeMedia
    ? `COALESCE((
        SELECT json_group_array(
          json_object(
            'id', med.id,
            'object_key', med.object_key,
            'filename', med.filename,
            'mime_type', med.mime_type,
            'bytes', med.bytes,
            'alt', med.alt,
            'width', med.width,
            'height', med.height,
            'sort_order', mi.sort_order
          )
        )
        FROM memo_images mi
        JOIN media med ON med.id = mi.media_id
        WHERE mi.memo_id = m.id
      ), '[]') AS images_json`
    : `(SELECT COUNT(*) FROM memo_images mi WHERE mi.memo_id = m.id) AS image_count`;

  const [settingResult, memosResult] = await db.batch([
    db.prepare("SELECT enable_memos FROM site_settings WHERE id = 1"),
    db
      .prepare(
        `WITH memo_page AS (
           SELECT id, content_markdown, status, is_pinned, video_json,
             location_name, location_latitude, location_longitude, location_precision,
             version, published_at, created_at, updated_at
           FROM memos
           ${where}
           ORDER BY is_pinned DESC,
             COALESCE(published_at, created_at) DESC,
             id DESC
           LIMIT ? OFFSET ?
         )
         SELECT
           m.*,
           COALESCE((
             SELECT group_concat(t.name, char(31))
             FROM memo_tags mt
             JOIN tags t ON t.id = mt.tag_id
             WHERE mt.memo_id = m.id
           ), '') AS tags,
           ${mediaColumn}
         FROM memo_page m
         ORDER BY m.is_pinned DESC,
           COALESCE(m.published_at, m.created_at) DESC,
           m.id DESC`
      )
      .bind(...values)
  ]);

  const settingRow = settingResult?.results[0] as
    | { enable_memos: number }
    | undefined;
  if (settingRow?.enable_memos !== 1) {
    throw new AppError(404, "MEMOS_DISABLED", "碎念功能未启用");
  }

  const rows = (memosResult?.results ?? []) as McpMemoListRow[];
  return rows.map((row) => {
    const tags = row.tags
      ? row.tags
          .split("\u001f")
          .filter(Boolean)
          .sort((a, b) => {
            const left = a.toLowerCase();
            const right = b.toLowerCase();
            return left < right ? -1 : left > right ? 1 : 0;
          })
      : [];
    const images = options.includeMedia
      ? parseMemoImagesJson(row.images_json, mediaBaseUrl)
      : [];
    const memo = mapMemo(row, tags, images);
    return {
      ...memo,
      imageCount: options.includeMedia
        ? images.length
        : Number(row.image_count ?? 0),
      videoCount: memo.videos.length
    };
  });
}

export async function listMemos(
  db: D1Database,
  mediaBaseUrl: string,
  options: {
    status?: MemoStatus;
    query?: string;
    tag?: string;
    limit?: number;
    offset?: number;
  } = {}
): Promise<Memo[]> {
  const filters: string[] = [];
  const values: Array<string | number> = [];
  if (options.status) {
    filters.push("status = ?");
    values.push(options.status);
  }
  if (options.query) {
    filters.push(
      `(content_text LIKE ? OR EXISTS (
        SELECT 1 FROM memo_tags mt
        JOIN tags t ON t.id = mt.tag_id
        WHERE mt.memo_id = memos.id AND t.name LIKE ?
      ))`
    );
    values.push(`%${options.query}%`, `%${options.query}%`);
  }
  if (options.tag) {
    filters.push(
      `EXISTS (
        SELECT 1 FROM memo_tags mt
        JOIN tags t ON t.id = mt.tag_id
        WHERE mt.memo_id = memos.id AND t.name = ? COLLATE NOCASE
      )`
    );
    values.push(options.tag);
  }
  const where = filters.length > 0 ? `WHERE ${filters.join(" AND ")}` : "";
  values.push(Math.min(options.limit ?? 100, 200), options.offset ?? 0);

  const result = await db
    .prepare(
      `${MEMO_SELECT}
       ${where}
       ORDER BY is_pinned DESC,
         COALESCE(published_at, created_at) DESC,
         id DESC
       LIMIT ? OFFSET ?`
    )
    .bind(...values)
    .all<MemoRow>();
  return hydrateMemos(db, mediaBaseUrl, result.results);
}

export async function getMemoById(
  db: D1Database,
  id: string,
  mediaBaseUrl: string
): Promise<Memo | null> {
  const row = await db
    .prepare(`${MEMO_SELECT} WHERE id = ?`)
    .bind(id)
    .first<MemoRow>();
  if (!row) return null;
  return (await hydrateMemos(db, mediaBaseUrl, [row]))[0] ?? null;
}

async function requireMemo(
  db: D1Database,
  id: string,
  mediaBaseUrl: string
): Promise<Memo> {
  const memo = await getMemoById(db, id, mediaBaseUrl);
  if (!memo) {
    throw new AppError(404, "MEMO_NOT_FOUND", "找不到这条碎念");
  }
  return memo;
}

interface MediaImageRow {
  id: string;
  object_key: string;
  filename: string;
  mime_type: string;
  bytes: number;
  alt: string;
  width: number | null;
  height: number | null;
}

function sameStringList(
  left: readonly string[],
  right: readonly string[],
  caseInsensitive = false
): boolean {
  if (left.length !== right.length) return false;
  return left.every((value, index) => {
    const other = right[index] ?? "";
    return caseInsensitive
      ? value.toLocaleLowerCase() === other.toLocaleLowerCase()
      : value === other;
  });
}

function videosFromUrls(urls: string[]): MemoVideo[] {
  return urls.flatMap((url) => {
    const source = normalizeVideoSource(url);
    return source
      ? [{
          sourceUrl: source.sourceUrl,
          provider: source.provider,
          preview: source.preview
        }]
      : [];
  });
}

async function resolveMemoImages(
  db: D1Database,
  mediaBaseUrl: string,
  imageIds: string[]
): Promise<MemoImage[]> {
  if (imageIds.length === 0) return [];
  const result = await db
    .prepare(
      `SELECT id, object_key, filename, mime_type, bytes, alt, width, height
       FROM media
       WHERE id IN (${imageIds.map(() => "?").join(", ")})`
    )
    .bind(...imageIds)
    .all<MediaImageRow>();
  const byId = new Map<string, MemoImage>();
  for (const image of result.results) {
    byId.set(image.id, {
      id: image.id,
      url: mediaUrl(mediaBaseUrl, image.object_key),
      filename: image.filename,
      mimeType: image.mime_type,
      bytes: image.bytes,
      alt: image.alt,
      width: image.width,
      height: image.height
    });
  }
  if (byId.size !== imageIds.length) {
    throw new AppError(422, "MEMO_IMAGE_NOT_FOUND", "选择的碎念图片不存在");
  }
  return imageIds.map((id) => byId.get(id)!);
}

export async function createMemo(
  db: D1Database,
  mediaBaseUrl: string,
  input: MemoCreateInput
): Promise<Memo> {
  const id = crypto.randomUUID();
  const timestamp = nowIso();
  const publishedAt = input.status === "published" ? timestamp : null;
  const tags = extractMemoTags(input.content);
  const [tagIds, images] = await Promise.all([
    resolveTagIds(db, tags),
    resolveMemoImages(db, mediaBaseUrl, input.imageIds)
  ]);
  const videoUrls = normalizeVideoUrls(input.videoUrls);
  const location = input.location;

  await db.batch([
    db
      .prepare(
        `INSERT INTO memos (
          id, content_markdown, content_html, content_text, status,
          is_pinned, video_json, location_name, location_latitude,
          location_longitude, location_precision, version, published_at,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, 0, ?, ?, ?)`
      )
      .bind(
        id,
        input.content,
        plainTextHtml(input.content),
        input.content,
        input.status,
        JSON.stringify(videoUrls),
        location?.name ?? "",
        location?.latitude ?? null,
        location?.longitude ?? null,
        location?.precision ?? "approximate",
        publishedAt,
        timestamp,
        timestamp
      ),
    ...tagIds.map((tagId) =>
      db
        .prepare("INSERT INTO memo_tags (memo_id, tag_id) VALUES (?, ?)")
        .bind(id, tagId)
    ),
    ...input.imageIds.map((mediaId, index) =>
      db
        .prepare(
          "INSERT INTO memo_images (memo_id, media_id, sort_order) VALUES (?, ?, ?)"
        )
        .bind(id, mediaId, index)
    )
  ]);

  return {
    id,
    content: input.content,
    tags,
    images,
    videos: videosFromUrls(videoUrls),
    location,
    status: input.status,
    isPinned: false,
    publishedAt,
    createdAt: timestamp,
    updatedAt: timestamp,
    version: 0
  };
}

export async function updateMemo(
  db: D1Database,
  id: string,
  mediaBaseUrl: string,
  input: MemoInput,
  options: { existing?: Memo } = {}
): Promise<Memo> {
  let existing = options.existing;
  if (!existing) {
    const row = await db
      .prepare(`${MEMO_SELECT} WHERE id = ?`)
      .bind(id)
      .first<MemoRow>();
    if (!row) {
      throw new AppError(404, "MEMO_NOT_FOUND", "找不到这条碎念");
    }
    if (row.version !== input.version) {
      throw new AppError(409, "VERSION_CONFLICT", "碎念已在其他页面中更新", {
        serverVersion: row.version
      });
    }
    existing = (await hydrateMemos(db, mediaBaseUrl, [row]))[0]!;
  } else if (existing.version !== input.version) {
    throw new AppError(409, "VERSION_CONFLICT", "碎念已在其他页面中更新", {
      serverVersion: existing.version
    });
  }

  const nextTags = extractMemoTags(input.content);
  const tagsChanged = !sameStringList(nextTags, existing.tags, true);
  const existingImageIds = existing.images.map((image) => image.id);
  const imagesChanged = !sameStringList(input.imageIds, existingImageIds);
  const [tagIds, images] = await Promise.all([
    tagsChanged ? resolveTagIds(db, nextTags) : Promise.resolve<string[]>([]),
    imagesChanged
      ? resolveMemoImages(db, mediaBaseUrl, input.imageIds)
      : Promise.resolve(existing.images)
  ]);
  const videoUrls = normalizeVideoUrls(input.videoUrls);
  const location = input.location;
  const timestamp = nowIso();
  const publishedAt =
    input.status === "published" ? existing.publishedAt ?? timestamp : null;
  const nextVersion = input.version + 1;
  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `UPDATE memos SET
          content_markdown = ?, content_html = ?, content_text = ?,
          status = ?, is_pinned = ?, video_json = ?, published_at = ?,
          location_name = ?, location_latitude = ?, location_longitude = ?,
          location_precision = ?,
          version = version + 1, updated_at = ?
         WHERE id = ? AND version = ?`
      )
      .bind(
        input.content,
        plainTextHtml(input.content),
        input.content,
        input.status,
        input.isPinned ? 1 : 0,
        JSON.stringify(videoUrls),
        publishedAt,
        location?.name ?? "",
        location?.latitude ?? null,
        location?.longitude ?? null,
        location?.precision ?? "approximate",
        timestamp,
        id,
        input.version
      )
  ];
  if (tagsChanged) {
    statements.push(
      db
        .prepare(
          `DELETE FROM memo_tags
           WHERE memo_id = ?
             AND EXISTS (
               SELECT 1 FROM memos WHERE id = ? AND version = ? AND updated_at = ?
             )`
        )
        .bind(id, id, nextVersion, timestamp),
      ...tagIds.map((tagId) =>
        db
          .prepare(
            `INSERT INTO memo_tags (memo_id, tag_id)
             SELECT ?, ? WHERE EXISTS (
               SELECT 1 FROM memos
               WHERE id = ? AND version = ? AND updated_at = ?
             )`
          )
          .bind(id, tagId, id, nextVersion, timestamp)
      )
    );
  }
  if (imagesChanged) {
    statements.push(
      db
        .prepare(
          `DELETE FROM memo_images
           WHERE memo_id = ?
             AND EXISTS (
               SELECT 1 FROM memos WHERE id = ? AND version = ? AND updated_at = ?
             )`
        )
        .bind(id, id, nextVersion, timestamp),
      ...input.imageIds.map((mediaId, index) =>
        db
          .prepare(
            `INSERT INTO memo_images (memo_id, media_id, sort_order)
             SELECT ?, ?, ? WHERE EXISTS (
               SELECT 1 FROM memos
               WHERE id = ? AND version = ? AND updated_at = ?
             )`
          )
          .bind(id, mediaId, index, id, nextVersion, timestamp)
      )
    );
  }
  const result = await db.batch(statements);
  if ((result[0]?.meta.changes ?? 0) !== 1) {
    const latest = await db
      .prepare("SELECT version FROM memos WHERE id = ?")
      .bind(id)
      .first<{ version: number }>();
    throw new AppError(409, "VERSION_CONFLICT", "碎念已在其他页面中更新", {
      ...(latest ? { serverVersion: latest.version } : {})
    });
  }
  return {
    id: existing.id,
    content: input.content,
    tags: tagsChanged ? nextTags : existing.tags,
    images,
    videos: videosFromUrls(videoUrls),
    location,
    status: input.status,
    isPinned: input.isPinned,
    publishedAt,
    createdAt: existing.createdAt,
    updatedAt: timestamp,
    version: nextVersion
  };
}

export async function deleteMemo(
  db: D1Database,
  id: string,
  options: { expectedVersion?: number } = {}
): Promise<void> {
  if (options.expectedVersion !== undefined) {
    const result = await db
      .prepare("DELETE FROM memos WHERE id = ? AND version = ?")
      .bind(id, options.expectedVersion)
      .run();
    if ((result.meta.changes ?? 0) >= 1) {
      return;
    }
    const latest = await db
      .prepare("SELECT version FROM memos WHERE id = ?")
      .bind(id)
      .first<{ version: number }>();
    if (!latest) {
      throw new AppError(404, "MEMO_NOT_FOUND", "找不到这条碎念");
    }
    throw new AppError(409, "VERSION_CONFLICT", "碎念已在其他页面中更新", {
      serverVersion: latest.version
    });
  }
  const result = await db
    .prepare("DELETE FROM memos WHERE id = ?")
    .bind(id)
    .run();
  if ((result.meta.changes ?? 0) !== 1) {
    throw new AppError(404, "MEMO_NOT_FOUND", "找不到这条碎念");
  }
}
