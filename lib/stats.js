'use strict';
// Counters for the graph view tiles. Pure: takes a graph and the computed issues, returns plain data.
// Also holds the bounded ring buffer used for scan durations and watcher events.

const EDGE_TYPES = ['wikilink', 'mdlink', 'path'];
const MAX_FOLDERS_LISTED = 200;
const MAX_WATCHER_EVENTS = 20;
const MAX_DURATIONS = 60;

// Keeps the last `limit` items; toArray() returns them oldest first.
function createRingBuffer(limit) {
  const items = [];
  return {
    push(item) {
      items.push(item);
      if (items.length > limit) {
        items.shift();
      }
    },
    toArray() {
      return items.slice();
    },
    get size() {
      return items.length;
    },
  };
}

// One row per active rule, in the order of `activeRules`, so a rule without findings shows 0.
function issueCountsByRule(issues, activeRules) {
  const counts = new Map(activeRules.map((rule) => [rule, 0]));
  for (const issue of issues) {
    if (counts.has(issue.rule)) {
      counts.set(issue.rule, counts.get(issue.rule) + 1);
    }
  }
  return [...counts].map(([rule, count]) => ({ rule, count }));
}

// Edge counts are per link occurrence, like Graph.edges; dead and ambiguous links create no edge.
function linksByType(graph) {
  const counts = { wikilink: 0, mdlink: 0, path: 0, dead: graph.dead.length, ambiguous: graph.ambiguous.length };
  for (const edge of graph.edges) {
    if (EDGE_TYPES.includes(edge.type)) {
      counts[edge.type]++;
    }
  }
  return counts;
}

function notePathsWithIssues(issues) {
  return new Set(issues.map((issue) => issue.path));
}

// Per directory that directly contains notes: how many notes, how many have an issue of an
// enabled rule (issues without a note path, such as folderWithoutIndex, are not counted), how many
// have no link at all. Sorted worst share first, then by path; the list is cut at `limit`.
function folderHealth(graph, issues, limit = MAX_FOLDERS_LISTED) {
  const withIssue = notePathsWithIssues(issues);
  const byFolder = new Map();
  for (const note of graph.notes) {
    const entry = byFolder.get(note.folder) || { folder: note.folder, group: note.group, notes: 0, withIssues: 0, isolated: 0 };
    entry.notes++;
    entry.withIssues += withIssue.has(note.path) ? 1 : 0;
    entry.isolated += graph.inDegree.get(note.path) + graph.outDegree.get(note.path) === 0 ? 1 : 0;
    byFolder.set(note.folder, entry);
  }
  const folders = [...byFolder.values()].map((entry) => ({ ...entry, share: entry.withIssues / entry.notes }));
  folders.sort((a, b) => b.share - a.share || (a.folder < b.folder ? -1 : a.folder > b.folder ? 1 : 0));
  return { total: folders.length, folders: folders.slice(0, limit) };
}

// activeRules: names of the rules that ran (enabled, and not suspended by an incomplete scan).
function computeStats({ graph, issues, activeRules }) {
  return {
    issuesByRule: issueCountsByRule(issues, activeRules),
    linksByType: linksByType(graph),
    folderHealth: folderHealth(graph, issues),
  };
}

module.exports = {
  createRingBuffer,
  issueCountsByRule,
  linksByType,
  folderHealth,
  computeStats,
  MAX_WATCHER_EVENTS,
  MAX_DURATIONS,
  MAX_FOLDERS_LISTED,
};
