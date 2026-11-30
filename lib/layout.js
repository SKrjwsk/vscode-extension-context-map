'use strict';
// Deterministic force layout for the graph view. Pure Node, no vscode.
//
// Entities: one cluster node per group (heavy, nearly fixed) followed by the notes. Notes are
// pulled to their cluster node, repel each other (only within a grid cell neighbourhood, so the cost
// stays near-linear), and are linked by springs: strong inside a group, weak across groups.
// The same graph and seed give the same positions, whatever order the notes were listed in.
// The run is split into chunks that yield to the event loop, so no step blocks the editor.

const { comparePaths } = require('./path-utils');

const DEFAULT_OPTIONS = Object.freeze({
  seed: 1,
  iterations: 120,
  chunkIterations: 50, // SPEC: yield after every 50 layout iterations ...
  chunkMs: 20, // ... or sooner, when one chunk has already taken this long
});

const CELL_SIZE = 64; // repulsion cut-off distance and grid cell size
const GRID_OFFSET = 1 << 20;
const GRID_STRIDE = 1 << 21;
const GROUP_BASE_RADIUS = 30;
const NOTE_SPACING = 9;
const REPULSION = 2.2;
const GROUP_CHARGE = 6;
const HUB_CHARGE = 3;
const GROUP_MOBILITY = 0.15;
const DAMPING = 0.82;
const MAX_STEP = 30;
const MIN_ALPHA = 0.05;
const GRAVITY = 0.02;
const HUB_GRAVITY = 0.08;
const GROUP_ANCHOR_PULL = 0.02;
const INNER_EDGE = { rest: 28, strength: 0.03 };
const CROSS_EDGE = { rest: 260, strength: 0.0006 };
const ELLIPSE_ASPECT = 1.5; // width : height of the ring the group centres sit on
const ELLIPSE_ARC_MARGIN = 1.1; // arc length per group, in cluster diameters
const ELLIPSE_PERIMETER_FACTOR = Math.sqrt((1 + 1 / (ELLIPSE_ASPECT * ELLIPSE_ASPECT)) / 2); // perimeter = 2 pi * a * this (approximation)

// mulberry32: small seeded generator, so the start positions are reproducible.
function createRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function groupRadius(noteCount) {
  return GROUP_BASE_RADIUS + NOTE_SPACING * Math.sqrt(noteCount);
}

// ---------- input: canonical order, independent of the listing order ----------

function countNotesPerGroup(notes) {
  const sizes = new Map();
  for (const note of notes) {
    sizes.set(note.group, (sizes.get(note.group) || 0) + 1);
  }
  return sizes;
}

function sortedGroupIds(sizes) {
  return [...sizes.keys()].sort((a, b) => sizes.get(b) - sizes.get(a) || comparePaths(a, b));
}

function sortedNoteOrder(notes) {
  return notes.map((_, index) => index).sort((a, b) => comparePaths(notes[a].path, notes[b].path));
}

// Undirected, de-duplicated, without self-links, sorted so float sums run in a fixed order.
function canonicalEdges(edges, canonicalIndexByPath, groupCount) {
  const pairs = new Set();
  const noteCount = canonicalIndexByPath.size;
  for (const edge of edges) {
    const from = canonicalIndexByPath.get(edge.from);
    const to = canonicalIndexByPath.get(edge.to);
    if (from === undefined || to === undefined || from === to) {
      continue;
    }
    pairs.add(Math.min(from, to) * noteCount + Math.max(from, to));
  }
  return [...pairs]
    .sort((a, b) => a - b)
    .map((pair) => [groupCount + Math.floor(pair / noteCount), groupCount + (pair % noteCount)]);
}

// ---------- start positions ----------

// Group centres sit on an ellipse, each given an arc as long as its cluster is wide, so clusters
// separate visibly instead of piling up in the middle. Big and small groups alternate around the
// ellipse, which keeps two large clusters from becoming neighbours.
function alternateBigAndSmall(indexes) {
  const order = [];
  let low = 0;
  let high = indexes.length - 1;
  while (low <= high) {
    order.push(indexes[low++]);
    if (low <= high) {
      order.push(indexes[high--]);
    }
  }
  return order;
}

function placeGroupAnchors(sizes, groupIds) {
  const diameters = groupIds.map((id) => 2 * groupRadius(sizes.get(id)));
  if (groupIds.length === 1) {
    return [{ x: 0, y: 0 }];
  }
  const order = alternateBigAndSmall(groupIds.map((_, index) => index));
  const arcs = order.map((index) => diameters[index] * ELLIPSE_ARC_MARGIN);
  const perimeter = arcs.reduce((sum, arc) => sum + arc, 0);
  const radiusX = perimeter / (2 * Math.PI * ELLIPSE_PERIMETER_FACTOR);
  const radiusY = radiusX / ELLIPSE_ASPECT;
  const anchors = new Array(groupIds.length);
  let travelled = 0;
  order.forEach((groupIndex, position) => {
    const angle = ((travelled + arcs[position] / 2) / perimeter) * 2 * Math.PI - Math.PI / 2;
    anchors[groupIndex] = { x: radiusX * Math.cos(angle), y: radiusY * Math.sin(angle) };
    travelled += arcs[position];
  });
  return anchors;
}

