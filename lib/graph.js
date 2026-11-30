'use strict';
// Builds the note graph from parsed notes: link resolution, ambiguity, dead links, degrees, groups.

const { normalizeSettings } = require('./settings');
const { MAX_ISSUES_PER_FOLDER } = require('./limits');
const {
  toKey,
  baseName,
  dirName,
  joinPath,
  normalizePath,
  comparePaths,
  stripMarkdownExtension,
} = require('./path-utils');

function groupOfFolder(folder, groupDepth) {
  const segments = folder === '' ? [] : folder.split('/');
  return segments.slice(0, groupDepth).join('/');
}

function addToListMap(map, key, value) {
  const list = map.get(key);
  if (list) {
    list.push(value);
  } else {
    map.set(key, [value]);
  }
}

// Lookup tables over notes sorted by path: exact path, matching key, path stem, file-name stem.
// `wikilinkCandidates` memoises the candidate list of each wikilink target, so every link to the
// same target shares one frozen list instead of copying it.
function buildIndex(notes) {
  const index = { byPath: new Map(), byKey: new Map(), byStem: new Map(), byBaseStem: new Map(), wikilinkCandidates: new Map() };
  for (const note of notes) {
    const stemKey = toKey(stripMarkdownExtension(note.path));
    index.byPath.set(note.path, note);
    addToListMap(index.byKey, toKey(note.path), note);
    addToListMap(index.byStem, stemKey, note);
    addToListMap(index.byBaseStem, baseName(stemKey), note);
  }
  return index;
}

function toBackslashFree(target) {
  return target.replace(/\\/g, '/').trim();
}

// What a wikilink target is looked up by: the stem of the path it resolves to (`./`, `../`), or the
// stem it must end with. null when it cannot match any note.
function wikilinkLookup(note, target) {
  const text = toBackslashFree(target);
  if (text.startsWith('./') || text.startsWith('../')) {
    const resolved = normalizePath(joinPath(note.folder, text));
    return resolved === null ? null : { relative: true, stemKey: toKey(stripMarkdownExtension(resolved)) };
  }
  const wanted = toKey(stripMarkdownExtension(text.replace(/^\/+/, '')));
  return wanted === '' ? null : { relative: false, stemKey: wanted };
}

function findCandidates(lookup, index) {
  if (lookup.relative) {
    return index.byStem.get(lookup.stemKey) || [];
  }
  const sameName = index.byBaseStem.get(baseName(lookup.stemKey)) || [];
  return sameName.filter((candidate) => {
    const stemKey = toKey(stripMarkdownExtension(candidate.path));
    return stemKey === lookup.stemKey || stemKey.endsWith('/' + lookup.stemKey);
  });
}

// Sorted paths of the notes a wikilink target matches; one shared frozen list per target.
function candidatePaths(note, target, index) {
  const lookup = wikilinkLookup(note, target);
  if (lookup === null) {
    return [];
  }
  const cacheKey = `${lookup.relative ? 'relative' : 'name'}:${lookup.stemKey}`;
  let paths = index.wikilinkCandidates.get(cacheKey);
  if (paths === undefined) {
    paths = Object.freeze(findCandidates(lookup, index).map((candidate) => candidate.path).sort(comparePaths));
    index.wikilinkCandidates.set(cacheKey, paths);
  }
  return paths;
}

function resolveWikilink(note, link, index) {
  const candidates = candidatePaths(note, link.target, index);
  if (candidates.length === 1) {
    return { edge: { from: note.path, to: candidates[0], type: 'wikilink', line: link.line } };
  }
  if (candidates.length > 1) {
    return { ambiguous: { from: note.path, target: link.target, candidates, line: link.line } };
  }
  return { dead: { from: note.path, target: link.target, type: 'wikilink', line: link.line } };
}

function resolveFromNoteOrRoot(note, target) {
  const text = toBackslashFree(target);
  return text.startsWith('/') ? normalizePath(text) : normalizePath(joinPath(note.folder, text));
}

function resolveMarkdownLink(note, link, index) {
  const resolved = resolveFromNoteOrRoot(note, link.target);
  const exact = resolved === null ? undefined : index.byPath.get(resolved);
  if (exact) {
    return { edge: { from: note.path, to: exact.path, type: 'mdlink', line: link.line } };
  }
  const dead = { from: note.path, target: link.target, type: 'mdlink', line: link.line };
  const lookalike = resolved === null ? undefined : (index.byKey.get(toKey(resolved)) || [])[0];
  if (lookalike) {
    dead.caseMismatch = lookalike.path;
  }
  return { dead };
}

// A path in backticks is only an edge when it names an existing note; otherwise it is ignored.
function resolvePathLink(note, link, index) {
  const text = toBackslashFree(link.target);
  const attempts = text.startsWith('/')
    ? [normalizePath(text)]
    : [normalizePath(joinPath(note.folder, text)), normalizePath(text)];
  for (const attempt of attempts) {
    const found = attempt === null ? undefined : index.byPath.get(attempt);
    if (found) {
      return { edge: { from: note.path, to: found.path, type: 'path', line: link.line } };
    }
  }
  return {};
}

