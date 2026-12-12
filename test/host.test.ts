import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { stripVTControlCharacters } from "node:util";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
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
async function sandbox(t: TestContext) {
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
  const args = ["--agent-dir", agent, "--offline", "--no-session", "--no-approve", "--no-context-files", "--no-mcp",
    "-e", join(import.meta.dirname, "mock-host.ts"), "--model", "fixture/chat"];
  const env = { HOME: cwd, PATH: process.env.PATH, PI_OFFLINE: "1", PI_CODING_AGENT_DIR: agent, CODEX_IMAGE_TEST: "isolated" };
  return { cwd, data, token, args, env };
}

test("Pi loads the package and skill; a non-Codex model generates, edits and handles errors offline", { skip: !pi }, async t => {
  const { cwd, data, token, args, env } = await sandbox(t);
  const run = spawnSync(pi!, [...args, "--mode", "json", "--print", "/skill:codex-image-gen offline"], {
    cwd, env, encoding: "utf8", timeout: 35000, maxBuffer: 8 * 1024 * 1024,
  });
  assert.ok(!run.stdout.includes(token) && !run.stderr.includes(token));
  assert.equal(run.status, 0, `${run.error ?? ""} ${run.stderr} ${run.stdout.slice(-800)}`);
  const logs = (await readFile(join(cwd, "calls.jsonl"), "utf8")).trim().split("\n").map(s => JSON.parse(s));
  assert.deepEqual(logs[0], { type: "load", tool: "codex_image", max: 16, skills: ["skill:codex-image-gen"], expanded: true, active: true });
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
  assert.match(results[2].content[0].text, /zero image input tokens/);
  assert.ok(results.every(r => !/\p{Script=Han}/u.test(r.content[0].text)));
  assert.equal(results[2].usage.totalTokens, 22);
  assert.deepEqual((await readdir(join(cwd, "art"))).sort(), ["one.png", "two.png"]);
  for (const path of ["art/one.png", "art/two.png", "ref.png"]) assert.deepEqual(await readFile(join(cwd, path)), data);
});

// util-linux script supplies a real terminal, including Pi's differential repaint path.
for (const [mode, width] of [["regular", 96], ["fullscreen", 38]] as const) {
  test(`live image row in ${mode} mode (${width} columns)`, { skip: !pi || process.platform !== "linux" }, async t => {
    const { cwd, args, env } = await sandbox(t);
    const command = `stty rows 50 cols ${width}; exec "$TEST_PI" ${args.map((_, i) => `"$ARG${i}"`).join(" ")} --tui-mode ${mode} offline`;
    const proc = spawn("script", ["-qefc", command, "/dev/null"], { cwd, timeout: 20000,
      env: { ...env, TERM: "xterm-256color", LANG: "C.UTF-8", PI_IMAGE_PROTOCOL: "none", TEST_PI: pi, TEST_TUI: "1",
        ...Object.fromEntries(args.map((arg, i) => [`ARG${i}`, arg])) } });
    let raw = "", expanded = false, done = false;
    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", (chunk: string) => {
      raw += chunk;
      if (!expanded && raw.includes("Generating image")) {
        expanded = true;
        proc.stdin.write("\x0f"); // app.tools.expand
      }
      if (!done && raw.includes("finished")) {
        done = true;
        proc.stdin.write("/quit\r");
      }
    });
    const [exit] = await once(proc, "exit");
    const output = stripVTControlCharacters(raw);
    assert.equal(exit, 0, output.slice(-1200));
    assert.doesNotMatch(output, /\[Skill warnings\]|name contains invalid characters/i);
    assert.ok(expanded && done, output.slice(-1200));
    const ticks = new Set(output.match(/Generating image\s+00:0[01]\.\d/g));
    assert.ok(ticks.size >= 6, `Expected live clock updates, got ${[...ticks]}`);
    for (const label of ["codex_image", "art/one.png", "2200×100", "transparent", "Tokens", "references", "Failed"]) assert.ok(output.includes(label), label);
    assert.doesNotMatch(output, /\p{Script=Han}|exceeds terminal width/u);
  });
}
