// Loaded only by host.test.ts in a temporary, offline Pi process.
import { appendFileSync, readFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function mockHost(pi: ExtensionAPI) {
  if (process.env.CODEX_IMAGE_TEST !== "isolated") throw new Error("Requires isolated test process");
  const log = (value: unknown) => appendFileSync("calls.jsonl", JSON.stringify(value) + "\n");
  const actions = [
    { prompt: "generate", output: "art/one.png", quality: "high" },
    { prompt: "edit", images: ["@art/one.png", "ref.png"], output: "art/two.png", background: "transparent" },
    { prompt: "zero", images: ["art/two.png"], output: "art/invalid.png" },
    { prompt: "collision", output: "art/one.png" },
    { prompt: "bad image", images: ["bad.png"] },
    { prompt: "excess", images: Array(17).fill("ref.png") },
  ];
  let turn = 0;
  pi.on("session_start", () => {
    globalThis.fetch = async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      const body = JSON.parse(input instanceof Request ? await input.text() : String(init?.body));
      if (url === "http://127.0.0.1:1/v1/chat/completions") {
        if (!turn) {
          const tool = body.tools.find((item: any) => item.function?.name === "codex_image");
          log({ type: "load", tool: tool?.function.name, max: tool?.function.parameters.properties.images.maxItems,
            skills: pi.getCommands().map(c => c.name).filter(name => ["skill:imagegen", "skill:codex_image_gen"].includes(name)),
            expanded: JSON.stringify(body.messages).includes("Each call uses the `/login openai-codex` subscription"),
            active: pi.getActiveTools().includes("codex_image") });
        }
        const args = actions[turn++];
        const delta = args ? { role: "assistant", tool_calls: [{ index: 0, id: `call_${turn}`, type: "function",
          function: { name: "codex_image", arguments: JSON.stringify(args) } }] } : { role: "assistant", content: "finished" };
        const data = [{ delta, finish_reason: null }, { delta: {}, finish_reason: args ? "tool_calls" : "stop" }]
          .map(choice => `data: ${JSON.stringify({ id: `chatcmpl-${turn}`, model: "chat", object: "chat.completion.chunk", choices: [{ index: 0, ...choice }] })}\n\n`).join("");
        return new Response(data + "data: [DONE]\n\n", { headers: { "Content-Type": "text/event-stream" } });
      }
      if (!/^https:\/\/chatgpt\.com\/backend-api\/codex\/images\/(generations|edits)$/.test(url)) throw new Error("Unexpected request");
      if (process.env.TEST_TUI && body.prompt === "generate") {
        await new Promise(resolve => setTimeout(resolve, 1650));
      }
      const headers = new Headers(init?.headers);
      const image = readFileSync("ref.png").toString("base64");
      log({ type: "request", endpoint: url.split("/").at(-1), accountOk: headers.get("chatgpt-account-id") === "fixture",
        authOk: headers.get("authorization")?.startsWith("Bearer fixture."), count: body.images?.length ?? 0,
        background: body.background, quality: body.quality, scaled: body.images?.[0]?.image_url !== `data:image/png;base64,${image}` });
      return Response.json({ data: [{ b64_json: image }], model: "gpt-image-2-codex", quality: "low", background: body.background,
        usage: { input_tokens: 12, output_tokens: 10, input_tokens_details: { image_tokens: body.prompt === "edit" ? 8 : 0 } } });
    };
  });
}
