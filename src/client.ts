import { randomUUID } from "node:crypto";
import type { Usage } from "@earendil-works/pi-ai";
import type { Credentials } from "./auth.ts";

const BASE = "https://chatgpt.com/backend-api/codex/images";
const MAX_RESPONSE = 48 * 1024 * 1024;
export type ImageOptions = {
  prompt: string;
  quality?: "auto" | "low" | "medium" | "high";
  size?: string;
  background?: "opaque" | "transparent";
};
export type Reference = { image_url: string };

export function requestBody(options: ImageOptions, images: Reference[]) {
  const { prompt, quality = "auto", size = "auto", background = "opaque" } = options;
  if (!prompt.trim() || prompt.length > 32000) throw new Error("Enter a non-empty prompt of up to 32,000 characters.");
  if (size !== "auto") {
    const [w, h] = size.split("x").map(Number);
    if (!/^[1-9]\d{1,3}x[1-9]\d{1,3}$/.test(size) || w % 16 || h % 16 || Math.max(w, h) > 4096) {
      throw new Error("Use auto or WIDTHxHEIGHT (e.g. 1024x1024). Each side must be a multiple of 16 and at most 4096.");
    }
  }
  return { model: "gpt-image-2", prompt, quality, size, background, ...(images.length ? { images } : {}) };
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function count(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function tokens(info: Record<string, unknown>): Usage | undefined {
  const input = count(info.input_tokens), output = count(info.output_tokens);
  if (input === undefined || output === undefined) return undefined;
  const imageOutput = count(record(info.output_tokens_details).image_tokens);
  return {
    input, output, totalTokens: count(info.total_tokens) ?? input + output,
    cacheRead: 0, cacheWrite: 0, ...(imageOutput !== undefined ? { imageOutput } : {}),
    // Subscription usage has no platform API invoice. Don't apply chat or API-key rates.
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

export function parseResult(raw: unknown, editing: boolean) {
  const value = record(raw), info = record(value.usage);
  const usage = tokens(info);
  const imageTokens = count(record(info.input_tokens_details).image_tokens);
  if (editing && imageTokens === 0) {
    return { ok: false as const, usage, message: "Codex reported zero image input tokens. Edit discarded. Try fewer or smaller references." };
  }
  const encoded = Array.isArray(value.data) && record(value.data[0]).b64_json;
  if (typeof encoded !== "string" || !encoded || encoded.length > MAX_RESPONSE || encoded.length % 4 !== 0) {
    throw new Error("Codex did not return a valid Base64 image.");
  }
  const png = Buffer.from(encoded, "base64");
  if (png.toString("base64") !== encoded) throw new Error("Invalid Base64 image data.");
  if (!png.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")) ||
      !png.subarray(-12).equals(Buffer.from("0000000049454e44ae426082", "hex"))) {
    throw new Error("Incomplete or invalid PNG returned. No file saved.");
  }
  const model = typeof value.model === "string" && /^gpt-image-[\w.-]{1,48}$/.test(value.model) ? value.model : "unknown";
  const quality = typeof value.quality === "string" && ["low", "medium", "high", "auto"].includes(value.quality) ? value.quality : "unknown";
  const background = value.background === "transparent" || value.background === "opaque" ? value.background : "unknown";
  return { ok: true as const, png, model, quality, background, usage, imageTokens };
}

async function readJson(response: Response, maxBytes: number): Promise<unknown> {
  if (!response.body) throw new Error("Empty image response.");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error("Image response too large.");
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  try { return JSON.parse(Buffer.concat(chunks, bytes).toString("utf8")); }
  catch { throw new Error("Invalid JSON response."); }
}

// Do not echo response bodies: they can contain credentials, user prompts or encoded images.
async function httpError(response: Response) {
  const body = record(await readJson(response, 64 * 1024).catch(() => undefined));
  const error = record(body.error ?? body.detail ?? body);
  const prefix = `Codex HTTP ${response.status}: `;
  switch (response.status) {
    case 401: return new Error(prefix + (error.message === "Your IP is not authorized to make this request."
      ? "This network address is not authorized." : "Check your login with /login openai-codex."));
    case 403: return new Error(prefix + "Image access denied for this account or workspace.");
    case 413: return new Error(prefix + "Request too large. Reduce reference image sizes.");
    case 429: {
      const delay = response.headers.get("retry-after");
      const reset = count(error.resets_at);
      const when = reset && reset < 1e11 ? `Resets at ${new Date(reset * 1000).toISOString()}`
        : delay && /^\d{1,9}$/.test(delay) ? `Wait ${delay}s` : "Try again later";
      return new Error(prefix + `Image quota or rate limit reached. ${when}.`);
    }
    case 400: case 422: return new Error(prefix + "Check the references and settings, or set size and quality to auto.");
    default: return new Error(prefix + "Check service status. Request not retried.");
  }
}

export async function requestImage(body: ReturnType<typeof requestBody>, auth: Credentials, signal: AbortSignal, proxy?: string) {
  const editing = !!body.images?.length;
  const url = `${BASE}/${editing ? "edits" : "generations"}`;
  signal.throwIfAborted();
  const response = await fetch(url, {
    method: "POST", redirect: "error", signal,
    ...(proxy ? { proxy } : {}), // Pi's compiled Bun runtime
    headers: {
      "Content-Type": "application/json", Accept: "application/json",
      Authorization: `Bearer ${auth.token}`, "ChatGPT-Account-Id": auth.account,
      originator: "pi", "User-Agent": "pi-codex-image/0.2.0", "x-codex-image-turn-id": randomUUID(),
    },
    body: JSON.stringify(body),
  }).catch(() => {
    signal.throwIfAborted();
    throw new Error("Image request interrupted. Outcome unknown; do not retry automatically.");
  });
  if (!response.ok) throw await httpError(response);
  const raw = await readJson(response, MAX_RESPONSE).catch(() => {
    signal.throwIfAborted();
    throw new Error("Invalid, interrupted or oversized response (48 MiB limit). Outcome unknown; do not retry automatically.");
  });
  return parseResult(raw, editing);
}
