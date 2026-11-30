'use strict';
// Builds docs/preview.html: the real graph view (media/graph.js, media/graph.css, media/recency.js) on a
// synthetic folder of Markdown notes, as one self-contained page for GitHub Pages and file://.
//
// The notes go through the same pipeline as in the extension: lib/parse -> lib/graph -> lib/rules ->
// lib/layout -> buildGraphPayload() and buildHtml() from graph-panel.js. Only the VS Code side is stubbed:
// `require('vscode')` here, and acquireVsCodeApi() in the page.
//
// Usage: node docs/make-preview.js

const fs = require('fs');
const path = require('path');
const Module = require('module');

const REPO_ROOT = path.join(__dirname, '..');
const OUTPUT_FILE = path.join(__dirname, 'preview.html');
const FOLDER_NAME = 'team-handbook';
const FOLDER_KEY = 'preview';
const RANDOM_SEED = 7;

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

// graph-panel.js requires 'vscode' at load time; the functions used here never touch it.
function requireWithoutVscode(file) {
  const originalLoad = Module._load;
  Module._load = function (request, ...rest) {
    if (request === 'vscode') {
      return { FileType: { File: 1, Directory: 2, SymbolicLink: 64 } };
    }
    return originalLoad.call(this, request, ...rest);
  };
  try {
    return require(file);
  } finally {
    Module._load = originalLoad;
  }
}

const { parseNote } = require(path.join(REPO_ROOT, 'lib/parse'));
const { buildGraph } = require(path.join(REPO_ROOT, 'lib/graph'));
const { computeIssues } = require(path.join(REPO_ROOT, 'lib/rules'));
const { normalizeSettings } = require(path.join(REPO_ROOT, 'lib/settings'));
const { computeLayout } = require(path.join(REPO_ROOT, 'lib/layout'));
const { buildGraphPayload, buildHtml } = requireWithoutVscode(path.join(REPO_ROOT, 'graph-panel.js'));

// ---------- synthetic handbook ----------

// Top-level folder -> sub-folder -> note topics. Every folder also gets a README.md index note.
const HANDBOOK = {
  guides: {
    writing: ['Style guide', 'Writing commit messages', 'Code review checklist', 'Documentation templates', 'Naming conventions', 'Changelog entries', 'Diagrams in docs'],
    testing: ['Unit tests', 'Integration tests', 'Test data builders', 'Flaky tests', 'Contract tests', 'Load testing', 'Coverage targets', 'Snapshot tests'],
    frontend: ['Component structure', 'State management', 'Accessibility checklist', 'Design tokens', 'Form validation', 'Error boundaries', 'Bundle size budget'],
    backend: ['Service layout', 'Database migrations', 'Background jobs', 'Caching strategy', 'Feature flags', 'Configuration', 'Logging conventions', 'Retries and timeouts'],
    security: ['Secrets handling', 'Dependency updates', 'Threat modelling', 'Input validation', 'Access reviews'],
    release: ['Release train', 'Versioning', 'Hotfix process', 'Release notes'],
    data: ['Data retention', 'Analytics events', 'Data exports', 'Privacy reviews', 'Schema ownership', 'Test fixtures from production'],
  },
  decisions: {
    architecture: ['Use a modular monolith', 'Event bus for integrations', 'Read replicas for reporting', 'One database per service', 'Server-side rendering', 'Queue for outgoing email', 'Idempotent webhooks'],
    process: ['Two-week iterations', 'Trunk-based development', 'Blameless postmortems', 'On-call rotation', 'Definition of done', 'Pair programming days'],
    tooling: ['Adopt a monorepo', 'Single linter config', 'Container images for CI', 'Infrastructure as code', 'Error tracking service'],
    data: ['Relational database as primary store', 'Event log retention', 'Nightly exports to the warehouse', 'Random public identifiers'],
  },
  api: {
    payments: ['Overview', 'Create a payment', 'Refunds', 'Payment states', 'Currencies', 'Idempotency keys'],
    accounts: ['Overview', 'Sign up', 'Profiles', 'Sessions', 'Password reset', 'Roles and permissions'],
    search: ['Query syntax', 'Filters', 'Pagination', 'Ranking', 'Index updates'],
    notifications: ['Email', 'Push messages', 'Preferences', 'Templates', 'Delivery reports'],
    webhooks: ['Subscribing', 'Event types', 'Signatures', 'Retries', 'Testing webhooks'],
    common: ['Authentication', 'Errors', 'Rate limits', 'Versioning policy', 'Status codes'],
    reports: ['Usage reports', 'Exports', 'Scheduled reports', 'Report formats'],
  },
  runbooks: {
    incidents: ['Incident roles', 'Severity levels', 'Status page updates', 'Postmortem template', 'Escalation paths', 'Communication templates'],
    deploy: ['Deploy to staging', 'Deploy to production', 'Rollback', 'Checklist', 'Database changes in deploys', 'Canary releases'],
    database: ['Backups', 'Restore from backup', 'Slow queries', 'Replication lag', 'Disk space alerts'],
    monitoring: ['Dashboards', 'Alert rules', 'Error budget', 'Log search', 'Uptime checks', 'Tracing'],
    queues: ['Stuck jobs', 'Queue backlog', 'Replaying messages', 'Worker scaling'],
  },
  glossary: {
    product: ['Workspace', 'Member', 'Plan', 'Invoice', 'Trial', 'Usage quota', 'Seat', 'Billing period', 'Owner', 'Guest'],
    technical: ['Idempotency', 'Eventual consistency', 'Backpressure', 'Circuit breaker', 'Dead letter queue', 'Sharding', 'Service level objective', 'Blue-green deployment'],
  },
  onboarding: {
    'first-week': ['Welcome', 'Accounts to request', 'Checklist', 'Meet the team', 'Your first pull request'],
    tools: ['Laptop setup', 'Editor setup', 'Local environment', 'Chat channels', 'Password manager', 'Shell aliases', 'Debugging locally'],
    rituals: ['Daily stand-up', 'Planning', 'Retrospective', 'Demo day', 'Guild meetings'],
  },
};

