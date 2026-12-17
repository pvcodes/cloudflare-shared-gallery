import type { Ctx, Router } from "../router";
import { error, json, noContent, readJson } from "../lib/json";
import {
  createShare,
  deleteShare,
  getShareById,
  getShareByToken,
  insertShareAccessLog,
  listShareAccessLogs,
  listShares,
} from "../db/queries";

export function registerShareRoutes(router: Router): void {
  router.post("/api/images/:id/share", createShareHandler);
  router.post("/api/share/:token/register", registerShareHandler);
  router.get("/api/shares", listSharesHandler);
  router.get("/api/shares/:id/logs", listShareLogsHandler);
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

/** POST /api/share/:token/register — visitor registers name + IP before unlocking media. */
async function registerShareHandler(ctx: Ctx): Promise<Response> {
  const token = ctx.params.token;
  if (!token || !/^[a-f0-9]{24}$/.test(token)) {
    return error("Invalid share token", 400);
  }

  const share = await getShareByToken(ctx.env.DB, token);
  if (!share) return error("Share not found or expired", 404);

  const body = await readJson<{
    visitor_name?: unknown;
    visitor_note?: unknown;
  }>(ctx.req);
  const visitorName =
    typeof body?.visitor_name === "string"
      ? body.visitor_name.trim().slice(0, 100)
      : null;
  if (!visitorName) {
    return error("visitor_name is required", 400);
  }
  const visitorNote =
    typeof body?.visitor_note === "string"
      ? body.visitor_note.trim().slice(0, 500)
      : null;

  const ipAddr =
    ctx.req.headers.get("CF-Connecting-IP") ??
    ctx.req.headers.get("X-Forwarded-For") ??
    "0.0.0.0";
  const userAgent = ctx.req.headers.get("User-Agent") ?? null;

  await insertShareAccessLog(
    ctx.env.DB,
    share.id,
    visitorName,
    visitorNote,
    ipAddr,
    userAgent,
    Date.now(),
  );

  const cookieName = `sg_share_access_${token}`;
  const cookie = `${cookieName}=1; Path=/; Max-Age=${30 * 24 * 60 * 60}; ${
    ctx.url.protocol === "https:" ? "Secure; " : ""
  }SameSite=Lax; HttpOnly`;

  return json({ ok: true }, 200, { "Set-Cookie": cookie });
}

/** GET /api/shares — list all shares. */
async function listSharesHandler(ctx: Ctx): Promise<Response> {
  if (!ctx.displayName) {
    return error("Not authenticated", 401);
  }
  const shares = await listShares(ctx.env.DB);
  return json(shares);
}

/** GET /api/shares/:id/logs — access logs for one share. */
async function listShareLogsHandler(ctx: Ctx): Promise<Response> {
  if (!ctx.displayName) {
    return error("Not authenticated", 401);
  }
  const logs = await listShareAccessLogs(ctx.env.DB, ctx.params.id);
  return json(logs);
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
      playbackKey: img.playback_r2_key,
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
  html, body { height: 100%; }
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #0b0c10; color: #c5c6c7; }
  a { color: #CCFF00; text-decoration: none; }
  a:hover { text-decoration: underline; }

  .shell { min-height: 100vh; display: flex; flex-direction: column; }

  header { border-bottom: 1px solid #1f2229; padding: 1rem 1.25rem; background: #0b0c10/80; backdrop-blur: 4px; position: sticky; top: 0; z-index: 20; }
  .header-inner { max-width: 1000px; margin: 0 auto; display: flex; align-items: center; justify-content: space-between; gap: 1rem; }
  .brand { display: flex; align-items: center; gap: 0.5rem; font-weight: 700; font-size: 1rem; letter-spacing: -0.02em; }
  .brand .dot { width: 0.55rem; height: 0.55rem; border-radius: 50%; background: #CCFF00; box-shadow: 0 0 12px #CCFF00; animation: blink 1.2s infinite; }
  .brand span { color: #fff; }
  .actions { display: flex; align-items: center; gap: 0.5rem; margin-left: auto; }
  .btn-link { background: transparent; border: none; color: #c5c6c7; cursor: pointer; font-size: 0.9rem; padding: 0.4rem 0.8rem; border-radius: 8px; }
  .btn-link:hover { background: #1f2229; color: #fff; }

  main { flex: 1; padding: 2rem 1rem; max-width: 1000px; margin: 0 auto; width: 100%; }

  /* Registration */
  .register-wrap { display: flex; align-items: center; justify-content: center; min-height: 60vh; }
  .register-card { background: #111318; border: 1px solid #1f2229; border-radius: 16px; padding: 2rem; width: 100%; max-width: 420px; text-align: left; box-shadow: 0 20px 40px -10px rgba(0,0,0,0.6); }
  .register-card .badge { font-size: 0.7rem; color: #CCFF00; border-color: #CCFF00/30; margin-bottom: 1.25rem; display: inline-block; }
  .register-card h2 { font-size: 1.1rem; margin-bottom: 1.5rem; color: #fff; letter-spacing: -0.02em; }
  .form-group { margin-bottom: 1rem; }
  .form-group label { display: block; font-size: 0.8rem; text-transform: uppercase; letter-spacing: 0.06em; color: #888a8d; margin-bottom: 0.4rem; }
  .form-group .req { color: #ff6b6b; margin-left: 2px; }
  .form-group input, .form-group textarea { width: 100%; padding: 0.75rem; border-radius: 10px; border: 1px solid #1f2229; background: #0b0c10; color: #c5c6c7; font-size: 0.95rem; }
  .form-group input:focus, .form-group textarea:focus { outline: none; border-color: #CCFF00; }
  .form-group textarea { min-height: 90px; resize: vertical; font-family: inherit; }
  .note { font-size: 0.75rem; color: #888a8d; margin-top: 0.75rem; line-height: 1.5; }
  .error { background: #7f1d1d/10; border: 1px solid #7f1d1d/30; color: #fca5a5; padding: 0.75rem; border-radius: 10px; font-size: 0.85rem; margin-bottom: 1rem; display: none; }
  .btn { width: 100%; padding: 0.85rem; border-radius: 10px; border: none; background: #CCFF00; color: #0b0c10; font-weight: 700; font-size: 0.95rem; cursor: pointer; letter-spacing: 0.02em; }
  .btn:disabled { opacity: 0.5; cursor: not-allowed; }
  .btn:hover:not(:disabled) { filter: brightness(0.95); }

  /* Gallery */
  .gallery-wrap { display: flex; flex-direction: column; gap: 1rem; }
  .gallery-header { display: flex; align-items: center; justify-content: space-between; margin-bottom: 0.5rem; }
  .gallery-title { font-size: 1.15rem; font-weight: 700; color: #fff; letter-spacing: -0.02em; }
  .gallery-sub { font-size: 0.85rem; color: #888a8d; }
  .gallery-info { display: flex; gap: 1rem; font-size: 0.8rem; color: #888a8d; margin-bottom: 1rem; padding-bottom: 0.75rem; border-bottom: 1px solid #1f2229; }
  .gallery-info .item { display: flex; align-items: center; gap: 0.4rem; }
  .grid { display: grid; grid-template-columns: repeat(2, 1fr); gap: 1rem; }
  @media (min-width: 640px) { .grid { grid-template-columns: repeat(3, 1fr); } }
  @media (min-width: 1024px) { .grid { grid-template-columns: repeat(4, 1fr); } }
  .tile { aspect-ratio: 1; border-radius: 12px; overflow: hidden; background: #111318; border: 1px solid #1f2229; cursor: pointer; position: relative; transition: transform 0.2s, border-color 0.2s; }
  .tile:hover { transform: translateY(-2px); border-color: #CCFF00/50; }
  .tile img, .tile video { width: 100%; height: 100%; object-fit: cover; display: block; }
  .tile video { background: #000; }
  .tile-badge { position: absolute; top: 0.5rem; left: 0.5rem; font-size: 0.7rem; background: #000/60; padding: 0.15rem 0.5rem; border-radius: 4px; color: #fff; border: 1px solid #fff/20; }
  .tile-name { position: absolute; bottom: 0; left: 0; right: 0; padding: 0.5rem; background: linear-gradient(transparent, #000/80); font-size: 0.75rem; color: #fff; }
  .single-view { display: flex; align-items: center; justify-content: center; gap: 1rem; padding: 1rem 0; }
  .single-media { max-width: 70vw; max-height: 70vh; border-radius: 12px; border: 1px solid #1f2229; background: #000; }
  .single-video { outline: none; }

  /* Lightbox */
  .lightbox { position: fixed; inset: 0; z-index: 50; background: #000/90; backdrop-blur: 4px; display: none; align-items: center; justify-content: center; padding: 1rem; }
  .lightbox.open { display: flex; }
  .lightbox-content { position: relative; max-width: 90vw; max-height: 85vh; display: flex; align-items: center; justify-content: center; }
  .lightbox-media { max-width: 100%; max-height: 80vh; border-radius: 12px; display: block; }
  .lightbox video { background: #000; outline: none; }
  .lb-close { position: absolute; top: -3.5rem; right: 0; background: transparent; border: none; color: #c5c6c7; font-size: 1.5rem; cursor: pointer; line-height: 1; }
  .lb-close:hover { color: #fff; }
  .lb-caption { position: absolute; bottom: -3rem; left: 0; right: 0; text-align: center; color: #888a8d; font-size: 0.9rem; }

  /* Empty */
  .empty { text-align: center; padding: 4rem 1rem; color: #888a8d; }
  .empty p { font-size: 0.95rem; }

  @keyframes blink { 0%, 100% { opacity: 1; } 50% { opacity: 0.3; } }
</style>
</head>
<body>
<div class="shell">
  <header>
    <div class="header-inner">
      <div class="brand"><div class="dot" aria-hidden></div><span>Shared Gallery</span></div>
      <div class="actions">
        <button class="btn-link" onclick="location.href='/'" title="Open gallery">Open gallery</button>
      </div>
    </div>
  </header>

  <main>
    <!-- Registration form -->
    <div id="register" class="register-wrap">
      <div class="register-card">
        <div class="badge">Join this shared gallery</div>
        <h2>Enter your name</h2>
        <div id="register-error" class="error"></div>
        <div class="form-group">
          <label>Name <span class="req">*</span></label>
          <input type="text" id="visitor-name" placeholder="e.g. Alex" maxlength="100" />
        </div>
        <div class="form-group">
          <label>Message (optional)</label>
          <textarea id="visitor-note" placeholder="Leave a note for the owner…" maxlength="500"></textarea>
        </div>
        <p class="note">Your name and IP address are logged so the owner knows who opened this link.</p>
        <button class="btn" id="register-btn">Enter gallery</button>
      </div>
    </div>

    <!-- Gallery -->
    <div id="gallery" style="display:none">
      <div class="gallery-header">
        <div>
          <div class="gallery-title" id="gallery-title">Shared media</div>
          <div class="gallery-sub" id="gallery-sub"></div>
        </div>
        <div class="actions">
          <button class="btn-link" id="copy-btn" title="Copy link">Copy link</button>
        </div>
      </div>
      <div class="gallery-info">
        <div class="item"><span id="expires-label"></span></div>
      </div>
      <div class="gallery-wrap">
        <div id="grid" class="grid"></div>
        <div id="single" class="single-view" style="display:none"></div>
        <div id="empty" class="empty" style="display:none"><p>No media in this share.</p></div>
      </div>
    </div>
  </main>

  <!-- Lightbox -->
  <div id="lightbox" class="lightbox">
    <div class="lightbox-content">
      <button class="lb-close" onclick="closeLightbox()">×</button>
      <img id="lb-img" class="lightbox-media" style="display:none" />
      <video id="lb-vid" class="lightbox-media" controls playsInline style="display:none"></video>
      <div id="lb-caption" class="lb-caption"></div>
    </div>
  </div>
</div>
<script>
  const token = ${JSON.stringify(token)};
  const registerEl = document.getElementById('register');
  const galleryEl = document.getElementById('gallery');
  const nameInput = document.getElementById('visitor-name');
  const noteInput = document.getElementById('visitor-note');
  const registerBtn = document.getElementById('register-btn');
  const registerError = document.getElementById('register-error');
  const copyBtn = document.getElementById('copy-btn');
  const lightbox = document.getElementById('lightbox');
  const lbImg = document.getElementById('lb-img');
  const lbVid = document.getElementById('lb-vid');
  const lbCaption = document.getElementById('lb-caption');

  let galleryData = null;

  function getCookie(name) {
    const v = document.cookie.match('(^|; )' + name + '=([^;]*)');
    return v ? v[2] : null;
  }

  function setCookie(name, value, days) {
    const d = new Date(Date.now() + days * 86400000).toUTCString();
    document.cookie = name + '=' + value + '; path=/; expires=' + d + '; SameSite=Lax' + (location.protocol === 'https:' ? '; Secure' : '');
  }

  async function loadGallery() {
    try {
      const res = await fetch('/api/share/' + encodeURIComponent(token));
      if (!res.ok) {
        registerEl.style.display = 'block';
        galleryEl.style.display = 'none';
        return;
      }
      galleryData = await res.json();
      renderGallery();
    } catch (err) {
      registerEl.style.display = 'block';
      galleryEl.style.display = 'none';
    }
  }

  function renderGallery() {
    registerEl.style.display = 'none';
    galleryEl.style.display = 'block';

    const images = galleryData.images || [];
    const titleEl = document.getElementById('gallery-title');
    const subEl = document.getElementById('gallery-sub');
    const expiresEl = document.getElementById('expires-label');
    const grid = document.getElementById('grid');
    const single = document.getElementById('single');
    const empty = document.getElementById('empty');

    if (images.length === 0) {
      empty.style.display = 'block';
      grid.style.display = 'none';
      single.style.display = 'none';
      titleEl.textContent = 'Shared media';
      subEl.textContent = '';
      return;
    }

    empty.style.display = 'none';
    const isSingle = images.length === 1;
    const shareUrl = location.origin + '/share/' + encodeURIComponent(token);

    if (isSingle) {
      grid.style.display = 'none';
      single.style.display = 'flex';
      const img = images[0];
      const isVideo = img.contentType.startsWith('video/');
      const mediaUrl = '/media/' + encodeURIComponent(img.mediaKey) + '?share_token=' + encodeURIComponent(token);
      single.innerHTML = '';
      if (isVideo) {
        const vid = document.createElement('video');
        vid.src = '/media/' + encodeURIComponent(img.playbackKey || img.mediaKey) + '?share_token=' + encodeURIComponent(token);
        vid.controls = true;
        vid.playsInline = true;
        vid.poster = '/media/' + encodeURIComponent(img.mediaKey) + '?v=thumb&share_token=' + encodeURIComponent(token);
        vid.className = 'single-media single-video';
        vid.onclick = () => openLightbox(img);
        single.appendChild(vid);
      } else {
        const image = document.createElement('img');
        image.src = mediaUrl;
        image.alt = img.originalName || 'Shared image';
        image.className = 'single-media';
        image.onclick = () => openLightbox(img);
        single.appendChild(image);
      }
      titleEl.textContent = img.originalName || 'Shared image';
      subEl.textContent = images.length + ' photo' + (images.length !== 1 ? 's' : '');
    } else {
      grid.style.display = 'grid';
      single.style.display = 'none';
      titleEl.textContent = 'Shared Gallery · ' + images.length + ' photos';
      subEl.textContent = 'Tap any photo to view it larger';
      grid.innerHTML = '';
      images.forEach((img) => {
        const isVideo = img.contentType.startsWith('video/');
        const tile = document.createElement('div');
        tile.className = 'tile';
        tile.onclick = () => openLightbox(img);
        if (isVideo) {
          const vid = document.createElement('video');
          vid.src = '/media/' + encodeURIComponent(img.playbackKey || img.mediaKey) + '?share_token=' + encodeURIComponent(token);
          vid.playsInline = true;
          vid.muted = true;
          vid.poster = '/media/' + encodeURIComponent(img.mediaKey) + '?v=thumb&share_token=' + encodeURIComponent(token);
          tile.appendChild(vid);
          const badge = document.createElement('span');
          badge.className = 'tile-badge';
          badge.textContent = 'VIDEO';
          tile.appendChild(badge);
        } else {
          const image = document.createElement('img');
          image.src = '/media/' + encodeURIComponent(img.mediaKey) + '?share_token=' + encodeURIComponent(token);
          image.alt = img.originalName || 'Shared image';
          tile.appendChild(image);
        }
        const name = document.createElement('span');
        name.className = 'tile-name';
        name.textContent = img.originalName || 'Shared media';
        tile.appendChild(name);
        grid.appendChild(tile);
      });
    }

    if (galleryData.expires_at) {
      const d = new Date(galleryData.expires_at);
      expiresEl.innerHTML = '<span style="color:#ff6b6b">Expires</span> ' + d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
    } else {
      expiresEl.textContent = 'Never expires';
    }

    copyBtn.onclick = () => {
      navigator.clipboard.writeText(shareUrl).then(() => {
        const old = copyBtn.textContent;
        copyBtn.textContent = 'Copied!';
        setTimeout(() => copyBtn.textContent = old, 1500);
      });
    };
  }

  function openLightbox(img) {
    const isVideo = img.contentType.startsWith('video/');
    lbImg.style.display = 'none';
    lbVid.style.display = 'none';
    const tokenQs = '?share_token=' + encodeURIComponent(token);
    if (isVideo) {
      lbVid.src = '/media/' + encodeURIComponent(img.playbackKey || img.mediaKey) + tokenQs;
      lbVid.poster = '/media/' + encodeURIComponent(img.mediaKey) + '?v=thumb' + tokenQs;
      lbVid.style.display = 'block';
      lbVid.play();
    } else {
      lbImg.src = '/media/' + encodeURIComponent(img.mediaKey) + tokenQs;
      lbImg.style.display = 'block';
    }
    lbCaption.textContent = img.originalName || 'Shared media';
    lightbox.classList.add('open');
    document.body.style.overflow = 'hidden';
  }

  function closeLightbox() {
    lightbox.classList.remove('open');
    lbVid.pause();
    lbVid.src = '';
    lbImg.src = '';
    document.body.style.overflow = '';
  }

  lightbox.addEventListener('click', (e) => {
    if (e.target === lightbox) closeLightbox();
  });

  // Returning visitor with existing registration cookie: load gallery directly.
  if (getCookie('sg_share_access_' + token)) {
    loadGallery();
  }

  registerBtn.addEventListener('click', async () => {
    const name = nameInput.value.trim();
    if (!name) {
      registerError.style.display = 'block';
      registerError.textContent = 'Please enter your name';
      return;
    }
    registerBtn.disabled = true;
    registerError.style.display = 'none';
    try {
      const res = await fetch('/api/share/' + encodeURIComponent(token) + '/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ visitor_name: name, visitor_note: noteInput.value.trim() }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        registerError.style.display = 'block';
        registerError.textContent = err.error || 'Registration failed';
        registerBtn.disabled = false;
        return;
      }
      setCookie('sg_share_access_' + token, '1', 30);
      await loadGallery();
    } catch (err) {
      registerError.style.display = 'block';
      registerError.textContent = 'Network error. Try again.';
      registerBtn.disabled = false;
    }
  });

  // Close lightbox on Escape
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeLightbox(); });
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
