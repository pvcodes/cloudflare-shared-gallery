import type { ApiCollection } from "../../shared/types";
import { mediaUrl } from "../lib/api";
import { IconStack } from "./icons";
import VideoThumbnail from "./VideoThumbnail";

/**
 * Collection folder tile, drawn as a small pile of prints: two offset,
 * slightly rotated "prints" peek out from behind the cover photo.
 */
export default function CollectionTile({
  collection,
  onOpen,
}: {
  collection: ApiCollection;
  onOpen: () => void;
}) {
  const cover = collection.cover;
  const stackedVideos = cover?.contentType.startsWith("video/")
    ? collection.previewImages.filter((image) => image.id !== cover.id).slice(0, 2)
    : [];
  return (
    <button
      type="button"
      onClick={onOpen}
      aria-label={`Open collection ${collection.name}, ${collection.memberCount} photos`}
      className="group flex w-full flex-col gap-2 rounded-xl p-2 text-left outline-none hover:bg-stone-900/60 focus-visible:ring-2 focus-visible:ring-amber-400"
    >
      <div className="relative aspect-square w-full">
        <div
          aria-hidden
          className={`absolute rounded-lg bg-stone-800 ${stackedVideos.length > 0 ? "inset-x-1 top-0.5 bottom-0 -rotate-6" : "inset-1 -rotate-3 transition-transform duration-300 group-hover:-rotate-6 motion-reduce:transition-none"}`}
        >
          {stackedVideos[1] && (
            <img src={mediaUrl(stackedVideos[1].mediaKey, "thumb")} alt="" className="h-full w-full rounded-lg object-cover" />
          )}
        </div>
        <div
          aria-hidden
          className={`absolute rounded-lg bg-stone-700/80 ${stackedVideos.length > 0 ? "inset-x-1 top-1 bottom-0.5 rotate-3" : "inset-1 rotate-2 transition-transform duration-300 group-hover:rotate-4 motion-reduce:transition-none"}`}
        >
          {stackedVideos[0] && (
            <img src={mediaUrl(stackedVideos[0].mediaKey, "thumb")} alt="" className="h-full w-full rounded-lg object-cover" />
          )}
        </div>
        <div className={`absolute overflow-hidden rounded-lg bg-stone-800 shadow-md ${stackedVideos.length > 0 ? "inset-x-2 top-1 bottom-2" : "inset-0"}`}>
          {cover ? (
            cover.contentType.startsWith("video/") ? (
              <VideoThumbnail imageId={cover.id} mediaKey={cover.mediaKey} className="h-full w-full" />
            ) : <img
              src={mediaUrl(cover.mediaKey, "thumb")}
              alt=""
              loading="lazy"
              decoding="async"
              className="h-full w-full object-cover"
            />
          ) : (
            <div className="flex h-full w-full items-center justify-center text-3xl text-stone-600">
              <IconStack />
            </div>
          )}
        </div>
        <span className="absolute bottom-1.5 right-1.5 rounded-md bg-black/70 px-1.5 py-0.5 text-xs tabular-nums text-stone-200 backdrop-blur-sm">
          {collection.memberCount}
        </span>
      </div>
      <div className="px-1">
        <div className="truncate text-sm font-medium text-stone-200">{collection.name}</div>
        <div className="truncate text-xs text-stone-500">
          {collection.memberCount === 1 ? "1 photo" : `${collection.memberCount} photos`}
        </div>
      </div>
    </button>
  );
}
