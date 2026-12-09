# Spec — MiMo multimodal passthrough

Status: implemented and released. This document is the design authority for the plugin; [README.md](README.md) is the user-facing guide.

## Overview

DSH turns every attached non-image file into a text handle (`fileHandleText`) that names a stored read-only copy, so providers receive only a path. MiMo's chat-completions API instead expects native content parts (`input_audio`, `video_url`). This plugin converts between the two **at the HTTP boundary**, without touching the provider route, credentials, or the agent pipeline.

## Goals

- Audio and video attachments reach a MiMo-compatible endpoint as native parts, byte-for-byte identical to what the official examples send.
- Zero configuration for the common case: endpoints are auto-collected from the profile's existing `openai-completions` routes.
- Reuse everything else: endpoint, `Authorization`, retries, SSE parsing, streaming chunks, tool calls.
- Failure never breaks a request — every error path sends the original body unchanged.
- All tunables editable live from the Settings form (volatile fields, secret redaction).

## Non-goals

- No image handling: DSH images already serialize to `image_url` data URLs, which MiMo accepts.
- No audio decoding, transcoding, or duration probing: bytes are passed as stored.
- No provider adapter, no `llm/stream` takeover, no session-log changes.
- No attachment-admission changes: audio still enters DSH as a generic file.

## Architecture

```
user attaches track.mp3
  → DSH stores bytes, message carries {type:'file'} / receipt
  → adapterStream projects it to text: fileHandleText (path + sha + size)
  → pi-ai serializes the text part into the JSON body
  → fetch ──► [this plugin] ──► provider endpoint
                 │ 1. resolve endpoints (explicit config | auto-collect)
                 │ 2. match POST URL prefix
                 │ 3. find file-handle text in body.messages[].content
                 │ 4. read file → base64 → replace text part with
                 │    input_audio / video_url (+ label text part)
                 │ 5. optional endpoint/key/model overrides
                 ▼
              original fetch (unchanged everything else)
```

### Why the HTTP boundary

Considered and rejected alternatives:

| Alternative | Reason rejected |
|---|---|
| `llm/stream` waterfall, rewrite `options.messages` | Cordis waterfall passes rewritten values only to sibling listeners; the inner `adapterStream(options)` closure keeps the original object reference (mutate works, but see next row). Even with mutation, pi-ai's `convertMessages` maps **every non-text user block to `image_url`** — there is no `input_audio` branch. |
| New content part through DSH/piai | `dsh-llm-pi-ai`'s `userContent()` switch ignores unknown block types; pi-ai's OpenAI serializer has no audio path. Extending them means forking upstream packages. |
| Custom `LlmAdapter` registered on a new route | Must reimplement SSE parsing, `StreamChunk` emission, retry/error normalization — high risk, duplicates the adapter already working. |
| `llm-pi-ai/request-headers` waterfall | Can only edit headers, not the body. |

The fetch wrapper sees the exact JSON the wire will carry, needs no protocol knowledge beyond the body shape, and restores cleanly on unload (`globalThis.fetch` identity-checked).

### Endpoint resolution

1. `endpoints` non-empty → use as-is (trailing slashes stripped).
2. Empty (default) → `ctx.get('configEditor').configuration()`, find the `llm-pi-ai` entry (`entry.options.id === 'llm-pi-ai'` or package name), merge `inherited` + `override`, and collect `baseURL` of every provider profile with `api === 'openai-completions'` **whose `models` list contains at least one `mimo`-matching id**. The model filter keeps auto mode from watching non-MiMo OpenAI-compatible routes, which would otherwise receive parts they cannot parse.
3. Cache the result; invalidate on `llm/adapters-updated` and `app-boot/config-reload`.
4. Write `{at, mode, endpoints}` to `/tmp/dsh-mimo-multimodal-endpoints.json` (best-effort diagnostics).

### Rewrite rules

