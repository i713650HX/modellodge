# Show HN 文案（news.ycombinator.com）

> 发布到 Show HN 的标题必须以 `Show HN:` 开头。HN 读者反感营销腔，正文按「做了什么 → 关键技术取舍 → 诚实局限 → 邀请反馈」写，别用感叹号和 buzzword。
> 只描述已公开的 **v2.5.4**，不写任何本机尚未发布的功能。发帖账号需用户本人。

## 标题（Title）

```
Show HN: ModelLodge – open-source Windows local LLM manager with auto VRAM-fit and a built-in OpenAI-compatible API
```

备选标题（更短，HN 标题不宜过长）：

```
Show HN: ModelLodge – run GGUF models on Windows with automatic VRAM-fit and a one-click API server
```

## 正文（Body）

```
Hi HN,

I built ModelLodge, an open-source desktop app for Windows that manages local GGUF models end to end: download them, pick a quantization that fits your GPU, chat with them, and expose them to other tools as an OpenAI-compatible API. I've been using it on a 6GB laptop GPU and wanted something that didn't require stitching together a downloader, a chat UI and an API relay.

What it does:

- Downloads GGUF from Hugging Face and ModelScope with resumable segmented downloads (up to 16 threads) and SHA256 verification against the repo metadata.
- Detects GPUs and computes context size and -ngl offload from *free* VRAM. The health check probes real generation per tier (99→75→50→35→20→8→0, then CPU) and reports first-token latency and tok/s, then saves the winning config as a per-model profile the chat view auto-applies.
- Ships llama.cpp for CPU/Vulkan out of the box; CUDA is a separate ~713MB optional component so the main installer stays around 98MB.
- Chat with Markdown rendering, opt-in web search (off by default), document Q&A (PDF/Word/Excel/PPT), a local knowledge base, and export to Word/Excel/PDF.
- One toggle starts an OpenAI-compatible API server with a random token, bound to localhost by default, so Cherry Studio / Continue / Cursor can call the local model. Optional LAN mode lets a phone chat over the same WiFi.
- Offline by default, no account, no hidden telemetry. Crash reports are sanitized locally and nothing is sent without the user explicitly opening a prefilled GitHub issue.

A few technical decisions worth calling out:

- The installer is ~98MB because I deliberately kept CUDA out of the main package and made it an opt-in component. NVIDIA users import it separately; AMD/Intel use the built-in Vulkan path.
- Downloads pin the resolved IP (resolve-once + lookup pinning) and re-validate across redirects, to avoid DNS rebinding / SSRF. This bit me once during testing, hence the paranoia.
- The engine serializes model starts globally and isolates stop/resend with generation tokens. Concurrent load requests and a "stop then regenerate" race were the two most annoying bugs to track down.

Repo: https://github.com/i713650HX/modellodge
Windows installer (v2.5.4): ModelLodge-Setup-2.5.4.exe, 98,233,476 bytes
SHA256: 94c732ecf464e4b37ef138a44fdbd5096fcba4eed14782efef2a9809bf6deb06

Honest limitations: Windows x64 only, no code signing yet (SmartScreen will warn — please verify the SHA256), single maintainer, about four days old, and 1 star. It is a "does everything adequately" tool rather than the deepest at any one thing — if you only want downloads, hfdesk is more focused; if you want multi-runner dedup, omm goes deeper. I'm here to answer questions and would love bug reports or feature ideas.

Thanks for reading.
```

## 发帖要点（给用户）

- 发布时间：HN 高峰是美东工作日 08:00–10:00（对应北京时间 20:00–22:00 夏令时 / 21:00–23:00 冬令时），周末流量低。
- 标题必须以 `Show HN:` 开头，否则会被移到普通链接、曝光大减。
- 别在正文里堆链接或表情；GitHub 链接放一处即可。
- 有人问"和 LM Studio / Ollama 有什么不同"：直接说它是**管理器 + API 后端 + 生产力工具的一体机**，不是要取代主力推理引擎；诚实列出局限反而加分。
- 有人质疑"无签名 / 只有 1 star"：承认，并给出 SHA256 自查步骤——HN 对诚实回应接受度高，对辩解接受度低。
- 我只写好文案，没代发——发帖需要你本人的 HN 账号。
