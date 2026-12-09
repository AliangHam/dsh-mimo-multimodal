/**
 * MiMo multimodal passthrough for DSH.
 *
 * DSH projects every attached non-image file into a stable handle text that
 * names the stored read-only copy, so the model only ever sees a path. This
 * plugin wraps `globalThis.fetch` and, for POSTs heading to one of the
 * resolved endpoints, rewrites those handle texts for audio and video
 * attachments into MiMo-native content parts:
 *
 *   audio -> { type: "input_audio", input_audio: { data: "data:<mime>;base64,..." } }
 *   video -> { type: "video_url", video_url: { url: ... }, fps, media_resolution }
 *
 * Endpoints resolve from the plugin config first; when `endpoints` is empty
 * the plugin collects every `api: openai-completions` route's `baseURL` from
 * the live profile configuration (the `llm-pi-ai` entry), so a fresh clone
 * reuses the provider addresses you already configured. The endpoint,
 * credentials, headers, retries, and SSE parsing of the existing route stay
 * untouched; optional overrides may redirect a matched request to another
 * address, key, or model id. Every rewrite failure falls back to sending the
 * original request unchanged.
 */
import fs from 'node:fs/promises';
import z from '@deepseek-ai/schemastery';

const DEFAULT_ENDPOINTS = []; // Empty = auto-collect from configured providers.
const DEFAULT_AUDIO_EXTENSIONS = ['mp3', 'wav', 'flac', 'm4a', 'ogg'];
const DEFAULT_VIDEO_EXTENSIONS = ['mp4'];
const DEFAULT_MAX_BASE64_BYTES = 52428800; // MiMo accepts at most 50 MB of base64 text.
const DIAGNOSTICS_PATH = '/tmp/dsh-mimo-multimodal-endpoints.json';
const PI_AI_ENTRY_ID = 'llm-pi-ai';
const PI_AI_PACKAGE = '@deepseek-ai/dsh-llm-pi-ai';

const AUDIO_MIME = {
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  flac: 'audio/flac',
  m4a: 'audio/mp4',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  aac: 'audio/aac',
};
const VIDEO_MIME = {
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
};

/** fileHandleText from @deepseek-ai/dsh-llm — the WHOLE bracket, including the
 *  trailing imperative "Read that path with your file tools ... read it.]":
 *  [File "name" (12345 bytes, sha256:abcdef12): verbatim read-only copy saved at "/path". <instructions>]
 *  Consuming only up to the first period leaves that imperative behind and the
 *  model obeys it — calling read instead of listening to the attached audio. */
const FILE_HANDLE_PATTERN = '\\[File ("(?:[^"\\\\]|\\\\.)*") \\((\\d+) bytes, sha256:[0-9a-f]+\\): verbatim read-only copy saved at ("(?:[^"\\\\]|\\\\.)*")\\.[^\\]]*\\]';

/** Every tunable field is `.volatile()` so the Settings form can edit it live. */
export const Config = z.object({
  enabled: z
    .boolean()
    .description('启用多模态直传；关闭后所有请求原样透传')
    .default(true)
    .volatile(),
  endpoints: z
    .array(z.string())
    .description(
      '匹配的 API 地址前缀；留空 = 自动复用 profile 里已有 openai-completions provider 的地址',
    )
    .default(DEFAULT_ENDPOINTS)
    .volatile(),
  endpointOverride: z
    .string()
    .description('可选：把匹配的请求改发到此地址，留空复用原地址')
    .default('')
    .volatile(),
  apiKeyOverride: z
    .string()
    .description('可选：覆盖 Authorization 中的密钥，留空复用原密钥')
    .default('')
    .role('secret')
    .volatile(),
  modelOverride: z
    .string()
    .description('可选：覆盖请求的模型 ID，留空不修改')
    .default('')
    .volatile(),
  audioExtensions: z
    .array(z.string())
    .description('按 input_audio 直传的音频扩展名')
    .default(DEFAULT_AUDIO_EXTENSIONS)
    .volatile(),
  videoExtensions: z
    .array(z.string())
    .description('按 video_url 直传的视频扩展名')
    .default(DEFAULT_VIDEO_EXTENSIONS)
    .volatile(),
  maxBase64Bytes: z
    .number()
    .description('单文件 base64 上限（字节）；MiMo 限制 50 MB')
    .default(DEFAULT_MAX_BASE64_BYTES)
    .volatile(),
});

