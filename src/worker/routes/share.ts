import type { Ctx, Router } from "../router";
import { error, json, noContent, readJson } from "../lib/json";
import {
  createShare,
  deleteShare,
  getShareById,
  getShareByToken,
  listShares,
} from "../db/queries";

export function registerShareRoutes(router: Router): void {
  router.post("/api/images/:id/share", createShareHandler);
  router.get("/api/shares", listSharesHandler);
  router.delete("/api/shares/:id", revokeShareHandler);
  router.get("/api/share/:token", getShareHandler);
  router.get("/share/:token", sharePage);
}

/** POST /api/images/:id/share — create a public share link for an image. */
async function createShareHandler(ctx: Ctx): Promise<Response> {
  if (!ctx.displayName) {
    return error("Set a display name before sharing", 400);
  }

  const body = await readJson<{ expires_in_days?: number; image_ids?: string[] }>(ctx.req);
  const rawDays = body?.expires_in_days;
  let expiresInDays: number | null = null;
  if (rawDays !== undefined && rawDays !== null) {
    expiresInDays = Number(rawDays);
    if (!Number.isFinite(expiresInDays) || expiresInDays < 1) {
      return error("expires_in_days must be a positive integer", 400);
    }
  }

  let expiresAt: number | null = null;
  if (expiresInDays !== null) {
    expiresAt = Date.now() + expiresInDays * 24 * 60 * 60 * 1000;
  }

  const id = crypto.randomUUID();
  const token = crypto.randomUUID().replace(/-/g, "").slice(0, 24);
  const now = Date.now();

  const imageIds = body?.image_ids ?? [ctx.params.id];
  if (!Array.isArray(imageIds) || imageIds.length === 0) {
    return error("image_ids must be a non-empty array", 400);
  }

  const { results } = await ctx.env.DB.prepare(
    `SELECT id FROM images WHERE id IN (${imageIds.map(() => "?").join(",")}) AND deleted_at IS NULL`,
  )
    .bind(...imageIds)
    .all<{ id: string }>();
  const foundIds = new Set(results.map((r) => r.id));
  const missing = imageIds.filter((id) => !foundIds.has(id));
  if (missing.length > 0) return error(`Image not found: ${missing[0]}`, 404);

  await createShare(
    ctx.env.DB,
    id,
    imageIds,
    token,
    expiresAt,
    now,
    ctx.displayName,
  );

  const share = await getShareById(ctx.env.DB, id);
  if (!share) return error("Share creation failed", 500);

  return json(share, 201);
}

/** GET /api/shares — list all shares. */
async function listSharesHandler(ctx: Ctx): Promise<Response> {
  if (!ctx.displayName) {
    return error("Not authenticated", 401);
  }
  const shares = await listShares(ctx.env.DB);
  return json(shares);
}

/** DELETE /api/shares/:id — revoke a share. */
async function revokeShareHandler(ctx: Ctx): Promise<Response> {
  if (!ctx.displayName) {
    return error("Not authenticated", 401);
  }
  const removed = await deleteShare(ctx.env.DB, ctx.params.id);
  if (!removed) return error("Share not found", 404);
  return noContent();
}

/** GET /api/share/:token — public share metadata (no session). */
async function getShareHandler(ctx: Ctx): Promise<Response> {
  const share = await getShareByToken(ctx.env.DB, ctx.params.token);
  if (!share) return error("Share not found or expired", 404);
  return json({
    token: share.token,
    images: share.images.map((img) => ({
      id: img.id,
      mediaKey: img.r2_key,
      contentType: img.content_type,
      originalName: img.original_name,
    })),
  });
}

/**
 * GET /share/:token — public share page (no session).
 *
 * Serves a small HTML page that displays the shared media directly. The page
 * fetches share metadata from /api/share/:token, then renders an img or video
 * tag whose src points to /media/:key?share_token=xxx so the Worker can serve
 * the bytes without a session.
 */
const SHARE_PAGE_TEMPLATE = (token: string) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Shared Gallery</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #0b0c10; color: #c5c6c7; display: flex; flex-direction: column; align-items: center; justify-content: center; min-height: 100vh; }
  .container { max-width: 900px; width: 92%; text-align: center; }
  .badge { display: inline-block; font-size: 0.75rem; text-transform: uppercase; letter-spacing: 0.08em; color: #64ffda; margin-bottom: 1rem; padding: 0.25rem 0.75rem; border: 1px solid #64ffda; border-radius: 999px; }
  h1 { font-size: 1.25rem; font-weight: 600; margin-bottom: 1.5rem; }
  .media-wrap { position: relative; background: #111318; border: 1px solid #1f2229; border-radius: 12px; overflow: hidden; display: inline-block; }
  img, video { max-width: 100%; height: auto; display: block; border-radius: 8px; }
  .meta { margin-top: 1rem; font-size: 0.875rem; color: #888a8d; }
  a { color: #64ffda; text-decoration: none; }
  a:hover { text-decoration: underline; }
  .expires { color: #ff6b6b; }
</style>
</head>
<body>
<div class="container">
  <div class="badge">Shared Gallery · Public Link</div>
  <h1 id="title">Loading…</h1>
  <div class="media-wrap" id="media"></div>
  <div class="meta" id="meta"></div>
</div>
<script>
  (async () => {
    const token = ${JSON.stringify(token)};
    try {
      const res = await fetch('/api/share/' + encodeURIComponent(token));
      if (!res.ok) {
        document.getElementById('title').textContent = 'Share not found or expired';
        return;
      }
      const data = await res.json();
      const wrap = document.getElementById('media');
      const meta = document.getElementById('meta');
      const title = document.getElementById('title');

      wrap.innerHTML = '';
      if (!data.images || data.images.length === 0) {
        title.textContent = 'Shared media';
        return;
      }
      title.textContent = data.images.length === 1
        ? (data.images[0].originalName || 'Shared image')
        : 'Shared Gallery · ' + data.images.length + ' photos';

      data.images.forEach((img) => {
        const mediaUrl = '/media/' + encodeURIComponent(img.mediaKey) + '?share_token=' + encodeURIComponent(token);
        const item = document.createElement('div');
        item.style.cssText = 'display:inline-block;margin:0.5rem;vertical-align:top;';
        if (img.contentType.startsWith('image/')) {
          const image = document.createElement('img');
          image.src = mediaUrl;
          image.alt = img.originalName || 'Shared image';
          image.style.cssText = 'max-width:100%;height:auto;display:block;border-radius:8px;';
          item.appendChild(image);
        } else if (img.contentType.startsWith('video/')) {
          const vid = document.createElement('video');
          vid.src = mediaUrl;
          vid.controls = true;
          vid.poster = mediaUrl.replace('?share_token=', '?v=thumb&share_token=');
          vid.style.cssText = 'max-width:100%;height:auto;display:block;border-radius:8px;';
          item.appendChild(vid);
        }
        wrap.appendChild(item);
      });

      meta.innerHTML = '<a href="' + window.location.origin + '/share/' + encodeURIComponent(token) + '">Open share directly</a>';
    } catch (err) {
      document.getElementById('title').textContent = 'Error loading share';
    }
  })();
</script>
</body>
</html>`;

async function sharePage(ctx: Ctx): Promise<Response> {
  const share = await getShareByToken(ctx.env.DB, ctx.params.token);
  if (!share) return error("Share not found or expired", 404);
  return new Response(SHARE_PAGE_TEMPLATE(ctx.params.token), {
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}
