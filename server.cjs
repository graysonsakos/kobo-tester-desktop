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
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');

const args = process.argv.slice(2);
const NO_OPEN = args.includes('--no-open') || process.env.KOBO_TESTER_NO_OPEN === '1';
const PORT = Number(argValue('--port') || process.env.PORT || 8737);
// Started from the installed shortcut (launch.cjs passes --background) or packaged: no console,
// so log to a file, and quit when the app window is closed. `node server.cjs` runs until Ctrl+C.
const BACKGROUND = !!sea || args.includes('--background');
const EXIT_WHEN_CLOSED = ((BACKGROUND && !NO_OPEN) || args.includes('--exit-when-closed')) && !args.includes('--keep-running');

for (const d of [DATA_DIR, FORMS_DIR, SUBS_DIR, SCEN_DIR]) mkdirSync(d, { recursive: true });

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
  await writeConfig({ server: cfg.server, token: '' });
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