const RESOLVERS = { wikilink: resolveWikilink, mdlink: resolveMarkdownLink, path: resolvePathLink };

function toNote(parsed, settings, indexNameKeys) {
  const folder = dirName(parsed.path);
  return {
    path: parsed.path,
    folder,
    group: groupOfFolder(folder, settings.groupDepth),
    title: parsed.title,
    description: parsed.description,
    fields: parsed.fields,
    isIndex: indexNameKeys.has(toKey(baseName(parsed.path))),
    warnings: parsed.warnings,
  };
}

function countDistinctNeighbours(notes, edges, fromKey, toField) {
  const neighbours = new Map(notes.map((note) => [note.path, new Set()]));
  for (const edge of edges) {
    if (edge.from !== edge.to) {
      neighbours.get(edge[fromKey]).add(edge[toField]);
    }
  }
  return new Map([...neighbours].map(([path, set]) => [path, set.size]));
}

function buildGroups(notes, rootName) {
  const members = new Map();
  for (const note of notes) {
    addToListMap(members, note.group, note.path);
  }
  return [...members.keys()]
    .sort((a, b) => (a === '' ? -1 : b === '' ? 1 : comparePaths(a, b)))
    .map((id) => ({ id, label: id === '' ? rootName : id, notes: members.get(id) }));
}

// Dead and ambiguous links become issues, and a folder keeps at most MAX_ISSUES_PER_FOLDER issues, so
// only that many plus one are stored (the extra one lets the rules see that their list was cut);
// `count` stays exact for the tiles.
function createCappedList() {
  return {
    items: [],
    count: 0,
    push(item) {
      this.count++;
      if (this.items.length <= MAX_ISSUES_PER_FOLDER) {
        this.items.push(item);
      }
    },
  };
}

// parsedNotes: results of parse.parseNote. Returns the Graph described in SPEC "Data model".
// Maps are used for inDegree / outDegree (path -> count of distinct other notes).
function buildGraph({ rootName, notes: parsedNotes, settings, complete = true }) {
  const normalized = normalizeSettings(settings);
  const indexNameKeys = new Set(normalized.indexFileNames.map(toKey));
  const sortedParsed = [...parsedNotes].sort((a, b) => comparePaths(a.path, b.path));
  const notes = sortedParsed.map((parsed) => toNote(parsed, normalized, indexNameKeys));
  const index = buildIndex(notes);

  const edges = [];
  const dead = createCappedList();
  const ambiguous = createCappedList();
  sortedParsed.forEach((parsed, position) => {
    const note = notes[position];
    for (const link of parsed.links) {
      if (link.type === 'path' && !normalized.pathLinks) {
        continue;
      }
      const result = RESOLVERS[link.type](note, link, index);
      if (result.edge) {
        edges.push(result.edge);
      } else if (result.ambiguous) {
        ambiguous.push(result.ambiguous);
      } else if (result.dead) {
        dead.push(result.dead);
      }
    }
  });

  return {
    root: rootName,
    notes,
    edges,
    dead: dead.items,
    deadCount: dead.count,
    ambiguous: ambiguous.items,
    ambiguousCount: ambiguous.count,
    inDegree: countDistinctNeighbours(notes, edges, 'to', 'from'),
    outDegree: countDistinctNeighbours(notes, edges, 'from', 'to'),
    groups: buildGroups(notes, rootName),
    complete,
  };
}

const EXISTENCE_CHECKS_AT_ONCE = 50;

// A Markdown link to a file that exists but is not a scanned note (excluded, ignored, too large) is not dead.
// `pathExists(path)` is async and takes a workspace-relative path. Links whose target differs only in case stay
// dead (they break on case-sensitive systems). Removes the entries from `graph.dead`, lowers `graph.deadCount` and counts them in `graph.outsideCount`
// (links to files the scan does not read; shown as their own group, never as issues).
async function dropExistingDeadLinks(graph, pathExists) {
  const targetOf = (entry) => (entry.type === 'mdlink' && !entry.caseMismatch ? resolveFromNoteOrRoot({ folder: dirName(entry.from) }, entry.target) : null);
  const existence = new Map();
  const unique = [];
  for (const entry of graph.dead) {
    const target = targetOf(entry);
    if (target !== null && !existence.has(target)) {
      existence.set(target, false);
      unique.push(target);
    }
  }
  for (let start = 0; start < unique.length; start += EXISTENCE_CHECKS_AT_ONCE) {
    const batch = unique.slice(start, start + EXISTENCE_CHECKS_AT_ONCE);
    const results = await Promise.all(batch.map((target) => pathExists(target).catch(() => false)));
    batch.forEach((target, position) => existence.set(target, results[position]));
  }
  const kept = graph.dead.filter((entry) => !existence.get(targetOf(entry)));
  const outside = graph.dead.length - kept.length;
  graph.deadCount -= outside;
  graph.outsideCount = (graph.outsideCount || 0) + outside;
  graph.dead = kept;
  return graph;
}

module.exports = { buildGraph, dropExistingDeadLinks };
