/** Content types accepted for upload, mapped to the R2 key extension. */
export const ALLOWED_IMAGE_TYPES: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/avif": "avif",
};

export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024; // 50 MB (Free plan body cap is 100 MB)

/** Pre-generated responsive variants stored beside the original in R2. */
export type MediaVariant = "thumb" | "full";
export const MAX_VARIANT_BYTES = 2 * 1024 * 1024; // 2 MB JPEG cap

/**
 * Generates the R2 object key for a new upload. Always server-generated —
 * never derived from the user-supplied filename.
 */
export function generateR2Key(imageId: string, contentType: string): string {
  return `${imageId}.${ALLOWED_IMAGE_TYPES[contentType] ?? "bin"}`;
}

/**
 * Key for a pre-generated variant of an original photo, e.g.
 * `abc.jpg` -> `abc.thumb.jpg` / `abc.full.jpg`.
 */
export function variantR2Key(originalKey: string, variant: MediaVariant): string {
  const base = originalKey.replace(/\.[^./]+$/, "");
  return `${base}.${variant}.jpg`;
}

/** True for derivative photo variants (`<base>.thumb.jpg` / `<base>.full.jpg`). */
export function isPhotoVariantKey(key: string): boolean {
  return /\.(thumb|full)\.jpg$/i.test(key);
}

/** Sanitizes the client-declared original filename (display metadata only). */
export function sanitizeOriginalName(raw: string | null, fallback: string): string {
  if (!raw) return fallback;
  let name = raw;
  try {
    name = decodeURIComponent(raw);
  } catch {
    // keep raw
  }
  name = name
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replaceAll("/", "_")
    .replaceAll("\\", "_")
    .trim()
    .slice(0, 200);
  return name.length > 0 ? name : fallback;
}
