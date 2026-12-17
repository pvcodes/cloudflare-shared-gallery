#!/usr/bin/env python3
"""Push photos and videos from your Mac into the personal Shared Gallery.

For every file:
   photo: upload the original to R2, generate and upload 480w/1600w JPEG
          variants beside it (<id>.thumb.jpg, <id>.full.jpg) using local
          sips, ffmpeg, or Pillow, then insert the images row in D1.
   video: upload the original to R2, build a 1080p H.264 faststart playback MP4
          and upload it as <id>.playback.mp4, extract a JPEG preview frame to
          video-thumbnails/<id>.jpg, then insert the images row (with
          playback_r2_key) and the video_thumbnails row in D1.

Large files bypass the Worker completely: R2 uploads go straight to the bucket
via the S3 API using a pure-Python SigV4 client (no aws CLI needed), so a 1 GB
video is fine.

Photo-only machines need ONLY python3 + the repo .env. Metadata can be written
either through `wrangler d1 execute --remote` (backend d1, auto-selected when
wrangler is installed) or through the deployed Worker HTTP API (backend api,
needs GALLERY_PASSWORD in .env; uses API_BASE_URL). Videos additionally need
ffmpeg/ffprobe and the d1 backend; photos need neither.

R2 credentials are read from .env (next to this script, or the repo root):
  R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET_NAME,
  R2_PUBLIC_URL (S3 endpoint, defaults to https://<account>.r2.cloudflarestorage.com)
  API_BASE_URL + GALLERY_PASSWORD (for --backend api)
  API_USER_AGENT (optional override if Cloudflare blocks the default UA)

Examples:
  scripts/upload-media.py --by pvcodes ~/Pictures/trip/*.jpg
  scripts/upload-media.py --by pvcodes ~/Movies/clip.mov
  scripts/upload-media.py --by pvcodes --collection "Trip 2026" ~/Pictures/trip/*.jpg
  scripts/upload-media.py --by pvcodes --backend api --workers 4 ~/Photos
  scripts/upload-media.py --by pvcodes --dry-run ~/Pictures/2026
"""
from __future__ import annotations

import argparse
import concurrent.futures
import datetime
import hashlib
import hmac
import http.client
import json
import mimetypes
import os
import pathlib
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import threading
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
import uuid

SCRIPT_DIR = pathlib.Path(__file__).resolve().parent
ROOT = SCRIPT_DIR.parent

IMAGE_EXTS = {
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".png": "image/png",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".avif": "image/avif",
}
VIDEO_EXTS = {
    ".mp4": "video/mp4",
    ".webm": "video/webm",
    ".mov": "video/quicktime",
    ".m4v": "video/x-m4v",
}
ALLOWED_EXTS = {**IMAGE_EXTS, **VIDEO_EXTS}

MAX_THUMBNAIL_BYTES = 500_000

def api_user_agent() -> str:
    """Cloudflare browser-integrity (error 1010) rejects Python's default UA."""
    return os.environ.get("API_USER_AGENT") or (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
        "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
    )


def load_env() -> None:
    """Load KEY=VALUE pairs from .env without overriding the shell.

    Looks next to this script first, then in the parent (repo root) directory,
    so the script works both inside the repo scripts/ folder and copied
    standalone beside a .env file.
    """
    candidates = []
    for directory in (SCRIPT_DIR, ROOT):
        candidate = directory / ".env"
        if candidate not in candidates:
            candidates.append(candidate)
    for env_path in candidates:
        if not env_path.is_file():
            continue
        # utf-8-sig tolerates the BOM Windows Notepad may add when saving .env
        for raw in env_path.read_text(encoding="utf-8-sig").splitlines():
            line = raw.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, value = line.split("=", 1)
            key = key.strip()
            value = value.strip()
            if len(value) >= 2 and value[0] == value[-1] and value[0] in "'\"":
                value = value[1:-1]
            os.environ.setdefault(key, value)


def find_optional(name: str, candidates: list[pathlib.Path] | None = None) -> str | None:
    for candidate in candidates or []:
        if candidate.is_file() and os.access(candidate, os.X_OK):
            return str(candidate)
    return shutil.which(name)


class Tooling:
    """External helpers. None are required for photos when the HTTP API is used."""

    def __init__(self) -> None:
        self.aws = find_optional("aws", [pathlib.Path.home() / ".local" / "bin" / "aws"])
        self.wrangler = find_optional(
            "wrangler",
            [
                ROOT / "node_modules" / ".bin" / "wrangler",
                pathlib.Path("/opt/homebrew/bin/wrangler"),
            ],
        )
        self.ffmpeg = find_optional("ffmpeg", [pathlib.Path("/opt/homebrew/bin/ffmpeg")])
        self.ffprobe = find_optional("ffprobe", [pathlib.Path("/opt/homebrew/bin/ffprobe")])
        self.sips = shutil.which("sips")

    def require(self, name: str) -> str:
        value = getattr(self, name)
        if not value:
            raise SystemExit(
                f"Missing required command: {name}. Install it and make sure it is on PATH."
            )
        return value


def run(cmd: list[str], *, env: dict[str, str] | None = None) -> subprocess.CompletedProcess[str]:
    return subprocess.run(cmd, text=True, capture_output=True, env=env)


def detect_type(path: pathlib.Path) -> str | None:
    ext = path.suffix.lower()
    if ext in ALLOWED_EXTS:
        return ALLOWED_EXTS[ext]
    guessed, _ = mimetypes.guess_type(path.name)
    if guessed in ALLOWED_EXTS.values():
        return guessed
    return None


def collect_files(args: list[str]) -> list[pathlib.Path]:
    files: list[pathlib.Path] = []
    for raw in args:
        path = pathlib.Path(raw).expanduser().resolve()
        if path.is_dir():
            for child in sorted(path.rglob("*")):
                if child.is_file() and child.suffix.lower() in ALLOWED_EXTS:
                    files.append(child)
        elif path.is_file():
            files.append(path)
        else:
            print(f"SKIP missing: {path}")
    return files


