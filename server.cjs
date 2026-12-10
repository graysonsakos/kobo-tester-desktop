#!/usr/bin/env node
// Kobo Tester Desktop — local server.
// Serves the UI, proxies the KoboToolbox API (so your token never leaves this
// machine except to Kobo), and stores forms + test submissions on disk.
//
// No npm dependencies: run with `node server.cjs` (Node 18+), or as the packaged
// single-file app (Kobo Tester.exe), where the UI files are embedded as assets.
// CommonJS on purpose: that's what Node's single executable applications run.

const http = require('node:http');
const fs = require('node:fs/promises');
const { existsSync, mkdirSync, appendFileSync, readFileSync } = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const os = require('node:os');
const { spawn } = require('node:child_process');

// Running as a packaged executable?
let sea = null;
try {
  const m = require('node:sea');
  if (m.isSea()) sea = m;
} catch {
  /* older Node, or not packaged */
}

const VERSION = (() => {
  try {
    return sea ? sea.getAsset('version', 'utf8') : JSON.parse(readFileSync(path.join(__dirname, 'package.json'), 'utf8')).version;
  } catch {
    return 'dev';
  }
})();

const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = process.env.KOBO_TESTER_HOME || path.join(os.homedir(), '.kobo-tester');
const FORMS_DIR = path.join(DATA_DIR, 'forms');
const SUBS_DIR = path.join(DATA_DIR, 'submissions');
// Test scenarios are kept apart from forms, so they survive deleting / re-importing a form.
const SCEN_DIR = path.join(DATA_DIR, 'scenarios');
// Synthetic-data runs (AI agent / brute-force interviews), per form.
const SYN_DIR = path.join(DATA_DIR, 'synthetic');
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');

const args = process.argv.slice(2);
const NO_OPEN = args.includes('--no-open') || process.env.KOBO_TESTER_NO_OPEN === '1';
const PORT = Number(argValue('--port') || process.env.PORT || 8737);
// Started from the installed shortcut (launch.cjs passes --background) or packaged: no console,
// so log to a file, and quit when the app window is closed. `node server.cjs` runs until Ctrl+C.
const BACKGROUND = !!sea || args.includes('--background');
const EXIT_WHEN_CLOSED = ((BACKGROUND && !NO_OPEN) || args.includes('--exit-when-closed')) && !args.includes('--keep-running');

for (const d of [DATA_DIR, FORMS_DIR, SUBS_DIR, SCEN_DIR, SYN_DIR]) mkdirSync(d, { recursive: true });

// Without a console window, also log to a file.
const LOG_FILE = path.join(DATA_DIR, 'kobo-tester.log');
function log(...parts) {
  const line = parts.map((p) => (p instanceof Error ? p.stack : String(p))).join(' ');
  if (!BACKGROUND) console.log(line);
  else {
    try {
      appendFileSync(LOG_FILE, `${new Date().toISOString()} ${line}\n`);
    } catch {
      /* ignore */
    }
  }
}

// UI files: from disk in development, from the executable's embedded assets when packaged.
async function readPublic(rel) {
  if (sea) {
    try {
      return Buffer.from(sea.getAsset('public/' + rel));
    } catch {
      return null;
    }
  }
  const file = path.resolve(PUBLIC_DIR, rel);
  if (!file.startsWith(PUBLIC_DIR + path.sep)) return null;
  return fs.readFile(file).catch(() => null);
}

async function listPublic(dirRel) {
  if (sea) {
    const prefix = `public/${dirRel}/`;
    return sea.getAssetKeys().filter((k) => k.startsWith(prefix) && !k.slice(prefix.length).includes('/')).map((k) => k.slice(prefix.length));
  }
  return fs.readdir(path.join(PUBLIC_DIR, dirRel)).catch(() => []);
}

function argValue(name) {
  const i = args.indexOf(name);
  return i !== -1 ? args[i + 1] : null;
}

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const DEFAULT_CONFIG = { server: 'https://kf.kobotoolbox.org', token: '' };

