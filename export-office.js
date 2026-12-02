// Office export for chat answers. Uses only dependencies already bundled in
// the app (adm-zip, xlsx) plus Electron's own printToPDF — no new packages.
'use strict';

const fs = require('fs');
const AdmZip = require('adm-zip');
const XLSX = require('xlsx');

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

// ---- Minimal DOCX (OOXML) writer -------------------------------------------
// Turns a markdown-ish string into paragraphs + simple pipe tables. The local
// model outputs plain markdown; we map the common bits into real Word blocks.
function mdToDocBlocks(md) {
  const lines = String(md || '').replace(/\r\n?/g, '\n').split('\n');
  const blocks = [];
  let para = [];
  const flush = () => { if (para.length) { blocks.push({ type: 'p', text: para.join(' ') }); para = []; } };
  let inCode = false;
  let codeLines = [];
  const flushCode = () => {
    if (codeLines.length) blocks.push({ type: 'code', text: codeLines.join('\n') });
    codeLines = [];
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const t = line.trim();

    // Fenced code: keep every line verbatim. Without this state, "# comment"
    // inside Python became a Word heading and indentation/collapsed lines were
    // lost — the exported answer no longer matched what the model wrote.
    if (/^```/.test(t)) {
      if (inCode) { flushCode(); inCode = false; }
      else { flush(); inCode = true; }
      continue;
    }
    if (inCode) { codeLines.push(line); continue; }

    if (!t) { flush(); continue; }

    // Pipe table: collect consecutive rows starting with |.
    if (/^\|.*\|$/.test(t)) {
      flush();
      const rows = [];
      while (i < lines.length && /^\|.*\|$/.test(lines[i].trim())) {
        const cells = lines[i].trim().slice(1, -1).split('|').map((c) => c.trim());
        // Skip the markdown separator row (---|---).
        if (!cells.every((c) => /^:?-{2,}:?$/.test(c))) rows.push(cells);
        i++;
      }
      i--;
      if (rows.length) blocks.push({ type: 'table', rows });
      continue;
    }

    const h = /^(#{1,4})\s+(.*)$/.exec(t);
    if (h) { flush(); blocks.push({ type: 'h', level: Math.min(h[1].length, 4), text: h[2] }); continue; }
    const bullet = /^[-*+]\s+(.*)$/.exec(t) || /^\d+[.)]\s+(.*)$/.exec(t);
    if (bullet) { flush(); blocks.push({ type: 'li', text: bullet[1] }); continue; }
    para.push(t.replace(/\*\*/g, '').replace(/`/g, ''));
  }
  if (inCode) flushCode(); // tolerate an unclosed fence at EOF
  flush();
  return blocks;
}

function docParagraph(text, style) {
  const pPr = style ? '<w:pPr><w:pStyle w:val="' + style + '"/></w:pPr>' : '';
  return '<w:p>' + pPr + '<w:r><w:t xml:space="preserve">' + esc(text) + '</w:t></w:r></w:p>';
}

function docTable(rows) {
  const cols = Math.max.apply(null, rows.map((r) => r.length));
  const grid = '<w:tblGrid>' + Array.from({ length: cols }, () => '<w:gridCol w:w="2400"/>').join('') + '</w:tblGrid>';
  const body = rows.map((row, ri) => {
    const cells = Array.from({ length: cols }, (_, ci) => {
      const val = row[ci] || '';
      const shade = ri === 0 ? '<w:shd w:val="clear" w:fill="EEF2F7"/>' : '';
      return '<w:tc><w:tcPr>' + shade + '<w:tcW w:w="2400" w:type="dxa"/></w:tcPr>'
        + docParagraph(val) + '</w:tc>';
    }).join('');
    return '<w:tr>' + cells + '</w:tr>';
  }).join('');
  return '<w:tbl>' + grid + body + '</w:tbl>';
}

function buildDocumentXml(title, blocks) {
  const inner = blocks.map((b) => {
    if (b.type === 'table') return docTable(b.rows);
    if (b.type === 'h') return docParagraph(b.text, 'Heading' + b.level);
    if (b.type === 'code') {
      // One paragraph per source line: <w:br/> preserves line breaks and
      // leading spaces (xml:space="preserve" keeps indentation intact).
      const runs = String(b.text || '').split('\n').map((line, idx) =>
        (idx ? '<w:r><w:br/></w:r>' : '') +
        '<w:r><w:t xml:space="preserve">' + esc(line) + '</w:t></w:r>'
      ).join('');
      return '<w:p><w:pPr><w:ind w:left="360"/></w:pPr>' + runs + '</w:p>';
    }
    if (b.type === 'li') return '<w:p><w:pPr><w:ind w:left="360"/></w:pPr><w:r><w:t xml:space="preserve">• ' + esc(b.text) + '</w:t></w:r></w:p>';
    return docParagraph(b.text);
  }).join('');
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
    + '<w:body>' + docParagraph(title, 'Title') + inner
    + '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/>'
    + '<w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134"/></w:sectPr>'
    + '</w:body></w:document>';
}

function exportDocx(filePath, title, markdown) {
  const blocks = mdToDocBlocks(markdown);
  const zip = new AdmZip();
  zip.addFile('[Content_Types].xml', Buffer.from(
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
    + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
    + '<Default Extension="xml" ContentType="application/xml"/>'
    + '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
    + '</Types>', 'utf8'));
  zip.addFile('_rels/.rels', Buffer.from(
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>'
    + '</Relationships>', 'utf8'));
  zip.addFile('word/document.xml', Buffer.from(buildDocumentXml(title, blocks), 'utf8'));
  zip.writeZip(filePath);
  return { ok: true, path: filePath, blocks: blocks.length };
}

