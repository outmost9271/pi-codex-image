# pi-codex-image

一个 Pi 原生工具 `codex_image`，使用现有 `openai-codex` 订阅登录生成或编辑 PNG。无需单独运行 Codex CLI、启用 `codemode` 或切换聊天模型。随包提供简短的 `codex_image_gen` 技能，工具也可以独立使用。

## 安装

```sh
pi install git:github.com/outmost9271/pi-codex-image@v0.2.0
```

已运行的 Pi 请执行 `/reload`。如果尚未登录，运行 `/login openai-codex`，选择账户登录。`openai` 的套餐共享登录和平台 API 密钥不是这里使用的凭据。已在 Pi 1.10.0 上测试；插件直接加载 TypeScript，无构建步骤和额外运行时依赖。

可直接向 Pi 描述任务，或显式使用技能：

```text
/skill:codex_image_gen 生成一张横版海报，保存到 assets/poster.png
```

Pi 1.10.0 会对技能名中的下划线给出命名警告，仍会加载技能并展开上述命令。原生工具名仍为 `codex_image`。

卸载：`pi remove git:github.com/outmost9271/pi-codex-image@v0.2.0`，然后 `/reload`。

## 终端显示

工具界面使用英文。准备、登录检查、生成或编辑、保存各阶段共享一个实时计时器，每 0.1 秒只刷新正在执行的工具行。结束后固定显示耗时、相对路径和实际输出参数。点击工具行或使用 Pi 的展开键（默认 `Ctrl+O`）查看指令、完整路径、模型和用量。

## 工具调用

```json
{"prompt":"生成一张海报","size":"1536x1024","output":"assets/poster.png"}
```

```json
{"prompt":"保留第一张的主体，采用第二张的配色","images":["assets/poster.png","palette.jpg"],"output":"assets/poster-v2.png"}
```

| 参数 | 说明 |
| --- | --- |
| `prompt` | 必填，非空文本，最长 32,000 个 UTF-16 代码单元 |
| `images` | 本地 PNG、JPEG 或 WebP 路径数组；按顺序上传。省略或 `[]` 时文生图，否则编辑。支持绝对路径以及相对于当前工作目录的路径，可带 `@` 前缀 |
| `output` | 当前工作目录内的新 `.png` 文件，自动创建目录。默认 `generated_images/<UUID>.png`，不覆盖文件，不通过符号链接写入子目录 |
| `size` | 默认 `auto`，也可给出 `宽x高`，两边须为 16 的倍数且不超过 4096。具体支持范围由服务端决定 |
| `quality` | `auto`（默认）、`low`、`medium`、`high` |
| `background` | `opaque`（默认）或 `transparent` |

每次返回一张原图的绝对路径、文件像素尺寸、服务端模型与质量、用量和耗时，另附最长边 768 像素的预览。支持内联图片的终端会显示预览；聊天模型需支持图片输入才能看到预览。继续编辑时直接把原图路径放入 `images`。质量、背景、尺寸是请求偏好，不保证服务端采用。

## 限制与隐私

- 此为第三方插件，使用 [Codex 客户端的图片接口](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/codex-api/src/endpoint/images.rs)，不是有稳定性承诺的平台 API。`gpt-image-2` 请求固定发往 `https://chatgpt.com/backend-api/codex/images/` 下的 `generations` 或 `edits`，禁止重定向。权限和[订阅额度](https://learn.chatgpt.com/docs/pricing#image-generation-usage-limits)由账户及工作区决定。Pi 统计服务端返回的 token；没有平台美元计价，费用字段为零不代表不耗额度。
- 通过 Pi 的 `getProviderAuth` 在每次调用时解析订阅凭据，不读写用户的登录文件，不切换至付费 API。只发送指令、显式选择的图片及请求参数，不发送整个聊天记录。所选图片可能带原始元数据。工具参数、输出路径与预览按 Pi 的会话机制保存；使用其他聊天服务时，预览也可能作为工具结果传给该服务。启用 `images.blockImages` 后禁用参考图上传及预览回传。
- 每次默认最多 16 张参考图；启动 Pi 前用环境变量 `PI_CODEX_IMAGE_MAX_INPUTS` 调整为 1～128。此为插件限制，不是服务端上限。单个输入文件最多 20 MiB、32×1024² 像素，总计最多 128 MiB。按张数平分 16×1024² 像素、20 MiB Base64 预算，单图最长边 2048 像素。超出时通过 Pi 内置组件缩放或重编码，可能损失透明度与细节。原始文件保持不变。
- 5 分钟超时，可按 `Esc` 取消。超时、断流、取消都可能已经产生用量，插件不自动重试。编辑请求明确返回 `image_tokens: 0` 时即使 HTTP 成功也报错，不保存或显示结果；缺少用量字段不等于零。
- 原图以临时文件和同目录硬链接发布，目标文件系统须支持硬链接。响应体限制 48 MiB，校验 PNG 并解码预览后才写入。工具不执行外部命令，也不从远程 URL 下载参考图。

## 开发与离线测试

Node.js 22.19 以上，单元测试只使用内置模块。设置 `PI_BIN` 为 Pi 可执行文件绝对路径后，额外运行隔离的真实宿主测试，使用模拟模型、伪造凭据和本地响应，不使用个人登录或订阅额度。Linux 上还会通过 `script`（util-linux）测试普通和全屏终端的实时刷新。

```sh
node --test test/*.test.ts
PI_BIN=/absolute/path/to/pi node --test test/*.test.ts
```

MIT 许可。