async function readConfig() {
  try {
    return { ...DEFAULT_CONFIG, ...JSON.parse(await fs.readFile(CONFIG_FILE, 'utf8')) };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

async function writeConfig(cfg) {
  await fs.writeFile(CONFIG_FILE, JSON.stringify(cfg, null, 2), { mode: 0o600 });
}

function normalizeServer(s) {
  let url = String(s || '').trim();
  if (!url) return DEFAULT_CONFIG.server;
  if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
  return url.replace(/\/+$/, '');
}

// ---------------------------------------------------------------------------
// Kobo API
// ---------------------------------------------------------------------------

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function kobo(cfg, urlPath, { accept = 'application/json', auth } = {}) {
  if (!cfg.token && !auth) throw new HttpError(401, 'No Kobo API token configured. Open Settings first.');
  const url = urlPath.startsWith('http') ? urlPath : cfg.server + urlPath;
  let res;
  try {
    res = await fetch(url, {
      headers: { Accept: accept, Authorization: auth || `Token ${cfg.token}` },
      redirect: 'follow',
    });
  } catch (e) {
    throw new HttpError(502, `Could not reach ${cfg.server}: ${e.cause?.message || e.message}`);
  }
  if (res.status === 401 || res.status === 403) throw new HttpError(401, 'Kobo rejected the credentials (check the server URL and API token).');
  if (res.status === 404) throw new HttpError(404, `Not found on Kobo: ${urlPath}`);
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new HttpError(502, `Kobo returned HTTP ${res.status}: ${body.slice(0, 300)}`);
  }
  return res;
}

async function listKoboForms(cfg) {
  const out = [];
  let next = '/api/v2/assets/?q=asset_type:survey&limit=200&ordering=-date_modified';
  while (next) {
    const data = await (await kobo(cfg, next)).json();
    for (const a of data.results || []) {
      out.push({
        uid: a.uid,
        name: a.name,
        owner: a.owner__username,
        dateModified: a.date_modified,
        deployed: !!a.has_deployment,
        deploymentActive: !!a.deployment__active,
        submissions: a.deployment__submission_count ?? null,
        questions: a.summary?.row_count ?? null,
      });
    }
    next = data.next || null;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Local storage
// ---------------------------------------------------------------------------

const SAFE_ID = /^[A-Za-z0-9_.-]+$/;

function assertSafe(id) {
  if (!SAFE_ID.test(id || '') || id.includes('..')) throw new HttpError(400, `Invalid id: ${id}`);
  return id;
}

const mediaDir = (formId) => path.join(FORMS_DIR, `${assertSafe(formId)}.media`);

// Media file names come from Kobo / the user: allow anything except path tricks.
function safeFileName(name) {
  const n = String(name || '').trim();
  if (!n || n !== path.basename(n) || n.includes('\\') || n.startsWith('.') || /[\x00-\x1f<>:"|?*]/.test(n)) {
    throw new HttpError(400, `Invalid file name: ${name}`);
  }
  return n;
}

async function listMedia(formId) {
  const dir = mediaDir(formId);
  if (!existsSync(dir)) return [];
  const out = [];
  for (const f of await fs.readdir(dir)) {
    if (f.endsWith('.source')) continue;
    const st = await fs.stat(path.join(dir, f));
    const source = await fs.readFile(path.join(dir, f + '.source'), 'utf8').catch(() => 'manual');
    out.push({ filename: f, size: st.size, source: source.trim() });
  }
  return out.sort((a, b) => a.filename.localeCompare(b.filename));
}

async function writeMedia(formId, filename, data, source) {
  const dir = mediaDir(formId);
  await fs.mkdir(dir, { recursive: true });
  const name = safeFileName(filename);
  await fs.writeFile(path.join(dir, name), data);
  await fs.writeFile(path.join(dir, name + '.source'), source);
}

async function paginate(cfg, first) {
  const out = [];
  let next = first;
  while (next) {
    const data = await (await kobo(cfg, next)).json();
    out.push(...(data.results || []));
    next = data.next || null;
  }
  return out;
}

// Download a Kobo form's media (CSV/XML/GeoJSON lookups, images, audio...) and
// its linked-project ("dynamic data attachment") XML files.
async function downloadKoboMedia(cfg, uid) {
  const errors = [];
  const dir = mediaDir(uid);
  // Drop files previously fetched from Kobo; keep files the user added by hand.
  for (const m of await listMedia(uid)) {
    if (m.source !== 'manual') {
      await fs.rm(path.join(dir, m.filename), { force: true });
      await fs.rm(path.join(dir, m.filename + '.source'), { force: true });
    }
  }

  let files = [];
  try {
    files = await paginate(cfg, `/api/v2/assets/${uid}/files/?file_type=form_media&limit=100`);
  } catch (e) {
    errors.push(`Could not list form media: ${e.message}`);
  }
  for (const f of files) {
    const filename = f.metadata?.filename || path.basename(new URL(f.metadata?.redirect_url || f.content, cfg.server).pathname);
    try {
      const res = await kobo(cfg, f.content, { accept: '*/*' });
      await writeMedia(uid, filename, Buffer.from(await res.arrayBuffer()), 'kobo');
    } catch (e) {
      errors.push(`${filename}: ${e.message}`);
    }
  }

  let paired = [];
  try {
    paired = await paginate(cfg, `/api/v2/assets/${uid}/paired-data/?limit=100`);
  } catch (e) {
    if (e.status !== 404) errors.push(`Could not list linked projects: ${e.message}`);
  }
  for (const p of paired) {
    let filename = String(p.filename || '').trim();
    if (!filename) continue;
    if (!/\.xml$/i.test(filename)) filename += '.xml';
    try {
      if (!p.url) throw new Error('no download URL (source project may be deleted)');
      const res = await kobo(cfg, p.url, { accept: 'application/xml,text/xml,*/*' });
      await writeMedia(uid, filename, Buffer.from(await res.arrayBuffer()), 'kobo-linked');
    } catch (e) {
      errors.push(`${filename} (linked project${p.source__name ? ` "${p.source__name}"` : ''}): ${e.message}`);
    }
  }
  return { media: await listMedia(uid), mediaErrors: errors };
}

async function listLocalForms() {
  const files = await fs.readdir(FORMS_DIR);
  const forms = [];
  for (const f of files.filter((x) => x.endsWith('.json'))) {
    try {
      const meta = JSON.parse(await fs.readFile(path.join(FORMS_DIR, f), 'utf8'));
      const subDir = path.join(SUBS_DIR, meta.id);
      meta.submissionCount = existsSync(subDir) ? (await fs.readdir(subDir)).filter((x) => x.endsWith('.xml')).length : 0;
      meta.mediaCount = (await listMedia(meta.id)).length;
      forms.push(meta);
    } catch {
      /* ignore broken meta */
    }
  }
  forms.sort((a, b) => String(b.downloadedAt).localeCompare(String(a.downloadedAt)));
  return forms;
}

async function saveForm(id, xml, meta) {
  assertSafe(id);
  if (!/<(\w+:)?html[\s>]/.test(xml) || !/<(\w+:)?model[\s>]/.test(xml)) {
    throw new HttpError(422, 'That does not look like an XForm (no <h:html>/<model>).');
  }
  const title = /<(?:\w+:)?title>([\s\S]*?)<\/(?:\w+:)?title>/.exec(xml)?.[1]?.trim();
  const full = { id, title: meta.name || title || id, downloadedAt: new Date().toISOString(), ...meta };
  await fs.writeFile(path.join(FORMS_DIR, `${id}.xml`), xml);
  await fs.writeFile(path.join(FORMS_DIR, `${id}.json`), JSON.stringify(full, null, 2));
  return full;
}

async function listSubmissions(formId) {
  const dir = path.join(SUBS_DIR, assertSafe(formId));
  if (!existsSync(dir)) return [];
  const files = (await fs.readdir(dir)).filter((x) => x.endsWith('.json'));
  const subs = [];
  for (const f of files) {
    try {
      const rec = JSON.parse(await fs.readFile(path.join(dir, f), 'utf8'));
      subs.push({ name: f.replace(/\.json$/, ''), savedAt: rec.savedAt, status: rec.status, instanceId: rec.instanceId, data: rec.data });
    } catch {
      /* ignore */
    }
  }
  subs.sort((a, b) => String(b.savedAt).localeCompare(String(a.savedAt)));
  return subs;
}

function csvEscape(v) {
  const s = v == null ? '' : typeof v === 'string' ? v : JSON.stringify(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

// Kobo stores sheets as rows of objects; translated columns hold arrays aligned with content.translations.
function externalChoicesCsv(content) {
  const translations = content.translations || [null];
  const translated = new Set(content.translated || []);
  const cols = ['list_name', 'name'];
  const addCol = (c) => !cols.includes(c) && cols.push(c);
  for (const row of content.external_choices) {
    for (const k of Object.keys(row)) {
      if (k.startsWith('$')) continue;
      if (translated.has(k) || Array.isArray(row[k])) translations.forEach((t) => addCol(t ? `${k}::${t}` : k));
      else addCol(k);
    }
  }
  const lines = [cols.join(',')];
  for (const row of content.external_choices) {
    lines.push(
      cols
        .map((c) => {
          const [base, tr] = c.split('::');
          let v = row[c] ?? row[base];
          if (Array.isArray(v)) v = v[tr ? translations.indexOf(tr) : 0];
          return csvEscape(v == null ? '' : String(v));
        })
        .join(',')
    );
  }
  return lines.join('\n') + '\n';
}

function toCSV(subs) {
  const cols = ['_saved_at', '_status'];
  for (const s of subs) for (const k of Object.keys(s.data || {})) if (!cols.includes(k)) cols.push(k);
  const rows = [cols.join(',')];
  for (const s of subs) {
    const row = cols.map((c) => (c === '_saved_at' ? s.savedAt : c === '_status' ? s.status : s.data?.[c]));
    rows.push(row.map(csvEscape).join(','));
  }
  return '﻿' + rows.join('\r\n') + '\r\n';
}

// ---------------------------------------------------------------------------
// HTTP plumbing
// ---------------------------------------------------------------------------

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
  '.csv': 'text/csv; charset=utf-8',
  '.geojson': 'application/geo+json',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
};

function send(res, status, body, type = 'application/json; charset=utf-8', extra = {}) {
  const data = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', ...extra });
  res.end(data);
}

async function readBody(req, limit = 20 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw new HttpError(413, 'Request too large');
    chunks.push(c);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function readJSON(req) {
  const text = await readBody(req);
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    throw new HttpError(400, 'Invalid JSON body');
  }
}

async function serveStatic(req, res, pathname) {
  let rel;
  try {
    rel = pathname === '/' ? 'index.html' : decodeURIComponent(pathname.slice(1));
  } catch {
    return send(res, 400, { error: 'Bad path' });
  }
  if (rel.split(/[\\/]/).some((p) => p === '..' || p === '') || rel.includes('\0')) return send(res, 403, { error: 'Forbidden' });
  const data = await readPublic(rel);
  if (!data) return send(res, 404, { error: 'Not found' });
  send(res, 200, data, MIME[path.extname(rel).toLowerCase()] || 'application/octet-stream');
}

// Only accept API calls from our own page (blocks other websites from poking the local API).
function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const u = new URL(origin);
    return (u.hostname === '127.0.0.1' || u.hostname === 'localhost') && Number(u.port) === actualPort;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

const routes = [];
const route = (method, pattern, handler) => {
  const keys = [];
  const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => (keys.push(k), '([^/]+)')) + '$');
  routes.push({ method, re, keys, handler });
};

route('GET', '/api/config', async () => {
  const cfg = await readConfig();
  return { server: cfg.server, hasToken: !!cfg.token, username: cfg.username || '', dataDir: DATA_DIR, version: VERSION, packaged: !!sea, exitWhenClosed: EXIT_WHEN_CLOSED };
});

// Lets a second launch find the running app (single instance).
route('GET', '/api/ping', async () => ({ app: 'kobo-tester', version: VERSION }));

route('POST', '/api/config', async (req) => {
  const body = await readJSON(req);
  const cfg = await readConfig();
  const next = { ...cfg, server: normalizeServer(body.server ?? cfg.server) };
  if (body.username && body.password) {
    // Exchange username/password for the account's API token.
    const basic = 'Basic ' + Buffer.from(`${body.username}:${body.password}`).toString('base64');
    const data = await (await kobo(next, '/token/?format=json', { auth: basic })).json();
    if (!data.token) throw new HttpError(502, 'Kobo did not return a token');
    next.token = data.token;
  } else if (typeof body.token === 'string' && body.token.trim()) {
    next.token = body.token.trim();
  }
  // Verify the credentials and remember the username.
  const me = await (await kobo(next, '/me/')).json().catch(() => ({}));
  next.username = me.username || '';
  await writeConfig(next);
  return { server: next.server, hasToken: !!next.token, username: next.username };
});

route('POST', '/api/logout', async () => {
  const cfg = await readConfig();
  await writeConfig({ server: cfg.server, token: '', ai: cfg.ai });
  return { ok: true };
});

route('GET', '/api/kobo/forms', async () => listKoboForms(await readConfig()));

route('POST', '/api/kobo/forms/:uid/download', async (req, { uid }) => {
  assertSafe(uid);
  const cfg = await readConfig();
  const asset = await (await kobo(cfg, `/api/v2/assets/${uid}/`)).json();
  // `.xml` renders the asset's latest version as an XForm (including undeployed drafts).
  const xml = await (await kobo(cfg, `/api/v2/assets/${uid}.xml`, { accept: 'application/xml,text/xml,*/*' })).text();
  const { mediaErrors } = await downloadKoboMedia(cfg, uid);
  // select_one_external needs itemsets.csv; build it from the form's external_choices sheet if Kobo has no such file.
  if (asset.content?.external_choices?.length && !existsSync(path.join(mediaDir(uid), 'itemsets.csv'))) {
    await writeMedia(uid, 'itemsets.csv', externalChoicesCsv(asset.content), 'kobo-generated');
  }
  return saveForm(uid, xml, {
    mediaErrors,
    source: 'kobo',
    server: cfg.server,
    uid,
    name: asset.name,
    koboVersion: asset.version_id,
    deployedVersion: asset.deployed_version_id,
    dateModified: asset.date_modified,
  });
});

route('GET', '/api/forms', () => listLocalForms());

route('POST', '/api/forms/import', async (req) => {
  const xml = await readBody(req);
  const name = String(req.headers['x-filename'] || 'imported').replace(/\.[^.]+$/, '');
  const formId = /<instance>\s*<(\w+)[^>]*\sid="([^"]+)"/.exec(xml)?.[2];
  const id = 'local-' + (formId || name).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80);
  return saveForm(id, xml, { source: 'file', fileName: req.headers['x-filename'] || '' });
});

