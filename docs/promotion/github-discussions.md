# GitHub Discussions starter pack

Discussions are now enabled on `i713650HX/modellodge`. Create three categories first:

- `Q&A` — installation, VRAM, CUDA, model loading
- `Show and tell` — setups, workflows, integrations
- `Ideas` — feature requests

Then create one pinned discussion using the draft below.

---

## Pinned discussion draft

**Title:** Start here: install, verify, and pick the right VRAM profile

**Category:** Q&A (pin it)

**Body:**

Welcome. ModelLodge is a Windows desktop manager for local GGUF models: it downloads from Hugging Face / ModelScope, keeps files grouped by disk, picks a quantization that fits your VRAM, runs chat locally, and can expose the loaded model as an OpenAI-compatible API for Cherry Studio, Continue, or Cursor.

Before posting a question, please check these three things.

### 1. Install and verify

Download `ModelLodge-Setup-2.5.4.exe` from the Releases page. It is an unsigned personal build, so Windows SmartScreen will say "unknown publisher". That is expected. Check the SHA256 first:

| File | Size | SHA256 |
| --- | --- | --- |
| `ModelLodge-Setup-2.5.4.exe` | 98,233,476 | `94c732ecf464e4b37ef138a44fdbd5096fcba4eed14782efef2a9809bf6deb06` |
| `ModelLodge-CUDA12-Component.zip` | 747,577,064 | `ca38e8228327798949eb71711fa9b739a14c4334d8ac7aa0e906165f597444b1` |

If the hash matches, click "More info" → "Run anyway" in SmartScreen.

### 2. Pick the right GPU profile

ModelLodge calculates context length and `-ngl` from free VRAM, then retries with lower layers if the model does not fit. You can also set layers manually: 0 / 25 / 50 / 75 / 99. Choosing 0 really passes `-ngl 0`.

NVIDIA users can import the optional CUDA component package (driver 525+, preferably 570+). Without it, Vulkan or CPU still works. CUDA and Vulkan DLLs are isolated from LM Studio so the two do not mix.

### 3. Use the API or local tools

Settings → Network → API server. It listens on `127.0.0.1:1234` by default with a random bearer token. Cherry Studio / Continue / Cursor can use it as an OpenAI-compatible endpoint. LAN mode is opt-in.

The built-in tools (document parsing, computer control, web search) all ask before acting. Web search is off by default and only sends model-generated keywords, never your conversation or files.

### Where to ask what

- Bugs: open an Issue with the diagnostic package from Settings → Data management.
- Questions: post in Q&A.
- Show your setup: post in Show and tell.
- Requests: post in Ideas.

Please do not paste tokens or personal file paths. The crash report is already sanitized locally; you still decide whether to send it.

---

## "Show and tell" template

**Title:** My setup: <GPU> + <model> + <what you built>

**Body:**

- Hardware: GPU / VRAM / driver version
- Model: exact GGUF filename and quantization
- Layers and context used:
- What I used it for:
- One thing that surprised me:
- Screenshot or short clip:

---

## "Q&A" reply style

Answer with the exact setting, not "try reinstalling". Useful examples:

- "On 6 GB VRAM use Q4_K_M, 2048 context, 20 layers. Higher layers OOM on my 4050."
- "Qwen3 first-token delay was 1966 ms because thinking was on. Turn off 深度思考 / `chat_template_kwargs.enable_thinking` for chat."

Link back to the repo only when it actually helps the answer.
