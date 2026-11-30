'use strict';
// Turns a graph plus settings into issues. Each rule is toggled separately (settings.rules.<rule>).
// While the graph is incomplete, rules that depend on notes not scanned are suspended.
// Settings (including `pathLinks`, which decides in graph.js whether backtick paths become edges)
// are validated by settings.js; this module re-exports its defaults for convenience.

const { createMatcher, compileGlob } = require('./glob');
const { hasFieldValue } = require('./parse');
const { normalizeSettings, DEFAULT_SETTINGS, RULE_NAMES } = require('./settings');

const SEVERITY = {
  deadLink: 'error',
  ambiguousWikilink: 'warning',
  fileWarning: 'information',
  missingDescription: 'warning',
  orphan: 'information',
  folderWithoutIndex: 'information',
  requiredFields: 'warning',
};

const SUSPENDED_WHEN_INCOMPLETE = new Set(['deadLink', 'ambiguousWikilink', 'orphan', 'folderWithoutIndex']);

function issue(rule, path, line, message) {
  return { rule, path, line, message, severity: SEVERITY[rule] };
}

function deadLinkMessage(dead) {
  const kind = dead.type === 'wikilink' ? 'Wikilink' : 'Link';
  const base = `${kind} target not found: ${dead.target}`;
  if (!dead.caseMismatch) {
    return base;
  }
  return `${base} (a note exists at "${dead.caseMismatch}" that differs only in case or Unicode normalisation; the link breaks on case-sensitive systems and on GitHub)`;
}

const CHECKS = {
  deadLink: (graph) => graph.dead.map((dead) => issue('deadLink', dead.from, dead.line, deadLinkMessage(dead))),

  ambiguousWikilink: (graph) =>
    graph.ambiguous.map((entry) =>
      issue(
        'ambiguousWikilink',
        entry.from,
        entry.line,
        `Wikilink [[${entry.target}]] matches ${entry.candidates.length} notes: ${entry.candidates.join(', ')}`
      )
    ),

  fileWarning: (graph) =>
    graph.notes.flatMap((note) => note.warnings.map((warning) => issue('fileWarning', note.path, 1, warning))),

  missingDescription: (graph, settings) =>
    graph.notes
      .filter((note) => !hasFieldValue(note.fields, settings.descriptionField))
      .map((note) => issue('missingDescription', note.path, 1, `Missing field "${settings.descriptionField}"`)),

  orphan: (graph, settings) => {
    const isIgnored = createMatcher(settings.orphanIgnore);
    return graph.notes
      .filter((note) => !note.isIndex && !isIgnored(note.path) && graph.inDegree.get(note.path) === 0)
      .map((note) => issue('orphan', note.path, 1, 'No other note links to this note'));
  },

  folderWithoutIndex: (graph) => {
    const hasIndexByFolder = new Map();
    for (const note of graph.notes) {
      hasIndexByFolder.set(note.folder, hasIndexByFolder.get(note.folder) || note.isIndex);
    }
    return [...hasIndexByFolder]
      .filter(([, hasIndex]) => !hasIndex)
      .map(([folder]) => issue('folderWithoutIndex', folder, 1, 'Folder has no index note'));
  },

  requiredFields: (graph, settings) => {
    const issues = [];
    for (const entry of settings.requiredFields) {
      const glob = compileGlob(entry.glob);
      for (const note of graph.notes) {
        const missing = entry.fields.filter((name) => !hasFieldValue(note.fields, name));
        if (missing.length > 0 && glob.test(note.path)) {
          issues.push(issue('requiredFields', note.path, 1, `Missing required fields: ${missing.join(', ')}`));
        }
      }
    }
    return issues;
  },
};

function isRuleActive(rule, graph, settings) {
  return settings.rules[rule] && (graph.complete || !SUSPENDED_WHEN_INCOMPLETE.has(rule));
}

// Returns Issue[] = { rule, path, line, message, severity }, grouped by rule in a fixed order.
function computeIssues(graph, rawSettings) {
  const settings = normalizeSettings(rawSettings);
  const issues = [];
  for (const rule of RULE_NAMES) {
    if (!isRuleActive(rule, graph, settings)) {
      continue;
    }
    for (const found of CHECKS[rule](graph, settings)) {
      issues.push(found);
    }
  }
  return issues;
}

module.exports = { computeIssues, isRuleActive, SEVERITY, DEFAULT_SETTINGS, RULE_NAMES, normalizeSettings };
