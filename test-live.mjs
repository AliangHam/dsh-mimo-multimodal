// Live test: send the real mp3 as MiMo input_audio through the existing
// gateway route, using the same body transformation the plugin applies.
import { createRequire } from 'node:module';
import fs from 'node:fs/promises';
import { transformRequestBody } from './index.js';

const require = createRequire(import.meta.url);
const YAML = require('/root/.dsh/profiles/web/node_modules/yaml');
const creds = YAML.parse(await fs.readFile('/root/.dsh/.credentials.yaml', 'utf8'));
const apiKey = creds.refs.CUSTOM_TP_BREYAN_API_KEY;
if (typeof apiKey !== 'string' || apiKey.length < 8) throw new Error('gateway key not found');

const MP3 = '/storage/emulated/0/Ringtones/ThemeManager/Zach Bryan - Lodi When 铃声 54.55s-160.45s 320k.mp3';
const stat = await fs.stat(MP3);

// Exact shape of @deepseek-ai/dsh-llm's fileHandleText.
const handle =
  `[File ${JSON.stringify('Zach Bryan - Lodi When 铃声 54.55s-160.45s 320k.mp3')} (${stat.size} bytes, sha256:0badc0de): ` +
  `verbatim read-only copy saved at ${JSON.stringify(MP3)}. ` +
  `Read that path with your file tools when its contents are needed; ` +
  `copy it to a writable location before modifying it.]`;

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

const originalBody = JSON.stringify({
  model: 'mi-api/mimo-v2.6-flash',
  stream: false,
  max_tokens: 300,
  messages: [
    {
      role: 'user',
      content: [
        { type: 'text', text: handle },
        { type: 'text', text: '这段音频是什么？一句话回答。' },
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
console.log(`transformed: ${originalBody.length} -> ${transformed.length} bytes; input_audio data prefix: ${audioPart.input_audio.data.slice(0, 40)}...`);

const res = await fetch('https://tp.breyan.top/v1/chat/completions', {
  method: 'POST',
  headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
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
console.log('message keys:', Object.keys(choice.message ?? {}));
console.log('message:', JSON.stringify(choice.message).slice(0, 2000));
console.log('usage:', JSON.stringify(json.usage));
