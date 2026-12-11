// Synthetic data page: fill a form many times with an AI agent (realistic
// respondents described by profiles, steered by testing objectives) or with random
// answers (brute force), then export a Kobo-style CSV and a report of what broke.
// Kept apart from the fill / test entries pages: runs are stored under
// ~/.kobo-tester/synthetic/<form>/ and never mixed with hand-made test entries.

import { FormSession } from './form.js';
import { parseXML, stripWhitespace } from './xml.js';
import { formatDate } from './xpath.js';
import {
  makeRng,
  runInterview,
  finalFindings,
  formOverview,
  coverage,
  summarizeFindings,
  AGENT_SCHEMA,
  interviewerSystem,
  plannerSystem,
  planMessage,
  planSchema,
  rosterMapSystem,
  rosterMapMessage,
  checkRosterMap,
  ROSTER_MAP_SCHEMA,
  householdPlanNote,
  householdText,
  householdPrefill,
} from './synth.js';
import { koboCsv } from './koboexport.js';
import { findingTitle, levelName, findingsRows, FINDINGS_COLUMNS, reportSheets } from './synthreport.js';
import { xlsxWorkbook, toCsv } from './xlsx.js';

const PLAN_CHUNK = 20;
let active = null; // the run in progress (survives navigating to a run's report and back)

// Closing the window stops a run; ask first.
if (typeof window !== 'undefined') {
  window.addEventListener('beforeunload', (e) => {
    if (active?.running) e.preventDefault();
  });
}

