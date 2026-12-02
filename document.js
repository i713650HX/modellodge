// Local document-to-text conversion. All parsing happens on this machine;
// no file content ever leaves the app except into the local model prompt.
const fs = require('fs');
const path = require('path');

const MAX_DOC_BYTES = 25 * 1024 * 1024;
const MAX_DOC_CHARS = 32000;

const TEXT_EXTS = new Set([
  'txt', 'md', 'markdown', 'mdown', 'csv', 'tsv', 'json', 'jsonl', 'ndjson',
  'xml', 'yaml', 'yml', 'toml', 'ini', 'cfg', 'conf', 'env', 'log',
  'js', 'jsx', 'ts', 'tsx', 'mjs', 'cjs', 'py', 'rb', 'go', 'rs', 'java',
  'c', 'cpp', 'cc', 'h', 'hpp', 'cs', 'php', 'sh', 'bat', 'ps1', 'sql',
  'html', 'htm', 'css', 'scss', 'vue', 'svelte', 'gradle', 'dockerfile',
]);

function decodeXml(s) {
  return String(s)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

async function parsePdf(filePath) {
  const pdfParse = require('pdf-parse');
  const data = await pdfParse(fs.readFileSync(filePath));
  return data.text || '';
}

async function parseDocx(filePath) {
  const mammoth = require('mammoth');
  const result = await mammoth.extractRawText({ path: filePath });
  return result.value || '';
}

// Decode a text buffer using BOM first, then a UTF-8 validity check with a
// GB18030 fallback. Chinese Excel saves CSV/TSV as ANSI (GBK) or UTF-16LE by
// default; reading those as utf8 used to turn every character into U+FFFD.
function decodeTextBuffer(buf) {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return buf.slice(2).toString('utf16le');
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    // Node has no utf16be decoder: swap every byte pair, then decode as LE.
    const swapped = Buffer.from(buf.slice(2));
    for (let i = 0; i + 1 < swapped.length; i += 2) {
      const t = swapped[i]; swapped[i] = swapped[i + 1]; swapped[i + 1] = t;
    }
    return swapped.toString('utf16le');
  }
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return buf.slice(3).toString('utf8');
  }
  // Detect INVALID UTF-8 at the byte level, never by counting U+FFFD in the
  // decoded string: U+FFFD is itself a legal UTF-8 sequence (EF BF BD) and a
  // legitimate document may contain it. The old heuristic rewrote those to
  // "锟斤拷" whenever they exceeded 1%, corrupting valid UTF-8 files.
  let invalidUtf8 = false;
  if (typeof TextDecoder === 'function') {
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(buf);
    } catch (_) { invalidUtf8 = true; }
  } else {
    // Older Node without fatal TextDecoder: only fall back if no legal U+FFFD
    // sequence exists but replacement chars still appeared after decoding.
    const hasLegalReplacement = buf.includes(Buffer.from([0xef, 0xbf, 0xbd]));
    const asUtf8 = buf.toString('utf8');
    let bad = 0;
    for (let i = 0; i < asUtf8.length; i++) if (asUtf8.charCodeAt(i) === 0xfffd) bad++;
    invalidUtf8 = !hasLegalReplacement && asUtf8.length && bad / asUtf8.length > 0.01;
  }
  if (invalidUtf8) {
    try { return require('iconv-lite').decode(buf, 'gb18030'); } catch (_) { /* keep utf8 */ }
  }
  return buf.toString('utf8');
}

function parseSpreadsheet(filePath, ext) {
  if (ext === '.csv' || ext === '.tsv') {
    return { text: decodeTextBuffer(fs.readFileSync(filePath)), rowTruncated: false };
  }
  const XLSX = require('xlsx');
  const wb = XLSX.readFile(filePath, { cellDates: false });
  const parts = [];
  let rowTruncated = false;
  wb.SheetNames.forEach((name) => {
    const ws = wb.Sheets[name];
    if (!ws) return;
    const rows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '', blankrows: false });
    parts.push('【工作表：' + name + '】');
    const keep = rows.slice(0, 3000);
    if (rows.length > 3000) {
      rowTruncated = true;
      parts.push('（该表共 ' + rows.length + ' 行，仅附加前 3000 行，其余已省略）');
    }
    keep.forEach((row) => {
      parts.push(Array.from(row).map((v) => (v === null || v === undefined ? '' : String(v))).join('\t'));
    });
  });
  return { text: parts.join('\n'), rowTruncated };
}

function parsePptx(filePath) {
  const AdmZip = require('adm-zip');
  const zip = new AdmZip(filePath);
  const slides = zip.getEntries()
    .filter((e) => /^ppt\/slides\/slide\d+\.xml$/.test(e.entryName))
    .sort((a, b) => a.entryName.localeCompare(b.entryName, undefined, { numeric: true }));
  if (!slides.length) return '';
  const parts = [];
  slides.forEach((entry, i) => {
    const xml = entry.getData().toString('utf8');
    // DrawingML stores every visible text run inside <a:t>.
    // PowerPoint / Google Slides emit <a:t xml:space="preserve"> for text with
    // leading/trailing spaces. A literal <a:t> matcher returned zero runs for
    // those files, making PPTX look like a scanned image with no text.
    const texts = Array.from(xml.matchAll(/<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>/g)).map((m) => decodeXml(m[1]));
    if (texts.length) parts.push('【幻灯片 ' + (i + 1) + '】\n' + texts.join('\n'));
  });
  return parts.join('\n\n');
}

// Returns { ok, name, type, text, truncated } or { ok:false, error }.
async function parseDocument(filePath) {
  const name = path.basename(filePath || '');
  const ext = path.extname(filePath || '').toLowerCase();
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return { ok: false, error: '这不是一个文件' };
    if (st.size > MAX_DOC_BYTES) return { ok: false, error: '文件超过 25MB，请先拆分后再附加' };
    if (st.size === 0) return { ok: false, error: '文件是空的' };

    let text = '';
    let rowTruncated = false;
    if (ext === '.pdf') {
      text = await parsePdf(filePath);
    } else if (ext === '.docx') {
      text = await parseDocx(filePath);
    } else if (['.xlsx', '.xls', '.csv', '.tsv'].includes(ext)) {
      const sheet = parseSpreadsheet(filePath, ext);
      text = sheet.text;
      rowTruncated = !!sheet.rowTruncated;
    } else if (ext === '.pptx') {
      text = parsePptx(filePath);
    } else if (TEXT_EXTS.has(ext.slice(1))) {
      text = decodeTextBuffer(fs.readFileSync(filePath));
    } else {
      return { ok: false, error: '暂不支持 ' + (ext || '无扩展名') + '，请另存为 PDF / Word / Excel / PPT / 文本' };
    }

    text = String(text || '').trim();
    if (!text) return { ok: false, error: '没有从文件里提取到文字（扫描版 PDF 需要先 OCR）' };
    // truncated must be true for BOTH the char cap and the per-sheet row cap —
    // otherwise the UI claims "全文已附加" while the tail of a big table is gone.
    const charTruncated = text.length > MAX_DOC_CHARS;
    if (charTruncated) text = text.slice(0, MAX_DOC_CHARS);
    const truncated = charTruncated || rowTruncated;
    return { ok: true, name, type: ext.slice(1) || 'txt', text, truncated, rowTruncated, charTruncated };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
}

module.exports = { parseDocument, TEXT_EXTS, MAX_DOC_BYTES, MAX_DOC_CHARS };
