// Label formatting, as in Enketo and ODK Collect:
//   **bold** __bold__  *italic* _italic_  # Heading … ###### Heading
//   [link text](https://…)   "* item" / "- item" / "1. item" lists   line breaks
//   inline HTML: <span style="color:…; font-family:…">, <b>, <i>, <u>, <br>, <font color> …
//   \* \_ \# escape a character.
//
// formatLabel(segments) returns an HTML string that is safe to assign to innerHTML:
// every tag in it is either generated here or a whitelisted tag rebuilt with
// sanitized attributes, and all other text is escaped. Output values (the answers
// shown through ${field} references) are always inserted as plain text, so a
// respondent typing "<b>" or "**" can't change formatting.
//
// segments: [{ text }] for label text and [{ value }] for evaluated outputs.

const ALLOWED_TAGS = new Set([
  'span', 'font', 'b', 'strong', 'i', 'em', 'u', 's', 'strike', 'del', 'sup', 'sub', 'small', 'big',
  'br', 'p', 'div', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'a', 'mark', 'code', 'blockquote',
]);
const VOID_TAGS = new Set(['br']);
const ALLOWED_STYLES = new Set([
  'color', 'background-color', 'font-family', 'font-size', 'font-weight', 'font-style', 'text-decoration', 'text-align',
]);

const OUT_OPEN = '';
const OUT_CLOSE = '';
const TAG_OPEN = '';
const TAG_CLOSE = '';

const NAMED_ENTITIES = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", hellip: '…', ndash: '–', mdash: '—', copy: '©', reg: '®', deg: '°', laquo: '«', raquo: '»' };

function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (m, e) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return code > 0 && code < 0x110000 ? String.fromCodePoint(code) : m;
    }
    return NAMED_ENTITIES[e.toLowerCase()] ?? m;
  });
}