const CONFIG_KEYS = [
  'enabled',
  'endpoints',
  'endpointOverride',
  'apiKeyOverride',
  'modelOverride',
  'audioExtensions',
  'videoExtensions',
  'maxBase64Bytes',
];

/** Read live values: volatile fields expose `.get()`, plain test doubles pass through. */
function readConfig(config) {
  const out = {};
  for (const key of CONFIG_KEYS) {
    try {
      const field = config?.[key];
      const value =
        field !== null && typeof field === 'object' && typeof field.get === 'function'
          ? field.get()
          : field;
      if (value !== undefined) out[key] = value;
    } catch {
      // Leave this key unset so normalize() applies its default.
    }
  }
  return out;
}

function normalize(config) {
  const c = config !== null && typeof config === 'object' ? config : {};
  const extensionList = (value, fallback) => {
    if (!Array.isArray(value)) return fallback;
    const list = value
      .filter((entry) => typeof entry === 'string' && entry.trim() !== '')
      .map((entry) => entry.trim().replace(/^\./, '').toLowerCase());
    return [...new Set(list)];
  };
  const text = (value) => (typeof value === 'string' ? value.trim() : '');
  const endpointList = Array.isArray(c.endpoints)
    ? [
        ...new Set(
          c.endpoints
            .filter((entry) => typeof entry === 'string' && entry.trim() !== '')
            .map((entry) => entry.trim().replace(/\/+$/, '')),
        ),
      ]
    : DEFAULT_ENDPOINTS;
  return {
    enabled: typeof c.enabled === 'boolean' ? c.enabled : true,
    endpoints: endpointList,
    endpointOverride: text(c.endpointOverride).replace(/\/+$/, ''),
    apiKeyOverride: text(c.apiKeyOverride),
    modelOverride: text(c.modelOverride),
    audioExtensions: extensionList(c.audioExtensions, DEFAULT_AUDIO_EXTENSIONS),
    videoExtensions: extensionList(c.videoExtensions, DEFAULT_VIDEO_EXTENSIONS),
    maxBase64Bytes:
      Number.isFinite(c.maxBase64Bytes) && c.maxBase64Bytes > 0
        ? c.maxBase64Bytes
        : DEFAULT_MAX_BASE64_BYTES,
  };
}

/** Rewrite one text string's file-handle occurrences into MiMo media parts.
 *  @returns the replacement part list, or null when nothing converted. */
