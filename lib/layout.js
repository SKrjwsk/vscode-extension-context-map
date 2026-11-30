'use strict';
// Deterministic layout for the graph view. Pure Node, no vscode.
//
// Every group is a disc. Its linked notes (at least one link to another note) form the core, laid out by
// a small force simulation in the group's own coordinates and kept inside a core radius. Its unlinked notes
// are not simulated: they are packed in tidy polar rows in a ring just outside the core, in path order
// around the circle, so each sub-cluster (normally the folder one level below the group folder; inside a
// group dominated by one folder, a child of that folder) fills one arc of the ring. The linked notes of a sub-folder are pulled towards an anchor in the direction of that arc, so a
// sub-folder reads as one wedge of the disc. Finally the discs are packed around the middle: pulled
// together, linked groups pulled towards each other, overlaps pushed apart.
// The same graph and seed give the same positions, whatever order the notes were listed in.
// The run is split into chunks that yield to the event loop, so no step blocks the editor.

const { comparePaths } = require('./path-utils');

const DEFAULT_OPTIONS = Object.freeze({
  seed: 1,
  iterations: 140, // simulation of the cores
  packingIterations: 120, // placement of the discs
  chunkIterations: 50, // SPEC: yield after every 50 layout iterations ...
  chunkMs: 20, // ... or sooner, when one chunk has already taken this long
});

// Disc geometry, in world units (1 unit = 1 screen pixel at zoom 1)
const CORE_BASE_RADIUS = 12;
const CORE_SPACING = 7; // core radius limit grows with sqrt(linked notes), so its area is proportional to them
const RING_GAP = 8; // between the core and the ring of unlinked notes
const EMPTY_CORE_RADIUS = 6; // a group without linked notes keeps this much room around its centre
const UNLINKED_SPACING = 6; // distance between unlinked notes in the ring
const MIN_GROUP_RADIUS = 12;
const ANCHOR_SHARE = 0.6; // how far from the centre a sub-folder anchor may sit, in core radii
const CORE_MARGIN = 2; // linked notes stay this far inside the core radius
const SUBGROUP_RADIUS_FACTOR = 1.3; // halo radius in RMS distances of the members from their centre
const MIN_SUBGROUP_RADIUS = 10;

// Dominated groups: when one sub-folder holds more than DOMINANT_SHARE of a group's notes (and the group has
// more than DOMINANT_MIN_NOTES), the sub-clusters are taken from that folder's children instead, repeatedly,
// at most DOMINANT_MAX_DEPTH folders deep.
const DOMINANT_SHARE = 0.6;
const DOMINANT_MIN_NOTES = 200;
const DOMINANT_MAX_DEPTH = 4;

// Forces on linked notes
const CELL_SIZE = 32; // repulsion cut-off distance and grid cell size
const GRID_OFFSET = 1 << 20;
const GRID_STRIDE = 1 << 21;
const REPULSION = 1.6;
const HUB_CHARGE = 2;
const DAMPING = 0.82;
const MAX_STEP = 20;
const MIN_ALPHA = 0.05;
const ANCHOR_PULL = 0.03;
const SAME_FOLDER_EDGE = { rest: 12, strength: 0.06 };
const SAME_GROUP_EDGE = { rest: 24, strength: 0.03 };

// Packing of the discs
const ELLIPSE_ASPECT = 1.5; // width : height of the start ring and of the pull towards the middle
const DISC_PADDING = 24; // free space between two discs
const CENTRE_PULL = 0.04;
const AFFINITY_PULL = 0.02; // per unit of log(1 + links between the two groups)
const FINAL_SEPARATION_PASSES = 20; // overlap-only passes at the end, so no two discs overlap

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

// ---------- input: canonical order, independent of the listing order ----------

function folderOf(path) {
  const slash = path.lastIndexOf('/');
  return slash < 0 ? '' : path.slice(0, slash);
}

