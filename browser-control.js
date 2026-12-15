'use strict';

// Browser control for the local model — adapted in spirit from OpenClaw's
// browser skill, but using Electron's OWN Chromium instead of bundling
// Playwright. Zero extra download. The model controls a DEDICATED in-app
// browser window with an isolated session; it never touches the user's daily
// browser. Every mutating action is gated by the same confirmation card as
// the other computer-use tools (see actions.js CONFIRM_KEYS).

const { BrowserWindow } = require('electron');
const path = require('path');

let browserWindow = null;
const MAX_TEXT = 12000;
const NAV_TIMEOUT = 20000;

function getWindow() {
  if (browserWindow && !browserWindow.isDestroyed()) return browserWindow;
  browserWindow = new BrowserWindow({
    width: 1100,
    height: 760,
    title: 'ModelLodge 浏览器',
    backgroundColor: '#ffffff',
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      // Isolated in-memory session: no cookies/cache shared with the app or
      // the user's real browser. Nothing persists after the window closes.
      partition: 'modellodge-browser',
      sandbox: true,
    },
  });
  const win = browserWindow;
  win.on('closed', () => { if (browserWindow === win) browserWindow = null; });
  return browserWindow;
}

const net = require('net');
function safeUrl(raw) {
  try {
    const u = new URL(String(raw || '').trim());
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (u.href.length > 2048) return null;
    // Block loopback/private/link-local addresses: an in-app browser pointed
    // at localhost could read internal admin pages or device config portals,
    // and browser_read would then put that content in the chat context.
    let host = (u.hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
    // Decode IPv4-mapped IPv6 (::ffff:127.0.0.1) — net.isIP would call it IPv6.
    const mapped = host.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
    if (mapped) host = mapped[1];
    if (host === 'localhost' || host === '::1' || host.endsWith('.localhost')) return null;
    if (net.isIP(host)) return null; // any raw IPv4/IPv6 literal
    if (/^127\./.test(host) || /^192\.168\./.test(host)) return null;
    if (/^172\.(1[6-9]|2\d|3[01])\./.test(host) || /^169\.254\./.test(host)) return null;
    return u.href;
  } catch (_) { return null; }
}

// Register the outcome handlers BEFORE loadURL: checking isLoading() first
// races the navigation start (it can still be false → false "loaded" report).
function loadAndWait(win, url) {
  const wc = win.webContents;
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok, note) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      wc.removeListener('did-finish-load', onLoad);
      wc.removeListener('did-fail-load', onFail);
      resolve({ ok, note });
    };
    const onLoad = () => finish(true, '');
    const onFail = (_e, code, desc) => finish(false, desc || ('加载失败 ' + code));
    const timer = setTimeout(() => finish(false, '页面加载超时'), NAV_TIMEOUT);
    wc.once('did-finish-load', onLoad);
    wc.once('did-fail-load', onFail);
    Promise.resolve(wc.loadURL(url)).catch((e) => finish(false, e.message || '导航失败'));
  });
}