route('POST', '/api/forms/sample', async () => {
  const xml = (await readPublic('sample-form.xml')).toString('utf8');
  for (const f of await listPublic('sample-media')) await writeMedia('sample', f, await readPublic(`sample-media/${f}`), 'sample');
  return saveForm('sample', xml, { source: 'sample', name: 'Sample household survey' });
});

route('GET', '/api/forms/:id', async (req, { id }) => {
  assertSafe(id);
  try {
    const meta = JSON.parse(await fs.readFile(path.join(FORMS_DIR, `${id}.json`), 'utf8'));
    const xml = await fs.readFile(path.join(FORMS_DIR, `${id}.xml`), 'utf8');
    return { meta, xml, media: await listMedia(id) };
  } catch {
    throw new HttpError(404, 'Form not found');
  }
});

route('DELETE', '/api/forms/:id', async (req, { id }) => {
  assertSafe(id);
  await fs.rm(path.join(FORMS_DIR, `${id}.xml`), { force: true });
  await fs.rm(path.join(FORMS_DIR, `${id}.json`), { force: true });
  await fs.rm(path.join(SUBS_DIR, id), { recursive: true, force: true });
  await fs.rm(mediaDir(id), { recursive: true, force: true });
  await fs.rm(path.join(SYN_DIR, id), { recursive: true, force: true });
  return { ok: true };
});

route('GET', '/api/forms/:id/media/:file', async (req, { id, file }) => {
  const f = path.join(mediaDir(id), safeFileName(file));
  try {
    return { __raw: await fs.readFile(f), type: MIME[path.extname(f).toLowerCase()] || 'application/octet-stream' };
  } catch {
    throw new HttpError(404, `Media file not found: ${file}`);
  }
});

// Add or replace a media file by hand (e.g. for imported XForms, or to try different lookup data).
route('POST', '/api/forms/:id/media', async (req, { id }) => {
  const name = safeFileName(decodeURIComponent(req.headers['x-filename'] || ''));
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > 200 * 1024 * 1024) throw new HttpError(413, 'File too large');
    chunks.push(c);
  }
  await writeMedia(id, name, Buffer.concat(chunks), 'manual');
  return listMedia(id);
});

route('DELETE', '/api/forms/:id/media/:file', async (req, { id, file }) => {
  const name = safeFileName(file);
  await fs.rm(path.join(mediaDir(id), name), { force: true });
  await fs.rm(path.join(mediaDir(id), name + '.source'), { force: true });
  return listMedia(id);
});

route('GET', '/api/forms/:id/submissions', (req, { id }) => listSubmissions(id));

route('GET', '/api/forms/:id/submissions.csv', async (req, { id }) => ({
  __raw: toCSV(await listSubmissions(id)),
  type: 'text/csv; charset=utf-8',
  headers: { 'Content-Disposition': `attachment; filename="${id}-submissions.csv"` },
}));

route('POST', '/api/forms/:id/submissions', async (req, { id }) => {
  assertSafe(id);
  const body = await readJSON(req);
  if (typeof body.xml !== 'string') throw new HttpError(400, 'Missing xml');
  const dir = path.join(SUBS_DIR, id);
  await fs.mkdir(dir, { recursive: true });
  const name = body.name ? assertSafe(body.name) : new Date().toISOString().replace(/[:.]/g, '-');
  const rec = { savedAt: new Date().toISOString(), status: body.status || 'complete', instanceId: body.instanceId || '', data: body.data || {} };
  await fs.writeFile(path.join(dir, `${name}.xml`), body.xml);
  await fs.writeFile(path.join(dir, `${name}.json`), JSON.stringify(rec, null, 2));
  return { name, ...rec };
});

// ---- test scenarios ----------------------------------------------------------

const SCENARIO_FIELDS = ['formId', 'formTitle', 'formVersion', 'name', 'description', 'sections', 'answers', 'repeats', 'xml'];

function cleanScenario(body) {
  const out = {};
  for (const k of SCENARIO_FIELDS) if (body[k] !== undefined) out[k] = body[k];
  if (out.name !== undefined) out.name = String(out.name).trim().slice(0, 200);
  if (out.description !== undefined) out.description = String(out.description).slice(0, 4000);
  if (out.xml !== undefined && (typeof out.xml !== 'string' || !out.xml.trim().startsWith('<'))) throw new HttpError(400, 'Scenario xml is missing or invalid');
  return out;
}

async function readScenario(id) {
  try {
    return JSON.parse(await fs.readFile(path.join(SCEN_DIR, `${assertSafe(id)}.json`), 'utf8'));
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw new HttpError(404, 'Scenario not found');
  }
}

route('GET', '/api/scenarios', async () => {
  const out = [];
  for (const f of await fs.readdir(SCEN_DIR).catch(() => [])) {
    if (!f.endsWith('.json')) continue;
    try {
      const { xml, ...meta } = JSON.parse(await fs.readFile(path.join(SCEN_DIR, f), 'utf8'));
      out.push(meta);
    } catch {
      /* skip unreadable files */
    }
  }
  out.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  return out;
});

route('GET', '/api/scenarios/:sid', async (req, { sid }) => readScenario(sid));

