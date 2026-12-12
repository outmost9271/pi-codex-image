import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { resolveCodexAuth } from "../src/auth.ts";
import { parseResult, requestBody, requestImage } from "../src/client.ts";
import { localPath, outputPath, prepareOutput, publishPng } from "../src/storage.ts";

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==";
const payload = { data: [{ b64_json: png }], model: "gpt-image-2-codex", quality: "low" };
const auth = { token: "test-token", account: "test-account" };
const body = requestBody({ prompt: "test" }, []);
const stop = new AbortController().signal;

test("resolve only Codex OAuth, honor workspace header, refresh on each call", async () => {
  const claims = { "https://api.openai.com/auth": { chatgpt_account_id: "test-account" } };
  const token = `fixture.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.fixture`;
  let calls = 0;
  const registry = { async getProviderAuth(provider: string) {
    assert.equal(provider, "openai-codex");
    return { source: "OAuth", auth: { apiKey: token, headers: ++calls === 1 ? undefined : { "ChatGPT-Account-ID": "workspace" } } };
  } };
  assert.deepEqual(await resolveCodexAuth(registry), { token, account: "test-account" });
  assert.deepEqual(await resolveCodexAuth(registry), { token, account: "workspace" });
  await assert.rejects(resolveCodexAuth({ getProviderAuth: async () => ({ source: "runtime", auth: { apiKey: token } }) }), /login openai-codex/);
  await assert.rejects(resolveCodexAuth({ getProviderAuth: async () => { throw new Error("secret"); } }), e => !String(e).includes("secret"));
});

test("generation + multiple ordered images use only the fixed endpoints", async t => {
  const refs = [{ image_url: "first" }, { image_url: "second" }];
  const edit = requestBody({ prompt: "edit", size: "1024x1024", quality: "high", background: "transparent" }, refs);
  assert.deepEqual(body, { model: "gpt-image-2", prompt: "test", size: "auto", quality: "auto", background: "opaque" });
  assert.throws(() => requestBody({ prompt: " " }, []));
  assert.throws(() => requestBody({ prompt: "x", size: "1023x1024" }, []));
  const mock = t.mock.method(globalThis, "fetch", async () => Response.json(payload));
  for (const req of [body, edit]) {
    const result = await requestImage(req, auth, stop);
    assert.ok(result.ok);
    assert.equal(result.png.toString("base64"), png);
    assert.equal(result.quality, "low");
  }
  const calls = mock.mock.calls;
  assert.equal(calls.length, 2);
  for (const [i, endpoint] of ["generations", "edits"].entries()) {
    const [url, init] = calls[i].arguments;
    assert.equal(url, `https://chatgpt.com/backend-api/codex/images/${endpoint}`);
    assert.ok(init && typeof init.body === "string");
    assert.equal(init.method, "POST");
    assert.equal(init.redirect, "error");
    const headers = new Headers(init.headers);
    assert.equal(headers.get("authorization"), "Bearer test-token");
    assert.equal(headers.get("chatgpt-account-id"), auth.account);
    assert.equal(init.signal, stop);
    assert.deepEqual(JSON.parse(init.body), i ? edit : body);
  }
});

test("zero edit image tokens is an error, missing usage is not; reject truncated and malformed data", () => {
  const usage = { input_tokens: 8, output_tokens: 343, input_tokens_details: { image_tokens: 0 } };
  const result = parseResult({ ...payload, usage }, true);
  assert.equal(result.ok, false);
  assert.equal(result.usage?.totalTokens, 351);
  assert.ok(parseResult({ ...payload, usage }, false).ok);
  assert.ok(parseResult(payload, true).ok);
  for (const invalid of [undefined, "@@@=", "aGVsbG8=", png.slice(0, -12)]) {
    assert.throws(() => parseResult({ data: [{ b64_json: invalid }] }, false));
  }
});

test("do not log sensitive error payloads or retry charged requests", async t => {
  const mock = t.mock.method(globalThis, "fetch", async () => Response.json({ error: { message: "secret" } }, {
    status: 429, headers: { "retry-after": "60" },
  }));
  await assert.rejects(requestImage(body, auth, stop), e => /429.*60/.test(String(e)) && !String(e).includes("secret"));
  mock.mock.mockImplementation(async () => { throw new Error("secret"); });
  await assert.rejects(requestImage(body, auth, stop), e => !String(e).includes("secret"));
  mock.mock.mockImplementation(async () => new Response("not-json"));
  await assert.rejects(requestImage(body, auth, stop), /Invalid/);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(requestImage(body, auth, controller.signal), { name: "AbortError" });
  assert.equal(mock.mock.callCount(), 3);
});

test("cancelling a pending request stops it without retry", async t => {
  const controller = new AbortController();
  const mock = t.mock.method(globalThis, "fetch", async (_: unknown, init: RequestInit) =>
    new Promise<Response>((_, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason), { once: true })));
  const request = requestImage(body, auth, controller.signal);
  controller.abort();
  await assert.rejects(request, { name: "AbortError" });
  assert.equal(mock.mock.callCount(), 1);
});

test("output is local, unique, never clobbers existing files or escapes via a symlink", async t => {
  const cwd = await mkdtemp(join(tmpdir(), "codex-image-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  assert.notEqual(outputPath(cwd), outputPath(cwd));
  for (const bad of ["../other.png", "https://example.org/p.png", "file:/a.png", "data:image/jpeg,x", "x.jpg", "x\n.png"]) {
    assert.throws(() => outputPath(cwd, bad));
  }
  assert.equal(localPath(cwd, "@photo.png"), join(cwd, "photo.png"));
  const path = outputPath(cwd, "assets/file.png");
  const dir = await prepareOutput(cwd, path);
  await writeFile(path, "race");
  await assert.rejects(publishPng(dir, path, Buffer.from(png, "base64"), stop));
  assert.equal(await readFile(path, "utf8"), "race");
  await assert.rejects(prepareOutput(cwd, path), /already exists/);
  assert.deepEqual(await readdir(dir), ["file.png"]);
  await symlink(tmpdir(), join(cwd, "escape"), "dir");
  await assert.rejects(prepareOutput(cwd, join(cwd, "escape", "x.png")), /symlink/);
});
