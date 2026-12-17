import { useEffect, useState } from "react";
import * as api from "../lib/api";
import { IconLink, IconImage, IconCopy, IconUser } from "../components/icons";
import Lightbox from "../components/Lightbox";
import type { ApiImage } from "../../shared/types";

function fmtDate(ms: number): string {
  return new Date(ms).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function fmtExpiry(ms: number | null): string {
  if (!ms) return "Never";
  const d = new Date(ms);
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

function thumbUrl(key: string): string {
  return `/media/${encodeURIComponent(key)}?v=thumb`;
}

export default function Shares({
  onBack,
}: {
  onBack: () => void;
}) {
  const [shares, setShares] = useState<Array<{
    id: string;
    token: string;
    expires_at: number | null;
    created_at: number;
    created_by: string | null;
    image_count: number;
    images: Array<{
      id: string;
      mediaKey: string;
      playbackKey: string | null;
      contentType: string;
      originalName: string;
    }>;
  }>>([]);
  const [logs, setLogs] = useState<Map<string, Array<{
    visitor_name: string;
    visitor_note: string | null;
    ip_addr: string;
    accessed_at: number;
  }>>>(new Map());
  const [loading, setLoading] = useState(true);
  const [revoking, setRevoking] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copying, setCopying] = useState<string | null>(null);
  const [lightbox, setLightbox] = useState<{ index: number; shareId: string } | null>(null);

  useEffect(() => {
    loadShares();
  }, []);

  async function loadShares() {
    setLoading(true);
    setError(null);
    try {
      const data = await api.listShares();
      setShares(data);
      const logMap = new Map<string, Array<{
        visitor_name: string;
        visitor_note: string | null;
        ip_addr: string;
        accessed_at: number;
      }>>();
      await Promise.all(
        data.map(async (s) => {
          try {
            const ls = await api.listShareAccessLogs(s.id);
            logMap.set(s.id, ls);
          } catch {
            logMap.set(s.id, []);
          }
        }),
      );
      setLogs(logMap);
    } catch (err) {
      setError("Failed to load shares.");
    } finally {
      setLoading(false);
    }
  }

  async function revoke(id: string) {
    if (!confirm("Revoke this share link? Anyone with it will lose access.")) return;
    setRevoking(id);
    try {
      await api.deleteShare(id);
      setShares((prev) => prev.filter((s) => s.id !== id));
      logs.delete(id);
    } catch {
      setError("Failed to revoke share.");
    } finally {
      setRevoking(null);
    }
  }

  async function copyLink(token: string) {
    setCopying(token);
    try {
      await navigator.clipboard.writeText(`${window.location.origin}/share/${token}`);
      setTimeout(() => setCopying(null), 1500);
    } catch {
      setCopying(null);
    }
  }

  if (loading) {
    return (
      <div className="flex h-full items-center justify-center bg-stone-950">
        <div className="h-8 w-8 animate-spin rounded-full border-2 border-stone-700 border-t-amber-400" role="status" aria-label="Loading" />
      </div>
    );
  }

  return (
    <>
      <div className="max-w-3xl mx-auto px-3 sm:px-4 space-y-4">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-sm font-semibold uppercase tracking-widest text-stone-500">Share links</h1>
          <p className="text-xs text-stone-400">Revoke a link to instantly cut off access for everyone who has it.</p>
        </div>
        <button
          onClick={onBack}
          className="min-h-10 rounded-lg px-3 text-sm text-stone-300 hover:bg-stone-800"
        >
          Back
        </button>
      </div>

      {error && (
        <div className="rounded-lg bg-rose-900/20 px-3 py-2 text-xs text-rose-400">{error}</div>
      )}

      <div className="rounded-xl border border-stone-800 bg-stone-900/95 overflow-hidden">
        {shares.length === 0 && (
          <div className="p-8 text-center">
            <p className="text-stone-400">No share links yet. Create one from the photo grid or lightbox.</p>
          </div>
        )}
        {shares.map((share) => {
          const shareLogs = logs.get(share.id) ?? [];
          const visitorNames = [...new Set(shareLogs.map((l) => l.visitor_name))];
          const link = `${window.location.origin}/share/${share.token}`;
          return (
            <div key={share.id} className="border-b border-stone-800 last:border-0">
              <div className="px-4 py-4">
                {/* Header: link + revoke */}
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-3">
                  <div className="flex items-center gap-3 flex-1 min-w-0">
                    <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-stone-800 shrink-0">
                      <IconLink className="text-stone-400" width="1em" height="1em" />
                    </div>
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-stone-100 truncate">
                        {share.image_count} image{share.image_count !== 1 ? "s" : ""} shared
                      </p>
                      <p className="text-xs text-stone-500">
                        Created {fmtDate(share.created_at)} &middot;
                        Expires {fmtExpiry(share.expires_at)}
                      </p>
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <div className="relative flex-1 sm:w-64 min-w-0">
                      <input
                        type="text"
                        value={link}
                        readOnly
                        className="w-full px-3 py-2 rounded-lg bg-stone-800 border border-stone-700 text-xs text-stone-300 truncate focus:outline-none focus:border-amber-400"
                      />
                      <button
                        onClick={() => copyLink(share.token)}
                        disabled={copying === share.token}
                        className={`absolute right-1 top-1 h-7 w-7 rounded-lg flex items-center justify-center transition-all ${
                          copying === share.token
                            ? "bg-amber-400 text-stone-950"
                            : "bg-stone-800 text-stone-400 hover:bg-stone-700 hover:text-stone-200"
                        }`}
                        aria-label={copying === share.token ? "Copied" : "Copy link"}
                      >
                        {copying === share.token ? (
                          <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" /></svg>
                        ) : (
                          <IconCopy width="1em" height="1em" />
                        )}
                      </button>
                    </div>
                    <button
                      onClick={() => revoke(share.id)}
                      disabled={revoking === share.id}
                      className="min-h-9 rounded px-3 text-xs font-medium text-rose-400 hover:bg-rose-900/20 disabled:opacity-50 transition"
                    >
                      {revoking === share.id ? "Revoking…" : "Revoke"}
                    </button>
                  </div>
                </div>

                {/* Thumbnail grid */}
                <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-2 px-1">
                  {share.images.map((img, idx) => {
                    const isVideo = img.contentType.startsWith("video/");
                    return (
                      <div
                        key={img.id}
                        onClick={() => setLightbox({ index: idx, shareId: share.id })}
                        className="aspect-square rounded-lg bg-stone-800 overflow-hidden relative border border-white/5 cursor-pointer hover:bg-stone-700 transition"
                      >
                        {isVideo ? (
                          <div className="absolute inset-0 bg-stone-900 flex items-center justify-center">
                            <IconImage className="text-stone-500" width="0.9em" height="0.9em" />
                            <span className="absolute bottom-1 right-1 text-[9px] text-stone-400">VID</span>
                          </div>
                        ) : (
                          <img src={thumbUrl(img.mediaKey)} alt={img.originalName} className="h-full w-full object-cover" />
                        )}
                        <span className="absolute bottom-0 left-0 right-0 p-1 bg-black/60 text-[9px] text-stone-200 truncate">
                          {img.originalName}
                        </span>
                      </div>
                    );
                  })}
                </div>

                {/* Who has accessed */}
                {shareLogs.length > 0 && (
                  <div className="mt-4 px-2">
                    <div className="flex items-center gap-2 mb-2">
                      <IconUser className="text-stone-500" width="1em" height="1em" />
                      <p className="text-xs font-medium text-stone-500">Opened by {visitorNames.length} person{visitorNames.length !== 1 ? "s" : ""}</p>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      {visitorNames.map((name) => (
                        <span key={name} className="px-2 py-1 rounded bg-stone-800/50 border border-stone-700/50 text-[10px] text-stone-300">
                          {name}
                        </span>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>

    {lightbox && (
      <Lightbox
        images={
          (shares.find((s) => s.id === lightbox.shareId)?.images ?? []) as unknown as ApiImage[]
        }
        index={lightbox.index}
        onNavigate={(idx) => setLightbox({ index: idx, shareId: lightbox.shareId })}
        onClose={() => setLightbox(null)}
        onImageUpdated={() => {}}
        onImageDeleted={() => {}}
      />
    )}
    </>
  );
}
