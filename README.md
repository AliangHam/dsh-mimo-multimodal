# MiMo 多模态直传

一个 DSH 插件：把附加的**音频**和**视频**按 MiMo 原生 `input_audio` / `video_url` 格式发往现有端点——**路由、地址、密钥全部复用你原有的流程**。

中文 | [English](README.en.md) · 设计：[spec.md](spec.md)（英文） · 项目记忆：[AGENTS.md](AGENTS.md)

## 为什么需要它

DSH 会把所有非图片附件降级成一行纯文本句柄（只记录存储路径），模型永远只看得到路径，无法"听"录音。图片本来就是 OpenAI `image_url` data URL 形式，MiMo 原生接受；音频和视频则没有等价通道。

本插件在 **HTTP 边界**补齐这一环：

1. 插件激活时包一层 `globalThis.fetch`。
2. 解析出需要监视的端点（见[端点解析](#端点解析)），扫描 `POST` 消息内容里的 DSH 文件句柄文本（`[File "song.mp3" (4239151 bytes, sha256:…): verbatim read-only copy saved at "…"]`）。
3. 句柄指向的扩展名命中音频/视频列表时，读取存储的文件字节，把该文本改写为 MiMo 原生 part：

```jsonc
// 音频
{ "type": "input_audio",
  "input_audio": { "data": "data:audio/mpeg;base64,…" } }

// 视频
{ "type": "video_url",
  "video_url": { "url": "data:video/mp4;base64,…" },
  "fps": 2, "media_resolution": "default" }
```

其余一切原样流过：端点、`Authorization` 头、重试、流式 SSE 解析、消息数组的其他部分。不在监视列表里的端点（同主机上的其他 provider）永远不会被改动。

> **整段句柄都会被吃掉**：DSH 的句柄在路径后面还跟着一句指令（`Read that path with your file tools …`）。只替换到路径为止的话，这句指令会残留并被模型执行——于是模型放着原生音频不用，反而去调 `read` 工具读 mp3。本插件连同该指令一起替换，并在标签里明确告诉模型"内容已原生附带、直接使用"。

**任何改写失败都回退为原样发送**——文件缺失、超限、解析出错，最坏也只是维持现状，绝不会弄坏请求。

## 端点解析

`endpoints` 字段决定插件监视哪些地址：

- **留空（默认）**——插件通过 `configEditor` 服务读取你 profile 的实时配置，收集 `llm-pi-ai` 条目下所有声明为 `api: openai-completions` **且挂有 MiMo 模型**的路由的 `baseURL`；非 MiMo 的 OpenAI 兼容路由会被刻意跳过，避免向它们发送无法解析的 part。克隆即可用，无需填任何地址；解析结果在 `llm/adapters-updated` 与 `app-boot/config-reload` 事件时刷新，并写入 `/tmp/dsh-mimo-multimodal-endpoints.json` 供查看。
- **非空**——只监视这些前缀，忽略自动收集。

## 支持的媒体（MiMo 格式）

| 类型 | content part | 格式 | 限制 |
|---|---|---|---|
| 音频 | `input_audio`，`data: <mime>;base64,…` | MP3、WAV、FLAC、M4A、OGG | base64 ≤ 50 MB |
| 视频 | `video_url`，含 `fps` + `media_resolution` | MP4（可配置） | base64 ≤ 50 MB |

已对照官方文档验证：[音频理解](https://mimo.mi.com/docs/zh-CN/quick-start/usage-guide/multimodal-understanding/audio-understanding)、[视频理解](https://mimo.mi.com/docs/zh-CN/quick-start/usage-guide/multimodal-understanding/video-understanding)、[图片理解](https://mimo.mi.com/docs/zh-CN/quick-start/usage-guide/multimodal-understanding/image-understanding)。

## 环境要求

- DSH profile 的模型路由走 OpenAI chat completions 协议（任意 `api: openai-completions` provider）。
- 模型支持音频输入（`mimo-v2.6-flash`、`mimo-v2.6-pro`、`mimo-v2.6-pro-ultraspeed`）。
- 音频文件磁盘大小 ≤ 约 37 MB（对应 50 MB base64 文本）。

## 安装

```bash
git clone https://github.com/AliangHam/dsh-mimo-multimodal.git
```

然后用 `plugin_manager` → `install_bundle` 安装克隆出的目录（target 填包目录）。bundle patch 插入一条 `dsh-mimo-multimodal` 配置行，默认值开箱即用（`endpoints` 留空 = 自动收集）。激活时 Host 日志打印：

```
[dsh-mimo-multimodal] active (auto): https://your-provider.example/v1
```

## 配置

所有字段都在插件的 `Config` schema 里声明为 `.volatile()`，因此 **设置 → 插件 → MiMo 多模态直传** 会渲染可编辑表单，**修改在下一个请求即生效，无需重启**；密钥字段在表单中脱敏显示。

| 字段 | 默认值 | 含义 |
|---|---|---|
| `enabled` | `true` | 总开关；`false` = 纯透传 |
| `endpoints` | `[]`（自动） | 留空 = 从 profile 收集挂有 MiMo 模型的 `openai-completions` 路由地址；非空 = 只监视这些前缀 |
| `endpointOverride` | `""` | 把匹配的请求改发到此地址（留空 = 保持） |
| `apiKeyOverride` | `""`（密钥） | 覆盖 `Authorization: Bearer` 的 key（留空 = 保持） |
| `modelOverride` | `""` | 覆盖 `model` id（留空 = 不改；覆盖地址后模型命名不同时用） |
| `audioExtensions` | `mp3, wav, flac, m4a, ogg` | 按 `input_audio` 直传的扩展名 |
| `videoExtensions` | `mp4` | 按 `video_url` 直传的扩展名 |
| `maxBase64Bytes` | `52428800`（50 MB） | 超过此大小的文件保留路径句柄 |

同样可以在 profile 的 `cordis.patch.yml` 里按老方式编辑。

## 测试

```bash
node test.mjs    # 12 项离线断言：改写、回退、override、热更新、schema 投影、自动端点收集——完全自包含
```

```bash
MIMO_TEST_ENDPOINT=https://your-provider.example/v1 \
MIMO_TEST_KEY=sk-... \
MIMO_TEST_AUDIO=/path/to/clip.mp3 \
node test-live.mjs   # 可选：对你自己的路由做端到端验证
```

已在一个 106 秒、320 kbps 的 MP3 上完成端到端验证（经 OpenAI 兼容网关）：

- `HTTP 200`，`prompt_tokens_details.audio_tokens: 662` —— 与 MiMo 官方公式吻合（106 s × 6.25 ≈ 662）。
- 模型逐句复述歌词、听出乐器编制（原声吉他、打击乐、班卓琴）、判断曲风，并认出了歌手。

## 限制

- 改写依赖 DSH 当前的文件句柄文本格式（`@deepseek-ai/dsh-llm` 的 `fileHandleText`）。未来 DSH 若更改该格式，请求会自然不再命中并原样透传。
- 只改写 JSON 字符串形式的请求体（OpenAI SDK 使用的路径）；`Request` 对象形式的 body 原样透传。
- 视频固定使用 `fps: 2` 与 `media_resolution: "default"`。
- 超过 `maxBase64Bytes` 的文件保留原路径句柄，模型仍可用文件工具读取。
