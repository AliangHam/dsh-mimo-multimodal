// Offline test for @local/dsh-mimo-multimodal: wraps a fake fetch and asserts the
// outbound body carries MiMo input_audio / video_url parts. Self-contained:
// the audio fixture is generated in the OS temp dir, and no real endpoint,
// credential, or personal path appears anywhere.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { apply, transformRequestBody } from './index.js';

const TMP_AUDIO = path.join(os.tmpdir(), `dsh-mimo-multimodal-test-${process.pid}.mp3`);
await fs.writeFile(TMP_AUDIO, crypto.randomBytes(256 * 1024));
const stat = await fs.stat(TMP_AUDIO);

function handleText(name, bytes, filePath) {
  // Byte-for-byte the text @deepseek-ai/dsh-llm's fileHandleText produces,
  // including the trailing imperative that must NOT survive the rewrite.
  return (
    `[File ${JSON.stringify(name)} (${bytes} bytes, sha256:deadbeef): ` +
    `verbatim read-only copy saved at ${JSON.stringify(filePath)}. ` +
    `Read that path with your file tools when its contents are needed; ` +
    `copy it to a writable location before modifying it. ` +
    `When delegating file work, include this saved path in the delegation prompt; ` +
    `only subagents sharing this execution environment can read it.]`
  );
}

const cfg = {
  enabled: true,
  endpoints: ['https://endpoint-a.example.com/v1'],
  endpointOverride: '',
  apiKeyOverride: '',
  modelOverride: '',
  audioExtensions: ['mp3', 'wav', 'flac', 'm4a', 'ogg'],
  videoExtensions: ['mp4'],
  maxBase64Bytes: 52428800,
};

const effects = [];
const mockCtx = (extra = {}) => ({ effect: (fn) => effects.push(fn()), ...extra });

// --- 1. transformRequestBody: array content ---
const body1 = JSON.stringify({
  model: 'example-model',
  stream: true,
  messages: [
    { role: 'user', content: [
      { type: 'text', text: 'listen: ' },
      { type: 'text', text: handleText('track.mp3', stat.size, TMP_AUDIO) },
    ] },
  ],
});
const out1 = JSON.parse(await transformRequestBody(body1, cfg));
const parts1 = out1.messages[0].content;
const audioPart = parts1.find((p) => p.type === 'input_audio');
assert.ok(audioPart, 'array content must gain an input_audio part');
assert.ok(audioPart.input_audio.data.startsWith('data:audio/mpeg;base64,'), 'data URL mime');
const raw = Buffer.from(audioPart.input_audio.data.split(',')[1], 'base64');
assert.equal(raw.length, stat.size, 'base64 decodes to full file bytes');
assert.ok(parts1.some((p) => p.type === 'text' && p.text.includes('attached as input_audio')), 'label text kept');
assert.ok(parts1.some((p) => p.type === 'text' && p.text.startsWith('listen:')), 'leading text preserved');
// Regression: the handle's trailing imperative ("Read that path with your file
// tools … read it.]") must be consumed too, or the model obeys it and calls
// read instead of listening to the attached audio.
const joined1 = parts1.filter((p) => p.type === 'text').map((p) => p.text).join('\n');
assert.ok(!joined1.includes('file tools'), 'no leftover "file tools" imperative');
assert.ok(!joined1.includes('Read that path'), 'no leftover path-read instruction');
assert.ok(!joined1.includes('delegation prompt'), 'no leftover delegation instruction');
assert.ok(!joined1.includes('read it.]'), 'no orphan closing bracket from the handle');
assert.ok(joined1.includes('natively available in this message'), 'label tells the model to use the attachment directly');
console.log(`array content OK (${(raw.length / 1024).toFixed(0)} KiB -> input_audio)`);

// --- 2. string content (DSH joins pure-text messages into one string) ---
const body2 = JSON.stringify({
  model: 'm',
  messages: [{ role: 'user', content: `before ${handleText('track.mp3', stat.size, TMP_AUDIO)} after` }],
});
const out2 = JSON.parse(await transformRequestBody(body2, cfg));
const parts2 = out2.messages[0].content;
assert.ok(Array.isArray(parts2), 'string content becomes a part array');
assert.equal(parts2.filter((p) => p.type === 'input_audio').length, 1, 'one audio part');
assert.equal(parts2[0].text, 'before ', 'text before handle preserved');
const tail = parts2[parts2.length - 1];
assert.ok(tail.type === 'text' && tail.text.includes('after'), 'text after handle preserved');
console.log('string content OK');

