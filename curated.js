// Curated model catalog: hand-picked GGUFs with known-good quantizations and
// their HF / ModelScope repo ids. Gives users one-click recommendations by
// use case and VRAM budget instead of raw search. No curated list is authoritative
// forever — entries are suggestions, and the app still allows raw search.
//
// Each entry:
//   id, name, desc, tags[], paramsB, minVramGB, quant,
//   hf: { repo, file }, ms: { repo, file }  (ModelScope mirror)
const CATALOG = [
  // ---- General chat / everyday ----
  {
    id: 'qwen3-8b-q4km', name: 'Qwen3 8B Q4_K_M', desc: '中文最强日常对话，速度/质量平衡',
    tags: ['通用', '中文', '推荐'], paramsB: 8, minVramGB: 6, quant: 'Q4_K_M',
    hf: { repo: 'Qwen/Qwen3-8B-GGUF', file: 'Qwen3-8B-Q4_K_M.gguf' },
    ms: { repo: 'Qwen/Qwen3-8B-GGUF', file: 'Qwen3-8B-Q4_K_M.gguf' },
  },
  {
    id: 'qwen3-4b-q4km', name: 'Qwen3 4B Q4_K_M', desc: '小显存友好，6G 卡流畅',
    tags: ['通用', '中文', '小显存'], paramsB: 4, minVramGB: 4, quant: 'Q4_K_M',
    hf: { repo: 'Qwen/Qwen3-4B-GGUF', file: 'Qwen3-4B-Q4_K_M.gguf' },
    ms: { repo: 'Qwen/Qwen3-4B-GGUF', file: 'Qwen3-4B-Q4_K_M.gguf' },
  },
  {
    id: 'qwen3-14b-q4km', name: 'Qwen3 14B Q4_K_M', desc: '更强推理，需 12G+ 显存',
    tags: ['通用', '中文', '高质量'], paramsB: 14, minVramGB: 12, quant: 'Q4_K_M',
    hf: { repo: 'Qwen/Qwen3-14B-GGUF', file: 'Qwen3-14B-Q4_K_M.gguf' },
    ms: { repo: 'Qwen/Qwen3-14B-GGUF', file: 'Qwen3-14B-Q4_K_M.gguf' },
  },
  {
    id: 'llama-3.3-70b-q4km', name: 'Llama 3.3 70B Q4_K_M', desc: '顶级开源通用，需 40G+ 显存或大内存',
    tags: ['通用', '英文', '旗舰'], paramsB: 70, minVramGB: 40, quant: 'Q4_K_M',
    hf: { repo: 'bartowski/Llama-3.3-70B-Instruct-GGUF', file: 'Llama-3.3-70B-Instruct-Q4_K_M.gguf' },
    ms: { repo: 'bartowski/Llama-3.3-70B-Instruct-GGUF', file: 'Llama-3.3-70B-Instruct-Q4_K_M.gguf' },
  },
  // ---- Coding ----
  {
    id: 'qwen2.5-coder-7b-q4km', name: 'Qwen2.5 Coder 7B Q4_K_M', desc: '代码补全/解释，中文注释也行',
    tags: ['编程', '中文'], paramsB: 7, minVramGB: 6, quant: 'Q4_K_M',
    hf: { repo: 'Qwen/Qwen2.5-Coder-7B-Instruct-GGUF', file: 'qwen2.5-coder-7b-instruct-q4_k_m.gguf' },
    ms: { repo: 'Qwen/Qwen2.5-Coder-7B-Instruct-GGUF', file: 'qwen2.5-coder-7b-instruct-q4_k_m.gguf' },
  },
  // ---- Vision (needs mmproj) ----
  {
    id: 'qwen2.5-vl-7b-q4km', name: 'Qwen2.5 VL 7B Q4_K_M', desc: '看图/读图，需配套 mmproj 视觉投影',
    tags: ['视觉', '中文', '多模态'], paramsB: 7, minVramGB: 6, quant: 'Q4_K_M',
    hf: { repo: 'Qwen/Qwen2.5-VL-7B-Instruct-GGUF', file: 'qwen2.5-vl-7b-instruct-Q4_K_M.gguf' },
    ms: { repo: 'Qwen/Qwen2.5-VL-7B-Instruct-GGUF', file: 'qwen2.5-vl-7b-instruct-Q4_K_M.gguf' },
    mmproj: { hf: 'Qwen/Qwen2.5-VL-7B-Instruct-GGUF', file: 'mmproj-Qwen2.5-VL-7B-Instruct-f16.gguf' },
  },
  // ---- Embedding (for RAG) ----
  {
    id: 'nomic-embed-q4km', name: 'Nomic Embed Text Q4_K_M', desc: '本地向量模型，给知识库用',
    tags: ['向量', 'RAG'], paramsB: 0.3, minVramGB: 1, quant: 'Q4_K_M',
    hf: { repo: 'nomic-ai/nomic-embed-text-v1.5-GGUF', file: 'nomic-embed-text-v1.5.Q4_K_M.gguf' },
    ms: { repo: 'nomic-ai/nomic-embed-text-v1.5-GGUF', file: 'nomic-embed-text-v1.5.Q4_K_M.gguf' },
  },
];

const TAGS = ['全部', '推荐', '通用', '编程', '视觉', '向量', '小显存', '高质量'];

function catalog() {
  return { ok: true, models: CATALOG, tags: TAGS };
}

function filter(tag, vramGB) {
  let list = CATALOG;
  if (tag && tag !== '全部') list = list.filter((m) => m.tags.includes(tag));
  if (vramGB > 0) list = list.filter((m) => m.minVramGB <= vramGB + 2);
  return { ok: true, models: list, tags: TAGS };
}

module.exports = { catalog, filter, CATALOG };
