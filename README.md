# Shared Gallery

A private photo and video gallery for a small group, running entirely on the
**Cloudflare free plan**. One shared password, no user accounts. Upload from the
browser or from the command line, organise media into collections, browse from any
device, and install it as a PWA on phones and desktops.

New to the codebase? Read [`docs/DEVELOPER_GUIDE.md`](docs/DEVELOPER_GUIDE.md) for the full
architecture, API reference, media pipeline, operations runbook, and known limitations.

Built as a single Cloudflare Worker: Workers Static Assets serve the React client,
R2 stores originals, pre-generated photo thumbnails/variants, and video renditions,
and D1 stores metadata. Variants are generated on the uploader device and served
straight from R2 through the gated Worker with Cache API caching, because on-demand
transforms in the Worker exceed the Free plan's 10 ms CPU limit.

## Features

- Drag-and-drop bulk upload from the browser, with camera capture on mobile
- Photo and video support, including large files via the CLI uploader
- Collections as virtual folders; one item can belong to several collections
- Lightbox with swipe and keyboard navigation, captions, and a details pane
  showing capture date, camera, and resolution (press `i`)
- Multi-select with shift-click ranges for download or filing
- Public share links for selected items, with optional expiry and revocation
- Attribution for uploads, collection additions, and shares
- Soft deletes with a 30-day "Recently deleted" recovery window
- Installable, offline-capable PWA
- Originals stored byte-identical in R2 with their metadata intact

### Video and sharing additions

- **Video playback:** videos are served from a 720p H.264 faststart playback
  rendition capped at 3 Mbps (`playback_r2_key`), falling back to the original when
  needed. Public share links use the playback rendition too.
- **Video thumbnails:** a JPEG preview is stored in R2 under `video-thumbnails/`
  and tracked in D1 (`video_thumbnails`), then shown in the grid.
- **Share links:** `/share/:token` serves a lightweight public page without a
  session. Links can be listed and revoked, and can expire after a set number of
  days.
- **Bulk CLI uploader:** `scripts/upload-media.py` pushes photos and videos straight
  to R2, extracts dates and camera information, deduplicates by SHA-256 content
  hash, and adds items to collections.

## Architecture

| Piece | Responsibility |
|---|---|
| Worker (`src/worker`) | Auth, API routes, session gate, media streaming |
| Static Assets | Built React client (`dist/client` via the Vite plugin) |
| R2 (`BUCKET`) | Originals, `*.thumb.jpg`/`*.full.jpg`, playback MP4s, video thumbnails |
| D1 (`DB`) | Images, collections, shares, login attempts, migrations |
| Images (`IMAGES`) | Free `.info()` dimension lookup on upload |

The Worker handles `/api/*`, `/media/*`, and `/share/*` first; everything else falls
back to the single-page app shell. Photo variants are generated on the device
(browser canvas on upload, `sips`/`ffmpeg`/Pillow in the CLI uploader), uploaded via
`PUT /api/images/:id/variants/:variant`, and cached in the Cache API inside the gated
Worker. Platform Worker response caching is intentionally left off so cached
responses never bypass the session gate.

### Data and migrations

`migrations/` is the canonical schema. It currently contains:

| Migration | Purpose |
|---|---|
| `0001_init.sql` | Core images and collections tables |
| `0002_exif_metadata.sql` | `taken_at` and `camera` columns |
| `0003_soft_delete.sql` | `deleted_at` and `deleted_by` |
| `0004_video_thumbnails.sql` | Video thumbnail table |
| `0005_playback_rendition.sql` | `playback_r2_key` |
| `0006_content_hash.sql` | Content hash index for duplicate detection |
| `0007_shares.sql` | Share links |
| `0008_share_images.sql` | Many-to-many share membership |

`src/worker/db/schema.sql` is a generated convenience copy. Schema changes require
a new migration and an update to both files.

## Requirements

- Node.js 20+ and npm
- A Cloudflare account on the free plan
- Wrangler authenticated with `npx wrangler login`
- Python 3 for the CLI uploader (standard library only for photos)
- `ffmpeg` and `ffprobe` only for video uploads through the CLI

## Getting started

```sh
git clone https://github.com/pvcodes/cloudflare-shared-gallery
cd cloudflare-shared-gallery
npm install
npx wrangler login

# Create resources, then put the printed database_id into wrangler.jsonc
npx wrangler r2 bucket create personal-media
npx wrangler d1 create personal-gallery-db
npx wrangler d1 migrations apply personal-gallery-db --remote

# Secrets: shared gallery password hash and session-signing key
node scripts/hash-password.mjs "your password" | npx wrangler secret put GALLERY_PASSWORD_HASH
openssl rand -base64 32 | npx wrangler secret put JWT_SECRET

npm run deploy
```