const ROOT_NOTES = ['Contributing', 'Code of conduct', 'Changelog'];

// Notes most other notes point to; they become hubs in the graph.
const POPULAR_TOPICS = [
  'glossary/technical/idempotency.md',
  'glossary/product/workspace.md',
  'api/common/authentication.md',
  'api/common/errors.md',
  'guides/writing/style-guide.md',
  'runbooks/deploy/rollback.md',
  'decisions/architecture/0001-use-a-modular-monolith.md',
  'guides/backend/feature-flags.md',
  'runbooks/incidents/severity-levels.md',
];

const DEAD_TARGETS = ['[[legacy-deploy-script]]', '[old setup guide](../old/setup.md)', '[[team-calendar]]', '[metrics](./metrics-v1.md)'];
const AMBIGUOUS_TARGETS = ['[[overview]]', '[[checklist]]'];

// Folders where the recent edits happen, so "Recent changes" highlights a few coherent areas.
const HOT_FOLDERS = ['api/webhooks', 'runbooks/deploy', 'guides/testing'];

function createRandom(seed) {
  let value = seed >>> 0;
  return () => {
    value = (value + 0x6d2b79f5) >>> 0;
    let mixed = value;
    mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

const random = createRandom(RANDOM_SEED);

function pick(list) {
  return list[Math.floor(random() * list.length)];
}

function slugOf(topic) {
  return topic.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

function titleCase(slug) {
  if (slug === 'api') {
    return 'API';
  }
  return slug.charAt(0).toUpperCase() + slug.slice(1).replace(/-/g, ' ');
}

function folderOf(notePath) {
  return path.posix.dirname(notePath) === '.' ? '' : path.posix.dirname(notePath);
}

function topFolderOf(notePath) {
  return notePath.includes('/') ? notePath.split('/')[0] : '';
}

// Every note: { path, title, description, isIndex, links: [markdown snippets] }.
function listNotes() {
  const notes = [{ path: 'README.md', title: 'Team handbook', description: 'Start here: how the handbook is organised.', isIndex: true }];
  for (const topic of ROOT_NOTES) {
    notes.push({ path: `${slugOf(topic)}.md`, title: topic, description: `${topic} for everyone who edits the handbook.` });
  }
  let decisionCount = 0;
  for (const [group, subfolders] of Object.entries(HANDBOOK)) {
    notes.push({ path: `${group}/README.md`, title: titleCase(group), description: `Index of the ${group} section.`, isIndex: true });
    for (const [subfolder, topics] of Object.entries(subfolders)) {
      const folder = `${group}/${subfolder}`;
      notes.push({ path: `${folder}/README.md`, title: `${titleCase(group)}: ${subfolder.replace(/-/g, ' ')}`, description: `Index of ${folder}.`, isIndex: true });
      topics.forEach((topic, position) => {
        const isDecision = group === 'decisions';
        decisionCount += isDecision ? 1 : 0;
        const prefix = isDecision ? `${String(decisionCount).padStart(4, '0')}-` : '';
        const title = isDecision ? `ADR ${decisionCount}: ${topic}` : topic;
        notes.push({ path: `${folder}/${prefix}${slugOf(topic)}.md`, title, description: describe(group, topic, position) });
      });
    }
  }
  return notes.map((note) => ({ isIndex: false, ...note, links: [] }));
}

function describe(group, topic, position) {
  if (position % 5 === 4) {
    return ''; // some notes have no description, like in a real folder
  }
  const kinds = {
    guides: 'How we approach',
    decisions: 'Decision record:',
    api: 'API reference:',
    runbooks: 'Step-by-step runbook:',
    glossary: 'Definition of',
    onboarding: 'Onboarding:',
  };
  return `${kinds[group]} ${topic.toLowerCase()}.`;
}

// Link text in one of the three link styles; wikilinks use the shortest unique form.
function linkTo(from, target, basenameCount, style) {
  const stem = target.path.replace(/\.md$/, '');
  const base = path.posix.basename(stem);
  if (style === 'path') {
    return `\`${target.path}\``;
  }
  if (style === 'wikilink' && !target.isIndex) {
    return basenameCount.get(base) === 1 ? `[[${base}]]` : `[[${stem}]]`;
  }
  const relative = path.posix.relative(folderOf(from.path) || '.', target.path);
  return `[${target.title}](${relative.startsWith('.') ? relative : `./${relative}`})`;
}

function chooseStyle() {
  const roll = random();
  if (roll < 0.58) {
    return 'wikilink';
  }
  return roll < 0.9 ? 'mdlink' : 'path';
}

function addLinks(notes) {
  const byPath = new Map(notes.map((note) => [note.path, note]));
  const basenameCount = new Map();
  for (const note of notes) {
    const base = path.posix.basename(note.path, '.md');
    basenameCount.set(base, (basenameCount.get(base) || 0) + 1);
  }

  // About one note in four has no link at all: it forms the ring around a group's core.
  const unlinked = new Set(notes.filter((note) => !note.isIndex && !POPULAR_TOPICS.includes(note.path) && random() < 0.27).map((note) => note.path));
  const linkable = notes.filter((note) => !unlinked.has(note.path));
  const popular = POPULAR_TOPICS.map((notePath) => {
    if (!byPath.has(notePath)) {
      throw new Error(`Popular topic is not a note: ${notePath}`);
    }
    return byPath.get(notePath);
  });
  const link = (from, target) => from.links.push(linkTo(from, target, basenameCount, target.isIndex ? 'mdlink' : chooseStyle()));

  for (const note of linkable) {
    const folder = folderOf(note.path);
    if (note.isIndex) {
      // An index links its own folder's notes and the indexes one level down.
      for (const other of linkable) {
        const otherFolder = folderOf(other.path);
        const isChildNote = otherFolder === folder && other !== note;
        const isChildIndex = other.isIndex && folderOf(otherFolder) === folder && otherFolder !== folder && otherFolder !== '';
        if ((isChildNote && random() < 0.8) || isChildIndex) {
          link(note, other);
        }
      }
      continue;
    }
    const sameFolder = linkable.filter((other) => other !== note && !other.isIndex && folderOf(other.path) === folder);
    const sameGroup = linkable.filter((other) => other !== note && !other.isIndex && topFolderOf(other.path) === topFolderOf(note.path) && folderOf(other.path) !== folder);
    const elsewhere = linkable.filter((other) => !other.isIndex && topFolderOf(other.path) !== topFolderOf(note.path));
    const linkCount = 1 + Math.floor(random() * 4);
    for (let added = 0; added < linkCount; added++) {
      const roll = random();
      if (roll < 0.22) {
        link(note, pick(popular));
      } else if (roll < 0.62 && sameFolder.length > 0) {
        link(note, pick(sameFolder));
      } else if (roll < 0.85 && sameGroup.length > 0) {
        link(note, pick(sameGroup));
      } else {
        link(note, pick(elsewhere));
      }
    }
  }

  const ordinary = linkable.filter((note) => !note.isIndex);
  DEAD_TARGETS.forEach((target) => pick(ordinary).links.push(target));
  AMBIGUOUS_TARGETS.forEach((target) => pick(ordinary).links.push(target));
  return unlinked;
}

function markdownOf(note) {
  const frontmatter = ['---', `title: ${note.title}`];
  if (note.description) {
    frontmatter.push(`description: ${note.description}`);
  }
  frontmatter.push('---', '');
  const body = [`# ${note.title}`, ''];
  if (note.links.length > 0) {
    body.push('See also:', '', ...note.links.map((text) => `- ${text}`), '');
  }
  return [...frontmatter, ...body].join('\n');
}

// ---------- recency and watcher activity (ages, made absolute in the page) ----------

// Age in milliseconds per note: a handful changed in the last minutes, more in the last day and week.
function noteAges(notes, unlinked) {
  const hot = notes.filter((note) => HOT_FOLDERS.includes(folderOf(note.path)) && !note.isIndex);
  const recentAges = [12 * SECOND, 25 * SECOND, 70 * SECOND, 100 * SECOND, 4 * MINUTE, 6 * MINUTE, 9 * MINUTE];
  const ages = new Map();
  hot.slice(0, recentAges.length).forEach((note, position) => ages.set(note.path, recentAges[position]));
  for (const note of notes) {
    if (ages.has(note.path)) {
      continue;
    }
    const roll = random();
    const boost = HOT_FOLDERS.includes(folderOf(note.path)) ? 0.25 : 0;
    if (roll < 0.08 + boost) {
      ages.set(note.path, 20 * MINUTE + random() * 20 * HOUR);
    } else if (roll < 0.22 + boost) {
      ages.set(note.path, DAY + random() * 6 * DAY);
    } else {
      // older notes: unlinked ones tend to be the stale ones
      const spread = unlinked.has(note.path) ? 300 : 120;
      ages.set(note.path, 8 * DAY + random() * spread * DAY);
    }
  }
  return ages;
}

// Watcher log and scan durations, newest last, each with an age instead of a time stamp.
function activityWithAges(notes, ages) {
  const recent = notes.filter((note) => ages.get(note.path) < 10 * MINUTE).sort((a, b) => ages.get(b.path) - ages.get(a.path));
  const events = recent.map((note, position) => ({
    seq: position + 1,
    age: ages.get(note.path),
    path: note.path,
    kind: position === 2 ? 'created' : 'changed',
    ms: 2 + Math.round(random() * 60) / 10,
    linkDelta: [0, 1, 0, -1, 2, 0, 1][position % 7],
    notes: 1,
  }));
  const durations = [{ kind: 'full', ms: 148, age: 3 * HOUR }, { kind: 'full', ms: 131, age: 25 * MINUTE }, ...events.map((event) => ({ kind: 'change', ms: event.ms, age: event.age }))];
  return { events, durations };
}

// ---------- payload ----------

async function buildPayload() {
  const notes = listNotes();
  const unlinked = addLinks(notes);
  const settings = normalizeSettings({});
  const parsed = notes.map((note) => parseNote({ path: note.path, bytes: Buffer.from(markdownOf(note), 'utf8') }, settings));
  const graph = buildGraph({ rootName: FOLDER_NAME, notes: parsed, settings, complete: true });
  const { issues } = await computeIssues(graph, settings);
  const layout = await computeLayout(graph);

  const ages = noteAges(notes, unlinked);
  const activity = activityWithAges(notes, ages);
  const view = {
    graph,
    issues,
    rules: settings.rules,
    modified: new Map(), // filled in the page: load time minus age
    maxFiles: settings.maxFiles,
    name: FOLDER_NAME,
    activity: {
      durations: activity.durations.map(({ kind, ms }) => ({ kind, ms, at: null })),
      events: activity.events.map(({ seq, path: notePath, kind, ms, linkDelta, notes: count }) => ({ seq, at: null, path: notePath, kind, ms, linkDelta, notes: count })),
    },
  };
  const payload = buildGraphPayload({ folderKey: FOLDER_KEY, folderCount: 1, view, layout });
  const ageTable = {
    notes: payload.notes.map((note) => ages.get(note.path)),
    durations: activity.durations.map((row) => row.age),
    events: activity.events.map((row) => row.age),
  };
  return { payload, ageTable, summary: { notes: graph.notes.length, edges: graph.edges.length, unlinked: unlinked.size, issues: issues.length } };
}

// ---------- page ----------

const PREVIEW_CSS = `
:root {
  --vscode-font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, Ubuntu, sans-serif;
  --vscode-font-size: 13px;
  --vscode-editor-font-family: Menlo, Consolas, "DejaVu Sans Mono", monospace;
  --preview-bar-height: 26px;
}
#previewBar {
  height: var(--preview-bar-height);
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 0 10px;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  font-size: 12px;
  color: var(--cm-muted);
  background: var(--cm-surface);
  border-bottom: 1px solid var(--cm-border);
}
#previewBar strong { color: var(--cm-fg); font-weight: 600; }
#app { height: calc(100% - var(--preview-bar-height)); }
#previewToast {
  position: fixed;
  left: 50%;
  top: 44px;
  z-index: 10;
  transform: translateX(-50%);
  padding: 5px 12px;
  border: 1px solid var(--cm-focus);
  background: var(--cm-surface);
  color: var(--cm-fg);
  pointer-events: none;
}
`;

// The project logo, inlined as a data URI so the page stays self-contained (favicon and the bar).
const LOGO_URI = 'data:image/svg+xml;base64,' + fs.readFileSync(path.join(__dirname, 'logo.svg')).toString('base64');

const PREVIEW_BAR = `<div id="previewBar"><img src="${LOGO_URI}" alt="" width="18" height="18"><strong>Context Map</strong><span>Static preview of the graph view on synthetic data (a fictional team handbook). Scroll to zoom, drag to pan, click a note, try the tiles.</span></div>
<div id="previewToast" role="status" hidden></div>`;

// Stands in for the extension host: answers 'ready' with the graph, turns ages into times at page load.
function hostStubScript(payload, ageTable) {
  return `(function () {
  const payload = ${JSON.stringify(payload)};
  const ages = ${JSON.stringify(ageTable)};
  const loadedAt = Date.now();
  payload.notes.forEach((note, index) => { note.modified = loadedAt - ages.notes[index]; });
  payload.activity.durations.forEach((row, index) => { row.at = loadedAt - ages.durations[index]; });
  payload.activity.events.forEach((row, index) => { row.at = loadedAt - ages.events[index]; });

  let toastTimer = null;
  function toast(text) {
    const box = document.getElementById('previewToast');
    box.textContent = text;
    box.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { box.hidden = true; }, 1800);
  }

  function send(message) {
    window.dispatchEvent(new MessageEvent('message', { data: message }));
  }

  let savedState = null;
  window.acquireVsCodeApi = function () {
    return {
      getState: () => savedState,
      setState: (value) => { savedState = value; },
      postMessage(message) {
        if (message && message.type === 'ready') {
          setTimeout(() => {
            send({ type: 'status', scanning: false, message: null });
            send({ type: 'graph', graph: payload });
          }, 0);
        } else if (message && message.type === 'openFile') {
          toast('In VS Code this opens ' + message.path);
        }
      },
    };
  };
})();`;
}

function inlineScript(source) {
  return `<script>\n${source.replace(/<\/script/gi, '<\\/script')}\n</script>`;
}

function readMedia(name) {
  return fs.readFileSync(path.join(REPO_ROOT, 'media', name), 'utf8');
}

function buildPage(payload, ageTable) {
  const placeholders = { styleUri: 'STYLE_URI', recencyUri: 'RECENCY_URI', scriptUri: 'SCRIPT_URI' };
  let html = buildHtml({ nonce: 'NONCE', cspSource: 'CSP_SOURCE', ...placeholders });
  const csp = "default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'";
  const replacements = [
    [/<meta http-equiv="Content-Security-Policy" content="[^"]*">/, `<meta http-equiv="Content-Security-Policy" content="${csp}">`],
    [/<title>[^<]*<\/title>/, `<title>Context Map preview</title>\n<link rel="icon" type="image/svg+xml" href="${LOGO_URI}">`],
    [/<link rel="stylesheet" href="STYLE_URI">/, `<style>\n${readMedia('graph.css')}\n${PREVIEW_CSS}</style>`],
    [/<body>/, `<body class="vscode-dark">\n${PREVIEW_BAR}`],
    [/<script nonce="NONCE" src="RECENCY_URI"><\/script>/, `${inlineScript(readMedia('recency.js'))}\n${inlineScript(hostStubScript(payload, ageTable))}`],
    [/<script nonce="NONCE" src="SCRIPT_URI"><\/script>/, inlineScript(readMedia('graph.js'))],
  ];
  for (const [pattern, replacement] of replacements) {
    if (!pattern.test(html)) {
      throw new Error(`buildHtml() output changed; pattern not found: ${pattern}`);
    }
    html = html.replace(pattern, () => replacement);
  }
  return html;
}

async function main() {
  const { payload, ageTable, summary } = await buildPayload();
  fs.writeFileSync(OUTPUT_FILE, buildPage(payload, ageTable));
  console.log(`Wrote ${path.relative(REPO_ROOT, OUTPUT_FILE)}: ${summary.notes} notes, ${summary.edges} links, ${summary.unlinked} unlinked, ${summary.issues} issues`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