route('POST', '/api/scenarios', async (req) => {
  const body = cleanScenario(await readJSON(req));
  if (!body.name) throw new HttpError(400, 'Give the scenario a name');
  if (!body.xml) throw new HttpError(400, 'Scenario xml is missing');
  const now = new Date().toISOString();
  const id = `sc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const rec = { id, createdAt: now, updatedAt: now, ...body };
  await fs.writeFile(path.join(SCEN_DIR, `${id}.json`), JSON.stringify(rec, null, 2));
  return rec;
});

route('PUT', '/api/scenarios/:sid', async (req, { sid }) => {
  const rec = { ...(await readScenario(sid)), ...cleanScenario(await readJSON(req)), updatedAt: new Date().toISOString() };
  if (!rec.name) throw new HttpError(400, 'Give the scenario a name');
  await fs.writeFile(path.join(SCEN_DIR, `${sid}.json`), JSON.stringify(rec, null, 2));
  return rec;
});

route('DELETE', '/api/scenarios/:sid', async (req, { sid }) => {
  await fs.rm(path.join(SCEN_DIR, `${assertSafe(sid)}.json`), { force: true });
  return { ok: true };
});

route('GET', '/api/forms/:id/submissions/:name', async (req, { id, name }) => {
  const dir = path.join(SUBS_DIR, assertSafe(id));
  assertSafe(name);
  try {
    const xml = await fs.readFile(path.join(dir, `${name}.xml`), 'utf8');
    const rec = JSON.parse(await fs.readFile(path.join(dir, `${name}.json`), 'utf8'));
    return { name, xml, ...rec };
  } catch {
    throw new HttpError(404, 'Submission not found');
  }
});

route('DELETE', '/api/forms/:id/submissions/:name', async (req, { id, name }) => {
  const dir = path.join(SUBS_DIR, assertSafe(id));
  assertSafe(name);
  await fs.rm(path.join(dir, `${name}.xml`), { force: true });
  await fs.rm(path.join(dir, `${name}.json`), { force: true });
  return { ok: true };
});

// ---- AI agent (synthetic data) -----------------------------------------------
// The browser runs the interviews; the server only relays model calls, so API keys
// stay in config.json. Providers:
//   anthropic   Claude via the Anthropic Messages API
//   openai      OpenAI (Chat Completions with structured outputs)
//   gemini      Google Gemini (Gemini API, generateContent)
//   compatible  any other OpenAI-compatible endpoint: OpenRouter, Groq, Mistral, Together,
//               Azure OpenAI, DeepSeek, LM Studio, vLLM...
//   ollama      a model running on this computer with Ollama (nothing leaves the machine)
// Plain fetch() rather than the providers' SDKs: the app has no npm dependencies, so it
// can ship as a zip or a single executable.

const PROVIDERS = ['anthropic', 'openai', 'gemini', 'compatible', 'ollama'];
const AI_DEFAULTS = {
  provider: 'anthropic',
  model: 'claude-opus-5-5', // Anthropic
  effort: 'low',
  openaiModel: '',
  geminiModel: '',
  compatName: '',
  compatUrl: '',
  compatModel: '',
  ollamaUrl: 'http://127.0.0.1:11434',
  ollamaModel: '',
  numCtx: 32768,
  // Optional stronger (or different) model for planning the interviews, per provider;
  // blank = the interview model. planEffort: Claude effort for planning; blank = automatic.
  planModels: {},
  planEffort: '',
};
// The setting that holds each provider's interview model.
const MODEL_FIELDS = { anthropic: 'model', openai: 'openaiModel', gemini: 'geminiModel', compatible: 'compatModel', ollama: 'ollamaModel' };
// Saved keys, by provider (the Anthropic key keeps its original name).
const KEY_FIELDS = { anthropic: 'apiKey', openai: 'openaiKey', gemini: 'geminiKey', compatible: 'compatKey' };
const ENV_KEYS = { anthropic: ['ANTHROPIC_API_KEY'], openai: ['OPENAI_API_KEY'], gemini: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'], compatible: [] };
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const ANTHROPIC_URL = (process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com').replace(/\/+$/, '') + '/v1/messages';
const ANTHROPIC_VERSION = '2026-10-21';
const OPENAI_BASE = (process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, '');
const GEMINI_BASE = (process.env.GEMINI_BASE_URL || 'https://generativelanguage.googleapis.com').replace(/\/+$/, '') + '/v1beta';
// Claude models that accept the server-side refusal fallback (`fallbacks: "default"`).
const FALLBACK_MODELS = /^claude-(opus-5|sonnet-5-5|fable-5|mythos-5)/;

async function aiConfig() {
  const cfg = await readConfig();
  return { ...AI_DEFAULTS, ...(cfg.ai || {}) };
}

function keyFor(ai, provider) {
  return ai[KEY_FIELDS[provider]] || ENV_KEYS[provider]?.map((k) => process.env[k]).find(Boolean) || '';
}

const isLocalUrl = (u) => {
  try {
    return ['localhost', '127.0.0.1', '::1', '[::1]'].includes(new URL(u).hostname);
  } catch {
    return false;
  }
};

// What the page needs to know about the chosen model (never the keys themselves).
function aiStatus(ai) {
  const st = aiStatusBase(ai);
  const plan = (ai.planModels || {})[ai.provider];
  if (plan && plan !== st.model) {
    st.planModel = plan;
    st.label += ` · planning: ${plan}${ai.provider === 'anthropic' && ai.planEffort ? ` (effort: ${ai.planEffort})` : ''}`;
  } else if (ai.provider === 'anthropic' && ai.planEffort) st.label += ` · planning effort: ${ai.planEffort}`;
  return st;
}

function aiStatusBase(ai) {
  const host = (u) => {
    try {
      return new URL(u).host;
    } catch {
      return u;
    }
  };
  switch (ai.provider) {
    case 'openai':
      return { model: ai.openaiModel, label: `OpenAI ${ai.openaiModel || '(no model chosen)'}`, problem: !keyFor(ai, 'openai') ? 'add an OpenAI API key' : !ai.openaiModel ? 'choose an OpenAI model' : '' };
    case 'gemini':
      return { model: ai.geminiModel, label: `Gemini ${ai.geminiModel || '(no model chosen)'}`, problem: !keyFor(ai, 'gemini') ? 'add a Gemini API key' : !ai.geminiModel ? 'choose a Gemini model' : '' };
    case 'compatible':
      return {
        model: ai.compatModel,
        label: `${ai.compatModel || '(no model chosen)'} via ${ai.compatName || host(ai.compatUrl) || 'an OpenAI-compatible API'}`,
        problem: !ai.compatUrl ? 'set the API base URL' : !ai.compatModel ? 'choose a model' : '',
        local: isLocalUrl(ai.compatUrl),
      };
    case 'ollama':
      return { model: ai.ollamaModel, label: `${ai.ollamaModel || '(no model chosen)'} via Ollama on this computer`, problem: ai.ollamaModel ? '' : 'choose an Ollama model', local: true };
    default:
      return { model: ai.model, label: `Claude ${ai.model} (effort: ${ai.effort})`, problem: keyFor(ai, 'anthropic') ? '' : 'add an Anthropic API key' };
  }
}

function aiPublic(ai) {
  const out = {};
  for (const [k, v] of Object.entries(ai)) if (!Object.values(KEY_FIELDS).includes(k)) out[k] = v;
  out.keys = {};
  for (const p of Object.keys(KEY_FIELDS)) out.keys[p] = { saved: !!ai[KEY_FIELDS[p]], env: !ai[KEY_FIELDS[p]] && !!keyFor(ai, p) ? ENV_KEYS[p].find((k) => process.env[k]) : '' };
  const st = aiStatus(ai);
  return { ...out, status: { ...st, ready: !st.problem, local: !!st.local } };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// fetch with retries for network errors, rate limits, overload and server errors.
async function fetchRetry(url, init, label, { timeout = 10 * 60 * 1000, tries = 4 } = {}) {
  for (let attempt = 0; ; attempt++) {
    let res;
    try {
      res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeout) });
    } catch (e) {
      if (attempt < Math.min(tries, 3)) {
        await sleep(2000 * 2 ** attempt);
        continue;
      }
      throw new HttpError(502, `Could not reach ${label}: ${e.cause?.message || e.message}`);
    }
    if ([429, 500, 502, 503, 504, 529].includes(res.status) && attempt < tries) {
      const wait = Number(res.headers.get('retry-after')) * 1000 || 2000 * 2 ** attempt;
      await sleep(Math.min(wait, 60000));
      continue;
    }
    return res;
  }
}

async function errorText(res) {
  const t = await res.text().catch(() => '');
  try {
    const d = JSON.parse(t);
    const e = Array.isArray(d) ? d[0]?.error : d.error;
    return (typeof e === 'string' ? e : e?.message) || d.message || t.slice(0, 300) || `HTTP ${res.status}`;
  } catch {
    return t.slice(0, 300) || `HTTP ${res.status}`;
  }
}

// JSON from a model reply; some models wrap it in prose or code fences.
function parseModelJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    const a = text.indexOf('{');
    const b = text.lastIndexOf('}');
    if (a !== -1 && b > a) {
      try {
        return JSON.parse(text.slice(a, b + 1));
      } catch {
        /* fall through */
      }
    }
    throw new HttpError(502, `The model did not return valid JSON: ${text.slice(0, 200)}`);
  }
}

const textOf = (content) => (typeof content === 'string' ? content : (content || []).filter((b) => b.type === 'text').map((b) => b.text).join(''));
const authError = (status) => status === 401 || status === 403;

// ---- Anthropic

async function callAnthropic(ai, { system, messages, schema, effort, maxTokens = 16000 }) {
  const key = keyFor(ai, 'anthropic');
  if (!key) throw new HttpError(400, 'No Anthropic API key. Add one in Settings › AI agent.');
  // Cache the system prompt (form overview, shared by every interview in a run) and the
  // conversation so far (each turn re-sends it).
  // User turns always go as text blocks, so a turn looks the same on every request (thinking
  // blocks are bound to the exact conversation before them).
  const msgs = messages.map((m, i) => {
    if (m.role !== 'user') return m;
    const block = { type: 'text', text: textOf(m.content) };
    if (i === messages.length - 1) block.cache_control = { type: 'ephemeral' };
    return { role: 'user', content: [block] };
  });
  const body = {
    model: ai.model,
    max_tokens: maxTokens,
    system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
    messages: msgs,
    output_config: { effort: EFFORTS.includes(effort) ? effort : ai.effort, format: { type: 'json_schema', schema } },
  };
  const headers = { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': ANTHROPIC_VERSION };
  if (FALLBACK_MODELS.test(ai.model)) {
    body.fallbacks = 'default';
    headers['anthropic-beta'] = 'server-side-fallback-2026-07-01';
  }
  const res = await fetchRetry(ANTHROPIC_URL, { method: 'POST', headers, body: JSON.stringify(body) }, 'the Anthropic API');
  if (!res.ok) {
    const msg = await errorText(res);
    throw new HttpError(authError(res.status) ? 400 : 502, authError(res.status) ? `Anthropic rejected the API key: ${msg}` : `Anthropic API error: ${msg}`);
  }
  const data = await res.json();
  if (data.stop_reason === 'refusal') throw new HttpError(502, `The model declined this request${data.stop_details?.explanation ? `: ${data.stop_details.explanation}` : ''}.`);
  if (data.stop_reason === 'max_tokens') throw new HttpError(502, 'The model reply was cut off (max_tokens). Try fewer questions per turn.');
  // Echo the reply back unchanged on the next turn, except thinking blocks from before a
  // mid-reply fallback switch, which the fallback model can't take back.
  let content = data.content || [];
  const lastFallback = content.map((b) => b.type).lastIndexOf('fallback');
  if (lastFallback > 0) content = content.filter((b, i) => i >= lastFallback || !['thinking', 'redacted_thinking', 'tool_use'].includes(b.type));
  const u = data.usage || {};
  return {
    json: parseModelJson(textOf(data.content)),
    assistant: content,
    model: data.model,
    usage: { input: u.input_tokens || 0, output: u.output_tokens || 0, cacheRead: u.cache_read_input_tokens || 0, cacheWrite: u.cache_creation_input_tokens || 0 },
  };
}

// ---- OpenAI and OpenAI-compatible APIs (Chat Completions)

// Which JSON mode works, per endpoint + model (compatible APIs differ).
const jsonModes = new Map();

function compatHeaders(base, key) {
  const h = { 'content-type': 'application/json' };
  if (key) {
    h.authorization = `Bearer ${key}`;
    if (/\.azure\.com$/i.test(new URL(base).hostname)) h['api-key'] = key;
  }
  return h;
}

async function callChatCompletions({ base, key, model, label, strictOnly }, { system, messages, schema }) {
  const url = base.replace(/\/+$/, '') + '/chat/completions';
  const modes = strictOnly ? ['json_schema'] : ['json_schema', 'json_object', 'none'];
  const cacheKey = `${url}|${model}`;
  let i = Math.max(0, modes.indexOf(jsonModes.get(cacheKey) || modes[0]));
  for (; i < modes.length; i++) {
    const mode = modes[i];
    // Without a schema-enforcing mode, the schema goes into the instructions.
    const sys = mode === 'json_schema' ? system : `${system}\n\nReply with a single JSON object (no other text) that matches this JSON schema:\n${JSON.stringify(schema)}`;
    const body = { model, messages: [{ role: 'system', content: sys }, ...messages.map((m) => ({ role: m.role, content: textOf(m.content) }))] };
    if (mode === 'json_schema') body.response_format = { type: 'json_schema', json_schema: { name: 'reply', strict: true, schema } };
    if (mode === 'json_object') body.response_format = { type: 'json_object' };
    const res = await fetchRetry(url, { method: 'POST', headers: compatHeaders(base, key), body: JSON.stringify(body) }, label);
    if (!res.ok) {
      const msg = await errorText(res);
      if (authError(res.status)) throw new HttpError(400, `${label} rejected the API key: ${msg}`);
      // An endpoint that doesn't support this JSON mode: try the next one.
      if ((res.status === 400 || res.status === 422) && i < modes.length - 1 && /response_format|json_schema|json_object|structured|schema/i.test(msg)) continue;
      throw new HttpError(502, `${label} error: ${msg}`);
    }
    jsonModes.set(cacheKey, mode);
    const data = await res.json();
    const choice = data.choices?.[0] || {};
    if (choice.message?.refusal) throw new HttpError(502, `The model declined this request: ${choice.message.refusal}`);
    if (choice.finish_reason === 'length') throw new HttpError(502, 'The model reply was cut off. Try fewer questions per turn.');
    if (choice.finish_reason === 'content_filter') throw new HttpError(502, 'The reply was blocked by the provider’s content filter.');
    const text = choice.message?.content || '';
    const u = data.usage || {};
    const cached = u.prompt_tokens_details?.cached_tokens || 0;
    return { json: parseModelJson(text), assistant: text, model: data.model || model, usage: { input: (u.prompt_tokens || 0) - cached, output: u.completion_tokens || 0, cacheRead: cached, cacheWrite: 0 } };
  }
  throw new HttpError(502, `${label}: no supported JSON mode`);
}

function callOpenAI(ai, req) {
  const key = keyFor(ai, 'openai');
  if (!key) throw new HttpError(400, 'No OpenAI API key. Add one in Settings › AI agent.');
  if (!ai.openaiModel) throw new HttpError(400, 'Choose an OpenAI model in Settings › AI agent.');
  return callChatCompletions({ base: OPENAI_BASE, key, model: ai.openaiModel, label: 'OpenAI', strictOnly: true }, req);
}

function callCompatible(ai, req) {
  if (!ai.compatUrl) throw new HttpError(400, 'Set the API base URL in Settings › AI agent.');
  if (!ai.compatModel) throw new HttpError(400, 'Choose a model in Settings › AI agent.');
  return callChatCompletions({ base: ai.compatUrl, key: keyFor(ai, 'compatible'), model: ai.compatModel, label: ai.compatName || new URL(ai.compatUrl).host }, req);
}

// ---- Google Gemini

// Gemini's older responseSchema takes an OpenAPI subset without additionalProperties.
function openApiSchema(s) {
  if (Array.isArray(s)) return s.map(openApiSchema);
  if (!s || typeof s !== 'object') return s;
  const out = {};
  for (const [k, v] of Object.entries(s)) if (k !== 'additionalProperties') out[k] = openApiSchema(v);
  return out;
}

async function callGemini(ai, { system, messages, schema }) {
  const key = keyFor(ai, 'gemini');
  if (!key) throw new HttpError(400, 'No Gemini API key. Add one in Settings › AI agent.');
  if (!ai.geminiModel) throw new HttpError(400, 'Choose a Gemini model in Settings › AI agent.');
  const model = ai.geminiModel.replace(/^models\//, '');
  const url = `${GEMINI_BASE}/models/${encodeURIComponent(model)}:generateContent`;
  const contents = messages.map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: textOf(m.content) }] }));
  let data;
  for (const legacy of [false, true]) {
    const generationConfig = { responseMimeType: 'application/json' };
    if (legacy) generationConfig.responseSchema = openApiSchema(schema);
    else generationConfig.responseJsonSchema = schema;
    const body = { systemInstruction: { parts: [{ text: system }] }, contents, generationConfig };
    const res = await fetchRetry(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': key }, body: JSON.stringify(body) }, 'the Gemini API');
    if (res.ok) {
      data = await res.json();
      break;
    }
    const msg = await errorText(res);
    if (authError(res.status) || /api key/i.test(msg)) throw new HttpError(400, `Gemini rejected the API key: ${msg}`);
    if (!legacy && res.status === 400 && /responseJsonSchema|schema/i.test(msg)) continue;
    throw new HttpError(502, `Gemini API error: ${msg}`);
  }
  if (data.promptFeedback?.blockReason) throw new HttpError(502, `Gemini blocked the request (${data.promptFeedback.blockReason}).`);
  const cand = data.candidates?.[0];
  if (!cand) throw new HttpError(502, 'Gemini returned no answer.');
  if (cand.finishReason === 'MAX_TOKENS') throw new HttpError(502, 'The model reply was cut off. Try fewer questions per turn.');
  if (['SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII'].includes(cand.finishReason)) throw new HttpError(502, `Gemini stopped the reply (${cand.finishReason}).`);
  const text = (cand.content?.parts || []).filter((p) => !p.thought && p.text).map((p) => p.text).join('');
  const u = data.usageMetadata || {};
  const cached = u.cachedContentTokenCount || 0;
  return {
    json: parseModelJson(text),
    assistant: text,
    model: data.modelVersion || model,
    usage: { input: (u.promptTokenCount || 0) - cached, output: (u.candidatesTokenCount || 0) + (u.thoughtsTokenCount || 0), cacheRead: cached, cacheWrite: 0 },
  };
}

// ---- Ollama

async function callOllama(ai, { system, messages, schema }) {
  if (!ai.ollamaModel) throw new HttpError(400, 'Choose an Ollama model in Settings › AI agent.');
  const url = ai.ollamaUrl.replace(/\/+$/, '') + '/api/chat';
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: ai.ollamaModel,
        stream: false,
        format: schema,
        // Ollama's default context window is small; the form overview needs more.
        options: { num_ctx: Number(ai.numCtx) || AI_DEFAULTS.numCtx },
        messages: [{ role: 'system', content: system }, ...messages.map((m) => ({ role: m.role, content: textOf(m.content) }))],
      }),
      signal: AbortSignal.timeout(30 * 60 * 1000),
    });
  } catch (e) {
    throw new HttpError(502, `Could not reach Ollama at ${ai.ollamaUrl} (is it running?): ${e.cause?.message || e.message}`);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new HttpError(502, `Ollama error: ${data.error || `HTTP ${res.status}`}`);
  const text = data.message?.content || '';
  return { json: parseModelJson(text), assistant: text, model: data.model, usage: { input: data.prompt_eval_count || 0, output: data.eval_count || 0, cacheRead: 0, cacheWrite: 0 } };
}

async function aiChat(req) {
  let ai = await aiConfig();
  // Planning requests can use their own model (and effort).
  if (req.purpose === 'plan') {
    const plan = (ai.planModels || {})[ai.provider];
    ai = plan ? { ...ai, [MODEL_FIELDS[ai.provider] || 'model']: plan } : ai;
    if (ai.planEffort) req = { ...req, effort: ai.planEffort };
  }
  if (typeof req.system !== 'string' || !Array.isArray(req.messages) || !req.messages.length) throw new HttpError(400, 'system and messages are required');
  if (!req.schema || typeof req.schema !== 'object') throw new HttpError(400, 'schema is required');
  const call = { openai: callOpenAI, gemini: callGemini, compatible: callCompatible, ollama: callOllama }[ai.provider] || callAnthropic;
  return call(ai, req);
}

// ---- model lists (for the Settings page)

async function listModels(ai, provider) {
  const get = async (url, headers, label) => {
    const res = await fetchRetry(url, { headers }, label, { timeout: 15000, tries: 1 });
    if (!res.ok) throw new HttpError(authError(res.status) ? 400 : 502, `${label}: ${await errorText(res)}`);
    return res.json();
  };
  switch (provider) {
    case 'anthropic': {
      const key = keyFor(ai, 'anthropic');
      if (!key) throw new HttpError(400, 'Add an Anthropic API key first.');
      const d = await get(ANTHROPIC_URL.replace(/\/messages$/, '/models?limit=100'), { 'x-api-key': key, 'anthropic-version': ANTHROPIC_VERSION }, 'Anthropic');
      return (d.data || []).map((m) => m.id);
    }
    case 'openai': {
      const key = keyFor(ai, 'openai');
      if (!key) throw new HttpError(400, 'Add an OpenAI API key first.');
      const d = await get(`${OPENAI_BASE}/models`, { authorization: `Bearer ${key}` }, 'OpenAI');
      // Only chat models: drop embeddings, speech, image, moderation...
      return (d.data || []).map((m) => m.id).filter((id) => !/embed|tts|whisper|dall-e|moderation|transcribe|audio|realtime|image|search|babbage|davinci/i.test(id)).sort();
    }
    case 'gemini': {
      const key = keyFor(ai, 'gemini');
      if (!key) throw new HttpError(400, 'Add a Gemini API key first.');
      const d = await get(`${GEMINI_BASE}/models?pageSize=1000`, { 'x-goog-api-key': key }, 'Gemini');
      return (d.models || []).filter((m) => (m.supportedGenerationMethods || []).includes('generateContent')).map((m) => m.name.replace(/^models\//, ''));
    }
    case 'compatible': {
      if (!ai.compatUrl) throw new HttpError(400, 'Set the API base URL first.');
      const d = await get(ai.compatUrl.replace(/\/+$/, '') + '/models', compatHeaders(ai.compatUrl, keyFor(ai, 'compatible')), ai.compatName || 'The API');
      return (d.data || d.models || []).map((m) => m.id || m.name).filter(Boolean).sort();
    }
    case 'ollama': {
      try {
        const res = await fetch(ai.ollamaUrl.replace(/\/+$/, '') + '/api/tags', { signal: AbortSignal.timeout(5000) });
        return ((await res.json()).models || []).map((m) => m.name);
      } catch (e) {
        throw new HttpError(502, `Could not reach Ollama at ${ai.ollamaUrl} (is it running?): ${e.cause?.message || e.message}`);
      }
    }
  }
  throw new HttpError(400, 'Unknown provider');
}

route('GET', '/api/ai/config', async () => aiPublic(await aiConfig()));

route('POST', '/api/ai/config', async (req) => {
  const body = await readJSON(req);
  const cfg = await readConfig();
  const ai = { ...AI_DEFAULTS, ...(cfg.ai || {}) };
  if (PROVIDERS.includes(body.provider)) ai.provider = body.provider;
  if (EFFORTS.includes(body.effort)) ai.effort = body.effort;
  for (const f of ['model', 'openaiModel', 'geminiModel', 'compatModel', 'compatName', 'ollamaModel']) {
    if (typeof body[f] === 'string') ai[f] = body[f].trim();
  }
  if (!ai.model) ai.model = AI_DEFAULTS.model;
  // { planModel: '…' } sets the planning model of the provider being saved ('' = same as interviews).
  if (typeof body.planModel === 'string') {
    const p = PROVIDERS.includes(body.provider) ? body.provider : ai.provider;
    ai.planModels = { ...(ai.planModels || {}) };
    if (body.planModel.trim()) ai.planModels[p] = body.planModel.trim();
    else delete ai.planModels[p];
  }
  if (body.planEffort === '' || EFFORTS.includes(body.planEffort)) ai.planEffort = body.planEffort;
  for (const f of ['compatUrl', 'ollamaUrl']) {
    if (typeof body[f] !== 'string') continue;
    let u = body[f].trim().replace(/\/+$/, '');
    // No scheme given: http for servers on this computer (LM Studio, Ollama...), https otherwise.
    if (u && !/^https?:\/\//i.test(u)) u = (/^(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/i.test(u) ? 'http://' : 'https://') + u;
    if (u) {
      try {
        new URL(u);
      } catch {
        throw new HttpError(400, `Not a valid URL: ${body[f]}`);
      }
    }
    ai[f] = u || (f === 'ollamaUrl' ? AI_DEFAULTS.ollamaUrl : '');
  }
  if (Number(body.numCtx) >= 2048) ai.numCtx = Math.min(Number(body.numCtx), 1048576);
  // Keys: { keys: { openai: 'sk-…' } } sets, { clearKey: 'openai' } forgets.
  // (The original single field, apiKey, still sets the Anthropic key.)
  const keys = { ...(body.keys || {}) };
  if (typeof body.apiKey === 'string') keys.anthropic = body.apiKey;
  for (const [p, v] of Object.entries(keys)) if (KEY_FIELDS[p] && typeof v === 'string' && v.trim()) ai[KEY_FIELDS[p]] = v.trim();
  const clear = body.clearKey === true ? 'anthropic' : body.clearKey;
  if (KEY_FIELDS[clear]) delete ai[KEY_FIELDS[clear]];
  await writeConfig({ ...cfg, ai });
  return aiPublic(ai);
});

route('GET', '/api/ai/models', async (req) => {
  const provider = new URL(req.url, 'http://localhost').searchParams.get('provider') || (await aiConfig()).provider;
  return listModels(await aiConfig(), provider);
});

route('POST', '/api/ai/test', async () => {
  const schema = { type: 'object', properties: { reply: { type: 'string' } }, required: ['reply'], additionalProperties: false };
  const r = await aiChat({ system: 'You check that a connection works.', messages: [{ role: 'user', content: 'Reply with {"reply": "ready"}.' }], schema, maxTokens: 2000 });
  return { model: r.model, reply: r.json.reply, usage: r.usage };
});

route('POST', '/api/ai/chat', async (req) => {
  const { system, messages, schema, effort, purpose } = await readJSON(req);
  return aiChat({ system, messages, schema, effort, purpose: purpose === 'plan' ? 'plan' : 'interview' });
});

// ---- synthetic-data runs -----------------------------------------------------
//   synthetic/<formId>/<runId>/run.json            settings, briefs, status, report
//   synthetic/<formId>/<runId>/interviews/0001.json one per interview (xml, data, findings, log)
//   synthetic/<formId>/<runId>/files/*.csv          the Kobo-style CSV export

const runDir = (formId, runId) => path.join(SYN_DIR, assertSafe(formId), assertSafe(runId));

async function readRun(formId, runId) {
  try {
    return JSON.parse(await fs.readFile(path.join(runDir(formId, runId), 'run.json'), 'utf8'));
  } catch {
    throw new HttpError(404, 'Run not found');
  }
}

route('GET', '/api/forms/:id/synthetic', async (req, { id }) => {
  const dir = path.join(SYN_DIR, assertSafe(id));
  const out = [];
  for (const r of await fs.readdir(dir).catch(() => [])) {
    try {
      const run = JSON.parse(await fs.readFile(path.join(dir, r, 'run.json'), 'utf8'));
      const { briefs, report, ...meta } = run;
      meta.findingCount = report?.findings?.filter((f) => f.level !== 'info').length ?? null;
      out.push(meta);
    } catch {
      /* skip broken runs */
    }
  }
  return out.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
});

route('POST', '/api/forms/:id/synthetic', async (req, { id }) => {
  const body = await readJSON(req);
  const runId = `run-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const dir = runDir(id, runId);
  await fs.mkdir(path.join(dir, 'interviews'), { recursive: true });
  const run = { ...body, id: runId, formId: id, createdAt: new Date().toISOString(), status: 'running', done: 0, files: [] };
  await fs.writeFile(path.join(dir, 'run.json'), JSON.stringify(run, null, 2));
  return run;
});

