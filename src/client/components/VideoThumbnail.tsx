import { useEffect, useRef, useState } from "react";
import { mediaUrl } from "../lib/api";

/** Serve a cached frame, generating and caching one on the first supported browser view. */
export default function VideoThumbnail({
  imageId,
  mediaKey,
  playbackKey,
  className = "",
}: {
  imageId: string;
  mediaKey: string;
  playbackKey?: string | null;
  className?: string;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const [cacheMiss, setCacheMiss] = useState(false);
  const [posterUrl, setPosterUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const video = videoRef.current;
    if (!cacheMiss || !video) return;
    let cancelled = false;
    let captured = false;
    let objectUrl: string | null = null;

    const capture = () => {
      if (cancelled || captured || !video.videoWidth || !video.videoHeight) return;
      captured = true;
      const scale = Math.min(1, 480 / Math.max(video.videoWidth, video.videoHeight));
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
      canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
      const context = canvas.getContext("2d");
      if (!context) {
        setFailed(true);
        return;
      }
      context.drawImage(video, 0, 0, canvas.width, canvas.height);
      canvas.toBlob(async (blob) => {
        if (!blob || cancelled) {
          setFailed(true);
          return;
        }
        objectUrl = URL.createObjectURL(blob);
        setPosterUrl(objectUrl);
        try {
          const response = await fetch(`/api/images/${encodeURIComponent(imageId)}/video-thumbnail`, {
            method: "POST",
            credentials: "same-origin",
            headers: { "Content-Type": "image/jpeg" },
            body: blob,
          });
          if (!response.ok) console.warn("Video thumbnail cache failed", response.status);
        } catch (err) {
          console.warn("Video thumbnail cache failed", err);
        }
      }, "image/jpeg", 0.78);
    };

    const seekToPreview = () => {
      if (video.duration > 0 && Number.isFinite(video.duration)) {
        video.currentTime = Math.min(0.5, video.duration / 2);
      }
    };

    const load = () => {
      video.src = mediaUrl(playbackKey ?? mediaKey);
      video.load();
    };

    video.addEventListener("loadedmetadata", seekToPreview);
    video.addEventListener("loadeddata", capture);
    video.addEventListener("seeked", capture);
    if ("IntersectionObserver" in window && containerRef.current) {
      const observer = new IntersectionObserver(
        (entries) => {
          if (entries.some((entry) => entry.isIntersecting)) {
            observer.disconnect();
            load();
          }
        },
        { rootMargin: "160px" },
      );
      observer.observe(containerRef.current);
      return () => {
        cancelled = true;
        observer.disconnect();
        video.removeEventListener("loadedmetadata", seekToPreview);
        video.removeEventListener("loadeddata", capture);
        video.removeEventListener("seeked", capture);
        if (objectUrl) URL.revokeObjectURL(objectUrl);
      };
    }

    load();
    return () => {
      cancelled = true;
      video.removeEventListener("loadedmetadata", seekToPreview);
      video.removeEventListener("loadeddata", capture);
      video.removeEventListener("seeked", capture);
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [cacheMiss, imageId, mediaKey, playbackKey]);

  return (
    <div ref={containerRef} className={`overflow-hidden bg-stone-800 ${className}`}>
      {!cacheMiss && !failed && (
        <img
          src={mediaUrl(mediaKey, "thumb")}
          alt=""
          loading="lazy"
          decoding="async"
          onError={() => setCacheMiss(true)}
          className="absolute inset-0 h-full w-full object-cover"
        />
      )}
      {cacheMiss && !failed && !posterUrl && (
        <video
          ref={videoRef}
          muted
          playsInline
          preload="metadata"
          aria-hidden="true"
          onError={() => setFailed(true)}
          className="h-full w-full object-cover"
        />
      )}
      {(failed || (cacheMiss && !posterUrl)) && (
        <div className="absolute inset-0 flex items-center justify-center text-xs font-semibold tracking-widest text-stone-300">
          VIDEO
        </div>
      )}
      {posterUrl && <img src={posterUrl} alt="" className="absolute inset-0 h-full w-full object-cover" />}
      <span className="absolute bottom-2 left-2 rounded bg-black/70 px-1.5 py-0.5 text-[10px] font-semibold tracking-wide text-white">
        VIDEO
      </span>
    </div>
  );
}
