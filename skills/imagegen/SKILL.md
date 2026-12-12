---
name: imagegen
description: 用户要求用 Codex 订阅生成、编辑图片或使用本地参考图时，调用 Pi 原生工具 codex_image。
---

# codex_image

每次调用生成一张 PNG，使用 `/login openai-codex` 的订阅额度。

- `prompt`：必填，生成或编辑指令。
- `images`：可选，按顺序上传的本地 PNG、JPEG、WebP 文件路径数组，默认最多 16 张。省略或传空数组为文生图；继续编辑时传入上次返回的原图路径。
- `output`：可选，当前工作目录内的新 `.png` 文件路径。默认保存到 `generated_images/`，不覆盖文件。
- `size`：可选，`auto`（默认）或 `1024x1024` 等像素尺寸。
- `quality`：可选，`auto`（默认）、`low`、`medium`、`high`。
- `background`：可选，`opaque`（默认）或 `transparent`。

```json
{"prompt":"生成一张海报","output":"assets/poster.png"}
```

```json
{"prompt":"将背景换为透明","images":["assets/poster.png"],"background":"transparent","output":"assets/cutout.png"}
```

返回原图路径、实际参数、耗时、可用的用量信息和预览。尺寸与质量以返回结果为准。超时或结果异常时不要自动重试。
