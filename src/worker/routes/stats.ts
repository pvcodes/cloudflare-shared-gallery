import type { Ctx, Router } from "../router";
import { error, json } from "../lib/json";
import { purgeExpiredDeletions } from "../db/queries";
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

/**
 * POST /api/storage/scan — compare R2 objects against D1 records and report
 * orphan blobs (in R2, no DB row) and missing blobs (DB row, no R2 object).
 * Read-only: it never deletes or mutates storage.
 */
async function scan(ctx: Ctx): Promise<Response> {
  const r2Keys = new Set<string>();
  let cursor: string | undefined;
  do {
    const listed = await ctx.env.BUCKET.list({ cursor, limit: 1000 });
    for (const obj of listed.objects) r2Keys.add(obj.key);
    cursor = listed.truncated ? (listed.cursor as string | undefined) : undefined;
  } while (cursor);

  const imageRows = await ctx.env.DB.prepare("SELECT r2_key FROM images").all<{ r2_key: string }>();
  const thumbRows = await ctx.env.DB.prepare("SELECT r2_key FROM video_thumbnails").all<{ r2_key: string }>();

  const dbKeys = new Set<string>();
  const imageKeys: string[] = [];
  for (const r of imageRows.results) {
    dbKeys.add(r.r2_key);
    imageKeys.push(r.r2_key);
  }
  const thumbKeys: string[] = [];
  for (const r of thumbRows.results) {
    dbKeys.add(r.r2_key);
    thumbKeys.push(r.r2_key);
  }

  const orphanR2Keys: string[] = [];
  for (const k of r2Keys) {
    if (!dbKeys.has(k)) orphanR2Keys.push(k);
  }
  const missingImageKeys = imageKeys.filter((k) => !r2Keys.has(k));
  const missingThumbnailKeys = thumbKeys.filter((k) => !r2Keys.has(k));

  const body: ApiStorageScan = {
    scannedAt: Date.now(),
    d1Images: imageKeys.length,
    d1VideoThumbnails: thumbKeys.length,
    r2Objects: r2Keys.size,
    orphanR2Keys: orphanR2Keys.slice(0, 100),
    orphanR2Count: orphanR2Keys.length,
    missingImageKeys: missingImageKeys.slice(0, 100),
    missingImageCount: missingImageKeys.length,
    missingThumbnailKeys: missingThumbnailKeys.slice(0, 100),
    missingThumbnailCount: missingThumbnailKeys.length,
  };
  return json(body);
}