def sha256_file(path: pathlib.Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def sql_quote(value: str | None) -> str:
    if value is None:
        return "NULL"
    return "'" + value.replace("'", "''") + "'"


def sanitize_name(name: str) -> str:
    cleaned = "".join(ch for ch in name if ch >= " " and ch != "\x7f")
    cleaned = cleaned.replace("/", "_").replace("\\", "_").strip()
    return (cleaned or "media")[:200]


EMPTY_SHA256 = hashlib.sha256(b"").hexdigest()


def _hmac_sha256(key: bytes, message: str) -> bytes:
    return hmac.new(key, message.encode("utf-8"), hashlib.sha256).digest()


class Gallery:
    """Storage + metadata writer.

    Metadata backends:
      d1  - via `wrangler d1 execute --remote` (current Mac setup)
      api - via the deployed Worker HTTP API using GALLERY_PASSWORD + API_BASE_URL
            (no wrangler / Node / aws CLI needed)

    R2 uploads always use a small pure-Python SigV4 S3 client, so `aws` is not required.
    """

    def __init__(
        self,
        tools: Tooling,
        bucket: str,
        db: str,
        endpoint: str,
        *,
        api_base: str | None = None,
        password: str | None = None,
        backend: str = "auto",
    ) -> None:
        self.tools = tools
        self.bucket = bucket
        self.db = db
        self.endpoint = endpoint.rstrip("/")
        self.access_key = os.environ["R2_ACCESS_KEY_ID"]
        self.secret_key = os.environ["R2_SECRET_ACCESS_KEY"]
        self._duplicates: dict[str, dict] | None = None
        self.display_name = "local-upload"

        if backend == "auto":
            if tools.wrangler:
                backend = "d1"
            elif api_base:
                backend = "api"
            else:
                raise SystemExit(
                    "No wrangler CLI found and API_BASE_URL is not set. "
                    "Either install/authenticate wrangler, or add API_BASE_URL and "
                    "GALLERY_PASSWORD to the .env file to use the Worker API."
                )
        self.backend = backend
        self.api_base = api_base.rstrip("/") if api_base else None
        self.session_cookie: str | None = None
        if backend == "api":
            if not self.api_base:
                raise SystemExit("API_BASE_URL is required for --backend api")
            if not password:
                raise SystemExit(
                    "GALLERY_PASSWORD is required for the Worker API backend. "
                    "Add GALLERY_PASSWORD=<gallery login password> to .env."
                )
            self.session_cookie = self._api_login(password)

    # ---- R2 (pure Python SigV4) -------------------------------------------------

    def _s3_sign(
        self,
        method: str,
        key: str,
        payload_hash: str,
        content_type: str | None,
    ) -> tuple[str, str, dict[str, str], str]:
        parsed = urllib.parse.urlparse(self.endpoint)
        if not parsed.hostname:
            raise SystemExit(f"Invalid R2 endpoint: {self.endpoint}")
        host = parsed.netloc
        base_path = parsed.path.rstrip("/")
        canonical_uri = (
            f"{base_path}/{urllib.parse.quote(self.bucket, safe='-_.~')}/"
            f"{urllib.parse.quote(key, safe='/-_.~')}"
        )
        now = datetime.datetime.now(datetime.timezone.utc)
        amz_date = now.strftime("%Y%m%dT%H%M%SZ")
        date_stamp = now.strftime("%Y%m%d")
        region = "auto"
        service = "s3"
        headers: dict[str, str] = {
            "host": host,
            "x-amz-content-sha256": payload_hash,
            "x-amz-date": amz_date,
        }
        if content_type:
            headers["content-type"] = content_type
        names = sorted(headers)
        canonical_headers = "".join(f"{name}:{headers[name].strip()}\n" for name in names)
        signed_headers = ";".join(names)
        canonical_request = "\n".join(
            [method, canonical_uri, "", canonical_headers, signed_headers, payload_hash]
        )
        scope = f"{date_stamp}/{region}/{service}/aws4_request"
        string_to_sign = "\n".join(
            [
                "AWS4-HMAC-SHA256",
                amz_date,
                scope,
                hashlib.sha256(canonical_request.encode("utf-8")).hexdigest(),
            ]
        )
        k_date = _hmac_sha256(("AWS4" + self.secret_key).encode("utf-8"), date_stamp)
        k_region = _hmac_sha256(k_date, region)
        k_service = _hmac_sha256(k_region, service)
        k_signing = _hmac_sha256(k_service, "aws4_request")
        signature = hmac.new(k_signing, string_to_sign.encode("utf-8"), hashlib.sha256).hexdigest()
        authorization = (
            f"AWS4-HMAC-SHA256 Credential={self.access_key}/{scope}, "
            f"SignedHeaders={signed_headers}, Signature={signature}"
        )
        return parsed.hostname, canonical_uri, headers, authorization

    def _r2_open(
        self,
        method: str,
        key: str,
        payload_hash: str,
        content_type: str | None = None,
    ) -> http.client.HTTPConnection:
        hostname, canonical_uri, headers, authorization = self._s3_sign(
            method, key, payload_hash, content_type
        )
        parsed = urllib.parse.urlparse(self.endpoint)
        conn_cls = http.client.HTTPSConnection if parsed.scheme == "https" else http.client.HTTPConnection
        conn = conn_cls(hostname, parsed.port, timeout=600)
        conn.putrequest(method, canonical_uri, skip_host=True, skip_accept_encoding=True)
        conn.putheader("Host", parsed.netloc)
        for name, value in headers.items():
            if name != "host":
                conn.putheader(name, value)
        conn.putheader("Authorization", authorization)
        return conn

    def r2_put(
        self,
        key: str,
        local: pathlib.Path,
        content_type: str,
        payload_hash: str | None = None,
    ) -> None:
        if payload_hash is None:
            payload_hash = sha256_file(local)
        size = local.stat().st_size
        last_error = ""
        for attempt in range(4):
            try:
                conn = self._r2_open("PUT", key, payload_hash, content_type)
                conn.putheader("Content-Length", str(size))
                conn.endheaders()
                with local.open("rb") as handle:
                    for chunk in iter(lambda: handle.read(1024 * 1024), b""):
                        conn.send(chunk)
                response = conn.getresponse()
                body = response.read()
                conn.close()
                if response.status in (200, 201, 204):
                    return
                last_error = f"HTTP {response.status}: {body[:300].decode('utf-8', 'replace')}"
                if response.status < 500 and response.status != 429:
                    break
            except (OSError, http.client.HTTPException) as err:
                last_error = str(err)
            if attempt < 3:
                time.sleep(1 + attempt)
        raise RuntimeError(f"R2 upload failed for {local.name} ({key}): {last_error}")

    def r2_exists(self, key: str) -> bool:
        return self.r2_size(key) is not None

    def r2_size(self, key: str) -> int | None:
        try:
            conn = self._r2_open("HEAD", key, EMPTY_SHA256)
            conn.endheaders()
            response = conn.getresponse()
            response.read()
            length = response.getheader("Content-Length")
            conn.close()
            if response.status != 200:
                return None
            return int(length) if length and length.isdigit() else None
        except (OSError, http.client.HTTPException):
            return None

    def r2_get_file(self, key: str, dest: pathlib.Path) -> None:
        """Download one R2 object to a local file (used by variant backfill)."""
        last_error = ""
        for attempt in range(3):
            try:
                conn = self._r2_open("GET", key, EMPTY_SHA256)
                conn.endheaders()
                response = conn.getresponse()
                if response.status == 200:
                    with dest.open("wb") as handle:
                        while True:
                            chunk = response.read(1024 * 1024)
                            if not chunk:
                                break
                            handle.write(chunk)
                    conn.close()
                    return
                body = response.read()
                conn.close()
                last_error = f"HTTP {response.status}: {body[:200].decode('utf-8', 'replace')}"
                if response.status < 500 and response.status != 429:
                    break
            except (OSError, http.client.HTTPException) as err:
                last_error = str(err)
            if attempt < 2:
                time.sleep(1 + attempt)
        raise RuntimeError(f"R2 download failed for {key}: {last_error}")

    def r2_rm(self, key: str) -> None:
        for attempt in range(3):
            try:
                conn = self._r2_open("DELETE", key, EMPTY_SHA256)
                conn.putheader("Content-Length", "0")
                conn.endheaders()
                response = conn.getresponse()
                response.read()
                conn.close()
                if response.status in (200, 202, 204, 404):
                    return
                if response.status < 500:
                    return
            except (OSError, http.client.HTTPException):
                pass
            if attempt < 2:
                time.sleep(1 + attempt)

    # ---- Worker HTTP API backend ------------------------------------------------

    def _api_login(self, password: str) -> str:
        url = f"{self.api_base}/api/auth/login"
        data = json.dumps({"password": password}).encode("utf-8")
        req = urllib.request.Request(
            url,
            data=data,
            headers={
                "Content-Type": "application/json",
                "Accept": "application/json",
                "Accept-Language": "en-US,en;q=0.9",
                "User-Agent": api_user_agent(),
            },
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=30) as response:
                cookie_headers = response.headers.get_all("Set-Cookie") or []
        except urllib.error.HTTPError as err:
            body = err.read().decode("utf-8", "replace")
            raise SystemExit(f"Gallery login failed ({err.code}): {body[:300]}")
        except urllib.error.URLError as err:
            raise SystemExit(f"Gallery login network error: {err}")
        for header in cookie_headers:
            match = re.search(r"sg_session=([^;]+)", header)
            if match:
                return match.group(1)
        raise SystemExit("Gallery login succeeded but no sg_session cookie was returned")

    def _api_request(
        self,
        method: str,
        path: str,
        payload: dict | None = None,
        *,
        allow_404: bool = False,
    ) -> object:
        assert self.api_base is not None
        url = f"{self.api_base}{path}"
        headers = {
            "Cookie": f"sg_session={self.session_cookie}",
            "X-Gallery-User": self.display_name,
            "Accept": "application/json",
            "Accept-Language": "en-US,en;q=0.9",
            "User-Agent": api_user_agent(),
        }
        data = None
        if payload is not None:
            data = json.dumps(payload).encode("utf-8")
            headers["Content-Type"] = "application/json"
        last_error = ""
        for attempt in range(4):
            req = urllib.request.Request(url, data=data, headers=headers, method=method)
            try:
                with urllib.request.urlopen(req, timeout=120) as response:
                    raw = response.read()
                    if response.status == 204 or not raw:
                        return None
                    return json.loads(raw.decode("utf-8"))
            except urllib.error.HTTPError as err:
                raw = err.read().decode("utf-8", "replace")
                if err.code == 404 and allow_404:
                    return None
                if err.code in (429, 500, 502, 503, 504) and attempt < 3:
                    time.sleep(1.5 * (attempt + 1))
                    continue
                message = raw[:300]
                try:
                    parsed = json.loads(raw)
                    if isinstance(parsed, dict):
                        message = str(parsed.get("error") or parsed.get("message") or raw[:300])
                except ValueError:
                    pass
                hint = ""
                if err.code == 403 and "1010" in raw:
                    hint = (
                        " (Cloudflare browser-integrity block. Set API_USER_AGENT in .env "
                        "to a normal browser User-Agent, or add a WAF skip rule for /api/*.)"
                    )
                raise SystemExit(
                    f"Gallery API {method} {path} failed ({err.code}): {message}{hint}"
                )
            except (urllib.error.URLError, TimeoutError, OSError) as err:
                last_error = str(err)
                if attempt < 3:
                    time.sleep(1.5 * (attempt + 1))
                    continue
                raise SystemExit(f"Gallery API {method} {path} network error: {last_error}")
        raise SystemExit(f"Gallery API {method} {path} failed: {last_error}")

    # ---- metadata backend -------------------------------------------------------

    def d1_query(self, sql: str) -> list[dict]:
        res = run(
            [self.tools.require("wrangler"), "d1", "execute", self.db, "--remote", "--json", "--command", sql]
        )
        if res.returncode != 0:
            raise SystemExit(f"D1 query failed: {res.stderr.strip() or res.stdout.strip()}")
        stdout = res.stdout
        start = stdout.find("[")
        if start == -1:
            raise SystemExit(f"Unexpected wrangler output: {stdout.strip()}")
        data = json.loads(stdout[start:])
        return data[0].get("results", []) if data else []

    def d1_exec(self, sql: str) -> None:
        res = run(
            [self.tools.require("wrangler"), "d1", "execute", self.db, "--remote", "--command", sql]
        )
        if res.returncode != 0:
            raise SystemExit(f"D1 write failed: {res.stderr.strip() or res.stdout.strip()}")

    def preload_duplicates(self) -> None:
        """Cache content hashes once so per-file dedup needs no extra D1 call."""
        if self.backend != "d1":
            return
        rows = self.d1_query(
            "SELECT id, content_hash, deleted_at FROM images WHERE content_hash IS NOT NULL;"
        )
        self._duplicates = {
            row["content_hash"]: {"id": row["id"], "deleted_at": row["deleted_at"]}
            for row in rows
            if row.get("content_hash")
        }

    def find_duplicate(self, content_hash: str) -> dict | None:
        if self.backend == "api":
            result = self._api_request(
                "GET", f"/api/images/by-hash/{content_hash}", allow_404=True
            )
            if isinstance(result, dict) and result.get("id"):
                return {"id": result["id"], "deleted_at": None}
            return None
        if self._duplicates is None:
            rows = self.d1_query(
                "SELECT id, deleted_at FROM images "
                f"WHERE content_hash = {sql_quote(content_hash)} LIMIT 1;"
            )
            return rows[0] if rows else None
        return self._duplicates.get(content_hash)

    def remember_hash(self, content_hash: str, media_id: str) -> None:
        if self._duplicates is not None:
            self._duplicates[content_hash] = {"id": media_id, "deleted_at": None}

    def api_import(self, payload: dict) -> dict:
        result = self._api_request("POST", "/api/images/import", payload)
        if not isinstance(result, dict):
            raise SystemExit("Unexpected response from /api/images/import")
        return result

    def api_add_to_collection(self, collection_id: str, image_id: str) -> None:
        self._api_request(
            "POST",
            f"/api/collections/{urllib.parse.quote(collection_id, safe='')}/images",
            {"imageIds": [image_id]},
        )

    def api_delete_image(self, image_id: str) -> None:
        self._api_request(
            "DELETE",
            f"/api/images/{urllib.parse.quote(image_id, safe='')}",
            allow_404=True,
        )

    def list_collections(self) -> list[dict]:
        if self.backend == "api":
            result = self._api_request("GET", "/api/collections")
            if isinstance(result, list):
                return result
            if isinstance(result, dict):
                items = result.get("collections") or result.get("items")
                if isinstance(items, list):
                    return items
            return []
        return self.d1_query("SELECT id, name, slug FROM collections;")

    def ensure_collection(self, spec: str, uploaded_by: str) -> tuple[dict, bool]:
        """Find a collection by name or slug, creating it when missing."""
        wanted = spec.strip()
        if not wanted:
            raise SystemExit("Collection name cannot be empty")
        for row in self.list_collections():
            if row["slug"] == wanted or row["name"].lower() == wanted.lower():
                return row, False

        name = sanitize_name(wanted)[:100]
        if self.backend == "api":
            created = self._api_request("POST", "/api/collections", {"name": name})
            if not isinstance(created, dict) or "id" not in created:
                raise SystemExit("Unexpected response while creating collection")
            return {"id": created["id"], "name": created["name"], "slug": created["slug"]}, True

        base = slugify(name)
        slugs = {row["slug"] for row in self.list_collections()}
        slug = base
        if slug in slugs:
            for n in range(2, 100):
                candidate = f"{base}-{n}"
                if candidate not in slugs:
                    slug = candidate
                    break
            else:
                slug = f"{base}-{uuid.uuid4().hex[:8]}"
        collection_id = str(uuid.uuid4())
        now = int(time.time() * 1000)
        self.d1_exec(
            "INSERT INTO collections "
            "(id, name, slug, description, cover_image_id, sort_order, created_by, created_at, updated_at) "
            f"VALUES ({sql_quote(collection_id)}, {sql_quote(name)}, {sql_quote(slug)}, "
            f"NULL, NULL, 0, {sql_quote(uploaded_by)}, {now}, {now});"
        )
        return {"id": collection_id, "name": name, "slug": slug}, True


def slugify(name: str) -> str:
    """Mirror of slugify() in src/worker/routes/collections.ts."""
    normalized = unicodedata.normalize("NFKD", name.lower())
    ascii_only = "".join(ch for ch in normalized if not unicodedata.combining(ch))
    slug = re.sub(r"[^a-z0-9]+", "-", ascii_only).strip("-")[:60]
    return slug or "collection"


def valid_taken_at(ms: int | None) -> int | None:
    """Mirror the Worker's sanity check: reject epoch-zero and far-future values."""
    if ms is None:
        return None
    now = int(time.time() * 1000)
    min_ms = int(datetime.datetime(1980, 1, 1, tzinfo=datetime.timezone.utc).timestamp() * 1000)
    if ms > min_ms and ms < now + 86_400_000:
        return ms
    return None


def parse_exif_stamp(stamp: str | None) -> int | None:
    """Parse "YYYY:MM:DD HH:MM:SS" as UTC, matching src/worker/lib/exif.ts."""
    if not stamp:
        return None
    m = re.match(r"^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2}):(\d{2})", stamp.strip())
    if not m:
        return None
    try:
        dt = datetime.datetime(
            *(int(part) for part in m.groups()), tzinfo=datetime.timezone.utc
        )
    except ValueError:
        return None
    return valid_taken_at(int(dt.timestamp() * 1000))


def parse_exif_tiff(data: bytes) -> tuple[int | None, str | None]:
    """Read DateTimeOriginal/DateTime and Make/Model from a TIFF/EXIF block."""
    if len(data) < 8:
        return None, None
    if data[:2] == b"II":
        endian = "<"
    elif data[:2] == b"MM":
        endian = ">"
    else:
        return None, None

    def u16(offset: int) -> int:
        return struct.unpack_from(endian + "H", data, offset)[0]

    def u32(offset: int) -> int:
        return struct.unpack_from(endian + "I", data, offset)[0]

    try:
        if u16(2) != 0x2A:
            return None, None
        found: dict[str, object] = {}

        def read_ascii(entry: int) -> str | None:
            count = u32(entry + 4)
            if count == 0 or count > 512:
                return None
            value_at = entry + 8 if count <= 4 else u32(entry + 8)
            if value_at + count > len(data):
                return None
            raw = data[value_at : value_at + count].split(b"\x00", 1)[0]
            if any(byte < 0x20 or byte > 0x7E for byte in raw):
                return None
            text = raw.decode("ascii").strip()
            return text or None

        def walk_ifd(ifd_offset: int, is_exif_ifd: bool) -> None:
            if ifd_offset < 0 or ifd_offset + 2 > len(data):
                return
            entries = u16(ifd_offset)
            if entries > 200:
                return
            for index in range(entries):
                entry = ifd_offset + 2 + index * 12
                if entry + 12 > len(data):
                    return
                tag = u16(entry)
                typ = u16(entry + 2)
                if not is_exif_ifd:
                    if tag == 0x010F and typ == 2:
                        found["make"] = read_ascii(entry)
                    elif tag == 0x0110 and typ == 2:
                        found["model"] = read_ascii(entry)
                    elif tag == 0x0132 and typ == 2:
                        found["date"] = read_ascii(entry)
                    elif tag == 0x8769 and typ in (3, 4):
                        found["exif_ifd"] = u32(entry + 8)
                else:
                    if tag == 0x9003 and typ == 2:
                        found["date_original"] = read_ascii(entry)
                    elif tag == 0x9004 and typ == 2:
                        found["date_digitized"] = read_ascii(entry)

        walk_ifd(u32(4), False)
        if isinstance(found.get("exif_ifd"), int):
            walk_ifd(int(found["exif_ifd"]), True)

        stamp = (
            found.get("date_original")
            or found.get("date")
            or found.get("date_digitized")
        )
        taken_at = parse_exif_stamp(stamp if isinstance(stamp, str) else None)

        make = found.get("make") if isinstance(found.get("make"), str) else ""
        model = found.get("model") if isinstance(found.get("model"), str) else ""
        camera: str | None = None
        if make or model:
            if model.lower().startswith(make.lower()):
                camera = model
            else:
                camera = f"{make} {model}".strip()
            camera = camera[:80] or None
        return taken_at, camera
    except (struct.error, ValueError):
        return None, None


def read_image_exif(path: pathlib.Path) -> tuple[int | None, str | None]:
    """Extract capture time and camera from JPEG APP1 or PNG eXIf chunks."""
    try:
        with path.open("rb") as handle:
            data = handle.read(1024 * 1024)
    except OSError:
        return None, None

    if data[:2] == b"\xff\xd8":
        pos = 2
        while pos + 4 <= len(data):
            if data[pos] != 0xFF:
                break
            marker = data[pos + 1]
            if marker == 0xDA:
                break
            seg_len = struct.unpack_from(">H", data, pos + 2)[0]
            if seg_len < 2:
                break
            if marker == 0xE1 and data[pos + 4 : pos + 10] == b"Exif\x00\x00":
                return parse_exif_tiff(data[pos + 10 : pos + 2 + seg_len])
            pos += 2 + seg_len
        return None, None

    if data[:8] == b"\x89PNG\r\n\x1a\n":
        pos = 8
        while pos + 8 <= len(data):
            chunk_len = struct.unpack_from(">I", data, pos)[0]
            chunk_type = data[pos + 4 : pos + 8]
            if chunk_type == b"eXIf":
                return parse_exif_tiff(data[pos + 8 : pos + 8 + chunk_len])
            if chunk_type in (b"IDAT", b"IEND"):
                break
            pos += 12 + chunk_len
        return None, None

    return None, None


FILENAME_DATE_RE = re.compile(
    r"(19\d{2}|20\d{2})[-_]?(0[1-9]|1[0-2])[-_]?([0-2]\d|3[01])"
    r"[-_ T]?([01]\d|2[0-3])[-_:]?([0-5]\d)[-_:]?([0-5]\d)"
)


def parse_filename_date(name: str) -> int | None:
    for match in FILENAME_DATE_RE.finditer(name):
        try:
            dt = datetime.datetime(
                *(int(part) for part in match.groups()), tzinfo=datetime.timezone.utc
            )
        except ValueError:
            continue
        found = valid_taken_at(int(dt.timestamp() * 1000))
        if found is not None:
            return found
    return None


def mtime_taken_at(path: pathlib.Path) -> int:
    return int(path.stat().st_mtime * 1000)


def image_taken_metadata(path: pathlib.Path) -> tuple[int, str | None]:
    """Capture time for photos: EXIF/eXIf, then filename date, then mtime."""
    taken_at, camera = read_image_exif(path)
    if taken_at is None:
        taken_at = parse_filename_date(path.name)
    if taken_at is None:
        taken_at = mtime_taken_at(path)
    return taken_at, camera


def ffprobe_format_tags(tools: Tooling, path: pathlib.Path) -> dict[str, str]:
    res = run(
        [
            tools.require("ffprobe"),
            "-v",
            "error",
            "-show_entries",
            "format_tags",
            "-of",
            "json",
            str(path),
        ]
    )
    if res.returncode != 0:
        return {}
    try:
        data = json.loads(res.stdout or "{}")
        tags = (data.get("format") or {}).get("tags") or {}
        return {str(k): str(v) for k, v in tags.items() if v is not None}
    except (ValueError, TypeError):
        return {}


def parse_iso_datetime(value: str | None) -> int | None:
    if not value:
        return None
    text = value.strip()
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    # Normalize offsets like +0530 / -0700 for fromisoformat.
    match = re.search(r"([+-]\d{2})(\d{2})$", text)
    if match:
        text = text[: match.start()] + match.group(1) + ":" + match.group(2)
    try:
        dt = datetime.datetime.fromisoformat(text)
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=datetime.timezone.utc)
    return valid_taken_at(int(dt.timestamp() * 1000))


