/**
 * Pre-generates the grid/lightbox JPEG variants in the browser so the Worker
 * only ever streams pre-built objects from R2. Resizing inside the Worker
 * exceeds the Free plan's 10 ms CPU limit.
 */

export interface ImageVariants {
  thumb: Blob;
  full: Blob;
}

interface DecodedImage {
  source: CanvasImageSource;
  width: number;
  height: number;
  release: () => void;
}

async function decodeImage(file: File): Promise<DecodedImage> {
  if (typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
      return {
        source: bitmap,
        width: bitmap.width,
        height: bitmap.height,
        release: () => bitmap.close(),
      };
    } catch {
      // Fall back to <img> decoding below.
    }
  }

  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    return {
      source: img,
      width: img.naturalWidth,
      height: img.naturalHeight,
      release: () => URL.revokeObjectURL(url),
    };
  } catch (err) {
    URL.revokeObjectURL(url);
    throw err;
  }
}

function renderJpeg(
  source: CanvasImageSource,
  sourceWidth: number,
  sourceHeight: number,
  maxWidth: number,
  quality: number,
): Promise<Blob> {
  const scale = Math.min(1, maxWidth / sourceWidth);
  const width = Math.max(1, Math.round(sourceWidth * scale));
  const height = Math.max(1, Math.round(sourceHeight * scale));

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) return Promise.reject(new Error("Canvas is not available"));

  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  // JPEG has no alpha channel; flatten transparent PNGs onto white.
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, width, height);
  ctx.drawImage(source, 0, 0, width, height);

  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob) resolve(blob);
        else reject(new Error("Could not encode image variant"));
      },
      "image/jpeg",
      quality,
    );
  });
}

export async function generateImageVariants(file: File): Promise<ImageVariants> {
  const decoded = await decodeImage(file);
  try {
    const [thumb, full] = await Promise.all([
      renderJpeg(decoded.source, decoded.width, decoded.height, 480, 0.78),
      renderJpeg(decoded.source, decoded.width, decoded.height, 1600, 0.85),
    ]);
    return { thumb, full };
  } finally {
    decoded.release();
  }
}
