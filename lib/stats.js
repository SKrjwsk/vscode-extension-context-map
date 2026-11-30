'use strict';
// Counters for the graph view tiles. Pure: takes a graph and the computed issues, returns plain data.
// Also holds the bounded ring buffer used for scan durations and watcher events.

const EDGE_TYPES = ['wikilink', 'mdlink', 'path'];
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
// Graph.dead and Graph.ambiguous are cut (lib/graph.js), their counts are exact.
function linksByType(graph) {
  const counts = { wikilink: 0, mdlink: 0, path: 0, dead: graph.deadCount, ambiguous: graph.ambiguousCount, outside: graph.outsideCount || 0 };
  for (const edge of graph.edges) {
    if (EDGE_TYPES.includes(edge.type)) {
      counts[edge.type]++;
    }
  }
  return counts;
}

// activeRules: names of the rules that ran (enabled, and not suspended by an incomplete scan).
function computeStats({ graph, issues, activeRules }) {
  return {
    issuesByRule: issueCountsByRule(issues, activeRules),
    linksByType: linksByType(graph),
  };
}

module.exports = {
  createRingBuffer,
  issueCountsByRule,
  linksByType,
  computeStats,
  MAX_WATCHER_EVENTS,
  MAX_DURATIONS,
};