def combine_camera(make: str | None, model: str | None) -> str | None:
    make = (make or "").strip()
    model = (model or "").strip()
    if not make and not model:
        return None
    if model.lower().startswith(make.lower()):
        camera = model
    else:
        camera = f"{make} {model}".strip()
    return camera[:80] or None


def video_taken_metadata(tools: Tooling, path: pathlib.Path) -> tuple[int, str | None]:
    """Capture time/camera for videos: container tags, filename date, then mtime."""
    tags = ffprobe_format_tags(tools, path)
    taken_at = None
    for key in ("com.apple.quicktime.creationdate", "creation_time", "date"):
        taken_at = parse_iso_datetime(tags.get(key))
        if taken_at is not None:
            break
    if taken_at is None:
        taken_at = parse_filename_date(path.name)
    if taken_at is None:
        taken_at = mtime_taken_at(path)
    camera = combine_camera(
        tags.get("com.apple.quicktime.make") or tags.get("make"),
        tags.get("com.apple.quicktime.model") or tags.get("model"),
    )
    return taken_at, camera


def fmt_taken_at(ms: int | None) -> str:
    if ms is None:
        return "unknown"
    return datetime.datetime.fromtimestamp(ms / 1000, tz=datetime.timezone.utc).strftime(
        "%Y-%m-%d %H:%M:%S UTC"
    )