// ---- XLSX ------------------------------------------------------------------
// Export chat as a 2-column sheet; if the answer contains pipe tables, put
// each one on its own sheet so numeric results stay usable in Excel.
// Excel sheet names cannot contain \ / ? * [ ] : and are capped at 31 chars.
function safeSheetName(name, fallback) {
  // A trailing apostrophe is rejected by Excel as well -> strip it, otherwise
  // the exported workbook opens with a 'repair' prompt.
  const cleaned = String(name || '').replace(/[\\/?*\[\]:]/g, '_').replace(/'+$/, '').trim();
  return cleaned.slice(0, 31) || fallback || 'Sheet';
}

function exportXlsx(filePath, title, markdown) {
  const md = String(markdown || '');
  const wb = XLSX.utils.book_new();

  const lines = md.replace(/\r\n?/g, '\n').split('\n');
  const rows = [['角色', '内容']];
  let role = 'AI';
  const buf = [];
  const flush = () => { if (buf.length) { rows.push([role, buf.join('\n')]); buf.length = 0; } };
  for (const line of lines) {
    const t = line.trim();
    const m = /^##\s*(.+)$/.exec(t);
    if (m) { flush(); role = m[1]; continue; }
    buf.push(line);
  }
  flush();
  const sheet = XLSX.utils.aoa_to_sheet(rows.length > 1 ? rows : [['内容'], [md]]);
  sheet['!cols'] = [{ wch: 12 }, { wch: 90 }];
  XLSX.utils.book_append_sheet(wb, sheet, safeSheetName(title, '对话'));

  // Extract markdown pipe tables into separate sheets.
  let tableIdx = 0;
  const tableRe = /((?:^\|.*\|\s*$\n?)+)/gm;
  let tm;
  while ((tm = tableRe.exec(md))) {
    const trows = tm[1].trim().split('\n')
      .map((l) => l.trim().slice(1, -1).split('|').map((c) => c.trim()))
      .filter((c) => !c.every((x) => /^:?-{2,}:?$/.test(x)));
    if (!trows.length) continue;
    tableIdx++;
    const ws = XLSX.utils.aoa_to_sheet(trows);
    ws['!cols'] = Array.from({ length: Math.max.apply(null, trows.map((r) => r.length)) }, () => ({ wch: 22 }));
    // Ensure unique sheet names (SheetJS throws on duplicates).
    let sn = safeSheetName('表格' + tableIdx, '表格');
    while (wb.SheetNames.includes(sn)) sn = safeSheetName(sn.slice(0, 28) + '_', '表格');
    XLSX.utils.book_append_sheet(wb, ws, sn);
  }
  XLSX.writeFile(wb, filePath);
  return { ok: true, path: filePath, tables: tableIdx };
}

// ---- PDF (Electron printToPDF) ---------------------------------------------
function mdToHtml(title, markdown) {
  const escHtml = (s) => esc(s).replace(/\n/g, '<br/>');
  const lines = String(markdown || '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let inTable = false;
  for (const line of lines) {
    const t = line.trim();
    const h = /^(#{1,4})\s+(.*)$/.exec(t);
    if (h) { out.push('<h' + h[1].length + '>' + escHtml(h[2]) + '</h' + h[1].length + '>'); continue; }
    if (/^\|.*\|$/.test(t)) {
      const cells = t.slice(1, -1).split('|').map((c) => c.trim());
      if (cells.every((c) => /^:?-{2,}:?$/.test(c))) continue;
      if (!inTable) { out.push('<table>'); inTable = true; }
      out.push('<tr>' + cells.map((c) => '<td>' + escHtml(c) + '</td>').join('') + '</tr>');
      continue;
    }
    if (inTable) { out.push('</table>'); inTable = false; }
    if (!t) continue;
    out.push('<p>' + escHtml(t) + '</p>');
  }
  if (inTable) out.push('</table>');
  return '<!doctype html><html><head><meta charset="utf-8"><style>'
    + 'body{font-family:"Microsoft YaHei","Segoe UI",sans-serif;font-size:12px;line-height:1.6;color:#222}'
    + 'h1{font-size:22px}h2{font-size:17px;border-bottom:1px solid #ddd;padding-bottom:4px}'
    + 'table{border-collapse:collapse;width:100%;margin:8px 0}'
    + 'td,th{border:1px solid #bbb;padding:5px 8px;text-align:left}'
    + 'p{margin:4px 0}</style></head><body><h1>' + escHtml(title) + '</h1>'
    + out.join('\n') + '</body></html>';
}

async function exportPdf(filePath, title, markdown) {
  const { BrowserWindow } = require('electron');
  let win = null;
  try {
    win = new BrowserWindow({ show: false, width: 1000, height: 1400, webPreferences: { nodeIntegration: false, contextIsolation: true } });
    await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(mdToHtml(title, markdown)));
    const pdf = await win.webContents.printToPDF({ printBackground: true, marginsType: 0 });
    fs.writeFileSync(filePath, pdf);
    return { ok: true, path: filePath };
  } finally {
    if (win && !win.isDestroyed()) win.destroy();
  }
}

function buildChatMarkdown(history, title) {
  const lines = ['# ' + (title || 'ModelLodge 对话'), '', '导出时间：' + new Date().toLocaleString(), ''];
  for (const m of history || []) {
    lines.push('## ' + (m.role === 'user' ? '我' : 'AI'), '', String(m.content || ''), '');
  }
  return lines.join('\n');
}

module.exports = { exportDocx, exportXlsx, exportPdf, buildChatMarkdown, mdToHtml, mdToDocBlocks };
