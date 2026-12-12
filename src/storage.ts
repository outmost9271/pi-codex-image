import { randomUUID } from "node:crypto";
import { access, link, lstat, mkdir, open, realpath, unlink } from "node:fs/promises";
import { constants } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export function localPath(cwd: string, input: string): string {
  const path = input.replace(/^@/, "");
  if (!path.trim() || /[\x00-\x1f\x7f-\x9f]/.test(path) || /^(?:[\w+.-]+:\/\/|data:|file:|~[\\/])/i.test(path)) {
    throw new Error("Use a local absolute or workspace-relative path, not a URL, data URI or ~.");
  }
  return resolve(cwd, path);
}

export function outputPath(cwd: string, output?: string): string {
  const path = localPath(cwd, output ?? `generated_images/${randomUUID()}.png`);
  const rel = relative(cwd, path);
  if (!rel || rel.startsWith(`..${sep}`) || isAbsolute(rel) || !/\.png$/i.test(path)) {
    throw new Error("Choose a new .png file inside the workspace.");
  }
  return path;
}

// Check before billing, including dangling symlinks. Do not mkdir through an alias.
export async function prepareOutput(cwd: string, path: string) {
  let dir = await realpath(cwd);
  for (const part of relative(cwd, dirname(path)).split(sep).filter(Boolean)) {
    dir = join(dir, part);
    try { await mkdir(dir); } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    if (!(await lstat(dir)).isDirectory()) throw new Error("Output path contains a symlink or a non-directory component.");
  }
  await access(dir, constants.W_OK);
  const existing = await lstat(path).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== "ENOENT") throw e;
    return undefined;
  });
  if (existing) throw new Error("Output already exists. Choose a new .png path.");
  return dir;
}

// An exclusive hard link publishes the complete original without replacing a racing writer.
export async function publishPng(dir: string, path: string, png: Buffer, signal: AbortSignal) {
  signal.throwIfAborted();
  if (await realpath(dirname(path)) !== dir) throw new Error("Output directory changed before saving.");
  const temp = join(dir, `.codex-${randomUUID()}.tmp`);
  let created = false;
  try {
    const file = await open(temp, "wx", 0o600);
    created = true;
    try { await file.writeFile(png, { signal }); }
    finally { await file.close(); }
    signal.throwIfAborted();
    await link(temp, path);
  } catch (e) {
    signal.throwIfAborted();
    const code = (e as NodeJS.ErrnoException).code;
    throw new Error(`Image request completed but saving failed (${code ?? "write error"}). No file overwritten. Do not retry automatically.`);
  } finally {
    if (created) await unlink(temp).catch(() => {});
  }
}
