import type { Ctx, Router } from "../router";
import { error, json } from "../lib/json";
import { insertImage, purgeExpiredDeletions } from "../db/queries";
import { extractDimensions, sniffImageType } from "../lib/imageMeta";
import { parseExif, EXIF_SCAN_BYTES } from "../lib/exif";
import { isPhotoVariantKey } from "../lib/r2";
import type { ApiStats, ApiStorageScan } from "../../shared/types";

export function registerStatsRoutes(router: Router): void {
  router.get("/api/stats", stats);
  router.get("/api/updates", updates);
  router.post("/api/storage/scan", scan);
}

/**
 * GET /api/updates?since=<epoch ms> — how many photos other people added
 * after the caller's last visit, plus the newest photo timestamp overall
 * (the client stores that as its next watermark). The caller's own uploads
 * are excluded via the X-Gallery-User display name; a soft label is fine
 * here because this is presentation, not authorization.
 */
async function updates(ctx: Ctx): Promise<Response> {
  const since = Number.parseInt(ctx.url.searchParams.get("since") ?? "", 10);
  if (!Number.isFinite(since) || since < 0) {
    return error("since must be an epoch-milliseconds timestamp", 400);
  }
  const row = await ctx.env.DB.prepare(
    `SELECT
       (SELECT COUNT(*) FROM images
        WHERE deleted_at IS NULL AND created_at > ?1
          AND (uploaded_by IS NULL OR uploaded_by != ?2)) AS new_count,
       (SELECT MAX(created_at) FROM images WHERE deleted_at IS NULL) AS latest
     `,
  )
    .bind(since, ctx.displayName ?? "")
    .first<{ new_count: number; latest: number | null }>();

  return json({
    newCount: row?.new_count ?? 0,
    latestCreatedAt: row?.latest ?? null,
  });
}

/**
 * GET /api/stats — gallery totals for the footer: photos, videos, distinct
 * contributors, and indexed R2 storage used.
 */
async function stats(ctx: Ctx): Promise<Response> {
  // The footer loads once per visit: a good cadence for the lazy purge.
  ctx.exec.waitUntil(purgeExpiredDeletions(ctx.env.DB, ctx.env.BUCKET, Date.now()));
  const row = await ctx.env.DB.prepare(
    `SELECT
       (SELECT COUNT(*) FROM images
        WHERE deleted_at IS NULL AND content_type LIKE 'image/%') AS photo_count,
       (SELECT COUNT(*) FROM images
        WHERE deleted_at IS NULL AND content_type LIKE 'video/%') AS video_count,
       -- Soft-deleted media still occupies R2 until purged, so it counts.
       (SELECT COALESCE(SUM(size_bytes), 0) FROM images)
         + (SELECT COALESCE(SUM(size_bytes), 0) FROM video_thumbnails) AS bytes_used,
       (SELECT COUNT(*) FROM (
          SELECT uploaded_by AS name FROM images WHERE uploaded_by IS NOT NULL
          UNION
          SELECT created_by FROM collections WHERE created_by IS NOT NULL
          UNION
          SELECT added_by FROM image_collections WHERE added_by IS NOT NULL
       )) AS contributor_count`,
  ).first<{ photo_count: number; video_count: number; bytes_used: number; contributor_count: number }>();

  const body: ApiStats = {
    photoCount: row?.photo_count ?? 0,
    videoCount: row?.video_count ?? 0,
    contributorCount: row?.contributor_count ?? 0,
    bytesUsed: row?.bytes_used ?? 0,
  };
  return json(body);
}

const IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp", "image/avif"]);
const VIDEO_TYPES = new Set(["video/mp4", "video/webm", "video/quicktime", "video/x-m4v"]);

function inferContentType(key: string, header: string | undefined): string | null {
  const h = (header ?? "").split(";")[0].trim().toLowerCase();
  if (IMAGE_TYPES.has(h) || VIDEO_TYPES.has(h)) return h;
  const lower = key.toLowerCase();
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".gif")) return "image/gif";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".avif")) return "image/avif";
  if (lower.endsWith(".mp4")) return "video/mp4";
  if (lower.endsWith(".webm")) return "video/webm";
  if (lower.endsWith(".mov")) return "video/quicktime";
  if (lower.endsWith(".m4v")) return "video/x-m4v";
  return null;
}

