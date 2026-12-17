import type { Ctx, Router } from "../router";
import { error, json, noContent, readJson } from "../lib/json";
import {
  ALLOWED_IMAGE_TYPES,
  MAX_UPLOAD_BYTES,
  MAX_VARIANT_BYTES,
  generateR2Key,
  sanitizeOriginalName,
  variantR2Key,
  type MediaVariant,
} from "../lib/r2";
import { extractDimensions, sniffImageType } from "../lib/imageMeta";
import { EXIF_SCAN_BYTES, parseExif } from "../lib/exif";
import {
  clampLimit,
  getImage,
  getImageMemberships,
  insertImage,
  listDeletedImages,
  listImages,
  purgeExpiredDeletions,
  restoreImage,
  softDeleteImage,
  updateImageCaption,
} from "../db/queries";
import type { ApiImageDetail, ImageFilter } from "../../shared/types";

export function registerImageRoutes(router: Router): void {
  router.post("/api/images", upload);
  router.post("/api/images/import", importMedia);
  router.get("/api/images/by-hash/:hash", byHash);
  router.post("/api/images/:id/video-thumbnail", cacheVideoThumbnail);
  router.put("/api/images/:id/variants/:variant", putVariant);
  router.get("/api/images", list);
  // Registered before :id so the literal path wins the match.
  router.get("/api/images/deleted", deletedList);
  router.get("/api/images/:id", detail);
  router.patch("/api/images/:id", patch);
  router.delete("/api/images/:id", remove);
  router.post("/api/images/:id/restore", restore);
}

/** Store a browser-generated video frame in R2 and its cache metadata in D1. */
async function cacheVideoThumbnail(ctx: Ctx): Promise<Response> {
  const image = await ctx.env.DB.prepare(
    "SELECT content_type, uploaded_by FROM images WHERE id = ? AND deleted_at IS NULL",
  )
    .bind(ctx.params.id)
    .first<{ content_type: string; uploaded_by: string | null }>();
  if (!image || !image.content_type.startsWith("video/")) return error("Video not found", 404);

  // Attribution-level gate: only the uploader may replace a thumbnail.
  if (ctx.displayName && image.uploaded_by && ctx.displayName !== image.uploaded_by) {
    return error("Not the uploader of this video", 403);
  }

  const contentType = (ctx.req.headers.get("Content-Type") ?? "").split(";")[0].trim().toLowerCase();
  if (contentType !== "image/jpeg") return error("Thumbnail must be a JPEG", 415);
  const declaredSize = Number(ctx.req.headers.get("Content-Length"));
  if (!Number.isFinite(declaredSize) || declaredSize < 4 || declaredSize > 500_000) {
    return error("Thumbnail must be between 4 bytes and 500 KB", 413);
  }
  const bytes = new Uint8Array(await ctx.req.arrayBuffer());
  if (bytes.byteLength !== declaredSize || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) {
    return error("Invalid JPEG thumbnail", 400);
  }

  const thumbnailKey = `video-thumbnails/${ctx.params.id}.jpg`;
  const now = Date.now();
  await ctx.env.BUCKET.put(thumbnailKey, bytes, {
    httpMetadata: { contentType: "image/jpeg", cacheControl: "private, max-age=31536000, immutable" },
  });
  await ctx.env.DB.prepare(
    `INSERT INTO video_thumbnails (image_id, r2_key, content_type, size_bytes, created_at)
     VALUES (?, ?, 'image/jpeg', ?, ?)
     ON CONFLICT(image_id) DO UPDATE SET
       r2_key = excluded.r2_key,
       content_type = excluded.content_type,
       size_bytes = excluded.size_bytes,
       created_at = excluded.created_at`,
  )
    .bind(ctx.params.id, thumbnailKey, bytes.byteLength, now)
    .run();

  return json({ ok: true });
}

