# 项目记忆 — dsh-mimo-multimodal

> 本文件面向后续在这个仓库工作的 AI 代理与开发者：先读本文件，再读 [spec.md](spec.md)（设计权威）与 [README.md](README.md)（用户文档）。

## 项目状态

- 包名 `@local/dsh-mimo-multimodal`，GitHub 仓库 `AliangHam/dsh-mimo-multimodal`（public）。
- 功能：DSH 的音频/视频附件在 HTTP 边界被改写为 MiMo 原生 `input_audio` / `video_url`，其余请求原样透传。
- 当前版本见 `package.json`；发布流程见下方「发布清单」。

## 关键决策（改代码前必读）

1. **拦截点是 `globalThis.fetch` 包装，不是 `llm/stream` waterfall。** Cordis waterfall 的 `next()` 不接收改写值（inner 闭包持原对象引用），且 pi-ai 的 `convertMessages` 把所有非 text 块都序列化成 `image_url`，没有 `input_audio` 分支；`dsh-llm-pi-ai` 的 `userContent()` 会忽略未知块类型。详见 spec.md 的对比表。
2. **端点默认自动收集**：`endpoints: []` 时通过 `ctx.get('configEditor').configuration()` 找 `llm-pi-ai` 条目，收集 `api === 'openai-completions'` 且 `models` 里含 `mimo` 匹配 id 的 `baseURL`（模型过滤防止把非 MiMo 的 OpenAI 兼容端点也监视起来——它们收到 `input_audio` 会出错），缓存并在 `llm/adapters-updated` / `app-boot/config-reload` 时失效。显式配置优先。
3. **所有 Config 字段必须 `.volatile()`**（dsh-settings 只给 volatile 字段出表单），因此 `apply` 里**不能**在启动时快照配置：`readConfig()` 每次请求经 `config.field.get()` 动态读取。`apiKeyOverride` 必须 `.role('secret')`。
4. **失败即回退**：包装器内任何异常都 catch 后原样发送原请求。绝不允许转换逻辑把请求弄坏。
5. **modelOverride 与内容改写独立叠加**（先改写、再叠 model）；曾因写反引入过 bug，test.mjs 第 5 项专门守着。
6. **句柄正则必须吃到收尾的 `]`**。DSH `fileHandleText` 在路径后面还跟一段指令（`Read that path with your file tools … read it.]`）；只匹配到 `saved at "path".` 会让指令残留，模型会执行它——放着原生 `input_audio` 不用反而去调 `read` 工具读 mp3，并声称自己不支持全模态（2026-12 用户实测反馈的根因）。标签文本同时要显式反指令（"natively available … listen to it directly instead of reading the file"）。test.mjs 第 1 项用**逐字节真实的完整句柄**做 fixture，并断言 `file tools` / `Read that path` / `delegation prompt` 三个片段绝不残留。

## 环境脱敏红线（本仓库是 public 的）

**禁止进入本仓库任何文件**：

- 私人网关域名、IP、内网地址（一律用 `https://your-provider.example` 这类占位符）；
- 个人机器/手机的绝对路径（`/root/...`、`/sdcard/...`、`/storage/emulated/...` 等）；
- API key、token、凭据文件内容（含 `.credentials.yaml` 的路径引用也尽量参数化）。

约束手段：

- `test.mjs` 运行时生成临时音频 fixture，端点全部用 `example.com` 保留域名；
- `test-live.mjs` 完全由 `MIMO_TEST_ENDPOINT` / `MIMO_TEST_KEY` / `MIMO_TEST_AUDIO` / `MIMO_TEST_MODEL` 环境变量参数化；
- 提交前用敏感词扫描（域名片段、`/root/`、`/sdcard`、`credentials`、已知 key 前缀）自检一遍。

**本机的真实端点只存在于本机文件**（profile 的 `cordis.patch.yml` 里 `llm-pi-ai` 的 providers 配置），插件靠 auto 收集读到它——不需要、也不要把真实地址写进仓库。

## 开发流程

```bash
node --check index.js test.mjs test-live.mjs   # 语法
node test.mjs                                   # 12 项离线断言，必须全绿
```

改了 `Config` 字段名/结构时，同步检查：`CONFIG_KEYS`、`normalize()`、`readConfig()`、`cordis.patch.yml` 的默认 config、README 配置表、spec.md。

本机安装/更新（bundle 是 link 安装，版本 bump 后需先移除再装）：

```
plugin_manager: remove_bundle → install_bundle（target = 本包目录）
```

激活验证：

1. 读 `/tmp/dsh-mimo-multimodal-endpoints.json` —— 应出现本机 provider 的真实地址（auto 模式）；
2. Host 日志出现 `[dsh-mimo-multimodal] active (auto): ...`。

## 发布清单

1. `node test.mjs` 全绿；`node --check` 全过。
2. 敏感词扫描（见红线一节）。
3. `package.json` bump 版本；README/spec 如有行为变化则同步更新。
4. `git add -A && git commit`（**不要**把 `node_modules/` 加进来；`spec.md`、`AGENTS.md`、`README*` 必须入库）。
5. `git push`。
6. 可见性确认：`gh repo view --json visibility`。

## 测试文件

- `test.mjs` —— 离线全套（改写/回退/override/热更新/schema 投影/自动收集/LIFO 清理），自包含无环境依赖。
- `test-live.mjs` —— 可选端到端，参数化，发真实音频到你自己的路由。

## 已知边缘

- 只改写 JSON 字符串 body（OpenAI SDK 路径）；`Request` 对象 body 透传。
- 视频固定 `fps: 2` / `media_resolution: "default"`。
- DSH 若更改 `fileHandleText` 格式，改写自然失配 → 透传（安全降级），需同步更新正则与测试。