// --- 3. non-audio handle is left alone ---
const body3 = JSON.stringify({
  model: 'm',
  messages: [{ role: 'user', content: [{ type: 'text', text: handleText('notes.txt', 12, '/tmp/notes.txt') }] }],
});
assert.equal(await transformRequestBody(body3, cfg), null, 'non-audio returns null');
console.log('non-audio passthrough OK');

// --- 4. missing file falls back ---
const body4 = JSON.stringify({
  model: 'm',
  messages: [{ role: 'user', content: handleText('ghost.mp3', 100, '/nonexistent/ghost.mp3') }],
});
assert.equal(await transformRequestBody(body4, cfg), null, 'missing file returns null');
console.log('missing-file fallback OK');

// --- 5. full fetch wrap: endpoint match, headers, model/key overrides ---
const calls = [];
const fake = async (input, init) => {
  calls.push({ input, init });
  return new Response('{}', { status: 200 });
};
globalThis.fetch = fake;
apply(mockCtx(), { ...cfg, apiKeyOverride: 'sk-test-override', modelOverride: 'example-model-v2' });

await globalThis.fetch('https://endpoint-a.example.com/v1/chat/completions', {
  method: 'POST',
  headers: { authorization: 'Bearer old-key', 'content-type': 'application/json' },
  body: body1,
});
assert.equal(calls.length, 1, 'matched endpoint called once');
const sent = calls[0];
assert.ok(sent.input.startsWith('https://endpoint-a.example.com/v1/'), 'default endpoint kept');
assert.equal(new Headers(sent.init.headers).get('authorization'), 'Bearer sk-test-override', 'key overridden');
const sentBody = JSON.parse(sent.init.body);
assert.equal(sentBody.model, 'example-model-v2', 'model overridden');
assert.equal(sentBody.messages[0].content.filter((p) => p.type === 'input_audio').length, 1, 'audio rewritten');
console.log('fetch wrap + overrides OK');

// --- 6. endpointOverride redirects the URL ---
calls.length = 0;
apply(mockCtx(), { ...cfg, endpointOverride: 'https://redirect.example.com/v1' });
await globalThis.fetch('https://endpoint-a.example.com/v1/chat/completions', { method: 'POST', body: '{}' });
assert.equal(calls[0].input, 'https://redirect.example.com/v1/chat/completions', 'endpoint overridden');
console.log('endpoint override OK');

// --- 7. unrelated requests pass through untouched ---
calls.length = 0;
await globalThis.fetch('https://other.example.com/v1/chat/completions', { method: 'POST', body: '{}' });
assert.equal(calls[0].input, 'https://other.example.com/v1/chat/completions', 'other endpoint untouched');
assert.equal(calls[0].init.body, '{}', 'other endpoint body untouched');
console.log('unrelated endpoint passthrough OK');

// --- 8. dispose wrappers from tests 5-6 so later scenarios run clean ---
for (const dispose of effects.splice(0).reverse()) dispose();
assert.equal(globalThis.fetch, fake, 'chain back to the fake fetch');

// --- 9. volatile hot-reload: config edits apply on the next request ---
const liveConfig = { ...cfg };
apply(mockCtx(), liveConfig);
await globalThis.fetch('https://endpoint-a.example.com/v1/chat/completions', { method: 'POST', body: body1 });
assert.equal(
  JSON.parse(calls.at(-1).init.body).messages[0].content.some((p) => p.type === 'input_audio'),
  true,
  'initial endpoints rewrite',
);
liveConfig.endpoints = ['https://other.example.com/v1'];
await globalThis.fetch('https://endpoint-a.example.com/v1/chat/completions', { method: 'POST', body: body1 });
assert.equal(calls.at(-1).init.body, body1, 'after endpoint edit the old prefix is untouched');
await globalThis.fetch('https://other.example.com/v1/chat/completions', { method: 'POST', body: body1 });
assert.equal(
  JSON.parse(calls.at(-1).init.body).messages[0].content.some((p) => p.type === 'input_audio'),
  true,
  'after endpoint edit the new prefix is rewritten',
);
liveConfig.enabled = false;
await globalThis.fetch('https://other.example.com/v1/chat/completions', { method: 'POST', body: body1 });
assert.equal(calls.at(-1).init.body, body1, 'enabled=false passes through');
liveConfig.enabled = true;
console.log('volatile hot-reload OK');

for (const dispose of effects.splice(0).reverse()) dispose();

