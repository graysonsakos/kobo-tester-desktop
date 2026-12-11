// The report of a synthetic-data run as tables, for the CSV and Excel exports.
// Pure functions (no DOM), so they can be tested in Node.

export const FINDING_TITLES = {
  error: 'Interview failed',
  'plan-rejected': 'Planned answer rejected',
  'expression-error': 'Expression error',
  'invalid-at-end': 'Problem in the finished entry',
  'no-choices': 'Required question with no choices',
  'no-valid-value': 'No value passes the checks',
  'constraint-accepted': 'Invalid value accepted',
  'constraint-rejected': 'Invalid value rejected (as expected)',
  'answer-rejected': 'Agent answer rejected',
  fallback: 'Random value used',
  'turn-limit': 'Turn limit reached',
  'agent-note': 'Agent observation',
};

export const LEVEL_NAMES = { error: 'Error', warn: 'Warning', info: 'Info' };

export const findingTitle = (type) => FINDING_TITLES[type] || type;
export const levelName = (level) => LEVEL_NAMES[level] || level || '';

// "2026-12-11 14:05" in local time (sorts and filters well in a spreadsheet).
export function stamp(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export const FINDINGS_COLUMNS = ['Level', 'Finding', 'Question', 'Detail', 'Interviews affected', 'Interview numbers', 'Type'];

export function findingsRows(findings) {
  return (findings || []).map((f) => [levelName(f.level), findingTitle(f.type), f.id || '', f.message || '', f.interviews.length, f.interviews.join(', '), f.type]);
}

const agentAnswers = (iv) => (iv.log || []).filter((l) => l.by === 'agent').length;

// One sheet per section of the report page, plus the detail behind it.
export function reportSheets(run, report) {
  const interviews = run.interviews || [];
  const usage = report.usage;
  const summary = [
    ['Form', run.formTitle || ''],
    ['Run', run.id || ''],
    ['Started', stamp(run.createdAt)],
    ['Finished', stamp(run.finishedAt)],
    ['Status', run.status || ''],
    ['Method', run.method === 'ai' ? 'AI agent' : 'Brute force'],
    ...(run.ai ? [['Model', run.ai.model || ''], ...(run.ai.planModel ? [['Planning model', run.ai.planModel]] : []), ...(run.ai.effort ? [['Effort', run.ai.effort]] : [])] : []),
    ...(run.method !== 'ai' && run.explore != null ? [['Go deeper', `${run.explore}%`]] : []),
    ['Interviews requested', run.count ?? ''],
    ['Interviews done', run.done ?? interviews.length],
    ['Interviews failed', run.failed ?? interviews.filter((iv) => iv.error).length],
    ['Findings', (report.findings || []).length],
    ['Seed', run.seed ?? ''],
    ...(run.language ? [['Form language', run.language]] : []),
    ...(run.dateFrom ? [['Fieldwork dates', `${run.dateFrom} to ${run.dateTo}`]] : []),
    ...(run.minLen ? [['Interview length (minutes)', `${run.minLen} to ${run.maxLen}`]] : []),
    ...(run.method === 'ai' ? [['Questions per agent turn', run.batch ?? ''], ['Max agent turns', run.maxTurns ?? '']] : []),
    ...(run.turnStats ? [['Answers per turn (average)', run.turnStats.perTurn], ['Interviews that ran out of turns', run.turnStats.hitLimit]] : []),
    ...(usage && (usage.input || usage.output)
      ? [['Input tokens', usage.input + usage.cacheRead + usage.cacheWrite], ['Input tokens from cache', usage.cacheRead], ['Output tokens', usage.output]]
      : []),
    ...(run.profiles ? [['Respondent profiles', run.profiles]] : []),
    ...(run.objectives ? [['Testing objectives', run.objectives]] : []),
  ];

  const cov = report.coverage;
  const coverageRows = cov
    ? [
        ...cov.neverAnswered.map((q) => [q, 'Never answered', '']),
        ...cov.unusedChoices.map((c) => [c.id, 'Choices never picked', c.values.join(', ')]),
      ]
    : [];

  const ivRows = interviews.map((iv) => {
    const issues = (iv.findings || []).filter((f) => f.level !== 'info').length;
    return [
      iv.index,
      iv.label || '',
      iv.error ? 'Failed' : issues ? 'Issues' : 'OK',
      issues,
      iv.objective || '',
      iv.profile || '',
      stamp(iv.startedAt),
      stamp(iv.endedAt),
      iv.turns ?? '',
      (iv.log || []).length,
      run.method === 'ai' && iv.turns ? Math.round((agentAnswers(iv) / iv.turns) * 10) / 10 : '',
      iv.error || '',
      iv.brief || '',
    ];
  });

  const issueRows = interviews.flatMap((iv) =>
    (iv.findings || []).map((f) => [iv.index, iv.label || '', levelName(f.level), findingTitle(f.type), f.id || '', f.message || ''])
  );

  const answerRows = interviews.flatMap((iv) =>
    (iv.log || []).map((l) => [iv.index, l.id, l.value ?? '', l.by || '', l.expectReject ? 'yes' : '', l.ok ? 'yes' : 'no', l.ok ? '' : l.error || 'rejected'])
  );

  return [
    { name: 'Summary', columns: ['Setting', 'Value'], rows: summary, maxWidths: [34, 100] },
    { name: 'Findings', columns: FINDINGS_COLUMNS, rows: findingsRows(report.findings), maxWidths: [10, 34, 40, 80, 12, 40, 22] },
    { name: 'Coverage', columns: ['Question', 'Problem', 'Choices never picked'], rows: coverageRows, maxWidths: [50, 22, 80] },
    { name: 'Interviews', columns: ['#', 'Label', 'Result', 'Issues', 'Objective', 'Profile', 'Started', 'Ended', 'Turns', 'Answers', 'Answers per turn', 'Error', 'Brief'], rows: ivRows, maxWidths: [6, 36, 9, 8, 50, 40, 17, 17, 7, 9, 10, 50, 80] },
    { name: 'Interview issues', columns: ['#', 'Interview', 'Level', 'Finding', 'Question', 'Detail'], rows: issueRows, maxWidths: [6, 36, 10, 34, 40, 90] },
    { name: 'Answers', columns: ['#', 'Question', 'Value', 'Answered by', 'Testing a rejection', 'Accepted', 'Error'], rows: answerRows, maxWidths: [6, 50, 50, 12, 10, 10, 60] },
    { name: 'Dataset files', columns: ['File', 'Table', 'Rows'], rows: (run.files || []).map((f) => [f.filename, f.table, f.rows]), maxWidths: [60, 40, 10] },
  ];
}
