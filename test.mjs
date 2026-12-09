// Offline test for @local/mimo-multimodal: wraps a fake fetch and asserts the
// outbound body carries MiMo input_audio / video_url parts.
import assert from 'node:assert/strict';
import { apply, transformRequestBody } from './index.js';

const MP3 = '/root/workspace/Zach Bryan - Lodi When 铃声 54.55s-160.45s 320k.mp3';
const stat = await import('node:fs/promises').then((fs) => fs.stat(MP3));

function handleText(name, bytes, path) {
  return (
    `[File ${JSON.stringify(name)} (${bytes} bytes, sha256:deadbeef): ` +
    `verbatim read-only copy saved at ${JSON.stringify(path)}. ` +
    `Read that path with your file tools when its contents are needed; ` +
    `copy it to a writable location before modifying it.]`
  );
}

const cfg = {
  enabled: true,
  endpoints: ['https://tp.breyan.top/v1'],
  endpointOverride: '',
  apiKeyOverride: '',
  modelOverride: '',
  audioExtensions: ['mp3', 'wav', 'flac', 'm4a', 'ogg'],
  videoExtensions: ['mp4'],
  maxBase64Bytes: 52428800,
};

// --- 1. transformRequestBody: array content ---
const name = 'Zach Bryan - Lodi When 铃声 54.55s-160.45s 320k.mp3';
const body1 = JSON.stringify({
  model: 'mi-api/mimo-v2.6-flash',
  stream: true,
  messages: [
    { role: 'user', content: [
      { type: 'text', text: '听这段音频: ' },
      { type: 'text', text: handleText(name, stat.size, MP3) },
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
assert.ok(parts1.some((p) => p.type === 'text' && p.text.startsWith('听这段音频')), 'leading text preserved');
console.log(`array content OK (${(raw.length / 1024 / 1024).toFixed(2)} MiB -> input_audio)`);

// --- 2. string content (DSH joins pure-text messages into one string) ---
const body2 = JSON.stringify({
  model: 'm',
  messages: [{ role: 'user', content: `前面文字 ${handleText(name, stat.size, MP3)} 后面文字` }],
});
const out2 = JSON.parse(await transformRequestBody(body2, cfg));
const parts2 = out2.messages[0].content;
assert.ok(Array.isArray(parts2), 'string content becomes a part array');
assert.equal(parts2.filter((p) => p.type === 'input_audio').length, 1, 'one audio part');
assert.equal(parts2[0].text, '前面文字 ', 'text before handle preserved');
const tail = parts2[parts2.length - 1];
assert.ok(tail.type === 'text' && tail.text.includes('后面文字'), 'text after handle preserved');
console.log('string content OK');

// --- 3. non-audio handle is left alone ---
const body3 = JSON.stringify({
  model: 'm',
  messages: [{ role: 'user', content: [{ type: 'text', text: handleText('notes.txt', 12, '/root/workspace/README.md') }] }],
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

// --- 5. full fetch wrap: endpoint match, headers, model/key/endpoint overrides ---
const calls = [];
const fake = async (input, init) => {
  calls.push({ input, init });
  return new Response('{}', { status: 200 });
};
globalThis.fetch = fake;
const effects = [];
apply({ effect: (fn) => effects.push(fn()) }, { ...cfg, apiKeyOverride: 'sk-test-override', modelOverride: 'mimo-v2.6-flash' });

await globalThis.fetch('https://tp.breyan.top/v1/chat/completions', {
  method: 'POST',
  headers: { authorization: 'Bearer old-key', 'content-type': 'application/json' },
  body: body1,
});
assert.equal(calls.length, 1, 'matched endpoint called once');
const sent = calls[0];
assert.ok(sent.input.startsWith('https://tp.breyan.top/v1/'), 'default endpoint kept');
assert.equal(new Headers(sent.init.headers).get('authorization'), 'Bearer sk-test-override', 'key overridden');
const sentBody = JSON.parse(sent.init.body);
assert.equal(sentBody.model, 'mimo-v2.6-flash', 'model overridden');
assert.equal(sentBody.messages[0].content.filter((p) => p.type === 'input_audio').length, 1, 'audio rewritten');
console.log('fetch wrap + overrides OK');

// --- 6. endpointOverride redirects the URL ---
calls.length = 0;
apply({ effect: (fn) => effects.push(fn()) }, { ...cfg, endpointOverride: 'https://api.xiaomimimo.com/v1' });
await globalThis.fetch('https://tp.breyan.top/v1/chat/completions', { method: 'POST', body: '{}' });
assert.equal(calls[0].input, 'https://api.xiaomimimo.com/v1/chat/completions', 'endpoint overridden');
console.log('endpoint override OK');

// --- 7. unrelated requests pass through untouched ---
calls.length = 0;
await globalThis.fetch('https://other.example.com/v1/chat/completions', { method: 'POST', body: '{}' });
assert.equal(calls[0].input, 'https://other.example.com/v1/chat/completions', 'other endpoint untouched');
assert.equal(calls[0].init.body, '{}', 'other endpoint body untouched');
console.log('unrelated endpoint passthrough OK');

// --- 9. volatile hot-reload: config edits apply on the next request ---
// Dispose the wrappers from tests 5-6 first so this scenario runs against a clean chain.
for (const dispose of effects.splice(0).reverse()) dispose();
assert.equal(globalThis.fetch, fake, 'chain back to the fake fetch');
const liveConfig = { ...cfg };
apply({ effect: (fn) => effects.push(fn()) }, liveConfig);
await globalThis.fetch('https://tp.breyan.top/v1/chat/completions', { method: 'POST', body: body1 });
assert.equal(
  JSON.parse(calls.at(-1).init.body).messages[0].content.some((p) => p.type === 'input_audio'),
  true,
  'initial endpoints rewrite',
);
liveConfig.endpoints = ['https://other.example.com/v1'];
await globalThis.fetch('https://tp.breyan.top/v1/chat/completions', { method: 'POST', body: body1 });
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

// --- 10. Config schema exports (Settings form source) ---
const { Config } = await import('./index.js');
const read = (value) => (value !== null && typeof value === 'object' && typeof value.get === 'function' ? value.get() : value);
const derived = Config({ endpoints: ['https://example.com/v1'] });
assert.equal(read(derived.enabled), true, 'schema default fills enabled');
assert.equal(read(derived.maxBase64Bytes), 52428800, 'schema default fills maxBase64Bytes');
assert.deepEqual(read(derived.audioExtensions), ['mp3', 'wav', 'flac', 'm4a', 'ogg'], 'schema default fills audio list');
assert.deepEqual(read(derived.endpoints), ['https://example.com/v1'], 'provided value wins');
const projection = Config.toJSON();
const refValues = Object.values(projection.refs ?? {});
assert.ok(
  refValues.some((ref) => ref.meta?.role === 'secret'),
  'secret role reaches the projection',
);
assert.ok(
  refValues.filter((ref) => ref.meta?.volatile === true).length >= 8,
  'all eight volatile field markers reach the projection',
);
assert.ok(
  refValues.some((ref) => ref.meta?.description?.includes('多模态')),
  'localized descriptions reach the projection',
);
console.log('Config schema OK');

// --- 11. cleanup restores the original fetch (LIFO, like effect scopes) ---
for (const dispose of effects.reverse()) dispose();
assert.equal(globalThis.fetch, fake, 'original fetch restored');
console.log('cleanup OK');

console.log('\nALL TESTS PASSED');