function createSimulation(graph, options) {
  const sizes = countNotesPerGroup(graph.notes);
  const groupIds = sortedGroupIds(sizes);
  const groupIndex = new Map(groupIds.map((id, index) => [id, index]));
  const noteOrder = sortedNoteOrder(graph.notes);
  const groupCount = groupIds.length;
  const count = groupCount + noteOrder.length;

  const canonicalIndexByPath = new Map(noteOrder.map((original, canonical) => [graph.notes[original].path, canonical]));
  const sim = {
    groupIds,
    noteOrder,
    groupCount,
    count,
    edges: canonicalEdges(graph.edges, canonicalIndexByPath, groupCount),
    groupOf: new Int32Array(count),
    anchors: placeGroupAnchors(sizes, groupIds),
    x: new Float64Array(count),
    y: new Float64Array(count),
    vx: new Float64Array(count),
    vy: new Float64Array(count),
    fx: new Float64Array(count),
    fy: new Float64Array(count),
    charge: new Float64Array(count),
    mobility: new Float64Array(count),
    isHub: new Uint8Array(count),
  };

  groupIds.forEach((id, g) => {
    sim.x[g] = sim.anchors[g].x;
    sim.y[g] = sim.anchors[g].y;
    sim.groupOf[g] = g;
    sim.charge[g] = GROUP_CHARGE;
    sim.mobility[g] = GROUP_MOBILITY;
  });

  const random = createRandom(options.seed);
  noteOrder.forEach((original, canonical) => {
    const note = graph.notes[original];
    const entity = groupCount + canonical;
    const g = groupIndex.get(note.group);
    const spread = 0.6 * groupRadius(sizes.get(note.group));
    const angle = random() * 2 * Math.PI;
    const distance = spread * Math.sqrt(random());
    sim.groupOf[entity] = g;
    sim.x[entity] = sim.anchors[g].x + distance * Math.cos(angle);
    sim.y[entity] = sim.anchors[g].y + distance * Math.sin(angle);
    sim.isHub[entity] = note.isIndex ? 1 : 0;
    sim.charge[entity] = note.isIndex ? HUB_CHARGE : 1;
    sim.mobility[entity] = 1;
  });
  return sim;
}

// ---------- forces ----------

function cellKey(cellX, cellY) {
  return (cellX + GRID_OFFSET) * GRID_STRIDE + (cellY + GRID_OFFSET);
}

function buildGrid(sim) {
  const grid = new Map();
  for (let i = 0; i < sim.count; i++) {
    const key = cellKey(Math.floor(sim.x[i] / CELL_SIZE), Math.floor(sim.y[i] / CELL_SIZE));
    const cell = grid.get(key);
    if (cell) {
      cell.push(i);
    } else {
      grid.set(key, [i]);
    }
  }
  return grid;
}

function pushApart(sim, i, j, alpha) {
  let dx = sim.x[i] - sim.x[j];
  let dy = sim.y[i] - sim.y[j];
  let distanceSquared = dx * dx + dy * dy;
  if (distanceSquared >= CELL_SIZE * CELL_SIZE) {
    return;
  }
  if (distanceSquared === 0) {
    dx = (i - j) * 0.01; // identical points: a fixed nudge keeps the result deterministic
    distanceSquared = dx * dx;
  }
  const distance = Math.sqrt(distanceSquared);
  const strength = (REPULSION * sim.charge[i] * sim.charge[j] * (CELL_SIZE - distance)) / CELL_SIZE;
  const forceX = (dx / distance) * strength * alpha;
  const forceY = (dy / distance) * strength * alpha;
  sim.fx[i] += forceX;
  sim.fy[i] += forceY;
  sim.fx[j] -= forceX;
  sim.fy[j] -= forceY;
}

function applyRepulsion(sim, alpha) {
  const grid = buildGrid(sim);
  for (let i = 0; i < sim.count; i++) {
    const cellX = Math.floor(sim.x[i] / CELL_SIZE);
    const cellY = Math.floor(sim.y[i] / CELL_SIZE);
    for (let offsetX = -1; offsetX <= 1; offsetX++) {
      for (let offsetY = -1; offsetY <= 1; offsetY++) {
        const cell = grid.get(cellKey(cellX + offsetX, cellY + offsetY));
        if (!cell) {
          continue;
        }
        for (const j of cell) {
          if (j > i) {
            pushApart(sim, i, j, alpha);
          }
        }
      }
    }
  }
}