route('PUT', '/api/forms/:id/synthetic/:run', async (req, { id, run }) => {
  const body = await readJSON(req);
  delete body.id;
  delete body.formId;
  const rec = { ...(await readRun(id, run)), ...body, updatedAt: new Date().toISOString() };
  await fs.writeFile(path.join(runDir(id, run), 'run.json'), JSON.stringify(rec, null, 2));
  return rec;
});

route('GET', '/api/forms/:id/synthetic/:run', async (req, { id, run }) => {
  const rec = await readRun(id, run);
  const dir = path.join(runDir(id, run), 'interviews');
  const interviews = [];
  for (const f of (await fs.readdir(dir).catch(() => [])).filter((x) => x.endsWith('.json')).sort()) {
    try {
      interviews.push(JSON.parse(await fs.readFile(path.join(dir, f), 'utf8')));
    } catch {
      /* skip */
    }
  }
  return { ...rec, interviews };
});

route('DELETE', '/api/forms/:id/synthetic/:run', async (req, { id, run }) => {
  await fs.rm(runDir(id, run), { recursive: true, force: true });
  return { ok: true };
});

route('POST', '/api/forms/:id/synthetic/:run/interviews', async (req, { id, run }) => {
  const body = await readJSON(req);
  const n = Number(body.index);
  if (!Number.isInteger(n) || n < 1) throw new HttpError(400, 'index is required');
  const dir = path.join(runDir(id, run), 'interviews');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, `${String(n).padStart(5, '0')}.json`), JSON.stringify(body));
  return { ok: true };
});

