# Agent operating notes — Shared Gallery

Rules for any coding agent (or human) working in this repo. They exist because the app
must keep running on the **Cloudflare Workers Free plan**.

## Free-plan guardrails

- Do not introduce Durable Objects, Queues, Cron Triggers, KV, Cloudflare Access, or
  any paid feature. The allowed services are exactly: Workers (with Static Assets),
  R2, D1, and Images transformations via the `IMAGES` binding.
- **Never resize images inside the Worker.** An Images binding transform
  (`env.IMAGES.input(obj.body)…`) also counts toward Worker CPU and costs
  68-266 ms for a 24 MP original, far over the 10 ms Free limit (error 1102).
  Generate the 480w/1600w JPEG variants on the uploader (browser canvas in
  `src/client/lib/imageVariants.ts`, or `scripts/upload-media.py`) and store
  them in R2 beside the original (`<id>.thumb.jpg`, `<id>.full.jpg`). The media
  route only streams them. `scripts/backfill-variants.py` fills in older photos.
- **Always cache media variants in the Cache API** (`caches.default`): check the
  cache first, stream from R2 on a miss, `cache.put` before returning. Missing
  variants fall back to serving the original (short-lived cache), never an
  on-demand resize.
- Do NOT enable the platform Worker response cache (`"cache": { "enabled": true }` in
  wrangler.jsonc) even though the Images docs suggest it: it serves cached responses
  **without running the Worker**, which would bypass the session gate on `/media/*`.
  Caching must stay inside the gated Worker.
- Stream originals end to end; never buffer a whole file into memory (128 MB cap).
  Keep the media route's fallback to serving the original when a variant is missing.

## Security invariants

- The session token lives only in an httpOnly cookie (`sg_session`). Never write it
  to localStorage or expose it to client JavaScript.
- `JWT_SECRET` and `GALLERY_PASSWORD_HASH` are set with `wrangler secret put` and read
  from `env`. Never commit secrets; local values live in `.dev.vars` (gitignored).
- The display name (`sg_display_name` in localStorage, sent as the `X-Gallery-User`
  header) is **attribution only, never authorization**. Sanitize it server-side
  (`src/worker/lib/displayName.ts`), store it as `uploaded_by` / `added_by` /
  `created_by`, and never branch access decisions on it. Do not confuse it with the
  session cookie.
- Generate R2 keys server-side (`src/worker/lib/r2.ts`); never derive a key from a
  user-supplied filename.
- The session gate (`src/worker/middleware.ts`) runs before every `/api/*` route
  except `/api/health` and `/api/auth/*`, and before all `/media/*`. Keep API and
  media routes registered ahead of the static asset fallback (`run_worker_first`).

## Conventions

- Keep read endpoints and mutation endpoints cleanly separated so a public read mode
  is a later config change, not a refactor.
- `migrations/` is the canonical schema; `src/worker/db/schema.sql` is a generated
  convenience copy — update both when the schema changes, via a new migration file.
- Check platform behaviour against the Cloudflare docs (append `index.md` to a docs
  URL for markdown) rather than guessing binding APIs.
- Verify each phase of work with the local dev server (`npm run dev`) before
  deploying. `npm run check` must pass.
- Commit at the end of every phase of work with a message naming the phase.

## Deletion invariant

- Image deletion is SOFT: routes must only ever set deleted_at/deleted_by. The one
  hard-delete path is `purgeExpiredDeletions` (30-day lazy purge). Never add a
  user-facing permanent delete; the recovery window is the defence against a leaked
  shared password. All live queries must filter `deleted_at IS NULL`.

## Branding

