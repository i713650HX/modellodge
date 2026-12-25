# ModelLodge

[![Version](https://img.shields.io/badge/version-2.7.1-3370ff)](https://github.com/i713650HX/modellodge/releases/tag/v2.7.1) [![License](https://img.shields.io/badge/license-MIT-2ea44f)](LICENSE) [![Platform](https://img.shields.io/badge/platform-Windows%20x64-0078D6)](https://github.com/i713650HX/modellodge/releases)

English | [简体中文](README.md)

> The only official repo is [github.com/i713650HX/modellodge](https://github.com/i713650HX/modellodge). Installers come only from [Releases](https://github.com/i713650HX/modellodge/releases) — two files, check their SHA256 below. Anything with the same name elsewhere is unrelated.

**Download a local model and start chatting — no quantization guesswork, no manual offload-layer math. If your VRAM is tight, it figures it out by trying.**

<p align="center"><img src="docs/demo.gif" width="860" alt="ModelLodge demo"></p>

## Sound familiar?

You want to run a model on your own machine. No cloud, no uploads, no subscription.

Then step one stops you cold: the download page is a wall of Q4 / Q5 / Q6 / Q8 builds, each with a size in GB. Pick one too big and you get "CUDA out of memory". Pick one too small and the answers are useless. So you go hunting for `-ngl` values and context sizes, copy a pile of flags from a forum, and do it all over again for the next model.

No matter what GPU you have, you end up in the same loop — the only difference is how big the model is when it blows up. ModelLodge exists to skip that step.

## How it saves you the trouble

Pick a GGUF from the built-in library, click Load. It looks at **actually free VRAM right now** (not the number printed on the box), then computes a context length and how many layers to offload to the GPU.

If that fails, it backs off on its own — 99 layers, 75, 50, 35, 20, 8, then halves the context and finally falls back to CPU. You don't have to watch or tune any of it; the status bar tells you where it landed. **One click, no guessing.**

Want more speed on an NVIDIA card? Grab the optional CUDA component (713 MB) from Settings, import it, restart, and CUDA takes priority from then on. Skip it and you get Vulkan from the main package — works fine, just slower. AMD / Intel GPUs don't need anything; Vulkan is already there.

Switch models often? There's a "Model Checkup" in the sidebar: it runs a few short inferences to find the best layer count and context size for that model on your machine, then saves the result. Next time you load the same model, it applies directly.

That's the whole idea — **download, pick a model, chat**. VRAM headaches are handled for you.

## What else comes with it

Once it's running, these are bundled — no extra software to install:

- **Read your documents**: drop in PDF / Word / Excel / PPT and ask about them. Nothing leaves your machine
- **Web search** (off by default): flip the switch when you need current info. The model searches on its own and attaches source links you can click to verify. Only the search query goes out — your chat and files do not
- **Use it as an API backend**: point Cherry Studio / Continue / Cursor at your local model, with optional auto-routing by question complexity
- **Office output**: export chat content to Word / Excel / PDF
- **Skills & scheduled tasks**: save prompts as one-click buttons; set reminders or recurring chats

There's more detail in the [User Guide](GUIDE.md).

## Want to check it's on the level

Three things you can verify yourself:

1. **Zero telemetry**: Settings → Data → "Export diagnostics" gives you a zip. Open it and see for yourself
2. **Search is opt-in**: the switch starts OFF. Until you click it, not a byte goes out
3. **Source is public**: open source; everything in [Releases](https://github.com/i713650HX/modellodge/releases) can be inspected

If it crashes, a redacted report is written locally (paths, tokens and chat content stripped). Whether to send it is up to you — it opens a pre-filled GitHub Issue for you to review before submitting. Nothing is sent in the background.

## Download

| File | Size (bytes) | SHA256 |
| --- | --- | --- |
| `ModelLodge-Setup-2.7.1.exe` | 98,325,151 | `f18f30fa777234aee3834f5f216d170b120d7b13329756a5445bd248a7c9c803` |
| `ModelLodge-CUDA12-Component.zip` | 747,577,064 | `ca38e8228327798949eb71711fa9b739a14c4334d8ac7aa0e906165f597444b1` |

The main installer is all you need. The CUDA pack is optional and only worth it on NVIDIA drivers 525+.

Verify:

```powershell
Get-FileHash "ModelLodge-Setup-2.7.1.exe" -Algorithm SHA256
```

Expected: `f18f30fa777234aee3834f5f216d170b120d7b13329756a5445bd248a7c9c803`. If it doesn't match, don't install — the file is corrupt or has been tampered with.

Both files are on the [same Release page](https://github.com/i713650HX/modellodge/releases/tag/v2.7.1).

**Windows says "Unknown publisher"?** This is a solo project with no code-signing certificate (a few hundred to a few thousand dollars a year — not worth it at this stage), so SmartScreen will warn you. If the SHA256 matches, it's not malware: click "More info" → "Run anyway". If Defender blocks it outright, allow it under "Windows Security → Virus & threat protection → Protection history".

## Feedback

Something clunky, broken, or just weird? Open an issue or start a discussion — complaints, bug reports and "this makes no sense" are all welcome. No star-chasing, no mailing list, just say it.

## Docs

- [User Guide](GUIDE.md)
- [Full Changelog](CHANGELOG.md)
- [Third-party Notices](THIRD_PARTY_NOTICES.md)

App ID `com.modellodge.app` — a distinct identifier, unrelated to any other software with a similar name.
