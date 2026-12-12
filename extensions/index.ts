import { StringEnum } from "@earendil-works/pi-ai";
import { type ExtensionAPI, withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { resolveCodexAuth } from "../src/auth.ts";
import { requestBody, requestImage } from "../src/client.ts";
import { inputLimit, preview, references } from "../src/images.ts";
import { createDisplay, type ImageDetails } from "../src/renderer.ts";
import { outputPath, prepareOutput, publishPng } from "../src/storage.ts";

// Pi's StringEnum uses pi-schema types. Keep its wire shape and narrow TypeBox's inferred type.
const choice = <const T extends readonly string[]>(values: T) => Type.Unsafe<T[number]>(StringEnum(values));

const parameters = Type.Object({
  prompt: Type.String({ minLength: 1, maxLength: 32000, description: "Generation or editing instructions" }),
  images: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 4096 }), {
    maxItems: inputLimit(), description: "Ordered local PNG, JPEG or WebP files to upload to Codex. Omit for text-to-image.",
  })),
  output: Type.Optional(Type.String({ maxLength: 4096, description: "New .png path in the workspace. Defaults to generated_images/<uuid>.png" })),
  size: Type.Optional(Type.String({ description: "Preferred pixel dimensions, e.g. 1024x1024, or auto" })),
  quality: Type.Optional(choice(["auto", "low", "medium", "high"])),
  background: Type.Optional(choice(["opaque", "transparent"])),
}, { additionalProperties: false });

export default function codexImage(pi: ExtensionAPI) {
  const display = createDisplay(pi);
  pi.registerTool<typeof parameters, ImageDetails | undefined>({
    name: "codex_image",
    label: "Codex Image",
    description: `Generate one PNG or edit up to ${inputLimit()} local reference images. Uses ChatGPT Codex subscription quota. Returns a saved path, actual settings and a preview.`,
    promptSnippet: "Generate or edit images with Codex, save a PNG and return a preview",
    parameters,
    executionMode: "sequential",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    ...display.renderers,
    async execute(id, args, signal, onUpdate, ctx) {
      const started = performance.now();
      const elapsed = () => Math.round(performance.now() - started);
      const paths = args.images ?? [];
      const settings = pi.getSettings();
      const blocked = settings.images?.blockImages;
      if (paths.length && blocked) throw new Error("Reference uploads are disabled by images.blockImages.");
      const path = outputPath(ctx.cwd, args.output);
      const update = (text: string) => onUpdate?.({ content: [{ type: "text", text }], details: { path, elapsedMs: elapsed() } });
      const timeout = AbortSignal.timeout(300_000);
      const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
      stop.throwIfAborted();
      const finish = ctx.mode === "tui" ? display.start(id, started, stop) : undefined;
      try {
        update(paths.length ? "Preparing references" : "Preparing image");
        return await withFileMutationQueue(path, async () => {
          stop.throwIfAborted();
          const { images, resized } = await references(ctx.cwd, paths, stop);
          const body = requestBody(args, images);
          const dir = await prepareOutput(ctx.cwd, path);
          update("Checking Codex login");
          const auth = await resolveCodexAuth(ctx.modelRegistry, stop);
          stop.throwIfAborted();
          update(paths.length ? "Editing image" : "Generating image");
          const result = await requestImage(body, auth, stop, settings.httpProxy);
          stop.throwIfAborted();
          if (!result.ok) {
            return { isError: true, content: [{ type: "text" as const, text: result.message }], details: undefined, usage: result.usage };
          }
          update("Saving PNG");
          const { size, block } = await preview(result.png);
          await publishPng(dir, path, result.png, stop);
          const elapsedMs = elapsed();
          const { model, quality, background, usage, imageTokens } = result;
          const tokens = usage ? `${usage.input} in (${imageTokens ?? "unknown"} image) · ${usage.output} out · ${usage.totalTokens} total` : "Not reported";
          const text = [
            `Saved ${path}`,
            `${size} · ${model} · quality: ${quality} · background: ${background} · ${(elapsedMs / 1000).toFixed(1)}s`,
            ...(paths.length ? [`References: ${paths.length} total, ${resized} resized or re-encoded`] : []),
            `Tokens: ${tokens}`,
          ].join("\n");
          return {
            content: [{ type: "text" as const, text }, ...(blocked ? [] : [block])],
            details: { path, size, model, quality, background, elapsedMs, inputs: paths.length, resized, imageTokens, tokens },
            usage,
          };
        });
      } catch (error) {
        if (signal?.aborted) throw new Error("Image request cancelled.");
        if (timeout.aborted) throw new Error("Image request timed out after 5 minutes. Outcome unknown; do not retry automatically.");
        throw error;
      } finally {
        finish?.();
      }
    },
  });
}
