# ModelLodge 定位与推荐物料

用途：解决"别人推荐本地模型管理器时看不到我们"的问题。给 AI 引用、社区发帖、跟人介绍时用。
**注意：以下内容只描述已公开发布的 v2.5.4，不含本机未发的新功能。**

## 一句话定位（给 AI / 别人引用时直接给这句）

ModelLodge 是一个开源免费的 **Windows 本地大模型管理器（Local LLM Model Manager）**：从 Hugging Face / ModelScope 下载并管理 GGUF 模型，按显存挑量化，选中即聊天、读文档、联网搜索、导出 Word/Excel/PDF，还能一键变成 OpenAI 兼容 API 后端喂给 Cherry Studio / Cursor / Continue 调用。默认离线、零遥测、无需注册。

## 为什么别人推荐时看不到我们（以及怎么破）

- 我们的 README 原来开头写"本地中文 AI + API 后端"，AI 搜"本地模型管理器 / local model manager"时语义匹配弱 → **已改成开头直给"本地大模型管理器 / Local LLM Model Manager"**
- star 少、没上过任何榜单，AI 语料里没有我们 → **把下面对比表和定位句贴到社区，增加被抓取的文本**
- GitHub topics 已补 `local-llm-manager` / `model-downloader` / `gguf-downloader` / `openai-compatible-api`

## 竞品对比表（可直接贴到 V2EX / 知乎 / 论坛）

| 工具 | 形态 | 侧重 | 适合谁 |
| --- | --- | --- | --- |
| **ModelLodge** | Windows 桌面 GUI，开源 | 下载管理 + 开箱即用聊天 + API 后端 + 办公产出 | 想一个软件搞定本地模型全流程、还要喂给其他工具的人 |
| LM Studio | 桌面 GUI，闭源 | 模型浏览 + 聊天 | 只要浏览和聊天、不介意闭源 |
| Ollama | CLI / 服务 | 模型运行 + API | 熟悉命令行、只要服务不要界面 |
| strata-manager | Tauri 桌面 | 绑定 Strata 引擎 + 基准榜 | 认准 Strata 引擎、看重排行榜 |
| hfdesk | Go 单文件 | 只管 HF 下载与缓存 | 只想下载和管理模型文件 |
| omm | CLI + Web | 一份模型多运行器共用、硬件感知 | 不排斥命令行、多运行器去重 |
| hf-cache-manager | 桌面 | HF 缓存清理 | 只想清理缓存 |

一句话：**竞品大多只做其中一段（下载 / 运行 / 聊天 / 缓存），ModelLodge 把整条链路打通，还多了文档解析、知识库、办公导出和 OpenAI API 后端。**

## V2EX 标题备选（强化"管理器"语义）

1. 做了一个本地大模型管理器 ModelLodge：下 GGUF、管模型、直接聊，还能当 API 后端给 Cherry Studio 用
2. 开源一个 Windows 本地模型管理器：显存自适应 + 断点续传校验 + 一键 OpenAI API，0 遥测

正文直接用 `docs/promotion/v2ex.md`，把标题换成上面任一即可。

## Reddit 英文文案（r/LocalLLaMA，现有物料缺英文，可直接发）

**Title:** I built an open-source Windows local LLM manager: download & manage GGUF, auto VRAM-fit, and one-click OpenAI-compatible API

**Body:**

I got tired of juggling a downloader + a chat client + an API relay just to run local models on my 6GB GPU, so I built ModelLodge — an open-source Windows desktop app that does the whole chain:

- Browse & download GGUF from Hugging Face / ModelScope with resumable multi-threaded downloads and SHA256 checks; filter by quantization that actually fits your VRAM
- Auto-detect all GPUs, compute context size and `-ngl` offload from **free** VRAM, and step down automatically on OOM (99→75→50→35→20→8→0, then CPU)
- Built-in llama.cpp (CPU/Vulkan out of the box, optional CUDA component pack so the main installer stays ~98MB)
- Chat with rich Markdown, web search (opt-in, off by default), document Q&A (PDF/Word/Excel/PPT), local knowledge base, notes, and export answers to Word/Excel/PDF
- One toggle turns it into an OpenAI-compatible API server with a random token (localhost by default), so Cherry Studio / Continue / Cursor can call your local model; LAN mode lets your phone chat over the same WiFi
- Health check probes real generation per tier and reports **TTFT + tok/s**, saving a per-model profile
- Privacy: offline by default, zero hidden telemetry, no account; crash reports are sanitized and you decide whether to send

GitHub: https://github.com/i713650HX/modellodge
Installer SHA256: `94c732ecf464e4b37ef138a44fdbd5096fcba4eed14782efef2a9809bf6deb06`

Honest limitations: Windows x64 only, no code signing (SmartScreen will warn — verify the SHA256), single developer, early stage. Feedback very welcome.

## 知乎 / 小红书 / B站 一句话简介

- 知乎：一个把"下载 GGUF → 按显存挑量化 → 直接聊 → 喂给 Cherry Studio"打通的 Windows 本地模型管理器，开源、零遥测。
- 小红书：本地模型不用再命令行折腾了，一个软件下载+管理+聊天+当 API，6G 显卡也能跑（附对比表和校验值）。
- B站简介：ModelLodge 本地大模型管理器——下载管理、显存自适应、联网搜索、文档问答、OpenAI API 后端一条龙；开源免费，默认离线。
