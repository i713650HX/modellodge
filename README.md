# ModelLodge

[![Version](https://img.shields.io/badge/version-2.6.6-3370ff)](https://github.com/i713650HX/modellodge/releases/tag/v2.6.6) [![License: MIT](https://img.shields.io/badge/license-MIT-2ea44f)](LICENSE) [![Platform](https://img.shields.io/badge/platform-Windows%20x64-0078D6)](https://github.com/i713650HX/modellodge/releases) [![Stars](https://img.shields.io/github/stars/i713650HX/modellodge)](https://github.com/i713650HX/modellodge/stargazers)

> **唯一官方仓库**：[github.com/i713650HX/modellodge](https://github.com/i713650HX/modellodge)。搜到的同名文章、modellodge.com 等站点跟本项目无关，安装包只认本仓库的 [Releases](https://github.com/i713650HX/modellodge/releases)，下载后按下面的 SHA256 核对。

**本地大模型管理器 / Local LLM Model Manager（Windows）——下载、管理、运行 GGUF 模型，并一键变成 OpenAI 兼容 API 后端。**

<p align="center"><img src="docs/demo.gif" width="860" alt="ModelLodge 功能演示"></p>

ModelLodge 是一个本地模型管理器（local model manager），和 LM Studio / Ollama 同类，但更偏"模型管理 + 开箱即用"：从 Hugging Face / ModelScope 搜索下载 GGUF（断点续传、哈希校验、按显存挑量化），在本机按磁盘分组管理模型文件，选中即加载聊天、读文档、联网查资料；装好后打开开关，Cherry Studio / Continue / Cursor 填个地址就能调用你本机显卡上的模型。中文细节、CUDA 档位、显存自适应都调好了，不用配一堆参数。

默认离线、零隐蔽遥测、无需注册账号。

关键词：**local LLM manager · GGUF model manager · offline AI desktop · Hugging Face / ModelScope downloader · llama.cpp · OpenAI-compatible API · VRAM fit · Windows**

Windows x64 · Electron 28 · 内置 llama.cpp（CPU / Vulkan）；CUDA 为可选组件包，N 卡按需导入。

> **Windows 提示「未知发布者 / SmartScreen」怎么办？** 这是个人开发者构建、没有购买代码签名证书导致的正常提示，**不是病毒**。请按下方 [安装与校验](#安装与校验) 核对 SHA256 一致后，点「更多信息」→「仍要运行」即可。

---

## 与同类工具的定位差异

本地模型管理器这一品类里，不同工具侧重不同。ModelLodge 的定位是**"下载与管理模型 + 开箱即用的中文 AI + 顺手当 API 后端"三合一**，只装一个软件就够：

| 工具 | 主要形态 | 侧重点 | ModelLodge 的不同点 |
| --- | --- | --- | --- |
| LM Studio | 桌面 GUI | 模型浏览 + 聊天，闭源 | 我们开源可审计；多了文档解析、联网搜索、办公文件导出、OpenAI API 后端 |
| Ollama | 命令行 / 服务 | 模型运行与 API | 我们有图形界面、显存自适应档位、可视化下载与模型管理，不用敲命令 |
| strata-manager | Tauri 桌面 | 绑定 Strata 引擎、基准排行榜 | 我们兼容通用 GGUF，可把本机同一份模型开放给 Cherry / Cursor 等外部工具调用 |
| hfdesk / hf-cache-manager | 下载 / 缓存工具 | 只管下载与缓存 | 我们下载之后直接能聊、能读文档、能出 Word/Excel/PDF，不只是管文件 |
| omm | CLI + Web | 一份模型多运行器共用 | 我们全图形界面完成，并额外提供知识库、笔记、工作面板等生产力能力 |

一句话：**如果你要的是"一个本地模型管理器，下载好就能用、还能喂给别的 AI 工具、顺带处理办公文档"，ModelLodge 就是冲这个做的。** 不需要再单独装下载器 + 聊天客户端 + API 转发三套东西。

---

## 界面

### AI 对话（内置引擎 / CUDA · Vulkan · CPU）

![AI 对话与显存占用](docs/screenshots/04-chat.png)

- 选个 GGUF 就加载并预热，不再等到第一次发消息才因显存不足失败
- 工作模式：总结 / 写作 / 翻译 / 代码审查 / 数据解读
- 按**实时空闲显存**自动算上下文与 GPU 卸载层数，也可手动选 0/25/50/75/99 层；选 0 层会明确传 `-ngl 0`，不会偷偷全卸载
- 显存不足时自动逐级降低层数 / 上下文重试（99→75→50→35→20→8→0，必要时折半上下文，最后回落到 CPU），状态栏显示最终实际档位
- 实时显存占用条，接近上限时提示可能溢出到共享内存
- NVIDIA 显卡：导入「CUDA 组件包」后自动优先 CUDA（与本机 LM Studio 后端互斥，不会混用两套 DLL）；不装则用 Vulkan（提示通常比 CUDA 慢）。CUDA 11 / 12 / 13 运行时都支持

### 工作工具箱

![工作工具箱](docs/screenshots/05-tools.png)

![工具说明与示例](docs/screenshots/06-tools-guide.png)

- 文档解析：PDF / Word / Excel / PPT / TXT / CSV，拖进去直接问内容；读取前弹窗确认
- 电脑操作：在对话里说需求，模型输出的脚本/写入等敏感操作只生成「执行」卡片，点一下才弹确认框（不会自己蹦出来）；硬拦截格式化、删盘、关机
- 联网搜索：打开开关后模型自己决定何时搜，真实来源链接和摘要显示在回答下面（数据去向见下方「隐私与联网」）
- 软件下载：常用软件的官方原版直链，一键下载
- 我的技能：把自己常用的提示词存成一键按钮（支持联网开关），点一下就带着它进对话；可随时增删，也可导入 / 导出技能包（`.json` / `SKILL.md` / `.zip`），同名技能更新不重复；存的技能还会自动注册成 `skill:<名称>` 模型，供 Cherry Studio 等外部客户端一键触发
- 智能模型路由：API 调用方只填一个地址，简单问题自动走小模型、复杂任务走大模型，阈值可调，无需手动切换；主服务商故障自动回退备用目标，连续失败自动熔断；也支持调用方用请求头强制指定
- API 请求面板：实时查看谁在调、请求什么模型、走了哪条路由、多少 Token、成功还是失败；支持搜索/筛选、时间线、P95、详情展开与 CSV 导出（内存日志，不落盘不上传）
- 办公模板库：会议纪要、周报、邮件、项目方案、PPT 大纲、复盘六个模板，一键使用或装成可被 API 调用的技能；当前会话可导出 Word / Excel / PDF / Markdown

### 模型浏览器

![模型浏览器与量化选择](docs/screenshots/02-download.png)

- 按名称/参数量搜索 HF / 魔搭，只看适配本机显存的量化版本
- 一键下载、断点续传，Gated 模型给出 Token 指引

### OpenAI 兼容 API 服务器 / 局域网聊天（v2.5.0 新增）

设置 → 网络与下载 →「API 服务器」：打开开关后，Cherry Studio / Continue / Cursor 等任意 OpenAI 客户端填固定端口（默认 1234）即可调用本机引擎。

导航第二页「开发者」集中展示服务状态、接口地址、访问令牌、已加载模型，以及当前支持的全部 OpenAI 兼容接口与一键复制调用示例；底部开发者日志可随时刷新查看（已脱敏，只存本机）。开发者页还提供三块进阶能力：

- **智能模型路由**：给简单 / 复杂任务各指定一个目标（本机模型或已配置的服务商），另可指定备用目标；按提示词复杂度与 token 估算自动分流，服务商连续失败会熔断并自动回退，调用方也可通过 `X-ModelLodge-Tier` / `X-ModelLodge-Target` 强制指定；响应头带 `X-ModelLodge-Tier` / `X-ModelLodge-Route` / `X-ModelLodge-Reason`
- **API 请求面板**：实时显示调用方、请求模型、实际路由、Token、耗时、成败与聚合统计；支持关键词搜索、按调用方/成败筛选、最近一小时时间线、P50/P95、逐条判定详情与 CSV 导出；日志只在内存，不落盘不上传
- **技能即工作流**：`skill:<名称>` 作为虚拟模型出现在 `/v1/models` 与 `/v1/skills`，外部客户端刷新模型列表即可一键触发；提示词支持 `{{input}}`、`{{args.名称}}`、`{{skill:名称}}` 变量与嵌套组合，还可 `POST /v1/skills/invoke` 直接传参调用

- **默认安全**：自动生成随机 token，请求必须带 `Authorization: Bearer <token>`，无 token 一律 401；默认只监听 `127.0.0.1`
- **局域网模式**（显式 opt-in）：勾选后监听 `0.0.0.0`，同一 WiFi 下的手机 / 平板浏览器打开显示的地址，输入 token 即可流式聊天，推理跑在 PC 显卡上。内置单文件移动聊天页，手机端不用装 App
- **模型体检**：聊天侧栏点「模型体检」，自动扫卸载层数 / 上下文跑短推理出报告，一键应用；结果按模型路径保存，下次加载该模型自动套用
- **多线程下载**：设置 →「单文件下载线程」可切 1 / 4 / 8 / 12 / 16 线程。大文件切成多段并发下载后合并，服务器不支持分段时自动回退单线程；小文件不分段

### CUDA 组件包面板

![CUDA 加速组件面板](docs/screenshots/07-cuda-panel.png)

- 下载 → 导入 → 卸载三步都在设置里；面板直接显示本机 NVIDIA 驱动版本与兼容性提示
- 详细安装步骤与驱动要求见下方「CUDA 组件包（可选）」

### 模型库与设置

![模型库](docs/screenshots/01-library.png)

![设置](docs/screenshots/03-settings.png)

---

## 安装与校验

### 主程序

下载 `ModelLodge-Setup-2.6.6.exe`（Windows x64，NSIS 安装向导，无需管理员权限），双击安装即可。**2.6.6 是当前正式版**：把 ModelLodge 从本地模型管理器推进为「本地 AI 调度中枢」——新增智能模型路由（按复杂度自动分流 + 备用节点 + 熔断 + header 强制指定）、API 请求面板（实时请求、筛选、P50/P95、CSV 导出）、技能即 API 工作流（每个技能注册为 `skill:<名称>` 模型，可被 Cherry Studio 等客户端直接调用，支持 `{{input}}`/`{{args.x}}`/`{{skill:x}}` 嵌套与技能包导入导出）、办公模板库（会议纪要/周报/商务邮件/项目方案/PPT 大纲/复盘）；并大修了联网对话质量（核验事实优先、过滤网页标题与百科报价站、统一证据口径、修掉数字词干误判）。脚本/文件类工具改为手动「执行」卡片，不再自动弹原生确认框。此前 2.6.5 的开发者页、自定义技能、默认浅色及所有累积修复全部包含在内。从旧版升级的用户请直接装本版。

**此前版本保留的修复**：全新三栏界面、AI 工具箱（4 类 14 张任务卡）、Markdown 真渲染 + 工作面板 + 笔记 + 知识库检索、Word/Excel/PDF 导出、四轮稳定性与安全加固；2.5.1 起升级不再清空配置、配置丢失会自动从磁盘找回模型目录；2.5.2 修好 mmproj 冒充主模型、默认显卡加速、停止后立即发新消息；2.5.3 首字响应提速约 6 倍（Qwen3 默认关闭深度思考，"你好"从 1966ms 降到 319ms，可在左侧勾选「深度思考」开启，思考过程实时显示在可折叠区块）。

个人开发者构建，**没有购买代码签名证书**（OV 证书每年需几百到几千元，0 用户阶段暂不投入）。因此 Windows Defender SmartScreen 会显示**「未知发布者 / 此应用可能危害设备」**——这是没签名导致的正常现象，**不是病毒**。处理方式：

1. 先用下方 SHA256 校验安装包完整性；
2. 安装时若弹出蓝色 SmartScreen 窗口，点 **「更多信息」** → **「仍要运行」**；
3. 若被 Defender 直接拦截，到「Windows 安全中心 → 病毒和威胁防护 → 保护历史记录」里找到该项，选择「允许」。

长远看，等有稳定用户基础后会考虑申请签名证书，届时不再需要上述步骤。

PowerShell 校验：

```powershell
Get-FileHash "ModelLodge-Setup-2.6.6.exe" -Algorithm SHA256
```

| 文件 | 大小（字节） | SHA256（预期值） |
| --- | --- | --- |
| `ModelLodge-Setup-2.6.6.exe` | 98,265,323 | `2a615244ee0df31f01ac504afb09a9422ece2bf5ad8608742cb5aa5c0280b7ef` |
| `ModelLodge-CUDA12-Component.zip`（可选） | 747,577,064 | `ca38e8228327798949eb71711fa9b739a14c4334d8ac7aa0e906165f597444b1` |

两个文件都在同一个 [Release 页面](https://github.com/i713650HX/modellodge/releases/tag/v2.6.6)。下载后若哈希与上表不一致，说明文件不完整或被篡改，请勿安装。

### CUDA 组件包（可选，仅 NVIDIA）

**要不要下这 713 MB？** 看显卡和实际用途，别无脑下：

| 情况 | 建议 |
| --- | --- |
| NVIDIA 显卡 + 驱动 525+，跑 7B 及以上模型，在意首字速度和长上下文 | **值得下**，CUDA 通常比 Vulkan 快一截 |
| NVIDIA 显卡但驱动低于 525，或不打算折腾驱动 | **别下**，装了也不会启用，自动回退 Vulkan / CPU |
| AMD / Intel 显卡 | **别下**，CUDA 包用不上，主包自带的 Vulkan 就是为你准备的 |
| 只是偶尔聊几句、模型都在 7B 以下 | **可以先不下**，Vulkan / CPU 够用，省 713 MB 流量和磁盘 |

主包不内置 CUDA 运行时（体积保持约 98 MB）。确认值得下之后，按下面三步：

1. **下载**：设置 → CUDA 加速组件 →「下载 CUDA 组件包」，会用浏览器打开 Release 页面，下载 `ModelLodge-CUDA12-Component.zip`（约 713 MB，校验值见上表）。也可直接从左表链接手动下载。
2. **导入**：回到设置页点「导入 CUDA 组件包」，选中刚下载的 zip。软件会校验 zip 内运行时文件（cudart / cublas / cublasLt）完整性与路径安全，然后解压到 `%APPDATA%\modellodge\cuda\`。
3. **使用**：重启对话选择模型即可。面板会显示已安装的 CUDA 运行时与本机驱动版本；检测到 CUDA 后自动优先使用，不用手动切换。点「移除 CUDA 组件包」可随时卸载回 Vulkan / CPU。

**驱动要求**：NVIDIA 驱动 **525 以上**；**建议 570 或以上**（CUDA 12.8 运行时）。低于 525 会自动拒绝 CUDA、回退 Vulkan / CPU，设置页会给出提示。别只按新显卡验证——老卡配老驱动同样要遵守这个门槛。

不装组件包完全可用：软件自动走 Vulkan（部分机型比 CUDA 慢）或 CPU。组件包存在时会独占 CUDA 运行时路径，不再混入本机 LM Studio 的 vendor 目录，避免加载到不同版本 DLL。

组件包含 NVIDIA CUDA 运行时，遵守 NVIDIA CUDA EULA，详见 [第三方声明](THIRD_PARTY_NOTICES.md)。

---

## 隐私与联网

**默认离线、零隐蔽遥测**：软件本身不收集、不上传任何使用数据，没有统计 SDK、没有后台上报、没有账号系统。模型推理、文档解析、日志全部在本机完成；配置和日志只写 `%APPDATA%\modellodge\`。

**崩溃报告（本地记录 + 你决定要不要发）**：程序异常时会在本机生成一份**脱敏**报告（版本、系统、错误堆栈），自动剥离用户名、路径、Token、模型名和对话内容——**不上传任何东西**。你到 设置 →「崩溃报告」可以查看，决定发送时会打开一个预填好的 GitHub Issue，**由你检查后自己点提交**，不存在后台偷发。上次运行若被强制结束，下次启动会温和提示你一声（仅提示，不强制）。

**可选匿名失败统计（默认关闭）**：想帮忙改进但重视隐私？设置 →「匿名失败统计」可手动开启，它只在本机记录「哪一步失败过、几次」（固定步骤名 + 数字，如 `engine_start_fail: 2`），**不含路径、模型名、提问内容、硬件信息**，也**不自动上传**。你可以随时导出 JSON 自己发给我，或一键清空。不开启则和以前完全一样，什么都不记。

**联网搜索是唯一主动出网的开关**，且默认关闭。只有你打开开关、并且模型判断需要实时资料时才会发请求：

- **发往哪里**：`cn.bing.com` / `www.bing.com`（国内优先）或 `html.duckduckgo.com`，仅此三个搜索端点，失败时依次回退，不走任何自有服务器。
- **发什么**：只有模型生成的**搜索关键词**（如「RTX 4050 驱动版本」）。不会上传你的对话全文、附加文件内容、剪贴板或本地路径。
- **护栏**：执行搜索前会硬校验关键词，一旦包含本地路径、文件名或疑似复制的文档片段，直接拒绝、不发请求；系统提示词也明确禁止把文件/剪贴板内容写进搜索词。
- **搜索结果**：标题/摘要/链接由搜索引擎返回，在本地拼进对话上下文给你看，来源链接直接显示，可自行核对。关掉开关后完全不再出网。

所以「零遥测」指的是**没有隐蔽的数据上报**；联网搜索是你主动开启、可随时关闭、内容可预期的显式行为，两者不冲突。

遇到问题时：设置 → 数据管理 → **导出诊断包**，会在桌面生成 zip（只含日志和非敏感配置，不含 Token）。卸载时可选择一并清理应用数据。

---

## 反馈与支持

这是个人项目，没有客服和群，反馈走 GitHub：

- **遇到 Bug / 提需求**：[GitHub Issues](https://github.com/i713650HX/modellodge/issues)（已备好 Bug 报告 / 功能建议模板，按模板填能快很多）
- **回复更快的小技巧**：先到 设置 → 数据管理 →「导出诊断包」，把桌面生成的 zip 一起附上（只含日志和非敏感配置，不含 Token）
- **查版本**：设置 →「版本与更新」可手动检查，有新版本只提示不强制；也可直接看 [Releases](https://github.com/i713650HX/modellodge/releases)

---

## 文档

- [使用指南](GUIDE.md)
- [完整更新日志](CHANGELOG.md)
- [第三方组件致谢与引擎来源/校验值](THIRD_PARTY_NOTICES.md)
- [许可](LICENSE.rtf)

应用标识为 `com.modellodge.app`，为本项目的独立标识。