export async function syntheticPage(formId, runId, deps) {
  const { api, h, page, toast, busy, fmtDate, loadForm } = deps;
  const loaded = await loadForm(formId);
  if (loaded.formError) {
    page(h('div', { class: 'panel' }, h('h2', {}, 'Could not read this form'), h('pre', {}, loaded.formError.message)));
    return;
  }
  if (runId) return runReport(formId, runId, loaded, deps);

  const { form, meta } = loaded;
  const [ai, runs] = await Promise.all([api('/api/ai/config'), api(`/api/forms/${encodeURIComponent(formId)}/synthetic`)]);
  const local = ai.status.local;
  const aiReady = ai.status.ready;
  const aiName = ai.status.label;

  // ---- settings form --------------------------------------------------------
  const saved = JSON.parse(localStorage.getItem('synthPrefs') || '{}')[formId] || {};
  const today = new Date();
  const weekAgo = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 6);
  const method = h('select', {},
    h('option', { value: 'ai', selected: saved.method !== 'random' }, 'AI agent (realistic respondents)'),
    h('option', { value: 'random', selected: saved.method === 'random' }, 'Brute force (random answers, no AI)'));
  const count = h('input', { type: 'number', min: '1', max: '5000', value: String(saved.count || 10) });
  const profiles = h('textarea', { rows: 5, placeholder: 'Who the respondents are, e.g.\n- 60% rural farming households in Borno, 40% displaced households in camps\n- about 1 in 10 refuses consent\n- household sizes from 1 to 15; some female-headed households' }, saved.profiles || '');
  const objectives = h('textarea', { rows: 4, placeholder: 'What to test, e.g.\n- take every branch of the eligibility questions\n- try out-of-range ages and dates to check the constraints\n- very large households (repeat with 15+ members)' }, saved.objectives || '');
  const langSel = form.languages.length > 1 ? h('select', {}, form.languages.map((l) => h('option', { value: l, selected: l === (saved.language || form.defaultLanguage) }, l))) : null;
  const dateFrom = h('input', { type: 'date', value: saved.dateFrom || formatDate(weekAgo) });
  const dateTo = h('input', { type: 'date', value: saved.dateTo || formatDate(today) });
  const minLen = h('input', { type: 'number', min: '1', value: String(saved.minLen || 20), class: 'num-input' });
  const maxLen = h('input', { type: 'number', min: '1', value: String(saved.maxLen || 45), class: 'num-input' });
  const parallel = h('input', { type: 'number', min: '1', max: '16', value: String(saved.parallel || (local ? 1 : 4)) });
  const batch = h('input', { type: 'number', min: '1', max: '200', value: String(saved.batch || 25) });
  const maxTurns = h('input', { type: 'number', min: '1', max: '500', value: String(saved.maxTurns || 40) });
  const seed = h('input', { type: 'text', placeholder: 'blank = new random seed', value: saved.seed || '' });
  const sep = h('select', {}, h('option', { value: ';', selected: saved.sep !== ',' }, 'Semicolon ; (Kobo default)'), h('option', { value: ',', selected: saved.sep === ',' }, 'Comma ,'));
  const username = h('input', { type: 'text', value: saved.username ?? (deps.config.username || ''), placeholder: 'enumerator username (_submitted_by)' });

  // Brute force: how hard to steer towards answers that open up more of the form.
  const explore = h('input', { type: 'range', min: '0', max: '100', step: '5', value: String(saved.explore ?? 80), class: 'explore-range' });
  const exploreOut = h('strong', { class: 'explore-out' });
  const exploreHint = h('div', { class: 'muted small' });
  const syncExplore = () => {
    const v = +explore.value;
    exploreOut.textContent = `${v}%`;
    exploreHint.textContent =
      v === 0
        ? 'Every answer is picked at random, so screening questions end most interviews early.'
        : v === 100
          ? 'Always looks ahead: picks the answers that open the most of the form. Screen-out answers are almost never chosen.'
          : `For ${v}% of the questions the form branches on, brute force tries each kind of answer and keeps the one that opens the most of the form; the rest are picked at random, so screen-outs and skipped sections still happen.`;
  };
  explore.addEventListener('input', syncExplore);
  syncExplore();
  const randomOnly = h('div', {},
    h('div', { class: 'field' },
      h('span', {}, 'Go deeper into the form'),
      h('div', { class: 'row' }, h('span', { class: 'muted small' }, 'random'), explore, h('span', { class: 'muted small' }, 'deepest'), exploreOut),
      exploreHint));

  // Guidance for the turn limit: what one turn covers, how big this form is, and what the
  // last AI run on it actually did.
  const qs = countQuestions(form);
  const lastAi = runs.find((r) => r.method === 'ai' && r.turnStats);
  const turnNote = h('div', { class: 'muted small synth-note' });
  const syncTurnNote = () => {
    const b = Math.max(1, parseInt(batch.value, 10) || 25);
    const t = Math.max(1, parseInt(maxTurns.value, 10) || 40);
    const per = lastAi?.turnStats.perTurn;
    const guess = per || Math.min(b, 7);
    turnNote.replaceChildren(
      h('div', {}, `One turn is one request to the AI model with up to ${b} questions on it. Turns usually hold fewer: a turn ends where a repeat group gets its size and before a question whose choices depend on earlier answers, so long forms with rosters and cascading lists often average 5–10 answers per turn.`),
      h('div', {}, `This form has ${qs.once.toLocaleString()} questions asked once${qs.inRepeats ? ` and ${qs.inRepeats.toLocaleString()} asked again for each entry of a repeat group` : ''} (skip logic hides many of them in any one interview).`),
      per
        ? h('div', {}, `Your last AI run on this form (${fmtDate(lastAi.createdAt)}) averaged ${per} answers per turn; its longest interview had ${lastAi.turnStats.longest.toLocaleString()} answers${lastAi.turnStats.hitLimit ? `, and ${lastAi.turnStats.hitLimit} of ${lastAi.turnStats.interviews} interviews ran out of turns` : ', and none ran out of turns'}.`)
        : null,
      h('div', {}, `At about ${guess} answers per turn, ${t} turns cover roughly ${(guess * t).toLocaleString()} answers. Set the limit to about the number of answers a full interview needs ÷ ${guess}; when it runs out, the rest of the interview is filled with random answers and the report notes it. More turns means more requests and higher cost.`)
    );
  };
  batch.addEventListener('input', syncTurnNote);
  maxTurns.addEventListener('input', syncTurnNote);
  syncTurnNote();

  const planHousehold = h('input', { type: 'checkbox', checked: saved.planHousehold ?? true });
  const aiOnly = h('div', {},
    h('label', { class: 'field' }, h('span', {}, 'Respondent profiles'), profiles),
    h('label', { class: 'field' }, h('span', {}, 'Testing objectives'), objectives),
    h('label', { class: 'check-row' }, planHousehold,
      h('span', {}, h('strong', {}, 'Plan each household’s members up front. '),
        h('span', { class: 'muted small' }, 'Before the interviews, the AI finds the roster questions (name, age, sex, relationship, birth date) and lists each household’s members in its plan; those answers are then entered directly instead of being asked turn by turn. Faster and cheaper on forms with a household roster; one extra request per run.'))),
    h('p', { class: 'help field-note' }, 'Model: ', aiName, ' · ', h('a', { href: '#/settings' }, 'change in Settings'),
      aiReady ? null : h('span', { class: 'bad' }, ` · ${ai.status.problem} first`)));
  const syncMethod = () => {
    aiOnly.hidden = method.value !== 'ai';
    randomOnly.hidden = method.value === 'ai';
    turnNote.hidden = method.value !== 'ai';
  };
  method.addEventListener('change', syncMethod);
  syncMethod();

  const settings = () => ({
    method: method.value,
    explore: Math.max(0, Math.min(100, +explore.value || 0)),
    planHousehold: planHousehold.checked,
    count: Math.max(1, Math.min(5000, parseInt(count.value, 10) || 1)),
    profiles: profiles.value.trim(),
    objectives: objectives.value.trim(),
    language: langSel?.value || form.defaultLanguage || '',
    dateFrom: dateFrom.value,
    dateTo: dateTo.value,
    minLen: Math.max(1, +minLen.value || 20),
    maxLen: Math.max(+minLen.value || 1, +maxLen.value || 45),
    parallel: Math.max(1, Math.min(16, parseInt(parallel.value, 10) || 1)),
    batch: Math.max(1, parseInt(batch.value, 10) || 25),
    maxTurns: Math.max(1, parseInt(maxTurns.value, 10) || 40),
    seed: seed.value.trim(),
    sep: sep.value,
    username: username.value.trim(),
  });

  // ---- progress -------------------------------------------------------------
  const progressPanel = h('div', { class: 'panel', hidden: true });
  const startBtn = h('button', {}, 'Start');

  const drawProgress = () => {
    if (!active || active.formId !== formId) {
      progressPanel.hidden = true;
      startBtn.disabled = false;
      return;
    }
    const a = active;
    startBtn.disabled = a.running;
    progressPanel.hidden = false;
    const pct = a.total ? Math.round((100 * a.done) / a.total) : 0;
    const tok = a.usage.input + a.usage.cacheRead + a.usage.cacheWrite;
    progressPanel.replaceChildren(
      h('div', { class: 'row' },
        h('h2', { class: 'flush' }, a.running ? 'Running…' : a.stopped ? 'Stopped' : 'Finished'),
        h('span', { class: 'spacer' }),
        a.running ? h('button', { class: 'danger small', onclick: () => { a.controller.abort(); a.status = 'Stopping after the interviews in progress…'; drawProgress(); } }, 'Stop') : null,
        !a.running && a.runId ? h('a', { href: `#/synth/${encodeURIComponent(formId)}/${a.runId}` }, h('button', { class: 'small' }, 'View report')) : null),
      h('div', { class: 'synth-bar' }, h('div', { style: `width:${pct}%` })),
      h('div', { class: 'muted small' }, `${a.status} · ${a.done} of ${a.total} interviews${a.failed ? ` · ${a.failed} failed` : ''}${tok || a.usage.output ? ` · tokens: ${tok.toLocaleString()} in (${a.usage.cacheRead.toLocaleString()} from cache), ${a.usage.output.toLocaleString()} out` : ''}`),
      a.lines.length ? h('ul', { class: 'synth-log' }, a.lines.slice(-12).map((l) => h('li', { class: l.level || '' }, l.text))) : null
    );
  };
  if (active?.formId === formId) active.redraw = drawProgress;

  startBtn.addEventListener('click', () => {
    const s = settings();
    const all = JSON.parse(localStorage.getItem('synthPrefs') || '{}');
    all[formId] = s;
    localStorage.setItem('synthPrefs', JSON.stringify(all));
    if (s.method === 'ai' && !aiReady) return toast(`AI agent: ${ai.status.problem} in Settings first.`, { error: true });
    if (s.dateTo < s.dateFrom) return toast('The fieldwork end date is before the start date.', { error: true });
    if (active?.running) return toast('A run is already in progress.', { error: true });
    startRun(s, { formId, loaded, ai, deps, onUpdate: drawProgress }).catch((e) => {
      toast(e.message, { error: true, ms: 8000 });
      if (active) {
        active.running = false;
        active.status = `Failed: ${e.message}`;
      }
      drawProgress();
    });
    drawProgress();
  });

  // ---- previous runs --------------------------------------------------------
  const runsTable = runs.length
    ? h('table', {},
        h('thead', {}, h('tr', {}, h('th', {}, 'Started'), h('th', {}, 'Method'), h('th', {}, 'Interviews'), h('th', {}, 'Issues'), h('th', {}, 'Dataset'), h('th', {}))),
        h('tbody', {}, runs.map((r) =>
          h('tr', {},
            h('td', {}, h('a', { href: `#/synth/${encodeURIComponent(formId)}/${r.id}` }, fmtDate(r.createdAt)), r.status !== 'complete' ? h('span', { class: 'badge grey inline' }, r.status) : null),
            h('td', {}, r.method === 'ai' ? `AI · ${r.ai?.model || ''}` : 'Brute force'),
            h('td', {}, `${r.done ?? 0} / ${r.count ?? '?'}`),
            h('td', {}, r.findingCount == null ? '' : r.findingCount ? h('span', { class: 'badge' }, String(r.findingCount)) : h('span', { class: 'badge ok' }, 'none')),
            h('td', {}, (r.files || []).length ? h('a', { href: zipUrl(formId, r.id), download: '' }, `ZIP (${r.files.length} CSV${r.files.length > 1 ? 's' : ''})`) : ''),
            h('td', { class: 'actions' },
              h('button', { class: 'link', onclick: () => (location.hash = `#/synth/${encodeURIComponent(formId)}/${r.id}`) }, 'Report'),
              h('button', { class: 'link danger', onclick: (e) => busy(e.target, async () => {
                if (!confirm('Delete this run and its CSV files?')) return;
                await api(`/api/forms/${encodeURIComponent(formId)}/synthetic/${r.id}`, { method: 'DELETE' });
                deps.route();
              }) }, 'Delete'))))))
    : h('div', { class: 'empty' }, 'No runs yet.');

  const warn = loaded.missingFiles.length
    ? h('div', { class: 'warnings' }, `Missing media files: ${loaded.missingFiles.join(', ')}. Questions that use them will have no choices. Add them on the form's Data panel.`)
    : null;

  page(
    h('div', { class: 'row' },
      h('div', {},
        h('button', { class: 'link back', onclick: () => (location.hash = '#/') }, '← Forms'),
        h('h1', {}, `Synthetic data: ${meta.title || form.title}`),
        h('p', { class: 'sub' }, 'Fill the form automatically, many times over, to test it and to get a dataset in Kobo’s CSV format. Every answer goes through the form’s own skip logic and constraints. Runs are kept separately from your test entries.'))),
    warn,
    h('div', { class: 'panel' },
      h('h2', {}, 'New run'),
      h('div', { class: 'synth-grid' },
        h('label', { class: 'field' }, h('span', {}, 'Method'), method),
        h('label', { class: 'field' }, h('span', {}, 'Number of interviews'), count)),
      aiOnly,
      randomOnly,
      h('div', { class: 'synth-grid' },
        h('div', { class: 'field span-2' }, h('span', {}, 'Fieldwork dates (for start, end and today())'), h('div', { class: 'row' }, dateFrom, '–', dateTo)),
        h('div', { class: 'field' }, h('span', {}, 'Interview length (minutes)'), h('div', { class: 'row' }, minLen, '–', maxLen))),
      langSel ? h('label', { class: 'field' }, h('span', {}, 'Form language'), langSel) : null,
      h('details', { class: 'synth-advanced' },
        h('summary', {}, 'Advanced'),
        h('div', { class: 'synth-grid' },
          h('label', { class: 'field' }, h('span', {}, 'Interviews at the same time'), parallel),
          h('label', { class: 'field' }, h('span', {}, 'Questions per agent turn'), batch),
          h('label', { class: 'field' }, h('span', {}, 'Max agent turns per interview'), maxTurns),
          turnNote,
          h('label', { class: 'field' }, h('span', {}, 'Random seed'), seed),
          h('label', { class: 'field' }, h('span', {}, 'CSV separator'), sep),
          h('label', { class: 'field' }, h('span', {}, 'Submitted by'), username))),
      h('div', { class: 'row' }, startBtn,
        h('span', { class: 'muted small' }, local ? 'The AI model runs on this computer; nothing is sent elsewhere.' : 'AI runs send the form’s questions and the generated answers to the provider you chose in Settings. Brute force runs entirely on this computer.'))),
    progressPanel,
    h('div', { class: 'panel' }, h('h2', {}, 'Runs'), runsTable)
  );
  drawProgress();
}

