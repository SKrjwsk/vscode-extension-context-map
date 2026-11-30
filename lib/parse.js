'use strict';
// Parses one note: decoding, frontmatter subset, title, description and links with line numbers.
// Every step is linear in the size of the input (no backtracking regular expressions on file content).
// At most MAX_LINKS_PER_NOTE links are kept per note; a note with more gets one warning.

const { isMarkdownPath, fileStem } = require('./path-utils');
const { MAX_LINKS_PER_NOTE } = require('./limits');

const MAX_DESTINATION_LENGTH = 4096;
const SCHEME = /^[a-z][a-z0-9+.-]+:/i;
const FOREIGN_EXTENSION = /^[A-Za-z][A-Za-z0-9]*$/;
const PATH_LINK_FORBIDDEN = /[<>*?|"]/;

// ---------- decoding ----------

function decodeUtf8(bytes) {
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch (error) {
    return null;
  }
  if (text.includes('\0')) {
    return null;
  }
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function splitLines(text) {
  return text.replace(/\r\n?/g, '\n').split('\n');
}

// ---------- frontmatter (YAML subset) ----------

function readQuoted(text) {
  const quote = text[0];
  let value = '';
  for (let i = 1; i < text.length; i++) {
    const char = text[i];
    if (quote === '"' && char === '\\' && i + 1 < text.length) {
      const escaped = text[++i];
      value += escaped === 'n' ? '\n' : escaped === 't' ? '\t' : escaped;
    } else if (quote === "'" && char === "'" && text[i + 1] === "'") {
      value += "'";
      i++;
    } else if (char === quote) {
      return value;
    } else {
      value += char;
    }
  }
  return null;
}

function parseScalar(raw) {
  const text = raw.trim();
  if (text[0] === '"' || text[0] === "'") {
    const quoted = readQuoted(text);
    return quoted === null ? text : quoted;
  }
  const comment = text.indexOf(' #');
  return (comment < 0 ? text : text.slice(0, comment)).trim();
}

function parseInlineList(text) {
  const trimmed = text.trimEnd();
  if (!trimmed.endsWith(']')) {
    return null;
  }
  const inner = trimmed.slice(1, -1);
  const items = [];
  let quote = null;
  let start = 0;
  for (let i = 0; i <= inner.length; i++) {
    const char = inner[i];
    if (quote !== null) {
      quote = char === quote ? null : quote;
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === ',' || i === inner.length) {
      items.push(parseScalar(inner.slice(start, i)));
      start = i + 1;
    }
  }
  return items.filter((item) => item !== '');
}

function readBlockList(lines, startIndex) {
  const items = [];
  let index = startIndex;
  for (; index < lines.length; index++) {
    const trimmed = lines[index].trim();
    if (trimmed === '' || trimmed.startsWith('#')) {
      continue;
    }
    if (trimmed !== '-' && !trimmed.startsWith('- ')) {
      break;
    }
    items.push(parseScalar(trimmed.slice(1)));
  }
  return items.length === 0 ? null : { items, next: index };
}

function leadingSpaces(line) {
  let count = 0;
  while (line[count] === ' ' || line[count] === '\t') {
    count++;
  }
  return count;
}

function readBlockScalar(lines, startIndex, style) {
  let end = startIndex;
  while (end < lines.length && (lines[end].trim() === '' || /^\s/.test(lines[end]))) {
    end++;
  }
  const block = lines.slice(startIndex, end);
  while (block.length > 0 && block[block.length - 1].trim() === '') {
    block.pop();
  }
  const firstContent = block.find((line) => line.trim() !== '');
  const indent = firstContent === undefined ? 0 : leadingSpaces(firstContent);
  const texts = block.map((line) => (line.trim() === '' ? '' : line.slice(Math.min(indent, leadingSpaces(line))).trimEnd()));
  return { text: style === '|' ? texts.join('\n') : foldParagraphs(texts), next: end };
}

function foldParagraphs(texts) {
  const paragraphs = [];
  let current = [];
  for (const text of texts) {
    if (text !== '') {
      current.push(text);
    } else if (current.length > 0) {
      paragraphs.push(current.join(' '));
      current = [];
    }
  }
  if (current.length > 0) {
    paragraphs.push(current.join(' '));
  }
  return paragraphs.join('\n');
}

// "key: value" at column 0. Returns { key, rest } or null for anything else.
function splitKeyValue(line) {
  if (line === '' || /^[\s\-#]/.test(line)) {
    return null;
  }
  const colon = line.indexOf(':');
  const after = line[colon + 1];
  if (colon <= 0 || (after !== undefined && after !== ' ' && after !== '\t')) {
    return null;
  }
  const rawKey = line.slice(0, colon).trim();
  const key = rawKey[0] === '"' || rawKey[0] === "'" ? readQuoted(rawKey) : rawKey;
  if (key === null || key === '') {
    return null;
  }
  const rest = line.slice(colon + 1).trim();
  return { key, rest: rest.startsWith('#') ? '' : rest };
}

function parseFrontmatterFields(lines) {
  const fields = Object.create(null);
  let index = 0;
  while (index < lines.length) {
    const entry = splitKeyValue(lines[index++]);
    if (entry === null) {
      continue;
    }
    const { key, rest } = entry;
    if (rest === '') {
      const list = readBlockList(lines, index);
      fields[key] = list === null ? '' : list.items;
      index = list === null ? index : list.next;
    } else if (/^[>|][+\-0-9]*$/.test(rest)) {
      const block = readBlockScalar(lines, index, rest[0]);
      fields[key] = block.text;
      index = block.next;
    } else if (rest[0] === '[') {
      const items = parseInlineList(rest);
      if (items !== null) {
        fields[key] = items;
      }
    } else if (rest[0] !== '{') {
      fields[key] = parseScalar(rest);
    }
  }
  return fields;
}

function extractFrontmatter(lines) {
  if (lines[0].trimEnd() !== '---') {
    return { fields: Object.create(null), bodyStart: 0, unterminated: false };
  }
  for (let i = 1; i < lines.length; i++) {
    const trimmed = lines[i].trimEnd();
    if (trimmed === '---' || trimmed === '...') {
      return { fields: parseFrontmatterFields(lines.slice(1, i)), bodyStart: i + 1, unterminated: false };
    }
  }
  return { fields: Object.create(null), bodyStart: 1, unterminated: true };
}

// A field counts as present when it is a non-blank string or a non-empty list.
function hasFieldValue(fields, name) {
  const value = fields[name];
  if (Array.isArray(value)) {
    return value.length > 0;
  }
  return typeof value === 'string' && value.trim() !== '';
}

function fieldText(fields, name) {
  const value = fields[name];
  if (Array.isArray(value)) {
    return value.join(', ');
  }
  return typeof value === 'string' ? value.trim() : '';
}

// ---------- body: code and comment skipping ----------

function openingFence(line) {
  const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
  if (match === null || (match[1][0] === '`' && match[2].includes('`'))) {
    return null;
  }
  return { char: match[1][0], length: match[1].length };
}

function closesFence(line, fence) {
  const match = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(line);
  return match !== null && match[1][0] === fence.char && match[1].length >= fence.length;
}

function findBacktickRuns(line) {
  const runs = [];
  let position = line.indexOf('`');
  while (position >= 0) {
    let end = position;
    while (line[end] === '`') {
      end++;
    }
    runs.push({ start: position, end, length: end - position });
    position = line.indexOf('`', end);
  }
  return runs;
}

// For each run length: the run indexes with that length, plus a forward-only cursor.
// Openers are visited left to right, so the cursor never moves back (keeps matching linear).
function indexRunsByLength(runs) {
  const byLength = new Map();
  runs.forEach((run, index) => {
    const entry = byLength.get(run.length) || { indexes: [], cursor: 0 };
    entry.indexes.push(index);
    byLength.set(run.length, entry);
  });
  return byLength;
}

function findCloserRun(byLength, openerIndex, length) {
  const entry = byLength.get(length);
  while (entry.cursor < entry.indexes.length && entry.indexes[entry.cursor] <= openerIndex) {
    entry.cursor++;
  }
  return entry.cursor < entry.indexes.length ? entry.indexes[entry.cursor] : -1;
}

// Replaces inline code spans and HTML comments with a space. `state.inComment` carries
// multi-line comments across lines. Returns the visible text and the code span contents.
function maskLine(line, state) {
  const runs = findBacktickRuns(line);
  const runAt = new Map(runs.map((run, index) => [run.start, index]));
  const byLength = indexRunsByLength(runs);
  const pieces = [];
  const codeSpans = [];
  let plainStart = 0;
  let i = 0;

  while (i < line.length) {
    if (state.inComment) {
      const end = line.indexOf('-->', i);
      pieces.push(' ');
      state.inComment = end < 0;
      i = end < 0 ? line.length : end + 3;
      plainStart = i;
      continue;
    }
    const char = line[i];
    if (char === '\\') {
      i += 2;
    } else if (char === '<' && line.startsWith('<!--', i)) {
      pieces.push(line.slice(plainStart, i));
      state.inComment = true;
      i += 4;
    } else if (char === '`' && runAt.has(i)) {
      const openerIndex = runAt.get(i);
      const opener = runs[openerIndex];
      const closerIndex = findCloserRun(byLength, openerIndex, opener.length);
      if (closerIndex < 0) {
        i = opener.end;
        continue;
      }
      const closer = runs[closerIndex];
      pieces.push(line.slice(plainStart, i), ' ');
      codeSpans.push(line.slice(opener.end, closer.start));
      i = closer.end;
      plainStart = i;
    } else {
      i++;
    }
  }
  if (!state.inComment) {
    pieces.push(line.slice(plainStart));
  }
  return { visibleText: pieces.join(''), codeSpans };
}

// ---------- links ----------

// links: what is kept; overflow: a link was dropped because the note reached MAX_LINKS_PER_NOTE.
function createLinkList() {
  return { links: [], overflow: false };
}

function addLink(linkList, link) {
  if (linkList.links.length < MAX_LINKS_PER_NOTE) {
    linkList.links.push(link);
  } else {
    linkList.overflow = true;
  }
}

function extractWikilinks(text, line, links) {
  let position = 0;
  let close = -1;
  while (true) {
    const open = text.indexOf('[[', position);
    if (open < 0) {
      return;
    }
    if (close < open + 2) {
      close = text.indexOf(']]', open + 2);
      if (close < 0) {
        return;
      }
    }
    const nestedOpen = text.indexOf('[[', open + 2);
    if (nestedOpen >= 0 && nestedOpen < close) {
      position = nestedOpen;
      continue;
    }
    position = close + 2;
    addWikilink(text.slice(open + 2, close), line, links);
  }
}

function addWikilink(inner, line, links) {
  const alias = inner.indexOf('|');
  const targetPart = alias < 0 ? inner : inner.slice(0, alias);
  const heading = targetPart.indexOf('#');
  const target = (heading < 0 ? targetPart : targetPart.slice(0, heading)).trim();
  if (target === '' || hasForeignExtension(target)) {
    return;
  }
  addLink(links, { type: 'wikilink', target, line });
}

// "name.png" is an attachment, not a note; "release 1.2" has no extension (it must start with a letter).
function hasForeignExtension(target) {
  const dot = target.lastIndexOf('.');
  if (dot < 0) {
    return false;
  }
  const extension = target.slice(dot + 1);
  return FOREIGN_EXTENSION.test(extension) && !isMarkdownPath(target);
}

// For every position of `text`, the index of the first `char` at or after it, or -1.
function indexNext(text, char) {
  const next = new Int32Array(text.length + 1).fill(-1);
  for (let i = text.length - 1; i >= 0; i--) {
    next[i] = text[i] === char ? i : next[i + 1];
  }
  return next;
}

// Lookup tables over one line that answer "where does a link destination starting here end" in
// constant time, so a line full of `](` stays linear. Built once per line, only when it has a `](`.
// A backslash escapes the next character, as in readDestination's rules:
// - destinationEnd[i]: the first unescaped ')' after i at the parenthesis depth of i (the ')' that
//   closes `[text](` when the destination starts at i), or -1
// - nextBlank[i]: the first unescaped space or tab at or after i, or -1
// - nextParenthesis[i]: the first ')' at or after i (a title may follow a blank), or -1
// - nextAngle[i]: the first '>' at or after i (end of `<destination>`), or -1
function indexDestinations(text) {
  const length = text.length;
  const escaped = new Uint8Array(length);
  const depthBefore = new Int32Array(length);
  let depth = 0;
  for (let i = 0; i < length; i++) {
    depthBefore[i] = depth;
    const char = text[i];
    if (char === '\\' && i + 1 < length) {
      escaped[i + 1] = 1;
      depthBefore[i + 1] = depth;
      i++;
    } else if (char === '(') {
      depth++;
    } else if (char === ')') {
      depth--;
    }
  }

  const destinationEnd = new Int32Array(length).fill(-1);
  const nextBlank = new Int32Array(length + 1).fill(-1);
  const closeAtDepth = new Map();
  for (let i = length - 1; i >= 0; i--) {
    const char = text[i];
    const plain = escaped[i] === 0;
    if (plain && char === ')') {
      closeAtDepth.set(depthBefore[i], i);
    }
    nextBlank[i] = plain && (char === ' ' || char === '\t') ? i : nextBlank[i + 1];
    const end = closeAtDepth.get(depthBefore[i]);
    destinationEnd[i] = end === undefined ? -1 : end;
  }
  return { destinationEnd, nextBlank, nextParenthesis: indexNext(text, ')'), nextAngle: indexNext(text, '>') };
}

// The destination of `[text](` starting at `start`, or null. Destinations longer than
// MAX_DESTINATION_LENGTH are not links.
function readDestination(text, start, index) {
  const limit = Math.min(text.length, start + MAX_DESTINATION_LENGTH);
  if (start >= text.length) {
    return null;
  }
  if (text[start] === '<') {
    const close = index.nextAngle[start + 1];
    return close >= 0 && close < limit ? text.slice(start + 1, close) : null;
  }
  const end = index.destinationEnd[start];
  const blank = index.nextBlank[start];
  if (end >= 0 && end < limit && (blank < 0 || end < blank)) {
    return text.slice(start, end);
  }
  if (blank < 0 || blank >= limit) {
    return null;
  }
  // a title may follow the destination: [text](path.md "title")
  const close = index.nextParenthesis[blank];
  return close >= 0 && close < limit ? text.slice(start, blank) : null;
}

function percentDecode(text) {
  try {
    return decodeURIComponent(text);
  } catch (error) {
    return text;
  }
}

function addMarkdownLink(destination, line, links) {
  const cut = destination.search(/[#?]/);
  const withoutSuffix = cut < 0 ? destination : destination.slice(0, cut);
  const target = percentDecode(withoutSuffix.trim());
  if (target === '' || target.startsWith('//') || SCHEME.test(target) || !isMarkdownPath(target)) {
    return;
  }
  addLink(links, { type: 'mdlink', target, line });
}

function extractMarkdownLinks(text, line, links) {
  const openBrackets = [];
  let destinations = null;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (char === '\\') {
      i++;
    } else if (char === '[') {
      openBrackets.push(i);
    } else if (char === ']') {
      const open = openBrackets.pop();
      const isLinkStart = open !== undefined && text[i + 1] === '(';
      const isImage = isLinkStart && open > 0 && text[open - 1] === '!';
      if (!isLinkStart || isImage) {
        continue;
      }
      destinations = destinations || indexDestinations(text);
      const destination = readDestination(text, i + 2, destinations);
      if (destination !== null) {
        addMarkdownLink(destination, line, links);
      }
    }
  }
}

function addPathLinks(codeSpans, line, links) {
  for (const span of codeSpans) {
    const target = span.trim();
    const isPath = isMarkdownPath(target) && !PATH_LINK_FORBIDDEN.test(target) && !SCHEME.test(target) && !target.startsWith('//');
    if (isPath) {
      addLink(links, { type: 'path', target, line });
    }
  }
}

function headingText(line) {
  if (!line.startsWith('# ')) {
    return null;
  }
  const comment = line.indexOf('<!--');
  const text = (comment < 0 ? line : line.slice(0, comment)).slice(2).trim();
  return text === '' ? null : text;
}

// Walks the body once; returns the first `# ` heading and the links outside code and comments
// (at most MAX_LINKS_PER_NOTE; `linksDropped` tells whether there were more).
function scanBody(lines, startIndex) {
  const state = { inComment: false };
  const links = createLinkList();
  let fence = null;
  let firstHeading = null;

  for (let index = startIndex; index < lines.length; index++) {
    const line = lines[index];
    const lineNumber = index + 1;
    if (!state.inComment) {
      if (fence !== null) {
        fence = closesFence(line, fence) ? null : fence;
        continue;
      }
      fence = openingFence(line);
      if (fence !== null) {
        continue;
      }
      firstHeading = firstHeading === null ? headingText(line) : firstHeading;
    }
    const { visibleText, codeSpans } = maskLine(line, state);
    if (links.overflow) {
      continue;
    }
    extractWikilinks(visibleText, lineNumber, links);
    extractMarkdownLinks(visibleText, lineNumber, links);
    addPathLinks(codeSpans, lineNumber, links);
  }
  return { firstHeading, links: links.links, linksDropped: links.overflow };
}

// ---------- public ----------

// entry: { path, bytes, warning } as produced by scan. settings: { descriptionField }.
// Returns { path, title, description, fields, warnings[], links[] }.
function parseNote(entry, settings) {
  const note = { path: entry.path, title: fileStem(entry.path), description: '', fields: Object.create(null), warnings: [], links: [] };
  if (entry.warning) {
    note.warnings.push(entry.warning);
  }
  if (!entry.bytes) {
    return note;
  }
  const text = decodeUtf8(entry.bytes);
  if (text === null) {
    note.warnings.push('File is not valid UTF-8 text; not parsed');
    return note;
  }

  const lines = splitLines(text);
  const frontmatter = extractFrontmatter(lines);
  if (frontmatter.unterminated) {
    note.warnings.push('Frontmatter is not terminated');
  }
  const body = scanBody(lines, frontmatter.bodyStart);
  if (body.linksDropped) {
    note.warnings.push(`More than ${MAX_LINKS_PER_NOTE} links; only the first ${MAX_LINKS_PER_NOTE} are used`);
  }
  const titleField = frontmatter.fields.title;

  note.fields = frontmatter.fields;
  note.links = body.links;
  note.description = fieldText(frontmatter.fields, settings.descriptionField);
  note.title = (typeof titleField === 'string' && titleField.trim()) || body.firstHeading || note.title;
  return note;
}

module.exports = { parseNote, hasFieldValue };
