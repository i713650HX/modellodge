// ModelLodge skill packages — pure parsing/serialization for import & export.
// Supported inputs: .json pack, SKILL.md (frontmatter + body), .zip pack.
// No UI, no Electron dependency here so it can be unit-tested directly.
const fs = require('fs');
const path = require('path');

const FORMAT = 'modellodge-skill-pack';
const PACK_VERSION = 1;
const MAX_PACK_BYTES = 8 * 1024 * 1024;
const MAX_SKILLS = 100;
const MAX_PROMPT_CHARS = 20000;
const MAX_NAME_CHARS = 40;
const MAX_DESC_CHARS = 120;

function stripBom(text) {
  return text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text;
}

function firstString(raw, keys, limit) {
  if (!raw || typeof raw !== 'object') return '';
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(raw, key) && typeof raw[key] === 'string') {
      const value = raw[key].trim();
      if (value) return value.slice(0, limit);
    }
  }
  return '';
}

function isWebFlag(raw) {
  if (!raw || typeof raw !== 'object') return false;
  return raw.web === true || raw.web === 1 || raw.web === 'true' ||
    raw.webSearch === true || raw['联网'] === true || raw['联网'] === 'true';
}

function normalizeSkill(raw, fallbackName, source) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const prompt = firstString(raw, ['prompt', 'content', 'instructions', 'body', 'text'], MAX_PROMPT_CHARS);
  if (!prompt) return null;
  let name = firstString(raw, ['name', 'title', '技能名'], MAX_NAME_CHARS);
  if (!name && typeof fallbackName === 'string' && fallbackName.trim()) {
    name = fallbackName.trim().slice(0, MAX_NAME_CHARS);
  }
  if (!name) {
    name = (prompt.split(/\r?\n/).find((line) => line.trim()) || '').trim().slice(0, MAX_NAME_CHARS);
  }
  if (!name) name = 'Imported skill';
  const desc = firstString(raw, ['description', 'desc', 'summary', '描述', '一句话说明'], MAX_DESC_CHARS);
  return {
    name,
    desc,
    prompt,
    web: isWebFlag(raw),
    at: Date.now(),
    source: String(source || '').slice(0, 160),
  };
}

function normalizeSkills(list, fallbackName, source) {
  const out = [];
  const seen = new Set();
  for (const item of Array.isArray(list) ? list : []) {
    const skill = normalizeSkill(item, fallbackName, source);
    if (!skill) continue;
    const key = skill.name.toLowerCase() + '\u0000' + skill.prompt;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(skill);
    if (out.length >= MAX_SKILLS) break;
  }
  return out;
}