async function rewriteText(text, cfg) {
  if (!text.includes('[File ')) return null;
  const regex = new RegExp(FILE_HANDLE_PATTERN, 'g');
  const segments = [];
  let cursor = 0;
  let changed = false;
  let match;
  while ((match = regex.exec(text)) !== null) {
    let name;
    let path;
    try {
      name = JSON.parse(match[1]);
      path = JSON.parse(match[3]);
    } catch {
      continue;
    }
    const declaredBytes = Number(match[2]);
    const extension =
      typeof name === 'string' && name.includes('.')
        ? name.split('.').pop().toLowerCase()
        : '';
    const kind = cfg.audioExtensions.includes(extension)
      ? 'audio'
      : cfg.videoExtensions.includes(extension)
        ? 'video'
        : null;
    if (kind === null || typeof path !== 'string' || path === '') continue;
    if (!Number.isFinite(declaredBytes) || declaredBytes <= 0) continue;
    if (Math.ceil(declaredBytes / 3) * 4 > cfg.maxBase64Bytes) continue;
    let bytes;
    try {
      bytes = await fs.readFile(path);
    } catch {
      continue;
    }
    if (bytes.length === 0) continue;
    const base64 = bytes.toString('base64');
    if (base64.length > cfg.maxBase64Bytes) continue;
    if (match.index > cursor) segments.push({ type: 'text', text: text.slice(cursor, match.index) });
    const label = `${kind} ${JSON.stringify(name)} (${bytes.length} bytes)`;
    if (kind === 'audio') {
      const mime = AUDIO_MIME[extension] ?? 'application/octet-stream';
      segments.push({ type: 'input_audio', input_audio: { data: `data:${mime};base64,${base64}` } });
      segments.push({
        type: 'text',
        text: `[${label} attached as input_audio — natively available in this message; listen to it directly instead of reading the file]`,
      });
    } else {
      const mime = VIDEO_MIME[extension] ?? 'application/octet-stream';
      segments.push({
        type: 'video_url',
        video_url: { url: `data:${mime};base64,${base64}` },
        fps: 2,
        media_resolution: 'default',
      });
      segments.push({
        type: 'text',
        text: `[${label} attached as video_url — natively available in this message; watch it directly instead of reading the file]`,
      });
    }
    cursor = match.index + match[0].length;
    changed = true;
  }
  if (!changed) return null;
  if (cursor < text.length) segments.push({ type: 'text', text: text.slice(cursor) });
  return segments;
}

/** Rewrite one message content value; returns the new content or null. */
async function rewriteContent(content, cfg) {
  if (typeof content === 'string') return rewriteText(content, cfg);
  if (!Array.isArray(content)) return null;
  let changed = false;
  const next = [];
  for (const part of content) {
    if (part !== null && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string') {
      const rewritten = await rewriteText(part.text, cfg);
      if (rewritten !== null) {
        next.push(...rewritten);
        changed = true;
        continue;
      }
    }
    next.push(part);
  }
  return changed ? next : null;
}

/**
 * Parse a chat-completions request body and rewrite audio/video handles.
 * @returns the new body text, or null when nothing changed.
 */
export async function transformRequestBody(text, cfg) {
  if (typeof text !== 'string' || !text.includes('[File ')) return null;
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return null;
  }
  if (body === null || typeof body !== 'object' || !Array.isArray(body.messages)) return null;
  let changed = false;
  for (const message of body.messages) {
    if (message === null || typeof message !== 'object') continue;
    const rewritten = await rewriteContent(message.content, cfg);
    if (rewritten !== null) {
      message.content = rewritten;
      changed = true;
    }
  }
  return changed ? JSON.stringify(body) : null;
}

/** Swap the model id of a body when modelOverride is configured. */
function applyModelOverride(text, model) {
  try {
    const body = JSON.parse(text);
    if (body !== null && typeof body === 'object' && typeof body.model === 'string' && body.model !== model) {
      body.model = model;
      return JSON.stringify(body);
    }
  } catch {
    // fall through: keep the original body
  }
  return null;
}

/**
 * Collect the base URLs of every configured `openai-completions` route that
 * serves at least one MiMo model, so an empty `endpoints` list reuses the
 * provider addresses the profile already declares. Non-MiMo OpenAI-compatible
 * routes are excluded on purpose: they would receive parts they cannot parse.
 * @returns normalized base URLs without a trailing slash.
 */
function collectAutoEndpoints(ctx) {
  try {
    const editor = typeof ctx?.get === 'function' ? ctx.get('configEditor') : undefined;
    if (editor === undefined || typeof editor.configuration !== 'function') return [];
    const urls = new Set();
    for (const row of editor.configuration() ?? []) {
      const options = row?.entry?.options;
      if (options?.id !== PI_AI_ENTRY_ID && options?.name !== PI_AI_PACKAGE) continue;
      const merged = { ...(row?.inherited ?? {}), ...(row?.override ?? {}) };
      const providers = merged.providers;
      if (providers === null || typeof providers !== 'object') continue;
      for (const profile of Object.values(providers)) {
        if (profile === null || typeof profile !== 'object') continue;
        if (profile.api !== 'openai-completions') continue;
        if (typeof profile.baseURL !== 'string' || profile.baseURL.trim() === '') continue;
        const models = Array.isArray(profile.models) ? profile.models : [];
        if (!models.some((model) => typeof model?.id === 'string' && /mimo/i.test(model.id))) continue;
        urls.add(profile.baseURL.trim().replace(/\/+$/, ''));
      }
    }
    return [...urls];
  } catch {
    return [];
  }
}