route('PUT', '/api/forms/:id/synthetic/:run/files/:file', async (req, { id, run, file }) => {
  const name = safeFileName(file);
  if (!/\.csv$/i.test(name)) throw new HttpError(400, 'Only .csv files');
  const dir = path.join(runDir(id, run), 'files');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, name), await readBody(req, 500 * 1024 * 1024));
  return { ok: true, path: path.join(dir, name) };
});

route('GET', '/api/forms/:id/synthetic/:run/files/:file', async (req, { id, run, file }) => {
  const name = safeFileName(file);
  try {
    return {
      __raw: await fs.readFile(path.join(runDir(id, run), 'files', name)),
      type: 'text/csv; charset=utf-8',
      headers: { 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}` },
    };
  } catch {
    throw new HttpError(404, `File not found: ${name}`);
  }
});

// A minimal .zip writer (deflate, UTF-8 names), so the export needs no packages.
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function makeZip(entries, date = new Date()) {
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1);
  const day = ((Math.max(date.getFullYear(), 1980) - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const packed = zlib.deflateRawSync(data);
    const crc = crc32(data);
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0);
    head.writeUInt16LE(20, 4);
    head.writeUInt16LE(0x0800, 6); // names are UTF-8
    head.writeUInt16LE(8, 8); // deflate
    head.writeUInt16LE(time, 10);
    head.writeUInt16LE(day, 12);
    head.writeUInt32LE(crc, 14);
    head.writeUInt32LE(packed.length, 18);
    head.writeUInt32LE(data.length, 22);
    head.writeUInt16LE(nameBuf.length, 26);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(20, 4);
    cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(0x0800, 8);
    cen.writeUInt16LE(8, 10);
    cen.writeUInt16LE(time, 12);
    cen.writeUInt16LE(day, 14);
    cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(packed.length, 20);
    cen.writeUInt32LE(data.length, 24);
    cen.writeUInt16LE(nameBuf.length, 28);
    cen.writeUInt32LE(offset, 42);
    locals.push(head, nameBuf, packed);
    centrals.push(cen, nameBuf);
    offset += head.length + nameBuf.length + packed.length;
  }
  const central = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, central, end]);
}

// All of a run's CSV files in one .zip, named after the main table.
route('GET', '/api/forms/:id/synthetic/:run/zip', async (req, { id, run }) => {
  const rec = await readRun(id, run);
  const dir = path.join(runDir(id, run), 'files');
  const names = (rec.files || []).map((f) => safeFileName(f.filename));
  if (!names.length) throw new HttpError(404, 'This run has no CSV files yet');
  const entries = [];
  for (const name of names) {
    try {
      entries.push({ name, data: await fs.readFile(path.join(dir, name)) });
    } catch {
      throw new HttpError(404, `File not found: ${name}`);
    }
  }
  const main = (rec.files.find((f) => f.table === 'main') || rec.files[0]).filename;
  const zipName = `${main.replace(/\.csv$/i, '')}_${rec.id}.zip`;
  return {
    __raw: makeZip(entries, new Date(rec.finishedAt || rec.createdAt || Date.now())),
    type: 'application/zip',
    headers: { 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(zipName)}` },
  };
});