// --- 10. Config schema exports (Settings form source) ---
const { Config } = await import('./index.js');
const read = (value) => (value !== null && typeof value === 'object' && typeof value.get === 'function' ? value.get() : value);
const derived = Config({ endpoints: ['https://example.com/v1'] });
assert.equal(read(derived.enabled), true, 'schema default fills enabled');
assert.equal(read(derived.maxBase64Bytes), 52428800, 'schema default fills maxBase64Bytes');
assert.deepEqual(read(derived.audioExtensions), ['mp3', 'wav', 'flac', 'm4a', 'ogg'], 'schema default fills audio list');
assert.deepEqual(read(derived.endpoints), ['https://example.com/v1'], 'provided value wins');
const autoDerived = Config({});
assert.deepEqual(read(autoDerived.endpoints), [], 'endpoints default to empty (auto-collect)');
const projection = Config.toJSON();
const refValues = Object.values(projection.refs ?? {});
assert.ok(refValues.some((ref) => ref.meta?.role === 'secret'), 'secret role reaches the projection');
assert.ok(
  refValues.filter((ref) => ref.meta?.volatile === true).length >= 8,
  'all eight volatile field markers reach the projection',
);
assert.ok(
  refValues.some((ref) => ref.meta?.description?.includes('多模态')),
  'localized descriptions reach the projection',
);
console.log('Config schema OK');

// --- 11. auto endpoints: collected from the profile's llm-pi-ai routes ---
const configEditor = {
  configuration: () => [
    {
      entry: { options: { id: 'llm-pi-ai', name: '@deepseek-ai/dsh-llm-pi-ai' } },
      inherited: {},
      override: {
        providers: {
          'route-a': {
            api: 'openai-completions',
            baseURL: 'https://auto.example.com/v1/',
            models: [{ id: 'mimo-v2.6-flash' }],
          },
          'route-b': { api: 'anthropic-messages', baseURL: 'https://claude.example.com', models: [{ id: 'mimo-v2.6-flash' }] },
          'route-c': { api: 'openai-completions', models: [{ id: 'mimo-v2.6-flash' }] },
          'route-d': { baseURL: 'https://no-api.example.com/v1', models: [{ id: 'mimo-v2.6-flash' }] },
          'route-e': { api: 'openai-completions', baseURL: 'https://qwen.example.com/v1', models: [{ id: 'qwen4-35b' }] },
          'route-f': { api: 'openai-completions', baseURL: 'https://nomodels.example.com/v1' },
        },
      },
    },
    { entry: { options: { id: 'something-else' } }, inherited: {}, override: {} },
  ],
};
apply(mockCtx({ get: (key) => (key === 'configEditor' ? configEditor : undefined), on: () => {}, off: () => {} }), {
  ...cfg,
  endpoints: [],
});
await globalThis.fetch('https://auto.example.com/v1/chat/completions', { method: 'POST', body: body1 });
assert.equal(
  JSON.parse(calls.at(-1).init.body).messages[0].content.some((p) => p.type === 'input_audio'),
  true,
  'auto-collected endpoint rewrites',
);
await globalThis.fetch('https://claude.example.com/v1/chat/completions', { method: 'POST', body: body1 });
assert.equal(calls.at(-1).init.body, body1, 'non-openai-completions route untouched');
await globalThis.fetch('https://no-api.example.com/v1/chat/completions', { method: 'POST', body: body1 });
assert.equal(calls.at(-1).init.body, body1, 'provider without api field untouched');
await globalThis.fetch('https://qwen.example.com/v1/chat/completions', { method: 'POST', body: body1 });
assert.equal(calls.at(-1).init.body, body1, 'openai-completions route without MiMo models untouched');
await globalThis.fetch('https://nomodels.example.com/v1/chat/completions', { method: 'POST', body: body1 });
assert.equal(calls.at(-1).init.body, body1, 'route without a models list untouched');
await globalThis.fetch('https://unconfigured.example.com/v1/chat/completions', { method: 'POST', body: body1 });
assert.equal(calls.at(-1).init.body, body1, 'unknown endpoint untouched');
console.log('auto endpoint collection OK');

// --- 12. cleanup restores the original fetch (LIFO, like effect scopes) ---
for (const dispose of effects.splice(0).reverse()) dispose();
assert.equal(globalThis.fetch, fake, 'original fetch restored');
console.log('cleanup OK');

await fs.rm(TMP_AUDIO, { force: true });
console.log('\nALL TESTS PASSED');