/** Best-effort diagnostics so users can see which endpoints resolved. */
async function writeDiagnostics(endpoints, mode) {
  try {
    await fs.writeFile(
      DIAGNOSTICS_PATH,
      `${JSON.stringify({ at: new Date().toISOString(), mode, endpoints }, null, 2)}\n`,
      'utf8',
    );
  } catch {
    // Diagnostics are optional; never fail activation over them.
  }
}

export function apply(ctx, config) {
  const original = globalThis.fetch;
  if (typeof original !== 'function') return;

  let autoEndpoints = null;
  const resolveEndpoints = (cfg) => {
    if (cfg.endpoints.length > 0) return cfg.endpoints;
    if (autoEndpoints === null) {
      autoEndpoints = collectAutoEndpoints(ctx);
      void writeDiagnostics(autoEndpoints, 'auto');
    }
    return autoEndpoints;
  };
  const invalidate = () => {
    autoEndpoints = null;
  };
  if (typeof ctx?.on === 'function') {
    ctx.on('llm/adapters-updated', invalidate);
    ctx.on('app-boot/config-reload', invalidate);
  }

  const wrapped = async function mimoMultimodalFetch(input, init) {
    const cfg = normalize(readConfig(config));
    if (!cfg.enabled) return original(input, init);
    const url = typeof input === 'string' ? input : '';
    const method = String(init?.method ?? 'GET').toUpperCase();
    if (method !== 'POST' || url === '') return original(input, init);
    const endpoints = resolveEndpoints(cfg);
    const hit = endpoints.find((prefix) => url.startsWith(prefix));
    if (hit === undefined) return original(input, init);
    try {
      let nextUrl = url;
      let nextInit = init;
      if (cfg.endpointOverride !== '') nextUrl = cfg.endpointOverride + url.slice(hit.length);
      if (cfg.apiKeyOverride !== '') {
        const headers = new Headers(init?.headers);
        headers.set('authorization', `Bearer ${cfg.apiKeyOverride}`);
        nextInit = { ...init, headers };
      }
      if (typeof init?.body === 'string') {
        let rewritten = init.body.includes('[File ')
          ? await transformRequestBody(init.body, cfg)
          : null;
        if (cfg.modelOverride !== '') {
          const withModel = applyModelOverride(rewritten ?? init.body, cfg.modelOverride);
          if (withModel !== null) rewritten = withModel;
        }
        if (rewritten !== null) nextInit = { ...nextInit, body: rewritten };
      }
      if (nextUrl !== url || nextInit !== init) return original(nextUrl, nextInit);
    } catch (error) {
      console.warn(
        '[dsh-mimo-multimodal] rewrite skipped:',
        error instanceof Error ? error.message : String(error),
      );
    }
    return original(input, init);
  };

  globalThis.fetch = wrapped;
  ctx.effect(() => () => {
    if (globalThis.fetch === wrapped) globalThis.fetch = original;
    if (typeof ctx.off === 'function') {
      ctx.off('llm/adapters-updated', invalidate);
      ctx.off('app-boot/config-reload', invalidate);
    }
  });

  const initial = normalize(readConfig(config));
  const initialEndpoints = resolveEndpoints(initial);
  const mode = initial.endpoints.length > 0 ? 'explicit' : 'auto';
  if (mode === 'auto') void writeDiagnostics(initialEndpoints, 'auto');
  console.log(
    `[dsh-mimo-multimodal] active (${mode}): ${initialEndpoints.join(', ') || 'no endpoints resolved yet'}`,
  );
}
