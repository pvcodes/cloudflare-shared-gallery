import { useEffect, useRef, useState } from "react";
import { logout, scanStorage } from "../lib/api";
import { navigateTo } from "../lib/router";
import { getStoredDisplayName } from "../lib/user";
import type { ApiStorageScan } from "../../shared/types";
import DisplayNamePrompt from "./DisplayNamePrompt";
import { IconGear } from "./icons";

async function generateVideoThumbnail(id: string, r2Key: string): Promise<boolean> {
  return new Promise((resolve) => {
    const video = document.createElement("video");
    video.muted = true;
    video.playsInline = true;
    video.preload = "metadata";
    video.crossOrigin = "use-credentials";

    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      video.removeEventListener("loadedmetadata", onMeta);
      video.removeEventListener("seeked", onSeek);
      video.removeEventListener("error", onErr);
      video.pause();
      video.removeAttribute("src");
      video.load();
      resolve(ok);
    };
    const onErr = () => finish(false);
    const capture = () => {
      if (done || !video.videoWidth || !video.videoHeight) return;
      const scale = Math.min(1, 480 / Math.max(video.videoWidth, video.videoHeight));
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
      canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
      const ctx = canvas.getContext("2d");
      if (!ctx) return finish(false);
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      canvas.toBlob(async (blob) => {
        if (!blob) return finish(false);
        try {
          const res = await fetch(`/api/images/${encodeURIComponent(id)}/video-thumbnail`, {
            method: "POST",
            credentials: "same-origin",
            headers: { "Content-Type": "image/jpeg" },
            body: blob,
          });
          finish(res.ok);
        } catch {
          finish(false);
        }
      }, "image/jpeg", 0.78);
    };
    const onSeek = () => capture();
    const onMeta = () => {
      if (video.duration > 0 && Number.isFinite(video.duration)) {
        video.currentTime = Math.min(0.5, video.duration / 2);
      } else {
        capture();
      }
    };

    video.addEventListener("loadedmetadata", onMeta);
    video.addEventListener("seeked", onSeek);
    video.addEventListener("error", onErr);
    // Safety timeout so the scan UI never hangs forever.
    setTimeout(() => finish(false), 15000);
    video.src = `/media/${encodeURIComponent(r2Key)}`;
    video.load();
  });
}

