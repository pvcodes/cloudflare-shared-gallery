import { useEffect, useRef, useState } from "react";
import type { ApiImage } from "../../shared/types";
import * as api from "../lib/api";
import { IconCheck, IconImage, IconLink, IconX } from "./icons";

type ExpiryPreset = { label: string; days: number | null };

const EXPIRY_PRESETS: ExpiryPreset[] = [
  { label: "Never", days: null },
  { label: "7 days", days: 7 },
  { label: "30 days", days: 30 },
];

function thumbUrl(key: string): string {
  return `/media/${encodeURIComponent(key)}?v=thumb`;
}

export default function ShareDialog({
  images,
  onClose,
}: {
  images: ApiImage[];
  onClose: () => void;
}) {
  const [share, setShare] = useState<{ id: string; token: string; created_at: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState<boolean>(false);
  const [expiry, setExpiry] = useState<ExpiryPreset>(EXPIRY_PRESETS[0]);
  const createdKey = useRef<string | null>(null);
  const imagesRef = useRef<ApiImage[]>(images);
  imagesRef.current = images;

  const imagesKey = images.map((i) => i.id).join(",") + "|" + (expiry.days ?? "null");

  const url = share ? `${window.location.origin}${api.shareUrl(share.token)}` : "";

  async function createShare() {
    if (createdKey.current === imagesKey || busy) return;
    createdKey.current = imagesKey;
    setBusy(true);
    setError(null);
    try {
      const created = await api.createShare(
        imagesRef.current.map((i) => i.id),
        expiry.days ?? undefined,
      );
      setShare({ id: created.id, token: created.token, created_at: created.createdAt ?? Date.now() });
      setCopied(false);
    } catch {
      setError("Couldn't create share link. Try again.");
    } finally {
      setBusy(false);
    }
  }

  async function revokeShare() {
    if (!share) return;
    if (!confirm("Revoke this link? Anyone with it will lose access.")) return;
    try {
      await api.deleteShare(share.id);
      setShare(null);
      setCopied(false);
    } catch {
      setError("Couldn't revoke share link. Try again.");
    }
  }

  async function copyLink() {
    if (!url) return;
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      const textarea = document.createElement("textarea");
      textarea.value = url;
      textarea.setAttribute("readonly", "");
      textarea.style.position = "absolute";
      textarea.style.left = "-9999px";
      document.body.appendChild(textarea);
      textarea.select();
      document.execCommand("copy");
      document.body.removeChild(textarea);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    }
  }

  useEffect(() => {
    createShare();
  }, [imagesKey]);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Share photos"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 outline-none p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="max-w-lg w-full bg-stone-900 rounded-2xl border border-white/10 shadow-2xl overflow-hidden flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-6 py-5 border-b border-white/5">
          <h2 className="text-sm font-semibold uppercase tracking-[0.12em] text-stone-200">
            Share {images.length === 1 ? "photo" : `${images.length} photos`}
          </h2>
          <button
            onClick={onClose}
            aria-label="Close"
            className="h-8 w-8 rounded-lg flex items-center justify-center text-stone-400 hover:bg-white/10 hover:text-stone-200 transition"
          >
            <IconX width="0.75em" height="0.75em" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-6">
          {error && (
            <div className="mb-4 rounded-lg bg-rose-900/30 border border-rose-900/50 px-3 py-2 text-[11px] text-rose-400">
              {error}
            </div>
          )}

          {busy && !share ? (
            <div className="flex flex-col items-center justify-center py-16 text-stone-500">
              <div className="h-6 w-6 rounded-full border-2 border-stone-600 border-t-amber-400 animate-spin mb-3" aria-hidden />
              <p className="text-xs">Creating share link…</p>
            </div>
          ) : !share ? (
            <div className="flex flex-col items-center justify-center py-16 text-stone-500">
              <p className="text-xs">No share link yet</p>
            </div>
          ) : (
            <>
              {/* Preview strip */}
              <div className="mb-6">
                <p className="text-[10px] font-semibold uppercase tracking-wider text-stone-500 mb-3">
                  Sharing
                </p>
                <div className="flex gap-3 flex-wrap">
                  {images.map((img) => {
                    const isVideo = img.contentType.startsWith("video/");
                    const showName = images.length <= 4;
                    return (
                      <div
                        key={img.id}
                        className={showName ? "flex flex-col items-center gap-1" : "flex-shrink-0"}
                      >
                        <div
                          className="w-10 h-10 rounded-lg bg-stone-800 overflow-hidden relative border border-white/5 flex-shrink-0"
                        >
                          {isVideo ? (
                            <div className="absolute inset-0 bg-stone-900/80 flex items-center justify-center">
                              <IconImage className="text-stone-500" width="0.7em" height="0.7em" />
                            </div>
                          ) : (
                            <img src={thumbUrl(img.mediaKey)} alt={img.originalName} className="h-full w-full object-cover" />
                          )}
                        </div>
                        {showName && (
                          <p className="text-[9px] text-stone-400 truncate w-16 leading-none">
                            {img.originalName}
                          </p>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>

              {/* Link */}
              <div className="mb-6">
                <p className="text-[10px] font-semibold uppercase tracking-wider text-stone-500 mb-2.5">
                  Share link
                </p>
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={url}
                    readOnly
                    className="flex-1 px-3 py-2.5 rounded-lg bg-stone-800 border border-stone-700 text-sm text-stone-300 focus:outline-none focus:border-amber-400"
                  />
                  <button
                    onClick={copyLink}
                    disabled={copied}
                    aria-label={copied ? "Copied" : "Copy link"}
                    className={`h-10 w-10 rounded-lg flex items-center justify-center transition-all ${
                      copied
                        ? "bg-amber-400 text-stone-950"
                        : "bg-stone-800 text-stone-400 hover:bg-stone-700 hover:text-stone-200"
                    }`}
                  >
                    {copied ? (
                      <IconCheck width="1em" height="1em" />
                    ) : (
                      <IconLink width="1em" height="1em" />
                    )}
                  </button>
                </div>
                <p className="text-[10px] text-stone-500 mt-2">
                  Anyone with this link can view without signing in
                </p>
                {share && (
                  <p className="text-[10px] text-stone-500 mt-1">
                    Created {new Date(share.created_at).toLocaleString(undefined, {
                      month: "short",
                      day: "numeric",
                      hour: "2-digit",
                      minute: "2-digit",
                    })}
                  </p>
                )}
              </div>

              {/* Expiry */}
              <div className="mb-6">
                <p className="text-[10px] font-semibold uppercase tracking-wider text-stone-500 mb-2.5">
                  Expires after
                </p>
                <div className="flex gap-2">
                  {EXPIRY_PRESETS.map((preset) => {
                    const active = expiry.days === preset.days;
                    return (
                      <button
                        key={String(preset.days)}
                        onClick={() => setExpiry(preset)}
                        disabled={busy}
                        className={`flex-1 px-2.5 py-2 rounded-lg text-xs font-medium transition-all ${
                          active
                            ? "bg-amber-400 text-stone-950"
                            : "bg-stone-800 text-stone-400 border border-stone-700 hover:bg-stone-700 hover:text-stone-200"
                        }`}
                      >
                        {preset.label}
                      </button>
                    );
                  })}
                </div>
                <p className="text-[10px] text-stone-500 mt-2">
                  Changing expiry creates a new link
                </p>
              </div>

              {/* Actions */}
              <div className="flex gap-2">
                <button
                  onClick={revokeShare}
                  disabled={busy}
                  className={`flex-1 py-2.5 rounded-lg text-xs font-medium transition-all ${
                    busy
                      ? "bg-rose-900/20 text-rose-500 border border-rose-900/50 disabled:opacity-50"
                      : "bg-rose-900/20 border border-rose-900/50 text-rose-400 hover:bg-rose-900/30 hover:text-rose-300"
                  }`}
                >
                  Revoke link
                </button>
              </div>

              <p className="text-[10px] text-stone-500 mt-4">
                Revoking disables the link permanently. Create a new one to share again.
              </p>
            </>
          )}
        </div>

        <div className="px-6 py-4 border-t border-white/5 bg-stone-900/50">
          <button
            onClick={onClose}
            className="w-full min-h-10 rounded-lg bg-stone-800 px-4 text-sm font-medium text-stone-200 hover:bg-stone-700 transition"
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );
}