The checked-in `wrangler.jsonc` is wired to `personal-media`,
`personal-gallery-db`, and the custom domain `gallery.pvcodes.in`. For your own
deployment, update the bucket name, D1 `database_id`, and route (or remove the route
and set `workers_dev` to `true`).

After the first deploy, enable **Images -> Transformations** in the Cloudflare
dashboard so thumbnail requests resolve. Share the URL and password with your group.

### Local development

Create `.dev.vars` from the example and generate a password hash:

```sh
cp .dev.vars.example .dev.vars
node scripts/hash-password.mjs "your password"
# put the hash into GALLERY_PASSWORD_HASH in .dev.vars
# set a random JWT_SECRET as well
npm run dev
```

Apply migrations to local D1 with `npx wrangler d1 migrations apply personal-gallery-db --local`
before starting.

Note: the checked-in `wrangler.jsonc` sets `"remote": true` on the R2 and D1
bindings, so local dev talks to live remote data. Remove those flags and use local
migrations if you want an isolated development database and bucket.

Useful commands:

```sh
npm run check       # TypeScript checks for client and worker
npm run build       # Production build
npm run dev         # Vite dev server with Worker bindings
npm run deploy      # Build and deploy with Wrangler
npm run hash-password -- "your password"
```

## CLI uploader

`scripts/upload-media.py` uploads photos and videos directly to R2 using a
pure-Python SigV4 client, bypassing Worker request size limits. It writes metadata
to D1 and is safe to rerun: already uploaded files are skipped by content hash.

### What it does

- **Photos:** uploads the original and its 480w/1600w JPEG variants to R2, reads
  dimensions and EXIF/eXIf metadata, and inserts the `images` row. Existing photos
  can be backfilled with `scripts/backfill-variants.py --db <db> --skip-existing`.
- **Videos:** uploads the original, creates a 720p H.264 faststart playback MP4 with
  a 3 Mbps cap (`<id>.playback.mp4`), extracts a JPEG preview to
  `video-thumbnails/<id>.jpg`, and inserts the `images` and `video_thumbnails` rows.
  Use `--skip-playback` to serve videos from the original instead. Existing
  high-bitrate renditions can be rebuilt with `scripts/reencode-playback.py`.
- **Dates and camera:** photos use EXIF/eXIf capture time, then a filename date
  pattern, then file modification time. Videos use `ffprobe` QuickTime tags, then
  filename date, then modification time. Camera comes from EXIF make/model or
  QuickTime make/model.
- **Collections:** `--collection` matches an existing collection by name or slug,
  or creates it. It can be repeated for multiple collections.
- **Deduplication:** SHA-256 content hashes are checked against D1 before upload.

### Dependencies by machine

- **Photo-only machines:** Python 3 and a `.env` file. No Node, Wrangler, AWS CLI,
  or ffmpeg required.
- **Video uploads:** Python 3, `ffmpeg`, `ffprobe`, and either Wrangler (D1 backend)
  or the Worker API backend. The `api` backend does not support videos.

### Configuration

The script loads `.env` from the same folder as `upload-media.py`, then from the
parent repo folder. Required keys:

```text
R2_ACCOUNT_ID=...
R2_ACCESS_KEY_ID=...
R2_SECRET_ACCESS_KEY=...
R2_BUCKET_NAME=personal-media
R2_PUBLIC_URL=https://<account-id>.r2.cloudflarestorage.com
API_BASE_URL=https://gallery.example.com
GALLERY_PASSWORD=your-gallery-password
# Optional: override the browser-like User-Agent sent to the Worker API
# API_USER_AGENT=Mozilla/5.0 ...
```

`R2_PUBLIC_URL` is used as the S3-compatible endpoint. Create an R2 API token with
Object Read and Write access for the bucket, and put its access key and secret in
the file.

### Backends

- `auto` (default): uses Wrangler when installed, otherwise the Worker HTTP API.
- `d1`: writes D1 through `wrangler d1 execute --remote`; required for videos.
- `api`: logs in with `GALLERY_PASSWORD`, uses `/api/images/by-hash/:hash`,
  `/api/images/import`, and the collections API. Good for machines with only Python.

### Usage

