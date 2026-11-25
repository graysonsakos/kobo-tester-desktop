// App shell: routing, Kobo/local form management, fill + submissions views.

import { XForm, FormSession } from './form.js';
import { FormRenderer, h } from './render.js';
import { serialize } from './xml.js';
import { instanceFromFile, DATA_FILE_RE } from './external.js';
import { captureScenario, applyScenario, formSections, sectionStats, describeReport, summarizeScenario } from './scenario.js';

const app = document.getElementById('app');
const toastEl = document.getElementById('toast');
let config = { hasToken: false };
let koboFormsCache = null;
let leaveGuard = null; // function returning true if navigation should be blocked
let pendingScenario = null; // scenario to load into the next fresh entry ({ ...scenario, target: formId })
let openScenariosOnLoad = false; // open the Scenarios dialog once the fill page is ready

// ---------------------------------------------------------------------------
// Utilities
// ---------------------------------------------------------------------------

async function api(path, { method = 'GET', body, raw, headers = {} } = {}) {
  const res = await fetch(path, {
    method,
    headers: raw !== undefined ? headers : body !== undefined ? { 'Content-Type': 'application/json', ...headers } : headers,
    body: raw !== undefined ? raw : body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

let toastTimer;
function toast(msg, { error = false, ms = 3500 } = {}) {
  toastEl.textContent = msg;
  toastEl.className = error ? 'error' : '';
  toastEl.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (toastEl.hidden = true), ms);
}

const fmtDate = (s) => (s ? new Date(s).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '');

function page(...children) {
  app.replaceChildren(h('div', { class: 'page' }, ...children));
}

async function busy(button, fn) {
  const label = button.textContent;
  button.disabled = true;
  button.textContent = '…';
  try {
    return await fn();
  } catch (e) {
    toast(e.message, { error: true, ms: 6000 });
  } finally {
    button.disabled = false;
    button.textContent = label;
  }
}

function setAccount() {
  document.getElementById('account').textContent = config.hasToken
    ? `${config.username || 'Connected'} @ ${config.server.replace(/^https?:\/\//, '')}`
    : 'Not connected to Kobo';
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

const routes = [
  [/^#?\/?$/, formsPage],
  [/^#\/settings$/, settingsPage],
  [/^#\/fill\/([^/]+)(?:\/([^/]+))?$/, fillPage],
  [/^#\/subs\/([^/]+)$/, submissionsPage],
];

let currentHash = location.hash;
async function route() {
  if (leaveGuard && leaveGuard()) {
    if (!confirm('You have unsaved answers. Leave this form?')) {
      history.replaceState(null, '', currentHash || '#/');
      return;
    }
  }
  leaveGuard = null;
  document.body.classList.remove('hide-names');
  currentHash = location.hash;
  const hash = location.hash || '#/';
  for (const a of document.querySelectorAll('[data-nav]')) {
    a.classList.toggle('active', (a.dataset.nav === 'settings') === hash.startsWith('#/settings'));
  }
  for (const [re, fn] of routes) {
    const m = re.exec(hash);
    if (m) {
      try {
        await fn(...m.slice(1).map((x) => (x ? decodeURIComponent(x) : x)));
      } catch (e) {
        page(h('div', { class: 'panel' }, h('h2', {}, 'Something went wrong'), h('pre', {}, e.message)));
      }
      return;
    }
  }
  location.hash = '#/';
}

window.addEventListener('hashchange', route);
window.addEventListener('beforeunload', (e) => {
  if (leaveGuard && leaveGuard()) e.preventDefault();
});

// ---------------------------------------------------------------------------
// Forms page
// ---------------------------------------------------------------------------

async function formsPage() {
  const local = await api('/api/forms');
  const localByUid = new Map(local.filter((f) => f.uid).map((f) => [f.uid, f]));

  const localTable = local.length
    ? h('table', {},
        h('thead', {}, h('tr', {}, h('th', {}, 'Form'), h('th', {}, 'Source'), h('th', {}, 'Downloaded'), h('th', {}, 'Test entries'), h('th', {}))),
        h('tbody', {}, local.map((f) =>
          h('tr', {},
            h('td', {}, h('a', { href: `#/fill/${encodeURIComponent(f.id)}` }, f.title)),
            h('td', {}, h('span', { class: 'badge' + (f.source === 'kobo' ? '' : ' grey') }, f.source === 'kobo' ? 'Kobo' : f.source === 'sample' ? 'Sample' : 'File'), f.mediaCount ? h('span', { class: 'muted', style: 'font-size:12px' }, ` + ${f.mediaCount} media`) : null),
            h('td', { class: 'muted' }, fmtDate(f.downloadedAt)),
            h('td', {}, h('a', { href: `#/subs/${encodeURIComponent(f.id)}` }, String(f.submissionCount))),
            h('td', { class: 'actions' },
              h('button', { class: 'small', onclick: () => (location.hash = `#/fill/${encodeURIComponent(f.id)}`) }, 'Fill'),
              f.source === 'kobo'
                ? h('button', { class: 'link', title: 'Download the latest version from Kobo', onclick: (e) => busy(e.target, async () => { await api(`/api/kobo/forms/${f.uid}/download`, { method: 'POST' }); toast('Updated from Kobo'); route(); }) }, 'Refresh')
                : null,
              h('button', { class: 'link danger', onclick: async () => {
                if (!confirm(`Remove "${f.title}" and its ${f.submissionCount} test entries from this computer?`)) return;
                await api(`/api/forms/${encodeURIComponent(f.id)}`, { method: 'DELETE' });
                route();
              } }, 'Remove'))
          )))
      )
    : h('div', { class: 'empty' }, 'No forms yet. Pull one from Kobo below, import an XForm file, or try the sample form.');

  // Kobo panel
  const koboBody = h('div');
  const search = h('input', { type: 'search', placeholder: 'Filter forms…', style: 'max-width:260px', oninput: () => drawKobo() });
  const drawKobo = () => {
    if (!koboFormsCache) return;
    const q = search.value.trim().toLowerCase();
    const rows = koboFormsCache.filter((f) => !q || f.name.toLowerCase().includes(q) || f.uid.toLowerCase().includes(q));
    koboBody.replaceChildren(
      rows.length
        ? h('table', {},
            h('thead', {}, h('tr', {}, h('th', {}, 'Name'), h('th', {}, 'Status'), h('th', {}, 'Modified'), h('th', {}))),
            h('tbody', {}, rows.map((f) => {
              const have = localByUid.get(f.uid);
              return h('tr', {},
                h('td', {}, f.name, h('div', { class: 'muted' }, h('code', {}, f.uid), f.owner && f.owner !== config.username ? ` · shared by ${f.owner}` : '')),
                h('td', {}, f.deploymentActive ? h('span', { class: 'badge ok' }, 'Deployed') : f.deployed ? h('span', { class: 'badge grey' }, 'Archived') : h('span', { class: 'badge grey' }, 'Draft')),
                h('td', { class: 'muted' }, fmtDate(f.dateModified)),
                h('td', { class: 'actions' },
                  h('button', { class: have ? 'small secondary' : 'small', onclick: (e) => busy(e.target, async () => {
                    const meta = await api(`/api/kobo/forms/${f.uid}/download`, { method: 'POST' });
                    toast(`Downloaded "${meta.title}"`);
                    location.hash = `#/fill/${encodeURIComponent(meta.id)}`;
                  }) }, have ? 'Re-download' : 'Download'))
              );
            })))
        : h('div', { class: 'empty' }, q ? 'No matching forms.' : 'No forms in this Kobo account.')
    );
  };
  const loadKobo = async (btn) => {
    await busy(btn, async () => {
      koboFormsCache = await api('/api/kobo/forms');
      drawKobo();
    });
  };
  const loadBtn = h('button', { class: 'secondary small', onclick: (e) => loadKobo(e.target) }, koboFormsCache ? 'Reload list' : 'Load my Kobo forms');

  const koboPanel = h('div', { class: 'panel' },
    h('div', { class: 'row', style: 'margin-bottom:10px' }, h('h2', { style: 'margin:0' }, 'Pull from KoboToolbox'), h('span', { class: 'spacer' }), config.hasToken ? search : null, config.hasToken ? loadBtn : null),
    config.hasToken
      ? koboBody
      : h('p', {}, 'Connect your Kobo account first: ', h('a', { href: '#/settings' }, 'open Settings'), '.')
  );
  if (koboFormsCache) drawKobo();
  else if (config.hasToken) koboBody.append(h('div', { class: 'empty' }, 'Click "Load my Kobo forms" to see the forms in your account.'));

  // Import / sample
  const fileInput = h('input', { type: 'file', accept: '.xml,text/xml,application/xml', hidden: true, onchange: async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    try {
      const meta = await api('/api/forms/import', { method: 'POST', raw: await file.text(), headers: { 'Content-Type': 'application/xml', 'X-Filename': file.name } });
      toast(`Imported "${meta.title}"`);
      route();
    } catch (err) {
      toast(err.message, { error: true });
    }
  } });
  const otherPanel = h('div', { class: 'panel' },
    h('h2', {}, 'Other sources'),
    h('div', { class: 'row' },
      fileInput,
      h('button', { class: 'secondary small', onclick: () => fileInput.click() }, 'Import XForm (.xml) file'),
      h('button', { class: 'secondary small', onclick: (e) => busy(e.target, async () => { await api('/api/forms/sample', { method: 'POST' }); route(); }) }, 'Add sample form')),
    h('p', { class: 'muted', style: 'margin:10px 0 0;font-size:13px' }, 'XLSForm spreadsheets need to be converted to XForm XML first (upload them to Kobo, or use pyxform / ODK’s online converter).')
  );

  page(
    h('h1', {}, 'Forms'),
    h('p', { class: 'sub' }, 'Download forms from KoboToolbox and fill them in here to test skip logic, constraints and calculations. Test entries stay on this computer.'),
    h('div', { class: 'panel' }, h('h2', {}, 'On this computer'), localTable),
    koboPanel,
    otherPanel
  );
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

const SERVERS = [
  ['https://kf.kobotoolbox.org', 'Global — kf.kobotoolbox.org'],
  ['https://eu.kobotoolbox.org', 'EU — eu.kobotoolbox.org'],
  ['https://kobo.humanitarianresponse.info', 'Humanitarian — kobo.humanitarianresponse.info'],
];

async function settingsPage() {
  config = await api('/api/config');
  setAccount();
  const known = SERVERS.some(([u]) => u === config.server);
  const serverSel = h('select', {}, SERVERS.map(([u, l]) => h('option', { value: u, selected: u === config.server }, l)), h('option', { value: 'custom', selected: !known }, 'Other / self-hosted…'));
  const custom = h('input', { type: 'text', placeholder: 'https://kobo.example.org', value: known ? '' : config.server });
  const customWrap = h('label', { class: 'field', hidden: known }, h('span', {}, 'Server URL'), custom);
  serverSel.addEventListener('change', () => (customWrap.hidden = serverSel.value !== 'custom'));
  const serverValue = () => (serverSel.value === 'custom' ? custom.value : serverSel.value);

  const token = h('input', { type: 'password', placeholder: config.hasToken ? '•••••••• (saved — leave blank to keep)' : 'Paste your API token', autocomplete: 'off' });
  const user = h('input', { type: 'text', autocomplete: 'username' });
  const pass = h('input', { type: 'password', autocomplete: 'current-password' });

  const save = (body) => async (e) =>
    busy(e.target, async () => {
      config = { ...config, ...(await api('/api/config', { method: 'POST', body })) };
      koboFormsCache = null;
      setAccount();
      toast(`Connected as ${config.username || 'Kobo user'}`);
      location.hash = '#/';
    });

  page(
    h('h1', {}, 'Settings'),
    h('p', { class: 'sub' }, config.hasToken ? `Connected as ${config.username || '(unknown user)'} on ${config.server}.` : 'Connect to your KoboToolbox account to pull forms.'),
    h('div', { class: 'panel' },
      h('h2', {}, 'Kobo server'),
      h('label', { class: 'field' }, h('span', {}, 'Server'), serverSel),
      customWrap),
    h('div', { class: 'panel' },
      h('h2', {}, 'Option A — API token'),
      h('p', { class: 'muted', style: 'margin-top:0;font-size:13px' }, 'In Kobo: your profile icon → Account Settings → Security → API Key. Then paste it here.'),
      h('label', { class: 'field' }, h('span', {}, 'API token'), token),
      h('button', { onclick: (e) => save({ server: serverValue(), token: token.value })(e) }, 'Save & connect')),
    h('div', { class: 'panel' },
      h('h2', {}, 'Option B — username & password'),
      h('p', { class: 'muted', style: 'margin-top:0;font-size:13px' }, 'Used once to fetch your API token; the password is not stored.'),
      h('label', { class: 'field' }, h('span', {}, 'Username'), user),
      h('label', { class: 'field' }, h('span', {}, 'Password'), pass),
      h('button', { onclick: (e) => save({ server: serverValue(), username: user.value, password: pass.value })(e) }, 'Log in')),
    h('div', { class: 'panel' },
      h('h2', {}, 'This computer'),
      h('p', { style: 'margin-top:0' }, 'Forms, test entries and your token are stored in ', h('code', {}, config.dataDir), '.'),
      h('p', { class: 'muted', style: 'font-size:13px' }, `Kobo Tester version ${config.version || 'dev'}.`),
      config.hasToken
        ? h('button', { class: 'danger small', onclick: async () => { await api('/api/logout', { method: 'POST' }); config = await api('/api/config'); koboFormsCache = null; setAccount(); route(); } }, 'Disconnect (forget token)')
        : null)
  );
}

// ---------------------------------------------------------------------------
// Fill a form
// ---------------------------------------------------------------------------

async function fillPage(formId, subName) {
  const { meta, xml, media = [] } = await api(`/api/forms/${encodeURIComponent(formId)}`);
  let existing = null;
  if (subName) existing = await api(`/api/forms/${encodeURIComponent(formId)}/submissions/${encodeURIComponent(subName)}`);

  let form;
  try {
    form = new XForm(xml);
  } catch (e) {
    page(h('div', { class: 'panel' }, h('h2', {}, 'Could not read this form'), h('pre', {}, e.message)));
    return;
  }

  // Load data files from the form media as secondary instances (select_one_from_file, pulldata, linked projects).
  const mediaNames = new Set(media.map((m) => m.filename));
  const mediaUrl = (file) => (mediaNames.has(file) ? `/api/forms/${encodeURIComponent(formId)}/media/${encodeURIComponent(file)}` : null);
  const missingFiles = [];
  const fileWarnings = [];
  const externalData = {};
  const parsed = {};
  await Promise.all(
    media
      .filter((m) => DATA_FILE_RE.test(m.filename))
      .map(async (m) => {
        try {
          const text = await (await fetch(mediaUrl(m.filename))).text();
          parsed[m.filename] = instanceFromFile(m.filename, text);
        } catch (e) {
          fileWarnings.push(`Could not read ${m.filename}: ${e.message}`);
        }
      })
  );
  for (const ext of form.externalInstances) {
    if (parsed[ext.filename]) externalData[ext.id] = parsed[ext.filename].clone();
    else if (!mediaNames.has(ext.filename)) missingFiles.push(ext.filename || ext.src);
  }
  // Undeclared data files are still reachable by base name (pulldata('name', ...)).
  for (const [file, root] of Object.entries(parsed)) {
    const base = file.replace(/\.[^.]+$/, '');
    if (!(base in externalData)) externalData[base] = root.clone();
  }
  const needed = [...form.searchFiles];
  if (form.usesItemsets) needed.push('itemsets.csv');
  for (const file of needed) if (!mediaNames.has(file) && !missingFiles.includes(file)) missingFiles.push(file);
  for (const m of xml.matchAll(/pulldata\s*\(\s*['"]([^'"]+)['"]/g)) {
    const file = m[1].endsWith('.csv') ? m[1] : `${m[1]}.csv`;
    if (!mediaNames.has(file) && !missingFiles.includes(file)) missingFiles.push(file);
  }

  const prefs = JSON.parse(localStorage.getItem('fillPrefs') || '{}');
  const session = new FormSession(form, { language: prefs.lang?.[formId], username: config.username, existingXml: existing?.xml, externalData, itemsets: parsed['itemsets.csv'] || null });
  // A test scenario chosen for this new entry ("New entry from this scenario").
  let activeScenario = null;
  let scenarioReport = null;
  if (!existing && pendingScenario?.target === formId) {
    activeScenario = pendingScenario;
    scenarioReport = applyScenario(session, activeScenario.xml);
  }
  pendingScenario = null;
  let dirty = !!scenarioReport;

  const body = h('div', { class: 'form-body' });
  const main = h('div', { class: 'fill-main' });
  const debug = h('aside', { class: 'debug' });
  const layout = h('div', { class: 'fill' + (prefs.debug ? ' with-debug' : '') }, main, debug);
  debug.hidden = !prefs.debug;
  document.body.classList.toggle('hide-names', !!prefs.hideNames);

  // Toolbar
  const langSel = form.languages.length > 1
    ? h('select', { onchange: (e) => {
        session.language = e.target.value;
        prefs.lang = { ...(prefs.lang || {}), [formId]: e.target.value };
        localStorage.setItem('fillPrefs', JSON.stringify(prefs));
        renderer.render();
      } }, form.languages.map((l) => h('option', { value: l, selected: l === session.language }, l)))
    : null;
  const debugBtn = h('button', { class: 'secondary small', onclick: () => {
    prefs.debug = !prefs.debug;
    localStorage.setItem('fillPrefs', JSON.stringify(prefs));
    layout.classList.toggle('with-debug', prefs.debug);
    debug.hidden = !prefs.debug;
    drawDebug();
  } }, 'Data panel');
  const namesBtn = h('button', { class: 'secondary small', onclick: () => {
    prefs.hideNames = !prefs.hideNames;
    localStorage.setItem('fillPrefs', JSON.stringify(prefs));
    document.body.classList.toggle('hide-names', prefs.hideNames);
  } }, 'Field names');

  // Pages (one question / field-list group per screen, like Collect and Enketo's pages theme)
  // or the whole form on one page (Enketo's default).
  const layoutOf = () => prefs.layout?.[formId] || 'pages';
  const layoutBtn = h('button', { class: 'secondary small', title: 'Switch between one question/field-list per screen and the whole form on one page', onclick: () => {
    prefs.layout = { ...(prefs.layout || {}), [formId]: layoutOf() === 'pages' ? 'single' : 'pages' };
    localStorage.setItem('fillPrefs', JSON.stringify(prefs));
    applyLayout();
  } });
  const toolbar = h('div', { class: 'fill-toolbar' },
    h('button', { class: 'link', onclick: () => (location.hash = '#/') }, '← Forms'),
    h('h1', {}, form.title),
    existing ? h('span', { class: 'badge grey' }, `Editing entry from ${fmtDate(existing.savedAt)}`) : null,
    h('span', { class: 'spacer' }),
    h('button', { class: 'small', title: 'Save these answers as a test scenario, or load one', onclick: () => openScenarios() }, 'Scenarios'),
    langSel, layoutBtn, namesBtn, debugBtn);

  const warnings = [...form.warnings];
  if (meta.source === 'kobo' && meta.koboVersion && meta.deployedVersion && meta.koboVersion !== meta.deployedVersion) {
    warnings.unshift('This is the latest draft from Kobo, which has changes that are not deployed yet.');
  }
  warnings.push(...fileWarnings);
  for (const e of meta.mediaErrors || []) warnings.push(`Media download problem — ${e}`);
  const uploadMedia = (file, expectedName) => async () => {
    if (!file) return;
    const name = expectedName || file.name;
    await api(`/api/forms/${encodeURIComponent(formId)}/media`, { method: 'POST', raw: file, headers: { 'X-Filename': encodeURIComponent(name) } });
    toast(`Added ${name}`);
    route();
  };
  const filePicker = (label, expectedName) => {
    const input = h('input', { type: 'file', hidden: true, onchange: (e) => uploadMedia(e.target.files[0], expectedName)().catch((err) => toast(err.message, { error: true })) });
    return h('span', {}, input, h('button', { type: 'button', class: 'link', onclick: () => input.click() }, label));
  };
  const warnItems = [
    ...missingFiles.map((f) => h('div', {}, `Missing media file `, h('code', {}, f), ` — questions that use it will be empty. `, filePicker('Upload it', f))),
    ...warnings.map((w) => h('div', {}, w)),
  ];
  const warnBox = warnItems.length ? h('div', { class: 'warnings' }, warnItems) : null;

  const save = async (status) => {
    if (status === 'complete') {
      session.finalize();
      renderer.update();
      const errors = session.validateAll();
      if (errors.length) {
        renderer.revealErrors(errors);
        toast(`${errors.length} question${errors.length > 1 ? 's need' : ' needs'} attention`, { error: true });
        return;
      }
    }
    const instanceId = session.nodesAt(`/${session.root.localName}/meta/instanceID`)[0]?.value || '';
    const saved = await api(`/api/forms/${encodeURIComponent(formId)}/submissions`, {
      method: 'POST',
      body: { xml: session.toXML(), data: session.toJSON(), status, instanceId, name: existing?.name },
    });
    dirty = false;
    toast(status === 'complete' ? 'Entry saved ✓' : 'Draft saved');
    if (existing) location.hash = `#/subs/${encodeURIComponent(formId)}`;
    else if (status === 'complete') {
      route(); // fresh, empty form for the next test entry
      main.scrollTop = 0;
    } else {
      location.hash = `#/fill/${encodeURIComponent(formId)}/${encodeURIComponent(saved.name)}`;
    }
  };

  const actions = h('div', { class: 'form-actions' },
    h('div', { class: 'end-screen-title', style: 'flex-basis:100%' }, `You are at the end of “${form.title}”.`),
    h('div', { class: 'paged-only muted', style: 'flex-basis:100%;margin-bottom:6px' }, 'Save the entry, or go Back to review your answers.'),
    h('button', { onclick: (e) => busy(e.target, () => save('complete')) }, existing ? 'Save changes' : 'Save entry'),
    h('button', { class: 'secondary', onclick: (e) => busy(e.target, () => save('draft')) }, 'Save as draft'),
    h('button', { class: 'secondary', onclick: (e) => busy(e.target, async () => {
      session.finalize();
      const errors = session.validateAll();
      renderer.revealErrors(errors);
      toast(errors.length ? `${errors.length} problem${errors.length > 1 ? 's' : ''} found` : 'No problems found ✓', { error: errors.length > 0 });
    }) }, 'Check answers'),
    h('span', { class: 'spacer' }),
    h('button', { class: 'link danger', onclick: () => {
      if (!confirm('Clear all answers and start again?')) return;
      dirty = false;
      route();
    } }, 'Start over'));

  const formEl = h('div');
  const reportSlot = h('div');
  body.append(...[reportSlot, warnBox, formEl].filter(Boolean));

  // ---- test scenarios ------------------------------------------------------
  const showReport = (sc, r, how) => {
    const lines = describeReport(r);
    const reps = Object.entries(r.repeats).map(([k, n]) => `${k} ×${n}`).join(', ');
    const resume = () => {
      const n = renderer.resumePoint(r.loaded);
      if (n) renderer.scrollTo(n);
      else toast('Every visible question is answered.');
    };
    reportSlot.replaceChildren(h('div', { class: 'scenario-report' },
      h('div', { class: 'row' },
        h('strong', {}, `${how} “${sc.name}”`),
        h('span', { class: 'spacer' }),
        h('button', { class: 'link', onclick: () => reportSlot.replaceChildren() }, 'Dismiss')),
      h('div', {}, `${r.applied} answer${r.applied === 1 ? '' : 's'} filled in${reps ? ` (${reps})` : ''}.${lines.some((l) => l.level === 'warn') ? '' : ' Everything loaded cleanly ✓'}`),
      sc.formVersion && form.version && sc.formVersion !== form.version
        ? h('div', { class: 'muted' }, `Saved with form version ${sc.formVersion}; this form is version ${form.version}.`)
        : null,
      lines.length ? h('ul', {}, lines.map((l) => h('li', { class: l.level }, l.text))) : null,
      h('button', { class: 'small', onclick: resume }, 'Continue where the scenario ends ›')));
    return resume;
  };

  const downloadJSON = (obj, filename) => {
    const url = URL.createObjectURL(new Blob([JSON.stringify(obj, null, 2)], { type: 'application/json' }));
    const a = h('a', { href: url, download: filename });
    document.body.append(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  const openScenarios = async () => {
    const dlg = h('dialog', { class: 'modal scenarios' });
    dlg.addEventListener('close', () => dlg.remove());
    const close = () => {
      dlg.close();
      dlg.remove();
    };
    document.body.append(dlg);

    const sections = formSections(session);
    const stats = sectionStats(session);
    const sectionBoxes = sections.map((sec) => {
      const st = stats[sec.name] || { answers: 0, instances: 0 };
      const box = h('input', { type: 'checkbox', value: sec.name, checked: st.answers > 0 });
      const extra = sec.repeat ? `${st.instances} entr${st.instances === 1 ? 'y' : 'ies'}, ` : '';
      return h('label', { class: 'check' }, box, ` ${sec.label} `, h('span', { class: 'muted' }, `(${extra}${st.answers} answer${st.answers === 1 ? '' : 's'})`));
    });
    const nameIn = h('input', { type: 'text', placeholder: 'e.g. Household of 6: 2 adults, 4 children', value: activeScenario?.name || '' });
    const descIn = h('textarea', { rows: 2, placeholder: 'What this scenario tests (optional)' }, activeScenario?.description || '');
    const chosen = () => sectionBoxes.map((l) => l.querySelector('input')).filter((b) => b.checked).map((b) => b.value);
    const payload = () => {
      const pick = chosen();
      if (!pick.length) throw new Error('Choose at least one section to save');
      const cap = captureScenario(session, { sections: pick.length === sections.length ? undefined : pick });
      if (!cap.answers) throw new Error('There are no answers to save in those sections yet');
      const labels = sections.filter((x) => pick.includes(x.name)).map((x) => x.label);
      return { formId, formTitle: form.title, formVersion: form.version, name: nameIn.value.trim(), description: descIn.value.trim(), sections: labels, answers: cap.answers, repeats: cap.repeats, xml: cap.xml };
    };
    const saveNew = async () => {
      const rec = await api('/api/scenarios', { method: 'POST', body: payload() });
      activeScenario = rec;
      toast(`Saved scenario “${rec.name}” (${rec.answers} answers)`);
      drawForm();
      drawList();
    };
    const update = async () => {
      if (!confirm(`Replace the answers saved in “${activeScenario.name}” with the current ones?`)) return;
      const rec = await api(`/api/scenarios/${encodeURIComponent(activeScenario.id)}`, { method: 'PUT', body: payload() });
      activeScenario = rec;
      toast(`Updated “${rec.name}”`);
      drawForm();
      drawList();
    };

    const listEl = h('div');
    const importIn = h('input', { type: 'file', accept: '.json,application/json', hidden: true, onchange: async (e) => {
      const file = e.target.files[0];
      e.target.value = '';
      if (!file) return;
      try {
        const data = JSON.parse(await file.text());
        if (!data.xml || !data.name) throw new Error('That file is not a Kobo Tester scenario');
        const sum = summarizeScenario(data.xml);
        await api('/api/scenarios', { method: 'POST', body: { ...data, formId, formTitle: form.title, answers: data.answers ?? sum.answers, repeats: data.repeats ?? sum.repeats } });
        toast(`Imported “${data.name}”`);
        drawList();
      } catch (err) {
        toast(err.message, { error: true });
      }
    } });

    const scenarioItem = (sc) => {
      const reps = Object.entries(sc.repeats || {}).map(([k, n]) => `${k} ×${n}`).join(', ');
      const older = sc.formVersion && form.version && sc.formVersion !== form.version;
      const full = () => api(`/api/scenarios/${encodeURIComponent(sc.id)}`);
      return h('div', { class: 'scenario-item' + (activeScenario?.id === sc.id ? ' active' : '') },
        h('div', { class: 'row' },
          h('strong', {}, sc.name),
          older ? h('span', { class: 'badge grey', title: `Saved with form version ${sc.formVersion}; this is ${form.version}` }, 'other form version') : null,
          sc.formId !== formId ? h('span', { class: 'badge grey' }, `from ${sc.formTitle || sc.formId}`) : null),
        sc.description ? h('div', { class: 'desc' }, sc.description) : null,
        h('div', { class: 'muted small' },
          [`${sc.answers ?? '?'} answers`, reps, (sc.sections || []).join(', '), `saved ${fmtDate(sc.updatedAt)}`].filter(Boolean).join(' · ')),
        h('div', { class: 'row actions' },
          h('button', { class: 'small', title: 'Start a new, empty entry and fill it with this scenario', onclick: (e) => busy(e.target, async () => {
            if (dirty && !confirm('Discard the current answers and start a new entry from this scenario?')) return;
            pendingScenario = { ...(await full()), target: formId };
            dirty = false;
            close();
            if (location.hash === `#/fill/${encodeURIComponent(formId)}`) route();
            else location.hash = `#/fill/${encodeURIComponent(formId)}`;
          }) }, 'New entry from this'),
          h('button', { class: 'small secondary', title: 'Fill in this scenario’s answers on top of the current ones (repeats it contains are replaced)', onclick: (e) => busy(e.target, async () => {
            const rec = await full();
            const r = applyScenario(session, rec.xml);
            dirty = true;
            renderer.render();
            close();
            showReport(rec, r, 'Added');
            drawDebug();
          }) }, 'Add to current answers'),
          h('span', { class: 'spacer' }),
          h('button', { class: 'link', onclick: (e) => busy(e.target, async () => {
            const { id, ...rec } = await full();
            downloadJSON({ kind: 'kobo-tester-scenario', ...rec }, `${rec.name.replace(/[^\w\s-]+/g, '').trim() || 'scenario'}.scenario.json`);
          }) }, 'Export'),
          h('button', { class: 'link danger', onclick: (e) => busy(e.target, async () => {
            if (!confirm(`Delete the scenario “${sc.name}”?`)) return;
            await api(`/api/scenarios/${encodeURIComponent(sc.id)}`, { method: 'DELETE' });
            if (activeScenario?.id === sc.id) activeScenario = null;
            drawForm();
            drawList();
          }) }, 'Delete')));
    };

    const drawList = async () => {
      let all = [];
      try {
        all = await api('/api/scenarios');
      } catch (e) {
        listEl.replaceChildren(h('div', { class: 'error' }, e.message));
        return;
      }
      const mine = all.filter((x) => x.formId === formId);
      const others = all.filter((x) => x.formId !== formId);
      listEl.replaceChildren(
        mine.length ? h('div', {}, mine.map(scenarioItem)) : h('div', { class: 'empty' }, 'No scenarios for this form yet.'),
        others.length
          ? h('details', { class: 'other-scenarios' },
              h('summary', {}, `Scenarios from other forms (${others.length})`),
              h('p', { class: 'muted small' }, 'Answers are matched by question name, so a scenario from a similar form (e.g. another country’s version) can fill in the questions they share.'),
              others.map(scenarioItem))
          : null);
    };

    const saveBox = h('div');
    const drawForm = () => {
      saveBox.replaceChildren(
        h('label', { class: 'field' }, h('span', {}, 'Name'), nameIn),
        h('label', { class: 'field' }, h('span', {}, 'Description'), descIn),
        h('div', { class: 'field' }, h('span', {}, 'Sections to include'), h('div', { class: 'checks' }, sectionBoxes)),
        h('div', { class: 'row' },
          h('button', { onclick: (e) => busy(e.target, async () => {
            if (!nameIn.value.trim()) throw new Error('Give the scenario a name');
            await saveNew();
          }) }, activeScenario ? 'Save as new scenario' : 'Save scenario'),
          activeScenario ? h('button', { class: 'secondary', onclick: (e) => busy(e.target, update) }, `Update “${activeScenario.name}”`) : null));
    };
    drawForm();

    dlg.append(
      h('div', { class: 'row' }, h('h2', {}, 'Test scenarios'), h('span', { class: 'spacer' }), h('button', { class: 'link', onclick: close }, 'Close')),
      h('p', { class: 'muted' }, 'Save a set of answers — say a household roster with 6 members — and load it into a new entry later, even after the form has been updated. Questions are matched by name, and anything that no longer fits is reported.'),
      h('section', {}, h('h3', {}, 'Save the current answers'), saveBox),
      h('section', {}, h('div', { class: 'row' }, h('h3', {}, 'Load a scenario'), h('span', { class: 'spacer' }), importIn, h('button', { class: 'link', onclick: () => importIn.click() }, 'Import file…')), listEl));
    dlg.showModal();
    drawList();
  };

  // Pager (pages mode)
  const backBtn = h('button', { class: 'secondary', onclick: () => renderer.prev() }, '‹ Back');
  const nextBtn = h('button', { onclick: () => {
    const errs = renderer.next();
    if (errs && errs.length) toast(errs.length === 1 ? errs[0].message.replace(/<[^>]+>/g, '') : `${errs.length} questions on this page need attention`, { error: true });
  } }, 'Next ›');
  const progress = h('span', { class: 'progress' });
  const jump = h('select', { title: 'Jump to a question', onfocus: () => fillJump(), onchange: (e) => { renderer.goToIndex(+e.target.value); } });
  const fillJump = () => {
    const cur = renderer.visibleUnits().indexOf(renderer.currentUnit());
    jump.replaceChildren(...renderer.pageList().map((p) => h('option', { value: p.index, selected: p.index === cur }, `${p.index + 1}. ${p.label}`)));
  };
  const pager = h('div', { class: 'pager' }, backBtn, progress, jump, nextBtn);
  const onPage = ({ index, total, atStart, atEnd }) => {
    backBtn.disabled = atStart;
    nextBtn.disabled = atEnd;
    progress.textContent = total ? `${index + 1} / ${total}` : '';
    jump.replaceChildren(h('option', {}, 'Jump to…'));
  };
  const applyLayout = () => {
    const paged = layoutOf() === 'pages';
    layoutBtn.textContent = paged ? 'View: pages' : 'View: one page';
    pager.hidden = !paged;
    renderer.setPaged(paged);
  };
  main.append(toolbar, body, pager);
  app.replaceChildren(layout);

  // Debug panel
  let pending = false;
  const drawDebug = () => {
    if (!prefs.debug || pending) return;
    pending = true;
    requestAnimationFrame(() => {
      pending = false;
      const errors = session.validateAll();
      const exprErrors = session.exprErrors ? [...session.exprErrors.values()] : [];
      debug.replaceChildren(
        h('h3', {}, `Validation (${errors.length})`),
        errors.length
          ? h('ul', {}, errors.map((e) => h('li', {}, h('span', { class: 'err-link', onclick: () => renderer.scrollTo(e.node) }, h('code', {}, e.path)), ' — ', e.message)))
          : h('div', { class: 'muted' }, 'All relevant questions are valid.'),
        exprErrors.length ? h('h3', { class: 'bad' }, `Expression errors (${exprErrors.length})`) : null,
        exprErrors.length ? h('ul', { class: 'bad' }, exprErrors.map((m) => h('li', {}, m))) : null,
        h('h3', {}, `Media files (${media.length})`),
        media.length
          ? h('table', { class: 'media-list' }, h('tbody', {}, media.map((m) =>
              h('tr', {},
                h('td', {}, h('a', { href: mediaUrl(m.filename), target: '_blank' }, m.filename)),
                h('td', { class: 'muted' }, m.source === 'kobo-linked' ? 'linked project' : m.source === 'manual' ? 'added here' : m.source),
                h('td', { class: 'muted' }, DATA_FILE_RE.test(m.filename) && parsed[m.filename] ? `${parsed[m.filename].elements.length} rows` : `${Math.ceil(m.size / 1024)} KB`),
                h('td', { class: 'actions' }, m.source === 'manual' ? h('button', { class: 'link danger', onclick: async () => {
                  if (!confirm(`Remove ${m.filename}?`)) return;
                  await api(`/api/forms/${encodeURIComponent(formId)}/media/${encodeURIComponent(m.filename)}`, { method: 'DELETE' });
                  route();
                } }, 'Remove') : null)))))
          : h('div', { class: 'muted' }, 'This form has no media files.'),
        h('div', { style: 'margin-top:6px' }, filePicker('+ Add or replace a media file')),
        h('h3', {}, 'Live instance XML'),
        h('pre', {}, serialize(session.root)),
        h('h3', {}, 'Form'),
        h('div', { class: 'muted' }, h('div', {}, 'ID: ', h('code', {}, form.id)), form.version ? h('div', {}, 'Version: ', h('code', {}, form.version)) : null, meta.uid ? h('div', {}, 'Kobo UID: ', h('code', {}, meta.uid)) : null)
      );
    });
  };

  const renderer = new FormRenderer(session, formEl, {
    mediaUrl,
    endScreen: actions,
    paged: layoutOf() === 'pages',
    onPage,
    onChange: () => {
      drawDebug();
    },
  });
  // Any user interaction marks the entry as unsaved.
  formEl.addEventListener('input', () => (dirty = true));
  formEl.addEventListener('change', () => (dirty = true));
  formEl.addEventListener('click', (e) => {
    if (e.target.closest('button')) dirty = true;
  });
  leaveGuard = () => dirty;
  applyLayout();
  drawDebug();
  if (scenarioReport) {
    const resume = showReport(activeScenario, scenarioReport, 'Loaded');
    resume();
  }
  if (openScenariosOnLoad) {
    openScenariosOnLoad = false;
    openScenarios();
  }
}

// ---------------------------------------------------------------------------
// Submissions
// ---------------------------------------------------------------------------

async function submissionsPage(formId) {
  const [{ meta }, subs] = await Promise.all([api(`/api/forms/${encodeURIComponent(formId)}`), api(`/api/forms/${encodeURIComponent(formId)}/submissions`)]);
  const cols = [];
  for (const s of subs) for (const k of Object.keys(s.data || {})) if (!cols.includes(k) && !/^(meta\/|start$|end$)/.test(k)) cols.push(k);
  const shown = cols.slice(0, 4);
  const cell = (v) => (Array.isArray(v) ? `${v.length} item${v.length === 1 ? '' : 's'}` : String(v ?? ''));

  const download = (name) => async () => {
    const rec = await api(`/api/forms/${encodeURIComponent(formId)}/submissions/${encodeURIComponent(name)}`);
    const url = URL.createObjectURL(new Blob([rec.xml], { type: 'application/xml' }));
    const a = h('a', { href: url, download: `${formId}-${name}.xml` });
    document.body.append(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  page(
    h('div', { class: 'row' },
      h('div', {}, h('h1', {}, meta.title), h('p', { class: 'sub' }, `${subs.length} test entr${subs.length === 1 ? 'y' : 'ies'} saved on this computer`)),
      h('span', { class: 'spacer' }),
      subs.length ? h('a', { href: `/api/forms/${encodeURIComponent(formId)}/submissions.csv`, download: '' }, h('button', { class: 'secondary small' }, 'Export CSV')) : null,
      h('button', { class: 'small', onclick: () => (location.hash = `#/fill/${encodeURIComponent(formId)}`) }, 'New entry')),
    h('div', { class: 'panel' },
      subs.length
        ? h('table', {},
            h('thead', {}, h('tr', {}, h('th', {}, 'Saved'), h('th', {}, 'Status'), shown.map((c) => h('th', {}, c)), h('th', {}))),
            h('tbody', {}, subs.map((s) =>
              h('tr', {},
                h('td', {}, fmtDate(s.savedAt)),
                h('td', {}, h('span', { class: 'badge' + (s.status === 'complete' ? ' ok' : ' grey') }, s.status)),
                shown.map((c) => h('td', {}, cell(s.data?.[c]))),
                h('td', { class: 'actions' },
                  h('button', { class: 'link', onclick: () => (location.hash = `#/fill/${encodeURIComponent(formId)}/${encodeURIComponent(s.name)}`) }, 'Open'),
                  h('button', { class: 'link', onclick: download(s.name) }, 'XML'),
                  h('button', { class: 'link', title: 'Open this entry and save its answers as a test scenario', onclick: () => {
                    openScenariosOnLoad = true;
                    location.hash = `#/fill/${encodeURIComponent(formId)}/${encodeURIComponent(s.name)}`;
                  } }, 'Save as scenario'),
                  h('button', { class: 'link danger', onclick: async () => {
                    if (!confirm('Delete this test entry?')) return;
                    await api(`/api/forms/${encodeURIComponent(formId)}/submissions/${encodeURIComponent(s.name)}`, { method: 'DELETE' });
                    route();
                  } }, 'Delete'))
              ))))
        : h('div', { class: 'empty' }, 'No test entries yet.'))
  );
}

// ---------------------------------------------------------------------------

(async () => {
  try {
    config = await api('/api/config');
  } catch {
    /* server not reachable */
  }
  setAccount();
  route();
  // Tells the local server this window is open; the installed app quits when the last window closes.
  if (config?.exitWhenClosed && window.EventSource) new EventSource('/api/events');
})();