async function handle(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const pathname = url.pathname;
  if (!pathname.startsWith('/api/')) {
    if (req.method !== 'GET') return send(res, 405, { error: 'Method not allowed' });
    return serveStatic(req, res, pathname);
  }
  if (!sameOrigin(req)) return send(res, 403, { error: 'Cross-origin request refused' });
  for (const r of routes) {
    if (r.method !== req.method) continue;
    const m = r.re.exec(pathname);
    if (!m) continue;
    const params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
    try {
      const result = await r.handler(req, params);
      if (result && result.__raw !== undefined) return send(res, 200, result.__raw, result.type, result.headers);
      return send(res, 200, result ?? {});
    } catch (e) {
      const status = e.status || 500;
      if (status === 500) log(e);
      return send(res, status, { error: e.message });
    }
  }
  send(res, 404, { error: 'Unknown API route' });
}

// ---------------------------------------------------------------------------
// Start + open a window
// ---------------------------------------------------------------------------

let actualPort = PORT;

// ---- open an app window ------------------------------------------------------

function tryRun(cmd, cmdArgs) {
  return new Promise((resolve) => {
    try {
      const p = spawn(cmd, cmdArgs, { detached: true, stdio: 'ignore', windowsHide: true });
      p.on('error', () => resolve(false));
      p.on('spawn', () => {
        p.unref();
        resolve(true);
      });
    } catch {
      resolve(false);
    }
  });
}

