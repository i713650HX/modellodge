// Keep an OpenAI-style message list inside the model's context window.
// llama.cpp rejects a request outright when prompt tokens >= n_ctx, so the
// main process trims old turns before sending instead of surfacing HTTP 400.
// Estimation is deliberately conservative for Chinese text; under-filling is
// safe, over-filling causes a 400.

function estimateTokens(value) {
  if (Array.isArray(value)) {
    return value.reduce((n, part) => n + (
      part && part.type === 'image_url' ? 512 : estimateTokens(part && part.text)
    ), 0);
  }
  const s = String(value == null ? '' : value);
  const cjk = (s.match(/[\u3400-\u9fff\u3000-\u303f\uff00-\uffef]/g) || []).length;
  const other = s.length - cjk;
  return Math.ceil(cjk * 1.15 + other / 3.6) + 4;
}

// Keep the tail of an oversized single message: the actual question is almost
// always at the end. A prefix only (old behaviour) kept the boilerplate and
// dropped the user's request, which produced 400s or nonsensical answers.
function clipContent(value, budget) {
  if (Array.isArray(value)) {
    const isImg = (p) => !!(p && p.type === 'image_url');
    const allImages = value.filter(isImg);
    // Images cost a fixed 512 tokens each (see estimateTokens). The old code
    // trimmed text against the FULL budget and kept every image, so six images
    // plus "trimmed" text still overflowed n_ctx and the engine returned 400.
    // Drop images from the FRONT until the rest fits — the question image is
    // normally the last one attached.
    let keepImages = allImages.length;
    while (keepImages > 0 && keepImages * 512 + 64 > budget) keepImages--;
    const dropBefore = allImages.length - keepImages;
    const texts = value.filter((p) => !isImg(p));
    const textTokens = texts.reduce((n, p) => n + estimateTokens(p && p.text), 0);
    const textBudget = Math.max(64, budget - keepImages * 512);
    let seenImg = 0;
    const out = [];
    for (const part of value) {
      if (isImg(part)) {
        if (seenImg++ < dropBefore) continue;
        out.push(part);
        continue;
      }
      const text = String((part && part.text) || '');
      const share = textTokens > 0
        ? Math.max(64, Math.floor(textBudget * estimateTokens(text) / textTokens))
        : textBudget;
      out.push({ ...part, text: estimateTokens(text) > share ? clipContent(text, share) : text });
    }
    // Proportional clipping is approximate; shave text until the whole
    // multimodal message genuinely fits the requested budget.
    for (let guard = 0; guard < 5 && estimateTokens(out) > budget; guard++) {
      for (const part of out) {
        if (part && !isImg(part) && part.text) {
          const s = String(part.text);
          part.text = '（已裁剪）\n' + s.slice(-Math.max(20, Math.floor(s.length / 2)));
        }
      }
    }
    return out;
  }
  const s = String(value == null ? '' : value);
  const tokens = estimateTokens(s);
  if (tokens <= budget) return s;
  const keepChars = Math.max(80, Math.floor(s.length * Math.max(0.05, budget / tokens) * 0.75));
  return '（前文过长，已保留末尾）\n' + s.slice(-keepChars);
}

function fitMessages(messages, ctx, opts) {
  const list = Array.isArray(messages) ? messages.map((m) => Object.assign({}, m || {})) : [];
  const nctx = Math.max(512, Number(ctx) || 2048);
  const reserve = Math.min(768, Math.max(256, Math.floor(nctx * 0.2)));
  const budget = Math.max(256, nctx - reserve - (Number(opts && opts.extraTokens) || 0));

  const systems = [];
  const rest = [];
  for (const m of list) (m.role === 'system' ? systems : rest).push(m);

  const sysFull = systems.map((m) => String(m.content || '')).join('\n\n');
  const maxSysTokens = Math.floor(budget * 0.55);
  let sysOut = sysFull;
  let trimmed = 0;
  if (sysFull && estimateTokens(sysFull) > maxSysTokens) {
    const ratio = maxSysTokens / estimateTokens(sysFull);
    const maxChars = Math.max(200, Math.floor(sysFull.length * ratio));
    sysOut = sysFull.slice(0, maxChars) + '\n（系统上下文过长，已截断）';
    trimmed++;
  }

  const out = sysOut ? [{ role: 'system', content: sysOut }] : [];
  const sysTokens = sysOut ? estimateTokens(sysOut) : 0;
  const remain = Math.max(128, budget - sysTokens);
  const kept = [];
  let keptTokens = 0;
  for (let i = rest.length - 1; i >= 0; i--) {
    const m = rest[i];
    let content = m.content;
    let t = estimateTokens(content);
    if (keptTokens + t > remain) {
      if (!kept.length) {
        // One huge message (pasted document / long attachment): clip it in
        // place instead of letting it overflow the whole context window.
        content = clipContent(content, Math.max(64, remain - 24));
        t = estimateTokens(content);
        trimmed++;
      } else {
        trimmed += i + 1;
        break;
      }
    }
    kept.unshift({ ...m, content });
    keptTokens += t;
  }
  out.push.apply(out, kept);

  return {
    messages: out,
    trimmed,
    promptTokens: keptTokens + sysTokens,
    budget,
    ctx: nctx,
  };
}

module.exports = { estimateTokens, fitMessages };
