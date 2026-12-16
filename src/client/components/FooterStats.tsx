import { useEffect, useState } from "react";
import type { ApiStats } from "../../shared/types";
import * as api from "../lib/api";
import { subscribe } from "../lib/events";

function formatStorage(bytes: number): string {
  const gb = bytes / 1_000_000_000;
  if (gb >= 1) return `${gb.toFixed(1)} GB`;
  const mb = bytes / 1_000_000;
  return mb >= 1 ? `${Math.round(mb)} MB` : `${Math.max(1, Math.round(bytes / 1_000))} KB`;
}

/**
 * Quiet gallery totals for the footer: photos, videos, contributors, and
 * indexed bytes stored in R2.
 */
export default function FooterStats() {
  const [stats, setStats] = useState<ApiStats | null>(null);

  useEffect(() => {
    const load = () => {
      api.getStats().then(setStats).catch(() => {
        /* stats are decorative; fail silently */
      });
    };
    load();
    const unsub1 = subscribe("images-changed", load);
    const unsub2 = subscribe("collections-changed", load);
    return () => {
      unsub1();
      unsub2();
    };
  }, []);

  if (!stats) return null;

  return (
    <div className="flex flex-col items-center gap-1.5 text-xs text-stone-500">
      <div className="flex flex-wrap items-center justify-center gap-x-2 tabular-nums">
        <span>{stats.photoCount === 1 ? "1 photo" : `${stats.photoCount} photos`}</span>
        <span aria-hidden>·</span>
        <span>{stats.videoCount === 1 ? "1 video" : `${stats.videoCount} videos`}</span>
        <span aria-hidden>·</span>
        <span>
          {stats.contributorCount === 1
            ? "1 contributor"
            : `${stats.contributorCount} contributors`}
        </span>
        <span aria-hidden>·</span>
        <span>
          {formatStorage(stats.bytesUsed)} stored
        </span>
      </div>
    </div>
  );
}
