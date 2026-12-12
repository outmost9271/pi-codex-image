import { relative } from "node:path";
import type { ExtensionAPI, ToolRenderers } from "@earendil-works/pi-coding-agent";
import { type Component, sliceByColumn, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

export type ImageDetails = {
  path: string;
  elapsedMs: number;
  size?: string;
  quality?: string;
  background?: string;
  model?: string;
  inputs?: number;
  resized?: number;
  imageTokens?: number;
  tokens?: string;
};

const frames = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";
const clean = (s: string) => s.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, " ").trim();
const pad = (n: number) => String(n).padStart(2, "0");

export function clockText(ms: number) {
  const ticks = Math.floor(Math.max(0, ms) / 100);
  return `${pad(Math.floor(ticks / 600))}:${pad(Math.floor(ticks / 10) % 60)}.${ticks % 10}`;
}

// Keep the filename visible even when the directory is several screens long.
function tail(path: string, width: number) {
  const cols = visibleWidth(path);
  if (cols <= width) return path;
  return width <= 1 ? "…" : "…" + sliceByColumn(path, cols - width + 1, width - 1, true);
}

function columns(left: string, right: string, width: number) {
  if (!right) return truncateToWidth(left, width);
  const room = width - visibleWidth(right);
  if (room < 5) return truncateToWidth(right, width);
  const title = truncateToWidth(left, room - 2);
  return title + " ".repeat(room - visibleWidth(title)) + right;
}

class Lines implements Component {
  constructor(public draw: (width: number) => string[]) {}
  invalidate() {} // Stateless: the current theme and column width are used on every draw.
  render(width: number) {
    return width < 1 ? [] : this.draw(width).map(line => truncateToWidth(line, width));
  }
}
function lines(last: Component | undefined, draw: Lines["draw"]) {
  if (!(last instanceof Lines)) return new Lines(draw);
  last.draw = draw;
  return last;
}

// Timers belong to running calls, never renderers, history or HTML exports. Only repaint
// the live row: a clock tick should not create a tool event or a new transcript entry.
export function createDisplay(pi: ExtensionAPI) {
  const running = new Map<string, { started: number; repaint?: () => void; stop: () => void }>();
  pi.on("session_shutdown", () => { for (const call of running.values()) call.stop(); });

  function start(id: string, started: number, signal: AbortSignal) {
    const timer = setInterval(() => running.get(id)?.repaint?.(), 100);
    const stop = () => {
      clearInterval(timer);
      signal.removeEventListener("abort", stop);
      running.delete(id);
    };
    running.set(id, { started, stop });
    signal.addEventListener("abort", stop, { once: true });
    return stop;
  }

  const renderers: ToolRenderers = {
    renderCall(input, theme, ctx) {
      // Partial calls and old history entries need not match today's schema.
      const args = (input ?? {}) as { images?: unknown; prompt?: unknown };
      const n = Array.isArray(args.images) ? args.images.length : 0;
      const action = n ? `Edit  ·  ${n} ${n === 1 ? "reference" : "references"}` : "Generate";
      const title = theme.fg("toolTitle", theme.bold("codex_image")) + "  " + theme.fg("accent", action);
      const hint = ctx.keyText("app.tools.expand") ? ctx.keyHint("app.tools.expand", ctx.expanded ? "collapse" : "details") : "";
      return lines(ctx.lastComponent, width => {
        const showHint = width >= visibleWidth(title) + visibleWidth(hint) + 4;
        const header = [columns(title, showHint ? hint : "", width)];
        if (ctx.expanded && typeof args.prompt === "string") {
          const prompt = clean(args.prompt.slice(0, 1000)) + (args.prompt.length > 1000 ? "…" : "");
          header.push(...wrapTextWithAnsi(theme.fg("muted", `Prompt   ${prompt}`), width));
        }
        return header;
      });
    },
    renderResult(result, { isPartial, expanded }, theme, ctx) {
      const d = result.details as ImageDetails | undefined;
      const live = isPartial ? running.get(ctx.toolCallId) : undefined;
      if (live) live.repaint = ctx.invalidate;
      const first = result.content[0];
      const text = first?.type === "text" ? clean(first.text) : "";
      const path = d?.path ? clean(relative(ctx.cwd, d.path)) : "";
      return lines(ctx.lastComponent, width => {
        const ms = live ? performance.now() - live.started : (d?.elapsedMs ?? ctx.durationMs);
        const elapsed = ms == null ? "" : theme.fg(isPartial ? "accent" : "muted", clockText(ms));
        const detail = (label: string, value: string) => wrapTextWithAnsi(
          theme.fg("dim", label.padEnd(9)) + theme.fg("muted", value), width);
        if (isPartial) {
          const frame = frames[Math.floor((ms ?? 0) / 100) % frames.length];
          const status = theme.fg("accent", frame) + "  " + theme.fg("text", text);
          const rows = [columns(status, elapsed, width)];
          if (path) rows.push(theme.fg("dim", "   " + tail(path, width - 3)));
          return rows;
        }
        if (ctx.isError) {
          const cancelled = /\b(cancelled|canceled|aborted)\b/i.test(text);
          const status = cancelled ? theme.fg("warning", "–  Cancelled") : theme.fg("error", "×  Failed");
          return [columns(status, elapsed, width), ...wrapTextWithAnsi(theme.fg("muted", text), width)];
        }
        if (!d?.size || !path) return wrapTextWithAnsi(text, width);
        const file = tail(path, width - visibleWidth(elapsed) - 5);
        const saved = theme.fg("success", "✓  ") + theme.fg("text", theme.bold(file));
        const fields = ["PNG", d.size.replace("x", "×"), d.quality, d.background].filter(v => v && v !== "unknown");
        // Tighten separators and drop the redundant format before clipping a field.
        const fits = (s: string) => visibleWidth(s) + 3 <= width;
        const summary = [fields.join("  ·  "), fields.join(" · "), fields.slice(1).join(" · "), fields.slice(1, 3).join(" · ")]
          .find(fits) ?? fields[1];
        const rows = [columns(saved, elapsed, width), theme.fg("muted", `   ${summary}`)];
        if (expanded) {
          if (!fits(fields.join(" · "))) rows.push(...detail("Output", fields.join(" · ")));
          rows.push(...detail("File", clean(d.path)), ...detail("Model", d.model ?? "unknown"));
          if (d.inputs) rows.push(...detail("Inputs", `${d.inputs} total, ${d.resized ?? 0} resized`));
          if (d.tokens) rows.push(...detail("Tokens", d.tokens));
        }
        return rows;
      });
    },
  };
  return { start, renderers };
}
