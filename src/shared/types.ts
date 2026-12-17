/**
 * API data shapes shared between the Worker and the React client.
 * All timestamps are Unix epoch milliseconds.
 */

export interface ApiImage {
  id: string;
  /** R2 object key for the original file (download/archive). */
  mediaKey: string;
  /** Optional smaller video rendition for browser playback. */
  playbackKey: string | null;
  originalName: string;
  contentType: string;
  sizeBytes: number;
  width: number | null;
  height: number | null;
  /** Doubles as alt text. */
  caption: string | null;
  uploadedBy: string | null;
  /** EXIF capture time (epoch ms) when the original carried one. */
  takenAt: number | null;
  /** EXIF camera make/model when the original carried one. */
  camera: string | null;
  /** Set while the photo sits in Recently deleted (soft delete). */
  deletedAt: number | null;
  deletedBy: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface ApiImageMembership {
  collectionId: string;
  name: string;
  slug: string;
  addedBy: string | null;
  addedAt: number;
}

export interface ApiImageDetail extends ApiImage {
  collections: ApiImageMembership[];
}

export interface ApiCollection {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  coverImageId: string | null;
  sortOrder: number;
  createdBy: string | null;
  createdAt: number;
  updatedAt: number;
  memberCount: number;
  /** Explicit cover, falling back to the most recently added member. */
  cover: ApiImage | null;
  /** Additional cached video frames used to build a layered video collection cover. */
  previewImages: ApiImage[];
}

export interface ApiCollectionDetail extends ApiCollection {
  images: ApiImage[];
  cursor: string | null;
}

export interface Paginated<T> {
  items: T[];
  /** Opaque cursor for the next page; null when exhausted. */
  cursor: string | null;
}

export type ImageFilter = "all" | "untagged";

export interface ApiError {
  error: string;
}

export interface ApiStats {
  photoCount: number;
  videoCount: number;
  /** Distinct attribution names across uploads, tagging, and collections. */
  contributorCount: number;
  /** Indexed originals plus cached video thumbnail objects, in bytes. */
  bytesUsed: number;
}

export interface ApiUpdates {
  /** Photos added by others since the given watermark. */
  newCount: number;
  /** Newest photo timestamp overall; the client's next watermark. */
  latestCreatedAt: number | null;
}

export interface ApiStorageScan {
  scannedAt: number;
  d1Images: number;
  d1VideoThumbnails: number;
  r2Objects: number;
  /** R2 object keys with no matching D1 image/thumbnail record (sample). */
  orphanR2Keys: string[];
  orphanR2Count: number;
  /** D1 image keys whose R2 object is missing (sample). */
  missingImageKeys: string[];
  missingImageCount: number;
  /** D1 thumbnail keys whose R2 object is missing (sample). */
  missingThumbnailKeys: string[];
  missingThumbnailCount: number;
  /** Orphan R2 objects imported into D1 during this scan (sample). */
  importedKeys: string[];
  importedCount: number;
  /** Imported media (sample) so the client can finish post-import work (e.g. video thumbs). */
  importedMedia: Array<{ id: string; r2Key: string; contentType: string }>;
}

export interface ApiShare {
  id: string;
  imageId: string;
  token: string;
  expiresAt: number | null;
  createdAt: number;
  createdBy: string | null;
  images?: Array<{
    id: string;
    mediaKey: string;
    playbackKey?: string | null;
    contentType: string;
    originalName: string;
  }>;
}