// JS injected into the page. Kept deliberately small and read-only-ish;
// selectors are validated by the caller. No eval of model-provided code.
function escSelector(s) {
  return String(s || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

async function browserOpen(param) {
  const url = safeUrl(param);
  if (!url) return { ok: false, error: '只能打开 http:// 或 https:// 网址' };
  const win = getWindow();
  try {
    win.show();
    win.focus();
    const res = await loadAndWait(win, url);
    const title = win.webContents.getTitle();
    if (!res.ok && !title) return { ok: false, error: '打开失败：' + (res.note || '未知原因') };
    return {
      ok: true,
      message: '已在应用内浏览器打开：' + url + (res.ok ? '' : '（' + res.note + '）'),
      info: { url, title, loaded: res.ok },
    };
  } catch (e) {
    return { ok: false, error: '打开失败：' + e.message };
  }
}

async function browserRead() {
  const win = browserWindow;
  if (!win || win.isDestroyed()) return { ok: false, error: '浏览器窗口未打开，请先用 browser_open 打开网页' };
  try {
    const text = await win.webContents.executeJavaScript(
      'document.body ? (document.body.innerText||"") : ""', true
    );
    const str = String(text || '').replace(/\n{3,}/g, '\n\n').trim();
    const out = str.length > MAX_TEXT ? str.slice(0, MAX_TEXT) + '\n（已截断）' : str;
    return { ok: true, message: out || '(页面为空)', output: out, info: { url: win.webContents.getURL(), chars: out.length } };
  } catch (e) {
    return { ok: false, error: '读取失败：' + e.message };
  }
}

async function browserClick(param) {
  const win = browserWindow;
  if (!win || win.isDestroyed()) return { ok: false, error: '浏览器窗口未打开' };
  const sel = String(param || '').trim();
  if (!sel) return { ok: false, error: '没有给出要点击的元素' };
  // Accept "text=按钮文字" or a plain CSS selector; never execute raw JS.
  const expr = /^text=/i.test(sel)
    ? '(function(){var t=' + JSON.stringify(sel.slice(5)) + ';var els=Array.from(document.querySelectorAll("a,button,input[type=button],input[type=submit],[role=button]"));var hit=els.find(function(e){return (e.innerText||e.value||"").indexOf(t)>=0;});if(!hit)return {ok:false,error:"未找到含该文字的按钮"};hit.click();return {ok:true,text:(hit.innerText||hit.value||"").slice(0,120)};})()'
    : '(function(){var e=document.querySelector(' + JSON.stringify(sel) + ');if(!e)return {ok:false,error:"未找到该选择器"};e.click();return {ok:true,tag:e.tagName};})()';
  try {
    const r = await win.webContents.executeJavaScript(expr, true);
    if (r && r.ok) return { ok: true, message: '已点击：' + (r.text || r.tag) };
    return { ok: false, error: (r && r.error) || '点击失败' };
  } catch (e) {
    return { ok: false, error: '点击失败：' + e.message };
  }
}

async function browserType(param) {
  const win = browserWindow;
  if (!win || win.isDestroyed()) return { ok: false, error: '浏览器窗口未打开' };
  // Format: "CSS选择器 | 要输入的文字"
  const i = String(param || '').indexOf('|');
  if (i < 1) return { ok: false, error: '格式：选择器 | 文字' };
  const sel = param.slice(0, i).trim();
  const val = param.slice(i + 1);
  const expr = '(function(){var e=document.querySelector(' + JSON.stringify(sel) + ');if(!e)return {ok:false,error:"未找到输入框"};var setter=Object.getOwnPropertyDescriptor(e.constructor.prototype||window.HTMLInputElement.prototype,"value")?.set;if(setter)setter.call(e,' + JSON.stringify(val) + ');else e.value=' + JSON.stringify(val) + ';e.dispatchEvent(new Event("input",{bubbles:true}));e.dispatchEvent(new Event("change",{bubbles:true}));return {ok:true};})()';
  try {
    const r = await win.webContents.executeJavaScript(expr, true);
    if (r && r.ok) return { ok: true, message: '已输入文字' };
    return { ok: false, error: (r && r.error) || '输入失败' };
  } catch (e) {
    return { ok: false, error: '输入失败：' + e.message };
  }
}

async function browserScreenshot(param) {
  const win = browserWindow;
  if (!win || win.isDestroyed()) return { ok: false, error: '浏览器窗口未打开' };
  const fs = require('fs');
  const electron = require('electron');
  // Never let the model pick an arbitrary path: restrict to safe picture-like
  // directories and NEVER overwrite an existing file. The caller (actions.js)
  // shows this resolved path in the confirmation dialog before we get here.
  const suggested = String(param || '').trim();
  const safeRoots = [electron.app.getPath('pictures'), electron.app.getPath('desktop'), electron.app.getPath('downloads')];
  let outFile;
  if (suggested && path.isAbsolute(suggested) && safeRoots.some((r) => {
    const rel = path.relative(r, suggested);
    return rel && !rel.startsWith('..') && !path.isAbsolute(rel);
  })) {
    outFile = suggested;
  } else {
    const base = path.basename(suggested || 'modellodge-browser.png').replace(/[^\w\u4e00-\u9fa5.\-]/g, '_');
    outFile = path.join(safeRoots[0], (/\.png$/i.test(base) ? base : base + '.png'));
  }
  if (!/\.png$/i.test(outFile)) outFile += '.png';
  if (fs.existsSync(outFile)) {
    // Avoid clobbering: append a timestamp instead of overwriting.
    outFile = outFile.replace(/\.png$/i, '-' + Date.now() + '.png');
  }
  try {
    const img = await win.webContents.capturePage();
    fs.writeFileSync(outFile, img.toPNG());
    return { ok: true, message: '已截图：' + outFile, info: { path: outFile } };
  } catch (e) {
    return { ok: false, error: '截图失败：' + e.message };
  }
}

async function browserScroll(param) {
  const win = browserWindow;
  if (!win || win.isDestroyed()) return { ok: false, error: '浏览器窗口未打开' };
  const n = Number(param) || 1;
  const expr = 'window.scrollBy(0, window.innerHeight * ' + JSON.stringify(n) + '); "ok"';
  try {
    await win.webContents.executeJavaScript(expr, true);
    return { ok: true, message: '已滚动页面' };
  } catch (e) {
    return { ok: false, error: '滚动失败：' + e.message };
  }
}

function browserClose() {
  if (browserWindow && !browserWindow.isDestroyed()) {
    browserWindow.close();
    browserWindow = null;
    return { ok: true, message: '已关闭浏览器窗口' };
  }
  return { ok: true, message: '浏览器窗口本来就是关闭的' };
}

const BROWSER_ACTIONS = {
  browser_open: { fn: browserOpen, confirm: false, label: '打开网页' },
  browser_read: { fn: browserRead, confirm: false, label: '读取网页正文' },
  browser_click: { fn: browserClick, confirm: true, label: '点击网页元素' },
  browser_type: { fn: browserType, confirm: true, label: '填写网页输入框' },
  browser_screenshot: { fn: browserScreenshot, confirm: true, label: '网页截图' },
  browser_scroll: { fn: browserScroll, confirm: false, label: '滚动网页' },
  browser_close: { fn: browserClose, confirm: false, label: '关闭浏览器窗口' },
};

module.exports = { BROWSER_ACTIONS, safeUrl, getWindow };