// How many answers the agent gave per turn, and how many interviews ran out of turns.
function measureTurns(interviews) {
  let answers = 0;
  let turns = 0;
  let hitLimit = 0;
  let longest = 0;
  for (const iv of interviews) {
    if (!iv.turns) continue;
    const n = (iv.log || []).filter((l) => l.by === 'agent').length;
    answers += n;
    turns += iv.turns;
    longest = Math.max(longest, (iv.log || []).length);
    if ((iv.findings || []).some((f) => f.type === 'turn-limit')) hitLimit++;
  }
  return turns ? { perTurn: Math.round((answers / turns) * 10) / 10, interviews: interviews.length, hitLimit, longest } : null;
}

// Questions someone could be asked (calculations and notes left out), split into those
// asked once and those asked again for every entry of a repeat.
function countQuestions(form) {
  let once = 0;
  let inRepeats = 0;
  const walk = (controls, inRepeat) => {
    for (const c of controls) {
      if (c.kind === 'group') walk(c.children, inRepeat);
      else if (c.kind === 'repeat') walk(c.children, true);
      else {
        const b = (c.ref && form.bind(c.ref)) || {};
        if (b.calculate) continue;
        if (c.kind === 'input' && b.readonly && (b.type || 'string') === 'string') continue; // note
        if (inRepeat) inRepeats++;
        else once++;
      }
    }
  };
  walk(form.controls, false);
  return { once, inRepeats };
}

