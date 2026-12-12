import { StringEnum } from "@earendil-works/pi-ai";
import { type ExtensionAPI, withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { resolveCodexAuth } from "../src/auth.ts";
import { requestBody, requestImage } from "../src/client.ts";
import { inputLimit, preview, references } from "../src/images.ts";
import { outputPath, prepareOutput, publishPng } from "../src/storage.ts";

// Pi's StringEnum uses pi-schema types. Keep its wire shape and narrow TypeBox's inferred type.
const choice = <const T extends readonly string[]>(values: T) => Type.Unsafe<T[number]>(StringEnum(values));

const parameters = Type.Object({
  prompt: Type.String({ minLength: 1, maxLength: 32000, description: "生成或编辑指令" }),
  images: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 4096 }), {
    maxItems: inputLimit(), description: "按顺序上传到 Codex 的本地 PNG、JPEG、WebP 路径；留空则文生图",
  })),
  output: Type.Optional(Type.String({ maxLength: 4096, description: "工作目录内的新 .png 路径；默认 generated_images/<唯一名>.png" })),
  size: Type.Optional(Type.String({ description: "auto 或像素尺寸，如 1024x1024；以实际结果为准" })),
  quality: Type.Optional(choice(["auto", "low", "medium", "high"])),
  background: Type.Optional(choice(["opaque", "transparent"])),
}, { additionalProperties: false });

export default function codexImage(pi: ExtensionAPI) {
  pi.registerTool({
    name: "codex_image",
    label: "Codex 图片",
    description: `通过 ChatGPT Codex 订阅生成一张 PNG，或传入最多 ${inputLimit()} 张本地参考图进行编辑。消耗订阅额度。返回原图路径、实际参数和预览。`,
    promptSnippet: "使用 Codex 订阅生成或编辑图片，保存 PNG 并返回预览",
    parameters,
    executionMode: "sequential",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    async execute(_id, args, signal, onUpdate, ctx) {
      const started = Date.now();
      const paths = args.images ?? [];
      const settings = pi.getSettings();
      const blocked = settings.images?.blockImages;
      if (paths.length && blocked) throw new Error("Pi 已设置 images.blockImages，未上传参考图。");
      const action = paths.length ? "编辑" : "生成";
      const path = outputPath(ctx.cwd, args.output);
      const update = (text: string) => onUpdate?.({ content: [{ type: "text", text }], details: undefined });
      const timeout = AbortSignal.timeout(300_000);
      const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
      try {
        return await withFileMutationQueue(path, async () => {
          stop.throwIfAborted();
          update(paths.length ? `检查 ${paths.length} 张参考图…` : "准备生成图片…");
          const { images, resized } = await references(ctx.cwd, paths, stop);
          const body = requestBody(args, images);
          const dir = await prepareOutput(ctx.cwd, path);
          const auth = await resolveCodexAuth(ctx.modelRegistry, stop);
          stop.throwIfAborted();
          const waiting = () => update(`正在${action}图片 · ${Math.floor((Date.now() - started) / 1000)} 秒`);
          waiting();
          const timer = setInterval(waiting, 5000);
          const result = await requestImage(body, auth, stop, settings.httpProxy).finally(() => clearInterval(timer));
          stop.throwIfAborted();
          if (!result.ok) {
            return { isError: true, content: [{ type: "text" as const, text: result.message }], details: undefined, usage: result.usage };
          }
          update("校验图片并保存原图…");
          const { size, block } = await preview(result.png);
          await publishPng(dir, path, result.png, stop);
          const elapsedMs = Date.now() - started;
          const { model, quality, background, usage, imageTokens } = result;
          const text = [
            `已${action}：${path}`,
            `${size} · ${model} · 质量 ${quality} · 背景 ${background} · ${(elapsedMs / 1000).toFixed(1)} 秒`,
            ...(paths.length ? [`参考图 ${paths.length} 张，缩放或重编码 ${resized} 张`] : []),
            usage ? `Token：输入 ${usage.input}（图片 ${imageTokens ?? "未报告"}），输出 ${usage.output}，合计 ${usage.totalTokens}` : "用量未报告",
          ].join("\n");
          return {
            content: [{ type: "text" as const, text }, ...(blocked ? [] : [block])],
            details: { path, size, model, quality, background, elapsedMs, inputs: paths.length, resized, imageTokens },
            usage,
          };
        });
      } catch (error) {
        if (signal?.aborted) throw new Error("图片请求已取消。");
        if (timeout.aborted) throw new Error("图片请求超过 5 分钟，结果未知，请勿自动重试。");
        throw error;
      }
    },
    renderCall(args, theme, { expanded }) {
      const count = args.images?.length ?? 0;
      const title = theme.fg("toolTitle", theme.bold("codex_image"));
      const action = theme.fg("accent", count ? `编辑 · ${count} 张参考图` : "文生图");
      const prompt = expanded && typeof args.prompt === "string"
        ? "\n" + theme.fg("dim", args.prompt.slice(0, 1000).replace(/[\x00-\x1f\x7f-\x9f]/g, " ")) : "";
      return new Text(`${title}  ${action}${prompt}`, 0, 0);
    },
    // Pi renders image blocks below this text, respecting the terminal's image settings.
    renderResult(result, { expanded, isPartial }, theme, ctx) {
      const first = result.content[0];
      const text = first?.type === "text" ? first.text : "";
      const compact = !ctx.isError && !isPartial && !expanded ? text.split("\n").slice(0, 2).join("\n") : text;
      return new Text(theme.fg(ctx.isError ? "error" : isPartial ? "muted" : "text", compact), 0, 0);
    },
  });
}