/** Small settings control: change display name, log out. */
export default function SettingsMenu({ onLoggedOut }: { onLoggedOut: () => void }) {
  const [open, setOpen] = useState(false);
  const [editingName, setEditingName] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [scanStatus, setScanStatus] = useState<string | null>(null);
  const [scanResult, setScanResult] = useState<ApiStorageScan | null>(null);
  const [scanError, setScanError] = useState<string | null>(null);
  const [showScanResult, setShowScanResult] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [open]);

  async function runScan() {
    if (scanning) return;
    setOpen(false);
    setScanning(true);
    setScanError(null);
    setScanResult(null);
    setShowScanResult(false);
    setScanStatus("Scanning R2 and D1, importing orphan media...");
    try {
      const result = await scanStorage();
      const videos = result.importedMedia.filter((m) => m.contentType.startsWith("video/"));
      if (videos.length > 0) {
        let done = 0;
        for (const v of videos) {
          done += 1;
          setScanStatus(`Generating video thumbnails (${done}/${videos.length})...`);
          await generateVideoThumbnail(v.id, v.r2Key);
        }
      }
      setScanResult(result);
      setScanStatus(null);
    } catch (err) {
      setScanError(err instanceof Error ? err.message : "Scan failed");
      setScanStatus(null);
    } finally {
      setScanning(false);
    }
  }

  const name = getStoredDisplayName();

  return (
    <div ref={menuRef} className="relative">
      <button
        onClick={() => setOpen((v) => !v)}
        aria-label="Settings"
        aria-expanded={open}
        className="flex h-11 w-11 items-center justify-center rounded-full text-lg text-stone-400 hover:bg-stone-900 hover:text-stone-200"
      >
        <IconGear />
      </button>
      {open && (
        <div className="absolute right-0 top-12 z-40 w-56 rounded-xl border border-stone-800 bg-stone-900 p-1.5 shadow-xl">
          <div className="px-3 py-2 text-xs text-stone-500">
            {name ? (
              <>
                Signed in as <span className="font-medium text-stone-300">{name}</span>
              </>
            ) : (
              "No display name set"
            )}
          </div>
          <button
            onClick={() => {
              setOpen(false);
              setEditingName(true);
            }}
            className="block w-full min-h-11 rounded-lg px-3 text-left text-sm text-stone-200 hover:bg-stone-800"
          >
            Change display name
          </button>
          <button
            onClick={() => {
              setOpen(false);
              navigateTo({ name: "deleted" });
            }}
            className="block w-full min-h-11 rounded-lg px-3 text-left text-sm text-stone-200 hover:bg-stone-800"
          >
            Recently deleted
          </button>
          <button
            onClick={() => void runScan()}
            className="block w-full min-h-11 rounded-lg px-3 text-left text-sm text-stone-200 hover:bg-stone-800"
          >
            Force scan storage
          </button>
          <button
            onClick={() => {
              void logout().finally(onLoggedOut);
            }}
            className="block w-full min-h-11 rounded-lg px-3 text-left text-sm text-stone-200 hover:bg-stone-800"
          >
            Log out
          </button>
        </div>
      )}
      {editingName && (
        <DisplayNamePrompt initialName={name ?? ""} onDone={() => setEditingName(false)} />
      )}
      {scanning && (
        <div className="fixed bottom-4 left-1/2 z-50 flex -translate-x-1/2 items-center gap-3 rounded-full border border-stone-700 bg-stone-900 px-4 py-2 text-sm text-stone-200 shadow-lg">
          <span className="inline-block h-3.5 w-3.5 animate-spin rounded-full border-2 border-stone-500 border-t-stone-200" aria-hidden />
          <span>{scanStatus ?? "Scanning storage..."}</span>
        </div>
      )}
      {!scanning && !showScanResult && (scanResult || scanError) && (
        <div className="fixed bottom-4 left-1/2 z-50 flex -translate-x-1/2 items-center gap-3 rounded-full border border-stone-700 bg-stone-900 px-4 py-2 text-sm text-stone-200 shadow-lg">
          <span>{scanError ? "Storage scan failed" : `Storage scan complete${scanResult ? ` (${scanResult.importedCount} imported)` : ""}`}</span>
          <button
            onClick={() => setShowScanResult(true)}
            className="rounded-md bg-stone-800 px-2 py-1 text-xs font-medium text-stone-100 hover:bg-stone-700"
          >
            View
          </button>
          <button
            onClick={() => {
              setScanResult(null);
              setScanError(null);
            }}
            className="rounded-md px-2 py-1 text-xs text-stone-400 hover:text-stone-200"
          >
            Dismiss
          </button>
        </div>
      )}
      {!scanning && showScanResult && (scanResult || scanError) && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
          <div className="w-full max-w-lg rounded-2xl border border-stone-800 bg-stone-950 p-5 text-stone-200 shadow-2xl">
            <div className="mb-3 flex items-center justify-between gap-4">
              <h2 className="text-base font-semibold">Storage scan</h2>
              <button
                onClick={() => {
                  setShowScanResult(false);
                  setScanResult(null);
                  setScanError(null);
                }}
                className="rounded-lg px-2 py-1 text-sm text-stone-400 hover:bg-stone-900 hover:text-stone-200"
              >
                Close
              </button>
            </div>
            {scanError && <p className="text-sm text-red-400">{scanError}</p>}
            {scanResult && (
              <div className="space-y-3 text-sm">
                <div className="grid grid-cols-2 gap-2 rounded-xl bg-stone-900 p-3 text-stone-300">
                  <div>D1 images: <span className="font-medium text-stone-100">{scanResult.d1Images}</span></div>
                  <div>R2 objects: <span className="font-medium text-stone-100">{scanResult.r2Objects}</span></div>
                  <div>D1 video thumbs: <span className="font-medium text-stone-100">{scanResult.d1VideoThumbnails}</span></div>
                  <div>Scanned: <span className="font-medium text-stone-100">{new Date(scanResult.scannedAt).toLocaleString()}</span></div>
                </div>
                <p className={scanResult.importedCount > 0 ? "text-emerald-400" : "text-stone-300"}>
                  Imported into D1: {scanResult.importedCount}
                </p>
                {scanResult.importedKeys.length > 0 && (
                  <pre className="max-h-32 overflow-auto rounded-lg bg-stone-900 p-2 text-xs text-stone-400">{scanResult.importedKeys.join("\n")}</pre>
                )}
                <p className={scanResult.orphanR2Count > 0 ? "text-amber-400" : "text-emerald-400"}>
                  Remaining orphan R2 objects: {scanResult.orphanR2Count}
                </p>
                {scanResult.orphanR2Keys.length > 0 && (
                  <pre className="max-h-32 overflow-auto rounded-lg bg-stone-900 p-2 text-xs text-stone-400">{scanResult.orphanR2Keys.join("\n")}</pre>
                )}
                <p className={scanResult.missingImageCount + scanResult.missingThumbnailCount > 0 ? "text-amber-400" : "text-emerald-400"}>
                  Missing R2 objects for D1 records: {scanResult.missingImageCount + scanResult.missingThumbnailCount}
                </p>
                {(scanResult.missingImageKeys.length > 0 || scanResult.missingThumbnailKeys.length > 0) && (
                  <pre className="max-h-32 overflow-auto rounded-lg bg-stone-900 p-2 text-xs text-stone-400">{[...scanResult.missingImageKeys, ...scanResult.missingThumbnailKeys].join("\n")}</pre>
                )}
                {scanResult.importedCount > 0 && (
                  <p className="text-stone-400">Reload the gallery to see imported media.</p>
                )}
                {scanResult.orphanR2Count === 0 && scanResult.missingImageCount === 0 && scanResult.missingThumbnailCount === 0 && (
                  <p className="text-stone-400">No orphan or missing objects detected.</p>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