/**
 * PUT /api/images/:id/variants/:variant — store a pre-generated JPEG variant
 * (thumb 480w or full 1600w). Generated on the uploader's device so the Worker
 * never resizes images on the Free plan's 10 ms CPU budget.
 */
async function putVariant(ctx: Ctx): Promise<Response> {
  const variant = ctx.params.variant;
  if (variant !== "thumb" && variant !== "full") {
    return error("Unknown variant; use thumb or full", 400);
  }

  const image = await ctx.env.DB.prepare(
    "SELECT r2_key, content_type, uploaded_by FROM images WHERE id = ? AND deleted_at IS NULL",
  )
    .bind(ctx.params.id)
    .first<{ r2_key: string; content_type: string; uploaded_by: string | null }>();
  if (!image || !image.content_type.startsWith("image/")) return error("Image not found", 404);

  // Attribution-level gate: only the uploader may add variants.
  if (ctx.displayName && image.uploaded_by && ctx.displayName !== image.uploaded_by) {
    return error("Not the uploader of this photo", 403);
  }

  const contentType = (ctx.req.headers.get("Content-Type") ?? "").split(";")[0].trim().toLowerCase();
  if (contentType !== "image/jpeg") return error("Variant must be a JPEG", 415);
  const declaredSize = Number(ctx.req.headers.get("Content-Length"));
  if (!Number.isFinite(declaredSize) || declaredSize < 4 || declaredSize > MAX_VARIANT_BYTES) {
    return error("Variant must be between 4 bytes and 2 MB", 413);
  }
  const bytes = new Uint8Array(await ctx.req.arrayBuffer());
  if (bytes.byteLength !== declaredSize || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) {
    return error("Invalid JPEG variant", 400);
  }

  await ctx.env.BUCKET.put(variantR2Key(image.r2_key, variant as MediaVariant), bytes, {
    httpMetadata: {
      contentType: "image/jpeg",
      cacheControl: "public, max-age=31536000, immutable",
    },
  });
  return json({ ok: true, variant });
}

/**
 * POST /api/images/import — server-side import for files already in R2.
 *
 * Used by external import tooling so all D1 writes flow through the Worker (single
 * write path, shared validation). The caller uploads the object to R2 directly
 * (S3 multipart, needed for files above the Worker's 100 MB body cap), then
 * calls this endpoint to insert the D1 metadata row. R2 object existence is
 * verified via HEAD before the D1 insert; on D1 failure the caller must delete
 * the orphaned R2 object.
 */
async function importMedia(ctx: Ctx): Promise<Response> {
  if (!ctx.displayName) {
    return error("Set a display name before importing", 400);
  }

  const body = await readJson<{
    id?: string;
    r2_key?: string;
    playback_r2_key?: string | null;
    original_name?: string;
    content_type?: string;
    size_bytes?: number;
    width?: number | null;
    height?: number | null;
    taken_at?: number | null;
    camera?: string | null;
    created_at?: number;
    content_hash?: string | null;
  }>(ctx.req);

  if (!body || !body.r2_key || !body.content_type || !Number.isFinite(body.size_bytes)) {
    return error("r2_key, content_type, and size_bytes are required", 400);
  }

  const id = body.id ?? crypto.randomUUID();
  const now = body.created_at ?? Date.now();

  // Content-addressable dedup: skip if this hash already exists.
  if (body.content_hash) {
    const existing = await ctx.env.DB.prepare(
      "SELECT id, r2_key FROM images WHERE content_hash = ? AND deleted_at IS NULL LIMIT 1",
    )
      .bind(body.content_hash)
      .first<{ id: string; r2_key: string }>();
    if (existing) {
      return json({ id: existing.id, r2_key: existing.r2_key, duplicate: true }, 200);
    }
  }

  // Verify the R2 original exists before inserting metadata.
  const original = await ctx.env.BUCKET.head(body.r2_key);
  if (!original) return error("R2 original not found", 404);

  if (body.playback_r2_key) {
    const playback = await ctx.env.BUCKET.head(body.playback_r2_key);
    if (!playback) return error("R2 playback rendition not found", 404);
  }

  const contentType = body.content_type.split(";")[0].trim().toLowerCase();

  await insertImage(ctx.env.DB, {
    id,
    r2Key: body.r2_key,
    playbackR2Key: body.playback_r2_key ?? null,
    originalName: body.original_name ?? `import.${contentType.split("/")[1] ?? "bin"}`,
    contentType,
    sizeBytes: body.size_bytes as number,
    width: body.width ?? null,
    height: body.height ?? null,
    uploadedBy: ctx.displayName,
    takenAt: body.taken_at ?? null,
    camera: body.camera ?? null,
    createdAt: now,
    contentHash: body.content_hash ?? null,
  });

  const image = await getImage(ctx.env.DB, id);
  return json(image, 201);
}