/** Playback renditions follow `<name>.playback.<ext>` (or legacy `_playback.`). */
function playbackOriginalKey(key: string): string | null {
  const m = /^(.*)\.playback(\.[a-z0-9]+)$/i.exec(key);
  if (m) return `${m[1]}${m[2]}`;
  const legacy = /^(.*)_playback(\.[a-z0-9]+)$/i.exec(key);
  if (legacy) return `${legacy[1]}${legacy[2]}`;
  return null;
}

function isPlaybackKey(key: string): boolean {
  return playbackOriginalKey(key) !== null;
}

function idFromKey(key: string): string {
  const base = key.split("/").pop() ?? key;
  const m = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.[a-z0-9]+$/i.exec(base);
  return m ? m[1].toLowerCase() : crypto.randomUUID();
}

function nameFromKey(key: string): string {
  const base = key.split("/").pop() ?? key;
  return base.slice(0, 200) || "media";
}

/**
 * POST /api/storage/scan?import=1 — compare R2 objects against D1 records.
 * Reports orphan blobs (in R2, no DB row) and missing blobs (DB row, no R2 object).
 * When import=1, orphan media objects are imported into D1 so they appear in the gallery.
 */
async function scan(ctx: Ctx): Promise<Response> {
  const shouldImport = ctx.url.searchParams.get("import") === "1";
  const r2Keys = new Set<string>();
  let cursor: string | undefined;
  do {
    const listed = await ctx.env.BUCKET.list({ cursor, limit: 1000 });
    for (const obj of listed.objects) r2Keys.add(obj.key);
    cursor = listed.truncated ? (listed.cursor as string | undefined) : undefined;
  } while (cursor);

  const imageRows = await ctx.env.DB
    .prepare("SELECT id, r2_key, playback_r2_key FROM images")
    .all<{ id: string; r2_key: string; playback_r2_key: string | null }>();
  const thumbRows = await ctx.env.DB.prepare("SELECT r2_key FROM video_thumbnails").all<{ r2_key: string }>();

  const dbKeys = new Set<string>();
  const imageKeys: string[] = [];
  const playbackByOriginal = new Map<string, string>();
  for (const r of imageRows.results) {
    dbKeys.add(r.r2_key);
    imageKeys.push(r.r2_key);
    if (r.playback_r2_key) {
      dbKeys.add(r.playback_r2_key);
      playbackByOriginal.set(r.r2_key, r.playback_r2_key);
    }
  }
  const thumbKeys: string[] = [];
  for (const r of thumbRows.results) {
    dbKeys.add(r.r2_key);
    thumbKeys.push(r.r2_key);
  }

  const orphanR2Keys: string[] = [];
  for (const k of r2Keys) {
    // Photo variants are derivatives owned by their original image row, not
    // standalone media; never report or import them as orphans.
    if (isPhotoVariantKey(k)) continue;
    if (!dbKeys.has(k)) orphanR2Keys.push(k);
  }

  const imported: string[] = [];
  const importedMedia: Array<{ id: string; r2Key: string; contentType: string }> = [];
  if (shouldImport) {
    for (const key of orphanR2Keys) {
      if (key.startsWith("video-thumbnails/")) continue;

      // Link playback renditions to their original image row instead of importing as media.
      const originalForPlayback = playbackOriginalKey(key);
      if (originalForPlayback) {
        let originalRow = await ctx.env.DB
          .prepare("SELECT id, r2_key, playback_r2_key FROM images WHERE r2_key = ? LIMIT 1")
          .bind(originalForPlayback)
          .first<{ id: string; r2_key: string; playback_r2_key: string | null }>();

        // Fallback: original may have a different extension (e.g. foo.mov -> foo.playback.mp4).
        if (!originalRow) {
          const base = key.replace(/\.playback\.[a-z0-9]+$/i, "").replace(/_playback\.[a-z0-9]+$/i, "");
          const { results } = await ctx.env.DB
            .prepare(
              "SELECT id, r2_key, playback_r2_key FROM images WHERE r2_key LIKE ? LIMIT 5",
            )
            .bind(`${base}.%`)
            .all<{ id: string; r2_key: string; playback_r2_key: string | null }>();
          originalRow =
            results.find((r) => !isPlaybackKey(r.r2_key) && r.r2_key !== key) ?? null;
        }

        if (originalRow && !originalRow.playback_r2_key) {
          await ctx.env.DB
            .prepare("UPDATE images SET playback_r2_key = ?, updated_at = ? WHERE id = ?")
            .bind(key, Date.now(), originalRow.id)
            .run();
          dbKeys.add(key);
          playbackByOriginal.set(originalRow.r2_key, key);
        } else if (originalRow?.playback_r2_key === key) {
          dbKeys.add(key);
        }
        continue;
      }

      const head = await ctx.env.BUCKET.head(key);
      if (!head || head.size === 0) continue;
      const contentType = inferContentType(key, head.httpMetadata?.contentType);
      if (!contentType) continue;

      // For images, verify magic bytes when possible.
      if (IMAGE_TYPES.has(contentType)) {
        const headBytesObj = await ctx.env.BUCKET.get(key, { range: { offset: 0, length: 32 } });
        const bytes = headBytesObj ? new Uint8Array(await headBytesObj.arrayBuffer()) : new Uint8Array(0);
        const sniffed = sniffImageType(bytes);
        if (sniffed && sniffed !== contentType) continue;
      }

      const id = idFromKey(key);
      // Skip if this id already exists (e.g. key format differs but same image row).
      const exists = await ctx.env.DB.prepare("SELECT 1 FROM images WHERE id = ? OR r2_key = ? LIMIT 1")
        .bind(id, key)
        .first();
      if (exists) continue;

      let width: number | null = null;
      let height: number | null = null;
      if (IMAGE_TYPES.has(contentType)) {
        const dims = await extractDimensions(ctx.env, key);
        width = dims?.width ?? null;
        height = dims?.height ?? null;
      }

      let takenAt: number | null = null;
      let camera: string | null = null;
      if (contentType === "image/jpeg") {
        const exifObj = await ctx.env.BUCKET.get(key, { range: { offset: 0, length: EXIF_SCAN_BYTES } });
        if (exifObj) {
          const exif = parseExif(new Uint8Array(await exifObj.arrayBuffer()));
          takenAt = exif.takenAt;
          camera = exif.camera;
        }
      }

      // If a playback rendition was uploaded before the original, link it.
      let playbackKey: string | null = null;
      if (VIDEO_TYPES.has(contentType)) {
        const base = key.replace(/\.[a-z0-9]+$/i, "");
        for (const ext of [".mp4", ".webm", ".mov", ".m4v"]) {
          const candidate = `${base}.playback${ext}`;
          if (r2Keys.has(candidate)) {
            playbackKey = candidate;
            break;
          }
        }
      }

      const now = Date.now();
      await insertImage(ctx.env.DB, {
        id,
        r2Key: key,
        playbackR2Key: playbackKey,
        originalName: nameFromKey(key),
        contentType,
        sizeBytes: head.size,
        width,
        height,
        uploadedBy: ctx.displayName ?? "storage-scan",
        takenAt,
        camera,
        createdAt: head.uploaded instanceof Date ? head.uploaded.getTime() : now,
        contentHash: null,
      });
      imported.push(key);
      importedMedia.push({ id, r2Key: key, contentType });
      dbKeys.add(key);
      imageKeys.push(key);
      if (playbackKey) {
        dbKeys.add(playbackKey);
        playbackByOriginal.set(key, playbackKey);
      }
    }
  }

  // Recompute missing after import (import doesn't create missing; harmless).
  const remainingOrphans = orphanR2Keys.filter((k) => !dbKeys.has(k));
  const missingImageKeys = imageKeys.filter((k) => !r2Keys.has(k));
  const missingThumbnailKeys = thumbKeys.filter((k) => !r2Keys.has(k));

  const body: ApiStorageScan = {
    scannedAt: Date.now(),
    d1Images: imageKeys.length,
    d1VideoThumbnails: thumbKeys.length,
    r2Objects: r2Keys.size,
    orphanR2Keys: remainingOrphans.slice(0, 100),
    orphanR2Count: remainingOrphans.length,
    missingImageKeys: missingImageKeys.slice(0, 100),
    missingImageCount: missingImageKeys.length,
    missingThumbnailKeys: missingThumbnailKeys.slice(0, 100),
    missingThumbnailCount: missingThumbnailKeys.length,
    importedKeys: imported.slice(0, 100),
    importedCount: imported.length,
    importedMedia: importedMedia.slice(0, 100),
  };
  return json(body);
}