function pull(sim, a, b, rest, strength, alpha) {
  const dx = sim.x[b] - sim.x[a];
  const dy = sim.y[b] - sim.y[a];
  const distance = Math.sqrt(dx * dx + dy * dy) || 1;
  const force = (distance - rest) * strength * alpha;
  sim.fx[a] += (dx / distance) * force;
  sim.fy[a] += (dy / distance) * force;
  sim.fx[b] -= (dx / distance) * force;
  sim.fy[b] -= (dy / distance) * force;
}

function applySprings(sim, alpha) {
  for (const [a, b] of sim.edges) {
    const spring = sim.groupOf[a] === sim.groupOf[b] ? INNER_EDGE : CROSS_EDGE;
    pull(sim, a, b, spring.rest, spring.strength, alpha);
  }
  for (let note = sim.groupCount; note < sim.count; note++) {
    pull(sim, note, sim.groupOf[note], 0, sim.isHub[note] ? HUB_GRAVITY : GRAVITY, alpha);
  }
  for (let g = 0; g < sim.groupCount; g++) {
    sim.fx[g] += (sim.anchors[g].x - sim.x[g]) * GROUP_ANCHOR_PULL * alpha;
    sim.fy[g] += (sim.anchors[g].y - sim.y[g]) * GROUP_ANCHOR_PULL * alpha;
  }
}

function clamp(value) {
  return Math.max(-MAX_STEP, Math.min(MAX_STEP, value));
}

function integrate(sim) {
  for (let i = 0; i < sim.count; i++) {
    sim.vx[i] = clamp((sim.vx[i] + sim.fx[i] * sim.mobility[i]) * DAMPING);
    sim.vy[i] = clamp((sim.vy[i] + sim.fy[i] * sim.mobility[i]) * DAMPING);
    sim.x[i] += sim.vx[i];
    sim.y[i] += sim.vy[i];
    sim.fx[i] = 0;
    sim.fy[i] = 0;
  }
}

function step(sim, alpha) {
  applyRepulsion(sim, alpha);
  applySprings(sim, alpha);
  integrate(sim);
}

// ---------- output ----------

function round(value, fallback) {
  return Number.isFinite(value) ? Math.round(value * 10) / 10 : fallback;
}

// notes: positions in the order of graph.notes; groups: sorted by size (largest first), then id.
function collectResult(sim, graph, stats) {
  const notes = new Array(graph.notes.length);
  sim.noteOrder.forEach((original, canonical) => {
    const entity = sim.groupCount + canonical;
    const anchor = sim.anchors[sim.groupOf[entity]];
    notes[original] = { x: round(sim.x[entity], anchor.x), y: round(sim.y[entity], anchor.y) };
  });
  const groups = sim.groupIds.map((id, g) => ({ id, x: round(sim.x[g], sim.anchors[g].x), y: round(sim.y[g], sim.anchors[g].y) }));
  return { notes, groups, stats };
}

function yieldToEventLoop() {
  return new Promise((resolve) => setImmediate(resolve));
}

// graph: { notes: [{ path, group, isIndex }], edges: [{ from, to }] } (paths), as built by graph.js.
// options: { seed, iterations, chunkIterations, chunkMs, signal: { aborted } }.
// Resolves to { notes: [{x, y}], groups: [{id, x, y}], stats: { iterations, yields, maxChunkMs } },
// or to null when `signal.aborted` became true.
async function computeLayout(graph, options = {}) {
  const settings = { ...DEFAULT_OPTIONS, ...options };
  const stats = { iterations: 0, yields: 0, maxChunkMs: 0 };
  const sim = createSimulation(graph, settings);

  let chunkStarted = Date.now();
  for (let iteration = 0; iteration < settings.iterations; iteration++) {
    if (settings.signal && settings.signal.aborted) {
      return null;
    }
    step(sim, Math.max(MIN_ALPHA, 1 - iteration / settings.iterations));
    stats.iterations++;

    const elapsed = Date.now() - chunkStarted;
    if ((iteration + 1) % settings.chunkIterations === 0 || elapsed >= settings.chunkMs) {
      stats.maxChunkMs = Math.max(stats.maxChunkMs, elapsed);
      stats.yields++;
      await yieldToEventLoop();
      chunkStarted = Date.now();
    }
  }
  stats.maxChunkMs = Math.max(stats.maxChunkMs, Date.now() - chunkStarted);
  if (settings.signal && settings.signal.aborted) {
    return null;
  }
  return collectResult(sim, graph, stats);
}

module.exports = { computeLayout, DEFAULT_OPTIONS };