// The folder one level below the group folder; '' for notes directly in the group folder.
function subfolderOf(path, groupId) {
  const folder = folderOf(path);
  const prefix = groupId === '' ? '' : `${groupId}/`;
  if (folder === groupId || !folder.startsWith(prefix)) {
    return '';
  }
  return folder.slice(prefix.length).split('/')[0];
}

// Folders of a note below the group folder, as segments; [] for a note directly in the group folder.
function segmentsBelowGroup(path, groupId) {
  const folder = folderOf(path);
  const prefix = groupId === '' ? '' : `${groupId}/`;
  if (folder === groupId || !folder.startsWith(prefix)) {
    return [];
  }
  return folder.slice(prefix.length).split('/');
}

// The chain of folders the sub-clusters of a group descend through: while one folder below the end of the
// chain holds more than DOMINANT_SHARE of all notes of the group, it is appended. [] for a balanced or small group.
function dominantChain(segmentLists) {
  const chain = [];
  if (segmentLists.length <= DOMINANT_MIN_NOTES) {
    return chain;
  }
  let candidates = segmentLists;
  while (chain.length < DOMINANT_MAX_DEPTH) {
    const depth = chain.length;
    const counts = new Map();
    for (const segments of candidates) {
      if (segments.length > depth) {
        counts.set(segments[depth], (counts.get(segments[depth]) || 0) + 1);
      }
    }
    const [name, count] = [...counts].sort((a, b) => b[1] - a[1] || comparePaths(a[0], b[0]))[0] || ['', 0];
    if (count <= DOMINANT_SHARE * segmentLists.length) {
      break;
    }
    chain.push(name);
    candidates = candidates.filter((segments) => segments[depth] === name);
  }
  return chain;
}

// The sub-cluster of a note: its id (unique within the group) and the label shown for it. Below the chain the
// cluster is the first folder, labelled with the path descended through ('Sources/child'); a note directly in a
// chain folder forms a cluster labelled with that folder's own name; a note directly in the group folder has ''.
function subclusterOf(segments, chain) {
  let depth = 0;
  while (depth < chain.length && depth < segments.length && segments[depth] === chain[depth]) {
    depth++;
  }
  if (depth === segments.length) {
    return { id: chain.slice(0, depth).join('/'), label: depth === 0 ? '' : chain[depth - 1] };
  }
  const path = [...chain.slice(0, depth), segments[depth]].join('/');
  return { id: path, label: path };
}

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
// Returns pairs of canonical note indexes.
function canonicalEdges(edges, canonicalIndexByPath) {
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
  return [...pairs].sort((a, b) => a - b).map((pair) => [Math.floor(pair / noteCount), pair % noteCount]);
}

function degreesOf(edges, noteCount) {
  const degrees = new Int32Array(noteCount);
  for (const [a, b] of edges) {
    degrees[a]++;
    degrees[b]++;
  }
  return degrees;
}

// ---------- groups and sub-folders ----------

// Per group: its sub-folders in path order ('' first), each with its linked and unlinked notes in path order.
function collectGroups(canonicalNotes, degrees, groupIds) {
  const groups = groupIds.map((id) => ({ id, subfolders: new Map(), linkedCount: 0, unlinkedCount: 0 }));
  const groupIndex = new Map(groupIds.map((id, index) => [id, index]));
  const groupOfNote = new Int32Array(canonicalNotes.length);
  const segmentLists = canonicalNotes.map((note) => segmentsBelowGroup(note.path, note.group));
  const segmentListsPerGroup = groups.map(() => []);
  canonicalNotes.forEach((note, canonical) => segmentListsPerGroup[groupIndex.get(note.group)].push(segmentLists[canonical]));
  const chains = segmentListsPerGroup.map(dominantChain);
  canonicalNotes.forEach((note, canonical) => {
    const g = groupIndex.get(note.group);
    const group = groups[g];
    const { id, label } = subclusterOf(segmentLists[canonical], chains[g]);
    if (!group.subfolders.has(id)) {
      group.subfolders.set(id, { id, label, linked: [], unlinked: [] });
    }
    const isLinked = degrees[canonical] > 0;
    group.subfolders.get(id)[isLinked ? 'linked' : 'unlinked'].push(canonical);
    group.linkedCount += isLinked ? 1 : 0;
    group.unlinkedCount += isLinked ? 0 : 1;
    groupOfNote[canonical] = g;
  });
  for (const group of groups) {
    group.subfolders = [...group.subfolders.values()].sort((a, b) => (a.id === '' ? -1 : b.id === '' ? 1 : comparePaths(a.id, b.id)));
    group.coreLimit = group.linkedCount > 0 ? CORE_BASE_RADIUS + CORE_SPACING * Math.sqrt(group.linkedCount) : 0;
    assignArcs(group);
  }
  return { groups, groupOfNote };
}

