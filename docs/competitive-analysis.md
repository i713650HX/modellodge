# ModelLodge 竞品功能差距分析

基于 2026-11-30 对 GitHub 上本地模型管理器品类的调研（strata-manager、hfdesk、omm、LlamaDeck、hf-cache-manager、tensorvillage、AIModelDB），逐项对照 ModelLodge 当前真实能力。**只按代码里确实有的功能判断**，不夸大、不遗漏。结论用于决定要不要补功能，不用于对外宣传。

## 总览

| 维度 | ModelLodge 现状 | 相对竞品的判断 |
| --- | --- | --- |
| 模型下载 | HF / ModelScope 搜索、断点续传（`.part`/`.seg` 多线程）、量化筛选、Gated Token | 与 hfdesk 同级，领先多数竞品 |
| 完整性校验 | 安装包 SHA256、模型文件 SHA256、下载后校验 | 与 hfdesk/omm 同级 |
| 显存适配 | 全品牌显卡识别、按实时空闲显存算 `-ngl`/上下文、OOM 阶梯重试 | 领先（omm/strata 是静态估算，我们是实时+自适应） |
| 真实加载验证 | 模型体检：逐级卸载层数实测生成，v2.5.4 加首字延迟 TTFT | 与 omm `omm verify` 同级 |
| 本地模型管理 | 磁盘管家：按盘分组、疑似重复、显存建议、移入回收站 | 领先多数竞品（仅 hf-cache-manager/tensorvillage 专做这块） |
| 多运行器共用 | 详情页显示本机绝对路径，提示 LM Studio 用路径导入不复制文件 | 部分——我们给路径+说明，omm 是自动 symlink，差一个自动化 |
| 推理引擎 | 内置 llama.cpp，CPU/Vulkan/可选 CUDA，多版本引擎 | 有；与 strata 多版本引擎管理同级 |
| 聊天与生产力 | 富文本 Markdown、联网搜索、文档解析、知识库 RAG、笔记、办公导出（Word/Excel/PDF） | 大幅领先——竞品几乎都只做模型管理或纯聊天 |
| API 后端 | OpenAI 兼容服务器 + token 鉴权 + 局域网聊天 | 领先——竞品里只有 Ollama 主打这个，但我们带 GUI |
| 隐私 | 默认离线、零隐蔽遥测、崩溃报告脱敏、可选统计默认关 | 领先（多数竞品无明确隐私承诺） |
| 在线基准排行榜 | **无**（只有本地 ngl-bench 脚本） | 落后 strata-manager |
| 包签名 / Ed25519 签名 | **无**（安装包无代码签名证书，模型无 Ed25519 签名校验） | 落后 omm（有 Ed25519） |
| 跨平台 | 仅 Windows x64 | 落后 LlamaDeck/omm/strata（跨平台） |

## 值得补的（按性价比排序）

1. **多运行器 symlink/hardlink 一键共用**（对标 omm）。我们现在只是"给路径让用户手动在 LM Studio 里 Add from file"，可以加一个按钮：为选中的模型一键在 Ollama/LM Studio 的模型目录建硬链接（同盘）或符号链接（跨盘），零复制。WorkBuddy 已有路径白名单和回收站基建，改起来风险可控。**这是唯一一个竞品有、我们没有、且用户能直接受益的点。**
2. **可选在线基准榜**（对标 strata）。但我们已有本地实测体检 + TTFT，在线榜单会引入出网和外部依赖，与"默认离线"定位冲突，建议只做"本地历史成绩对比"，不做联网榜。
3. **Ed25519 模型签名校验**。omm 用它防篡改，我们已有 SHA256 能防损坏但不能防恶意替换。不过来源都是 HF/ModelScope 官方仓库，SHA256 已够用，优先级低。

## 不建议追的

- **跨平台**：Electron 应用 Windows 打包链路已稳定，改装 macOS/Linux 要处理引擎二进制、签名、路径差异，投入产出比极低（用户是 Windows 单平台）。
- **闭源引擎绑定**（strata 绑 Strata、hfdesk 绑 Go）：我们走通用 GGUF + llama.cpp，兼容性反而更好。
- **CLI 优先**（omm）：用户明确拒绝纯 CLI 工具，我们保持图形界面优先。

## 一句话结论

ModelLodge 在"模型管理 + 生产力 + 隐私 + API 后端"这个组合上**没有直接对手**——竞品要么只做下载（hfdesk），要么只做缓存（hf-cache-manager），要么只做运行（Ollama/LM Studio），要么偏 CLI（omm）。唯一实质差距是"自动 symlink 多运行器共用"和"在线排行榜/签名校验"，前者值得补，后两者与定位冲突或优先级低。
