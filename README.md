# ModelLodge

[![Version](https://img.shields.io/badge/version-2.7.1-3370ff)](https://github.com/i713650HX/modellodge/releases/tag/v2.7.1) [![License](https://img.shields.io/badge/license-MIT-2ea44f)](LICENSE) [![Platform](https://img.shields.io/badge/platform-Windows%20x64-0078D6)](https://github.com/i713650HX/modellodge/releases)

简体中文 | [English](README.en.md)

> 唯一官方仓库是 [github.com/i713650HX/modellodge](https://github.com/i713650HX/modellodge)。安装包只认这里 [Releases](https://github.com/i713650HX/modellodge/releases) 的两个文件，下载完按下面的 SHA256 对一遍。别的地方搜到的同名项目跟这个没关系。

**本地模型下载完就能聊——不用研究量化版本，不用手算卸载层数，显存够不够它自己试。**

<p align="center"><img src="docs/demo.gif" width="860" alt="ModelLodge 功能演示"></p>

## 你大概就是这种情况

想在本机跑个模型，不联网、不上传、不花钱。

然后第一步就卡住了：下载页面满屏 Q4、Q5、Q6、Q8 量化版本，每个后面标着几 GB。选大了加载就爆显存，选小了回答又笨得没法看。好不容易挑一个下来，加载——"CUDA out of memory"。于是开始搜「-ngl 该设多少」「context 开多大」，抄一堆参数，换个模型又得重来一遍。

不管你显卡什么档次，这套折腾都躲不掉，区别只是翻车的模型大一点小一点。ModelLodge 就是为了把这步跳过去。

## 它是怎么让你少折腾的

从模型库里挑一个 GGUF，点加载。它先看**当前实际空闲的显存**（不是标称容量，是这会儿真还剩多少），再自动算上下文长度和 GPU 卸载层数。

跑不起来怎么办？它自己往下降——99 层、75、50、35、20、8，还不够就把上下文折半，最后回落到 CPU。你不用管中间发生了什么，状态栏会告诉它最后落在哪一档。**一次成功，不用你猜参数。**

N 卡想要更快？设置里下载一个 CUDA 组件包（713MB，可选），导入、重启，之后自动优先走 CUDA。不装就走主包自带的 Vulkan，也能用，就是慢点。AMD / Intel 显卡不用管这个，Vulkan 本来就在。

模型换得多的话，侧栏有个「模型体检」：自动跑几轮短推理，测出这个模型在你这台机器上最合适的层数和上下文，存下来。下次加载同一个模型直接套用。

就这么点事——**下载、选模型、聊**。显存那些破事它自己兜。

## 顺手能干的事

跑起来之后，这些是附带的，不用再装别的软件：

- **读文档**：PDF / Word / Excel / PPT 拖进去直接问，内容不出本机
- **联网查资料**（默认关）：需要实时信息时打开开关，模型自己去搜，答案下面挂着来源链接能点开核对。只发搜索关键词出去，对话和文件不上传
- **当 API 后端用**：Cherry Studio / Continue / Cursor 这些填个地址就能调你本机的模型，还能按问题复杂度自动分流到不同模型
- **办公产出**：对话里的内容导成 Word / Excel / PDF
- **技能 / 计划任务**：常用的提示词存成一键按钮；定时提醒、定时跑对话也能做

细讲又成一长串了，[使用指南](GUIDE.md) 里有。

## 想先看看它靠不靠谱

三件事可以自己验：

1. **零遥测**：设置 → 数据管理 →「导出诊断包」，生成的 zip 自己翻，看有没有不想要的东西
2. **联网可控**：搜索开关默认就是关的，不点它一个字节都不往外发
3. **源码公开**：开源项目，[Releases](https://github.com/i713650HX/modellodge/releases) 里的东西都能查

崩溃了会在本机写一份脱敏报告（剥掉路径、Token、对话内容），要不要发由你——它会开一个预填好的 GitHub Issue 让你自己检查后点提交，没有后台偷发这回事。

## 下载

| 文件 | 大小（字节） | SHA256 |
| --- | --- | --- |
| `ModelLodge-Setup-2.7.1.exe` | 98,325,151 | `f18f30fa777234aee3834f5f216d170b120d7b13329756a5445bd248a7c9c803` |
| `ModelLodge-CUDA12-Component.zip` | 747,577,064 | `ca38e8228327798949eb71711fa9b739a14c4334d8ac7aa0e906165f597444b1` |

主程序装着就能用；CUDA 包可选，N 卡驱动 525+ 才值得下。

校验：

```powershell
Get-FileHash "ModelLodge-Setup-2.7.1.exe" -Algorithm SHA256
```

预期 `f18f30fa777234aee3834f5f216d170b120d7b13329756a5445bd248a7c9c803`。对不上就别装，文件坏了或者被人动过。

两个文件都在[同一个 Release 页](https://github.com/i713650HX/modellodge/releases/tag/v2.7.1)。

**Windows 弹"未知发布者"怎么办？** 个人开发，没买代码签名证书（一年几百到几千，这阶段先不花），所以 SmartScreen 会吓唬你一下。SHA256 对上了就不是病毒，点「更多信息」→「仍要运行」。要是被 Defender 直接拦了，去「Windows 安全中心 → 病毒和威胁防护 → 保护历史记录」里放行。

## 欢迎吐槽

请大家多喷喷。难用、卡顿、看不懂、想骂人，都去 [Issues](https://github.com/i713650HX/modellodge/issues) 或 [Discussions](https://github.com/i713650HX/modellodge/discussions) 说一声。带截图最好，说不清也没关系，我看到会一条条回。

## 文档

- [使用指南](GUIDE.md)
- [完整更新日志](CHANGELOG.md)
- [第三方组件致谢](THIRD_PARTY_NOTICES.md)

应用标识 `com.modellodge.app`，独立标识，跟别的同名软件不是一回事。