// The arc of the ring each sub-folder's unlinked notes will fill, as a share of the circle starting at the top.
// A sub-folder without unlinked notes gets an empty arc between its neighbours in path order.
function assignArcs(group) {
  let filled = 0;
  for (const subfolder of group.subfolders) {
    const share = group.unlinkedCount > 0 ? subfolder.unlinked.length / group.unlinkedCount : 1 / group.subfolders.length;
    subfolder.middleAngle = -Math.PI / 2 + (filled + share / 2) * 2 * Math.PI;
    filled += share;
  }
}

// ---------- simulation of the linked notes, each group in its own coordinates ----------

// Anchor of a sub-folder's linked notes: towards the middle of its arc, nearer the centre the larger its share of the core.
function anchorOffset(group, subfolder) {
  if (subfolder.linked.length === group.linkedCount) {
    return { x: 0, y: 0 };
  }
  const distance = group.coreLimit * ANCHOR_SHARE * (1 - Math.sqrt(subfolder.linked.length / group.linkedCount));
  return { x: distance * Math.cos(subfolder.middleAngle), y: distance * Math.sin(subfolder.middleAngle) };
}

// Groups are simulated side by side on a line (far enough apart that they never interact) and moved to
// their real place afterwards. Entities are the linked notes only, in canonical order.
function createSimulation(groups, edges, groupOfNote, degrees, options) {
  const members = [];
  groups.forEach((group, g) => {
    group.subfolders.forEach((subfolder, s) => {
      for (const canonical of subfolder.linked) {
        members.push({ canonical, g, s });
      }
    });
  });
  members.sort((a, b) => a.canonical - b.canonical);
  const entityOf = new Int32Array(degrees.length).fill(-1);
  members.forEach((member, entity) => {
    entityOf[member.canonical] = entity;
  });

  let lineX = 0;
  const homes = groups.map((group) => {
    lineX += group.coreLimit + 2 * CELL_SIZE;
    const home = lineX;
    lineX += group.coreLimit;
    return home;
  });

  const count = members.length;
  const sim = {
    count,
    entityOf,
    homes,
    folderOf: new Int32Array(count), // sub-folder index, unique over all groups
    homeX: new Float64Array(count),
    anchorX: new Float64Array(count),
    anchorY: new Float64Array(count),
    limit: new Float64Array(count), // how far from the group centre the note may go
    charge: new Float64Array(count),
    x: new Float64Array(count),
    y: new Float64Array(count),
    vx: new Float64Array(count),
    vy: new Float64Array(count),
    fx: new Float64Array(count),
    fy: new Float64Array(count),
    edges: edges.filter(([a, b]) => groupOfNote[a] === groupOfNote[b]).map(([a, b]) => [entityOf[a], entityOf[b]]),
  };

  const folderBase = [];
  let folders = 0;
  groups.forEach((group) => {
    folderBase.push(folders);
    folders += group.subfolders.length;
  });
  const hubDegree = degrees.reduce((highest, degree) => Math.max(highest, degree), 4) / 2;
  const random = createRandom(options.seed);
  members.forEach(({ canonical, g, s }, entity) => {
    const group = groups[g];
    const anchor = anchorOffset(group, group.subfolders[s]);
    const angle = random() * 2 * Math.PI;
    const distance = 0.35 * group.coreLimit * Math.sqrt(random());
    sim.folderOf[entity] = folderBase[g] + s;
    sim.homeX[entity] = homes[g];
    sim.anchorX[entity] = homes[g] + anchor.x;
    sim.anchorY[entity] = anchor.y;
    sim.limit[entity] = Math.max(0, group.coreLimit - CORE_MARGIN);
    sim.charge[entity] = degrees[canonical] >= hubDegree ? HUB_CHARGE : 1;
    sim.x[entity] = sim.anchorX[entity] + distance * Math.cos(angle);
    sim.y[entity] = sim.anchorY[entity] + distance * Math.sin(angle);
  });
  return sim;
}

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