// Small YAML frontmatter reader: plain key/value plus folded/literal blocks.
// Enough for SKILL.md files without pulling in a YAML dependency.
function parseFrontmatter(text) {
  const clean = stripBom(String(text || ''));
  const match = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(clean);
  if (!match) return { meta: Object.create(null), body: clean.trim() };
  const meta = Object.create(null);
  const lines = match[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const kv = /^\s*([A-Za-z_][\w-]*|[\u4e00-\u9fa5][\u4e00-\u9fa5\w-]*)\s*:\s*(.*)$/.exec(lines[i]);
    if (!kv) continue;
    const key = kv[1].toLowerCase();
    let value = kv[2].trim();
    if (value === '>' || value === '|' || value === '') {
      const parts = [];
      while (i + 1 < lines.length && (/^\s+/.test(lines[i + 1]) || !lines[i + 1].trim())) {
        i++;
        parts.push(lines[i].trim());
      }
      value = parts.join(value === '|' ? '\n' : ' ').trim();
    } else {
      value = value.replace(/^['"]|['"]$/g, '');
    }
    meta[key] = value;
  }
  return { meta, body: clean.slice(match[0].length).trim() };
}

function skillFromMarkdown(text, fallbackName, source) {
  const parsed = parseFrontmatter(text);
  const meta = parsed.meta;
  const raw = {
    name: meta.name || meta['技能名'] || fallbackName,
    description: meta.description || meta.desc || meta['描述'],
    prompt: meta.prompt || meta.content || parsed.body,
    web: meta.web || meta['联网'],
  };
  return normalizeSkill(raw, fallbackName, source);
}

function skillsFromJson(text, fallbackName, source) {
  const data = JSON.parse(stripBom(String(text || '')));
  if (typeof data === 'string') return normalizeSkills([{ name: fallbackName, prompt: data }], fallbackName, source);
  const list = Array.isArray(data)
    ? data
    : (data && Array.isArray(data.skills)) ? data.skills
      : (data && typeof data === 'object') ? [data] : [];
  return normalizeSkills(list, fallbackName, source);
}

function safeEntryName(entryName) {
  const name = String(entryName || '').replace(/\\/g, '/');
  if (!name || name.endsWith('/')) return '';
  if (name.startsWith('/') || /^[A-Za-z]:/.test(name) || name.split('/').includes('..')) return '';
  return name;
}

function skillsFromZip(filePath, source) {
  const AdmZip = require('adm-zip');
  const zip = new AdmZip(filePath);
  const entries = zip.getEntries().filter((e) => !e.isDirectory);
  if (!entries.length) throw new Error('Skill package is empty');
  if (entries.length > 250) throw new Error('Skill package has too many files');
  let total = 0;
  for (const e of entries) total += Number(e.header && e.header.size) || 0;
  if (total > MAX_PACK_BYTES) throw new Error('Skill package expands beyond 8 MB');
  const skills = [];
  for (const entry of entries) {
    const name = safeEntryName(entry.entryName);
    if (!name) throw new Error('Skill package contains unsafe paths');
    const lower = name.toLowerCase();
    if (!/\.(md|markdown|json)$/.test(lower)) continue;
    const dirName = name.includes('/') ? name.split('/').slice(-2, -1)[0] : '';
    const fallback = dirName || name.split('/').pop().replace(/\.(md|markdown|json)$/i, '');
    const text = stripBom(entry.getData().toString('utf8'));
    const group = lower.endsWith('.json')
      ? skillsFromJson(text, fallback, source)
      : [skillFromMarkdown(text, fallback, source)].filter(Boolean);
    for (const skill of group) {
      if (!skills.includes(skill) && skills.length < MAX_SKILLS) skills.push(skill);
    }
  }
  return normalizeSkills(skills, '', source);
}

function parseSkillPackFile(filePath) {
  const stat = fs.statSync(filePath);
  if (!stat.isFile()) throw new Error('Not a file');
  if (stat.size > MAX_PACK_BYTES) throw new Error('Skill package is larger than 8 MB');
  const source = path.basename(filePath);
  const ext = path.extname(filePath).toLowerCase();
  const text = () => stripBom(fs.readFileSync(filePath, 'utf8'));
  if (ext === '.json') return skillsFromJson(text(), path.basename(filePath, ext), source);
  if (ext === '.md' || ext === '.markdown' || ext === '.txt') {
    const skill = skillFromMarkdown(text(), path.basename(filePath, ext), source);
    return skill ? [skill] : [];
  }
  if (ext === '.zip') return skillsFromZip(filePath, source);
  throw new Error('Unsupported skill package type. Use .json, .md or .zip');
}

function buildSkillPack(list) {
  const skills = normalizeSkills(list, '', '').map((s) => ({
    name: s.name,
    desc: s.desc,
    prompt: s.prompt,
    web: s.web,
  }));
  return JSON.stringify({ format: FORMAT, version: PACK_VERSION, exportedAt: new Date().toISOString(), skills }, null, 2) + '\n';
}

module.exports = {
  FORMAT,
  MAX_PACK_BYTES,
  MAX_SKILLS,
  parseFrontmatter,
  safeEntryName,
  normalizeSkill,
  normalizeSkills,
  parseSkillPackFile,
  buildSkillPack,
};
