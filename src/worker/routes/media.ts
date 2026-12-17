import type { Ctx, Router } from "../router";
import { error } from "../lib/json";
import { variantR2Key, type MediaVariant } from "../lib/r2";

/**
 * Gated media byte serving.
 *
 *   GET /media/:key           — stream the original from R2 (including video ranges)
 *   GET /media/:key?v=thumb   — 480w JPEG variant  (grid tiles)
 *   GET /media/:key?v=full    — 1600w JPEG variant (lightbox)
 *
 * Variants are pre-generated at upload time (browser canvas or the CLI
 * uploader) and stored beside the original in R2. Serving them is a plain R2
 * stream cached in the Cache API with a long immutable TTL. We deliberately
 * do not transform on demand in the Worker: an Images binding transform
 * costs 68-266 ms of CPU on a 24 MP original, far over the Workers Free
 * 10 ms per-request limit, so bursts of uncached tiles failed with 1102.
 *
 * The cache check runs AFTER the session gate, and caching stays inside the
 * Worker on purpose: platform-level response caching would serve gated bytes
 * without running the Worker at all.
 *
 * Missing variants fall back to the original bytes (short-lived cache) so a
 * photo is still viewable if variant generation failed on the uploader.
 */

type VariantName = MediaVariant;

export function registerMediaRoutes(router: Router): void {
  router.get("/media/:key", serve);
}

async function serve(ctx: Ctx): Promise<Response> {
  const key = ctx.params.key;
  const variantRaw = ctx.url.searchParams.get("v");
  if (variantRaw === null) return serveOriginal(ctx, key);
  if (variantRaw !== "thumb" && variantRaw !== "full") {
    return error("Unknown variant; use v=thumb or v=full", 400);
  }
  if (variantRaw === "thumb") {
    const video = await ctx.env.DB.prepare(
      `SELECT i.content_type, vt.r2_key AS thumbnail_key
       FROM images i LEFT JOIN video_thumbnails vt ON vt.image_id = i.id
       WHERE i.r2_key = ? AND i.deleted_at IS NULL LIMIT 1`,
    )
      .bind(key)
      .first<{ content_type: string; thumbnail_key: string | null }>();
    if (video?.content_type.startsWith("video/")) {
      if (!video.thumbnail_key) return error("Video thumbnail is not cached", 404);
      return serveCachedVideoThumbnail(ctx, key, video.thumbnail_key);
    }
  }
  return serveVariant(ctx, key, variantRaw);
}

async function serveCachedVideoThumbnail(
  ctx: Ctx,
  sourceKey: string,
  thumbnailKey: string,
): Promise<Response> {
  const cacheUrl = new URL(ctx.url.origin);
  cacheUrl.pathname = `/media/${encodeURIComponent(sourceKey)}`;
  cacheUrl.searchParams.set("v", "thumb");
  cacheUrl.searchParams.set("f", "video-jpeg");
  const cacheKey = new Request(cacheUrl.toString(), { method: "GET" });
  const cache = caches.default;
  const cached = await cache.match(cacheKey);
  if (cached) {
    const hit = new Response(cached.body, cached);
    hit.headers.set("X-Gallery-Cache", "hit");
    return hit;
  }

  const object = await ctx.env.BUCKET.get(thumbnailKey);
  if (!object) return error("Video thumbnail not found", 404);
  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set("Content-Type", "image/jpeg");
  headers.set("etag", object.httpEtag);
  headers.set("Content-Length", String(object.size));
  headers.set("Cache-Control", "private, max-age=31536000, immutable");
  headers.set("X-Gallery-Cache", "miss");
  const response = new Response(object.body, { headers });
  ctx.exec.waitUntil(cache.put(cacheKey, response.clone()));
  return response;
}

async function serveOriginal(
  ctx: Ctx,
  key: string,
  cacheControl = "private, max-age=31536000, immutable",
): Promise<Response> {
  const rangeHeader = ctx.req.headers.get("Range");
  const metadata = rangeHeader ? await ctx.env.BUCKET.head(key) : null;
  if (rangeHeader && !metadata) return error("Not found", 404);
  const range = rangeHeader ? parseRange(rangeHeader, metadata!.size) : null;
  if (rangeHeader && !range) {
    return new Response(null, {
      status: 416,
      headers: { "Content-Range": `bytes */${metadata!.size}`, "Accept-Ranges": "bytes" },
    });
  }

  const obj = await ctx.env.BUCKET.get(key, range ? { range } : undefined);
  if (!obj) return error("Not found", 404);
  const headers = new Headers();
  obj.writeHttpMetadata(headers);
  headers.set("etag", obj.httpEtag);
  headers.set("Accept-Ranges", "bytes");
  // Originals are immutable (keys are unique per upload) but session-gated,
  // so only the browser's private cache may store them.
  headers.set("Cache-Control", cacheControl);
  if (range) {
    headers.set("Content-Range", `bytes ${range.offset}-${range.offset + range.length - 1}/${metadata!.size}`);
    headers.set("Content-Length", String(range.length));
    return new Response(obj.body, { status: 206, headers });
  }
  headers.set("Content-Length", String(obj.size));
  return new Response(obj.body, { headers });
}

function parseRange(header: string, size: number): { offset: number; length: number } | null {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || (!match[1] && !match[2])) return null;
  const start = match[1] ? Number(match[1]) : null;
  const end = match[2] ? Number(match[2]) : null;
  if (start !== null && (!Number.isSafeInteger(start) || start < 0)) return null;
  if (end !== null && (!Number.isSafeInteger(end) || end < 0)) return null;
  if (size <= 0) return null;
  if (start === null) {
    const suffix = end!;
    if (suffix === 0) return null;
    return { offset: Math.max(0, size - suffix), length: Math.min(size, suffix) };
  }
  if (start >= size || (end !== null && end < start)) return null;
  const last = Math.min(end ?? size - 1, size - 1);
  return { offset: start, length: last - start + 1 };
}

async function serveVariant(ctx: Ctx, key: string, variant: VariantName): Promise<Response> {
  // Normalized cache key: key + variant + fixed jpeg format, nothing else.
  const cacheUrl = new URL(ctx.url.origin);
  cacheUrl.pathname = `/media/${encodeURIComponent(key)}`;
  cacheUrl.searchParams.set("v", variant);
  cacheUrl.searchParams.set("f", "jpeg");
  const cacheKey = new Request(cacheUrl.toString(), { method: "GET" });

  const cache = caches.default;
  const cached = await cache.match(cacheKey);
  if (cached) {
    const hit = new Response(cached.body, cached);
    hit.headers.set("X-Gallery-Cache", "hit");
    return hit;
  }

  const obj = await ctx.env.BUCKET.get(variantR2Key(key, variant));
  if (!obj) {
    // Variant not generated yet (or generation failed): serve the original
    // without an immutable cache header so a later variant upload is picked up.
    return serveOriginal(ctx, key, "private, max-age=0, must-revalidate");
  }

  const headers = new Headers();
  obj.writeHttpMetadata(headers);
  headers.set("Content-Type", obj.httpMetadata?.contentType ?? "image/jpeg");
  headers.set("Content-Length", String(obj.size));
  headers.set("etag", obj.httpEtag);
  headers.set("Cache-Control", "public, max-age=31536000, immutable");
  headers.set("X-Gallery-Cache", "miss");
  const response = new Response(obj.body, { status: 200, headers });

  ctx.exec.waitUntil(cache.put(cacheKey, response.clone()));
  return response;
}