function pull(sim, a, b, spring, alpha) {
  const dx = sim.x[b] - sim.x[a];
  const dy = sim.y[b] - sim.y[a];
  const distance = Math.sqrt(dx * dx + dy * dy) || 1;
  const force = (distance - spring.rest) * spring.strength * alpha;
  sim.fx[a] += (dx / distance) * force;
  sim.fy[a] += (dy / distance) * force;
  sim.fx[b] -= (dx / distance) * force;
  sim.fy[b] -= (dy / distance) * force;
}

function applySprings(sim, alpha) {
  for (const [a, b] of sim.edges) {
    pull(sim, a, b, sim.folderOf[a] === sim.folderOf[b] ? SAME_FOLDER_EDGE : SAME_GROUP_EDGE, alpha);
  }
  for (let i = 0; i < sim.count; i++) {
    sim.fx[i] += (sim.anchorX[i] - sim.x[i]) * ANCHOR_PULL * alpha;
    sim.fy[i] += (sim.anchorY[i] - sim.y[i]) * ANCHOR_PULL * alpha;
  }
}

function clampStep(value) {
  return Math.max(-MAX_STEP, Math.min(MAX_STEP, value));
}

// Moves the notes and keeps each inside the core of its group, so no note drifts away from its group.
function integrate(sim) {
  for (let i = 0; i < sim.count; i++) {
    sim.vx[i] = clampStep((sim.vx[i] + sim.fx[i]) * DAMPING);
    sim.vy[i] = clampStep((sim.vy[i] + sim.fy[i]) * DAMPING);
    sim.x[i] += sim.vx[i];
    sim.y[i] += sim.vy[i];
    sim.fx[i] = 0;
    sim.fy[i] = 0;
    const dx = sim.x[i] - sim.homeX[i];
    const distance = Math.sqrt(dx * dx + sim.y[i] * sim.y[i]);
    if (distance > sim.limit[i] && distance > 0) {
      sim.x[i] = sim.homeX[i] + (dx / distance) * sim.limit[i];
      sim.y[i] = (sim.y[i] / distance) * sim.limit[i];
    }
  }
}

function simulationStep(sim, alpha) {
  applyRepulsion(sim, alpha);
  applySprings(sim, alpha);
  integrate(sim);
}

// ---------- rings of unlinked notes ----------

// Rows of a ring from `innerRadius` outwards, each holding as many notes as fit its circumference, until
// all `count` notes have a place; the notes are spread evenly over the rows, so the density is uniform.
function ringRows(count, innerRadius) {
  const rows = [];
  let capacity = 0;
  for (let radius = innerRadius + UNLINKED_SPACING / 2; capacity < count; radius += UNLINKED_SPACING) {
    const fits = Math.max(1, Math.floor((2 * Math.PI * radius) / UNLINKED_SPACING));
    rows.push({ radius, fits });
    capacity += fits;
  }
  let placed = 0;
  rows.forEach((row, position) => {
    const isLast = position === rows.length - 1;
    row.count = isLast ? count - placed : Math.min(count - placed, Math.round((row.fits * count) / capacity));
    placed += row.count;
  });
  return rows.filter((row) => row.count > 0);
}