def ffprobe_info(tools: Tooling, path: pathlib.Path) -> tuple[int | None, int | None, float | None]:
    res = run(
        [
            tools.require("ffprobe"),
            "-v",
            "error",
            "-select_streams",
            "v:0",
            "-show_entries",
            "stream=width,height:format=duration",
            "-of",
            "json",
            str(path),
        ]
    )
    if res.returncode != 0:
        return None, None, None
    try:
        data = json.loads(res.stdout or "{}")
        streams = data.get("streams") or []
        width = int(streams[0]["width"]) if streams and streams[0].get("width") else None
        height = int(streams[0]["height"]) if streams and streams[0].get("height") else None
        duration_raw = (data.get("format") or {}).get("duration")
        duration = float(duration_raw) if duration_raw not in (None, "N/A") else None
        return width, height, duration
    except (ValueError, KeyError, TypeError):
        return None, None, None


JPEG_SOF_MARKERS = {
    0xC0,
    0xC1,
    0xC2,
    0xC3,
    0xC5,
    0xC6,
    0xC7,
    0xC9,
    0xCA,
    0xCB,
    0xCD,
    0xCE,
    0xCF,
}


def parse_image_dims(path: pathlib.Path) -> tuple[int | None, int | None]:
    """Pure-stdlib dimension reader for JPEG/PNG/GIF/WebP/AVIF."""
    try:
        with path.open("rb") as handle:
            head = handle.read(32)
            if head[:2] == b"\xff\xd8":
                handle.seek(2)
                while True:
                    byte = handle.read(1)
                    if not byte:
                        return None, None
                    if byte != b"\xff":
                        continue
                    marker_byte = handle.read(1)
                    while marker_byte == b"\xff":
                        marker_byte = handle.read(1)
                    if not marker_byte:
                        return None, None
                    marker = marker_byte[0]
                    if marker in (0xD8, 0xD9) or 0xD0 <= marker <= 0xD7:
                        continue
                    if marker == 0xDA:
                        return None, None
                    length_raw = handle.read(2)
                    if len(length_raw) < 2:
                        return None, None
                    seg_len = struct.unpack(">H", length_raw)[0]
                    if seg_len < 2:
                        return None, None
                    if marker in JPEG_SOF_MARKERS:
                        sof = handle.read(5)
                        if len(sof) < 5:
                            return None, None
                        height = struct.unpack(">H", sof[1:3])[0]
                        width = struct.unpack(">H", sof[3:5])[0]
                        return (width, height) if width and height else (None, None)
                    handle.seek(seg_len - 2, 1)
            if head[:8] == b"\x89PNG\r\n\x1a\n":
                handle.seek(16)
                data = handle.read(8)
                if len(data) == 8:
                    width, height = struct.unpack(">II", data)
                    return width, height
                return None, None
            if head[:6] in (b"GIF87a", b"GIF89a") and len(head) >= 10:
                width, height = struct.unpack("<HH", head[6:10])
                return width, height
            if head[:4] == b"RIFF" and head[8:12] == b"WEBP":
                handle.seek(12)
                fourcc = handle.read(4)
                handle.read(4)  # chunk size
                if fourcc == b"VP8X":
                    data = handle.read(10)
                    if len(data) >= 10:
                        return (
                            1 + int.from_bytes(data[4:7], "little"),
                            1 + int.from_bytes(data[7:10], "little"),
                        )
                elif fourcc == b"VP8L":
                    data = handle.read(9)
                    if len(data) >= 5:
                        bits = int.from_bytes(data[1:5], "little")
                        return (bits & 0x3FFF) + 1, ((bits >> 14) & 0x3FFF) + 1
                elif fourcc == b"VP8 ":
                    data = handle.read(10)
                    if len(data) >= 10 and data[3:6] == b"\x9d\x01\x2a":
                        width = struct.unpack("<H", data[6:8])[0] & 0x3FFF
                        height = struct.unpack("<H", data[8:10])[0] & 0x3FFF
                        return width, height
            if head[4:8] == b"ftyp":
                handle.seek(0)
                blob = handle.read(256 * 1024)
                pos = blob.find(b"ispe")
                if pos != -1 and pos + 16 <= len(blob):
                    width, height = struct.unpack(">II", blob[pos + 8 : pos + 16])
                    return width, height
    except OSError:
        pass
    return None, None


