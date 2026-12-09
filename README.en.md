# MiMo multimodal passthrough

A DSH plugin that sends attached **audio** and **video** to MiMo-compatible endpoints as native `input_audio` / `video_url` content parts — while your existing provider route, endpoint, and credentials stay exactly as they are.

[中文](README.md) | English · Design: [spec.md](spec.md) · Project memory: [AGENTS.md](AGENTS.md) (Chinese)

## Why

DSH projects every attached non-image file into a plain-text handle that names a stored read-only path, so the model only ever sees a path and can never *hear* a recording. Images already travel as OpenAI `image_url` data URLs, which MiMo accepts natively; audio and video have no equivalent path.

This plugin closes that gap at the HTTP boundary:

1. Wraps `globalThis.fetch` once, at plugin activation.
2. Resolves the endpoints it should watch (see [Endpoint resolution](#endpoint-resolution)), then scans `POST` message content for DSH's file-handle text (`[File "song.mp3" (4239151 bytes, sha256:…): verbatim read-only copy saved at "…"]`).
3. When the handle names a matching audio/video extension, it reads the stored file and rewrites that text into a MiMo-native part:

```jsonc
// audio
{ "type": "input_audio",
  "input_audio": { "data": "data:audio/mpeg;base64,…" } }

// video
{ "type": "video_url",
  "video_url": { "url": "data:video/mp4;base64,…" },
  "fps": 2, "media_resolution": "default" }
```

Everything else flows through untouched: endpoint, `Authorization` header, retries, streaming SSE parsing, and the rest of the message array. Endpoints that do not resolve to your watched list (other providers on the same host) are never modified.

> **The whole handle is consumed**: DSH appends an imperative after the path (`Read that path with your file tools …`). Replacing only up to the path leaves that instruction behind, and the model obeys it — dropping the native audio to call `read` on the mp3 instead. This plugin replaces the full bracket and states in the label that the content is already attached natively and should be used directly.

**Every rewrite failure falls back to sending the original request unchanged** — a missing file, an oversized payload, or a parse error degrades to the status quo, never to a broken request.

## Endpoint resolution

The `endpoints` field decides what the plugin watches:

- **Empty (default)** — the plugin reads your live profile configuration through the `configEditor` service and collects the `baseURL` of every route declared with `api: openai-completions` **that serves at least one MiMo model** (the `llm-pi-ai` entry). Non-MiMo OpenAI-compatible routes are skipped on purpose, so they never receive parts they cannot parse. A fresh clone therefore reuses the provider addresses you already configured; nothing to fill in. The resolved list refreshes on `llm/adapters-updated` and `app-boot/config-reload`, and is written to `/tmp/dsh-mimo-multimodal-endpoints.json` so you can see exactly what it found.
- **Non-empty** — only these prefixes are watched; the collected list is ignored.

## Supported media (MiMo format)

| Kind | Content part | Formats | Limit |
|---|---|---|---|
| Audio | `input_audio` with `data: <mime>;base64,…` | MP3, WAV, FLAC, M4A, OGG | base64 ≤ 50 MB |
| Video | `video_url` with `fps` + `media_resolution` | MP4 (configurable) | base64 ≤ 50 MB |

Verified against the official docs: [audio understanding](https://mimo.mi.com/docs/zh-CN/quick-start/usage-guide/multimodal-understanding/audio-understanding), [video understanding](https://mimo.mi.com/docs/zh-CN/quick-start/usage-guide/multimodal-understanding/video-understanding), [image understanding](https://mimo.mi.com/docs/zh-CN/quick-start/usage-guide/multimodal-understanding/image-understanding).

## Requirements

- A DSH profile whose model route speaks OpenAI chat completions (any `api: openai-completions` provider).
- A model that accepts audio input (`mimo-v2.6-flash`, `mimo-v2.6-pro`, `mimo-v2.6-pro-ultraspeed`).
- Audio files ≤ ~37 MB on disk (50 MB of base64 text).

## Install

```bash
git clone https://github.com/AliangHam/dsh-mimo-multimodal.git
```

Then install the cloned directory as a bundle with `plugin_manager` → `install_bundle` (target: the package directory). The bundle patch inserts one row, `dsh-mimo-multimodal`, whose defaults work out of the box (empty `endpoints` = auto-collect). On activation the Host logs:

```
[dsh-mimo-multimodal] active (auto): https://your-provider.example/v1
```

## Configuration

Every field is declared `.volatile()` in the plugin's `Config` schema, so **Settings → Plugins → MiMo multimodal passthrough** renders an editable form and **changes apply on the next request — no restart**. The secret field is redacted in the form.

| Field | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Master switch; `false` = pure passthrough |
| `endpoints` | `[]` (auto) | Empty = collect `baseURL`s of MiMo-serving `openai-completions` routes from your profile; non-empty = watch only these prefixes |
| `endpointOverride` | `""` | Redirect matched requests to this base URL (empty = keep) |
| `apiKeyOverride` | `""` (secret) | Replace the `Authorization: Bearer` key (empty = keep) |
| `modelOverride` | `""` | Replace the `model` id (empty = keep; useful when an override endpoint expects a different naming scheme) |
| `audioExtensions` | `mp3, wav, flac, m4a, ogg` | Extensions sent as `input_audio` |
| `videoExtensions` | `mp4` | Extensions sent as `video_url` |
| `maxBase64Bytes` | `52428800` (50 MB) | Payloads above this keep the path handle |

The same values can be edited the classic way in your profile's `cordis.patch.yml`.

## Testing

```bash
node test.mjs    # 12 offline assertions: rewrite, fallbacks, overrides, hot-reload,
                 # schema projection, auto endpoint collection — fully self-contained
```

```bash
MIMO_TEST_ENDPOINT=https://your-provider.example/v1 \
MIMO_TEST_KEY=sk-... \
MIMO_TEST_AUDIO=/path/to/clip.mp3 \
node test-live.mjs   # optional end-to-end check against your own route
```

Verified end to end on a 106-second 320 kbps MP3 through an OpenAI-compatible gateway:

- `HTTP 200`, `prompt_tokens_details.audio_tokens: 662` — matching MiMo's published formula (106 s × 6.25 ≈ 662).
- The model transcribed the lyrics line by line, identified the instrumentation (acoustic guitar, percussion, banjo), named the genre, and recognized the artist.

## Limitations

- The rewrite keys off DSH's current file-handle text (`fileHandleText` in `@deepseek-ai/dsh-llm`). If a future DSH release changes that format, requests simply stop matching and pass through unchanged.
- Only JSON-string request bodies are rewritten (the path the OpenAI SDK uses); `Request`-object bodies pass through.
- Video always uses `fps: 2` and `media_resolution: "default"`.
- Files above `maxBase64Bytes` keep the original path handle, so the model can still read them with its file tools.
