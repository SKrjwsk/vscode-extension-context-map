'use strict';
// Graph view (webview side). It only draws what the extension host sends and asks the host to open
// a note. Note titles, paths, descriptions and group names come from files and are untrusted: they
// reach the page only through textContent, setAttribute on inert attributes, and canvas fillText.
(function () {
  const vscodeApi = acquireVsCodeApi();

  const MAX_DRAWN_NOTES = 2000; // above this many visible notes only the group nodes are drawn
  const MAX_NEIGHBOURS_LISTED = 200;
  const MIN_SCALE = 0.05;
  const MAX_SCALE = 8;
  const CLICK_DISTANCE = 4;
  const SAVE_DELAY_MS = 300;
  const GROUP_HUES = [210, 35, 145, 285, 55, 175, 320, 95, 250, 25, 120, 195]; // no red: red means "issue"
  const PULSE_MS = 1400;
  const MAX_PULSES = 10;
  const KNOWN_EVENT_KINDS = new Set(['created', 'changed', 'deleted']);
  const EDGE_LABELS = { wikilink: 'Wikilinks', mdlink: 'Markdown links', path: 'Path links' };
  const RULE_LABELS = {
    deadLink: 'Dead link',
    ambiguousWikilink: 'Ambiguous wikilink',
    fileWarning: 'File warning',
    missingDescription: 'Missing description',
    orphan: 'Orphan note',
    folderWithoutIndex: 'Folder without index note',
    requiredFields: 'Missing required fields',
  };
  // control characters, zero-width characters and bidi overrides: stripped from everything displayed
  const INVISIBLE_CHARACTERS = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;

  const byId = (id) => document.getElementById(id);
  const dom = {
    canvas: byId('graph'),
    stage: byId('stage'),
    list: byId('noteList'),
    legend: byId('legend'),
    tooltip: byId('tooltip'),
    message: byId('message'),
    banner: byId('banner'),
    panel: byId('panel'),
    search: byId('search'),
    matchCount: byId('matchCount'),
    edgeFilters: byId('edgeFilters'),
    fitButton: byId('fitButton'),
    folderButton: byId('folderButton'),
    scanStatus: byId('scanStatus'),
    tiles: byId('tiles'),
  };
  const context = dom.canvas.getContext('2d');

  const state = {
    graph: null,
    adjacency: [], // per note: [{ other, type }] (both directions)
    incoming: [],
    outgoing: [],
    radii: [],
    edgeBuckets: [],
    hiddenGroupIds: new Set(),
    hiddenEdgeTypes: new Set(),
    hiddenRules: new Set(), // view-only filter of the issue marks; never written to settings
    pulses: [], // [{ index, startedAt }] rings around notes the watcher just updated
    lastEventSeq: null,
    query: '',
    matches: null, // Uint8Array while a query is active
    selected: -1,
    hovered: -1,
    hoveredGroup: -1,
    highlight: null, // Set of note indexes: the selection and its neighbours
    visible: [],
    visibleCount: 0,
    tooManyNotes: false,
    view: { scale: 1, x: 0, y: 0 },
    width: 0,
    height: 0,
    pixelRatio: 1,
    theme: null,
    drawQueued: false,
    saveTimer: null,
    listFocused: false,
    pointerFocus: false,
    folderKey: null,
    needsFit: false,
  };

  // ---------- text and DOM helpers ----------

  function displayText(value) {
    return String(value === undefined || value === null ? '' : value).replace(INVISIBLE_CHARACTERS, '');
  }

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) {
      node.className = className;
    }
    if (text !== undefined) {
      node.textContent = displayText(text);
    }
    return node;
  }

  function noteTitle(note) {
    return displayText(note.title) || displayText(note.path.split('/').pop());
  }

  function plural(count, noun) {
    return `${count} ${noun}${count === 1 ? '' : 's'}`;
  }

  // ---------- theme ----------

  function themeKind() {
    const classes = document.body.classList;
    if (classes.contains('vscode-high-contrast-light')) {
      return 'highContrastLight';
    }
    if (classes.contains('vscode-high-contrast')) {
      return 'highContrastDark';
    }
    return classes.contains('vscode-light') ? 'light' : 'dark';
  }

  const PALETTE_SHAPE = {
    dark: { saturation: 65, lightness: 62 },
    light: { saturation: 70, lightness: 36 },
    highContrastDark: { saturation: 95, lightness: 72 },
    highContrastLight: { saturation: 95, lightness: 24 },
  };

  function readTheme() {
    const style = getComputedStyle(document.body);
    const read = (name, fallback) => style.getPropertyValue(name).trim() || fallback;
    const shape = PALETTE_SHAPE[themeKind()];
    state.theme = {
      background: read('--vscode-editor-background', '#1e1e1e'),
      foreground: read('--vscode-foreground', '#cccccc'),
      muted: read('--vscode-descriptionForeground', '#9d9d9d'),
      surface: read('--vscode-editorWidget-background', '#252526'),
      border: read('--vscode-panel-border', '#454545'),
      focus: read('--vscode-focusBorder', '#007fd4'),
      error: read('--vscode-editorError-foreground', '#f14c4c'),
      font: read('--vscode-font-family', 'sans-serif'),
      fontSize: parseFloat(read('--vscode-font-size', '13')) || 13,
      palette: GROUP_HUES.map((hue) => `hsl(${hue}, ${shape.saturation}%, ${shape.lightness}%)`),
    };
  }

  function groupColour(groupIndex) {
    return state.theme.palette[groupIndex % state.theme.palette.length];
  }

  // ---------- data ----------

  function isGraphPayload(graph) {
    return (
      graph !== null &&
      typeof graph === 'object' &&
      Array.isArray(graph.notes) &&
      Array.isArray(graph.groups) &&
      Array.isArray(graph.edges) &&
      Array.isArray(graph.edgeTypes)
    );
  }

  function noteRadius(note) {
    return 2 + Math.min(8, Math.sqrt(note.inDegree) * 1.8) + (note.isIndex ? 2 : 0);
  }

  function indexGraph(graph) {
    const count = graph.notes.length;
    state.adjacency = graph.notes.map(() => []);
    state.incoming = graph.notes.map(() => []);
    state.outgoing = graph.notes.map(() => []);
    state.radii = graph.notes.map(noteRadius);
    state.edgeBuckets = [];
    const buckets = new Map();
    graph.edges.forEach(([from, to, type], edgeIndex) => {
      if (!(from < count && to < count)) {
        return;
      }
      state.adjacency[from].push({ other: to, type });
      state.adjacency[to].push({ other: from, type });
      state.outgoing[from].push({ other: to, type });
      state.incoming[to].push({ other: from, type });
      const key = graph.notes[from].group * graph.edgeTypes.length + type;
      if (!buckets.has(key)) {
        buckets.set(key, { type, group: graph.notes[from].group, edges: [] });
      }
      buckets.get(key).edges.push(edgeIndex);
    });
    state.edgeBuckets = [...buckets.values()];
  }

  function isGroupShown(groupIndex) {
    return !state.hiddenGroupIds.has(state.graph.groups[groupIndex].id);
  }

  function isEdgeTypeShown(type) {
    return !state.hiddenEdgeTypes.has(state.graph.edgeTypes[type]);
  }

  function isRuleShown(rule) {
    return !state.hiddenRules.has(rule);
  }

  function isNoteDrawn(index) {
    return !state.tooManyNotes && state.visible[index] === 1;
  }

  function recomputeVisibility() {
    const { notes } = state.graph;
    state.visible = notes.map((note) => (isGroupShown(note.group) ? 1 : 0));
    state.visibleCount = state.visible.reduce((sum, flag) => sum + flag, 0);
    state.tooManyNotes = state.visibleCount > MAX_DRAWN_NOTES;
    if (state.selected >= 0 && !isNoteDrawn(state.selected)) {
      state.selected = -1;
    }
    recomputeMatches();
    recomputeHighlight();
  }

  function recomputeMatches() {
    const query = state.query.trim().toLowerCase();
    if (query === '') {
      state.matches = null;
      dom.matchCount.textContent = '';
      return;
    }
    state.matches = new Uint8Array(state.graph.notes.length);
    let count = 0;
    state.graph.notes.forEach((note, index) => {
      const hit = isNoteDrawn(index) && (displayText(note.title).toLowerCase().includes(query) || note.path.toLowerCase().includes(query));
      state.matches[index] = hit ? 1 : 0;
      count += hit ? 1 : 0;
    });
    dom.matchCount.textContent = plural(count, 'match');
  }

  function neighboursOf(index) {
    return state.adjacency[index].filter((entry) => isEdgeTypeShown(entry.type) && isNoteDrawn(entry.other) && entry.other !== index);
  }

  function recomputeHighlight() {
    if (state.selected < 0) {
      state.highlight = null;
      return;
    }
    state.highlight = new Set([state.selected, ...neighboursOf(state.selected).map((entry) => entry.other)]);
  }

  function selectedPath() {
    return state.graph && state.selected >= 0 ? state.graph.notes[state.selected].path : null;
  }

  function applyGraph(graph) {
    const keptPath = selectedPath();
    const isNewFolder = state.folderKey !== graph.folderKey;
    state.graph = graph;
    indexGraph(graph);
    state.selected = findNote(isNewFolder ? beginFolder(graph) : keptPath);
    startPulses(isNewFolder);
    recomputeVisibility();
    renderAll();
    fitIfNeeded();
    requestDraw();
  }

  function findNote(path) {
    return path ? state.graph.notes.findIndex((note) => note.path === path) : -1;
  }

  function fitIfNeeded() {
    if (state.needsFit && state.width > 0 && state.graph) {
      state.needsFit = false;
      fitView();
    }
  }

  // ---------- persistence (the webview is created again when the tab is shown) ----------

  function savedState() {
    try {
      return vscodeApi.getState() || null;
    } catch (error) {
      return null;
    }
  }

  function stringSet(value) {
    return new Set(Array.isArray(value) ? value.filter((item) => typeof item === 'string') : []);
  }

  // Starts a folder with the saved UI state when it was saved for this folder, with defaults otherwise.
  // Returns the path of the note to select again, if any.
  function beginFolder(graph) {
    const saved = savedState();
    const matches = saved !== null && saved.folderKey === graph.folderKey;
    state.folderKey = graph.folderKey;
    state.hiddenGroupIds = matches ? stringSet(saved.hiddenGroupIds) : new Set();
    state.hiddenEdgeTypes = matches ? stringSet(saved.hiddenEdgeTypes) : new Set();
    state.hiddenRules = matches ? stringSet(saved.hiddenRules) : new Set();
    state.query = matches && typeof saved.query === 'string' ? saved.query : '';
    dom.search.value = state.query;
    const savedView = matches ? saved.view : null;
    const viewIsValid = savedView && [savedView.scale, savedView.x, savedView.y].every(Number.isFinite);
    state.view = viewIsValid ? { scale: clampScale(savedView.scale), x: savedView.x, y: savedView.y } : { scale: 1, x: 0, y: 0 };
    state.needsFit = !viewIsValid;
    return matches && typeof saved.selectedPath === 'string' ? saved.selectedPath : null;
  }

  function scheduleSave() {
    clearTimeout(state.saveTimer);
    state.saveTimer = setTimeout(saveState, SAVE_DELAY_MS);
  }

  function saveState() {
    if (!state.graph) {
      return;
    }
    try {
      vscodeApi.setState({
        folderKey: state.graph.folderKey,
        hiddenGroupIds: [...state.hiddenGroupIds],
        hiddenEdgeTypes: [...state.hiddenEdgeTypes],
        hiddenRules: [...state.hiddenRules],
        query: state.query,
        selectedPath: selectedPath(),
        view: state.view,
      });
    } catch (error) {
      // state is a convenience only
    }
  }

  // ---------- geometry ----------

  function clampScale(scale) {
    return Math.min(MAX_SCALE, Math.max(MIN_SCALE, scale));
  }

  function toScreenX(x) {
    return x * state.view.scale + state.view.x;
  }

  function toScreenY(y) {
    return y * state.view.scale + state.view.y;
  }

  function toWorld(screenX, screenY) {
    return { x: (screenX - state.view.x) / state.view.scale, y: (screenY - state.view.y) / state.view.scale };
  }

  function drawnGroupIndexes() {
    return state.graph.groups.map((_, index) => index).filter(isGroupShown);
  }

  function allDrawnPoints() {
    const points = drawnGroupIndexes().map((index) => state.graph.groups[index]);
    state.graph.notes.forEach((note, index) => {
      if (isNoteDrawn(index)) {
        points.push(note);
      }
    });
    return points;
  }

  function groupPoints(groupIndex) {
    const points = [state.graph.groups[groupIndex]];
    state.graph.notes.forEach((note, index) => {
      if (note.group === groupIndex && isNoteDrawn(index)) {
        points.push(note);
      }
    });
    return points;
  }

  function fitView(points = allDrawnPoints()) {
    if (points.length === 0 || state.width === 0) {
      return;
    }
    const xs = points.map((point) => point.x);
    const ys = points.map((point) => point.y);
    const padding = 60;
    const spanX = Math.max(...xs) - Math.min(...xs) + padding * 2;
    const spanY = Math.max(...ys) - Math.min(...ys) + padding * 2;
    const scale = clampScale(Math.min(state.width / spanX, state.height / spanY));
    state.view = {
      scale,
      x: state.width / 2 - ((Math.max(...xs) + Math.min(...xs)) / 2) * scale,
      y: state.height / 2 - ((Math.max(...ys) + Math.min(...ys)) / 2) * scale,
    };
    scheduleSave();
  }

  function centerOn(index) {
    const note = state.graph.notes[index];
    state.view.scale = Math.max(state.view.scale, 1);
    state.view.x = state.width / 2 - note.x * state.view.scale;
    state.view.y = state.height / 2 - note.y * state.view.scale;
    scheduleSave();
  }

  function resizeCanvas() {
    const box = dom.canvas.getBoundingClientRect();
    state.pixelRatio = window.devicePixelRatio || 1;
    state.width = box.width;
    state.height = box.height;
    dom.canvas.width = Math.max(1, Math.round(box.width * state.pixelRatio));
    dom.canvas.height = Math.max(1, Math.round(box.height * state.pixelRatio));
  }

  // ---------- drawing ----------

  function requestDraw() {
    if (state.drawQueued) {
      return;
    }
    state.drawQueued = true;
    requestAnimationFrame(() => {
      state.drawQueued = false;
      draw();
    });
  }

  function draw() {
    const ratio = state.pixelRatio;
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
    context.fillStyle = state.theme.background;
    context.fillRect(0, 0, state.width, state.height);
    if (!state.graph) {
      return;
    }
    context.setTransform(ratio * state.view.scale, 0, 0, ratio * state.view.scale, ratio * state.view.x, ratio * state.view.y);
    if (!state.tooManyNotes) {
      drawEdges();
      drawHighlightedEdges();
      drawDeadLinkStubs();
      drawNotes();
      drawPulses();
    }
    drawGroupNodes();
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
    drawLabels();
  }

  function dimmedAlpha(index) {
    if (state.highlight && !state.highlight.has(index)) {
      return 0.18;
    }
    return state.matches && !state.matches[index] ? 0.15 : 1;
  }

  function drawEdges() {
    const { notes } = state.graph;
    const faded = state.highlight !== null || state.matches !== null;
    context.lineWidth = 0.8 / state.view.scale;
    context.globalAlpha = faded ? 0.08 : 0.28;
    for (const bucket of state.edgeBuckets) {
      if (!isEdgeTypeShown(bucket.type) || !isGroupShown(bucket.group)) {
        continue;
      }
      context.strokeStyle = groupColour(bucket.group);
      context.setLineDash(state.graph.edgeTypes[bucket.type] === 'path' ? [3 / state.view.scale, 3 / state.view.scale] : []);
      context.beginPath();
      for (const edgeIndex of bucket.edges) {
        const [from, to] = state.graph.edges[edgeIndex];
        if (state.visible[to] === 1) {
          context.moveTo(notes[from].x, notes[from].y);
          context.lineTo(notes[to].x, notes[to].y);
        }
      }
      context.stroke();
    }
    context.setLineDash([]);
    context.globalAlpha = 1;
  }

  function drawHighlightedEdges() {
    if (state.selected < 0) {
      return;
    }
    const { notes } = state.graph;
    const selected = notes[state.selected];
    context.strokeStyle = state.theme.foreground;
    context.lineWidth = 1.6 / state.view.scale;
    context.beginPath();
    for (const entry of neighboursOf(state.selected)) {
      context.moveTo(selected.x, selected.y);
      context.lineTo(notes[entry.other].x, notes[entry.other].y);
    }
    context.stroke();
  }

  function stubAngle(note) {
    const group = state.graph.groups[note.group];
    const away = Math.atan2(note.y - group.y, note.x - group.x);
    return Number.isFinite(away) && (note.x !== group.x || note.y !== group.y) ? away : 0;
  }

  // Dashed red stub ending in a cross: the note has a link to a target that does not exist.
  function drawDeadLinkStubs() {
    const length = 14 / state.view.scale;
    const cross = 3 / state.view.scale;
    context.strokeStyle = state.theme.error;
    context.lineWidth = 1 / state.view.scale;
    state.graph.notes.forEach((note, index) => {
      if (note.deadLinks === 0 || !isRuleShown('deadLink') || !isNoteDrawn(index)) {
        return;
      }
      const angle = stubAngle(note);
      const startX = note.x + Math.cos(angle) * state.radii[index];
      const startY = note.y + Math.sin(angle) * state.radii[index];
      const endX = note.x + Math.cos(angle) * (state.radii[index] + length);
      const endY = note.y + Math.sin(angle) * (state.radii[index] + length);
      context.globalAlpha = dimmedAlpha(index);
      context.setLineDash([2 / state.view.scale, 2 / state.view.scale]);
      context.beginPath();
      context.moveTo(startX, startY);
      context.lineTo(endX, endY);
      context.stroke();
      context.setLineDash([]);
      context.beginPath();
      context.moveTo(endX - cross, endY - cross);
      context.lineTo(endX + cross, endY + cross);
      context.moveTo(endX - cross, endY + cross);
      context.lineTo(endX + cross, endY - cross);
      context.stroke();
    });
    context.globalAlpha = 1;
  }

  function drawNotes() {
    const minimum = 1.5 / state.view.scale;
    state.graph.notes.forEach((note, index) => {
      if (state.visible[index] !== 1) {
        return;
      }
      const radius = Math.max(state.radii[index], minimum);
      context.globalAlpha = dimmedAlpha(index);
      context.fillStyle = groupColour(note.group);
      context.beginPath();
      context.arc(note.x, note.y, radius, 0, Math.PI * 2);
      context.fill();
      if (note.issues.some(isRuleShown)) {
        strokeRing(note, radius + 3 / state.view.scale, state.theme.error, 1.4);
      }
      if (note.isIndex) {
        strokeRing(note, radius + 1.5 / state.view.scale, state.theme.foreground, 0.8);
      }
    });
    context.globalAlpha = 1;
    drawSelectionRings();
  }

  function prefersReducedMotion() {
    return window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  }

  // A ring that grows and fades around a note the watcher just updated; steady for the same time when motion is reduced.
  function drawPulses() {
    const now = performance.now();
    state.pulses = state.pulses.filter((pulse) => now - pulse.startedAt < PULSE_MS);
    for (const pulse of state.pulses) {
      if (!isNoteDrawn(pulse.index)) {
        continue;
      }
      const progress = (now - pulse.startedAt) / PULSE_MS;
      const growth = prefersReducedMotion() ? 8 : 6 + 20 * progress;
      context.globalAlpha = prefersReducedMotion() ? 1 : 1 - progress;
      strokeRing(state.graph.notes[pulse.index], state.radii[pulse.index] + growth / state.view.scale, state.theme.focus, 2);
    }
    context.globalAlpha = 1;
    if (state.pulses.length > 0) {
      requestDraw();
    }
  }

  function strokeRing(note, radius, colour, widthInPixels) {
    context.strokeStyle = colour;
    context.lineWidth = widthInPixels / state.view.scale;
    context.beginPath();
    context.arc(note.x, note.y, radius, 0, Math.PI * 2);
    context.stroke();
  }

  function drawSelectionRings() {
    const { notes } = state.graph;
    if (state.hovered >= 0 && isNoteDrawn(state.hovered)) {
      strokeRing(notes[state.hovered], state.radii[state.hovered] + 5 / state.view.scale, state.theme.muted, 1.2);
    }
    if (state.selected >= 0) {
      const ringColour = state.listFocused ? state.theme.focus : state.theme.foreground;
      strokeRing(notes[state.selected], state.radii[state.selected] + 6 / state.view.scale, ringColour, 2);
    }
  }

  function drawGroupNodes() {
    state.graph.groups.forEach((group, index) => {
      if (!isGroupShown(index)) {
        return;
      }
      const radius = 11 / state.view.scale;
      context.fillStyle = state.theme.background;
      context.strokeStyle = groupColour(index);
      context.lineWidth = 3 / state.view.scale;
      context.beginPath();
      context.arc(group.x, group.y, radius, 0, Math.PI * 2);
      context.fill();
      context.stroke();
      if (index === state.hoveredGroup) {
        context.strokeStyle = state.theme.foreground;
        context.lineWidth = 1 / state.view.scale;
        context.beginPath();
        context.arc(group.x, group.y, radius + 3 / state.view.scale, 0, Math.PI * 2);
        context.stroke();
      }
    });
  }

  // Labels are drawn in screen space so they keep their size at every zoom level.
  function drawPill(text, screenX, screenY, colour) {
    context.font = `${state.theme.fontSize}px ${state.theme.font}`;
    const width = context.measureText(text).width + 12;
    const height = state.theme.fontSize + 8;
    context.fillStyle = state.theme.surface;
    context.strokeStyle = colour;
    context.lineWidth = 1;
    context.beginPath();
    context.rect(screenX - width / 2, screenY, width, height);
    context.fill();
    context.stroke();
    context.fillStyle = state.theme.foreground;
    context.textBaseline = 'middle';
    context.textAlign = 'center';
    context.fillText(text, screenX, screenY + height / 2);
  }

  function labelledNoteIndexes() {
    const labelled = new Set();
    if (state.view.scale >= 0.5) {
      state.graph.notes.forEach((note, index) => {
        if (note.isIndex && isNoteDrawn(index)) {
          labelled.add(index);
        }
      });
    }
    if (state.highlight) {
      state.highlight.forEach((index) => labelled.add(index));
    }
    if (state.hovered >= 0) {
      labelled.add(state.hovered);
    }
    return labelled;
  }

  function drawLabels() {
    const { notes, groups } = state.graph;
    context.globalAlpha = 1;
    for (const index of labelledNoteIndexes()) {
      const note = notes[index];
      drawPill(noteTitle(note), toScreenX(note.x), toScreenY(note.y) + state.radii[index] * state.view.scale + 4, groupColour(note.group));
    }
    groups.forEach((group, index) => {
      if (isGroupShown(index)) {
        drawPill(`${displayText(group.label)} (${group.count})`, toScreenX(group.x), toScreenY(group.y) + 16, groupColour(index));
      }
    });
  }

  // ---------- hit testing and tooltip ----------

  function hitTest(screenX, screenY) {
    const point = toWorld(screenX, screenY);
    const slack = 4 / state.view.scale;
    if (!state.tooManyNotes) {
      for (let index = state.graph.notes.length - 1; index >= 0; index--) {
        const note = state.graph.notes[index];
        const reach = Math.max(state.radii[index], 1.5 / state.view.scale) + slack;
        if (state.visible[index] === 1 && Math.hypot(note.x - point.x, note.y - point.y) <= reach) {
          return { note: index, group: -1 };
        }
      }
    }
    const reach = 14 / state.view.scale;
    for (let index = 0; index < state.graph.groups.length; index++) {
      const group = state.graph.groups[index];
      if (isGroupShown(index) && Math.hypot(group.x - point.x, group.y - point.y) <= reach) {
        return { note: -1, group: index };
      }
    }
    return { note: -1, group: -1 };
  }

  function fillNoteTooltip(note) {
    dom.tooltip.append(element('b', '', noteTitle(note)), element('small', '', note.path));
    if (note.description) {
      dom.tooltip.append(element('small', '', note.description));
    }
    dom.tooltip.append(element('small', '', `in ${note.inDegree} · out ${note.outDegree}`));
    for (const rule of note.issues) {
      dom.tooltip.append(element('small', 'issue', ruleText(note, rule)));
    }
  }

  function ruleText(note, rule) {
    const label = RULE_LABELS[rule] || displayText(rule);
    return rule === 'deadLink' && note.deadLinks > 1 ? `${label} ×${note.deadLinks}` : label;
  }

  function showTooltip(hit, screenX, screenY) {
    if (hit.note < 0 && hit.group < 0) {
      dom.tooltip.hidden = true;
      return;
    }
    dom.tooltip.replaceChildren();
    if (hit.note >= 0) {
      fillNoteTooltip(state.graph.notes[hit.note]);
    } else {
      const group = state.graph.groups[hit.group];
      dom.tooltip.append(element('b', '', group.label), element('small', '', `${plural(group.count, 'note')} in this group`));
    }
    dom.tooltip.hidden = false;
    dom.tooltip.style.left = `${Math.max(4, Math.min(screenX + 14, state.width - dom.tooltip.offsetWidth - 4))}px`;
    dom.tooltip.style.top = `${Math.max(4, Math.min(screenY + 14, state.height - dom.tooltip.offsetHeight - 4))}px`;
  }

  // ---------- selection and opening ----------

  function select(index, options = {}) {
    state.selected = index;
    recomputeHighlight();
    renderPanel();
    syncActiveOption();
    if (index >= 0 && options.center) {
      centerOn(index);
    }
    scheduleSave();
    requestDraw();
  }

  function openNote(index) {
    const note = state.graph.notes[index];
    vscodeApi.postMessage({ type: 'openFile', root: state.graph.folderKey, path: note.path });
  }

  function showOnlyGroup(groupIndex) {
    const keep = state.graph.groups[groupIndex].id;
    state.hiddenGroupIds = new Set(state.graph.groups.map((group) => group.id).filter((id) => id !== keep));
    groupFilterChanged();
    fitView();
  }

  function groupFilterChanged() {
    recomputeVisibility();
    renderAll();
    scheduleSave();
    requestDraw();
  }

  // ---------- pointer and wheel ----------

  const pointer = { down: false, moved: false, startX: 0, startY: 0, lastX: 0, lastY: 0 };

  function canvasPoint(event) {
    const box = dom.canvas.getBoundingClientRect();
    return { x: event.clientX - box.left, y: event.clientY - box.top };
  }

  function onPointerDown(event) {
    if (!state.graph || event.button !== 0) {
      return;
    }
    const point = canvasPoint(event);
    Object.assign(pointer, { down: true, moved: false, startX: point.x, startY: point.y, lastX: point.x, lastY: point.y });
    dom.canvas.setPointerCapture(event.pointerId);
    state.pointerFocus = true;
    dom.list.focus({ preventScroll: true });
    state.pointerFocus = false;
  }

  function onPointerMove(event) {
    if (!state.graph) {
      return;
    }
    const point = canvasPoint(event);
    if (pointer.down) {
      dragTo(point);
      return;
    }
    const hit = hitTest(point.x, point.y);
    if (hit.note !== state.hovered || hit.group !== state.hoveredGroup) {
      state.hovered = hit.note;
      state.hoveredGroup = hit.group;
      requestDraw();
    }
    showTooltip(hit, point.x, point.y);
  }

  function dragTo(point) {
    if (Math.hypot(point.x - pointer.startX, point.y - pointer.startY) > CLICK_DISTANCE) {
      pointer.moved = true;
      dom.canvas.classList.add('dragging');
      dom.tooltip.hidden = true;
    }
    if (pointer.moved) {
      state.view.x += point.x - pointer.lastX;
      state.view.y += point.y - pointer.lastY;
      requestDraw();
    }
    pointer.lastX = point.x;
    pointer.lastY = point.y;
  }

  function onPointerUp(event) {
    if (!pointer.down) {
      return;
    }
    pointer.down = false;
    dom.canvas.classList.remove('dragging');
    if (pointer.moved) {
      scheduleSave();
      return;
    }
    const point = canvasPoint(event);
    const hit = hitTest(point.x, point.y);
    if (hit.group >= 0 && state.tooManyNotes) {
      showOnlyGroup(hit.group);
      return;
    }
    select(hit.note);
  }

  function onDoubleClick(event) {
    if (!state.graph) {
      return;
    }
    const point = canvasPoint(event);
    const hit = hitTest(point.x, point.y);
    if (hit.note >= 0) {
      openNote(hit.note);
    }
  }

  function onWheel(event) {
    if (!state.graph) {
      return;
    }
    event.preventDefault();
    const point = canvasPoint(event);
    const anchor = toWorld(point.x, point.y);
    state.view.scale = clampScale(state.view.scale * Math.exp(-event.deltaY * 0.0015));
    state.view.x = point.x - anchor.x * state.view.scale;
    state.view.y = point.y - anchor.y * state.view.scale;
    scheduleSave();
    requestDraw();
  }

  function onPointerLeave() {
    state.hovered = -1;
    state.hoveredGroup = -1;
    dom.tooltip.hidden = true;
    requestDraw();
  }

  // ---------- keyboard ----------

  function drawnNoteIndexes() {
    return state.graph.notes.map((_, index) => index).filter(isNoteDrawn);
  }

  function stepThroughNotes(direction) {
    const order = drawnNoteIndexes();
    if (order.length === 0) {
      return false;
    }
    const position = order.indexOf(state.selected);
    const next = position < 0 ? (direction > 0 ? 0 : order.length - 1) : position + direction;
    if (next < 0 || next >= order.length) {
      return false; // at either end Tab leaves the list
    }
    select(order[next], { center: true });
    return true;
  }

  const ARROW_DIRECTIONS = { ArrowRight: [1, 0], ArrowLeft: [-1, 0], ArrowDown: [0, 1], ArrowUp: [0, -1] };

  // The neighbour that lies most nearly in the arrow's direction (at most ~65 degrees off).
  function neighbourInDirection(direction) {
    const from = state.graph.notes[state.selected];
    let best = -1;
    let bestScore = 0.42;
    for (const entry of neighboursOf(state.selected)) {
      const to = state.graph.notes[entry.other];
      const distance = Math.hypot(to.x - from.x, to.y - from.y) || 1;
      const score = ((to.x - from.x) * direction[0] + (to.y - from.y) * direction[1]) / distance;
      if (score > bestScore) {
        best = entry.other;
        bestScore = score;
      }
    }
    return best;
  }

  function onListKeyDown(event) {
    if (!state.graph || event.altKey || event.ctrlKey || event.metaKey) {
      return;
    }
    if (event.key === 'Tab') {
      if (stepThroughNotes(event.shiftKey ? -1 : 1)) {
        event.preventDefault();
      }
    } else if (ARROW_DIRECTIONS[event.key]) {
      event.preventDefault();
      jumpToNeighbour(ARROW_DIRECTIONS[event.key]);
    } else if (event.key === 'Enter' && state.selected >= 0) {
      event.preventDefault();
      openNote(state.selected);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      select(-1);
    }
  }

  function jumpToNeighbour(direction) {
    if (state.selected < 0) {
      stepThroughNotes(1);
      return;
    }
    const target = neighbourInDirection(direction);
    if (target >= 0) {
      select(target, { center: true });
    }
  }

  function syncActiveOption() {
    const previous = dom.list.querySelector('[aria-selected="true"]');
    if (previous) {
      previous.setAttribute('aria-selected', 'false');
    }
    const active = state.selected >= 0 ? byId(`note-option-${state.selected}`) : null;
    if (active) {
      active.setAttribute('aria-selected', 'true');
      dom.list.setAttribute('aria-activedescendant', active.id);
    } else {
      dom.list.removeAttribute('aria-activedescendant');
    }
  }

  // ---------- rendering of the page around the canvas ----------

  function renderAll() {
    renderLegend();
    renderEdgeFilters();
    renderBanner();
    renderMessage();
    renderFolderButton();
    renderNoteList();
    renderPanel();
    renderTiles();
  }

  function renderFolderButton() {
    const multi = state.graph.folderCount > 1;
    dom.folderButton.hidden = !multi;
    dom.folderButton.textContent = `Folder: ${displayText(state.graph.folderName)}`;
    dom.folderButton.setAttribute('title', 'Choose another workspace folder');
  }

  function renderBanner() {
    dom.banner.replaceChildren();
    if (state.graph.banner) {
      dom.banner.append(element('div', '', state.graph.banner));
    }
    if (state.tooManyNotes) {
      dom.banner.append(
        element(
          'div',
          '',
          `${plural(state.visibleCount, 'note')} are visible (limit ${MAX_DRAWN_NOTES}), so only the groups are drawn. Hide groups in the legend, or click a group, to show its notes.`
        )
      );
    }
    dom.banner.hidden = dom.banner.childElementCount === 0;
  }

  function renderMessage() {
    const empty = state.graph.notes.length === 0;
    dom.message.hidden = !empty;
    dom.message.textContent = empty ? 'No Markdown notes found in this folder. Check the contextMap.include and contextMap.exclude settings.' : '';
  }

  function toggleButton(label, pressed, onClick) {
    const button = element('button', '', label);
    button.type = 'button';
    button.setAttribute('aria-pressed', String(pressed));
    button.addEventListener('click', onClick);
    return button;
  }

  function renderEdgeFilters() {
    dom.edgeFilters.replaceChildren();
    state.graph.edgeTypes.forEach((type, index) => {
      const shown = isEdgeTypeShown(index);
      dom.edgeFilters.append(
        toggleButton(EDGE_LABELS[type] || type, shown, () => toggleEdgeType(type))
      );
    });
  }

  // Shared by the toolbar filter and the links tile.
  function toggleEdgeType(type) {
    if (state.hiddenEdgeTypes.has(type)) {
      state.hiddenEdgeTypes.delete(type);
    } else {
      state.hiddenEdgeTypes.add(type);
    }
    recomputeHighlight();
    renderEdgeFilters();
    renderPanel();
    renderLinksTile();
    scheduleSave();
    requestDraw();
  }

  function legendGroupButton(group, index) {
    const shown = isGroupShown(index);
    const button = element('button', 'group');
    button.type = 'button';
    button.setAttribute('aria-pressed', String(shown));
    const swatch = element('span', 'swatch');
    swatch.style.background = groupColour(index);
    button.append(swatch, element('span', 'label', group.label), element('span', 'count', String(group.count)));
    button.addEventListener('click', () => {
      if (shown) {
        state.hiddenGroupIds.add(group.id);
      } else {
        state.hiddenGroupIds.delete(group.id);
      }
      groupFilterChanged();
    });
    return button;
  }

  function renderLegend() {
    dom.legend.replaceChildren();
    const heading = element('h2');
    const all = element('button', '', 'All');
    const none = element('button', '', 'None');
    all.type = none.type = 'button';
    all.addEventListener('click', () => setAllGroups(true));
    none.addEventListener('click', () => setAllGroups(false));
    heading.append(element('span', '', 'Groups'), all, none);
    dom.legend.append(heading);
    state.graph.groups.forEach((group, index) => dom.legend.append(legendGroupButton(group, index)));
    dom.legend.append(element('div', 'key', 'Red ring: issue. Dashed red stub: dead link. Double-click a note to open it.'));
  }

  function setAllGroups(show) {
    state.hiddenGroupIds = show ? new Set() : new Set(state.graph.groups.map((group) => group.id));
    groupFilterChanged();
  }

  function renderNoteList() {
    dom.list.replaceChildren();
    if (state.tooManyNotes) {
      return;
    }
    const items = [];
    state.graph.notes.forEach((note, index) => {
      if (state.visible[index] !== 1) {
        return;
      }
      const item = element('li', '', `${noteTitle(note)} (${displayText(note.path)})`);
      item.id = `note-option-${index}`;
      item.setAttribute('role', 'option');
      item.setAttribute('aria-selected', 'false');
      items.push(item);
    });
    dom.list.append(...items);
    syncActiveOption();
  }

  function neighbourSection(title, entries) {
    const section = element('div');
    section.append(element('h3', '', `${title} (${entries.length})`));
    const list = element('ul');
    for (const entry of entries.slice(0, MAX_NEIGHBOURS_LISTED)) {
      const note = state.graph.notes[entry.other];
      const button = element('button', '', noteTitle(note));
      button.type = 'button';
      button.setAttribute('title', displayText(note.path));
      button.addEventListener('click', () => select(entry.other, { center: true }));
      const item = element('li');
      item.append(button);
      list.append(item);
    }
    section.append(list);
    if (entries.length > MAX_NEIGHBOURS_LISTED) {
      section.append(element('p', 'muted', `${entries.length - MAX_NEIGHBOURS_LISTED} more not listed`));
    }
    return section;
  }

  function distinctShownNeighbours(entries) {
    const seen = new Set();
    return entries.filter((entry) => {
      const keep = isEdgeTypeShown(entry.type) && isNoteDrawn(entry.other) && entry.other !== state.selected && !seen.has(entry.other);
      seen.add(entry.other);
      return keep;
    });
  }

  function renderPanelSummary() {
    dom.panel.append(
      element('h2', '', displayText(state.graph.folderName)),
      element('p', 'muted', `${plural(state.graph.notes.length, 'note')} in ${plural(state.graph.groups.length, 'group')}, ${plural(state.graph.edges.length, 'link')}.`),
      element('p', 'muted', 'Select a note to see what it links to and what links to it. Double-click, or press Enter, to open it.')
    );
  }

  function renderPanel() {
    dom.panel.replaceChildren();
    if (!state.graph) {
      return;
    }
    if (state.selected < 0) {
      renderPanelSummary();
      return;
    }
    const note = state.graph.notes[state.selected];
    const group = state.graph.groups[note.group];
    const open = element('button', 'action', 'Open note');
    open.type = 'button';
    open.addEventListener('click', () => openNote(state.selected));
    dom.panel.append(
      element('h2', '', noteTitle(note)),
      element('div', 'path', note.path),
      element('p', 'muted', `Group: ${displayText(group.label)} · in ${note.inDegree} · out ${note.outDegree}`),
      element('p', '', note.description || 'No description.'),
      open
    );
    for (const rule of note.issues) {
      dom.panel.append(element('p', 'issue', ruleText(note, rule)));
    }
    dom.panel.append(
      neighbourSection('Linked from', distinctShownNeighbours(state.incoming[state.selected])),
      neighbourSection('Links to', distinctShownNeighbours(state.outgoing[state.selected]))
    );
  }

  // ---------- tiles below the graph ----------

  const tileBodies = {};
  let durationCanvas = null;

  function toCount(value) {
    return Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
  }

  function objectOrEmpty(value) {
    return value !== null && typeof value === 'object' ? value : {};
  }

  function listOf(value) {
    return Array.isArray(value) ? value.filter((item) => item !== null && typeof item === 'object') : [];
  }

  function statsOf(graph) {
    const stats = objectOrEmpty(graph.stats);
    const health = objectOrEmpty(stats.folderHealth);
    return {
      issuesByRule: listOf(stats.issuesByRule).filter((row) => typeof row.rule === 'string'),
      linksByType: objectOrEmpty(stats.linksByType),
      folders: listOf(health.folders).filter((row) => typeof row.group === 'string' && typeof row.folder === 'string'),
      foldersTotal: toCount(health.total),
    };
  }

  function activityOf(graph) {
    const activity = objectOrEmpty(graph.activity);
    return {
      durations: listOf(activity.durations).filter((row) => Number.isFinite(row.ms) && (row.kind === 'full' || row.kind === 'change')),
      events: listOf(activity.events).filter((row) => KNOWN_EVENT_KINDS.has(row.kind) && typeof row.path === 'string' && Number.isFinite(row.seq)),
    };
  }

  function formatMilliseconds(value) {
    return `${value < 10 ? value.toFixed(1) : Math.round(value)} ms`;
  }

  function formatClock(timestamp) {
    return Number.isFinite(timestamp) ? new Date(timestamp).toTimeString().slice(0, 8) : '';
  }

  function buildTile(title, subtitle) {
    const tile = element('section', 'tile');
    const heading = element('h2', 'tile-head');
    heading.append(element('span', 'tile-title', title), element('span', 'muted', subtitle));
    const body = element('div', 'tile-body');
    tile.append(heading, body);
    dom.tiles.append(tile);
    return body;
  }

  function buildTiles() {
    tileBodies.issues = buildTile('Issues by rule', 'view filter only, settings are not changed');
    tileBodies.time = buildTile('Scan and change time', 'milliseconds');
    tileBodies.links = buildTile('Links by type', 'also filters the graph');
    tileBodies.folders = buildTile('Folder health', 'share of notes with issues, click to focus');
    tileBodies.watcher = buildTile('Watcher log', 'last 20 updates');
    durationCanvas = element('canvas', 'duration-chart');
    durationCanvas.setAttribute('aria-hidden', 'true');
  }

  // A row with a label, a bar and a value; a real button when it can be toggled or clicked.
  function barRow({ label, value, max, text, onClick, pressed, title }) {
    const row = onClick ? element('button', 'bar') : element('div', 'bar');
    if (onClick) {
      row.type = 'button';
      row.addEventListener('click', onClick);
    }
    if (pressed !== undefined) {
      row.setAttribute('aria-pressed', String(pressed));
    }
    if (title) {
      row.setAttribute('title', displayText(title));
    }
    const track = element('span', 'track');
    const fill = element('i');
    fill.style.width = `${Math.round((value / Math.max(1, max)) * 100)}%`;
    track.append(fill);
    row.append(element('span', 'bar-label', label), track, element('span', 'bar-value', text === undefined ? String(value) : text));
    return row;
  }

  function renderIssuesTile() {
    const rows = statsOf(state.graph).issuesByRule;
    const max = Math.max(0, ...rows.map((row) => toCount(row.count)));
    const body = tileBodies.issues;
    body.replaceChildren();
    if (rows.length === 0) {
      body.append(element('p', 'muted', 'No rule is active.'));
      return;
    }
    for (const row of rows) {
      const shown = isRuleShown(row.rule);
      body.append(
        barRow({
          label: RULE_LABELS[row.rule] || displayText(row.rule),
          value: toCount(row.count),
          max,
          pressed: shown,
          onClick: () => toggleRule(row.rule),
        })
      );
    }
  }

  function toggleRule(rule) {
    if (state.hiddenRules.has(rule)) {
      state.hiddenRules.delete(rule);
    } else {
      state.hiddenRules.add(rule);
    }
    renderIssuesTile();
    scheduleSave();
    requestDraw();
  }

  function renderLinksTile() {
    const counts = statsOf(state.graph).linksByType;
    const body = tileBodies.links;
    body.replaceChildren();
    const values = [...state.graph.edgeTypes.map((type) => toCount(counts[type])), toCount(counts.dead), toCount(counts.ambiguous)];
    const max = Math.max(0, ...values);
    state.graph.edgeTypes.forEach((type) => {
      body.append(
        barRow({
          label: EDGE_LABELS[type] || displayText(type),
          value: toCount(counts[type]),
          max,
          pressed: !state.hiddenEdgeTypes.has(type),
          onClick: () => toggleEdgeType(type),
        })
      );
    });
    body.append(barRow({ label: 'Dead (no target)', value: toCount(counts.dead), max }), barRow({ label: 'Ambiguous wikilinks', value: toCount(counts.ambiguous), max }));
  }

  function renderFoldersTile() {
    const { folders, foldersTotal } = statsOf(state.graph);
    const body = tileBodies.folders;
    body.replaceChildren();
    if (folders.length === 0) {
      body.append(element('p', 'muted', 'No notes.'));
      return;
    }
    for (const entry of folders) {
      const notes = toCount(entry.notes);
      const withIssues = toCount(entry.withIssues);
      const label = entry.folder === '' ? `${displayText(state.graph.folderName)} (root)` : entry.folder;
      body.append(
        barRow({
          label,
          value: withIssues,
          max: notes,
          text: `${withIssues}/${notes}`,
          title: `${label}: ${plural(notes, 'note')}, ${withIssues} with issues, ${toCount(entry.isolated)} without any link`,
          onClick: () => focusFolder(entry.group),
        })
      );
    }
    if (foldersTotal > folders.length) {
      body.append(element('p', 'muted', `${foldersTotal - folders.length} more folders not listed`));
    }
  }

  // Fits the view to the cluster (group) the folder belongs to; a hidden group is shown first.
  function focusFolder(groupId) {
    const index = state.graph.groups.findIndex((group) => group.id === groupId);
    if (index < 0) {
      return;
    }
    if (!isGroupShown(index)) {
      state.hiddenGroupIds.delete(groupId);
      groupFilterChanged();
    }
    fitView(groupPoints(index));
    requestDraw();
  }

  function lastDuration(durations, kind) {
    const matching = durations.filter((row) => row.kind === kind);
    return matching.length > 0 ? matching[matching.length - 1].ms : null;
  }

  function renderTimeTile() {
    const { durations } = activityOf(state.graph);
    const body = tileBodies.time;
    body.replaceChildren();
    const lastFull = lastDuration(durations, 'full');
    const lastChange = lastDuration(durations, 'change');
    body.append(
      element('p', '', `Last full scan: ${lastFull === null ? 'none yet' : formatMilliseconds(lastFull)}`),
      element('p', '', `Last change: ${lastChange === null ? 'none since the scan' : formatMilliseconds(lastChange)}`),
      durationCanvas
    );
    drawDurationChart();
  }

  // Line of all recorded durations, oldest left; full scans are drawn as squares.
  function drawDurationChart() {
    if (!state.graph || !durationCanvas || !durationCanvas.isConnected) {
      return;
    }
    const { durations } = activityOf(state.graph);
    const ratio = window.devicePixelRatio || 1;
    const width = durationCanvas.clientWidth;
    const height = durationCanvas.clientHeight;
    durationCanvas.width = Math.max(1, Math.round(width * ratio));
    durationCanvas.height = Math.max(1, Math.round(height * ratio));
    const chart = durationCanvas.getContext('2d');
    chart.setTransform(ratio, 0, 0, ratio, 0, 0);
    chart.clearRect(0, 0, width, height);
    if (durations.length === 0 || !state.theme) {
      return;
    }
    const top = Math.max(...durations.map((row) => row.ms), 1);
    const pointAt = (row, position) => ({
      x: durations.length === 1 ? width / 2 : 4 + (position / (durations.length - 1)) * (width - 8),
      y: height - 4 - (row.ms / top) * (height - 8),
    });
    chart.strokeStyle = state.theme.border;
    chart.beginPath();
    chart.moveTo(0, height - 0.5);
    chart.lineTo(width, height - 0.5);
    chart.stroke();
    chart.strokeStyle = state.theme.focus;
    chart.fillStyle = state.theme.focus;
    chart.lineWidth = 1.5;
    chart.beginPath();
    durations.forEach((row, position) => {
      const point = pointAt(row, position);
      position === 0 ? chart.moveTo(point.x, point.y) : chart.lineTo(point.x, point.y);
    });
    chart.stroke();
    durations.forEach((row, position) => {
      const point = pointAt(row, position);
      if (row.kind === 'full') {
        chart.fillRect(point.x - 3, point.y - 3, 6, 6);
      }
    });
  }

  function linkDeltaText(event) {
    const delta = Number.isFinite(event.linkDelta) ? event.linkDelta : 0;
    if (delta === 0) {
      return 'links unchanged';
    }
    return `${delta > 0 ? '+' : '-'}${plural(Math.abs(delta), 'link')}`;
  }

  function eventRow(event) {
    const item = element('li', 'event');
    const notes = toCount(event.notes);
    const path = element('span', 'event-path', event.path);
    path.setAttribute('title', displayText(event.path));
    const detail = [Number.isFinite(event.ms) ? formatMilliseconds(event.ms) : '', linkDeltaText(event), notes > 1 ? plural(notes, 'note') : '']
      .filter(Boolean)
      .join(' · ');
    item.append(element('span', 'muted', formatClock(event.at)), element('span', 'event-kind', event.kind), path, element('span', 'muted', detail));
    return item;
  }

  function renderWatcherTile() {
    const events = activityOf(state.graph).events.slice().reverse();
    const body = tileBodies.watcher;
    body.replaceChildren();
    if (events.length === 0) {
      body.append(element('p', 'muted', 'No file change seen since the scan.'));
      return;
    }
    const list = element('ul', 'event-list');
    list.append(...events.map(eventRow));
    body.append(list);
  }

  function renderTiles() {
    if (!state.graph) {
      return;
    }
    renderIssuesTile();
    renderTimeTile();
    renderLinksTile();
    renderFoldersTile();
    renderWatcherTile();
  }

  // Rings for notes the watcher updated since the last graph; the first graph of a folder starts quietly.
  function startPulses(isNewFolder) {
    const events = activityOf(state.graph).events;
    const newest = Math.max(0, ...events.map((event) => event.seq));
    state.pulses = [];
    if (!isNewFolder && state.lastEventSeq !== null) {
      const startedAt = performance.now();
      for (const event of events.filter((candidate) => candidate.seq > state.lastEventSeq)) {
        const index = findNote(event.path);
        if (index >= 0 && state.pulses.length < MAX_PULSES) {
          state.pulses.push({ index, startedAt });
        }
      }
    }
    state.lastEventSeq = newest;
  }

  // ---------- host messages ----------

  function onHostMessage(event) {
    const message = event.data;
    if (message === null || typeof message !== 'object') {
      return;
    }
    if (message.type === 'graph' && isGraphPayload(message.graph)) {
      applyGraph(message.graph);
    } else if (message.type === 'status') {
      showStatus(message);
    }
  }

  function showStatus(message) {
    dom.scanStatus.textContent = message.scanning ? 'Scanning...' : '';
    if (state.graph && !message.message) {
      return;
    }
    dom.message.hidden = false;
    dom.message.textContent = displayText(message.message || (message.scanning ? 'Scanning...' : 'Waiting for the first scan...'));
  }

  // ---------- start ----------

  function bindEvents() {
    dom.canvas.addEventListener('pointerdown', onPointerDown);
    dom.canvas.addEventListener('pointermove', onPointerMove);
    dom.canvas.addEventListener('pointerup', onPointerUp);
    dom.canvas.addEventListener('pointerleave', onPointerLeave);
    dom.canvas.addEventListener('dblclick', onDoubleClick);
    dom.canvas.addEventListener('wheel', onWheel, { passive: false });
    dom.list.addEventListener('keydown', onListKeyDown);
    dom.list.addEventListener('focus', () => {
      state.listFocused = true;
      if (state.graph && state.selected < 0 && !state.pointerFocus) {
        stepThroughNotes(1);
      }
      requestDraw();
    });
    dom.list.addEventListener('blur', () => {
      state.listFocused = false;
      requestDraw();
    });
    dom.search.addEventListener('input', () => {
      state.query = dom.search.value;
      if (state.graph) {
        recomputeMatches();
        scheduleSave();
        requestDraw();
      }
    });
    dom.search.addEventListener('keydown', onSearchKeyDown);
    dom.fitButton.addEventListener('click', () => {
      if (state.graph) {
        fitView();
        requestDraw();
      }
    });
    dom.folderButton.addEventListener('click', () => vscodeApi.postMessage({ type: 'changeFolder' }));
    window.addEventListener('message', onHostMessage);
    new ResizeObserver(() => {
      resizeCanvas();
      fitIfNeeded();
      requestDraw();
    }).observe(dom.stage);
    new ResizeObserver(drawDurationChart).observe(dom.tiles);
    new MutationObserver(() => {
      readTheme();
      if (state.graph) {
        renderLegend();
        drawDurationChart();
      }
      requestDraw();
    }).observe(document.body, { attributes: true, attributeFilter: ['class'] });
  }

  function onSearchKeyDown(event) {
    if (event.key === 'Escape' && dom.search.value !== '') {
      event.preventDefault();
      dom.search.value = '';
      state.query = '';
      if (state.graph) {
        recomputeMatches();
        requestDraw();
      }
    } else if (event.key === 'Enter' && state.matches) {
      const first = state.matches.indexOf(1);
      if (first >= 0) {
        select(first, { center: true });
      }
    }
  }

  readTheme();
  buildTiles();
  resizeCanvas();
  bindEvents();
  vscodeApi.postMessage({ type: 'ready' });
})();