function windowsBrowsers() {
  const roots = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA].filter(Boolean);
  const rel = ['Microsoft\\Edge\\Application\\msedge.exe', 'Google\\Chrome\\Application\\chrome.exe'];
  const out = [];
  for (const r of rel) for (const root of roots) out.push(path.join(root, r));
  return out.filter((p) => existsSync(p));
}

async function openWindow(url) {
  // Chromium "app" mode gives a clean window without tabs or an address bar.
  const appArgs = [`--app=${url}`, '--new-window', '--window-size=1280,900'];
  if (process.platform === 'win32') {
    for (const exe of windowsBrowsers()) if (await tryRun(exe, appArgs)) return;
    await tryRun('cmd', ['/c', 'start', '', url]);
  } else if (process.platform === 'darwin') {
    for (const app of ['Google Chrome', 'Microsoft Edge']) if (existsSync(`/Applications/${app}.app`) && (await tryRun('open', ['-na', app, '--args', ...appArgs]))) return;
    await tryRun('open', [url]);
  } else if (existsSync('/proc/sys/fs/binfmt_misc/WSLInterop')) {
    await tryRun('cmd.exe', ['/c', 'start', '', url]);
  } else {
    for (const b of ['google-chrome', 'chromium', 'chromium-browser', 'microsoft-edge']) if (await tryRun(b, appArgs)) return;
    await tryRun('xdg-open', [url]);
  }
}

// ---- quit when the window is closed ------------------------------------------
// Each open page holds a Server-Sent Events connection. When the last one closes
// (and no page reconnects within a few seconds, e.g. on reload), the app exits.

const clients = new Set();
let everConnected = false;
let exitTimer = null;

function scheduleExitCheck(ms) {
  if (!EXIT_WHEN_CLOSED) return;
  clearTimeout(exitTimer);
  exitTimer = setTimeout(() => {
    if (clients.size === 0) {
      log('No open windows; exiting.');
      process.exit(0);
    }
  }, ms);
}

function handleEvents(req, res) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
  res.write(`event: hello\ndata: ${JSON.stringify({ version: VERSION })}\n\n`);
  clients.add(res);
  everConnected = true;
  clearTimeout(exitTimer);
  const keepAlive = setInterval(() => res.write(': keep-alive\n\n'), 25000);
  req.on('close', () => {
    clearInterval(keepAlive);
    clients.delete(res);
    if (clients.size === 0) scheduleExitCheck(8000);
  });
}

// ---- start -------------------------------------------------------------------

async function existingInstance(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/ping`, { signal: AbortSignal.timeout(1500) });
    const data = await res.json();
    return data.app === 'kobo-tester';
  } catch {
    return false;
  }
}

function listen(port, attemptsLeft = 10) {
  const server = http.createServer((req, res) => {
    if (req.url === '/api/events' && req.method === 'GET') return sameOrigin(req) ? handleEvents(req, res) : send(res, 403, { error: 'Forbidden' });
    handle(req, res).catch((e) => {
      log(e);
      send(res, 500, { error: 'Internal error' });
    });
  });
  // Keep idle connections longer than Node's 5 s default: a client that reuses a connection
  // just as the server closes it gets "other side closed" (long AI runs make many requests).
  server.keepAliveTimeout = 65 * 1000;
  server.headersTimeout = 70 * 1000;
  server.on('error', async (e) => {
    if (e.code === 'EADDRINUSE') {
      // Already running? Just open another window onto it.
      if (port === PORT && (await existingInstance(port))) {
        log(`Kobo Tester is already running on port ${port}; opening a window.`);
        if (!NO_OPEN) await openWindow(`http://127.0.0.1:${port}/`);
        setTimeout(() => process.exit(0), 500);
        return;
      }
      if (attemptsLeft > 0) return listen(port + 1, attemptsLeft - 1);
    }
    log('Could not start the server:', e.message);
    process.exit(1);
  });
  server.listen(port, '127.0.0.1', () => {
    actualPort = port;
    const url = `http://127.0.0.1:${port}/`;
    log(`Kobo Tester ${VERSION} running at ${url}`);
    log(`Data folder: ${DATA_DIR}`);
    if (!BACKGROUND) console.log(EXIT_WHEN_CLOSED ? 'Close the app window to quit.' : 'Press Ctrl+C to stop.');
    if (!NO_OPEN) openWindow(url);
    // If no window ever connects (browser failed to open), don't linger forever.
    if (EXIT_WHEN_CLOSED) setTimeout(() => !everConnected && scheduleExitCheck(0), 10 * 60 * 1000);
  });
}

process.on('uncaughtException', (e) => log('Uncaught:', e));
listen(PORT);