def image_dims(tools: Tooling, path: pathlib.Path) -> tuple[int | None, int | None]:
    width, height = parse_image_dims(path)
    if width and height:
        return width, height
    if tools.ffprobe:
        width, height, _ = ffprobe_info(tools, path)
        if width and height:
            return width, height
    if tools.sips:
        res = run([tools.sips, "-g", "pixelWidth", "-g", "pixelHeight", str(path)])
        if res.returncode == 0:
            w = h = None
            for line in res.stdout.splitlines():
                line = line.strip()
                if line.startswith("pixelWidth:"):
                    w = int(line.split(":", 1)[1])
                elif line.startswith("pixelHeight:"):
                    h = int(line.split(":", 1)[1])
            return w, h
    return None, None


VARIANT_PRESETS = (
    ("thumb", 480, 78),
    ("full", 1600, 85),
)


def variant_keys_for(original_key: str) -> dict[str, str]:
    """Mirror of variantR2Key() in src/worker/lib/r2.ts."""
    directory, _, filename = original_key.rpartition("/")
    stem = filename.rsplit(".", 1)[0] if "." in filename else filename
    base = f"{directory}/{stem}" if directory else stem
    return {name: f"{base}.{name}.jpg" for name, _, _ in VARIANT_PRESETS}


def make_image_variants(
    tools: Tooling, src: pathlib.Path, out_dir: pathlib.Path, stem: str
) -> dict[str, pathlib.Path] | None:
    """Build 480w/1600w JPEG variants locally. Returns None if no tool is available."""
    outputs = {name: out_dir / f"{stem}.{name}.jpg" for name, _, _ in VARIANT_PRESETS}

    if tools.sips:
        for name, max_edge, quality in VARIANT_PRESETS:
            out = outputs[name]
            res = run(
                [
                    tools.sips,
                    "-Z",
                    str(max_edge),
                    "-s",
                    "format",
                    "jpeg",
                    "-s",
                    "formatOptions",
                    str(quality),
                    str(src),
                    "--out",
                    str(out),
                ]
            )
            if res.returncode != 0 or not out.is_file() or out.stat().st_size < 4:
                raise RuntimeError(f"sips failed building {name} variant: {res.stderr.strip()}")
        return outputs

    if tools.ffmpeg:
        for name, max_edge, quality in VARIANT_PRESETS:
            out = outputs[name]
            qscale = "3" if quality >= 80 else "5"
            res = run(
                [
                    tools.ffmpeg,
                    "-y",
                    "-v",
                    "error",
                    "-i",
                    str(src),
                    "-vf",
                    f"scale='min({max_edge},iw)':-2",
                    "-frames:v",
                    "1",
                    "-q:v",
                    qscale,
                    str(out),
                ]
            )
            if res.returncode != 0 or not out.is_file() or out.stat().st_size < 4:
                raise RuntimeError(f"ffmpeg failed building {name} variant: {res.stderr.strip()}")
        return outputs

    try:
        from PIL import Image, ImageOps  # type: ignore[import-not-found]
    except ImportError:
        return None

    with Image.open(src) as raw:
        image = ImageOps.exif_transpose(raw).convert("RGB")
        for name, max_edge, quality in VARIANT_PRESETS:
            resized = image.copy()
            resized.thumbnail((max_edge, max_edge), Image.Resampling.LANCZOS)
            resized.save(outputs[name], format="JPEG", quality=quality, optimize=True)
    return outputs


