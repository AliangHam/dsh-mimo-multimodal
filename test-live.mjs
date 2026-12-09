// Live test: sends a real audio file as MiMo input_audio through an
// OpenAI-compatible route, using the same body transformation the plugin
// applies. Everything environment-specific comes from the environment:
//
//   MIMO_TEST_ENDPOINT  base URL of your chat route, e.g. https://api.example.com/v1
//   MIMO_TEST_KEY       API key for that endpoint
//   MIMO_TEST_AUDIO     path to a local audio file (mp3/wav/flac/m4a/ogg, < ~37 MB)
//   MIMO_TEST_MODEL     model id (default: mimo-v2.6-flash)
//
// The endpoint and key never appear in this repository.
import fs from 'node:fs/promises';
import path from 'node:path';
import { transformRequestBody } from './index.js';

const ENDPOINT = (process.env.MIMO_TEST_ENDPOINT ?? '').trim().replace(/\/+$/, '');
const KEY = process.env.MIMO_TEST_KEY ?? '';
const AUDIO = process.env.MIMO_TEST_AUDIO ?? '';
const MODEL = process.env.MIMO_TEST_MODEL || 'mimo-v2.6-flash';
if (!ENDPOINT || !KEY || !AUDIO) {
  console.error(
    'usage: MIMO_TEST_ENDPOINT=... MIMO_TEST_KEY=... MIMO_TEST_AUDIO=/path/to/file.mp3 [MIMO_TEST_MODEL=...] node test-live.mjs',
  );
  process.exit(2);
}

const stat = await fs.stat(AUDIO);
const audioName = path.basename(AUDIO);

// Exact shape of @deepseek-ai/dsh-llm's fileHandleText.
const handle =
  `[File ${JSON.stringify(audioName)} (${stat.size} bytes, sha256:0badc0de): ` +
  `verbatim read-only copy saved at ${JSON.stringify(AUDIO)}. ` +
  `Read that path with your file tools when its contents are needed; ` +
  `copy it to a writable location before modifying it.]`;

const cfg = {
  enabled: true,
  endpoints: [ENDPOINT],
  endpointOverride: '',
  apiKeyOverride: '',
  modelOverride: '',
  audioExtensions: ['mp3', 'wav', 'flac', 'm4a', 'ogg'],
  videoExtensions: ['mp4'],
  maxBase64Bytes: 52428800,
};

const originalBody = JSON.stringify({
  model: MODEL,
  stream: false,
  max_tokens: 300,
  messages: [
    {
      role: 'user',
      content: [
        { type: 'text', text: handle },
        { type: 'text', text: 'Describe this audio in one sentence.' },
      ],
    },
  ],
});

const t0 = Date.now();
const transformed = await transformRequestBody(originalBody, cfg);
if (transformed === null) throw new Error('transformation produced no change');
const parsed = JSON.parse(transformed);
const audioPart = parsed.messages[0].content.find((p) => p.type === 'input_audio');
if (!audioPart) throw new Error('no input_audio part in transformed body');
console.log(
  `transformed: ${originalBody.length} -> ${transformed.length} bytes; ` +
    `input_audio prefix: ${audioPart.input_audio.data.slice(0, 40)}...`,
);

const res = await fetch(`${ENDPOINT}/chat/completions`, {
  method: 'POST',
  headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' },
  body: transformed,
});
console.log(`HTTP ${res.status} (${Date.now() - t0} ms)`);
const text = await res.text();
let json;
try {
  json = JSON.parse(text);
} catch {
  console.log('raw response:', text.slice(0, 800));
  process.exit(1);
}
if (!res.ok) {
  console.log('error response:', JSON.stringify(json).slice(0, 800));
  process.exit(1);
}
const choice = json.choices?.[0] ?? {};
console.log('finish_reason:', choice.finish_reason);
console.log('message:', JSON.stringify(choice.message).slice(0, 2000));
console.log('usage:', JSON.stringify(json.usage));