// Ring slots ordered by angle from the top, clockwise, so consecutive notes in path order sit side by side.
function ringSlots(count, innerRadius) {
  const slots = [];
  for (const row of ringRows(count, innerRadius)) {
    for (let slot = 0; slot < row.count; slot++) {
      slots.push({ turn: (slot + 0.5) / row.count, radius: row.radius });
    }
  }
  slots.sort((a, b) => a.turn - b.turn || a.radius - b.radius);
  return slots.map((slot) => {
    const angle = -Math.PI / 2 + slot.turn * 2 * Math.PI;
    return { x: slot.radius * Math.cos(angle), y: slot.radius * Math.sin(angle), radius: slot.radius };
  });
}

// Local positions (relative to the group centre) of every note of every group, and each group's core and outer radius.
function shapeGroups(groups, sim, localX, localY) {
  groups.forEach((group, g) => {
    let coreRadius = 0;
    for (const subfolder of group.subfolders) {
      for (const canonical of subfolder.linked) {
        const entity = sim.entityOf[canonical];
        localX[canonical] = Number.isFinite(sim.x[entity]) ? sim.x[entity] - sim.homes[g] : 0;
        localY[canonical] = Number.isFinite(sim.y[entity]) ? sim.y[entity] : 0;
        coreRadius = Math.max(coreRadius, Math.hypot(localX[canonical], localY[canonical]));
      }
    }
    const ringStart = group.linkedCount > 0 ? coreRadius + RING_GAP : EMPTY_CORE_RADIUS;
    const unlinked = group.subfolders.flatMap((subfolder) => subfolder.unlinked);
    const slots = ringSlots(unlinked.length, ringStart);
    let radius = Math.max(MIN_GROUP_RADIUS, coreRadius + CORE_MARGIN);
    unlinked.forEach((canonical, position) => {
      localX[canonical] = slots[position].x;
      localY[canonical] = slots[position].y;
      radius = Math.max(radius, slots[position].radius + UNLINKED_SPACING / 2);
    });
    group.coreRadius = coreRadius;
    group.radius = radius;
  });
}

// ---------- packing of the discs ----------

// Start: centres on an ellipse in size order, big and small alternating, spaced by their diameters.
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

function startCentres(groups) {
  const centres = groups.map(() => ({ x: 0, y: 0 }));
  if (groups.length === 1) {
    return centres;
  }
  const order = alternateBigAndSmall(groups.map((_, index) => index));
  const arcs = order.map((index) => 2 * groups[index].radius + DISC_PADDING);
  const perimeter = arcs.reduce((sum, arc) => sum + arc, 0);
  const radiusX = perimeter / (2 * Math.PI);
  let travelled = 0;
  order.forEach((groupIndex, position) => {
    const angle = ((travelled + arcs[position] / 2) / perimeter) * 2 * Math.PI - Math.PI / 2;
    centres[groupIndex] = { x: radiusX * ELLIPSE_ASPECT * Math.cos(angle), y: radiusX * Math.sin(angle) };
    travelled += arcs[position];
  });
  return centres;
}

// Links between groups, as [a, b, weight] with a < b, sorted.
function groupAffinities(edges, groupOfNote) {
  const counts = new Map();
  for (const [a, b] of edges) {
    const ga = groupOfNote[a];
    const gb = groupOfNote[b];
    if (ga !== gb) {
      const key = `${Math.min(ga, gb)}:${Math.max(ga, gb)}`;
      counts.set(key, (counts.get(key) || 0) + 1);
    }
  }
  return [...counts]
    .map(([key, count]) => [...key.split(':').map(Number), Math.log1p(count)])
    .sort((p, q) => p[0] - q[0] || p[1] - q[1]);
}

