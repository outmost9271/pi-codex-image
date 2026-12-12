import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { crc32, deflateSync } from "node:zlib";

function samplePng() {
  const chunk = (name: string, body: Buffer) => {
    const b = Buffer.alloc(12 + body.length);
    b.writeUInt32BE(body.length);
    b.write(name, 4);
    body.copy(b, 8);
    b.writeUInt32BE(crc32(b.subarray(4, -4)), b.length - 4);
    return b;
  };
  const size = Buffer.alloc(13);
  size.writeUInt32BE(2200); size.writeUInt32BE(100, 4); size[8] = 8; size[9] = 2;
  const pixels = Buffer.alloc((2200 * 3 + 1) * 100);
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", size), chunk("IDAT", deflateSync(pixels)), chunk("IEND", Buffer.alloc(0))]);
}

const pi = process.env.PI_BIN;
test("Pi loads the package and skill; a non-Codex model generates, edits and handles errors offline", { skip: !pi }, async t => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-codex-image-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const agent = join(cwd, "agent");
  await mkdir(agent);
  const data = samplePng();
  await writeFile(join(cwd, "ref.png"), data);
  await writeFile(join(cwd, "bad.png"), "not an image");
  const claims = { "https://api.openai.com/auth": { chatgpt_account_id: "fixture" } };
  const token = `fixture.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.fixture`;
  const config = (name: string, value: unknown) => writeFile(join(agent, name + ".json"), JSON.stringify(value));
  await config("auth", { "openai-codex": { type: "oauth", access: token, refresh: "fixture", expires: Date.now() + 3600000 } });
  await config("settings", { packages: [resolve(import.meta.dirname, "..")], retry: { enabled: false }, cacheWarming: "off" });
  await config("models", { providers: { fixture: { apiKey: "placeholder", api: "openai-completions",
    baseUrl: "http://127.0.0.1:1/v1", models: [{ id: "chat", input: ["text", "image"] }] } } });
  const run = spawnSync(pi!, ["--agent-dir", agent, "--offline", "--no-session", "--no-approve", "--no-context-files", "--no-mcp",
    "-e", join(import.meta.dirname, "mock-host.ts"), "--mode", "json", "--model", "fixture/chat", "--print", "offline"], {
    cwd, encoding: "utf8", timeout: 35000, maxBuffer: 8 * 1024 * 1024,
    env: { HOME: cwd, PATH: process.env.PATH, PI_OFFLINE: "1", PI_CODING_AGENT_DIR: agent, CODEX_IMAGE_TEST: "isolated" },
  });
  assert.ok(!run.stdout.includes(token) && !run.stderr.includes(token));
  assert.equal(run.status, 0, `${run.error ?? ""} ${run.stderr} ${run.stdout.slice(-800)}`);
  const logs = (await readFile(join(cwd, "calls.jsonl"), "utf8")).trim().split("\n").map(s => JSON.parse(s));
  assert.deepEqual(logs[0], { type: "load", tool: "codex_image", max: 16, skill: true, active: true });
  const events = run.stdout.trim().split("\n").map(s => JSON.parse(s));
  const results = events.filter(e => e.type === "tool_execution_end").map(e => e.result);
  assert.deepEqual(logs.slice(1).map(e => e.endpoint), ["generations", "edits", "edits"], JSON.stringify(results.map(r => r.content[0])));
  assert.ok(logs.slice(1).every(e => e.accountOk && e.authOk));
  assert.equal(logs[1].quality, "high");
  assert.equal(logs[2].count, 2);
  assert.equal(logs[2].background, "transparent");
  assert.ok(logs[2].scaled);
  assert.deepEqual(events.filter(e => e.type === "tool_execution_end").map(e => e.isError), [false, false, true, true, true, true]);
  assert.ok(events.some(e => e.type === "tool_execution_update"));
  assert.equal(results[0].details.size, "2200x100");
  assert.equal(results[0].details.quality, "low");
  assert.equal(results[1].details.resized, 2);
  assert.equal(results[1].content[1].type, "image");
  assert.notEqual(results[1].content[1].data, data.toString("base64"));
  assert.match(results[2].content[0].text, /参考图输入为 0/);
  assert.equal(results[2].usage.totalTokens, 22);
  assert.deepEqual((await readdir(join(cwd, "art"))).sort(), ["one.png", "two.png"]);
  for (const path of ["art/one.png", "art/two.png", "ref.png"]) assert.deepEqual(await readFile(join(cwd, path)), data);
});