def make_playback(tools: Tooling, src: pathlib.Path, out: pathlib.Path, preset: str) -> None:
    # 720p with a 3 Mbps VBV cap keeps playback smooth on modest connections.
    vf = "scale='min(1280,iw)':'min(720,ih)':force_original_aspect_ratio=decrease"
    base = [
        tools.require("ffmpeg"),
        "-y",
        "-v",
        "error",
        "-i",
        str(src),
        "-vf",
        vf,
        "-map",
        "0:v:0",
        "-map",
        "0:a:0?",
        "-c:v",
        "libx264",
        "-preset",
        preset,
        "-crf",
        "24",
        "-maxrate",
        "3000k",
        "-bufsize",
        "6000k",
        "-profile:v",
        "high",
        "-level",
        "4.1",
        "-movflags",
        "+faststart",
    ]
    attempts = [
        base + ["-c:a", "aac", "-b:a", "96k", "-ac", "2", str(out)],
        base + ["-an", str(out)],
    ]
    last_err = ""
    for cmd in attempts:
        res = run(cmd)
        if res.returncode == 0 and out.exists() and out.stat().st_size > 0:
            return
        last_err = (res.stderr or "")[-1500:]
    raise SystemExit(f"ffmpeg failed to build playback rendition:\n{last_err}")


def make_video_thumbnail(
    tools: Tooling, src: pathlib.Path, duration: float | None, out: pathlib.Path
) -> bytes:
    timestamps = []
    if duration and duration > 0:
        timestamps.append(min(1.5, duration * 0.1))
    timestamps.append(0.0)
    # Progressively lower resolution/quality until the JPEG fits the Worker's 500 KB cap.
    variants = [(640, 4), (640, 8), (480, 8), (480, 12)]
    last_err = ""
    for timestamp in timestamps:
        for width, quality in variants:
            cmd = [
                tools.require("ffmpeg"),
                "-y",
                "-v",
                "error",
                "-ss",
                f"{timestamp:.3f}",
                "-i",
                str(src),
                "-frames:v",
                "1",
                "-vf",
                f"scale='min({width},iw)':-2",
                "-q:v",
                str(quality),
                "-f",
                "image2",
                "-c:v",
                "mjpeg",
                str(out),
            ]
            res = run(cmd)
            if res.returncode != 0 or not out.exists():
                last_err = (res.stderr or "")[-500:]
                continue
            data = out.read_bytes()
            if data[:3] == b"\xff\xd8\xff" and 4 <= len(data) <= MAX_THUMBNAIL_BYTES:
                return data
            last_err = f"thumbnail is {len(data)} bytes, over the {MAX_THUMBNAIL_BYTES} byte cap"
    raise SystemExit(f"failed to extract a usable video thumbnail:\n{last_err}")