- The footer credit ("Designed by bzwrd") follows the bzwrd brand pack
  (github.com/pvcodes/bzwrd-brand-pack, private): wordmark always lowercase, one
  blinking Volt (#CCFF00) caret as the only accent, link to bzwrd.co.uk kept. Styles
  live in styles.css under .bzwrd-credit; do not rebuild by hand.
- bzwrd house style: no em dashes in any user-visible copy. Use a comma, colon, full
  stop, or rephrase.
- UI icons are inline SVGs extracted from GitHub Octicons (MIT) in
  src/client/components/icons.tsx; no emoji glyphs in the UI. The app logo source is
  brand/logo-source.png; regenerate PWA icons with scripts/mk-icons.sh.

<!-- dgc-policy-v11 -->
# Dual-Graph Context Policy

This project uses a local dual-graph MCP server for efficient context retrieval.

## MANDATORY: Always follow this order

1. **Call `graph_continue` first** — before any file exploration, grep, or code reading.

2. **If `graph_continue` returns `needs_project=true`**: call `graph_scan` with the
   current project directory (`pwd`). Do NOT ask the user.

3. **If `graph_continue` returns `skip=true`**: project has fewer than 5 files.
   Do NOT do broad or recursive exploration. Read only specific files if their names
   are mentioned, or ask the user what to work on.

4. **Read `recommended_files`** using `graph_read` — **one call per file**.
   - `graph_read` accepts a single `file` parameter (string). Call it separately for each
     recommended file. Do NOT pass an array or batch multiple files into one call.
   - `recommended_files` may contain `file::symbol` entries (e.g. `src/auth.ts::handleLogin`).
     Pass them verbatim to `graph_read(file: "src/auth.ts::handleLogin")` — it reads only
     that symbol's lines, not the full file.
   - Example: if `recommended_files` is `["src/auth.ts::handleLogin", "src/db.ts"]`,
     call `graph_read(file: "src/auth.ts::handleLogin")` and `graph_read(file: "src/db.ts")`
     as two separate calls (they can be parallel).

5. **Check `confidence` and obey the caps strictly:**
   - `confidence=high` -> Stop. Do NOT grep or explore further.
   - `confidence=medium` -> If recommended files are insufficient, call `fallback_rg`
     at most `max_supplementary_greps` time(s) with specific terms, then `graph_read`
     at most `max_supplementary_files` additional file(s). Then stop.
   - `confidence=low` -> Call `fallback_rg` at most `max_supplementary_greps` time(s),
     then `graph_read` at most `max_supplementary_files` file(s). Then stop.

## Token Usage

A `token-counter` MCP is available for tracking live token usage.

- To check how many tokens a large file or text will cost **before** reading it:
  `count_tokens({text: "<content>"})`
- To log actual usage after a task completes (if the user asks):
  `log_usage({input_tokens: <est>, output_tokens: <est>, description: "<task>"})`
- To show the user their running session cost:
  `get_session_stats()`

Live dashboard URL is printed at startup next to "Token usage".

## Rules

- Do NOT use `rg`, `grep`, or bash file exploration before calling `graph_continue`.
- Do NOT do broad/recursive exploration at any confidence level.
- `max_supplementary_greps` and `max_supplementary_files` are hard caps - never exceed them.
- Do NOT dump full chat history.
- Do NOT call `graph_retrieve` more than once per turn.
- After edits, call `graph_register_edit` with the changed files. Use `file::symbol` notation (e.g. `src/auth.ts::handleLogin`) when the edit targets a specific function, class, or hook.

## Context Store

Whenever you make a decision, identify a task, note a next step, fact, or blocker during a conversation, call `graph_add_memory`.

**To add an entry:**
```
graph_add_memory(type="decision|task|next|fact|blocker", content="one sentence max 15 words", tags=["topic"], files=["relevant/file.ts"])
```

**Do NOT write context-store.json directly** — always use `graph_add_memory`. It applies pruning and keeps the store healthy.

**Rules:**
- Only log things worth remembering across sessions (not every minor detail)
- `content` must be under 15 words
- `files` lists the files this decision/task relates to (can be empty)
- Log immediately when the item arises — not at session end

## Session End

When the user signals they are done (e.g. "bye", "done", "wrap up", "end session"), proactively update `CONTEXT.md` in the project root with:
- **Current Task**: one sentence on what was being worked on
- **Key Decisions**: bullet list, max 3 items
- **Next Steps**: bullet list, max 3 items

Keep `CONTEXT.md` under 20 lines total. Do NOT summarize the full conversation — only what's needed to resume next session.
