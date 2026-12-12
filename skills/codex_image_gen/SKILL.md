---
name: codex_image_gen
description: Use the codex_image tool to generate or edit PNG images through a ChatGPT Codex subscription, including edits with local references.
---

# codex_image

Each call uses the `/login openai-codex` subscription and saves one PNG.

- `prompt` (required): generation or editing instructions.
- `images`: ordered local PNG, JPEG or WebP paths to upload, up to 16 by default. Omit or pass `[]` to generate. To edit a previous result, use its saved path.
- `output`: new `.png` path inside the workspace. Defaults to `generated_images/<uuid>.png`. Existing files are never overwritten.
- `size`: `auto` (default) or pixel dimensions such as `1024x1024`.
- `quality`: `auto` (default), `low`, `medium` or `high`.
- `background`: `opaque` (default) or `transparent`.

```json
{"prompt":"Generate a poster","output":"assets/poster.png"}
```

```json
{"prompt":"Remove the background","images":["assets/poster.png"],"background":"transparent","output":"assets/cutout.png"}
```

Use the returned path, actual settings, elapsed time, usage and preview. Size and quality can differ from the request. Do not automatically retry a timeout or invalid result.
