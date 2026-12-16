#!/usr/bin/env python3
"""Upload photos/videos to the Cloudflare Shared Gallery R2+D1 setup.

What it does:
- Photos: uploads original to R2 and inserts a D1 row.
- Videos: uploads original to R2, creates a web playback MP4, uploads playback,
  and inserts a D1 row linked to playback_r2_key.
- Skips DB insert if the same r2_key already exists.

Requires: wrangler (authenticated), ffmpeg (for videos), python3.
Optional: ffprobe for video dimensions/duration metadata (not stored currently).

Examples:
  scripts/upload-media.py --env personal ./photo.jpg ./clip.mov
  scripts/upload-media.py --env wedding --by pvcodes ~/Downloads/*.mp4
"""
from __future__ import annotations

import argparse
import json
import mimetypes
import os
import pathlib
import shlex
import subprocess
import sys
import time
import uuid

ENVS = {
    "personal": {"bucket": "personal-media", "db": "personal-gallery-db", "wrangler_env": "personal"},
    "wedding": {"bucket": "sujeet-wedding", "db": "shared-gallery-db", "wrangler_env": "sujeet-wedding"},
    "default": {"bucket": "sujeet-wedding", "db": "shared-gallery-db", "wrangler_env": ""},
}

IMAGE_EXTS = {".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".gif": "image/gif", ".webp": "image/webp", ".avif": "image/avif"}
VIDEO_EXTS = {".mp4": "video/mp4", ".webm": "video/webm", ".mov": "video/quicktime", ".m4v": "video/x-m4v"}


def run(cmd: str, *, check=True, capture=True) -> subprocess.CompletedProcess:
    r = subprocess.run(cmd, shell=True, text=True, capture_output=capture)
    if check and r.returncode != 0:
        if capture:
            sys.stderr.write(r.stdout + "\n" + r.stderr + "\n")
        raise SystemExit(f"Command failed ({r.returncode}): {cmd}")
    return r


def sql_quote(s: str | None) -> str:
    if s is None:
        return "NULL"
    return "'" + s.replace("'", "''") + "'"


def detect_type(path: pathlib.Path) -> str:
    ext = path.suffix.lower()
    if ext in IMAGE_EXTS:
        return IMAGE_EXTS[ext]
    if ext in VIDEO_EXTS:
        return VIDEO_EXTS[ext]
    mt, _ = mimetypes.guess_type(path.name)
    if mt and (mt.startswith("image/") or mt.startswith("video/")):
        return mt
    raise SystemExit(f"Unsupported file type: {path}")


def ffprobe_dims(path: pathlib.Path) -> tuple[int | None, int | None]:
    try:
        r = run(
            "ffprobe -v error -select_streams v:0 -show_entries stream=width,height "
            f"-of json {shlex.quote(str(path))}",
            check=False,
        )
        if r.returncode != 0:
            return None, None
        data = json.loads(r.stdout or "{}")
        streams = data.get("streams") or []
        if not streams:
            return None, None
        w = streams[0].get("width")
        h = streams[0].get("height")
        return (int(w) if w else None, int(h) if h else None)
    except Exception:
        return None, None


def image_dims(path: pathlib.Path) -> tuple[int | None, int | None]:
    # Best-effort using ffprobe (works for images too when installed).
    return ffprobe_dims(path)


def make_playback(src: pathlib.Path, out: pathlib.Path) -> None:
    vf = "scale='min(1920,iw)':'min(1080,ih)':force_original_aspect_ratio=decrease"
    base = f"ffmpeg -y -i {shlex.quote(str(src))} -vf \"{vf}\" -map 0:v:0 -map 0:a? -c:v libx264 -preset slow -crf 23 -profile:v high -level 4.1 -movflags +faststart"
    # Try with audio, then without audio (some files have broken/missing audio streams).
    cmds = [
        base + f" -c:a aac -b:a 128k -ac 2 {shlex.quote(str(out))}",
        base + f" -an {shlex.quote(str(out))}",
    ]
    last = None
    for cmd in cmds:
        last = run(cmd, check=False, capture=True)
        if last.returncode == 0 and out.exists() and out.stat().st_size > 0:
            return
    if last:
        sys.stderr.write((last.stderr or '')[-2000:] + "\n")
    raise SystemExit("ffmpeg failed to create playback rendition")


def wrangler_base(env_cfg: dict) -> str:
    return "npx wrangler"


def d1_execute(env_cfg: dict, sql: str) -> None:
    env_flag = f" --env {shlex.quote(env_cfg['wrangler_env'])}" if env_cfg["wrangler_env"] else ""
    cmd = f"{wrangler_base(env_cfg)} d1 execute {shlex.quote(env_cfg['db'])} --remote{env_flag} --command {shlex.quote(sql)}"
    run(cmd)


def r2_put(env_cfg: dict, key: str, file: pathlib.Path, content_type: str) -> None:
    # bucket/key syntax for wrangler r2 object put
    target = f"{env_cfg['bucket']}/{key}"
    cmd = (
        f"{wrangler_base(env_cfg)} r2 object put {shlex.quote(target)} "
        f"--file {shlex.quote(str(file))} --remote --content-type {shlex.quote(content_type)}"
    )
    run(cmd)


def main() -> None:
    ap = argparse.ArgumentParser(description="Upload media to Shared Gallery (R2 + D1) with video playback renditions.")
    ap.add_argument("files", nargs="+", help="Photo/video files to upload")
    ap.add_argument("--env", choices=sorted(ENVS.keys()), default="personal", help="Target app environment (default: personal)")
    ap.add_argument("--by", default="local-upload", help="uploaded_by display name")
    ap.add_argument("--prefix", default="", help="Optional key prefix (e.g. videos/2026)")
    ap.add_argument("--dry-run", action="store_true", help="Print actions without uploading/inserting")
    args = ap.parse_args()

    env_cfg = ENVS[args.env]
    uploaded = 0

    for raw in args.files:
        path = pathlib.Path(raw).expanduser().resolve()
        if not path.is_file():
            print(f"SKIP missing: {path}")
            continue

        content_type = detect_type(path)
        ext = path.suffix.lower() or (".mp4" if content_type.startswith("video/") else ".jpg")
        media_id = str(uuid.uuid4())
        prefix = args.prefix.strip("/ ")
        base_key = f"{prefix + '/' if prefix else ''}{media_id}{ext}"
        name = path.name[:200].replace("'", "''")
        size = path.stat().st_size
        now = int(time.time() * 1000)
        width, height = (None, None)
        playback_key = None

        if content_type.startswith("image/"):
            width, height = image_dims(path)
        else:
            width, height = ffprobe_dims(path)

        print(f"\n==> {path.name} ({content_type}, {size} bytes)")
        print(f"    r2_key: {base_key}")

        if args.dry_run:
            continue

        # Upload original
        r2_put(env_cfg, base_key, path, content_type)
        print("    uploaded original")

        # Video playback rendition
        if content_type.startswith("video/"):
            playback_out = pathlib.Path(f"/tmp/{media_id}.playback.mp4")
            try:
                make_playback(path, playback_out)
                playback_key = f"{(prefix + '/' if prefix else '')}{media_id}.playback.mp4"
                r2_put(env_cfg, playback_key, playback_out, "video/mp4")
                print(f"    uploaded playback: {playback_key}")
            finally:
                if playback_out.exists():
                    playback_out.unlink()

        # Insert DB row
        sql = (
            "INSERT OR IGNORE INTO images "
            "(id, r2_key, playback_r2_key, original_name, content_type, size_bytes, width, height, caption, uploaded_by, taken_at, camera, created_at, updated_at) "
            f"VALUES ({sql_quote(media_id)}, {sql_quote(base_key)}, {sql_quote(playback_key)}, {sql_quote(name)}, {sql_quote(content_type)}, {size}, "
            f"{width if width is not None else 'NULL'}, {height if height is not None else 'NULL'}, NULL, {sql_quote(args.by)}, NULL, NULL, {now}, {now});"
        )
        d1_execute(env_cfg, sql)
        print("    inserted D1 row")
        uploaded += 1

    print(f"\nDone. Uploaded {uploaded} file(s).")


if __name__ == "__main__":
    main()