```sh
# Dry run: inspect dates, dimensions, paths, no writes
scripts/upload-media.py --by "Your Name" --dry-run ~/Pictures/2026

# Photos from a Mac with Wrangler installed
scripts/upload-media.py --by "Your Name" --collection "Trip 2026" ~/Pictures/2026

# Photos from a Python-only machine (Windows example)
py -3 -u .\upload-media.py --by "Your Name" --backend api --workers 4 ^
  --collection "Family" "C:\Users\You\Pictures\2026"

# Videos (Wrangler + ffmpeg/ffprobe required)
scripts/upload-media.py --by "Your Name" ~/Movies/clips

# Large batch with parallel uploads and progress log
scripts/upload-media.py --by "Your Name" --backend api --workers 4 ^
  --collection "Archive" "C:\Users\You\Pictures\All" 2>&1 | Tee-Object upload.log
```

On Windows, put `upload-media.py` and `.env` in the same folder, for example
`C:\gallery\upload-media.py` and `C:\gallery\.env`, then run from that folder.
The script tolerates Windows paths, CRLF line endings, and UTF-8 BOMs from Notepad.

Options:

| Option | Meaning |
|---|---|
| `--by NAME` | Display name recorded as uploader (`uploaded_by`) |
| `-c`, `--collection NAME` | Add uploads to a collection by name or slug; repeatable |
| `--backend auto\|d1\|api` | Metadata backend (default `auto`) |
| `--workers N` | Parallel uploads, 1 to 16 (default 1; try 4 for large photo sets) |
| `--prefix PREFIX` | R2 key prefix for uploaded originals |
| `--preset NAME` | x264 preset for playback MP4 (default `medium`) |
| `--skip-playback` | Do not create playback MP4s for videos |
| `--db NAME` | D1 database name for the `d1` backend |
| `--bucket NAME` | Override `R2_BUCKET_NAME` |
| `--dry-run` | Print the plan without writing to R2 or D1 |

Supported extensions are `.jpg`, `.jpeg`, `.png`, `.gif`, `.webp`, `.avif`, `.mp4`,
`.webm`, `.mov`, and `.m4v`. HEIC is not supported by the gallery.

Uploads are resumable: if the machine sleeps or the command stops, rerun the same
command and completed files are skipped. Progress prints every 25 files on large
batches. If Cloudflare returns `403` with error `1010` (browser integrity block), set
`API_USER_AGENT` in `.env` to a normal browser User-Agent string, or add a WAF skip
rule for `/api/*` scoped to your IP.

## Free plan limits and safety

The design stays inside Cloudflare's free tiers: 10 GB of R2 storage, 100k Worker
requests per day, and 10 ms CPU per request. Thumbnails are pre-generated on the
uploader so the Worker only streams R2 objects and caches them; a 24 MP on-demand
transform would cost 68-266 ms CPU and fail with error 1102. The app footer shows
live usage. See [docs/PRD.md](docs/PRD.md) and [AGENTS.md](AGENTS.md) for design
constraints.

Platform guardrails for this project: no Durable Objects, Queues, Cron Triggers, KV,
or Cloudflare Access. Images are never resized inside the Worker; variants are built
at upload time and cached in the Cache API.

Security invariants:

- The session token lives only in the httpOnly `sg_session` cookie, never in
  JavaScript-accessible storage.
- `JWT_SECRET` and `GALLERY_PASSWORD_HASH` are Wrangler secrets; local values stay
  in gitignored `.dev.vars`.
- The display name (`sg_display_name` in localStorage, sent as `X-Gallery-User`) is
  attribution only and never grants access.
- R2 keys are generated server-side and never derived from user filenames.
- The session gate runs before every `/api/*` route except `/api/health` and
  `/api/auth/*`, and before all `/media/*` routes. Public share media uses a scoped
  share token.
- Deletion is soft only. Routes set `deleted_at` and `deleted_by`; the single hard
  delete path is the lazy 30-day purge. D1 Time Travel is an additional metadata
  backstop.

To log every device out, rotate the session signing key:

```sh
openssl rand -base64 32 | npx wrangler secret put JWT_SECRET
```

## Project layout

```text
src/client/          React SPA, views, components, PWA registration
src/worker/          Worker entry, routes, middleware, D1 queries, R2/media helpers
migrations/          Canonical D1 schema migrations
scripts/             CLI uploader, password helper, icon generation
docs/PRD.md          Product requirements and design rationale
wrangler.jsonc       Worker, bindings, routes, and vars
```

## License

[MIT](LICENSE). Icons from [Octicons](https://github.com/primer/octicons) (MIT).
Designed by [bzwrd](https://bzwrd.co.uk).
