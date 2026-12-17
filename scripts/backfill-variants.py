#!/usr/bin/env python3
"""Generate and upload thumb/full JPEG variants for existing photos in R2.

The Worker serves pre-generated variants from R2 instead of transforming on
demand, because an Images binding transform of a 24 MP original costs
68-266 ms of CPU against the Workers Free 10 ms per-request limit.

Examples:
  scripts/backfill-variants.py --db shared-gallery-db
  scripts/backfill-variants.py --db shared-gallery-db --workers 4 --skip-existing
"""
from __future__ import annotations

import argparse
import concurrent.futures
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

    parser = argparse.ArgumentParser(description="Backfill photo thumb/full variants in R2.")
    parser.add_argument("--db", default="shared-gallery-db", help="D1 database name")
    parser.add_argument("--bucket", default=None, help="R2 bucket name (default: R2_BUCKET_NAME)")
    parser.add_argument("--workers", type=int, default=4, help="Parallel workers (default 4)")
    parser.add_argument(
        "--skip-existing",
        action="store_true",
        help="Skip photos whose thumb and full variants already exist in R2",
    )
    parser.add_argument("--limit", type=int, default=None, help="Only process first N photos")
    parser.add_argument("--dry-run", action="store_true", help="List what would be processed")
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
        "SELECT id, r2_key, original_name, content_type FROM images "
        "WHERE deleted_at IS NULL AND content_type LIKE 'image/%' ORDER BY created_at;"
    )
    if args.limit is not None:
        rows = rows[: args.limit]
    print(f"Found {len(rows)} live photo(s) in {args.db} ({bucket}).")

    if args.dry_run:
        for row in rows:
            keys = uploader.variant_keys_for(row["r2_key"])
            print(f"  would build {keys['thumb']} + {keys['full']} from {row['r2_key']}")
        return

    done = 0
    skipped = 0
    failed = 0
    total = len(rows)

    def process(row: dict) -> str:
        original_key = row["r2_key"]
        keys = uploader.variant_keys_for(original_key)
        if args.skip_existing and all(gallery.r2_exists(k) for k in keys.values()):
            return "skipped"
        ext = pathlib.Path(original_key).suffix.lower() or ".jpg"
        with tempfile.TemporaryDirectory(prefix="gallery-backfill-") as tmp:
            tmp_dir = pathlib.Path(tmp)
            src = tmp_dir / f"original{ext}"
            gallery.r2_get_file(original_key, src)
            variants = uploader.make_image_variants(tools, src, tmp_dir, row["id"])
            if variants is None:
                raise RuntimeError("no variant tool found (sips, ffmpeg, or Pillow)")
            for variant_name in ("thumb", "full"):
                out = variants[variant_name]
                size = out.stat().st_size
                if size > 2 * 1024 * 1024:
                    raise RuntimeError(f"{variant_name} variant is {size} bytes, over 2 MB cap")
                gallery.r2_put(keys[variant_name], out, "image/jpeg")
        return "done"

    def run_row(row: dict) -> tuple[dict, str, str | None]:
        try:
            return row, process(row), None
        except Exception as err:  # noqa: BLE001
            return row, "failed", str(err)

    started = time.time()

    def record(row: dict, status: str, error: str | None) -> None:
        nonlocal done, skipped, failed, processed
        processed += 1
        if status == "done":
            done += 1
        elif status == "skipped":
            skipped += 1
        else:
            failed += 1
            print(f"FAILED {row.get('original_name')} ({row['r2_key']}): {error}", file=sys.stderr)
        if processed % 25 == 0 or processed == total:
            print(
                f"-- progress: {processed}/{total} (built {done}, skipped {skipped}, "
                f"failed {failed}) in {time.time() - started:.0f}s",
                flush=True,
            )

    processed = 0
    if args.workers > 1:
        with concurrent.futures.ThreadPoolExecutor(max_workers=args.workers) as pool:
            futures = [pool.submit(run_row, row) for row in rows]
            for future in concurrent.futures.as_completed(futures):
                record(*future.result())
    else:
        for row in rows:
            record(*run_row(row))
    elapsed = time.time() - started
    print(
        f"Variants built {done}, skipped {skipped}, failed {failed} "
        f"of {total} in {elapsed:.1f}s."
    )
    if failed:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
