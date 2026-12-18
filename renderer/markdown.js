// Safe, dependency-free Markdown renderer for chat answers.
// Security rule: EVERY piece of model/user text is escaped before any HTML is
// assembled. Only our own tags are emitted; links are restricted to http(s).
(function (global) {
  'use strict';

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  // Inline: bold / italic / inline-code / link. All text is escaped first.
  function inline(text) {
    // Replace NUL up front so user text cannot forge our code placeholders.
    let s = esc(text).replace(/\u0000/g, '');
    // Inline code is masked with NUL-delimited placeholders BEFORE emphasis
    // passes, otherwise a `*` inside code (e.g. `a*b*c`) gets parsed as <em>.
    const codes = [];
    s = s.replace(/`([^`\n]+)`/g, (m, code) => {
      const idx = codes.push('<code class="md-code">' + code + '</code>') - 1;
      return '\u0000C' + idx + '\u0000';
    });
    // Links: only http(s); the URL has been escaped already. Mask the whole
    // anchor as a placeholder BEFORE emphasis passes - a `*` inside the label
    // or URL used to pair with a `*` elsewhere and mangle the anchor HTML.
    const links = [];
    s = s.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/gi, (m, label, url) => {
      const idx = links.push('<a class="md-link" href="' + url + '" target="_blank" rel="noopener noreferrer">' + label + '</a>') - 1;
      return '\u0000L' + idx + '\u0000';
    });
    // Any non-http(s) link target: drop the scheme entirely so dangerous
    // strings like javascript: never survive even as visible text.
    s = s.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (m, label, url) => label);
    // Clean LaTeX-style escapes left by some models in prose. Code spans are
    // still \u0000Cn placeholders here and fenced blocks never enter inline(),
    // so literal escapes inside code stay untouched.
    // \$...\$ usually means a math-ish span: keep `to` as text there
    // (1.2\$to\$ DDR2 -> 1.2$to$ DDR2); a standalone \to becomes an arrow.
    s = s.replace(/\\\$([^\\\n]*?)\\\$/g, (m, body) => '$' + body.replace(/\\to\b/g, 'to') + '$')
      .replace(/\\\$/g, '$')
      .replace(/\\(?:rightarrow|Rightarrow|longrightarrow)\b/g, '→')
      .replace(/\\to\b/g, '→');
    s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
    // Upgrade web citations [s1][s12] -> compact clickable superscript chips
    // BEFORE restoring links. Previously cite replacement ran after link
    // restore, so a URL containing "[s1]" (e.g. a wiki path) had a <sup>
    // injected into its href, breaking the link. Links are held as \u0000Ln
    // placeholders at this point, so only prose citations are touched.
    // Code spans are still \u0000Cn placeholders, so a literal "[s1]" inside
    // backticks stays untouched. The authoritative raw text still holds
    // "[sN]" for copy/export (dataset.raw).
    // 2026-12-18: models emit BOTH `[s3]` and `[s4, s11]` (one bracket, several
    // ids) and bare numeric `[1]` `[2][3]` citations. The old rule only matched
    // a single `sN`, so grouped/plain citations rendered as literal "[s4, s11]"
    // and "[1]" text. Expand each id into its own chip; a missing source row
    // simply makes the chip inert (the click handler no-ops), never breaks text.
    s = s.replace(/\[((?:s?\d{1,3}\s*,\s*)*s?\d{1,3})\]/gi, (m, group) => {
      const ids = String(group).split(',').map((x) => x.trim()).filter(Boolean);
      return ids.map((raw) => {
        const id = /^s\d/i.test(raw) ? raw.toLowerCase() : 's' + raw;
        const num = id.replace(/^s/i, '');
        return '<sup class="md-cite" data-cite="' + id + '" title="查看参考来源">' + num + '</sup>';
      }).join('');
    });
    s = s.replace(/\u0000L(\d+)\u0000/g, (m, n) => links[Number(n)] || '');
    s = s.replace(/\u0000C(\d+)\u0000/g, (m, n) => codes[Number(n)] || '');
    return s;
  }

  function isTableSep(line) {
    return /^\s*\|?[\s:\-|]+\|[\s:\-|]*$/.test(line) && /-/.test(line);
  }

  function splitTableRow(line) {
    let s = line.trim();
    if (s.startsWith('|')) s = s.slice(1);
    if (s.endsWith('|')) s = s.slice(0, -1);
    return s.split('|').map((c) => c.trim());
  }

  function render(md) {
    const lines = String(md == null ? '' : md).replace(/\r\n?/g, '\n').split('\n');
    const out = [];
    let i = 0;
    let para = [];
    const flushPara = () => {
      if (para.length) { out.push('<p>' + inline(para.join(' ')) + '</p>'); para = []; }
    };

    while (i < lines.length) {
      const line = lines[i];
      const t = line.trim();

      // Fenced code block
      if (/^```/.test(t)) {
        flushPara();
        const lang = t.slice(3).trim();
        const buf = [];
        i++;
        while (i < lines.length && !/^```/.test(lines[i].trim())) { buf.push(lines[i]); i++; }
        i++; // closing fence
        out.push('<pre class="md-pre"><code' + (lang ? ' class="language-' + esc(lang) + '"' : '') + '>' + esc(buf.join('\n')) + '</code></pre>');
        continue;
      }

      // GFM table: header row followed by separator row
      if (t.includes('|') && i + 1 < lines.length && isTableSep(lines[i + 1])) {
        flushPara();
        const header = splitTableRow(t);
        i += 2; // skip header + separator
        const body = [];
        // Accept both `| a | b |` and `a | b` (no leading pipe) — models often
        // omit the leading pipe on data rows, which used to silently drop them.
        while (i < lines.length && lines[i].trim().includes('|') && !isTableSep(lines[i])) {
          body.push(splitTableRow(lines[i]));
          i++;
        }
        const cols = header.length;
        const thead = '<thead><tr>' + header.map((c) => '<th>' + inline(c) + '</th>').join('') + '</tr></thead>';
        const tbody = '<tbody>' + body.map((row) =>
          '<tr>' + Array.from({ length: cols }, (_, k) => '<td>' + inline(row[k] || '') + '</td>').join('') + '</tr>'
        ).join('') + '</tbody>';
        out.push('<div class="md-table-wrap"><table class="md-table">' + thead + tbody + '</table></div>');
        continue;
      }

      // Heading
      const h = /^(#{1,6})\s+(.*)$/.exec(t);
      if (h) { flushPara(); const n = h[1].length; out.push('<h' + n + ' class="md-h">' + inline(h[2]) + '</h' + n + '>'); i++; continue; }

      // Horizontal rule
      if (/^(\*\*\*|---|___)\s*$/.test(t)) { flushPara(); out.push('<hr class="md-hr"/>'); i++; continue; }

      // Blockquote
      if (/^>\s?/.test(t)) { flushPara(); out.push('<blockquote class="md-quote">' + inline(t.replace(/^>\s?/, '')) + '</blockquote>'); i++; continue; }

      // 2026-12-18: models sometimes emit a bare list marker with no body
      // ("2." or "2. " on its own line) which rendered as an empty <li> or as
      // a stray "<p>2.</p>". Match on the RAW line (trim() used to eat the
      // trailing space that identifies an item), skip empty items, and drop
      // a bare marker line entirely. Only emit the list when it has content.
      // Unordered list
      if (/^[-*+](?:\s+|$)/.test(t)) {
        flushPara();
        const items = [];
        while (i < lines.length && /^[-*+](?:\s+|$)/.test(lines[i].trim())) {
          const body = lines[i].trim().replace(/^[-*+]\s*/, '').trim();
          if (body) items.push(inline(body));
          i++;
        }
        if (items.length) out.push('<ul class="md-list">' + items.map((x) => '<li>' + x + '</li>').join('') + '</ul>');
        continue;
      }

      // Ordered list
      if (/^\d+[.)](?:\s+|$)/.test(t)) {
        flushPara();
        const items = [];
        while (i < lines.length && /^\d+[.)](?:\s+|$)/.test(lines[i].trim())) {
          const body = lines[i].trim().replace(/^\d+[.)]\s*/, '').trim();
          if (body) items.push(inline(body));
          i++;
        }
        if (items.length) out.push('<ol class="md-list">' + items.map((x) => '<li>' + x + '</li>').join('') + '</ol>');
        continue;
      }

      if (!t) { flushPara(); i++; continue; }
      para.push(t);
      i++;
    }
    flushPara();
    return out.join('\n');
  }

  global.Markdown = { render, esc, inline };
})(window);