- Trigger: `POST` whose URL starts with a resolved endpoint prefix.
- Detection: DSH `fileHandleText` regex — the **entire bracket** `[File "<name>" (<n> bytes, sha256:<hex>): verbatim read-only copy saved at "<path>". <instructions>]`. Consuming only up to the first period would leave the trailing imperative (`Read that path with your file tools … read it.]`) in the message; the model obeys that instruction and calls `read` instead of using the natively attached media.
- Kind by extension: `audioExtensions` → `input_audio` (`data:<mime>;base64,<b64>`), `videoExtensions` → `video_url` (`url` + `fps: 2`, `media_resolution: "default"`).
- Guards: declared size ≤ `maxBase64Bytes` (50 MB, MiMo limit), file readable, non-empty, actual base64 re-checked.
- Both string content and array-of-parts content are supported; a message can carry several handles; untouched text segments are preserved verbatim.
- The original handle text (including its trailing instructions) is replaced by the media part plus a short label text part (`[audio "name" (N bytes) attached as input_audio — natively available in this message; listen to it directly instead of reading the file]`), which both labels the attachment and countermands any leftover "read the file" impulse.
- `endpointOverride` / `apiKeyOverride` apply to every matched request (even without a rewrite); `modelOverride` applies to matched requests with a JSON body, stacking with the rewrite.

### Failure policy

Any throw inside the wrapper is caught, logged (`[dsh-mimo-multimodal] rewrite skipped:`), and the **original** `(input, init)` is sent. Non-matching endpoints, `enabled: false`, GET requests, `Request`-object bodies: untouched.

## Configuration schema

`export const Config` (schemastery, imported from `@deepseek-ai/schemastery`):

- Every field `.volatile()` → exposed by the Settings form (`dsh-settings` only forms volatile fields) and hot-applied: `apply` re-reads through `config.field.get()` on every request instead of snapshotting.
- `apiKeyOverride` carries `.role('secret')` → redacted by `dsh-settings`.
- Fields carry Chinese `.description()` strings for the form labels.
- Runtime reads are compatible with both `.get()` references and plain values (test doubles).

## Wire formats (official MiMo docs)

| Kind | Part |
|---|---|
| Image (already handled by DSH) | `{"type":"image_url","image_url":{"url":"data:<mime>;base64,..."}}` |
| Audio | `{"type":"input_audio","input_audio":{"data":"data:audio/mpeg;base64,..."}}` |
| Video | `{"type":"video_url","video_url":{"url":"..."},"fps":2,"media_resolution":"default"}` |

Audio token cost ≈ duration_seconds × 6.25 (MiMo's published estimator).

## Testing

- `test.mjs` — self-contained offline suite (generated temp audio fixture, `example.com` domains only): array/string rewrite, non-audio and missing-file fallback, fetch wrap, key/model/endpoint overrides, unrelated-endpoint passthrough, volatile hot-reload, Config schema defaults + projection markers (`role: secret`, `volatile`, descriptions), auto endpoint collection with mock `configEditor`, LIFO cleanup.
- `test-live.mjs` — optional end-to-end against the caller's own route; entirely parameterized via `MIMO_TEST_ENDPOINT` / `MIMO_TEST_KEY` / `MIMO_TEST_AUDIO` / `MIMO_TEST_MODEL`. No credential or endpoint lives in this repository.
- Release gate: `node --check` on all modules, `node test.mjs` green, activation log + diagnostics file verified on a real profile.

## Privacy rules (repository)

This repository is public. It must never contain:

- private gateway/hostnames or IPs of any maintainer or user (placeholders such as `https://your-provider.example` only),
- local absolute paths of personal machines or devices,
- API keys, tokens, or credential-file contents.

Tests enforce this by construction: fixtures are generated at runtime and endpoints come from `example.com` reserved domains or environment variables.

## Compatibility constraints

- Depends on the exact `fileHandleText` shape from `@deepseek-ai/dsh-llm`; format drift degrades to passthrough (no crash).
- Only JSON-string bodies are rewritten (the OpenAI SDK path used by pi-ai).
- Auto-collect assumes the pi-ai adapter row id `llm-pi-ai` and `api: openai-completions` in provider profiles; other adapters simply do not match.