const zipUrl = (formId, runId) => `/api/forms/${encodeURIComponent(formId)}/synthetic/${runId}/zip`;

// ---------------------------------------------------------------------------
// Running
// ---------------------------------------------------------------------------

export async function startRun(s, { formId, loaded, ai, deps, onUpdate }) {
  const { api } = deps;
  const { form, meta } = loaded;
  const a = (active = {
    formId,
    runId: null,
    running: true,
    stopped: false,
    controller: new AbortController(),
    total: s.count,
    done: 0,
    failed: 0,
    status: 'Starting…',
    lines: [],
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    redraw: onUpdate,
  });
  const redraw = () => a.redraw?.();
  const say = (text, level) => {
    a.lines.push({ text, level });
    redraw();
  };
  const addUsage = (u) => {
    for (const k of Object.keys(a.usage)) a.usage[k] += u?.[k] || 0;
  };
  // A dropped connection to the local server (not an error from the provider) is retried
  // once. Only used for requests that are safe to repeat.
  const again = async (f) => {
    try {
      return await f();
    } catch (e) {
      if (!(e instanceof TypeError)) throw e;
      await new Promise((r) => setTimeout(r, 1000));
      return f();
    }
  };
  const chat = async (body) => {
    const r = await again(() => api('/api/ai/chat', { method: 'POST', body }));
    addUsage(r.usage);
    return r;
  };
  const useAI = s.method === 'ai';
  const overview = formOverview(form, { language: s.language });
  const title = meta.title || form.title;
  const seedBase = s.seed ? hashSeed(s.seed) : (Math.random() * 2 ** 31) | 0;

  // 1. Plan one brief per interview.
  let briefs = [];
  let rosterMap = null;
  if (useAI) {
    const effort = ai.effort === 'low' ? 'medium' : ai.effort;
    // 1a. Household planning: find the roster questions once, so the plan can list each
    // household's members and the roster gets filled from it.
    if (s.planHousehold) {
      a.status = 'Finding the household roster in the form';
      redraw();
      const probe = new FormSession(form, { externalData: loaded.makeExternalData(), itemsets: loaded.itemsets, language: s.language || undefined });
      const r = await chat({ purpose: 'plan', system: rosterMapSystem(), effort, schema: ROSTER_MAP_SCHEMA, messages: [{ role: 'user', content: rosterMapMessage(probe, { language: s.language }) }] });
      rosterMap = checkRosterMap(probe, r.json);
      say(
        rosterMap
          ? `Household roster${rosterMap.orderRule ? ` (order: ${rosterMap.orderRule})` : ''}: ${rosterMap.fields.map((f) => `${f.question} (${f.attribute.replace('_', ' ')})`).join(', ')} in ${rosterMap.memberRepeats.join(', ')}`
          : 'No household roster found in this form; planning interviews without one.'
      );
    }
    const system = plannerSystem({ title, overview }) + (rosterMap ? householdPlanNote(rosterMap) : '');
    const schema = planSchema({ household: !!rosterMap });
    for (let from = 1; from <= s.count && !a.controller.signal.aborted; ) {
      const to = Math.min(s.count, from + PLAN_CHUNK - 1);
      a.status = `Planning interviews ${from}–${to} of ${s.count}`;
      redraw();
      const r = await chat({ purpose: 'plan', system, effort, schema, messages: [{ role: 'user', content: planMessage({ total: s.count, from, to, profiles: s.profiles, objectives: s.objectives, previous: briefs.map((b) => b.label) }) }] });
      const got = (r.json.interviews || []).slice(0, to - from + 1);
      if (!got.length) throw new Error('The model returned no interview briefs.');
      briefs.push(...got);
      from += got.length;
    }
    if (a.controller.signal.aborted) {
      a.running = false;
      a.stopped = true;
      a.status = 'Stopped while planning';
      redraw();
      return;
    }
  }

  // 2. Create the run.
  const run = await api(`/api/forms/${encodeURIComponent(formId)}/synthetic`, {
    method: 'POST',
    body: {
      ...s,
      seed: String(seedBase),
      formTitle: title,
      rosterMap,
      formVersion: form.version,
      ai: useAI ? { provider: ai.provider, model: ai.status.model, ...(ai.status.planModel ? { planModel: ai.status.planModel } : {}), ...(ai.provider === 'anthropic' && ai.planEffort ? { planEffort: ai.planEffort } : {}), ...(ai.provider === 'anthropic' ? { effort: ai.effort } : {}) } : null,
      briefs,
    },
  });
  a.runId = run.id;
  const system = useAI ? interviewerSystem({ title, overview, profiles: s.profiles, objectives: s.objectives, language: s.language }) : '';

  // 3. Interviews, a few at a time.
  const results = [];
  let next = 0;
  let consecutiveErrors = 0;
  const from = new Date(s.dateFrom + 'T00:00:00');
  const days = Math.max(0, Math.round((new Date(s.dateTo + 'T00:00:00') - from) / 86400000));
  a.status = 'Interviewing';
  redraw();

  const one = async (index) => {
    const rng = makeRng(seedBase + index * 7919);
    const start = new Date(from.getFullYear(), from.getMonth(), from.getDate() + rng.int(0, days), rng.int(7, 17), rng.int(0, 59), rng.int(0, 59));
    const end = new Date(start.getTime() + rng.int(s.minLen, s.maxLen) * 60000 + rng.int(0, 59) * 1000);
    let t = start;
    const brief = briefs[index - 1];
    const members = rosterMap && Array.isArray(brief?.household) ? brief.household.filter((m) => m && m.name && Number.isFinite(m.age)) : [];
    const rec = {
      index,
      label: brief?.label || `Interview ${index}`,
      profile: brief?.profile || '',
      objective: brief?.objective || '',
      brief: (brief?.brief || '') + (members.length ? `\n\nHousehold members (entered in the roster for you when the interview reaches it, in this order):\n${householdText(members)}` : ''),
      household: members,
      startedAt: start.toISOString(),
      endedAt: end.toISOString(),
    };
    try {
      const session = new FormSession(form, { now: () => new Date(t), random: makeRng(seedBase + index * 7919 + 1), username: s.username, language: s.language || undefined, externalData: loaded.makeExternalData(), itemsets: loaded.itemsets });
      const agent = useAI ? (messages) => chat({ system, messages, schema: AGENT_SCHEMA }) : null;
      const prefill = useAI ? householdPrefill(form, rosterMap, members, { today: start, rng: makeRng(seedBase + index * 7919 + 2) }) : null;
      const r = await runInterview(session, { agent, brief: rec.brief, rng, maxTurns: s.maxTurns, batchSize: s.batch, today: start, explore: (s.explore ?? 0) / 100, prefill, signal: a.controller.signal });
      t = end;
      session.finalize();
      Object.assign(rec, { xml: session.toXML(), data: session.toJSON(), turns: r.turns, log: r.log, findings: [...r.findings, ...finalFindings(session)] });
      consecutiveErrors = 0;
    } catch (e) {
      if (e.name === 'AbortError') return;
      const p = e.partial;
      Object.assign(rec, {
        error: e.message,
        ...(p ? { turns: p.turns, log: p.log } : {}),
        findings: [...(p?.findings || []), { type: 'error', level: 'error', message: p ? `${e.message} (after ${p.turns} turn${p.turns === 1 ? '' : 's'}, ${p.log.length} answers)` : e.message }],
      });
      a.failed++;
      // Billing and key problems won't fix themselves: stop now instead of failing every interview.
      if (/credit balance|billing|insufficient_quota|quota exceeded|rejected the API key|API key not valid|invalid x-api-key/i.test(e.message)) {
        a.controller.abort();
        say(`Stopping: ${e.message}`, 'bad');
      } else if (++consecutiveErrors >= 3) {
        a.controller.abort();
        say(`Stopping: 3 interviews in a row failed (${e.message})`, 'bad');
      }
    }
    try {
      // Saved under its number, so saving twice is harmless.
      await again(() => api(`/api/forms/${encodeURIComponent(formId)}/synthetic/${run.id}/interviews`, { method: 'POST', body: rec }));
    } catch (e) {
      say(`#${index}: could not save the interview (${e.message})`, 'bad');
      rec.findings = [...(rec.findings || []), { type: 'error', level: 'error', message: `Could not save this interview: ${e.message}` }];
    }
    results.push(rec);
    a.done++;
    const warns = rec.findings.filter((f) => f.level !== 'info').length;
    say(`#${index} ${rec.label}: ${rec.error ? `failed: ${rec.error}` : warns ? `${warns} issue${warns === 1 ? '' : 's'}` : 'ok'}`, rec.error ? 'bad' : warns ? 'warn' : '');
  };
  const worker = async () => {
    while (next < s.count && !a.controller.signal.aborted) await one(++next);
  };
  await Promise.all(Array.from({ length: Math.min(s.parallel, s.count) }, worker));

  // 4. Export and report.
  a.status = 'Writing the CSV files';
  redraw();
  results.sort((x, y) => x.index - y.index);
  const ok = results.filter((r) => r.xml);
  const files = koboCsv(form, ok.map((r) => ({ xml: r.xml, submittedAt: r.endedAt, submittedBy: s.username })), {
    sep: s.sep,
    version: meta.deployedVersion || meta.koboVersion || form.version || '',
    baseName: title,
  });
  for (const f of files) {
    await api(`/api/forms/${encodeURIComponent(formId)}/synthetic/${run.id}/files/${encodeURIComponent(f.filename)}`, { method: 'PUT', raw: f.csv, headers: { 'Content-Type': 'text/csv' } });
  }
  const report = {
    findings: summarizeFindings(results),
    coverage: coverage(form, ok.map((r) => stripWhitespace(parseXML(r.xml)))),
    usage: a.usage,
  };
  a.stopped = a.controller.signal.aborted;
  const turnStats = useAI ? measureTurns(results) : null;
  await api(`/api/forms/${encodeURIComponent(formId)}/synthetic/${run.id}`, {
    method: 'PUT',
    body: { turnStats, status: a.stopped ? 'stopped' : 'complete', done: results.length, failed: a.failed, files: files.map(({ table, filename, rows }) => ({ table, filename, rows })), report, finishedAt: new Date().toISOString() },
  });
  a.running = false;
  a.status = `${a.stopped ? 'Stopped' : 'Done'}: ${ok.length} interview${ok.length === 1 ? '' : 's'} exported`;
  redraw();
  deps.toast(a.status);
  // Still on this form's page: redraw it so the new run is listed.
  if (typeof location !== 'undefined' && location.hash === `#/synth/${encodeURIComponent(formId)}`) deps.route?.();
}