/** GET /api/images/by-hash/:hash — returns existing media if hash matches, else 404. */
async function byHash(ctx: Ctx): Promise<Response> {
  const hash = ctx.params.hash;
  if (!hash) return error("Hash is required", 400);

  const existing = await ctx.env.DB.prepare(
    "SELECT id, r2_key, content_type, size_bytes, created_at FROM images WHERE content_hash = ? AND deleted_at IS NULL LIMIT 1",
  )
    .bind(hash)
    .first<{ id: string; r2_key: string; content_type: string; size_bytes: number; created_at: number }>();

  if (!existing) return error("Not found", 404);
  return json({ ...existing, duplicate: true }, 200);
}

/**
 * POST /api/images — one image per request, raw streamed body.
 * The body streams straight into R2 (never buffered into Worker memory);
 * magic bytes are then range-read back for content verification, and
 * dimensions come from the free Images `.info()` call.
 */
async function upload(ctx: Ctx): Promise<Response> {
  // Attribution must never be blank on writes (PRD section 6).
  if (!ctx.displayName) {
    return error("Set a display name before uploading", 400);
  }

  const contentType = (ctx.req.headers.get("Content-Type") ?? "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  if (!ALLOWED_IMAGE_TYPES[contentType]) {
    return error("Only JPEG, PNG, GIF, WebP, or AVIF images can be uploaded", 415);
  }

  const declaredSize = Number.parseInt(ctx.req.headers.get("Content-Length") ?? "", 10);
  if (!Number.isFinite(declaredSize) || declaredSize <= 0) {
    return error("Missing upload size", 411);
  }
  if (declaredSize > MAX_UPLOAD_BYTES) {
    return error("Image exceeds the 50 MB upload limit", 413);
  }
  if (!ctx.req.body) return error("Empty upload body", 400);

  const id = crypto.randomUUID();
  const key = generateR2Key(id, contentType);
  const originalName = sanitizeOriginalName(
    ctx.req.headers.get("X-Original-Name"),
    `image.${ALLOWED_IMAGE_TYPES[contentType]}`,
  );

  const stored = await ctx.env.BUCKET.put(key, ctx.req.body, {
    httpMetadata: { contentType },
  });
  if (!stored) {
    return error("Upload failed, please retry", 500);
  }

  // Verify the payload really is the declared image type via magic bytes.
  const head = await ctx.env.BUCKET.get(key, { range: { offset: 0, length: 32 } });
  const headBytes = head ? new Uint8Array(await head.arrayBuffer()) : new Uint8Array(0);
  const sniffed = sniffImageType(headBytes);
  if (sniffed !== contentType) {
    await ctx.env.BUCKET.delete(key);
    return error("File content does not match a supported image format", 415);
  }

  const dims = await extractDimensions(ctx.env, key);

  // Index capture metadata from the EXIF header (the R2 original keeps the
  // full metadata regardless).
  let exif = { takenAt: null as number | null, camera: null as string | null };
  if (contentType === "image/jpeg") {
    const head2 = await ctx.env.BUCKET.get(key, {
      range: { offset: 0, length: Math.min(EXIF_SCAN_BYTES, stored.size) },
    });
    if (head2) exif = parseExif(new Uint8Array(await head2.arrayBuffer()));
  }

  const now = Date.now();
  const lastModified = ctx.req.headers.get("X-Last-Modified");
  const lastModifiedMs = lastModified ? Number.parseInt(lastModified, 10) : NaN;

  await insertImage(ctx.env.DB, {
    id,
    r2Key: key,
    originalName,
    contentType,
    sizeBytes: stored.size,
    width: dims?.width ?? null,
    height: dims?.height ?? null,
    uploadedBy: ctx.displayName,
    takenAt: exif.takenAt ?? (Number.isFinite(lastModifiedMs) ? lastModifiedMs : now),
    camera: exif.camera,
    createdAt: now,
    contentHash: null,
  });

  const image = await getImage(ctx.env.DB, id);
  return json(image, 201);
}

