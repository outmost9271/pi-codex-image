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
  if (!type) throw new Error("仅支持 PNG、JPEG 和 WebP 图片。");
  const dimensions = getImageDimensions(bytes.toString("base64"), type);
  if (!dimensions || !dimensions.widthPx || !dimensions.heightPx || dimensions.widthPx * dimensions.heightPx > maxPixels) {
    throw new Error("图片尺寸无效或超过 32 兆像素。");
  }
  return type;
}

export async function references(cwd: string, files: string[], signal: AbortSignal) {
  const images: Reference[] = [];
  let resized = 0, totalBytes = 0;
  if (!files.length) return { images, resized };
  if (files.length > inputLimit()) throw new Error(`最多可传入 ${inputLimit()} 张参考图。`);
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
        throw new Error(`参考图 ${index + 1} 须为普通文件，单张上限 20 MiB，合计上限 128 MiB。`);
      }
      bytes = await handle.readFile({ signal });
      if (bytes.length !== stat.size) throw new Error("参考图在读取时发生变化。");
    } finally { await handle.close(); }
    const image = await resizeImage(bytes, inspect(bytes), { maxWidth: side, maxHeight: side, maxBytes, jpegQuality: 90 });
    signal.throwIfAborted();
    if (!image || image.data.length > maxBytes) throw new Error(`参考图 ${index + 1} 解码或压缩失败。`);
    if (image.wasResized) resized++;
    images.push({ image_url: `data:${image.mimeType};base64,${image.data}` });
  }
  return { images, resized };
}

export async function preview(png: Buffer) {
  const image = await resizeImage(png, inspect(png), { maxWidth: 768, maxHeight: 768, maxBytes: 768 * 1024 });
  if (!image) throw new Error("返回的 PNG 解码失败，未写入文件。请检查 Pi 图片处理组件。");
  return {
    size: `${image.originalWidth}x${image.originalHeight}`,
    block: { type: "image" as const, mimeType: image.mimeType, data: image.data },
  };
}
