#!/usr/bin/env python3
"""Rebuild high-bitrate video playback renditions with the 720p / 3 Mbps cap.

The uploader now creates 720p H.264 playback MP4s capped at about 3 Mbps. Older
uploads used 1080p CRF 23, which produced some 8 to 12 Mbps files that buffer on
normal connections. This script finds live videos whose playback rendition is
above the bitrate threshold, re-encodes them from the original, uploads a new
versioned playback key (so cached copies are not stale), updates
playback_r2_key in D1, and deletes the old object.

Examples:
  scripts/reencode-playback.py --db personal-gallery-db --source-dir ~/cloud_data --dry-run
  scripts/reencode-playback.py --db personal-gallery-db --source-dir ~/cloud_data
"""
from __future__ import annotations

import argparse
import importlib.util
import os
import pathlib
import sys
import tempfile
import time

SCRIPT_DIR = pathlib.Path(__file__).resolve().parent


def load_uploader():
    spec = importlib.util.spec_from_file_location("upload_media", SCRIPT_DIR / "upload-media.py")
    if spec is None or spec.loader is None:
        raise SystemExit("Could not load upload-media.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def main() -> None:
    uploader = load_uploader()
    uploader.load_env()

    parser = argparse.ArgumentParser(description="Re-encode high-bitrate video playback renditions.")
    parser.add_argument("--db", default="personal-gallery-db", help="D1 database name")
    parser.add_argument("--bucket", default=None, help="R2 bucket name (default: R2_BUCKET_NAME)")
    parser.add_argument(
        "--source-dir",
        default=None,
        help="Folder containing original video files (matched by original_name); downloads from R2 if missing",
    )
    parser.add_argument(
        "--min-bitrate-mbps",
        type=float,
        default=3.5,
        help="Re-encode playback files at or above this bitrate (default 3.5)",
    )
    parser.add_argument(
        "--preset", default="medium", help="x264 preset for playback renditions (default: medium)"
    )
    parser.add_argument("--limit", type=int, default=None, help="Only inspect first N videos")
    parser.add_argument("--dry-run", action="store_true", help="Print what would be re-encoded")
    args = parser.parse_args()

    for key in ("R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY"):
        if not os.environ.get(key):
            raise SystemExit(f"Missing {key} in environment or .env")
    bucket = args.bucket or os.environ.get("R2_BUCKET_NAME")
    endpoint = os.environ.get("R2_PUBLIC_URL") or (
        f"https://{os.environ.get('R2_ACCOUNT_ID', '')}.r2.cloudflarestorage.com"
    )
    if not bucket or not endpoint or "<account>" in endpoint:
        raise SystemExit("Missing R2 bucket/endpoint configuration (.env).")

    tools = uploader.Tooling()
    gallery = uploader.Gallery(
        tools,
        bucket=bucket,
        db=args.db,
        endpoint=endpoint.rstrip("/"),
        backend="d1",
    )

    rows = gallery.d1_query(
        "SELECT id, original_name, r2_key, playback_r2_key FROM images "
        "WHERE deleted_at IS NULL AND content_type LIKE 'video/%' "
        "AND playback_r2_key IS NOT NULL ORDER BY created_at;"
    )
    if args.limit is not None:
        rows = rows[: args.limit]
    source_dir = pathlib.Path(args.source_dir).expanduser() if args.source_dir else None
    print(f"Found {len(rows)} live video(s) with playback renditions in {args.db} ({bucket}).")

    reencoded = 0
    skipped = 0
    failed = 0
    for row in rows:
        original_key = row["r2_key"]
        playback_key = row["playback_r2_key"]
        size = gallery.r2_size(playback_key)
        local_source = source_dir / row["original_name"] if source_dir else None

        with tempfile.TemporaryDirectory(prefix="gallery-reencode-") as tmp:
            tmp_dir = pathlib.Path(tmp)
            if local_source and local_source.is_file():
                src = local_source
            else:
                src = tmp_dir / (pathlib.Path(original_key).suffix or ".mp4")
                if not args.dry_run:
                    print(f"  downloading original {original_key} for {row['original_name']}...")
                    gallery.r2_get_file(original_key, src)

            if size is None:
                print(f"SKIP {row['original_name']}: playback object missing ({playback_key})")
                skipped += 1
                continue

            if src.is_file():
                _, _, duration = uploader.ffprobe_info(tools, src)
            else:
                duration = None
            bitrate = (size * 8 / 1_000_000 / duration) if duration and duration > 0 else 0.0
            label = f"{row['original_name']} ({size / 1_048_576:.1f} MB, {bitrate:.2f} Mbps)"
            if bitrate and bitrate < args.min_bitrate_mbps:
                print(f"SKIP {label}: below {args.min_bitrate_mbps} Mbps")
                skipped += 1
                continue
            if not bitrate:
                print(f"SKIP {label}: duration unknown; pass --source-dir to inspect")
                skipped += 1
                continue

            if args.dry_run:
                print(f"WOULD RE-ENCODE {label}")
                continue

            directory = original_key.rpartition("/")[0]
            prefix = f"{directory}/" if directory else ""
            new_key = f"{prefix}{row['id']}.playback.v2.mp4"
            out = tmp_dir / "playback.mp4"
            started = time.time()
            print(f"RE-ENCODING {label} -> {new_key} (preset {args.preset})...")
            try:
                uploader.make_playback(tools, src, out, args.preset)
                new_size = out.stat().st_size
                new_mbps = (new_size * 8 / 1_000_000 / duration) if duration else 0.0
                print(f"  built {new_size / 1_048_576:.1f} MB ({new_mbps:.2f} Mbps) in {time.time() - started:.0f}s")
                gallery.r2_put(new_key, out, "video/mp4")
                now = int(time.time() * 1000)
                gallery.d1_exec(
                    f"UPDATE images SET playback_r2_key = {uploader.sql_quote(new_key)}, "
                    f"updated_at = {now} WHERE id = {uploader.sql_quote(row['id'])};"
                )
                if playback_key != new_key:
                    gallery.r2_rm(playback_key)
                reencoded += 1
                print(f"  done: {row['original_name']}")
            except Exception as err:  # noqa: BLE001
                failed += 1
                print(f"FAILED {row['original_name']}: {err}", file=sys.stderr)

    print(f"Re-encoded {reencoded}, skipped {skipped}, failed {failed} of {len(rows)}.")
    if failed:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
