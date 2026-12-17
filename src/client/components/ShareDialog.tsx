import { useEffect, useRef, useState } from "react";
import type { ApiImage } from "../../shared/types";
import * as api from "../lib/api";
import { IconCheck, IconLink, IconTrash, IconX } from "./icons";

/**
 * Creates a single share token for the whole image set (one URL unlocks all
 * selected media) and shows that link with copy + revoke. Does NOT surface
 * historical shares, so opening the dialog never lists old links.
 */
export default function ShareDialog({
  images,
  onClose,
}: {
  images: ApiImage[];
  onClose: () => void;
}) {
  const [share, setShare] = useState<{ id: string; imageId: string; token: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState<boolean>(false);
  const createdKey = useRef<string | null>(null);
  const imagesRef = useRef<ApiImage[]>(images);
  imagesRef.current = images;

  // Stable key for the current image set so re-renders with new array
  // references don't re-trigger share creation.
  const imagesKey = images.map((i) => i.id).join(",");

  const url = share
    ? `${window.location.origin}${api.shareUrl(share.token)}`
    : "";

  async function createShare() {
    if (createdKey.current === imagesKey || busy) return;
    createdKey.current = imagesKey;
    setBusy(true);
    setError(null);
    try {
      const created = await api.createShare(
        imagesRef.current.map((i) => i.id),
      );
      setShare({ id: created.id, imageId: created.id, token: created.token });
      setCopied(false);
    } catch {
      setError("Couldn't create share link. Try again.");
    } finally {
      setBusy(false);
    }
  }

  async function revokeShare() {
    if (!share) return;
    try {
      await api.deleteShare(share.id);
      setShare(null);
      setCopied(false);
    } catch {
      setError("Couldn't revoke share link. Try again.");
    }
  }

  // Auto-create one share for the whole image set when the dialog opens.
  useEffect(() => {
    createShare();
  }, [imagesKey]);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Share links"
      className="fixed inset-0 z-50 flex flex-col bg-black/80 outline-none"
    >
      <div className="flex min-h-0 flex-1 flex-col">
        {/* Header */}
        <div className="flex items-center justify-between px-4 py-3 text-stone-200 border-b border-white/10">
          <h2 className="text-sm font-semibold uppercase tracking-[0.12em]">
            Share {images.length === 1 ? "photo" : `${images.length} photos`}
          </h2>
          <button
            onClick={onClose}
            aria-label="Close"
            className="-mr-1 flex h-9 w-9 items-center justify-center rounded-full text-stone-400 hover:bg-white/10 hover:text-stone-200"
          >
            <IconX width="0.75em" height="0.75em" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-4">
          {error && (
            <div className="mb-4 rounded-lg bg-rose-900/20 px-3 py-2 text-xs text-rose-400">
              {error}
            </div>
          )}
          {busy && !share ? (
            <div className="flex flex-col items-center justify-center py-12 text-stone-500">
              Creating share link…
            </div>
          ) : !share ? (
            <div className="flex flex-col items-center justify-center py-12 text-stone-500">
              No share link yet
            </div>
          ) : (
            <div className="flex flex-col gap-2 rounded-lg border border-white/10 bg-white/5 px-3 py-2">
              <div className="flex items-center gap-2">
                <a
                  href={url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex-1 min-w-0 truncate text-sm text-stone-300 underline underline-offset-2 hover:text-stone-200"
                  title={url}
                >
                  {url}
                </a>
                <button
                  onClick={() => {
                    navigator.clipboard.writeText(url);
                    setCopied(true);
                    setTimeout(() => setCopied(false), 1500);
                  }}
                  aria-label={copied ? "Copied" : "Copy link"}
                  title={copied ? "Copied" : "Copy link"}
                  className={`flex h-10 w-10 items-center justify-center rounded-full text-sm transition ${copied ? "bg-amber-400 text-stone-950" : "bg-white/10 text-stone-400 hover:bg-white/20"}`}
                >
                  {copied ? (
                    <IconCheck width="1em" height="1em" />
                  ) : (
                    <IconLink width="1em" height="1em" />
                  )}
                </button>
                <button
                  onClick={revokeShare}
                  aria-label="Revoke link"
                  title="Revoke link"
                  className="flex h-10 w-10 items-center justify-center rounded-full text-sm text-stone-400 hover:bg-rose-900/30 hover:text-rose-400 transition"
                >
                  <IconTrash width="0.9em" height="0.9em" />
                </button>
              </div>
              <p className="text-[10px] text-stone-500">
                One link for{" "}
                {images.length === 1
                  ? "this photo"
                  : `${images.length} photos`}. Anyone with it can view
                without signing in. Click the trash icon to disable the link.
              </p>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-4 py-3 border-t border-white/10 flex justify-end gap-2">
          <button
            onClick={onClose}
            className="min-h-10 rounded-lg px-3 text-sm text-stone-300 hover:bg-white/10"
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );
}