def upload_one(
    tools: Tooling,
    gallery: Gallery,
    *,
    path: pathlib.Path,
    content_type: str,
    uploaded_by: str,
    prefix: str,
    preset: str,
    dry_run: bool,
    skip_playback: bool,
    collections: list[dict],
) -> bool:
    """Push one file. Returns True when uploaded, False when skipped."""
    size = path.stat().st_size
    content_hash = sha256_file(path)
    is_video = content_type.startswith("video/")

    existing = None if dry_run else gallery.find_duplicate(content_hash)
    if existing:
        print(f"SKIP duplicate (already id {existing['id']}): {path.name}")
        return False

    media_id = str(uuid.uuid4())
    ext = path.suffix.lower() or (".mp4" if is_video else ".jpg")
    clean_prefix = prefix.strip("/ ")
    base_prefix = f"{clean_prefix}/" if clean_prefix else ""
    key = f"{base_prefix}{media_id}{ext}"
    playback_key: str | None = None
    thumbnail_key: str | None = None

    if is_video:
        width, height, duration = ffprobe_info(tools, path)
        taken_at, camera = video_taken_metadata(tools, path)
    else:
        width, height = image_dims(tools, path)
        duration = None
        taken_at, camera = image_taken_metadata(path)

    if is_video and gallery.backend == "api":
        raise SystemExit(
            "Video uploads via the Worker API backend are not supported; "
            "photos work without wrangler/ffmpeg. Use the Mac with wrangler for videos."
        )

    print(f"\n==> {path.name} ({content_type}, {size / (1024 * 1024):.2f} MB)")
    print(f"    original key: {key}")
    print(f"    hash: {content_hash[:16]}...")
    print(f"    captured: {fmt_taken_at(taken_at)}" + (f", camera: {camera}" if camera else ""))

    if dry_run:
        print(f"    [dry run] dimensions: {width}x{height}")
        if is_video:
            print("    [dry run] would create playback rendition and JPEG thumbnail")
        if collections:
            names = ", ".join(f"{c['name']} ({c['slug']})" for c in collections)
            print(f"    [dry run] would add to collection(s): {names}")
        return True

    uploaded_keys: list[str] = []
    inserted_image = False
    try:
        print("    uploading original to R2...")
        gallery.r2_put(key, path, content_type, payload_hash=content_hash)
        uploaded_keys.append(key)

        if not is_video:
            with tempfile.TemporaryDirectory(prefix="gallery-") as tmp:
                variants = make_image_variants(tools, path, pathlib.Path(tmp), media_id)
                if variants is None:
                    print(
                        "    warning: no variant tool found (sips, ffmpeg, or Pillow); "
                        "skipping thumb/full variants"
                    )
                else:
                    vkeys = variant_keys_for(key)
                    for variant_name in ("thumb", "full"):
                        vkey = vkeys[variant_name]
                        print(f"    uploading {variant_name} variant: {vkey}")
                        gallery.r2_put(vkey, variants[variant_name], "image/jpeg")
                        uploaded_keys.append(vkey)

        if is_video:
            if not skip_playback:
                with tempfile.TemporaryDirectory(prefix="gallery-") as tmp:
                    playback_out = pathlib.Path(tmp) / f"{media_id}.playback.mp4"
                    print(f"    building 720p playback rendition (preset {preset})...")
                    make_playback(tools, path, playback_out, preset)
                    playback_key = f"{base_prefix}{media_id}.playback.mp4"
                    print(f"    uploading playback: {playback_key}")
                    gallery.r2_put(playback_key, playback_out, "video/mp4")
                    uploaded_keys.append(playback_key)

            thumbnail_key = f"video-thumbnails/{media_id}.jpg"
            with tempfile.TemporaryDirectory(prefix="gallery-") as tmp:
                thumb_out = pathlib.Path(tmp) / f"{media_id}.jpg"
                thumb_bytes = make_video_thumbnail(tools, path, duration, thumb_out)
                print(f"    uploading thumbnail: {thumbnail_key} ({len(thumb_bytes)} bytes)")
                gallery.r2_put(thumbnail_key, thumb_out, "image/jpeg")
            uploaded_keys.append(thumbnail_key)

        now = int(time.time() * 1000)
        original_name = sanitize_name(path.name)

        if gallery.backend == "api":
            result = gallery.api_import(
                {
                    "id": media_id,
                    "r2_key": key,
                    "playback_r2_key": playback_key,
                    "original_name": original_name,
                    "content_type": content_type,
                    "size_bytes": size,
                    "width": width,
                    "height": height,
                    "taken_at": taken_at,
                    "camera": camera,
                    "created_at": now,
                    "content_hash": content_hash,
                }
            )
            if result.get("duplicate"):
                for uploaded in reversed(uploaded_keys):
                    gallery.r2_rm(uploaded)
                print(f"SKIP duplicate (already id {result.get('id')}): {path.name}")
                return False
            inserted_image = True
            for collection in collections:
                gallery.api_add_to_collection(collection["id"], media_id)
                print(f"    added to collection: {collection['name']}")
        else:
            statements = [
                "INSERT INTO images "
                "(id, r2_key, playback_r2_key, original_name, content_type, size_bytes, "
                "width, height, caption, uploaded_by, taken_at, camera, created_at, "
                "updated_at, content_hash) VALUES ("
                f"{sql_quote(media_id)}, {sql_quote(key)}, {sql_quote(playback_key)}, "
                f"{sql_quote(original_name)}, {sql_quote(content_type)}, {size}, "
                f"{width if width is not None else 'NULL'}, "
                f"{height if height is not None else 'NULL'}, NULL, "
                f"{sql_quote(uploaded_by)}, "
                f"{taken_at if taken_at is not None else 'NULL'}, "
                f"{sql_quote(camera)}, {now}, {now}, {sql_quote(content_hash)})"
            ]

            if thumbnail_key is not None:
                thumb_size = len(thumb_bytes)
                statements.append(
                    "INSERT INTO video_thumbnails "
                    "(image_id, r2_key, content_type, size_bytes, created_at) VALUES ("
                    f"{sql_quote(media_id)}, {sql_quote(thumbnail_key)}, 'image/jpeg', "
                    f"{thumb_size}, {now})"
                )

            for collection in collections:
                statements.append(
                    "INSERT OR IGNORE INTO image_collections "
                    "(image_id, collection_id, added_by, added_at) VALUES ("
                    f"{sql_quote(media_id)}, {sql_quote(collection['id'])}, "
                    f"{sql_quote(uploaded_by)}, {now})"
                )
            # One wrangler call per file: keeps the subprocess overhead off large batches.
            inserted_image = True
            gallery.d1_exec("; ".join(statements) + ";")
            gallery.remember_hash(content_hash, media_id)
            for collection in collections:
                print(f"    added to collection: {collection['name']}")

        print(f"    done: id {media_id}")
        return True
    except BaseException:
        # Best-effort rollback so a failed run leaves no orphan objects or rows.
        if inserted_image:
            try:
                if gallery.backend == "api":
                    gallery.api_delete_image(media_id)
                else:
                    gallery.d1_exec(
                        f"DELETE FROM image_collections WHERE image_id = {sql_quote(media_id)};"
                    )
                    gallery.d1_exec(
                        f"DELETE FROM video_thumbnails WHERE image_id = {sql_quote(media_id)};"
                    )
                    gallery.d1_exec(f"DELETE FROM images WHERE id = {sql_quote(media_id)};")
            except BaseException:
                pass
        for uploaded in reversed(uploaded_keys):
            gallery.r2_rm(uploaded)
        raise