export function escapeHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function sanitizeStyle(style) {
  const out = [];
  for (const decl of String(style).split(';')) {
    const i = decl.indexOf(':');
    if (i === -1) continue;
    const prop = decl.slice(0, i).trim().toLowerCase();
    const value = decl.slice(i + 1).trim();
    if (!ALLOWED_STYLES.has(prop)) continue;
    if (!/^[#\w\s,.%'"()+-]+$/.test(value) || /url\s*\(|expression|javascript/i.test(value)) continue;
    out.push(`${prop}: ${value}`);
  }
  return out.join('; ');
}

function safeUrl(url) {
  const u = decodeEntities(String(url).trim());
  return /^(https?:|mailto:|tel:)/i.test(u) ? u : null;
}

function parseAttrs(src) {
  const attrs = {};
  const re = /([a-zA-Z_:][-\w:.]*)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
  let m;
  while ((m = re.exec(src))) attrs[m[1].toLowerCase()] = m[2] ?? m[3] ?? m[4] ?? '';
  return attrs;
}

// Rebuild a whitelisted tag with only safe attributes.
function buildTag(name, attrString, closing) {
  if (closing) return VOID_TAGS.has(name) ? '' : `</${name}>`;
  const a = parseAttrs(attrString || '');
  const out = [];
  if (a.style) {
    const style = sanitizeStyle(decodeEntities(a.style));
    if (style) out.push(`style="${escapeHtml(style)}"`);
  }
  if (name === 'font') {
    if (a.color && /^#?[\w]+$/.test(a.color)) out.push(`color="${escapeHtml(a.color)}"`);
    if (a.face && /^[\w\s,'"-]+$/.test(a.face)) out.push(`face="${escapeHtml(a.face)}"`);
  }
  if (name === 'a') {
    const href = a.href ? safeUrl(a.href) : null;
    if (href) out.push(`href="${escapeHtml(href)}"`, 'target="_blank"', 'rel="noopener noreferrer"');
  }
  return `<${name}${out.length ? ' ' + out.join(' ') : ''}>`;
}

// Inline markdown on already-escaped text (tags and outputs are placeholders here).
function inline(s, tags) {
  const ph = (html) => TAG_OPEN + (tags.push(html) - 1) + TAG_CLOSE;
  // backslash escapes
  s = s.replace(/\\([\\*_#\[\]()`-])/g, (m, c) => `&#${c.charCodeAt(0)};`);
  // links (tags become placeholders so emphasis rules never touch the URL or attributes)
  s = s.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (m, text, url) => {
    const href = safeUrl(url);
    return href ? ph(`<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">`) + text + ph('</a>') : m;
  });
  // Same rules as ODK Collect (HtmlUtils.markdownToHtml): bold may have spaces inside
  // ("** a member **"); underscore italics only at word boundaries (so snake_case survives).
  s = s.replace(/__([\s\S]+?)__/g, '<strong>$1</strong>');
  s = s.replace(/\*\*([\s\S]+?)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/(^|[^\w])_([^\s_][^_\n]*)_(?=$|[^\w])/g, '$1<em>$2</em>');
  s = s.replace(/\*([^\s*][^*\n]*)\*/g, '<em>$1</em>');
  return s;
}

function blocks(s, tags) {
  const lines = s.split(/\r?\n/);
  const out = [];
  let list = null; // { tag, items }
  let para = [];
  const flushPara = () => {
    if (para.length) out.push(para.map((l) => inline(l, tags)).join('<br>'));
    para = [];
  };
  const flushList = () => {
    if (list) out.push(`<${list.tag}>${list.items.map((i) => `<li>${inline(i, tags)}</li>`).join('')}</${list.tag}>`);
    list = null;
  };
  for (const line of lines) {
    let m;
    if ((m = /^\s*(#{1,6})(?!#)\s*(.*?)\s*#*\s*$/.exec(line))) {
      flushPara();
      flushList();
      out.push(`<h${m[1].length}>${inline(m[2], tags)}</h${m[1].length}>`);
    } else if ((m = /^\s*[*+-]\s+(.*)$/.exec(line))) {
      flushPara();
      if (list?.tag !== 'ul') flushList();
      if (!list) list = { tag: 'ul', items: [] };
      list.items.push(m[1]);
    } else if ((m = /^\s*\d+[.)]\s+(.*)$/.exec(line))) {
      flushPara();
      if (list?.tag !== 'ol') flushList();
      if (!list) list = { tag: 'ol', items: [] };
      list.items.push(m[1]);
    } else {
      flushList();
      para.push(line);
    }
  }
  flushPara();
  flushList();
  return out.join('');
}

export function formatLabel(segments) {
  const values = [];
  const tags = [];
  let src = '';
  for (const seg of segments || []) {
    if (seg.value !== undefined) {
      src += OUT_OPEN + values.length + OUT_CLOSE;
      values.push(String(seg.value));
    } else if (seg.text) src += seg.text;
  }
  // 1. Protect whitelisted HTML tags.
  src = src.replace(/<(\/?)([a-zA-Z][a-zA-Z0-9]*)(\s[^<>]*?)?\s*\/?>/g, (m, closing, name, attrs) => {
    const n = name.toLowerCase();
    if (!ALLOWED_TAGS.has(n)) return m;
    tags.push(buildTag(n, attrs, !!closing));
    return TAG_OPEN + (tags.length - 1) + TAG_CLOSE;
  });
  // 2. Decode entities in the remaining text, then escape it.
  src = escapeHtml(decodeEntities(src)).replace(/&quot;/g, '"');
  // 3. Markdown.
  let html = blocks(src, tags);
  // 4. Restore tags and outputs (outputs as plain, escaped text).
  html = html.replace(new RegExp(`${TAG_OPEN}(\\d+)${TAG_CLOSE}`, 'g'), (m, i) => tags[+i]);
  html = html.replace(new RegExp(`${OUT_OPEN}(\\d+)${OUT_CLOSE}`, 'g'), (m, i) => escapeHtml(values[+i]));
  return html;
}

// Plain text version (for <option> elements, document titles, etc.).
export function plainLabel(segments) {
  return decodeEntities(
    formatLabel(segments)
      .replace(/<br>|<\/(p|div|li|h\d)>/g, ' ')
      .replace(/<[^>]+>/g, '')
  )
    .replace(/\s+/g, ' ')
    .trim();
}