function hashSeed(s) {
  let x = 2166136261;
  for (const ch of String(s)) x = Math.imul(x ^ ch.charCodeAt(0), 16777619);
  return x >>> 0;
}

// ---------------------------------------------------------------------------
// Report of one run
// ---------------------------------------------------------------------------

async function runReport(formId, runId, loaded, deps) {
  const { api, h, page, fmtDate } = deps;
  const run = await api(`/api/forms/${encodeURIComponent(formId)}/synthetic/${encodeURIComponent(runId)}`);
  const report = run.report || { findings: summarizeFindings(run.interviews), coverage: null };
  const ivLink = (n) => h('a', { href: `#iv-${n}`, onclick: (e) => { e.preventDefault(); document.getElementById(`iv-${n}`)?.scrollIntoView({ behavior: 'smooth' }); document.getElementById(`iv-${n}`)?.setAttribute('open', ''); } }, `#${n}`);
  const usage = report.usage;

  const findingsTable = report.findings.length
    ? h('div', { class: 'table-scroll' },
        h('table', { class: 'synth-findings' },
          h('colgroup', {}, h('col', { class: 'c-finding' }), h('col', { class: 'c-question' }), h('col', { class: 'c-detail' }), h('col', { class: 'c-interviews' })),
          h('thead', {}, h('tr', {}, h('th', {}, 'Finding'), h('th', {}, 'Question'), h('th', {}, 'Detail'), h('th', {}, 'Interviews'))),
          h('tbody', {}, report.findings.map((f) =>
            h('tr', { class: f.level },
              h('td', {}, h('div', { class: 'finding-name' }, h('span', { class: `level-dot ${f.level}`, title: levelName(f.level) }), h('span', {}, findingTitle(f.type)))),
              h('td', {}, f.id ? h('code', {}, f.id.split('/').flatMap((part, i, all) => (i < all.length - 1 ? [part + '/', h('wbr')] : [part]))) : h('span', { class: 'muted' }, '—')), // wrap after a /, not mid-name
              h('td', { class: 'finding-detail' }, f.message),
              h('td', {},
                h('div', { class: 'iv-count' }, `${f.interviews.length} interview${f.interviews.length === 1 ? '' : 's'}`),
                h('div', { class: 'iv-links' }, f.interviews.slice(0, 8).map((n) => ivLink(n)), f.interviews.length > 8 ? h('span', { class: 'muted' }, `+${f.interviews.length - 8} more`) : null)))))))
    : h('div', { class: 'empty' }, 'No findings.');

  // Exports: the findings table as CSV, and the whole report as an Excel workbook.
  const fileBase = `${String(run.formTitle || loaded.form.title || formId).replace(/[\\/:*?"<>|]+/g, '_').trim() || 'form'}_${run.id}`;
  const download = (data, type, filename) => {
    const url = URL.createObjectURL(new Blob([data], { type }));
    const link = h('a', { href: url, download: filename });
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  const exportFindingsCsv = () => download(toCsv(FINDINGS_COLUMNS, findingsRows(report.findings)), 'text/csv;charset=utf-8', `${fileBase}_findings.csv`);
  const exportXlsx = () =>
    download(xlsxWorkbook(reportSheets(run, report)), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', `${fileBase}_report.xlsx`);

  const cov = report.coverage;
  const coverageEl = cov
    ? h('div', {},
        h('p', {}, cov.neverAnswered.length ? `${cov.neverAnswered.length} question${cov.neverAnswered.length === 1 ? ' was' : 's were'} never answered in any interview (never shown, or always left blank):` : 'Every question was answered in at least one interview ✓'),
        cov.neverAnswered.length ? h('div', { class: 'synth-chips' }, cov.neverAnswered.map((q) => h('code', {}, q))) : null,
        cov.unusedChoices.length ? h('p', {}, 'Choices never picked:') : null,
        cov.unusedChoices.length ? h('ul', { class: 'small' }, cov.unusedChoices.map((c) => h('li', {}, h('code', {}, c.id), ': ', c.values.join(', ')))) : null)
    : null;

  const openInForm = (iv) => deps.openInForm(formId, { name: `Synthetic #${iv.index}: ${iv.label}`, xml: iv.xml });
  const downloadXml = (iv) => {
    const url = URL.createObjectURL(new Blob([iv.xml], { type: 'application/xml' }));
    const link = h('a', { href: url, download: `${formId}-synthetic-${iv.index}.xml` });
    document.body.append(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  };

  const interviews = run.interviews.map((iv) => {
    const warns = (iv.findings || []).filter((f) => f.level !== 'info');
    return h('details', { class: 'synth-iv', id: `iv-${iv.index}` },
      h('summary', {},
        h('strong', {}, `#${iv.index} ${iv.label}`),
        iv.error ? h('span', { class: 'badge danger-badge' }, 'failed') : warns.length ? h('span', { class: 'badge' }, `${warns.length} issue${warns.length === 1 ? '' : 's'}`) : h('span', { class: 'badge ok' }, 'ok'),
        iv.objective ? h('span', { class: 'muted small' }, ` ${iv.objective}`) : null),
      iv.brief ? h('p', { class: 'small pre-line' }, iv.brief) : null,
      h('div', { class: 'muted small' }, [`started ${fmtDate(iv.startedAt)}`, iv.turns != null ? `${iv.turns} turn${iv.turns === 1 ? '' : 's'}${run.method === 'ai' && iv.turns ? ` (${Math.round(((iv.log || []).filter((l) => l.by === "agent").length / iv.turns) * 10) / 10} answers per turn)` : ''}` : '', (iv.log || []).some((l) => l.by === 'plan') ? `${(iv.log || []).filter((l) => l.by === 'plan' && l.ok).length} answers from the household plan` : '', iv.profile ? `profile: ${iv.profile}` : ''].filter(Boolean).join(' · ')),
      iv.findings?.length ? h('ul', { class: 'small' }, iv.findings.map((f) => h('li', { class: f.level }, `${findingTitle(f.type)}${f.id ? ` (${f.id})` : ''}: ${f.message}`))) : null,
      iv.log?.length
        ? h('details', { class: 'small' }, h('summary', {}, `Answers (${iv.log.length})`),
            h('table', { class: 'synth-answers' }, h('tbody', {}, iv.log.map((l) => h('tr', { class: l.ok ? '' : 'rejected' }, h('td', {}, h('code', {}, l.id)), h('td', {}, l.value), h('td', { class: 'muted' }, l.by + (l.expectReject ? ' (testing)' : '')), h('td', { class: 'muted' }, l.ok ? '' : l.error || 'rejected'))))))
        : null,
      iv.xml ? h('div', { class: 'row gap-top' },
        h('button', { class: 'small secondary', title: 'Open these answers in the form (as a new, unsaved entry)', onclick: () => openInForm(iv) }, 'Open in form'),
        h('button', { class: 'small secondary', onclick: () => downloadXml(iv) }, 'XML')) : null);
  });

  page(
    h('button', { class: 'link back', onclick: () => (location.hash = `#/synth/${encodeURIComponent(formId)}`) }, '← Synthetic data'),
    h('div', { class: 'row report-head' },
      h('h1', {}, `${run.formTitle || loaded.form.title}: ${run.method === 'ai' ? 'AI agent' : 'brute force'} run`),
      h('span', { class: 'spacer' }),
      h('button', { class: 'small', title: 'Summary, findings, coverage, interviews, issues, answers and dataset files, each on its own sheet', onclick: exportXlsx }, 'Export report (.xlsx)')),
    h('p', { class: 'sub' },
      [`${fmtDate(run.createdAt)}`, `${run.done ?? run.interviews.length} of ${run.count} interviews`, run.status, run.ai ? `model ${run.ai.model}${run.ai.planModel ? ` (planning: ${run.ai.planModel})` : ''}` : '', run.method !== 'ai' && run.explore != null ? `go deeper ${run.explore}%` : '', `seed ${run.seed}`].filter(Boolean).join(' · ')),
    h('div', { class: 'panel' },
      h('h2', {}, 'Dataset'),
      (run.files || []).length
        ? h('div', {},
            h('a', { href: zipUrl(formId, run.id), download: '' }, h('button', { class: 'small' }, 'Download dataset (.zip)')),
            h('ul', { class: 'muted small file-list' }, run.files.map((f) => h('li', {}, `${f.filename}: ${f.rows} rows`))))
        : h('div', { class: 'muted' }, 'No CSV yet (the run did not finish).'),
      h('p', { class: 'muted small' }, `Same columns as Kobo’s CSV export with XML values and headers, “${run.sep || ';'}” separated. Each repeat group is a separate file linked by _parent_index, like the sheets of Kobo’s XLS export.`),
      usage && (usage.input || usage.output) ? h('p', { class: 'muted small' }, `Tokens: ${(usage.input + usage.cacheRead + usage.cacheWrite).toLocaleString()} input (${usage.cacheRead.toLocaleString()} from cache), ${usage.output.toLocaleString()} output.`) : null),
    run.method === 'ai' && (run.profiles || run.objectives)
      ? h('div', { class: 'panel' },
          run.profiles ? h('div', {}, h('h3', {}, 'Respondent profiles'), h('pre', { class: 'synth-pre' }, run.profiles)) : null,
          run.objectives ? h('div', {}, h('h3', {}, 'Testing objectives'), h('pre', { class: 'synth-pre' }, run.objectives)) : null)
      : null,
    h('div', { class: 'panel' },
      h('div', { class: 'row panel-head' },
        h('h2', {}, `Findings${report.findings.length ? ` (${report.findings.length})` : ''}`),
        h('span', { class: 'spacer' }),
        report.findings.length ? h('button', { class: 'small secondary', title: 'Download the findings table as a CSV file', onclick: exportFindingsCsv }, 'Export CSV') : null),
      findingsTable),
    coverageEl ? h('div', { class: 'panel' }, h('h2', {}, 'Coverage'), coverageEl) : null,
    h('div', { class: 'panel' }, h('h2', {}, `Interviews (${run.interviews.length})`), interviews.length ? interviews : h('div', { class: 'empty' }, 'None.'))
  );
}