def main() -> None:
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(errors="replace")
        except (AttributeError, ValueError):
            pass
    load_env()

    parser = argparse.ArgumentParser(
        description="Upload photos and videos to Shared Gallery R2 + D1 with playback and thumbnails."
    )
    parser.add_argument("paths", nargs="+", help="Files and/or folders to upload")
    parser.add_argument("--by", default="local-upload", help="Display name recorded as uploaded_by")
    parser.add_argument(
        "-c",
        "--collection",
        action="append",
        default=[],
        metavar="NAME_OR_SLUG",
        help="Collection to add uploaded media to (matched by name or slug; created if missing). Repeatable.",
    )
    parser.add_argument("--prefix", default="", help="Optional R2 key prefix (e.g. videos/2026)")
    parser.add_argument("--db", default="personal-gallery-db", help="D1 database name")
    parser.add_argument("--bucket", default=None, help="R2 bucket name (default: R2_BUCKET_NAME)")
    parser.add_argument(
        "--backend",
        choices=["auto", "d1", "api"],
        default="auto",
        help="Metadata writer: auto (wrangler if installed, else Worker API), d1, or api",
    )
    parser.add_argument(
        "--workers",
        type=int,
        default=1,
        help="Parallel file uploads (default 1; try 4 on a fast connection for large photo sets)",
    )
    parser.add_argument(
        "--preset", default="medium", help="x264 preset for playback renditions (default: medium)"
    )
    parser.add_argument(
        "--skip-playback",
        action="store_true",
        help="Do not build/upload a playback MP4 (videos stream from the original)",
    )
    parser.add_argument("--dry-run", action="store_true", help="Print the plan without writing")
    args = parser.parse_args()
    if args.workers < 1 or args.workers > 16:
        raise SystemExit("--workers must be between 1 and 16")

    missing = [
        key
        for key in ("R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY")
        if not os.environ.get(key)
    ]
    if missing:
        raise SystemExit(
            "Missing R2 credentials in the environment or repo .env: " + ", ".join(missing)
        )
    bucket = args.bucket or os.environ.get("R2_BUCKET_NAME")
    endpoint = os.environ.get("R2_PUBLIC_URL") or (
        f"https://{os.environ.get('R2_ACCOUNT_ID', '')}.r2.cloudflarestorage.com"
    )
    if not bucket or not endpoint or "<account>" in endpoint:
        raise SystemExit("Missing R2 bucket/endpoint configuration (.env).")

    tools = Tooling()
    gallery = Gallery(
        tools,
        bucket=bucket,
        db=args.db,
        endpoint=endpoint.rstrip("/"),
        api_base=os.environ.get("API_BASE_URL"),
        password=os.environ.get("GALLERY_PASSWORD"),
        backend=args.backend,
    )
    if not args.dry_run:
        gallery.preload_duplicates()

    files = collect_files(args.paths)
    if not files:
        raise SystemExit("No supported media files found.")

    uploader = sanitize_name(args.by)
    gallery.display_name = uploader
    target_collections: list[dict] = []
    if args.dry_run:
        existing = {row["slug"]: row for row in gallery.list_collections()}
        existing_by_name = {row["name"].lower(): row for row in existing.values()}
        for spec in args.collection:
            wanted = spec.strip()
            match = existing.get(wanted) or existing_by_name.get(wanted.lower())
            if match:
                target_collections.append(match)
            else:
                print(f"[dry run] would create collection: {wanted}")
                target_collections.append({"id": "(new)", "name": wanted, "slug": slugify(wanted)})
    else:
        for spec in args.collection:
            collection, created = gallery.ensure_collection(spec, uploader)
            if created:
                print(f"Created collection: {collection['name']} ({collection['slug']})")
            else:
                print(f"Using collection: {collection['name']} ({collection['slug']})")
            target_collections.append(collection)

    def process_file(path: pathlib.Path) -> str:
        content_type = detect_type(path)
        if not content_type:
            print(f"SKIP unsupported type: {path.name}")
            return "skipped"
        try:
            did_upload = upload_one(
                tools,
                gallery,
                path=path,
                content_type=content_type,
                uploaded_by=uploader,
                prefix=args.prefix,
                preset=args.preset,
                dry_run=args.dry_run,
                skip_playback=args.skip_playback,
                collections=target_collections,
            )
            return "uploaded" if did_upload else "skipped"
        except SystemExit as err:
            print(f"FAILED {path.name}: {err}", file=sys.stderr)
            return "failed"
        except Exception as err:  # noqa: BLE001
            print(f"FAILED {path.name}: {err}", file=sys.stderr)
            return "failed"

    uploaded = 0
    skipped = 0
    failed = 0
    total = len(files)
    done_count = 0

    def tally(status: str) -> None:
        nonlocal uploaded, skipped, failed, done_count
        if status == "uploaded":
            uploaded += 1
        elif status == "skipped":
            skipped += 1
        else:
            failed += 1
        done_count += 1
        if total >= 50 and (done_count % 25 == 0 or done_count == total):
            print(
                f"-- progress: {done_count}/{total} (uploaded {uploaded}, "
                f"skipped {skipped}, failed {failed})"
            )

    if args.workers > 1:
        with concurrent.futures.ThreadPoolExecutor(max_workers=args.workers) as pool:
            futures = [pool.submit(process_file, path) for path in files]
            for future in concurrent.futures.as_completed(futures):
                tally(future.result())
    else:
        for path in files:
            tally(process_file(path))

    verb = "Would upload" if args.dry_run else "Uploaded"
    print(f"\n{verb} {uploaded} file(s), skipped {skipped}, failed {failed}.")
    if failed:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