/** GET /api/images?filter=all|untagged&cursor=&limit= */
async function list(ctx: Ctx): Promise<Response> {
  const filterRaw = ctx.url.searchParams.get("filter") ?? "all";
  if (filterRaw !== "all" && filterRaw !== "untagged") {
    return error("filter must be 'all' or 'untagged'", 400);
  }
  const uploader = ctx.url.searchParams.get("uploader")?.trim().slice(0, 40) || null;
  const page = await listImages(ctx.env.DB, {
    filter: filterRaw as ImageFilter,
    cursor: ctx.url.searchParams.get("cursor"),
    limit: clampLimit(ctx.url.searchParams.get("limit")),
    uploader,
  });
  return json(page);
}

/** GET /api/images/:id — single image with its collection memberships. */
async function detail(ctx: Ctx): Promise<Response> {
  const image = await getImage(ctx.env.DB, ctx.params.id);
  if (!image) return error("Image not found", 404);
  const collections = await getImageMemberships(ctx.env.DB, image.id);
  const body: ApiImageDetail = { ...image, collections };
  return json(body);
}

/** PATCH /api/images/:id — update caption (doubles as alt text). */
async function patch(ctx: Ctx): Promise<Response> {
  const body = await readJson<{ caption?: unknown }>(ctx.req);
  if (!body || !("caption" in body)) return error("caption is required", 400);
  if (body.caption !== null && typeof body.caption !== "string") {
    return error("caption must be a string or null", 400);
  }
  const caption =
    typeof body.caption === "string" ? body.caption.trim().slice(0, 500) : null;
  const updated = await updateImageCaption(
    ctx.env.DB,
    ctx.params.id,
    caption && caption.length > 0 ? caption : null,
    Date.now(),
  );
  if (!updated) return error("Image not found", 404);
  return detail(ctx);
}

/**
 * DELETE /api/images/:id — soft delete. The photo moves to Recently deleted
 * (R2 object and collection memberships kept) and is only purged for real
 * 30 days later. There is deliberately no user-facing permanent delete.
 */
async function remove(ctx: Ctx): Promise<Response> {
  const marked = await softDeleteImage(ctx.env.DB, ctx.params.id, ctx.displayName, Date.now());
  if (!marked) return error("Image not found", 404);
  return noContent();
}

/** POST /api/images/:id/restore — bring a photo back from Recently deleted. */
async function restore(ctx: Ctx): Promise<Response> {
  const restored = await restoreImage(ctx.env.DB, ctx.params.id, Date.now());
  if (!restored) return error("Image is not in Recently deleted", 404);
  return json(await getImage(ctx.env.DB, ctx.params.id));
}

/** GET /api/images/deleted — Recently deleted, newest first. */
async function deletedList(ctx: Ctx): Promise<Response> {
  // Opportunistic purge of items past the recovery window; off the hot path.
  ctx.exec.waitUntil(purgeExpiredDeletions(ctx.env.DB, ctx.env.BUCKET, Date.now()));
  return json(await listDeletedImages(ctx.env.DB));
}
