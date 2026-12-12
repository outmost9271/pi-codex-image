import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { resizeImage } from "@earendil-works/pi-coding-agent";
import { getImageDimensions } from "@earendil-works/pi-tui";
import type { Reference } from "./client.ts";
import { localPath } from "./storage.ts";

const MiB = 1024 * 1024;
const maxPixels = 32 * 1024 * 1024;

export function inputLimit() {
  const value = Number(process.env.PI_CODEX_IMAGE_MAX_INPUTS ?? 16);
  return Number.isInteger(value) && value >= 1 && value <= 128 ? value : 16;
}

// Cap decoded dimensions before handing a compressed file to the host image decoder.
function inspect(bytes: Buffer) {
  const type = bytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a" ? "image/png"
    : bytes.subarray(0, 3).toString("hex") === "ffd8ff" ? "image/jpeg"
    : bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP" ? "image/webp" : undefined;
  if (!type) throw new Error("Only PNG, JPEG and WebP images are supported.");
  const dimensions = getImageDimensions(bytes.toString("base64"), type);
  if (!dimensions || !dimensions.widthPx || !dimensions.heightPx || dimensions.widthPx * dimensions.heightPx > maxPixels) {
    throw new Error("Invalid image dimensions or image exceeds 32 megapixels.");
  }
  return type;
}

export async function references(cwd: string, files: string[], signal: AbortSignal) {
  const images: Reference[] = [];
  let resized = 0, totalBytes = 0;
  if (!files.length) return { images, resized };
  if (files.length > inputLimit()) throw new Error(`Use at most ${inputLimit()} reference images.`);
  // Divide the budget across the entire batch. The original files are never modified.
  const side = Math.min(2048, Math.floor(Math.sqrt(16 * MiB / files.length)));
  const maxBytes = Math.min(5 * MiB, Math.floor(20 * MiB / files.length));
  for (const [index, file] of files.entries()) {
    signal.throwIfAborted();
    const path = localPath(cwd, file);
    const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
    let bytes: Buffer;
    try {
      const stat = await handle.stat();
      totalBytes += stat.size;
      if (!stat.isFile() || !stat.size || stat.size > 20 * MiB || totalBytes > 128 * MiB) {
        throw new Error(`Check reference ${index + 1}. Use regular files up to 20 MiB each and 128 MiB in total.`);
      }
      bytes = await handle.readFile({ signal });
      if (bytes.length !== stat.size) throw new Error("Reference image changed while being read.");
    } finally { await handle.close(); }
    const image = await resizeImage(bytes, inspect(bytes), { maxWidth: side, maxHeight: side, maxBytes, jpegQuality: 90 });
    signal.throwIfAborted();
    if (!image || image.data.length > maxBytes) throw new Error(`Failed to decode or resize reference ${index + 1}.`);
    if (image.wasResized) resized++;
    images.push({ image_url: `data:${image.mimeType};base64,${image.data}` });
  }
  return { images, resized };
}

export async function preview(png: Buffer) {
  const image = await resizeImage(png, inspect(png), { maxWidth: 768, maxHeight: 768, maxBytes: 768 * 1024 });
  if (!image) throw new Error("Could not decode the returned PNG. Check Pi image support. No file saved.");
  return {
    size: `${image.originalWidth}x${image.originalHeight}`,
    block: { type: "image" as const, mimeType: image.mimeType, data: image.data },
  };
}
