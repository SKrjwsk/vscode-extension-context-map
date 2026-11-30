'use strict';
// Graph view (webview side). It only draws what the extension host sends and asks the host to open
// a note. Note titles, paths, descriptions and group names come from files and are untrusted: they
// reach the page only through textContent, setAttribute on inert attributes, and canvas fillText.
(function () {
  const vscodeApi = acquireVsCodeApi();
  const recency = window.ContextMapRecency;

  const MIN_SCALE = 0.05;
  const MAX_SCALE = 8;
  const CLICK_DISTANCE = 4;
  const SAVE_DELAY_MS = 300;
  // No hue per group: notes are slate (a faint cool tint), so the accent colour keeps its meaning (problems,
  // counters, bars) and nothing is carried by hue alone, which also makes the view colour-blind safe. Groups
  // come largest first and cycle through lightness steps that alternate bright and dim, so neighbours in the
  // list differ most; the second lap is shifted a little. What really tells groups apart is the disc each one
  // sits in, its label pill and the legend, never the lightness alone.
  const SLATE_HUE = 215;
  const LIGHTNESS_STEPS = 6;
  const SECOND_LAP_SHIFT = 4; // lightness points towards the background for groups 7 to 12
  const MIN_NODE_RADIUS = 1.5; // on-screen pixels at zoom 1
  const MAX_NODE_RADIUS = 7;
  const NODE_ZOOM_MIN = 0.55; // nodes grow with sqrt(zoom) between these factors, so they never become blobs
  const NODE_ZOOM_MAX = 1.6;
  const UNLINKED_RADIUS = 1.1; // notes without any link: smaller ...
  const UNLINKED_ALPHA = 0.35; // ... and quieter, unless they changed within the chosen window
  const HALO_MIN_RADIUS = 4; // larger notes get a faint halo
  const HALO_ALPHA = 0.14;
  const EDGE_ALPHA = 0.32;
  const EDGE_WIDTH = 0.8; // screen pixels
  const CROSS_GROUP_EDGE_ALPHA = 0.1; // single links between groups, drawn only zoomed in; zoomed out they are bundles
  const FADED_EDGE_ALPHA = 0.04;
  const MIN_EDGE_SCREEN_LENGTH = 2; // edges shorter than this many screen pixels are skipped: they would be a dot under their own endpoints
  const SQUARE_DOT_MAX_RADIUS = 2.5; // notes with a smaller on-screen radius are filled as squares, which is much cheaper than arcs
  const CULL_MARGIN = 24; // screen pixels around the view inside which notes and edges are still drawn
  // Semantic zoom. Zoomed out (overview): group discs and link bundles between them, no single links.
  // In between: sub-folder halos and labels, the links of hubs. Zoomed in (detail): every link and note titles.
  // Each level fades in over a zoom band, so the change is smooth.
  const OVERVIEW_FADE_ZOOM = [0.4, 0.7]; // overview fully shown below the first value, gone above the second
  const DETAIL_FADE_ZOOM = [1, 1.8]; // detail starts at the first value, fully shown from the second
  const HUB_SHARE = 0.05; // the best-linked 5 % of the linked notes are hubs ...
  const MIN_HUB_DEGREE = 3; // ... with at least this many links
  const BUNDLE_ALPHA = 0.32;
  const BUNDLE_MIN_WIDTH = 1.5; // screen pixels for one link between two groups ...
  const BUNDLE_WIDTH_PER_LINK = 1.1; // ... plus this times the square root of the number of links ...
  const BUNDLE_MAX_WIDTH = 12; // ... up to this
  const BUNDLE_MIDDLE_SHARE = 0.35; // bundles step back in the middle level, where the links of hubs show
  const BUNDLE_BEND = 0.12; // bundles curve sideways by this share of their length, so they do not cross the middle of other discs
  const DISC_FILL_ALPHA = { dark: 0.07, light: 0.06 };
  const DISC_EDGE_ALPHA = 0.3;
  const SUBGROUP_HALO_ALPHA = 0.06;
  const MIN_SUBGROUP_LINKED = 2; // a sub-folder with fewer linked notes gets no halo and no label ...
  const MIN_SUBGROUP_SHARE = 0.02; // ... nor one with less than this share of its group's linked notes
  // Labels: at most MAX_LABELS per frame (group pills, sub-folders and note titles together), most important
  // first (hover and selection, search matches, neighbours of the selection, groups, sub-folders, hubs, the rest),
  // each placed only where it covers no other label, the legend or the status line.
  const MAX_LABELS = 25;
  const MAX_LABEL_ATTEMPTS = 300; // candidates tried per frame, so a crowded view does not measure thousands of titles
  const HUB_TITLE_ZOOM = 0.7; // hub titles appear at or above this zoom ...
  const TITLE_ZOOM = 1.6; // ... other note titles at or above this one
  const SUBGROUP_LABEL_MIN_WEIGHT = 0.35; // sub-folder labels while the middle level is at least this strong
  const LABEL_GAP = 3; // free screen pixels around every label
  const SMALL_DISC_RADIUS = 40; // screen pixels: a smaller group disc gets a short label in its middle
  const MAX_TITLE_CHARACTERS = 30;
  const PILL_CORNER_RADIUS = 2; // screen pixels; squared-off labels, like the tiles
  const FIT_MARGIN = 1.12; // share of the view the graph may fill is 1 / FIT_MARGIN
  const FIT_PADDING = 30;
  const DIMMED_NOTE_ALPHA = 0.14;
  const FOCUS_FADE_MS = 200; // dimming of the rest when a note is selected or the selection is cleared
  const VIEW_ANIMATION_MS = 240; // Fit, centring on a note, focusing a folder
  const SETTLE_ANIMATION_MS = 520; // the first Fit of a folder zooms in from a little further out
  const SETTLE_START_SCALE = 0.82;
  const ISSUE_MARK_FULL_ZOOM = 1.2; // issue rings and dead-link stubs reach full size and strength at this zoom
  const ISSUE_MARK_MIN_ALPHA = 0.4;
  const ISSUE_GLOW_FACTOR = 0.22; // strength of the wide stroke under an issue ring, so problems glow
  const RECENCY_FADE_MS = 220; // dimming of the notes outside the chosen window
  const OUTSIDE_WINDOW_ALPHA = 0.1; // notes and edges that did not change within the window
  const OUTSIDE_EDGE_FACTOR = 0.2;
  const RECENT_EDGE_FACTOR = 1.5; // edges between notes that changed within the window
  const RECENT_HALO_ALPHA = 0.42;
  const RECENT_HALO_RADIUS = 2.6; // in note radii
  const RECENT_CORE_RADIUS = 0.45;
  const RECENT_CORE_MIN_SCREEN_RADIUS = 1.2; // a core smaller than this on screen only adds noise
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
    announce: byId('announce'),
    changedWindow: byId('changedWindow'),
    search: byId('search'),
    matchCount: byId('matchCount'),
    edgeFilters: byId('edgeFilters'),
    fitButton: byId('fitButton'),
    unlinkedButton: byId('unlinkedButton'),
    folderButton: byId('folderButton'),
    scanStatus: byId('scanStatus'),
    tiles: byId('tiles'),
    topTitle: byId('topTitle'),
    topStats: byId('topStats'),
  };
  const context = dom.canvas.getContext('2d');
  // Thin status line at the bottom of the graph: how to use it on the left, the zoom on the right. The counts
  // (notes, links, issues) are in the top bar; the panel says the same to screen readers.
  dom.hint = element('div', 'hint', 'drag · wheel = zoom · click = select · double-click = open');
  dom.hud = element('div', 'hud');
  dom.hint.setAttribute('aria-hidden', 'true');
  dom.hud.setAttribute('aria-hidden', 'true');
  dom.stage.append(dom.hint, dom.hud);

  const state = {
    graph: null,
    adjacency: [], // per note: [{ other, type }] (both directions)
    radii: [], // nominal on-screen radius per note at zoom 1; see worldRadius()
    titleOrder: [], // note indexes by number of links, highest first: the order titles compete for room
    degrees: [], // per note: incoming plus outgoing links (distinct notes)
    hubDegree: Infinity, // a note with at least this many links is a hub
    groupLinked: [], // per group: number of notes with at least one link
    groupOrder: [], // group indexes, largest first: the order group labels compete for room
    edgeBuckets: [],
    bundles: [], // per pair of groups with links between them: { a, b, countByType }
    showUnlinked: true, // notes without any link are drawn (quietly) or left out
    subgroupHalos: [], // sub-folders of the shown groups that get a halo and a label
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
    autoFit: false, // the view still shows the last Fit; it is refitted when the stage is resized
    shownEdgeCount: 0,
    shownIssueCount: 0,
    focus: { from: 0, to: 0, startedAt: 0, set: null, anchor: -1 }, // dimming of the rest around the selection, animated
    frameFocus: 0, // focus.amount for the frame being drawn
    viewAnimation: null, // { from, to, startedAt, duration } while the view glides to a target
    groupRadii: [], // per group: { outer, core } disc radii in world units
    levels: { overview: 0, middle: 0, detail: 1 }, // semantic zoom weights of the frame being drawn
    textWidths: new Map(), // label text -> width in pixels for the current font
    vignette: null, // cached background gradient for the current size
    hudText: '',
    topStatsText: '',
    changed: { window: null, strength: null, from: 0, to: 0, startedAt: 0 }, // chosen window; strength per note, see recency.strengthOf
    frameRecency: 0, // how far the window is applied in the frame being drawn (0 to 1, animated)
    ticker: null, // { id, interval } while a window is chosen and the page is visible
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

  // Lightness steps per theme kind: bright on dark backgrounds, dark on light ones. `bright` is the strongest
  // tone against the background (selection, hover, watcher pulses); `hotEdge` the links of the selected note.
  const PALETTE_SHAPE = {
    dark: { saturation: 14, lightness: [76, 54, 65, 84, 46, 59], secondLapShift: -SECOND_LAP_SHIFT, additive: true, discFill: DISC_FILL_ALPHA.dark, vignette: true, bright: '#ffffff', hotEdge: 'rgba(255, 255, 255, 0.92)' },
    light: { saturation: 16, lightness: [28, 54, 40, 18, 62, 46], secondLapShift: SECOND_LAP_SHIFT, additive: false, discFill: DISC_FILL_ALPHA.light, vignette: false, bright: '#0f172a', hotEdge: 'rgba(15, 23, 42, 0.9)' },
    highContrastDark: { saturation: 8, lightness: [88, 62, 75, 96, 54, 68], secondLapShift: -SECOND_LAP_SHIFT, additive: true, discFill: 0, vignette: false, bright: '#ffffff', hotEdge: 'rgba(255, 255, 255, 1)' },
    highContrastLight: { saturation: 10, lightness: [16, 44, 30, 8, 52, 36], secondLapShift: SECOND_LAP_SHIFT, additive: false, discFill: 0, vignette: false, bright: '#000000', hotEdge: 'rgba(0, 0, 0, 1)' },
  };

  function paletteOf(shape) {
    return Array.from({ length: 2 * LIGHTNESS_STEPS }, (_, index) => {
      const lightness = shape.lightness[index % LIGHTNESS_STEPS] + (index < LIGHTNESS_STEPS ? 0 : shape.secondLapShift);
      return `hsl(${SLATE_HUE}, ${shape.saturation}%, ${lightness}%)`;
    });
  }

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
      accent: read('--cm-accent', '#ef4444'),
      font: read('--cm-font', 'monospace'),
      fontSize: parseFloat(read('--cm-font-size', '12')) || 12,
      additive: shape.additive, // glowing blend on dark backgrounds only; on light ones it would wash out
      bright: shape.bright,
      hotEdge: shape.hotEdge,
      discFill: shape.discFill, // translucent fill of each group disc; none in high contrast, where only the outline is drawn
      vignette: shape.vignette,
      palette: paletteOf(shape),
    };
    state.vignette = null;
    state.textWidths.clear();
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
      Array.isArray(graph.edgeTypes) &&
      Number.isInteger(graph.maxDrawnNotes) &&
      graph.maxDrawnNotes > 0
    );
  }

  function isLinked(note) {
    return note.inDegree + note.outDegree > 0;
  }

  function noteRadius(note) {
    if (!isLinked(note)) {
      return UNLINKED_RADIUS;
    }
    const grown = MIN_NODE_RADIUS + Math.sqrt(note.inDegree) * 1.3 + (note.isIndex ? 1 : 0);
    return Math.min(MAX_NODE_RADIUS, grown);
  }

  // Radius in world units: the on-screen size follows sqrt(zoom) instead of the full zoom.
  function worldRadius(index) {
    const scale = state.view.scale;
    return (state.radii[index] * Math.min(NODE_ZOOM_MAX, Math.max(NODE_ZOOM_MIN, Math.sqrt(scale)))) / scale;
  }

  function indexGraph(graph) {
    const count = graph.notes.length;
    state.adjacency = graph.notes.map(() => []);
    state.radii = graph.notes.map(noteRadius);
    state.degrees = graph.notes.map((note) => note.inDegree + note.outDegree);
    state.hubDegree = hubDegreeOf(state.degrees);
    state.titleOrder = graph.notes.map((_, index) => index).sort((a, b) => state.degrees[b] - state.degrees[a] || a - b);
    state.groupLinked = graph.groups.map(() => 0);
    graph.notes.forEach((note) => {
      state.groupLinked[note.group] += isLinked(note) ? 1 : 0;
    });
    state.groupOrder = graph.groups.map((_, index) => index).sort((a, b) => graph.groups[b].count - graph.groups[a].count || a - b);
    graph.subgroups = validSubgroups(graph);
    state.edgeBuckets = indexEdges(graph);
    state.bundles = indexBundles(graph);
    state.groupRadii = graph.groups.map((group, groupIndex) => groupRadii(graph, group, groupIndex));
  }

  // Sub-folders from the layout; anything malformed is dropped (the payload is data, not trusted code).
  function validSubgroups(graph) {
    const list = Array.isArray(graph.subgroups) ? graph.subgroups : [];
    return list.filter(
      (subgroup) =>
        subgroup !== null &&
        typeof subgroup === 'object' &&
        typeof subgroup.label === 'string' &&
        Number.isInteger(subgroup.group) &&
        subgroup.group >= 0 &&
        subgroup.group < graph.groups.length &&
        [subgroup.x, subgroup.y, subgroup.radius, subgroup.linked].every(Number.isFinite)
    );
  }

  // The degree from which a note counts as a hub: the best-linked HUB_SHARE of the linked notes.
  function hubDegreeOf(degrees) {
    const linked = degrees.filter((degree) => degree > 0).sort((a, b) => b - a);
    if (linked.length === 0) {
      return Infinity;
    }
    return Math.max(MIN_HUB_DEGREE, linked[Math.floor(linked.length * HUB_SHARE)]);
  }

  // Edges grouped by what they share when drawn: source group, link type, between groups or not, and
  // whether a hub is at one end (strong) or not (weak, drawn only zoomed in).
  function indexEdges(graph) {
    const count = graph.notes.length;
    const buckets = new Map();
    graph.edges.forEach(([from, to, type], edgeIndex) => {
      if (!(from < count && to < count)) {
        return;
      }
      state.adjacency[from].push({ other: to, type });
      state.adjacency[to].push({ other: from, type });
      const crossGroup = graph.notes[from].group !== graph.notes[to].group;
      const strong = Math.max(state.degrees[from], state.degrees[to]) >= state.hubDegree;
      const key = [graph.notes[from].group, type, crossGroup, strong].join(':');
      if (!buckets.has(key)) {
        buckets.set(key, { type, group: graph.notes[from].group, crossGroup, strong, edges: [] });
      }
      buckets.get(key).edges.push(edgeIndex);
    });
    return [...buckets.values()];
  }

  // Number of links per pair of groups and link type, for the bundles drawn zoomed out.
  function indexBundles(graph) {
    const bundles = new Map();
    for (const [from, to, type] of graph.edges) {
      const first = graph.notes[from] && graph.notes[from].group;
      const second = graph.notes[to] && graph.notes[to].group;
      if (first === undefined || second === undefined || first === second) {
        continue;
      }
      const a = Math.min(first, second);
      const b = Math.max(first, second);
      const key = a * graph.groups.length + b;
      if (!bundles.has(key)) {
        bundles.set(key, { a, b, countByType: graph.edgeTypes.map(() => 0) });
      }
      bundles.get(key).countByType[type]++;
    }
    return [...bundles.values()];
  }

  // Outer and core radius of a group disc, from the layout; the farthest note as a fallback.
  function groupRadii(graph, group, groupIndex) {
    if (Number.isFinite(group.radius) && group.radius > 0) {
      return { outer: group.radius, core: Number.isFinite(group.coreRadius) ? group.coreRadius : group.radius };
    }
    let outer = 0;
    for (const note of graph.notes) {
      if (note.group === groupIndex) {
        outer = Math.max(outer, Math.hypot(note.x - group.x, note.y - group.y));
      }
    }
    return { outer, core: outer };
  }

  // The disc radius drawn: without the ring when unlinked notes are hidden.
  function discRadius(groupIndex) {
    const radii = state.groupRadii[groupIndex];
    return state.showUnlinked ? radii.outer : Math.max(radii.core, 10);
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
    state.visible = notes.map((note) => (isGroupShown(note.group) && (state.showUnlinked || isLinked(note)) ? 1 : 0));
    state.visibleCount = state.visible.reduce((sum, flag) => sum + flag, 0);
    state.tooManyNotes = state.visibleCount > state.graph.maxDrawnNotes;
    if (state.selected >= 0 && !isNoteDrawn(state.selected)) {
      state.selected = -1;
    }
    state.subgroupHalos = subgroupsWithHalo();
    recomputeMatches();
    recomputeHighlight();
    countShownEdges();
    countShownIssues();
  }

  function countShownEdges() {
    state.shownEdgeCount = state.graph.edges.filter(([from, to, type]) => state.visible[from] === 1 && state.visible[to] === 1 && isEdgeTypeShown(type)).length;
  }

  // Issues of the rules that are not switched off in the Issues tile; the rules themselves come from the settings.
  function countShownIssues() {
    state.shownIssueCount = statsOf(state.graph).issuesByRule.reduce((sum, row) => sum + (isRuleShown(row.rule) ? toCount(row.count) : 0), 0);
  }

  function renderHud() {
    const text = `zoom ${state.view.scale.toFixed(2)}\u00d7`;
    if (text !== state.hudText) {
      state.hudText = text;
      dom.hud.textContent = text;
    }
    renderTopStats();
  }

  // Top bar, right side: what is shown now (notes and links after the filters, issues of the enabled rules).
  function renderTopStats() {
    const count = (value) => value.toLocaleString('en');
    const text = `${count(state.visibleCount)} NOTES \u00b7 ${count(state.shownEdgeCount)} LINKS \u00b7 ${count(state.shownIssueCount)} ISSUES`;
    if (text !== state.topStatsText) {
      state.topStatsText = text;
      dom.topStats.textContent = text;
    }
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
    dom.matchCount.textContent = count === 1 ? '1 match' : `${count} matches`;
  }

  function neighboursOf(index) {
    return state.adjacency[index].filter((entry) => isEdgeTypeShown(entry.type) && isNoteDrawn(entry.other) && entry.other !== index);
  }

  function recomputeHighlight() {
    const previous = state.highlight;
    state.highlight = state.selected < 0 ? null : new Set([state.selected, ...neighboursOf(state.selected).map((entry) => entry.other)]);
    if ((previous === null) !== (state.highlight === null)) {
      startFocusFade(state.highlight === null ? 0 : 1);
    }
    if (state.highlight !== null) {
      state.focus.set = state.highlight; // kept while the dimming fades out
      state.focus.anchor = state.selected;
    }
  }

  // ---------- focus fade and view animation ----------

  function easeOutCubic(progress) {
    return 1 - (1 - progress) ** 3;
  }

  function startFocusFade(to) {
    state.focus.from = focusAmount(performance.now());
    state.focus.to = to;
    state.focus.startedAt = performance.now();
  }

  function focusAmount(now) {
    const { from, to, startedAt } = state.focus;
    const progress = prefersReducedMotion() ? 1 : Math.min(1, (now - startedAt) / FOCUS_FADE_MS);
    return from + (to - from) * easeOutCubic(progress);
  }

  function isFocusSettled(now) {
    return prefersReducedMotion() || now - state.focus.startedAt >= FOCUS_FADE_MS;
  }

  // Glides to the target view: the world point in the middle of the screen moves along a straight line
  // and the zoom changes geometrically, so the motion looks even. Instant when motion is reduced.
  function animateViewTo(target, duration = VIEW_ANIMATION_MS) {
    if (prefersReducedMotion() || state.width === 0) {
      state.view = target;
      state.viewAnimation = null;
      return;
    }
    state.viewAnimation = { from: { ...state.view }, to: target, startedAt: performance.now(), duration };
  }

  function stepViewAnimation(now) {
    const animation = state.viewAnimation;
    if (!animation) {
      return;
    }
    const progress = Math.min(1, (now - animation.startedAt) / animation.duration);
    const eased = easeOutCubic(progress);
    const centre = (view) => ({ x: (state.width / 2 - view.x) / view.scale, y: (state.height / 2 - view.y) / view.scale });
    const from = centre(animation.from);
    const to = centre(animation.to);
    const scale = animation.from.scale * (animation.to.scale / animation.from.scale) ** eased;
    const x = from.x + (to.x - from.x) * eased;
    const y = from.y + (to.y - from.y) * eased;
    state.view = { scale, x: state.width / 2 - x * scale, y: state.height / 2 - y * scale };
    if (progress >= 1) {
      state.view = { ...animation.to };
      state.viewAnimation = null;
      scheduleSave();
    }
  }

  function stopViewAnimation() {
    state.viewAnimation = null;
  }

  // ---------- recency of changes (brightness only; the hue stays the group colour) ----------

  function modifiedTimes() {
    return state.graph.notes.map((note) => note.modified);
  }

  // Brightness per note for the chosen window (see recency.strengthOf); null when no window is chosen.
  function recomputeStrength() {
    const { window: chosen } = state.changed;
    if (!state.graph || chosen === null) {
      return;
    }
    const now = Date.now();
    state.changed.strength = Float32Array.from(state.graph.notes, (note) => recency.strengthOf(note.modified, now, chosen.ms));
  }

  function recencyAmount(now) {
    const { from, to, startedAt } = state.changed;
    const progress = prefersReducedMotion() ? 1 : Math.min(1, (now - startedAt) / RECENCY_FADE_MS);
    return from + (to - from) * easeOutCubic(progress);
  }

  function isRecencySettled(now) {
    return prefersReducedMotion() || now - state.changed.startedAt >= RECENCY_FADE_MS;
  }

  function setChangedWindow(id) {
    const chosen = recency.windowById(id);
    const now = performance.now();
    state.changed.from = recencyAmount(now);
    state.changed.to = chosen === null ? 0 : 1;
    state.changed.startedAt = now;
    state.changed.window = chosen;
    dom.changedWindow.value = chosen === null ? '' : chosen.id;
    recomputeStrength();
    updateTicker();
    if (state.graph) {
      renderRecentTile();
    }
    scheduleSave();
    requestDraw();
  }

  // A timer runs only while a window is chosen and the page is visible; it keeps the window and the counts current.
  function updateTicker() {
    const interval = recency.tickIntervalMs(state.changed.window === null ? null : state.changed.window.ms);
    const wanted = interval !== null && !document.hidden;
    if (!wanted || (state.ticker !== null && state.ticker.interval !== interval)) {
      clearInterval(state.ticker === null ? undefined : state.ticker.id);
      state.ticker = null;
    }
    if (wanted && state.ticker === null) {
      state.ticker = { interval, id: setInterval(onTick, interval) };
    }
  }

  function onTick() {
    if (!state.graph) {
      return;
    }
    recomputeStrength();
    renderRecentTile();
    requestDraw();
  }

  function onVisibilityChange() {
    updateTicker();
    if (!document.hidden && state.graph) {
      onTick();
    }
  }

  // Alpha factor of a note for the chosen window: 1 for unknown age and while no window is applied.
  function recencyFactor(index) {
    const strength = state.changed.strength;
    if (strength === null || state.frameRecency === 0 || strength[index] === recency.UNKNOWN) {
      return 1;
    }
    const target = strength[index] === recency.OUTSIDE ? OUTSIDE_WINDOW_ALPHA : strength[index];
    return 1 - state.frameRecency * (1 - target);
  }

  function isChangedInWindow(index) {
    const strength = state.changed.strength;
    return strength !== null && strength[index] >= 0;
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
    state.changed.strength = null;
    recomputeStrength();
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
      fitView(undefined, { settle: true });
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
    state.showUnlinked = matches && typeof saved.showUnlinked === 'boolean' ? saved.showUnlinked : true;
    state.query = matches && typeof saved.query === 'string' ? saved.query : '';
    dom.search.value = state.query;
    const savedWindow = matches && typeof saved.changedWindow === 'string' ? recency.windowById(saved.changedWindow) : null;
    state.changed.window = savedWindow;
    state.changed.from = state.changed.to = savedWindow === null ? 0 : 1;
    dom.changedWindow.value = savedWindow === null ? '' : savedWindow.id;
    updateTicker();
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
        showUnlinked: state.showUnlinked,
        query: state.query,
        changedWindow: state.changed.window === null ? null : state.changed.window.id,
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

  // The extent of everything shown: the group nodes and the notes of the shown groups, also when
  // only the group nodes are drawn (too many notes), so Fit always frames the whole graph.
  function allDrawnPoints() {
    const points = drawnGroupIndexes().map((index) => state.graph.groups[index]);
    state.graph.notes.forEach((note, index) => {
      if (state.visible[index] === 1) {
        points.push(note);
      }
    });
    return points;
  }

  // The part of the stage the legend and the status line do not cover: right of the legend on wide stages,
  // below it on narrow ones.
  function fitArea() {
    const area = { left: 0, top: 0, width: state.width, height: state.height - dom.hud.offsetHeight };
    if (dom.legend.offsetWidth === 0) {
      return area;
    }
    const canvasBox = dom.canvas.getBoundingClientRect();
    const legendBox = dom.legend.getBoundingClientRect();
    const right = legendBox.right - canvasBox.left;
    const bottom = legendBox.bottom - canvasBox.top;
    if (right < state.width * 0.4) {
      return { ...area, left: right, width: area.width - right };
    }
    if (bottom < state.height * 0.5) {
      return { ...area, top: bottom, height: area.height - bottom };
    }
    return area;
  }

  // options.animate glides to the result; options.settle starts a little further out (first view of a folder).
  function fitView(points = allDrawnPoints(), options = {}) {
    if (points.length === 0 || state.width === 0) {
      return;
    }
    const xs = points.map((point) => point.x);
    const ys = points.map((point) => point.y);
    const area = fitArea();
    const spanX = (Math.max(...xs) - Math.min(...xs)) * FIT_MARGIN + 2 * FIT_PADDING;
    const spanY = (Math.max(...ys) - Math.min(...ys)) * FIT_MARGIN + 2 * FIT_PADDING;
    const scale = clampScale(Math.min(area.width / spanX, area.height / spanY));
    const target = {
      scale,
      x: area.left + area.width / 2 - ((Math.max(...xs) + Math.min(...xs)) / 2) * scale,
      y: area.top + area.height / 2 - ((Math.max(...ys) + Math.min(...ys)) / 2) * scale,
    };
    if (options.settle) {
      const startScale = scale * SETTLE_START_SCALE;
      const centreX = (state.width / 2 - target.x) / scale;
      const centreY = (state.height / 2 - target.y) / scale;
      state.view = { scale: startScale, x: state.width / 2 - centreX * startScale, y: state.height / 2 - centreY * startScale };
      animateViewTo(target, SETTLE_ANIMATION_MS);
    } else if (options.animate) {
      animateViewTo(target);
    } else {
      stopViewAnimation();
      state.view = target;
    }
    state.autoFit = true;
    scheduleSave();
  }

  function centerOn(index) {
    const note = state.graph.notes[index];
    state.autoFit = false;
    const scale = Math.max(state.view.scale, 1);
    animateViewTo({ scale, x: state.width / 2 - note.x * scale, y: state.height / 2 - note.y * scale });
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
    const now = performance.now();
    stepViewAnimation(now);
    state.frameFocus = focusAmount(now);
    state.frameRecency = recencyAmount(now);
    state.levels = zoomLevels(state.view.scale);
    if (state.changed.window === null && isRecencySettled(now)) {
      state.changed.strength = null;
    }
    if (state.highlight === null && isFocusSettled(now)) {
      state.focus.set = null;
      state.focus.anchor = -1;
    }
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
    context.fillStyle = state.theme.background;
    context.fillRect(0, 0, state.width, state.height);
    drawVignette();
    if (!state.graph) {
      return;
    }
    context.setTransform(ratio * state.view.scale, 0, 0, ratio * state.view.scale, ratio * state.view.x, ratio * state.view.y);
    drawGroupDiscs();
    drawBundles();
    if (!state.tooManyNotes) {
      drawSubgroupHalos();
      drawEdges();
      drawHighlightedEdges();
      drawDeadLinkStubs();
      drawNotes();
      drawPulses();
    }
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
    drawLabels();
    renderHud();
    if (state.viewAnimation || !isFocusSettled(now) || !isRecencySettled(now)) {
      requestDraw();
    }
  }

  // ---------- semantic zoom ----------

  function smoothStep(from, to, value) {
    const progress = Math.min(1, Math.max(0, (value - from) / (to - from)));
    return progress * progress * (3 - 2 * progress);
  }

  // Weights of the three levels for a zoom; measured on a log scale, so each fade feels equally long.
  // With too many notes only the overview is drawn.
  function zoomLevels(scale) {
    if (state.tooManyNotes) {
      return { overview: 1, middle: 0, detail: 0 };
    }
    const zoom = Math.log(scale);
    const overview = 1 - smoothStep(Math.log(OVERVIEW_FADE_ZOOM[0]), Math.log(OVERVIEW_FADE_ZOOM[1]), zoom);
    const detail = smoothStep(Math.log(DETAIL_FADE_ZOOM[0]), Math.log(DETAIL_FADE_ZOOM[1]), zoom);
    return { overview, middle: Math.max(0, 1 - overview - detail), detail };
  }

  // Corners a little darker than the middle, so the graph reads as lit from the centre (dark theme only).
  function drawVignette() {
    if (!state.theme.vignette) {
      return;
    }
    const size = `${state.width}x${state.height}`;
    if (!state.vignette || state.vignette.size !== size) {
      const radius = Math.hypot(state.width, state.height) / 2;
      const gradient = context.createRadialGradient(state.width / 2, state.height / 2, radius * 0.35, state.width / 2, state.height / 2, radius);
      gradient.addColorStop(0, 'rgba(0, 0, 0, 0)');
      gradient.addColorStop(1, 'rgba(0, 0, 0, 0.32)');
      state.vignette = { size, gradient };
    }
    context.fillStyle = state.vignette.gradient;
    context.fillRect(0, 0, state.width, state.height);
  }

  // How much the rest steps back while a note is selected or a search is active (0 to 1).
  function backgroundFade() {
    return Math.max(state.frameFocus, state.matches ? 1 : 0);
  }

  // One translucent disc per group, as large as its notes (the ring of unlinked notes included when shown),
  // with a thin outline; stronger zoomed out, where the discs are the picture.
  function drawGroupDiscs() {
    const fade = 1 - 0.6 * backgroundFade();
    const strength = 0.5 + 0.5 * state.levels.overview;
    state.graph.groups.forEach((group, index) => {
      if (!isGroupShown(index)) {
        return;
      }
      const radius = discRadius(index);
      context.fillStyle = groupColour(index);
      context.strokeStyle = groupColour(index);
      context.beginPath();
      context.arc(group.x, group.y, radius, 0, Math.PI * 2);
      if (state.theme.discFill > 0) {
        context.globalAlpha = state.theme.discFill * strength * fade;
        context.fill();
      }
      context.globalAlpha = DISC_EDGE_ALPHA * strength * fade;
      context.lineWidth = (index === state.hoveredGroup ? 2 : 1) / state.view.scale;
      context.stroke();
    });
    context.globalAlpha = 1;
  }

  // Zoomed out, the links between two groups are one curved band from disc to disc, as wide as the square
  // root of their number, coloured from one group to the other. They fade out while single links fade in.
  function drawBundles() {
    const alpha = BUNDLE_ALPHA * (state.levels.overview + BUNDLE_MIDDLE_SHARE * state.levels.middle) * (1 - 0.7 * backgroundFade());
    if (alpha <= 0.004) {
      return;
    }
    const { groups } = state.graph;
    setBlend(true);
    context.lineCap = 'round';
    for (const bundle of state.bundles) {
      const count = bundle.countByType.reduce((sum, links, type) => sum + (isEdgeTypeShown(type) ? links : 0), 0);
      if (count === 0 || !isGroupShown(bundle.a) || !isGroupShown(bundle.b)) {
        continue;
      }
      const curve = bundleCurve(groups[bundle.a], groups[bundle.b], discRadius(bundle.a), discRadius(bundle.b));
      if (curve === null) {
        continue;
      }
      const gradient = context.createLinearGradient(curve.startX, curve.startY, curve.endX, curve.endY);
      gradient.addColorStop(0, groupColour(bundle.a));
      gradient.addColorStop(1, groupColour(bundle.b));
      context.strokeStyle = gradient;
      context.globalAlpha = alpha;
      context.lineWidth = Math.min(BUNDLE_MAX_WIDTH, BUNDLE_MIN_WIDTH + BUNDLE_WIDTH_PER_LINK * Math.sqrt(count)) / state.view.scale;
      context.beginPath();
      context.moveTo(curve.startX, curve.startY);
      context.quadraticCurveTo(curve.controlX, curve.controlY, curve.endX, curve.endY);
      context.stroke();
    }
    context.lineCap = 'butt';
    context.globalAlpha = 1;
    setBlend(false);
  }

  // From the edge of one disc to the edge of the other, bent a little to the side; null when the discs touch.
  function bundleCurve(from, to, fromRadius, toRadius) {
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const length = Math.hypot(dx, dy);
    if (length <= fromRadius + toRadius) {
      return null;
    }
    const unitX = dx / length;
    const unitY = dy / length;
    const bend = length * BUNDLE_BEND;
    return {
      startX: from.x + unitX * fromRadius,
      startY: from.y + unitY * fromRadius,
      endX: to.x - unitX * toRadius,
      endY: to.y - unitY * toRadius,
      controlX: (from.x + to.x) / 2 - unitY * bend,
      controlY: (from.y + to.y) / 2 + unitX * bend,
    };
  }

  // Sub-folders shown by a faint halo around their linked notes, while zoomed in between overview and detail.
  function subgroupsWithHalo() {
    const { subgroups } = state.graph;
    return subgroups.filter((subgroup) => {
      const enough = Math.max(MIN_SUBGROUP_LINKED, MIN_SUBGROUP_SHARE * state.groupLinked[subgroup.group]);
      return subgroup.label !== '' && subgroup.linked >= enough && isGroupShown(subgroup.group);
    });
  }

  function drawSubgroupHalos() {
    const weight = state.levels.middle + 0.4 * state.levels.detail;
    if (weight <= 0.02 || state.subgroupHalos.length === 0) {
      return;
    }
    const bounds = visibleWorldBounds();
    context.lineWidth = 1 / state.view.scale;
    for (const subgroup of state.subgroupHalos) {
      if (subgroup.x + subgroup.radius < bounds.left || subgroup.x - subgroup.radius > bounds.right || subgroup.y + subgroup.radius < bounds.top || subgroup.y - subgroup.radius > bounds.bottom) {
        continue;
      }
      context.beginPath();
      context.arc(subgroup.x, subgroup.y, subgroup.radius, 0, Math.PI * 2);
      context.fillStyle = groupColour(subgroup.group);
      context.globalAlpha = SUBGROUP_HALO_ALPHA * weight * (1 - 0.6 * backgroundFade());
      context.fill();
      context.strokeStyle = groupColour(subgroup.group);
      context.globalAlpha = 2.5 * SUBGROUP_HALO_ALPHA * weight * (1 - 0.6 * backgroundFade());
      context.stroke();
    }
    context.globalAlpha = 1;
  }

  function withAlpha(hslColour, alpha) {
    return hslColour.replace('hsl(', 'hsla(').replace(')', `, ${alpha})`);
  }

  // Small when zoomed far out, 1 at ISSUE_MARK_FULL_ZOOM and above: issue marks stay visible without covering the clusters.
  function issueMarkScale() {
    return Math.min(1, Math.sqrt(state.view.scale / ISSUE_MARK_FULL_ZOOM));
  }

  function dimmedAlpha(index) {
    const focusSet = state.focus.set;
    let alpha = 1;
    if (focusSet && !focusSet.has(index)) {
      alpha = 1 - state.frameFocus * (1 - DIMMED_NOTE_ALPHA);
    }
    return state.matches && !state.matches[index] ? Math.min(alpha, 0.12) : alpha;
  }

  function setBlend(additive) {
    context.globalCompositeOperation = additive && state.theme.additive ? 'lighter' : 'source-over';
  }

  // The part of the world on screen plus a margin, for skipping what cannot be seen.
  function visibleWorldBounds() {
    const topLeft = toWorld(-CULL_MARGIN, -CULL_MARGIN);
    const bottomRight = toWorld(state.width + CULL_MARGIN, state.height + CULL_MARGIN);
    return { left: topLeft.x, top: topLeft.y, right: bottomRight.x, bottom: bottomRight.y };
  }

  function isEdgeVisible(from, to, bounds, minLengthSquared) {
    if ((from.x < bounds.left && to.x < bounds.left) || (from.x > bounds.right && to.x > bounds.right)) {
      return false;
    }
    if ((from.y < bounds.top && to.y < bounds.top) || (from.y > bounds.bottom && to.y > bounds.bottom)) {
      return false;
    }
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    return dx * dx + dy * dy >= minLengthSquared;
  }

  function isNoteInBounds(note, bounds) {
    return note.x >= bounds.left && note.x <= bounds.right && note.y >= bounds.top && note.y <= bounds.bottom;
  }

  // Base alpha of a bucket of edges at the current zoom: links of hubs from the middle level on, the rest
  // and the single links between groups only zoomed in (zoomed out they are bundles).
  function bucketAlpha(bucket) {
    const { overview, detail } = state.levels;
    if (bucket.crossGroup) {
      return CROSS_GROUP_EDGE_ALPHA * detail;
    }
    return EDGE_ALPHA * (bucket.strong ? 1 - overview : detail);
  }

  // Thin translucent edges in the colour of the source group. Plain blending, also on dark themes: additive
  // edges melt a dense core into a glowing hairball and cost about twice the raster time.
  function drawEdges() {
    const { notes } = state.graph;
    const fade = state.matches !== null ? 1 : state.frameFocus;
    context.lineWidth = EDGE_WIDTH / state.view.scale;
    const bounds = visibleWorldBounds();
    const minLength = MIN_EDGE_SCREEN_LENGTH / state.view.scale;
    const byRecency = state.changed.strength !== null && state.frameRecency > 0;
    for (const bucket of state.edgeBuckets) {
      const normalAlpha = bucketAlpha(bucket);
      if (normalAlpha <= 0.004 || !isEdgeTypeShown(bucket.type) || !isGroupShown(bucket.group)) {
        continue;
      }
      const alpha = normalAlpha + (Math.min(normalAlpha, FADED_EDGE_ALPHA) - normalAlpha) * fade;
      context.globalAlpha = alpha;
      context.strokeStyle = groupColour(bucket.group);
      context.setLineDash(state.graph.edgeTypes[bucket.type] === 'path' ? [3 / state.view.scale, 3 / state.view.scale] : []);
      // With a window chosen, links between two notes that changed in it are drawn apart from the rest
      const recentPath = byRecency ? new Path2D() : null;
      const otherPath = byRecency ? new Path2D() : null;
      context.beginPath();
      for (const edgeIndex of bucket.edges) {
        const [from, to] = state.graph.edges[edgeIndex];
        if (state.visible[to] === 1 && isEdgeVisible(notes[from], notes[to], bounds, minLength * minLength)) {
          const sink = byRecency ? (isEdgeRecent(from, to) ? recentPath : otherPath) : context;
          sink.moveTo(notes[from].x, notes[from].y);
          sink.lineTo(notes[to].x, notes[to].y);
        }
      }
      if (byRecency) {
        context.globalAlpha = alpha * (1 + (RECENT_EDGE_FACTOR - 1) * state.frameRecency);
        context.stroke(recentPath);
        context.globalAlpha = alpha * (1 - state.frameRecency * (1 - OUTSIDE_EDGE_FACTOR));
        context.stroke(otherPath);
      } else {
        context.stroke();
      }
    }
    context.setLineDash([]);
    context.globalAlpha = 1;
  }

  // An unknown age counts as recent, so a note without a time never dims its links.
  function isEdgeRecent(from, to) {
    const strength = state.changed.strength;
    return strength[from] !== recency.OUTSIDE && strength[to] !== recency.OUTSIDE;
  }

  // The selected note's own edges in the hot colour, over a wider faint stroke that makes them glow; they
  // fade in and out with the dimming. The hovered note's edges are drawn thinner, as a preview.
  function drawHighlightedEdges() {
    const anchor = state.focus.anchor;
    if (anchor >= 0 && isNoteDrawn(anchor) && state.frameFocus > 0) {
      strokeEdgesOf(anchor, 5, 0.18 * state.frameFocus);
      strokeEdgesOf(anchor, 1.6, state.frameFocus);
    }
    if (state.hovered >= 0 && state.hovered !== state.selected && isNoteDrawn(state.hovered)) {
      strokeEdgesOf(state.hovered, 1.2, 0.7);
    }
    context.globalAlpha = 1;
  }

  function strokeEdgesOf(index, widthInPixels, alpha) {
    const { notes } = state.graph;
    const origin = notes[index];
    context.globalAlpha = alpha;
    context.strokeStyle = state.theme.hotEdge;
    context.lineWidth = widthInPixels / state.view.scale;
    context.beginPath();
    for (const entry of neighboursOf(index)) {
      context.moveTo(origin.x, origin.y);
      context.lineTo(notes[entry.other].x, notes[entry.other].y);
    }
    context.stroke();
  }

  function stubAngle(note) {
    const group = state.graph.groups[note.group];
    const away = Math.atan2(note.y - group.y, note.x - group.x);
    return Number.isFinite(away) && (note.x !== group.x || note.y !== group.y) ? away : 0;
  }

  // Strokes collected per alpha value, so marks that share a look cost one stroke call instead of one per note.
  function pathsByAlpha() {
    const paths = new Map();
    return {
      at(alpha) {
        const rounded = Math.round(alpha * 50) / 50;
        if (!paths.has(rounded)) {
          paths.set(rounded, new Path2D());
        }
        return paths.get(rounded);
      },
      stroke(colour, widthInPixels, dash, alphaFactor = 1) {
        context.strokeStyle = colour;
        context.lineWidth = widthInPixels / state.view.scale;
        context.setLineDash(dash || []);
        for (const [alpha, path] of paths) {
          context.globalAlpha = alpha * alphaFactor;
          context.stroke(path);
        }
        context.setLineDash([]);
        context.globalAlpha = 1;
      },
    };
  }

  function issueMarkAlpha() {
    return ISSUE_MARK_MIN_ALPHA + (1 - ISSUE_MARK_MIN_ALPHA) * issueMarkScale();
  }

  // Dashed red stub ending in a cross: the note has a link to a target that does not exist.
  function drawDeadLinkStubs() {
    if (!isRuleShown('deadLink')) {
      return;
    }
    const markScale = issueMarkScale();
    const length = (14 * markScale) / state.view.scale;
    const cross = (3 * markScale) / state.view.scale;
    const markAlpha = issueMarkAlpha();
    const bounds = visibleWorldBounds();
    const stubs = pathsByAlpha();
    const crosses = pathsByAlpha();
    state.graph.notes.forEach((note, index) => {
      if (note.deadLinks === 0 || !isNoteDrawn(index) || !isNoteInBounds(note, bounds)) {
        return;
      }
      const radius = worldRadius(index);
      const angle = stubAngle(note);
      const endX = note.x + Math.cos(angle) * (radius + length);
      const endY = note.y + Math.sin(angle) * (radius + length);
      const alpha = dimmedAlpha(index) * recencyFactor(index) * markAlpha;
      const stub = stubs.at(alpha);
      stub.moveTo(note.x + Math.cos(angle) * radius, note.y + Math.sin(angle) * radius);
      stub.lineTo(endX, endY);
      const mark = crosses.at(alpha);
      mark.moveTo(endX - cross, endY - cross);
      mark.lineTo(endX + cross, endY + cross);
      mark.moveTo(endX - cross, endY + cross);
      mark.lineTo(endX + cross, endY - cross);
    });
    stubs.stroke(state.theme.accent, 1, [2 / state.view.scale, 2 / state.view.scale]);
    crosses.stroke(state.theme.accent, 1);
  }

  // Unlinked notes are quiet, unless they changed within the chosen window: then they are as bright as the rest.
  function quietFactor(index) {
    if (state.degrees[index] > 0) {
      return 1;
    }
    const recent = isChangedInWindow(index) ? state.frameRecency : 0;
    return UNLINKED_ALPHA + (1 - UNLINKED_ALPHA) * recent;
  }

  function noteAlpha(index) {
    return dimmedAlpha(index) * recencyFactor(index) * quietFactor(index);
  }

  // Small dots, one colour per group; larger notes get a faint halo. Notes outside the view are skipped.
  function drawNotes() {
    const { notes } = state.graph;
    const bounds = visibleWorldBounds();
    const recentWindowApplied = state.changed.strength !== null && state.frameRecency > 0;
    setBlend(false); // slate dots: additive blending would melt overlapping notes into white and erase the lightness steps
    notes.forEach((note, index) => {
      if (state.visible[index] !== 1 || !isNoteInBounds(note, bounds)) {
        return;
      }
      const radius = worldRadius(index);
      const alpha = noteAlpha(index);
      context.fillStyle = groupColour(note.group);
      if (state.radii[index] > HALO_MIN_RADIUS && state.levels.overview < 1) {
        context.globalAlpha = alpha * HALO_ALPHA * (1 - state.levels.overview); // zoomed out, halos would melt a dense core into one blob
        context.beginPath();
        context.arc(note.x, note.y, radius * 2.2, 0, Math.PI * 2);
        context.fill();
      }
      if (recentWindowApplied && isChangedInWindow(index)) {
        drawRecentHalo(note, index, radius);
        context.fillStyle = groupColour(note.group);
      }
      context.globalAlpha = alpha;
      if (radius * state.view.scale <= SQUARE_DOT_MAX_RADIUS) {
        context.fillRect(note.x - radius, note.y - radius, 2 * radius, 2 * radius);
      } else {
        context.beginPath();
        context.arc(note.x, note.y, radius, 0, Math.PI * 2);
        context.fill();
      }
      if (recentWindowApplied && isChangedInWindow(index)) {
        drawRecentCore(note, index, radius);
      }
    });
    setBlend(false);
    drawNoteRings(bounds);
    drawSelectionRings();
  }

  // Recent notes versus group lightness: groups are slate tones, so "changed within the window" is not told by
  // lightness but by form and colour: an accent-tinted halo around the note plus a bright core in the middle.
  // Notes outside the window step back to a low alpha, so even a bright group stays quieter than a recent note.
  // A soft halo around a note that changed within the window; the newer, the stronger.
  // Additive on dark themes, plain translucent on light ones, so it shows on both.
  function drawRecentHalo(note, index, radius) {
    context.fillStyle = state.theme.accent;
    context.globalAlpha = RECENT_HALO_ALPHA * state.frameRecency * state.changed.strength[index] * dimmedAlpha(index);
    const reach = radius * RECENT_HALO_RADIUS;
    if (reach * state.view.scale <= SQUARE_DOT_MAX_RADIUS * RECENT_HALO_RADIUS) {
      context.fillRect(note.x - reach, note.y - reach, 2 * reach, 2 * reach);
      return;
    }
    context.beginPath();
    context.arc(note.x, note.y, reach, 0, Math.PI * 2);
    context.fill();
  }

  // The strongest tone against the background (white on dark themes, near black on light ones): the core stays readable on the halo.
  function drawRecentCore(note, index, radius) {
    const core = radius * RECENT_CORE_RADIUS;
    if (core * state.view.scale < RECENT_CORE_MIN_SCREEN_RADIUS) {
      return;
    }
    context.fillStyle = state.theme.bright;
    context.globalAlpha = state.frameRecency * state.changed.strength[index] * dimmedAlpha(index);
    context.beginPath();
    context.arc(note.x, note.y, core, 0, Math.PI * 2);
    context.fill();
  }

  // Red ring: the note has an issue; it shrinks and softens when zoomed out. Thin ring: an index note.
  function drawNoteRings(bounds) {
    const { notes } = state.graph;
    const markScale = issueMarkScale();
    const issueGap = (1.5 + 1.5 * markScale) / state.view.scale;
    const markAlpha = issueMarkAlpha();
    const issueRings = pathsByAlpha();
    const indexRings = pathsByAlpha();
    notes.forEach((note, index) => {
      if (state.visible[index] !== 1 || !isNoteInBounds(note, bounds)) {
        return;
      }
      const radius = worldRadius(index);
      const alpha = noteAlpha(index);
      if (note.issues.some(isRuleShown)) {
        addRing(issueRings.at(alpha * markAlpha), note, radius + issueGap);
      }
      if (note.isIndex) {
        addRing(indexRings.at(alpha), note, radius + 1.5 / state.view.scale);
      }
    });
    issueRings.stroke(state.theme.accent, 3 + 3 * markScale, null, ISSUE_GLOW_FACTOR); // soft glow under the ring
    issueRings.stroke(state.theme.accent, 0.6 + 0.6 * markScale);
    indexRings.stroke(state.theme.foreground, 0.8);
  }

  function addRing(path, note, radius) {
    path.moveTo(note.x + radius, note.y);
    path.arc(note.x, note.y, radius, 0, Math.PI * 2);
  }

  const reducedMotionQuery = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;

  function prefersReducedMotion() {
    return reducedMotionQuery !== null && reducedMotionQuery.matches;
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
      strokeRing(state.graph.notes[pulse.index], worldRadius(pulse.index) + growth / state.view.scale, state.theme.bright, 2);
    }
    context.globalAlpha = 1;
    if (state.pulses.length > 0) {
      requestDraw();
    }
  }

  function fillDot(note, radius, colour) {
    context.fillStyle = colour;
    context.beginPath();
    context.arc(note.x, note.y, radius, 0, Math.PI * 2);
    context.fill();
  }

  function strokeRing(note, radius, colour, widthInPixels) {
    context.strokeStyle = colour;
    context.lineWidth = widthInPixels / state.view.scale;
    context.beginPath();
    context.arc(note.x, note.y, radius, 0, Math.PI * 2);
    context.stroke();
  }

  // Hover: a muted ring. Selection: a bright ring, and a thin ring in the hot colour around each neighbour.
  function drawSelectionRings() {
    const { notes } = state.graph;
    const anchor = state.focus.anchor;
    if (anchor >= 0 && state.focus.set && state.frameFocus > 0) {
      const neighbours = new Path2D();
      for (const index of state.focus.set) {
        if (index !== anchor && isNoteDrawn(index)) {
          addRing(neighbours, notes[index], worldRadius(index) + 2.5 / state.view.scale);
        }
      }
      context.globalAlpha = 0.85 * state.frameFocus;
      context.strokeStyle = state.theme.hotEdge;
      context.lineWidth = 1 / state.view.scale;
      context.stroke(neighbours);
      context.globalAlpha = 1;
    }
    if (state.hovered >= 0 && isNoteDrawn(state.hovered)) {
      strokeRing(notes[state.hovered], worldRadius(state.hovered) + 5 / state.view.scale, state.theme.foreground, 1.2);
    }
    if (state.selected >= 0) {
      const ringColour = state.listFocused ? state.theme.focus : state.theme.bright;
      fillDot(notes[state.selected], worldRadius(state.selected), state.theme.bright);
      strokeRing(notes[state.selected], worldRadius(state.selected) + 6 / state.view.scale, ringColour, 2);
    }
  }

  // ---------- labels (screen space, so they keep their size at every zoom level) ----------

  function labelFont() {
    context.font = `${state.theme.fontSize}px ${state.theme.font}`;
  }

  // Measured once per text and font; measuring is the costly part of placing labels.
  function textWidth(text) {
    let width = state.textWidths.get(text);
    if (width === undefined) {
      labelFont();
      width = context.measureText(text).width;
      state.textWidths.set(text, width);
    }
    return width;
  }

  function shortTitle(note) {
    const title = noteTitle(note);
    return title.length > MAX_TITLE_CHARACTERS ? `${title.slice(0, MAX_TITLE_CHARACTERS - 1)}…` : title;
  }

  function overlaps(box, other) {
    return box.left < other.right && box.right > other.left && box.top < other.bottom && box.bottom > other.top;
  }

  function isBoxOnScreen(box) {
    return box.left >= 0 && box.right <= state.width && box.top >= 0 && box.bottom <= state.height;
  }

  // Screen boxes of the legend and the status line: labels are never placed under them.
  function coveredAreas() {
    const canvasBox = dom.canvas.getBoundingClientRect();
    return [dom.legend, dom.hint, dom.hud]
      .filter((node) => node.offsetWidth > 0)
      .map((node) => {
        const box = node.getBoundingClientRect();
        return {
          left: box.left - canvasBox.left - LABEL_GAP,
          top: box.top - canvasBox.top - LABEL_GAP,
          right: box.right - canvasBox.left + LABEL_GAP,
          bottom: box.bottom - canvasBox.top + LABEL_GAP,
        };
      });
  }

  // Greedy placement: a label is drawn only where it covers no label drawn before it, and at most
  // MAX_LABELS are drawn. `forced` labels (hover, selection) are drawn in any case and count too.
  function createLabelPlacer() {
    const placed = coveredAreas();
    let drawn = 0;
    let attempts = 0;
    return {
      isFull: () => drawn >= MAX_LABELS || attempts >= MAX_LABEL_ATTEMPTS,
      // candidates: boxes to try in order; returns the first free one, or null.
      take(candidates, forced) {
        attempts++;
        const free = candidates.find((box) => isBoxOnScreen(box) && !placed.some((other) => overlaps(box, other)));
        const chosen = free || (forced ? candidates[0] : null);
        if (chosen === null || (!forced && drawn >= MAX_LABELS)) {
          return null;
        }
        placed.push({ left: chosen.left - LABEL_GAP, top: chosen.top - LABEL_GAP, right: chosen.right + LABEL_GAP, bottom: chosen.bottom + LABEL_GAP });
        drawn++;
        return chosen;
      },
    };
  }

  function boxAt(left, top, width, height) {
    return { left, top, right: left + width, bottom: top + height };
  }

  // A rounded label box; `detail` (optional) follows the text in the muted colour.
  function drawPill(box, text, detail, colour, opacity) {
    const height = box.bottom - box.top;
    labelFont();
    context.fillStyle = state.theme.surface;
    context.globalAlpha = 0.88 * opacity;
    context.strokeStyle = colour;
    context.lineWidth = 1;
    context.beginPath();
    if (context.roundRect) {
      context.roundRect(box.left, box.top, box.right - box.left, height, PILL_CORNER_RADIUS);
    } else {
      context.rect(box.left, box.top, box.right - box.left, height);
    }
    context.fill();
    context.globalAlpha = opacity;
    context.stroke();
    context.textBaseline = 'middle';
    context.textAlign = 'left';
    context.fillStyle = state.theme.foreground;
    context.fillText(text, box.left + 7, box.top + height / 2 + 0.5);
    if (detail) {
      context.fillStyle = state.theme.muted;
      context.fillText(` ${detail}`, box.left + 7 + textWidth(text), box.top + height / 2 + 0.5);
    }
    context.globalAlpha = 1;
  }

  function pillSize(text, detail) {
    return { width: textWidth(text) + (detail ? textWidth(` ${detail}`) : 0) + 14, height: state.theme.fontSize + 7 };
  }

  // A title without a box: plain text with an outline in the background colour, so it stays
  // readable over edges and dots.
  function drawPlainLabel(box, text, colour, opacity) {
    labelFont();
    context.globalAlpha = opacity;
    context.lineWidth = 3;
    context.lineJoin = 'round';
    context.strokeStyle = state.theme.background;
    context.fillStyle = colour;
    context.textAlign = 'left';
    context.textBaseline = 'top';
    context.strokeText(text, box.left, box.top);
    context.fillText(text, box.left, box.top);
    context.globalAlpha = 1;
  }

  // Places for a note title: below the note, above it, then to its right.
  function noteLabelCandidates(index, width) {
    const note = state.graph.notes[index];
    const x = toScreenX(note.x);
    const y = toScreenY(note.y);
    const reach = worldRadius(index) * state.view.scale + 3;
    const height = state.theme.fontSize;
    return [boxAt(x - width / 2, y + reach, width, height), boxAt(x - width / 2, y - reach - height, width, height), boxAt(x + reach + 2, y - height / 2, width, height)];
  }

  function isNoteOnScreen(index) {
    const note = state.graph.notes[index];
    const x = toScreenX(note.x);
    const y = toScreenY(note.y);
    return x >= 0 && x <= state.width && y >= 0 && y <= state.height;
  }

  // A note title; forced titles (hover, selection) are pills, the rest plain text that steps back with its note.
  function placeNoteLabel(placer, index, forced) {
    if (!isNoteDrawn(index) || !isNoteOnScreen(index)) {
      return false;
    }
    const note = state.graph.notes[index];
    const text = shortTitle(note);
    if (forced) {
      const size = pillSize(text, '');
      const box = placer.take(noteLabelCandidates(index, size.width).map((candidate) => boxAt(candidate.left, candidate.top - 2, size.width, size.height)), true);
      drawPill(box, text, '', groupColour(note.group), 1);
      return true;
    }
    const box = placer.take(noteLabelCandidates(index, textWidth(text)), false);
    if (box === null) {
      return false;
    }
    drawPlainLabel(box, text, state.theme.foreground, Math.max(0.3, dimmedAlpha(index)));
    return true;
  }

  // Group label: name, number of notes and of linked notes (only the number on a small disc). Zoomed out, and
  // on a small disc, in the middle of the disc, which is then the whole picture of the group; otherwise above
  // the disc (else below it), so it covers no notes.
  function placeGroupLabel(placer, index) {
    const group = state.graph.groups[index];
    const text = displayText(group.label);
    const radius = discRadius(index) * state.view.scale;
    const isSmall = radius < SMALL_DISC_RADIUS;
    const detail = isSmall ? String(group.count) : `${group.count} \u00b7 ${state.groupLinked[index]} linked`;
    const size = pillSize(text, detail);
    const x = toScreenX(group.x) - size.width / 2;
    const y = toScreenY(group.y);
    const centre = boxAt(x, y - size.height / 2, size.width, size.height);
    const outside = [boxAt(x, y - radius - size.height - 4, size.width, size.height), boxAt(x, y + radius + 4, size.width, size.height)];
    const box = placer.take(state.levels.overview >= 0.5 || isSmall ? [centre, ...outside] : [...outside, centre], false);
    if (box !== null) {
      drawPill(box, text, detail, groupColour(index), groupLabelOpacity(index));
    }
  }

  // Sub-folder label in the group colour, in the middle of its halo.
  function placeSubgroupLabel(placer, subgroup, opacity) {
    const text = `${displayText(subgroup.label)}/`;
    const width = textWidth(text);
    const x = toScreenX(subgroup.x);
    const y = toScreenY(subgroup.y);
    const box = placer.take([boxAt(x - width / 2, y - state.theme.fontSize / 2, width, state.theme.fontSize), boxAt(x - width / 2, y - subgroup.radius * state.view.scale - state.theme.fontSize, width, state.theme.fontSize)], false);
    if (box !== null) {
      drawPlainLabel(box, text, groupColour(subgroup.group), opacity);
    }
  }

  // Group labels step back during a search, and those of other groups while a note is selected.
  function groupLabelOpacity(groupIndex) {
    if (state.matches) {
      return 0.5;
    }
    const anchor = state.focus.anchor;
    if (anchor < 0 || state.graph.notes[anchor].group === groupIndex) {
      return 1;
    }
    return 1 - 0.6 * state.frameFocus;
  }

  // Sub-folders on screen, largest first.
  function subgroupsOnScreen() {
    return state.subgroupHalos
      .filter((subgroup) => {
        const x = toScreenX(subgroup.x);
        const y = toScreenY(subgroup.y);
        return x >= 0 && x <= state.width && y >= 0 && y <= state.height;
      })
      .sort((a, b) => b.linked - a.linked);
  }

  // Note titles worth a label at this zoom, best-linked first: hubs from HUB_TITLE_ZOOM, all from TITLE_ZOOM.
  function placeTitles(placer, drawnNotes) {
    const scale = state.view.scale;
    if (scale < HUB_TITLE_ZOOM) {
      return;
    }
    for (const index of state.titleOrder) {
      if (placer.isFull()) {
        return;
      }
      const isHub = state.degrees[index] >= state.hubDegree;
      if (!isHub && scale < TITLE_ZOOM) {
        return; // titleOrder is sorted by links, so no later note is a hub either
      }
      if (!drawnNotes.has(index) && isNoteDrawn(index) && isNoteOnScreen(index) && placeNoteLabel(placer, index, false)) {
        drawnNotes.add(index);
      }
    }
  }

  function drawLabels() {
    context.globalAlpha = 1;
    context.globalCompositeOperation = 'source-over';
    const placer = createLabelPlacer();
    const drawnNotes = new Set();
    for (const index of [state.selected, state.hovered]) {
      if (index >= 0 && !drawnNotes.has(index) && placeNoteLabel(placer, index, true)) {
        drawnNotes.add(index);
      }
    }
    const place = (index) => {
      if (!placer.isFull() && !drawnNotes.has(index) && placeNoteLabel(placer, index, false)) {
        drawnNotes.add(index);
      }
    };
    if (state.matches && !state.tooManyNotes) {
      state.titleOrder.filter((index) => state.matches[index] === 1).forEach(place);
    }
    if (state.highlight && !state.tooManyNotes) {
      state.titleOrder.filter((index) => state.highlight.has(index)).forEach(place);
    }
    for (const index of state.groupOrder) {
      if (isGroupShown(index)) {
        placeGroupLabel(placer, index);
      }
    }
    if (state.tooManyNotes) {
      return;
    }
    const middle = state.levels.middle;
    if (middle >= SUBGROUP_LABEL_MIN_WEIGHT && state.focus.set === null && !state.matches) {
      for (const subgroup of subgroupsOnScreen()) {
        if (placer.isFull()) {
          break;
        }
        placeSubgroupLabel(placer, subgroup, Math.min(1, middle));
      }
    }
    if (!state.matches) {
      placeTitles(placer, drawnNotes);
    }
  }

  // ---------- hit testing and tooltip ----------

  function hitTest(screenX, screenY) {
    const point = toWorld(screenX, screenY);
    const slack = 4 / state.view.scale;
    if (!state.tooManyNotes) {
      for (let index = state.graph.notes.length - 1; index >= 0; index--) {
        const note = state.graph.notes[index];
        const reach = worldRadius(index) + slack;
        if (state.visible[index] === 1 && Math.hypot(note.x - point.x, note.y - point.y) <= reach) {
          return { note: index, group: -1 };
        }
      }
    }
    // A group is hit anywhere on its disc, but only where the discs are the picture (zoomed out, or only groups drawn).
    if (state.levels.overview < 0.5 && !state.tooManyNotes) {
      return { note: -1, group: -1 };
    }
    for (let index = 0; index < state.graph.groups.length; index++) {
      const group = state.graph.groups[index];
      if (isGroupShown(index) && Math.hypot(group.x - point.x, group.y - point.y) <= discRadius(index)) {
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
    if (recency.isKnown(note.modified)) {
      dom.tooltip.append(element('small', '', `Changed ${recency.formatAge(recency.ageMs(note.modified, Date.now()))}`));
    }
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
      const linked = state.groupLinked[hit.group];
      const subfolders = state.graph.subgroups.filter((subgroup) => subgroup.group === hit.group && subgroup.label !== '').length;
      dom.tooltip.append(
        element('b', '', group.label),
        element('small', '', `${plural(group.count, 'note')}, ${linked} linked, ${group.count - linked} without links`),
        element('small', '', plural(subfolders, 'sub-folder'))
      );
    }
    dom.tooltip.hidden = false;
    dom.tooltip.style.left = `${Math.max(4, Math.min(screenX + 14, state.width - dom.tooltip.offsetWidth - 4))}px`;
    dom.tooltip.style.top = `${Math.max(4, Math.min(screenY + 14, state.height - dom.tooltip.offsetHeight - 4))}px`;
  }

  // ---------- selection and opening ----------

  function select(index, options = {}) {
    state.selected = index;
    recomputeHighlight();
    syncActiveOption();
    announceSelection();
    if (index >= 0 && options.center) {
      centerOn(index);
    }
    scheduleSave();
    requestDraw();
  }

  // The graph is a canvas: the selected note is read out through the live region.
  function announceSelection() {
    if (state.selected < 0) {
      dom.announce.textContent = 'Selection cleared';
      return;
    }
    const note = state.graph.notes[state.selected];
    const issues = note.issues.map((rule) => ruleText(note, rule));
    dom.announce.textContent = [`${noteTitle(note)}, ${displayText(note.path)}`, `in ${note.inDegree}, out ${note.outDegree}`, ...issues].join('. ');
  }

  function openNote(index) {
    const note = state.graph.notes[index];
    vscodeApi.postMessage({ type: 'openFile', root: state.graph.folderKey, path: note.path });
  }

  function showOnlyGroup(groupIndex) {
    const keep = state.graph.groups[groupIndex].id;
    state.hiddenGroupIds = new Set(state.graph.groups.map((group) => group.id).filter((id) => id !== keep));
    groupFilterChanged();
    fitView(undefined, { animate: true });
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
    stopViewAnimation();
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
      state.autoFit = false;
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
    stopViewAnimation();
    state.autoFit = false;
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
    renderUnlinkedButton();
    renderBanner();
    renderMessage();
    renderFolderButton();
    renderTopTitle();
    renderNoteList();
    renderChangedSelect();
    renderTiles();
  }

  function renderFolderButton() {
    const multi = state.graph.folderCount > 1;
    dom.folderButton.hidden = !multi;
    dom.folderButton.textContent = `Folder: ${displayText(state.graph.folderName)}`;
    dom.folderButton.setAttribute('title', 'Choose another workspace folder');
  }

  function renderTopTitle() {
    dom.topTitle.textContent = `CONTEXT MAP \u00b7 ${displayText(state.graph.folderName)}`;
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
          `${plural(state.visibleCount, 'note')} are visible, more than the ${state.graph.maxDrawnNotes} the graph can draw, so only the groups are drawn. Hide groups in the legend, hide the unlinked notes, or click a group, to show notes.`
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

  function renderUnlinkedButton() {
    const unlinked = state.graph.notes.length - state.groupLinked.reduce((sum, count) => sum + count, 0);
    dom.unlinkedButton.setAttribute('aria-pressed', String(state.showUnlinked));
    dom.unlinkedButton.textContent = `Unlinked notes (${unlinked.toLocaleString('en')})`;
  }

  function toggleUnlinked() {
    state.showUnlinked = !state.showUnlinked;
    groupFilterChanged();
  }

  // Shared by the toolbar filter and the links tile.
  function toggleEdgeType(type) {
    if (state.hiddenEdgeTypes.has(type)) {
      state.hiddenEdgeTypes.delete(type);
    } else {
      state.hiddenEdgeTypes.add(type);
    }
    recomputeHighlight();
    countShownEdges();
    renderEdgeFilters();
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
    dom.legend.append(element('div', 'key', 'Red ring: issue. Dashed red stub: dead link.'));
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
    return {
      issuesByRule: listOf(stats.issuesByRule).filter((row) => typeof row.rule === 'string'),
      linksByType: objectOrEmpty(stats.linksByType),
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

  let tileCount = 0;

  // The header has a numbered badge (01, 02, ...); the capitals come from the style sheet.
  function buildTile(title, subtitle) {
    tileCount++;
    const tile = element('section', 'tile');
    const heading = element('h2', 'tile-head');
    const label = element('span', 'tile-label');
    label.append(element('b', 'tile-num', String(tileCount).padStart(2, '0')), element('span', 'tile-title', title));
    heading.append(label, element('span', 'muted', subtitle));
    const body = element('div', 'tile-body');
    tile.append(heading, body);
    dom.tiles.append(tile);
    return body;
  }

  function buildTiles() {
    tileBodies.issues = buildTile('Issues by rule', 'view filter only, settings are not changed');
    tileBodies.time = buildTile('Scan and change time', 'milliseconds');
    tileBodies.links = buildTile('Links by type', 'also filters the graph');
    tileBodies.recent = buildTile('Recent changes', 'notes changed in the last…, click to highlight');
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
    countShownIssues();
    renderIssuesTile();
    scheduleSave();
    requestDraw();
  }

  function renderLinksTile() {
    const counts = statsOf(state.graph).linksByType;
    const body = tileBodies.links;
    body.replaceChildren();
    const values = [...state.graph.edgeTypes.map((type) => toCount(counts[type])), toCount(counts.dead), toCount(counts.ambiguous), toCount(counts.outside)];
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
    body.append(
      barRow({ label: 'Dead (no target)', value: toCount(counts.dead), max }), barRow({ label: 'Ambiguous wikilinks', value: toCount(counts.ambiguous), max }),
      barRow({ label: 'Outside scan (ignored files)', value: toCount(counts.outside), max })
    );
  }

  function renderRecentTile() {
    const body = tileBodies.recent;
    body.replaceChildren();
    const times = modifiedTimes();
    const counts = recency.countByWindow(times, Date.now());
    const max = Math.max(1, times.length);
    for (const [position, row] of counts.entries()) {
      const chosen = recency.WINDOWS[position];
      const active = state.changed.window !== null && state.changed.window.id === chosen.id;
      body.append(
        barRow({
          label: chosen.label,
          value: row.count,
          max,
          pressed: active,
          title: `${plural(row.count, 'note')} changed in the last ${chosen.label}. Click to ${active ? 'show every note again' : 'highlight them'}.`,
          onClick: () => setChangedWindow(active ? '' : chosen.id),
        })
      );
    }
    const unknown = recency.countUnknown(times);
    if (unknown > 0) {
      body.append(element('p', 'muted', `${plural(unknown, 'note')} without a modification time, always drawn normally.`));
    }
  }

  // Options come from the shared window list; the label is plain text.
  function renderChangedSelect() {
    if (dom.changedWindow.children.length === 0) {
      const options = [{ id: '', label: 'Any' }, ...recency.WINDOWS];
      dom.changedWindow.append(
        ...options.map((entry) => {
          const option = element('option', '', entry.label);
          option.value = entry.id;
          return option;
        })
      );
    }
    dom.changedWindow.value = state.changed.window === null ? '' : state.changed.window.id;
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
    chart.strokeStyle = state.theme.accent;
    chart.fillStyle = state.theme.accent;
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
    renderRecentTile();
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
        fitView(undefined, { animate: true });
        requestDraw();
      }
    });
    dom.changedWindow.addEventListener('change', () => setChangedWindow(dom.changedWindow.value));
    dom.unlinkedButton.addEventListener('click', () => {
      if (state.graph) {
        toggleUnlinked();
      }
    });
    document.addEventListener('visibilitychange', onVisibilityChange);
    dom.folderButton.addEventListener('click', () => vscodeApi.postMessage({ type: 'changeFolder' }));
    window.addEventListener('message', onHostMessage);
    new ResizeObserver(() => {
      resizeCanvas();
      if (state.autoFit && state.graph) {
        fitView();
      }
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