// Pushes every overlapping pair apart; the larger disc moves less.
function separateDiscs(groups, centres) {
  for (let i = 0; i < groups.length; i++) {
    for (let j = i + 1; j < groups.length; j++) {
      let dx = centres[j].x - centres[i].x;
      let dy = centres[j].y - centres[i].y;
      let distance = Math.sqrt(dx * dx + dy * dy);
      const needed = groups[i].radius + groups[j].radius + DISC_PADDING;
      if (distance >= needed) {
        continue;
      }
      if (distance === 0) {
        dx = 1;
        dy = (j - i) * 0.01; // identical centres: a fixed nudge keeps the result deterministic
        distance = Math.sqrt(dx * dx + dy * dy);
      }
      const overlap = needed - distance;
      const areaI = groups[i].radius ** 2;
      const areaJ = groups[j].radius ** 2;
      const shareI = areaJ / (areaI + areaJ);
      centres[i].x -= (dx / distance) * overlap * shareI;
      centres[i].y -= (dy / distance) * overlap * shareI;
      centres[j].x += (dx / distance) * overlap * (1 - shareI);
      centres[j].y += (dy / distance) * overlap * (1 - shareI);
    }
  }
}

// One packing step: pull towards the middle (less horizontally, so the picture stays wide), pull linked
// groups together, then remove overlaps.
function packingStep(groups, centres, affinities, alpha) {
  for (const centre of centres) {
    centre.x -= centre.x * (CENTRE_PULL / ELLIPSE_ASPECT) * alpha;
    centre.y -= centre.y * CENTRE_PULL * alpha;
  }
  for (const [a, b, weight] of affinities) {
    const dx = centres[b].x - centres[a].x;
    const dy = centres[b].y - centres[a].y;
    const distance = Math.sqrt(dx * dx + dy * dy) || 1;
    const gap = distance - groups[a].radius - groups[b].radius - DISC_PADDING;
    if (gap <= 0) {
      continue;
    }
    const move = Math.min(gap / 2, gap * AFFINITY_PULL * weight * alpha);
    centres[a].x += (dx / distance) * move;
    centres[a].y += (dy / distance) * move;
    centres[b].x -= (dx / distance) * move;
    centres[b].y -= (dy / distance) * move;
  }
  separateDiscs(groups, centres);
}

// ---------- output ----------

function round(value) {
  return Math.round(value * 10) / 10;
}

// Centre and halo radius of a sub-folder: from its linked notes when it has any (its unlinked notes are an
// arc of the ring anyway), else from its unlinked notes.
function subgroupShape(members, xs, ys) {
  const cx = members.reduce((sum, canonical) => sum + xs[canonical], 0) / members.length;
  const cy = members.reduce((sum, canonical) => sum + ys[canonical], 0) / members.length;
  const meanSquare = members.reduce((sum, canonical) => sum + (xs[canonical] - cx) ** 2 + (ys[canonical] - cy) ** 2, 0) / members.length;
  return { x: cx, y: cy, radius: Math.max(MIN_SUBGROUP_RADIUS, SUBGROUP_RADIUS_FACTOR * Math.sqrt(meanSquare)) };
}

