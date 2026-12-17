import type {
  ApiCollection,
  ApiImage,
  ApiImageMembership,
  ApiShare,
  ImageFilter,
  Paginated,
} from "../../shared/types";
import { variantR2Key } from "../lib/r2";

/** Raw D1 row shapes (snake_case, as stored). */
interface ImageRow {
  id: string;
  r2_key: string;
  playback_r2_key: string | null;
  original_name: string;
  content_type: string;
  size_bytes: number;
  width: number | null;
  height: number | null;
  caption: string | null;
  uploaded_by: string | null;
  taken_at: number | null;
  camera: string | null;
  deleted_at: number | null;
  deleted_by: string | null;
  created_at: number;
  updated_at: number;
  content_hash: string | null;
}

interface CollectionRow {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  cover_image_id: string | null;
  sort_order: number;
  created_by: string | null;
  created_at: number;
  updated_at: number;
}

type CollectionListRow = CollectionRow & {
  member_count: number;
  effective_cover_id: string | null;
};

type CollectionPreviewImageRow = ImageRow & { collection_id: string; preview_order: number };

export function rowToImage(row: ImageRow): ApiImage {
  return {
    id: row.id,
    mediaKey: row.r2_key,
    playbackKey: row.playback_r2_key ?? null,
    originalName: row.original_name,
    contentType: row.content_type,
    sizeBytes: row.size_bytes,
    width: row.width,
    height: row.height,
    caption: row.caption,
    uploadedBy: row.uploaded_by,
    takenAt: row.taken_at,
    camera: row.camera,
    deletedAt: row.deleted_at,
    deletedBy: row.deleted_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToCollection(row: CollectionListRow, cover: ApiImage | null): ApiCollection {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    description: row.description,
    coverImageId: row.cover_image_id,
    sortOrder: row.sort_order,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    memberCount: row.member_count,
    cover,
    previewImages: [],
  };
}

/* ------------------------------ pagination ------------------------------ */

interface CursorPayload {
  t: number | null; // embedded capture timestamp; nulls sort last
  n: string; // original name tie-breaker
  i: string; // id of the last item (tiebreak)
}

export function encodeCursor(lastTakenAt: number | null, lastName: string, lastId: string): string {
  const payload: CursorPayload = { t: lastTakenAt, n: lastName, i: lastId };
  return btoa(JSON.stringify(payload)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export function decodeCursor(cursor: string): CursorPayload | null {
  try {
    const b64 = cursor.replaceAll("-", "+").replaceAll("_", "/");
    const parsed = JSON.parse(atob(b64)) as CursorPayload;
    if (
      (parsed.t !== null && typeof parsed.t !== "number") ||
      typeof parsed.n !== "string" ||
      typeof parsed.i !== "string"
    ) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function clampLimit(raw: string | null, fallback = 60, max = 120): number {
  const n = raw ? Number.parseInt(raw, 10) : fallback;
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.min(n, max);
}

/* -------------------------------- images -------------------------------- */

export interface NewImage {
  id: string;
  r2Key: string;
  playbackR2Key?: string | null;
  originalName: string;
  contentType: string;
  sizeBytes: number;
  width: number | null;
  height: number | null;
  uploadedBy: string | null;
  takenAt: number | null;
  camera: string | null;
  createdAt: number;
  contentHash: string | null;
}

export async function insertImage(db: D1Database, img: NewImage): Promise<void> {
  await db
    .prepare(
      `INSERT INTO images (id, r2_key, playback_r2_key, original_name, content_type, size_bytes, width, height, caption, uploaded_by, taken_at, camera, created_at, updated_at, content_hash)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      img.id,
      img.r2Key,
      img.playbackR2Key ?? null,
      img.originalName,
      img.contentType,
      img.sizeBytes,
      img.width,
      img.height,
      img.uploadedBy,
      img.takenAt,
      img.camera,
      img.createdAt,
      img.createdAt,
      img.contentHash,
    )
    .run();
}

export async function getImage(db: D1Database, id: string): Promise<ApiImage | null> {
  const row = await db
    .prepare(`SELECT * FROM images WHERE id = ? AND deleted_at IS NULL`)
    .bind(id)
    .first<ImageRow>();
  return row ? rowToImage(row) : null;
}

export async function listImages(
  db: D1Database,
  opts: {
    filter: ImageFilter;
    cursor: string | null;
    limit: number;
    /** Restrict to photos uploaded by this display name. */
    uploader?: string | null;
  },
): Promise<Paginated<ApiImage>> {
  const after = opts.cursor ? decodeCursor(opts.cursor) : null;
  const join =
    opts.filter === "untagged" ? `LEFT JOIN image_collections ic ON ic.image_id = i.id` : "";
  const where: string[] = [`i.deleted_at IS NULL`];
  const binds: unknown[] = [];
  if (opts.filter === "untagged") where.push(`ic.image_id IS NULL`);
  if (opts.uploader) {
    where.push(`i.uploaded_by = ?`);
    binds.push(opts.uploader);
  }
  if (after) {
    if (after.t === null) {
      where.push(`i.taken_at IS NULL AND (
        i.original_name COLLATE NOCASE > ? OR
        (i.original_name COLLATE NOCASE = ? AND i.id > ?)
      )`);
      binds.push(after.n, after.n, after.i);
    } else {
      where.push(`(
        i.taken_at IS NULL OR i.taken_at < ? OR
        (i.taken_at = ? AND (
          i.original_name COLLATE NOCASE > ? OR
          (i.original_name COLLATE NOCASE = ? AND i.id > ?)
        ))
      )`);
      binds.push(after.t, after.t, after.n, after.n, after.i);
    }
  }
  binds.push(opts.limit + 1);

  const sql = `SELECT i.* FROM images i ${join}
     WHERE ${where.join(" AND ")}
     ORDER BY (i.taken_at IS NULL) ASC, i.taken_at DESC,
       i.original_name COLLATE NOCASE ASC, i.id ASC
     LIMIT ?`;
  const { results } = await db.prepare(sql).bind(...binds).all<ImageRow>();
  return paginate(results, opts.limit);
}

function paginate(rows: ImageRow[], limit: number): Paginated<ApiImage> {
  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return {
    items: page.map(rowToImage),
    cursor: hasMore && last ? encodeCursor(last.taken_at, last.original_name, last.id) : null,
  };
}

export async function updateImageCaption(
  db: D1Database,
  id: string,
  caption: string | null,
  now: number,
): Promise<boolean> {
  const res = await db
    .prepare(`UPDATE images SET caption = ?, updated_at = ? WHERE id = ?`)
    .bind(caption, now, id)
    .run();
  return res.meta.changes > 0;
}

/** How long soft-deleted photos stay recoverable before the lazy purge. */
export const PURGE_AFTER_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Soft delete: marks the row and keeps both the R2 object and the junction
 * rows, so a restore brings memberships back too. Nothing is destroyed here.
 */
export async function softDeleteImage(
  db: D1Database,
  id: string,
  deletedBy: string | null,
  now: number,
): Promise<boolean> {
  const res = await db
    .prepare(
      `UPDATE images SET deleted_at = ?, deleted_by = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL`,
    )
    .bind(now, deletedBy, now, id)
    .run();
  return res.meta.changes > 0;
}

export async function restoreImage(db: D1Database, id: string, now: number): Promise<boolean> {
  const res = await db
    .prepare(
      `UPDATE images SET deleted_at = NULL, deleted_by = NULL, updated_at = ? WHERE id = ? AND deleted_at IS NOT NULL`,
    )
    .bind(now, id)
    .run();
  return res.meta.changes > 0;
}

export async function listDeletedImages(db: D1Database): Promise<ApiImage[]> {
  const { results } = await db
    .prepare(`SELECT * FROM images WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC LIMIT 500`)
    .all<ImageRow>();
  return results.map(rowToImage);
}

/**
 * Permanently removes photos whose recovery window has passed: R2 objects
 * first (one bulk call), then the rows (junction rows cascade). Called
 * opportunistically via waitUntil; the only hard-delete path in the app.
 */
export async function purgeExpiredDeletions(db: D1Database, bucket: R2Bucket, now: number): Promise<number> {
  const cutoff = now - PURGE_AFTER_MS;
  const { results } = await db
    .prepare(
      `SELECT id, r2_key, playback_r2_key, content_type FROM images
       WHERE deleted_at IS NOT NULL AND deleted_at < ? LIMIT 50`,
    )
    .bind(cutoff)
    .all<{ id: string; r2_key: string; playback_r2_key: string | null; content_type: string }>();
  if (results.length === 0) return 0;
  const keys = results.flatMap((r) => {
    const owned = [r.r2_key];
    if (r.playback_r2_key) owned.push(r.playback_r2_key);
    if (r.content_type.startsWith("image/")) {
      owned.push(variantR2Key(r.r2_key, "thumb"), variantR2Key(r.r2_key, "full"));
    }
    return owned;
  });
  await bucket.delete(keys);
  const placeholders = results.map(() => "?").join(", ");
  await db
    .prepare(`DELETE FROM images WHERE id IN (${placeholders})`)
    .bind(...results.map((r) => r.id))
    .run();
  return results.length;
}

export async function getImageMemberships(
  db: D1Database,
  imageId: string,
): Promise<ApiImageMembership[]> {
  const { results } = await db
    .prepare(
      `SELECT ic.collection_id, c.name, c.slug, ic.added_by, ic.added_at
       FROM image_collections ic
       JOIN collections c ON c.id = ic.collection_id
       WHERE ic.image_id = ?
       ORDER BY c.sort_order ASC, c.name ASC`,
    )
    .bind(imageId)
    .all<{
      collection_id: string;
      name: string;
      slug: string;
      added_by: string | null;
      added_at: number;
    }>();
  return results.map((r) => ({
    collectionId: r.collection_id,
    name: r.name,
    slug: r.slug,
    addedBy: r.added_by,
    addedAt: r.added_at,
  }));
}

/* ---------------------------------- shares ------------------------------ */

export interface ShareRow {
  id: string;
  image_id: string;
  token: string;
  expires_at: number | null;
  created_at: number;
  created_by: string | null;
}

export function rowToShare(row: ShareRow): ApiShare {
  return {
    id: row.id,
    imageId: row.image_id,
    token: row.token,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
    createdBy: row.created_by,
  };
}

export async function createShare(
  db: D1Database,
  id: string,
  imageIds: string[],
  token: string,
  expiresAt: number | null,
  now: number,
  createdBy: string | null,
): Promise<void> {
  if (imageIds.length === 0) throw new Error("createShare requires at least one image");
  await db
    .prepare(
      `INSERT INTO shares (id, image_id, token, expires_at, created_at, created_by)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .bind(id, imageIds[0], token, expiresAt, now, createdBy)
    .run();
  await db.batch(
    imageIds.map((imageId) =>
      db
        .prepare(
          `INSERT OR IGNORE INTO share_images (share_id, image_id, added_at)
           VALUES (?, ?, ?)`,
        )
        .bind(id, imageId, now),
    ),
  );
}

export interface ShareListItem {
  id: string;
  token: string;
  expires_at: number | null;
  created_at: number;
  created_by: string | null;
  image_count: number;
  images: Array<{
    id: string;
    mediaKey: string;
    playbackKey: string | null;
    contentType: string;
    originalName: string;
  }>;
}

export async function listShares(db: D1Database): Promise<ShareListItem[]> {
  const { results } = await db
    .prepare(
      `SELECT s.id, s.token, s.expires_at, s.created_at, s.created_by,
        (SELECT COUNT(*) FROM share_images si WHERE si.share_id = s.id) AS image_count
       FROM shares s ORDER BY created_at DESC`,
    )
    .all<{
      id: string;
      token: string;
      expires_at: number | null;
      created_at: number;
      created_by: string | null;
      image_count: number;
    }>();

  const shares: ShareListItem[] = [];
  for (const s of results) {
    const { results: imgs } = await db
      .prepare(
        `SELECT i.id, i.r2_key, i.playback_r2_key, i.content_type, i.original_name
         FROM share_images si
         JOIN images i ON i.id = si.image_id
         WHERE si.share_id = ?
         ORDER BY si.added_at ASC`,
      )
      .bind(s.id)
      .all<{
        id: string;
        r2_key: string;
        playback_r2_key: string | null;
        content_type: string;
        original_name: string;
      }>();
    shares.push({
      id: s.id,
      token: s.token,
      expires_at: s.expires_at,
      created_at: s.created_at,
      created_by: s.created_by,
      image_count: s.image_count,
      images: imgs.map((i) => ({
        id: i.id,
        mediaKey: i.r2_key,
        playbackKey: i.playback_r2_key,
        contentType: i.content_type,
        originalName: i.original_name,
      })),
    });
  }
  return shares;
}

export interface ShareWithImages {
  id: string;
  image_id: string;
  token: string;
  expires_at: number | null;
  created_at: number;
  created_by: string | null;
  images: Array<{
    id: string;
    r2_key: string;
    playback_r2_key: string | null;
    content_type: string;
    original_name: string;
  }>;
}

export async function getShareByToken(
  db: D1Database,
  token: string,
): Promise<ShareWithImages | null> {
  const share = await db
    .prepare(
      `SELECT s.id, s.image_id, s.token, s.expires_at, s.created_at, s.created_by
       FROM shares s
       WHERE s.token = ? AND (s.expires_at IS NULL OR s.expires_at > ?)`,
    )
    .bind(token, Date.now())
    .first<{
      id: string;
      image_id: string;
      token: string;
      expires_at: number | null;
      created_at: number;
      created_by: string | null;
    }>();
  if (!share) return null;

  const { results } = await db
    .prepare(
      `SELECT i.id, i.r2_key, i.playback_r2_key, i.content_type, i.original_name
       FROM share_images si
       JOIN images i ON i.id = si.image_id
       WHERE si.share_id = ? AND i.deleted_at IS NULL
       ORDER BY si.added_at ASC`,
    )
    .bind(share.id)
    .all<{
      id: string;
      r2_key: string;
      playback_r2_key: string | null;
      content_type: string;
      original_name: string;
    }>();

  return { ...share, images: results };
}

export async function getShareById(db: D1Database, id: string): Promise<ApiShare | null> {
  const row = await db
    .prepare(`SELECT * FROM shares WHERE id = ?`)
    .bind(id)
    .first<ShareRow>();
  return row ? rowToShare(row) : null;
}

export async function deleteShare(db: D1Database, id: string): Promise<boolean> {
  const res = await db
    .prepare(`DELETE FROM shares WHERE id = ?`)
    .bind(id)
    .run();
  return res.meta.changes > 0;
}

/* ----------------------------- share access logs ----------------------------- */

export interface ShareAccessLog {
  id: string;
  shareId: string;
  visitorName: string;
  visitorNote: string | null;
  ipAddr: string;
  userAgent: string | null;
  accessedAt: number;
}

export async function insertShareAccessLog(
  db: D1Database,
  shareId: string,
  visitorName: string,
  visitorNote: string | null,
  ipAddr: string,
  userAgent: string | null,
  accessedAt: number,
): Promise<void> {
  const id = crypto.randomUUID();
  await db
    .prepare(
      `INSERT INTO share_access_logs (id, share_id, visitor_name, visitor_note, ip_addr, user_agent, accessed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(id, shareId, visitorName, visitorNote, ipAddr, userAgent, accessedAt)
    .run();
}

export async function listShareAccessLogs(
  db: D1Database,
  shareId: string,
): Promise<ShareAccessLog[]> {
  const { results } = await db
    .prepare(
      `SELECT id, share_id, visitor_name, visitor_note, ip_addr, user_agent, accessed_at
       FROM share_access_logs
       WHERE share_id = ?
       ORDER BY accessed_at DESC`,
    )
    .bind(shareId)
    .all<{
      id: string;
      share_id: string;
      visitor_name: string;
      visitor_note: string | null;
      ip_addr: string;
      user_agent: string | null;
      accessed_at: number;
    }>();
  return results.map((r) => ({
    id: r.id,
    shareId: r.share_id,
    visitorName: r.visitor_name,
    visitorNote: r.visitor_note,
    ipAddr: r.ip_addr,
    userAgent: r.user_agent,
    accessedAt: r.accessed_at,
  }));
}

export async function countShareAccessLogs(
  db: D1Database,
  shareId: string,
): Promise<number> {
  const row = await db
    .prepare(`SELECT COUNT(*) AS n FROM share_access_logs WHERE share_id = ?`)
    .bind(shareId)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

/* ------------------------------ collections ----------------------------- */

const COLLECTION_LIST_SQL = `
  SELECT c.*,
    (SELECT COUNT(*) FROM image_collections ic
     JOIN images i ON i.id = ic.image_id AND i.deleted_at IS NULL
     WHERE ic.collection_id = c.id) AS member_count,
    COALESCE(
      (SELECT c.cover_image_id FROM images ci
       WHERE ci.id = c.cover_image_id AND ci.deleted_at IS NULL),
      (SELECT ic.image_id FROM image_collections ic
       JOIN images i ON i.id = ic.image_id AND i.deleted_at IS NULL
       WHERE ic.collection_id = c.id
       ORDER BY ic.added_at DESC LIMIT 1)
    ) AS effective_cover_id
  FROM collections c`;

async function attachCovers(
  db: D1Database,
  rows: CollectionListRow[],
): Promise<ApiCollection[]> {
  const coverIds = [...new Set(rows.map((r) => r.effective_cover_id).filter((x): x is string => !!x))];
  const covers = new Map<string, ApiImage>();
  if (coverIds.length > 0) {
    const placeholders = coverIds.map(() => "?").join(", ");
    const { results } = await db
      .prepare(`SELECT * FROM images WHERE id IN (${placeholders})`)
      .bind(...coverIds)
      .all<ImageRow>();
    for (const row of results) covers.set(row.id, rowToImage(row));
  }
  const collections = rows.map((r) =>
    rowToCollection(r, r.effective_cover_id ? (covers.get(r.effective_cover_id) ?? null) : null),
  );
  const videoCollectionIds = collections
    .filter((collection) => collection.cover?.contentType.startsWith("video/"))
    .map((collection) => collection.id);
  if (videoCollectionIds.length > 0) {
    const placeholders = videoCollectionIds.map(() => "?").join(", ");
    const { results } = await db
      .prepare(
        `SELECT * FROM (
           SELECT i.*, ic.collection_id,
             ROW_NUMBER() OVER (PARTITION BY ic.collection_id ORDER BY i.created_at DESC, i.id) AS preview_order
           FROM image_collections ic
           JOIN images i ON i.id = ic.image_id
           WHERE ic.collection_id IN (${placeholders})
             AND i.deleted_at IS NULL AND i.content_type LIKE 'video/%'
         ) WHERE preview_order <= 3
         ORDER BY collection_id, preview_order`,
      )
      .bind(...videoCollectionIds)
      .all<CollectionPreviewImageRow>();
    const previews = new Map<string, ApiImage[]>();
    for (const row of results) {
      const items = previews.get(row.collection_id) ?? [];
      items.push(rowToImage(row));
      previews.set(row.collection_id, items);
    }
    for (const collection of collections) {
      collection.previewImages = previews.get(collection.id) ?? [];
    }
  }
  return collections;
}

export async function listCollections(db: D1Database): Promise<ApiCollection[]> {
  const { results } = await db
    .prepare(`${COLLECTION_LIST_SQL} ORDER BY c.sort_order ASC, c.created_at DESC`)
    .all<CollectionListRow>();
  return attachCovers(db, results);
}

export async function getCollection(db: D1Database, id: string): Promise<ApiCollection | null> {
  const row = await db
    .prepare(`${COLLECTION_LIST_SQL} WHERE c.id = ?`)
    .bind(id)
    .first<CollectionListRow>();
  if (!row) return null;
  const [collection] = await attachCovers(db, [row]);
  return collection;
}

export async function getCollectionBySlug(db: D1Database, slug: string): Promise<boolean> {
  const row = await db
    .prepare(`SELECT 1 AS one FROM collections WHERE slug = ?`)
    .bind(slug)
    .first<{ one: number }>();
  return row !== null;
}

export interface NewCollection {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  createdBy: string | null;
  createdAt: number;
}

export async function insertCollection(db: D1Database, c: NewCollection): Promise<void> {
  await db
    .prepare(
      `INSERT INTO collections (id, name, slug, description, cover_image_id, sort_order, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, NULL, 0, ?, ?, ?)`,
    )
    .bind(c.id, c.name, c.slug, c.description, c.createdBy, c.createdAt, c.createdAt)
    .run();
}

export interface CollectionPatch {
  name?: string;
  description?: string | null;
  coverImageId?: string | null;
  sortOrder?: number;
}

export async function updateCollection(
  db: D1Database,
  id: string,
  patch: CollectionPatch,
  now: number,
): Promise<boolean> {
  const sets: string[] = ["updated_at = ?"];
  const binds: unknown[] = [now];
  if (patch.name !== undefined) {
    sets.push("name = ?");
    binds.push(patch.name);
  }
  if (patch.description !== undefined) {
    sets.push("description = ?");
    binds.push(patch.description);
  }
  if (patch.coverImageId !== undefined) {
    sets.push("cover_image_id = ?");
    binds.push(patch.coverImageId);
  }
  if (patch.sortOrder !== undefined) {
    sets.push("sort_order = ?");
    binds.push(patch.sortOrder);
  }
  binds.push(id);
  const res = await db
    .prepare(`UPDATE collections SET ${sets.join(", ")} WHERE id = ?`)
    .bind(...binds)
    .run();
  return res.meta.changes > 0;
}

/** Deletes the collection; images survive, membership rows cascade away. */
export async function deleteCollection(db: D1Database, id: string): Promise<boolean> {
  const res = await db.prepare(`DELETE FROM collections WHERE id = ?`).bind(id).run();
  return res.meta.changes > 0;
}

export async function listCollectionImages(
  db: D1Database,
  collectionId: string,
  opts: { cursor: string | null; limit: number },
): Promise<Paginated<ApiImage>> {
  const after = opts.cursor ? decodeCursor(opts.cursor) : null;
  const binds: unknown[] = [collectionId];
  let cursorWhere = "";
  if (after?.t === null) {
    cursorWhere = `AND i.taken_at IS NULL AND (
      i.original_name COLLATE NOCASE > ? OR
      (i.original_name COLLATE NOCASE = ? AND i.id > ?)
    )`;
    binds.push(after.n, after.n, after.i);
  } else if (after) {
    cursorWhere = `AND (
      i.taken_at IS NULL OR i.taken_at < ? OR
      (i.taken_at = ? AND (
        i.original_name COLLATE NOCASE > ? OR
        (i.original_name COLLATE NOCASE = ? AND i.id > ?)
      ))
    )`;
    binds.push(after.t, after.t, after.n, after.n, after.i);
  }
  binds.push(opts.limit + 1);
  const sql = `SELECT i.* FROM images i
     JOIN image_collections ic ON ic.image_id = i.id
     WHERE ic.collection_id = ? AND i.deleted_at IS NULL ${cursorWhere}
     ORDER BY (i.taken_at IS NULL) ASC, i.taken_at DESC,
       i.original_name COLLATE NOCASE ASC, i.id ASC
     LIMIT ?`;
  const stmt = db.prepare(sql).bind(...binds);
  const { results } = await stmt.all<ImageRow>();
  return paginate(results, opts.limit);
}

/** Adds images to a collection, idempotently. Returns how many rows were new. */
export async function addImagesToCollection(
  db: D1Database,
  collectionId: string,
  imageIds: string[],
  addedBy: string | null,
  now: number,
): Promise<number> {
  if (imageIds.length === 0) return 0;
  const stmt = db.prepare(
    `INSERT OR IGNORE INTO image_collections (image_id, collection_id, added_by, added_at)
     SELECT id, ?, ?, ? FROM images WHERE id = ?`,
  );
  const results = await db.batch(
    imageIds.map((imageId) => stmt.bind(collectionId, addedBy, now, imageId)),
  );
  return results.reduce((sum, r) => sum + r.meta.changes, 0);
}

export async function removeImageFromCollection(
  db: D1Database,
  collectionId: string,
  imageId: string,
): Promise<boolean> {
  const res = await db
    .prepare(`DELETE FROM image_collections WHERE collection_id = ? AND image_id = ?`)
    .bind(collectionId, imageId)
    .run();
  return res.meta.changes > 0;
}

/* ----------------------------- login throttle ---------------------------- */

export const THROTTLE_WINDOW_MS = 5 * 60 * 1000;
export const THROTTLE_MAX_FAILURES = 10;

/**
 * Returns true when the IP has exceeded the failure budget inside the window.
 * Opportunistically prunes rows older than the window to keep the table small.
 */
export async function isThrottled(db: D1Database, ip: string, now: number): Promise<boolean> {
  const windowStart = now - THROTTLE_WINDOW_MS;
  await db.prepare(`DELETE FROM login_attempts WHERE attempted_at < ?`).bind(windowStart).run();
  const row = await db
    .prepare(`SELECT COUNT(*) AS n FROM login_attempts WHERE ip = ? AND attempted_at >= ?`)
    .bind(ip, windowStart)
    .first<{ n: number }>();
  return (row?.n ?? 0) >= THROTTLE_MAX_FAILURES;
}

export async function recordLoginFailure(db: D1Database, ip: string, now: number): Promise<void> {
  await db
    .prepare(`INSERT INTO login_attempts (ip, attempted_at) VALUES (?, ?)`)
    .bind(ip, now)
    .run();
}

export async function clearLoginFailures(db: D1Database, ip: string): Promise<void> {
  await db.prepare(`DELETE FROM login_attempts WHERE ip = ?`).bind(ip).run();
}