// notes: { x, y, subgroup } in the order of graph.notes; groups: sorted by size (largest first), then id,
// with the outer radius and the core radius; subgroups: one per sub-folder of every group, in group order.
function collectResult({ graph, noteOrder, groups, centres, localX, localY, stats }) {
  const xs = new Float64Array(noteOrder.length);
  const ys = new Float64Array(noteOrder.length);
  const subgroups = [];
  const subgroupOf = new Int32Array(noteOrder.length);
  groups.forEach((group, g) => {
    for (const subfolder of group.subfolders) {
      const all = [...subfolder.linked, ...subfolder.unlinked];
      for (const canonical of all) {
        xs[canonical] = centres[g].x + localX[canonical];
        ys[canonical] = centres[g].y + localY[canonical];
        subgroupOf[canonical] = subgroups.length;
      }
      const shape = subgroupShape(subfolder.linked.length > 0 ? subfolder.linked : subfolder.unlinked, xs, ys);
      subgroups.push({
        group: group.id,
        label: subfolder.label,
        count: all.length,
        linked: subfolder.linked.length,
        x: round(shape.x),
        y: round(shape.y),
        radius: round(shape.radius),
      });
    }
  });
  const notes = new Array(graph.notes.length);
  noteOrder.forEach((original, canonical) => {
    notes[original] = { x: round(xs[canonical]), y: round(ys[canonical]), subgroup: subgroupOf[canonical] };
  });
  const groupResults = groups.map((group, g) => ({
    id: group.id,
    x: round(centres[g].x),
    y: round(centres[g].y),
    radius: round(group.radius),
    coreRadius: round(group.coreRadius),
  }));
  return { notes, groups: groupResults, subgroups, stats };
}

function yieldToEventLoop() {
  return new Promise((resolve) => setImmediate(resolve));
}

// Runs `count` steps of `step(alpha)` with alpha falling from 1 to MIN_ALPHA, yielding between chunks.
// Returns false when the run was cancelled.
async function runChunked(count, step, settings, stats) {
  let chunkStarted = Date.now();
  for (let iteration = 0; iteration < count; iteration++) {
    if (settings.signal && settings.signal.aborted) {
      return false;
    }
    step(Math.max(MIN_ALPHA, 1 - iteration / count));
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
  return !(settings.signal && settings.signal.aborted);
}

// graph: { notes: [{ path, group, isIndex }], edges: [{ from, to }] } (paths), as built by graph.js.
// options: { seed, iterations, packingIterations, chunkIterations, chunkMs, signal: { aborted } }.
// Resolves to { notes: [{ x, y, subgroup }], groups: [{ id, x, y, radius, coreRadius }],
// subgroups: [{ group, label, count, linked, x, y, radius }], stats: { iterations, yields, maxChunkMs } },
// or to null when `signal.aborted` became true.
async function computeLayout(graph, options = {}) {
  const settings = { ...DEFAULT_OPTIONS, ...options };
  const stats = { iterations: 0, yields: 0, maxChunkMs: 0 };
  const noteOrder = sortedNoteOrder(graph.notes);
  const canonicalNotes = noteOrder.map((original) => graph.notes[original]);
  const canonicalIndexByPath = new Map(canonicalNotes.map((note, canonical) => [note.path, canonical]));
  const edges = canonicalEdges(graph.edges, canonicalIndexByPath);
  const degrees = degreesOf(edges, canonicalNotes.length);
  const { groups, groupOfNote } = collectGroups(canonicalNotes, degrees, sortedGroupIds(countNotesPerGroup(graph.notes)));

  const sim = createSimulation(groups, edges, groupOfNote, degrees, settings);
  if (!(await runChunked(settings.iterations, (alpha) => simulationStep(sim, alpha), settings, stats))) {
    return null;
  }
  const localX = new Float64Array(canonicalNotes.length);
  const localY = new Float64Array(canonicalNotes.length);
  shapeGroups(groups, sim, localX, localY);

  const centres = startCentres(groups);
  const affinities = groupAffinities(edges, groupOfNote);
  if (!(await runChunked(settings.packingIterations, (alpha) => packingStep(groups, centres, affinities, alpha), settings, stats))) {
    return null;
  }
  for (let pass = 0; pass < FINAL_SEPARATION_PASSES; pass++) {
    separateDiscs(groups, centres);
  }
  return collectResult({ graph, noteOrder, groups, centres, localX, localY, stats });
}

module.exports = {
  computeLayout,
  subfolderOf,
  segmentsBelowGroup,
  dominantChain,
  subclusterOf,
  DEFAULT_OPTIONS,
  DOMINANT_SHARE,
  DOMINANT_MIN_NOTES,
  DOMINANT_MAX_DEPTH,
};
