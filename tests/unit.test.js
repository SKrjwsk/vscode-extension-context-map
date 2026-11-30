'use strict';
// Unit tests for lib/: plain Node, node:assert, in-memory FileSource, synthetic fixtures only.
// Usage: node unit.test.js <repo dir> <temp dir>
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(process.argv[2] || path.join(__dirname, '..'));
const tempDir = process.argv[3] || require('node:os').tmpdir();
const lib = (name) => require(path.join(root, 'lib', name));

const { compileGlob, createMatcher } = lib('glob.js');
const { createMemoryFileSource, createNodeFileSource } = lib('file-source.js');
const { scanFolder, YIELD_EVERY } = lib('scan.js');
const { parseNote } = lib('parse.js');
const { buildGraph } = lib('graph.js');
const { computeIssues } = lib('rules.js');
const { normalizeSettings, DEFAULT_SETTINGS } = lib('settings.js');
const { computeLayout } = lib('layout.js');
const { createTimeSlice } = lib('time-slice.js');
const stats = lib('stats.js');
const recency = require(path.join(root, 'media', 'recency.js'));
const { isRuleActive, RULE_NAMES } = lib('rules.js');

// ---------- tiny runner ----------

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

async function runAll() {
  let failed = 0;
  for (const { name, fn } of tests) {
    try {
      await fn();
      console.log(`ok - ${name}`);
    } catch (error) {
      failed++;
      console.log(`FAIL - ${name}\n${error.stack}`);
    }
  }
  console.log(`\n${tests.length - failed}/${tests.length} tests passed`);
  process.exit(failed === 0 ? 0 : 1);
}

// ---------- helpers ----------

const bytes = (text) => new TextEncoder().encode(text);
const plain = (object) => ({ ...object });
const settingsOf = (overrides = {}) => normalizeSettings(overrides);

function parse(text, overrides = {}, notePath = 'docs/note.md') {
  const entry = { path: notePath, bytes: typeof text === 'string' ? bytes(text) : text, warning: null };
  return parseNote(entry, settingsOf(overrides));
}

const linksOf = (text) => parse(text).links.map((link) => `${link.type}:${link.target}@${link.line}`);

async function load(files, overrides = {}, memoryOptions = {}, runtime = {}) {
  const source = createMemoryFileSource(files, memoryOptions);
  const settings = settingsOf(overrides);
  const scan = await scanFolder(source, settings, runtime);
  const notes = scan.entries.map((entry) => parseNote(entry, settings));
  const graph = buildGraph({ rootName: 'workspace', notes, settings, complete: scan.complete });
  const { issues, truncated } = await computeIssues(graph, settings);
  return { source, scan, graph, issues, truncated };
}

// Runs `work()` and returns the longest time the event loop could not fire a 1 ms timer, and the total.
async function measureBlocking(work) {
  const started = Date.now();
  let longest = 0;
  let last = started;
  const timer = setInterval(() => {
    const now = Date.now();
    longest = Math.max(longest, now - last);
    last = now;
  }, 1);
  try {
    await work();
  } finally {
    clearInterval(timer);
  }
  return { longest: Math.max(longest, Date.now() - last), total: Date.now() - started };
}

// A yield function that really gives the event loop a turn and counts how often the code asked for one.
// The count is the load-independent proof that long work is sliced; time is only a coarse second check.
function countingYield() {
  const counter = {
    count: 0,
    yieldFn: async () => {
      counter.count++;
      await new Promise((resolve) => setImmediate(resolve));
    },
  };
  return counter;
}

// The longest stretch may be at most a fraction of the whole run (the work was cut into several pieces),
// with a floor so that timer jitter on a slow machine does not decide a short run.
function assertSlicedByTime({ longest, total }, label) {
  const allowed = Math.max(total / 3, 250);
  assert.ok(longest <= allowed, `${label}: the event loop was blocked for ${longest} ms of ${total} ms in total`);
}

const edgeList = (graph) => graph.edges.map((e) => `${e.from}>${e.to}:${e.type}@${e.line}`);
const issuesOf = (result, rule) => result.issues.filter((issue) => issue.rule === rule);
const issuePaths = (result, rule) => issuesOf(result, rule).map((issue) => issue.path);

// ---------- globs ----------

test('glob: star, double star, question mark, braces', () => {
  const matches = (pattern, target) => compileGlob(pattern).test(target);
  assert.ok(matches('docs/*.md', 'docs/a.md'));
  assert.ok(!matches('docs/*.md', 'docs/x/a.md'));
  assert.ok(!matches('docs/*.md', 'a.md'));
  assert.ok(matches('**/*.md', 'a.md'));
  assert.ok(matches('**/*.md', 'a/b/c.md'));
  assert.ok(matches('docs/**/a.md', 'docs/a.md'));
  assert.ok(matches('docs/**/a.md', 'docs/x/y/a.md'));
  assert.ok(matches('a?.md', 'ab.md'));
  assert.ok(!matches('a?.md', 'a.md'));
  assert.ok(!matches('a?.md', 'a/.md'));
  assert.ok(matches('{a,b}.md', 'b.md'));
  assert.ok(matches('x/*.{md,markdown}', 'x/n.markdown'));
  assert.ok(matches('{a,{b,c}}.md', 'c.md'));
  assert.ok(!matches('{a,{b,c}}.md', 'd.md'));
});

test('glob: trailing /** matches the folder itself and everything below', () => {
  const glob = compileGlob('docs/archive/**');
  assert.ok(glob.test('docs/archive'));
  assert.ok(glob.test('docs/archive/a/b.md'));
  assert.ok(!glob.test('docs/archive2'));
});

test('glob: a pattern without slash matches a name at any depth, a leading slash anchors', () => {
  assert.ok(compileGlob('node_modules').test('a/b/node_modules'));
  assert.ok(compileGlob('*.md').test('deep/er/a.md'));
  assert.ok(!compileGlob('*.md').test('a.txt'));
  assert.ok(compileGlob('/docs').test('docs'));
  assert.ok(!compileGlob('/docs').test('x/docs'));
});

test('glob: case-insensitive and NFC-normalised', () => {
  assert.ok(compileGlob('README.MD').test('sub/readme.md'));
  assert.ok(compileGlob('café.md').test('café.md'));
});

test('glob: invalid patterns throw, matcher skips and reports each once', () => {
  assert.throws(() => compileGlob('{a'));
  assert.throws(() => compileGlob('a}'));
  assert.throws(() => compileGlob('  '));
  assert.throws(() => compileGlob('a\\'));
  const reports = [];
  const matches = createMatcher(['{bad', '*.md'], (message) => reports.push(message));
  assert.ok(matches('x.md'));
  assert.strictEqual(reports.length, 1);
  assert.match(reports[0], /\{bad/);
});

test('glob: a pattern with many stars matches in linear time (no catastrophic backtracking)', () => {
  const started = Date.now();
  assert.strictEqual(compileGlob('*a'.repeat(12) + 'b').test('a'.repeat(200) + '.md'), false);
  assert.strictEqual(compileGlob('**a'.repeat(12) + '/b').test('a/'.repeat(500) + 'c'), false);
  assert.strictEqual(compileGlob('*a'.repeat(12) + '*').test('a'.repeat(200)), true);
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 3000, `hostile globs took ${elapsed} ms`);
});

// ---------- settings ----------

test('settings: defaults, validation and reporting', () => {
  const defaults = normalizeSettings();
  assert.deepStrictEqual(defaults.exclude, ['node_modules', 'vendor', '.git', 'dist', 'build', 'out', '.venv', 'var', 'cache', '.cache', 'coverage', 'target', '__pycache__', '.next', '.nuxt', '.gradle', '.tox', '.mypy_cache', 'tmp']);
  assert.deepStrictEqual(defaults.orphanIgnore, ['CHANGELOG.md']);
  assert.strictEqual(defaults.pathLinks, true);
  assert.strictEqual(defaults.rules.orphan, false);
  assert.strictEqual(defaults.rules.deadLink, true);

  const reports = [];
  const custom = normalizeSettings(
    {
      groupDepth: 0,
      maxFiles: 'many',
      pathLinks: 'yes',
      include: ['{oops', '*.md'],
      requiredFields: [{ glob: 'a/*.md', fields: ['x'] }, { glob: 5 }, { glob: 'b', fields: [] }, 'junk'],
      rules: { orphan: true, deadLink: 'no' },
    },
    (message) => reports.push(message)
  );
  assert.strictEqual(custom.groupDepth, 1);
  assert.strictEqual(custom.maxFiles, 10000);
  assert.strictEqual(custom.pathLinks, true);
  assert.deepStrictEqual(custom.include, ['*.md']);
  assert.strictEqual(custom.requiredFields.length, 1);
  assert.strictEqual(custom.rules.orphan, true);
  assert.strictEqual(custom.rules.deadLink, true);
  assert.ok(reports.length >= 6);
});

// ---------- decoding ----------

test('decoding: BOM stripped, CRLF and CR become LF with correct line numbers', () => {
  const bom = new Uint8Array([0xef, 0xbb, 0xbf, ...bytes('---\r\ntitle: Bom\r\n---\r\n[[a]]\r\n')]);
  const note = parse(bom);
  assert.strictEqual(note.title, 'Bom');
  assert.deepStrictEqual(note.links.map((l) => l.line), [4]);
  assert.deepStrictEqual(linksOf('one\rtwo\r[[a]]'), ['wikilink:a@3']);
  assert.deepStrictEqual(linksOf('one\r\ntwo\r\n\r\n[[a]]'), ['wikilink:a@4']);
});

test('decoding: invalid UTF-8 and binary content give a warning and no parse', () => {
  const invalid = parse(new Uint8Array([0x5b, 0x5b, 0xff, 0xfe, 0x5d, 0x5d]));
  assert.deepStrictEqual(invalid.links, []);
  assert.strictEqual(invalid.warnings.length, 1);
  assert.match(invalid.warnings[0], /UTF-8/);
  assert.strictEqual(invalid.title, 'note');

  const binary = parse(new Uint8Array([0x41, 0x00, 0x42]));
  assert.strictEqual(binary.warnings.length, 1);
});

// ---------- frontmatter ----------

test('frontmatter: supported YAML subset', () => {
  const note = parse(
    [
      '---',
      'title: "Quoted: title"',
      'description: >',
      '  folded one',
      '  folded two',
      '',
      '  second paragraph',
      'summary: |',
      '  keep',
      '  lines',
      "single: 'it''s'",
      'status: draft # trailing comment',
      'tags: [a, "b, c", \'d\']',
      'authors:',
      '  - Ann',
      '  - "Bob"',
      'empty:',
      'repeat: one',
      'repeat: two',
      'Key: upper',
      'key: lower',
      'nested:',
      '  child: ignored',
      'url: http://example.com/x',
      'flow: {a: 1}',
      '---',
      '# Heading',
    ].join('\n')
  );
  assert.deepStrictEqual(plain(note.fields), {
    title: 'Quoted: title',
    description: 'folded one folded two\nsecond paragraph',
    summary: 'keep\nlines',
    single: "it's",
    status: 'draft',
    tags: ['a', 'b, c', 'd'],
    authors: ['Ann', 'Bob'],
    empty: '',
    repeat: 'two',
    Key: 'upper',
    key: 'lower',
    nested: '',
    url: 'http://example.com/x',
  });
  assert.strictEqual(note.title, 'Quoted: title');
  assert.strictEqual(note.description, 'folded one folded two\nsecond paragraph');
});

test('frontmatter: "..." terminates, unterminated block is a warning, links inside are not scanned', () => {
  const dots = parse('---\nstatus: ok\n[[in-front]]: x\n...\n[[body]]');
  assert.strictEqual(dots.fields.status, 'ok');
  assert.deepStrictEqual(dots.links.map((l) => `${l.target}@${l.line}`), ['body@5']);

  const open = parse('---\nstatus: ok\n[[body]]');
  assert.deepStrictEqual(plain(open.fields), {});
  assert.deepStrictEqual(open.warnings, ['Frontmatter is not terminated']);

  assert.deepStrictEqual(plain(parse('no frontmatter\n---\nstatus: x\n---').fields), {});
});

test('frontmatter: title precedence and description field', () => {
  assert.strictEqual(parse('---\ntitle: From field\n---\n# Heading').title, 'From field');
  assert.strictEqual(parse('text\n# The `code` Heading <!-- c -->\nmore').title, 'The `code` Heading');
  assert.strictEqual(parse('text only', {}, 'docs/my-file.md').title, 'my-file');
  assert.strictEqual(parse('```\n# not a heading\n```').title, 'note');
  const custom = parse('---\nsummary: Short\n---', { descriptionField: 'summary' });
  assert.strictEqual(custom.description, 'Short');
  assert.strictEqual(parse('---\ndescription: x\n---', { descriptionField: 'summary' }).description, '');
});

// ---------- link extraction ----------

test('links: every kind with line numbers', () => {
  const text = [
    '[[plain]]',
    'text [[folder/name|alias]] and [[target#heading]] and ![[embed]]',
    '[text](rel/path.md) [heading](other.md#part) [query](q.markdown?x=1)',
    '[spaces](<my note.md>) [encoded](my%20note.md) [paren](a(1).md)',
    'see `docs/guide.md` here',
  ].join('\n');
  assert.deepStrictEqual(linksOf(text), [
    'wikilink:plain@1',
    'wikilink:folder/name@2',
    'wikilink:target@2',
    'wikilink:embed@2',
    'mdlink:rel/path.md@3',
    'mdlink:other.md@3',
    'mdlink:q.markdown@3',
    'mdlink:my note.md@4',
    'mdlink:my note.md@4',
    'mdlink:a(1).md@4',
    'path:docs/guide.md@5',
  ]);
});

test('links: ignored forms', () => {
  const text = [
    '[[]] [[#heading]] [[picture.png]] [[data.json]] [[release 1.2]]',
    '[site](https://example.com/a.md) [mail](mailto:a@b.md) [anchor](#part) [img](pic.png)',
    '![image](diagram.md)',
    '[reference][ref]',
    '[ref]: other.md',
    '[no extension](folder/note) [text file](notes.txt)',
    '`not a path` `run foo.md --flag*` `*.md` `https://example.com/x.md`',
  ].join('\n');
  assert.deepStrictEqual(linksOf(text), ['wikilink:release 1.2@1']);
});

test('links: fenced code, inline code and HTML comments are skipped', () => {
  const text = [
    '```',
    '[[in-fence]] [x](in-fence.md)',
    '```',
    '~~~js',
    '[[in-tilde]]',
    '~~~',
    '````',
    '```',
    '[[in-nested]]',
    '```',
    '````',
    '`[[in-span]]` and ``[[in `double` span]]`` then [[visible-1]]',
    '<!-- [[in-comment]] --> [[visible-2]]',
    '<!--',
    '[[in-multiline-comment]]',
    '-->',
    '[[visible-3]] <!-- [[inline]] --> [[visible-4]]',
    '`unclosed [[visible-5]]',
    '\\`[[visible-6]]`',
  ].join('\n');
  const targets = parse(text).links.map((l) => l.target);
  assert.deepStrictEqual(targets, ['visible-1', 'visible-2', 'visible-3', 'visible-4', 'visible-5', 'visible-6']);
});

test('links: an unclosed fence hides the rest of the file, an unclosed comment too', () => {
  assert.deepStrictEqual(linksOf('[[a]]\n```\n[[b]]'), ['wikilink:a@1']);
  assert.deepStrictEqual(linksOf('[[a]]\n<!-- open\n[[b]]'), ['wikilink:a@1']);
});

test('links: nested brackets and image-wrapped links', () => {
  assert.deepStrictEqual(linksOf('[![alt](pic.png)](page.md)'), ['mdlink:page.md@1']);
  assert.deepStrictEqual(linksOf('[[a [[b]]'), ['wikilink:b@1']);
});

// ---------- scan ----------

test('scan: excludes apply before descending; defaults skip universal folders', async () => {
  const result = await load({
    'a.md': 'x',
    'node_modules/pkg/readme.md': 'x',
    'docs/b.md': 'x',
    'docs/.git/c.md': 'x',
    'docs/readme.txt': 'x',
    'build/out.md': 'x',
  });
  assert.deepStrictEqual(result.scan.entries.map((e) => e.path), ['a.md', 'docs/b.md']);
  assert.ok(!result.source.calls.listed.includes('node_modules'));
  assert.ok(!result.source.calls.listed.includes('docs/.git'));
  assert.ok(!result.source.calls.listed.includes('build'));
  assert.strictEqual(result.scan.complete, true);
});

test('scan: custom include and exclude globs', async () => {
  const files = { 'a.md': 'x', 'docs/b.md': 'x', 'docs/old/c.md': 'x', 'notes/d.markdown': 'x' };
  const result = await load(files, { include: ['docs/**/*.md'], exclude: ['docs/old'] });
  assert.deepStrictEqual(result.scan.entries.map((e) => e.path), ['docs/b.md']);
  const both = await load(files, { include: ['**/*.md', '**/*.markdown'], exclude: ['Docs/OLD/**'] });
  assert.deepStrictEqual(both.scan.entries.map((e) => e.path), ['a.md', 'docs/b.md', 'notes/d.markdown']);
});

test('scan: maxFiles stops the scan, marks it incomplete and keeps a deterministic partial result', async () => {
  const files = {};
  for (let i = 0; i < 10; i++) {
    files[`n${i}.md`] = 'x';
  }
  const partial = await load(files, { maxFiles: 4 });
  assert.deepStrictEqual(partial.scan.entries.map((e) => e.path), ['n0.md', 'n1.md', 'n2.md', 'n3.md']);
  assert.strictEqual(partial.scan.complete, false);
  assert.strictEqual(partial.graph.complete, false);

  const exact = await load(files, { maxFiles: 10 });
  assert.strictEqual(exact.scan.entries.length, 10);
  assert.strictEqual(exact.scan.complete, true);
});

test('scan: symlinked files and folders are not followed or listed', async () => {
  const result = await load(
    { 'a.md': 'x', 'real/b.md': 'x', 'linked-file.md': 'x', 'linked-dir/c.md': 'x' },
    {},
    { symlinks: ['linked-file.md', 'linked-dir'] }
  );
  assert.deepStrictEqual(result.scan.entries.map((e) => e.path), ['a.md', 'real/b.md']);
  assert.ok(!result.source.calls.listed.includes('linked-dir'));
  assert.ok(!result.source.calls.read.includes('linked-file.md'));
});

test('scan: files over maxFileSizeKb are notes without parsing and are not read', async () => {
  const big = '[[target]]\n' + 'x'.repeat(2048);
  const result = await load({ 'big.md': big, 'small.md': '[[big]]' }, { maxFileSizeKb: 1 });
  assert.ok(!result.source.calls.read.includes('big.md'));
  const bigNote = result.graph.notes.find((n) => n.path === 'big.md');
  assert.match(bigNote.warnings[0], /larger than 1 KB/);
  assert.strictEqual(result.graph.edges.length, 1);
  assert.strictEqual(result.graph.dead.length, 0);
  assert.strictEqual(issuesOf(result, 'fileWarning').length, 1);
});

test('scan: unreadable files and folders become warnings, not crashes', async () => {
  const result = await load(
    { 'a.md': 'x', 'ok.md': 'x', 'locked/b.md': 'x' },
    {},
    { unreadable: ['a.md'], unlistable: ['locked'] }
  );
  assert.deepStrictEqual(result.scan.entries.map((e) => e.path), ['a.md', 'ok.md']);
  assert.match(result.graph.notes[0].warnings[0], /Cannot read file/);
  assert.strictEqual(result.scan.folderErrors.length, 1);
  assert.strictEqual(result.scan.folderErrors[0].path, 'locked');
});

test('scan: reads at most 4 files at a time and yields after every 50 files', async () => {
  const files = {};
  for (let i = 0; i < 130; i++) {
    files[`n${String(i).padStart(3, '0')}.md`] = 'x';
  }
  let yields = 0;
  const result = await load(files, {}, {}, { yieldFn: async () => { yields++; } });
  assert.strictEqual(result.scan.entries.length, 130);
  assert.ok(result.source.calls.maxConcurrentReads <= 4);
  assert.ok(result.source.calls.maxConcurrentReads >= 2, 'reads run concurrently');
  assert.ok(yields >= 4, `expected several yields, got ${yields}`);
});

test('scan: default excludes cover generated folders at any depth', async () => {
  const generated = ['var', 'cache', '.cache', 'coverage', 'target', '__pycache__', '.next', '.nuxt', '.gradle', '.tox', '.mypy_cache', 'tmp'];
  const files = { 'keep.md': 'x', 'docs/keep.md': 'x' };
  for (const name of generated) {
    files[`${name}/a.md`] = 'x';
    files[`docs/deep/${name}/b.md`] = 'x';
  }
  const result = await load(files);
  assert.deepStrictEqual(result.scan.entries.map((e) => e.path), ['keep.md', 'docs/keep.md']);
  for (const name of generated) {
    assert.ok(!result.source.calls.listed.includes(name), `${name} was entered`);
    assert.ok(!result.source.calls.listed.includes(`docs/deep/${name}`), `docs/deep/${name} was entered`);
  }
});

test('scan: a large tree without notes is walked completely, yielding often', async () => {
  const FOLDERS = 1500;
  const FILES_PER_FOLDER = 40;
  const NOTES = 20;
  const folder = fs.mkdtempSync(path.join(tempDir, 'big-tree-'));
  for (let i = 0; i < FOLDERS; i++) {
    const directory = path.join(folder, `group${i % 30}`, `part${i}`);
    fs.mkdirSync(directory, { recursive: true });
    for (let j = 0; j < FILES_PER_FOLDER; j++) {
      fs.writeFileSync(path.join(directory, `item${j}.dat`), '');
    }
  }
  for (let i = 0; i < NOTES; i++) {
    fs.writeFileSync(path.join(folder, 'group1', 'part1', `note${String(i).padStart(2, '0')}.md`), '# note');
  }

  let yields = 0;
  const started = Date.now();
  const result = await scanFolder(createNodeFileSource(folder), { exclude: [] }, { yieldFn: async () => { yields++; } });
  console.log(`  big tree: ${FOLDERS * FILES_PER_FOLDER} files, ${yields} yields, ${Date.now() - started} ms`);

  assert.strictEqual(result.entries.length, NOTES);
  assert.strictEqual(result.complete, true);
  assert.deepStrictEqual(result.folderErrors, []);
  // Every YIELD_EVERY entries the walk gives the event loop a turn, so no stretch is long.
  const walkedEntries = FOLDERS * FILES_PER_FOLDER;
  assert.ok(yields >= Math.floor(walkedEntries / YIELD_EVERY), `expected at least ${walkedEntries / YIELD_EVERY} yields, got ${yields}`);
});

test('scan: cancellation stops early', async () => {
  const files = {};
  for (let i = 0; i < 200; i++) {
    files[`n${i}.md`] = 'x';
  }
  const signal = { aborted: false };
  const result = await load(files, {}, {}, { signal, yieldFn: async () => { signal.aborted = true; } });
  assert.strictEqual(result.scan.cancelled, true);
  assert.strictEqual(result.scan.complete, false);
  assert.ok(result.source.calls.read.length < 200);
});

test('scan: Node fs adapter lists, stats and reads; symlinks are reported, not followed', async () => {
  const folder = fs.mkdtempSync(path.join(tempDir, 'fs-source-'));
  fs.mkdirSync(path.join(folder, 'docs'));
  fs.writeFileSync(path.join(folder, 'docs', 'a.md'), '[[b]]');
  fs.writeFileSync(path.join(folder, 'b.md'), '# B');
  let symlinkCreated = true;
  try {
    fs.symlinkSync(path.join(folder, 'docs'), path.join(folder, 'link'));
  } catch (error) {
    symlinkCreated = false;
  }
  const source = createNodeFileSource(folder);
  const result = await scanFolder(source, settingsOf());
  assert.deepStrictEqual(result.entries.map((e) => e.path), ['b.md', 'docs/a.md']);
  assert.strictEqual(result.entries[1].size, 5);
  if (symlinkCreated) {
    const root = await source.listDir('');
    assert.strictEqual(root.find((e) => e.name === 'link').type, 'symlink');
  }
});

// ---------- resolution ----------

const RESOLUTION_FILES = {
  'docs/alpha.md': '# Alpha',
  'docs/beta.md': '# Beta',
  'guides/alpha.md': '# Alpha guide',
  'notes/Gamma.md': '# Gamma',
  'notes/sub/delta.markdown': '# Delta',
  'café.md': '# Cafe NFD',
};

async function loadWithSource(sourceText, extra = {}, overrides = {}) {
  return load({ ...RESOLUTION_FILES, 'docs/source.md': sourceText, ...extra }, overrides);
}

test('resolution: wikilink by name, folder/name, optional extension, alias, heading, embed', async () => {
  const result = await loadWithSource(
    '[[beta]] [[notes/Gamma]] [[gamma.md]] [[beta|Alias]] [[beta#Intro]] ![[beta]] [[delta]] [[sub/delta.markdown]]'
  );
  assert.deepStrictEqual(
    edgeList(result.graph).filter((e) => e.startsWith('docs/source.md')),
    [
      'docs/source.md>docs/beta.md:wikilink@1',
      'docs/source.md>notes/Gamma.md:wikilink@1',
      'docs/source.md>notes/Gamma.md:wikilink@1',
      'docs/source.md>docs/beta.md:wikilink@1',
      'docs/source.md>docs/beta.md:wikilink@1',
      'docs/source.md>docs/beta.md:wikilink@1',
      'docs/source.md>notes/sub/delta.markdown:wikilink@1',
      'docs/source.md>notes/sub/delta.markdown:wikilink@1',
    ]
  );
  assert.strictEqual(result.graph.dead.length, 0);
});

test('resolution: ambiguous wikilink creates no edge; folder/name disambiguates; relative form works', async () => {
  const result = await loadWithSource('[[alpha]]\n[[guides/alpha]]\n[[./alpha]]\n[[../guides/alpha]]');
  assert.deepStrictEqual(result.graph.ambiguous, [
    { from: 'docs/source.md', target: 'alpha', candidates: ['docs/alpha.md', 'guides/alpha.md'], line: 1 },
  ]);
  assert.deepStrictEqual(
    edgeList(result.graph).filter((e) => e.startsWith('docs/source.md')),
    [
      'docs/source.md>guides/alpha.md:wikilink@2',
      'docs/source.md>docs/alpha.md:wikilink@3',
      'docs/source.md>guides/alpha.md:wikilink@4',
    ]
  );
});

test('resolution: wikilink is case-insensitive and NFC-insensitive', async () => {
  const result = await loadWithSource('[[GAMMA]] [[café]] [[NOTES/gamma]]');
  assert.strictEqual(result.graph.edges.filter((e) => e.from === 'docs/source.md').length, 3);
  assert.strictEqual(result.graph.dead.length, 0);
});

test('resolution: dead wikilink, relative target above root', async () => {
  const result = await loadWithSource('[[missing]] [[../../up]] [[./nope]]');
  assert.deepStrictEqual(result.graph.dead.map((d) => d.target), ['missing', '../../up', './nope']);
});

test('resolution: Markdown links relative, root-based and with Windows separators', async () => {
  const result = await loadWithSource(
    '[a](alpha.md) [b](../guides/alpha.md) [c](/notes/Gamma.md) [d](..\\guides\\alpha.md) [e](./beta.md#x)'
  );
  assert.deepStrictEqual(
    edgeList(result.graph).filter((e) => e.startsWith('docs/source.md')),
    [
      'docs/source.md>docs/alpha.md:mdlink@1',
      'docs/source.md>guides/alpha.md:mdlink@1',
      'docs/source.md>notes/Gamma.md:mdlink@1',
      'docs/source.md>guides/alpha.md:mdlink@1',
      'docs/source.md>docs/beta.md:mdlink@1',
    ]
  );
});

test('resolution: Markdown link needs the exact path; a case or NFD lookalike is dead with a hint', async () => {
  const result = await loadWithSource('[a](Alpha.md) [b](../notes/gamma.md) [c](../café.md) [d](nothing.md)');
  assert.strictEqual(result.graph.edges.filter((e) => e.from === 'docs/source.md').length, 0);
  const dead = result.graph.dead;
  assert.deepStrictEqual(dead.map((d) => d.caseMismatch), ['docs/alpha.md', 'notes/Gamma.md', 'café.md', undefined]);
  assert.match(issuesOf(result, 'deadLink')[0].message, /differs only in case or Unicode normalisation/);
});

test('resolution: Markdown link above the root is dead', async () => {
  const result = await load({ 'a.md': '[x](../../b.md) [y](../b.md)', 'b.md': '' });
  assert.deepStrictEqual(result.graph.dead.map((d) => d.target), ['../../b.md', '../b.md']);
});

test('resolution: path in backticks is an edge only for an existing note, never an issue', async () => {
  const result = await loadWithSource('`docs/beta.md` `beta.md` `/notes/Gamma.md` `missing/file.md`');
  assert.deepStrictEqual(
    edgeList(result.graph).filter((e) => e.startsWith('docs/source.md')),
    [
      'docs/source.md>docs/beta.md:path@1',
      'docs/source.md>docs/beta.md:path@1',
      'docs/source.md>notes/Gamma.md:path@1',
    ]
  );
  assert.strictEqual(result.graph.dead.length, 0);
  assert.strictEqual(issuesOf(result, 'deadLink').length, 0);
});

test('resolution: contextMap.pathLinks=false removes path edges only', async () => {
  const result = await loadWithSource('`docs/beta.md` [[beta]]', {}, { pathLinks: false });
  assert.deepStrictEqual(
    edgeList(result.graph).filter((e) => e.startsWith('docs/source.md')),
    ['docs/source.md>docs/beta.md:wikilink@1']
  );
});

test('graph: degrees count distinct other notes and ignore self-links', async () => {
  const result = await load({
    'a.md': '[[b]] [[b]] [x](b.md) [[a]] [[c]]',
    'b.md': '[[a]]',
    'c.md': '',
  });
  const { inDegree, outDegree } = result.graph;
  assert.deepStrictEqual([...outDegree], [['a.md', 2], ['b.md', 1], ['c.md', 0]]);
  assert.deepStrictEqual([...inDegree], [['a.md', 1], ['b.md', 1], ['c.md', 1]]);
  assert.strictEqual(result.graph.edges.length, 6);
});

test('graph: notes sorted by path, fields carried, index notes flagged', async () => {
  const result = await load({
    'z.md': '---\ntitle: Zed\n---',
    'docs/README.md': '# Docs',
    'docs/INDEX.MD': '',
    'a/b/index.md': '',
  });
  assert.deepStrictEqual(result.graph.notes.map((n) => n.path), ['a/b/index.md', 'docs/INDEX.MD', 'docs/README.md', 'z.md']);
  assert.deepStrictEqual(result.graph.notes.map((n) => n.isIndex), [true, true, true, false]);
  assert.strictEqual(result.graph.notes[3].title, 'Zed');
  assert.strictEqual(result.graph.notes[1].folder, 'docs');
});

// ---------- groups ----------

test('groups: depth 1, depth 2 and the root group', async () => {
  const files = { 'top.md': '', 'docs/a.md': '', 'docs/api/b.md': '', 'docs/api/v1/c.md': '', 'guides/d.md': '' };
  const summary = (graph) => graph.groups.map((g) => `${g.id || '(root)'}[${g.label}]=${g.notes.join(',')}`);

  const depthOne = (await load(files)).graph;
  assert.deepStrictEqual(summary(depthOne), [
    '(root)[workspace]=top.md',
    'docs[docs]=docs/a.md,docs/api/b.md,docs/api/v1/c.md',
    'guides[guides]=guides/d.md',
  ]);

  const depthTwo = (await load(files, { groupDepth: 2 })).graph;
  assert.deepStrictEqual(summary(depthTwo), [
    '(root)[workspace]=top.md',
    'docs[docs]=docs/a.md',
    'docs/api[docs/api]=docs/api/b.md,docs/api/v1/c.md',
    'guides[guides]=guides/d.md',
  ]);
  assert.strictEqual(depthTwo.notes.find((n) => n.path === 'docs/api/v1/c.md').group, 'docs/api');
});

// ---------- rules ----------

test('rules: deadLink (error) and ambiguousWikilink (warning) are on by default', async () => {
  const result = await load({
    'a.md': '[[nope]]\n[[twin]]',
    'x/twin.md': '',
    'y/twin.md': '',
  });
  assert.deepStrictEqual(
    result.issues.map((i) => `${i.rule}:${i.severity}:${i.path}:${i.line}`),
    ['deadLink:error:a.md:1', 'ambiguousWikilink:warning:a.md:2']
  );
  assert.match(result.issues[1].message, /x\/twin\.md, y\/twin\.md/);
  const off = await load({ 'a.md': '[[nope]]' }, { rules: { deadLink: false } });
  assert.strictEqual(off.issues.length, 0);
});

test('rules: fileWarning (information) covers unreadable, not UTF-8, too large, unterminated frontmatter', async () => {
  const result = await load(
    {
      'unreadable.md': 'x',
      'binary.md': new Uint8Array([0xff, 0xfe]),
      'big.md': 'x'.repeat(3000),
      'open.md': '---\ntitle: x\n',
    },
    { maxFileSizeKb: 2 },
    { unreadable: ['unreadable.md'] }
  );
  const warnings = issuesOf(result, 'fileWarning');
  assert.deepStrictEqual(warnings.map((w) => w.path), ['big.md', 'binary.md', 'open.md', 'unreadable.md']);
  assert.ok(warnings.every((w) => w.severity === 'information' && w.line === 1));
  const off = await load({ 'open.md': '---\n' }, { rules: { fileWarning: false } });
  assert.strictEqual(off.issues.length, 0);
});

test('rules: missingDescription is off by default, honours descriptionField, empty counts as missing', async () => {
  const files = {
    'a.md': '---\ndescription: Hello\n---',
    'b.md': '---\ndescription:\n---',
    'c.md': '# none',
    'd.md': '---\nsummary: Other\n---',
  };
  assert.strictEqual((await load(files)).issues.length, 0);
  const on = await load(files, { rules: { missingDescription: true } });
  assert.deepStrictEqual(issuePaths(on, 'missingDescription'), ['b.md', 'c.md', 'd.md']);
  assert.strictEqual(issuesOf(on, 'missingDescription')[0].severity, 'warning');
  const custom = await load(files, { rules: { missingDescription: true }, descriptionField: 'summary' });
  assert.deepStrictEqual(issuePaths(custom, 'missingDescription'), ['a.md', 'b.md', 'c.md']);
});

test('rules: orphan is off by default; skips index notes, orphanIgnore and self-links', async () => {
  const files = {
    'README.md': '',
    'CHANGELOG.md': '',
    'a.md': '[[b]]',
    'b.md': '',
    'lonely.md': '[[lonely]]',
    'docs/index.md': '',
    'docs/draft.md': '',
  };
  assert.strictEqual(issuesOf(await load(files), 'orphan').length, 0);
  const on = await load(files, { rules: { orphan: true } });
  assert.deepStrictEqual(issuePaths(on, 'orphan'), ['a.md', 'docs/draft.md', 'lonely.md']);
  assert.strictEqual(issuesOf(on, 'orphan')[0].severity, 'information');
  const ignoring = await load(files, { rules: { orphan: true }, orphanIgnore: ['docs/*.md', 'lonely.md'] });
  assert.deepStrictEqual(issuePaths(ignoring, 'orphan'), ['CHANGELOG.md', 'a.md']);
});

test('rules: folderWithoutIndex uses indexFileNames, is off by default, root counts as a folder', async () => {
  const files = { 'top.md': '', 'with/README.md': '', 'with/x.md': '', 'without/x.md': '', 'wrap/inner/INDEX.md': '' };
  assert.strictEqual(issuesOf(await load(files), 'folderWithoutIndex').length, 0);
  const on = await load(files, { rules: { folderWithoutIndex: true } });
  assert.deepStrictEqual(issuePaths(on, 'folderWithoutIndex'), ['', 'without']);
  assert.strictEqual(issuesOf(on, 'folderWithoutIndex')[0].severity, 'information');
  const custom = await load(files, { rules: { folderWithoutIndex: true }, indexFileNames: ['x.md'] });
  assert.deepStrictEqual(issuePaths(custom, 'folderWithoutIndex'), ['', 'wrap/inner']);
});

test('rules: requiredFields is on, empty by default, matches by glob, treats empty values as missing', async () => {
  const files = {
    'docs/decisions/one.md': '---\nstatus: accepted\ndate: 2026-01-01\n---',
    'docs/decisions/two.md': '---\nstatus:\ndate: 2026-01-01\n---',
    'docs/decisions/three.md': '---\nstatus: draft\ntags: []\n---',
    'docs/other.md': '# no fields',
  };
  assert.strictEqual((await load(files)).issues.length, 0);
  const requiredFields = [{ glob: 'docs/decisions/*.md', fields: ['status', 'date'] }];
  const result = await load(files, { requiredFields });
  assert.deepStrictEqual(
    issuesOf(result, 'requiredFields').map((i) => `${i.path}|${i.message}|${i.severity}`),
    [
      'docs/decisions/three.md|Missing required fields: date|warning',
      'docs/decisions/two.md|Missing required fields: status|warning',
    ]
  );
  const emptyList = await load(files, { requiredFields: [{ glob: 'docs/decisions/three.md', fields: ['tags'] }] });
  assert.strictEqual(issuesOf(emptyList, 'requiredFields').length, 1);
  const toggledOff = await load(files, { requiredFields, rules: { requiredFields: false } });
  assert.strictEqual(toggledOff.issues.length, 0);
});

test('rules: on an incomplete graph deadLink, ambiguousWikilink, orphan, folderWithoutIndex are suspended', async () => {
  const files = { 'a.md': '[[missing]] [[twin]]', 'x/twin.md': '', 'y/twin.md': '', 'z.md': '---\nstatus:\n---', 'zz.md': '' };
  const overrides = {
    rules: { orphan: true, folderWithoutIndex: true, missingDescription: true },
    requiredFields: [{ glob: 'z.md', fields: ['status'] }],
    maxFiles: 5,
  };
  const complete = await load(files, overrides);
  assert.strictEqual(complete.graph.complete, true);
  const completeRules = new Set(complete.issues.map((i) => i.rule));
  for (const rule of ['deadLink', 'ambiguousWikilink', 'orphan', 'folderWithoutIndex', 'missingDescription', 'requiredFields']) {
    assert.ok(completeRules.has(rule), `${rule} reported on a complete graph`);
  }

  const incomplete = await load(files, { ...overrides, maxFiles: 4 });
  assert.strictEqual(incomplete.graph.complete, false);
  const incompleteRules = new Set(incomplete.issues.map((i) => i.rule));
  assert.deepStrictEqual([...incompleteRules].sort(), ['missingDescription', 'requiredFields']);
});

test('rules: fileWarning is still reported on an incomplete graph', async () => {
  const result = await load({ 'a.md': '---\nx: 1\n', 'b.md': '', 'c.md': '' }, { maxFiles: 2 });
  assert.strictEqual(result.graph.complete, false);
  assert.deepStrictEqual(issuePaths(result, 'fileWarning'), ['a.md']);
});

// ---------- layout ----------

function syntheticLayoutGraph(groupCount, notesPerGroup) {
  let seed = 7;
  const random = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const notes = [];
  for (let g = 0; g < groupCount; g++) {
    for (let i = 0; i < notesPerGroup; i++) {
      notes.push({ path: `g${g}/n${i}.md`, group: `g${g}`, isIndex: i === 0 });
    }
  }
  const edges = [];
  for (let k = 0; k < notes.length * 1.5; k++) {
    const from = Math.floor(random() * notes.length);
    const sameGroup = random() < 0.9;
    const to = sameGroup ? Math.floor(from / notesPerGroup) * notesPerGroup + Math.floor(random() * notesPerGroup) : Math.floor(random() * notes.length);
    edges.push({ from: notes[from].path, to: notes[to].path });
  }
  return { notes, edges };
}

const allFinite = (layout) => [...layout.notes, ...layout.groups].every((p) => Number.isFinite(p.x) && Number.isFinite(p.y));

test('layout: the same graph and seed give the same positions, also when the listing order differs', async () => {
  const graph = syntheticLayoutGraph(4, 30);
  const first = await computeLayout(graph, { seed: 5 });
  const second = await computeLayout(graph, { seed: 5 });
  assert.deepStrictEqual(first.notes, second.notes);
  assert.deepStrictEqual(first.groups, second.groups);

  const reversed = { notes: [...graph.notes].reverse(), edges: [...graph.edges].reverse() };
  const third = await computeLayout(reversed, { seed: 5 });
  const positionByPath = (g, layout) => new Map(g.notes.map((note, i) => [note.path, layout.notes[i]]));
  assert.deepStrictEqual(positionByPath(reversed, third), positionByPath(graph, first));

  const otherSeed = await computeLayout(graph, { seed: 6 });
  assert.notDeepStrictEqual(otherSeed.notes, first.notes);
});

test('layout: no NaN, also with self-links, duplicate edges, unknown endpoints and identical start points', async () => {
  const notes = [{ path: 'a.md', group: '', isIndex: true }, { path: 'b.md', group: '', isIndex: false }];
  const edges = [
    { from: 'a.md', to: 'a.md' },
    { from: 'a.md', to: 'b.md' },
    { from: 'b.md', to: 'a.md' },
    { from: 'a.md', to: 'missing.md' },
  ];
  const layout = await computeLayout({ notes, edges }, { iterations: 200 });
  assert.ok(allFinite(layout));
  assert.strictEqual(layout.notes.length, 2);
});

test('layout: an empty graph and a single note', async () => {
  const empty = await computeLayout({ notes: [], edges: [] });
  assert.deepStrictEqual({ notes: empty.notes, groups: empty.groups }, { notes: [], groups: [] });

  const single = await computeLayout({ notes: [{ path: 'only.md', group: '', isIndex: false }], edges: [] });
  assert.strictEqual(single.notes.length, 1);
  assert.strictEqual(single.groups.length, 1);
  assert.ok(allFinite(single));
  assert.ok(Math.hypot(single.notes[0].x - single.groups[0].x, single.notes[0].y - single.groups[0].y) < 100, 'the note sits at its cluster node');
});

test('layout: groups form separate clusters around their cluster nodes', async () => {
  const graph = syntheticLayoutGraph(6, 60);
  const layout = await computeLayout(graph);
  const clusters = new Map();
  graph.notes.forEach((note, i) => clusters.set(note.group, [...(clusters.get(note.group) || []), layout.notes[i]]));
  const summaries = [...clusters].map(([id, points]) => {
    const cx = points.reduce((sum, p) => sum + p.x, 0) / points.length;
    const cy = points.reduce((sum, p) => sum + p.y, 0) / points.length;
    const meanRadius = points.reduce((sum, p) => sum + Math.hypot(p.x - cx, p.y - cy), 0) / points.length;
    return { id, cx, cy, meanRadius };
  });
  for (const a of summaries) {
    for (const b of summaries) {
      if (a !== b) {
        assert.ok(Math.hypot(a.cx - b.cx, a.cy - b.cy) > a.meanRadius + b.meanRadius, `${a.id} and ${b.id} overlap`);
      }
    }
  }
  for (const [id, points] of clusters) {
    const node = layout.groups.find((group) => group.id === id);
    const nearest = Math.min(...layout.groups.filter((g) => g.id !== id).map((g) => Math.hypot(g.x - node.x, g.y - node.y)));
    const mean = points.reduce((sum, p) => sum + Math.hypot(p.x - node.x, p.y - node.y), 0) / points.length;
    assert.ok(mean < nearest, `notes of ${id} stay nearer their own cluster node than the next one`);
  }
});

test('layout: a cancelled run resolves to null', async () => {
  const signal = { aborted: false };
  const pending = computeLayout(syntheticLayoutGraph(3, 50), { signal, chunkIterations: 1 });
  signal.aborted = true;
  assert.strictEqual(await pending, null);
});

for (const [groupCount, notesPerGroup] of [[20, 100], [11, 909], [11, 910]]) {
  const noteCount = groupCount * notesPerGroup;
  test(`layout: ${noteCount} notes finish quickly and in short chunks that yield`, async () => {
    const graph = syntheticLayoutGraph(groupCount, notesPerGroup);
    const started = Date.now();
    const layout = await computeLayout(graph);
    const elapsed = Date.now() - started;
    assert.ok(allFinite(layout));
    assert.strictEqual(layout.notes.length, noteCount);
    assert.ok(elapsed < 60000, `layout took ${elapsed} ms`);
    assert.ok(layout.stats.yields >= 2, 'the run yields to the event loop');
    // One chunk is a fraction of the run, so the run was cut into pieces whatever the machine speed.
    assert.ok(layout.stats.maxChunkMs <= Math.max(elapsed / 3, 250), `longest chunk ${layout.stats.maxChunkMs} ms of ${elapsed} ms`);
    console.log(`  (${noteCount} notes: ${elapsed} ms, ${layout.stats.yields} yields, longest chunk ${layout.stats.maxChunkMs} ms)`);
  });
}

// Two groups with sub-folders; in each sub-folder the first notes link to each other, the rest have no link.
// One root note links to a note in every group (a hub between groups).
function syntheticRingGraph() {
  const notes = [{ path: 'start.md', group: '', isIndex: false }];
  const edges = [];
  for (const group of ['area', 'zone']) {
    for (const sub of ['one', 'two', 'three']) {
      for (let i = 0; i < 40; i++) {
        notes.push({ path: `${group}/${sub}/note-${String(i).padStart(2, '0')}.md`, group, isIndex: false });
        if (i > 0 && i < 10) {
          edges.push({ from: `${group}/${sub}/note-${String(i).padStart(2, '0')}.md`, to: `${group}/${sub}/note-00.md` });
        }
      }
    }
    edges.push({ from: 'start.md', to: `${group}/one/note-00.md` });
  }
  return { notes, edges };
}

function distanceToGroup(layout, note, i) {
  const group = layout.groups.find((candidate) => candidate.id === note.group);
  return Math.hypot(layout.notes[i].x - group.x, layout.notes[i].y - group.y);
}

test('layout: linked notes form the core of a group disc, unlinked notes a ring around it', async () => {
  const graph = syntheticRingGraph();
  const layout = await computeLayout(graph);
  const linked = new Set(graph.edges.flatMap((edge) => [edge.from, edge.to]));
  graph.notes.forEach((note, i) => {
    const group = layout.groups.find((candidate) => candidate.id === note.group);
    const distance = distanceToGroup(layout, note, i);
    assert.ok(distance <= group.radius + 0.2, `${note.path} lies inside its disc`);
    if (linked.has(note.path)) {
      assert.ok(distance <= group.coreRadius + 0.2, `${note.path} (linked) lies in the core`);
    } else {
      assert.ok(distance > group.coreRadius, `${note.path} (unlinked) lies outside the core`);
    }
  });
});

test('layout: a note linked to every group stays in its own group disc', async () => {
  const graph = syntheticRingGraph();
  const layout = await computeLayout(graph);
  const hub = graph.notes.findIndex((note) => note.path === 'start.md');
  const own = layout.groups.find((group) => group.id === '');
  assert.ok(distanceToGroup(layout, graph.notes[hub], hub) <= own.radius, 'the hub between groups is not pulled into the space between them');
});

test('layout: the unlinked notes of a sub-folder fill one arc of the ring, in path order', async () => {
  const graph = syntheticRingGraph();
  const layout = await computeLayout(graph);
  const group = layout.groups.find((candidate) => candidate.id === 'area');
  const turnOf = (i) => (Math.atan2(layout.notes[i].y - group.y, layout.notes[i].x - group.x) + Math.PI / 2 + 4 * Math.PI) % (2 * Math.PI);
  const arcs = ['one', 'three', 'two'].map((sub) => { // path order
    const turns = graph.notes.map((note, i) => (note.path.startsWith(`area/${sub}/`) && Number(note.path.slice(-5, -3)) >= 10 ? turnOf(i) : null)).filter((turn) => turn !== null);
    return { sub, from: Math.min(...turns), to: Math.max(...turns) };
  });
  for (let k = 1; k < arcs.length; k++) {
    assert.ok(arcs[k - 1].to <= arcs[k].from + 1e-9, `${arcs[k - 1].sub} ends before ${arcs[k].sub} starts`);
  }
  const subgroups = layout.subgroups.filter((subgroup) => subgroup.group === 'area');
  assert.deepStrictEqual(subgroups.map((subgroup) => [subgroup.label, subgroup.count, subgroup.linked]), [['one', 40, 10], ['three', 40, 10], ['two', 40, 10]]);
  graph.notes.forEach((note, i) => {
    assert.strictEqual(layout.subgroups[layout.notes[i].subgroup].group, note.group);
  });
});

test('layout: group discs never overlap, also with many groups and many unlinked notes', async () => {
  const notes = [];
  const edges = [];
  for (let g = 0; g < 30; g++) {
    const size = 5 + ((g * 37) % 300);
    for (let i = 0; i < size; i++) {
      notes.push({ path: `g${g}/s${i % 4}/n${i}.md`, group: `g${g}`, isIndex: false });
      if (i % 2 === 1) {
        edges.push({ from: `g${g}/s${i % 4}/n${i}.md`, to: `g${(g * 7) % 30}/s0/n0.md` });
      }
    }
  }
  const layout = await computeLayout({ notes, edges });
  for (let a = 0; a < layout.groups.length; a++) {
    for (let b = a + 1; b < layout.groups.length; b++) {
      const first = layout.groups[a];
      const second = layout.groups[b];
      assert.ok(Math.hypot(first.x - second.x, first.y - second.y) >= first.radius + second.radius - 0.2, `${first.id} and ${second.id} overlap`);
    }
  }
});

test('layout: the sub-folder is the folder one level below the group folder', () => {
  const { subfolderOf } = lib('layout.js');
  assert.strictEqual(subfolderOf('docs/guides/setup/a.md', 'docs'), 'guides');
  assert.strictEqual(subfolderOf('docs/a.md', 'docs'), '');
  assert.strictEqual(subfolderOf('a.md', ''), '');
  assert.strictEqual(subfolderOf('team/docs/x/a.md', 'team/docs'), 'x');
});

// ---------- dominated groups ----------

// One group 'area': `inside` notes spread over the children of 'big', `direct` notes directly in 'big',
// `elsewhere` notes in each of the folders 'side-a' and 'side-b'.
function dominatedGroupNotes({ children = 4, inside = 400, direct = 20, elsewhere = 10, deeper = [] } = {}) {
  const paths = [];
  for (let i = 0; i < inside; i++) {
    paths.push(`area/${deeper.join('/')}${deeper.length ? '/' : ''}big/c${i % children}/n${i}.md`);
  }
  for (let i = 0; i < direct; i++) {
    paths.push(`area/${deeper.join('/')}${deeper.length ? '/' : ''}big/d${i}.md`);
  }
  for (const side of ['side-a', 'side-b']) {
    for (let i = 0; i < elsewhere; i++) {
      paths.push(`area/${side}/s${i}.md`);
    }
  }
  return { notes: paths.map((path) => ({ path, group: 'area', isIndex: false })), edges: [] };
}

const segmentsOfPaths = (graph) => graph.notes.map((note) => lib('layout.js').segmentsBelowGroup(note.path, 'area'));

test('dominant group: a folder with more than 60 % of a group of more than 200 notes is descended into', () => {
  const { dominantChain } = lib('layout.js');
  assert.deepStrictEqual(dominantChain(segmentsOfPaths(dominatedGroupNotes())), ['big']);
});

test('dominant group: the thresholds are exclusive (60 % exactly, 200 notes exactly)', () => {
  const { dominantChain } = lib('layout.js');
  const withShare = (dominant, others) => [
    ...Array.from({ length: dominant }, () => ['big']),
    ...Array.from({ length: others }, () => ['other']),
  ];
  assert.deepStrictEqual(dominantChain(withShare(300, 200)), [], '300 of 500 is exactly 60 %');
  assert.deepStrictEqual(dominantChain(withShare(301, 199)), ['big']);
  assert.deepStrictEqual(dominantChain(withShare(200, 0)), [], 'exactly 200 notes is still a small group');
  assert.deepStrictEqual(dominantChain(withShare(201, 0)), ['big']);
});

test('dominant group: the descent repeats while the rule holds, at most 4 folders deep', () => {
  const { dominantChain } = lib('layout.js');
  const nested = (names) => Array.from({ length: 300 }, (_, i) => [...names, `leaf${i % 3}`]);
  assert.deepStrictEqual(dominantChain(nested(['a', 'b'])), ['a', 'b']);
  assert.deepStrictEqual(dominantChain(nested(['a', 'b', 'c', 'd', 'e', 'f'])), ['a', 'b', 'c', 'd']);
  const split = [...nested(['a']), ...Array.from({ length: 100 }, () => ['a', 'other'])];
  assert.deepStrictEqual(dominantChain(split), ['a'], 'no folder below the first one holds more than 60 %');
});

test('dominant group: sub-clusters are the children of the dominant folder, labelled with the path prefix', async () => {
  const layout = await computeLayout(dominatedGroupNotes());
  const labels = layout.subgroups.map((subgroup) => [subgroup.label, subgroup.count]);
  assert.deepStrictEqual(labels, [['big', 20], ['big/c0', 100], ['big/c1', 100], ['big/c2', 100], ['big/c3', 100], ['side-a', 10], ['side-b', 10]]);
});

test('dominant group: notes directly in the dominant folder form one cluster named after that folder', () => {
  const { subclusterOf } = lib('layout.js');
  assert.deepStrictEqual(subclusterOf(['big'], ['big']), { id: 'big', label: 'big' });
  assert.deepStrictEqual(subclusterOf(['big', 'x', 'y'], ['big']), { id: 'big/x', label: 'big/x' });
  assert.deepStrictEqual(subclusterOf(['other', 'x'], ['big']), { id: 'other', label: 'other' });
  assert.deepStrictEqual(subclusterOf([], ['big']), { id: '', label: '' });
  assert.deepStrictEqual(subclusterOf(['big', 'mid'], ['big', 'mid']), { id: 'big/mid', label: 'mid' });
});

test('dominant group: a deeper chain puts the whole prefix into the labels', async () => {
  const layout = await computeLayout(dominatedGroupNotes({ deeper: ['top'] }));
  const labels = layout.subgroups.map((subgroup) => subgroup.label).sort();
  assert.deepStrictEqual(labels, ['big', 'side-a', 'side-b', 'top/big/c0', 'top/big/c1', 'top/big/c2', 'top/big/c3']);
});

test('dominant group: the layout is deterministic, also when the listing order differs', async () => {
  const graph = dominatedGroupNotes();
  const reversed = { notes: [...graph.notes].reverse(), edges: [] };
  const first = await computeLayout(graph);
  const second = await computeLayout(reversed);
  const positions = (g, layout) => new Map(g.notes.map((note, i) => [note.path, layout.notes[i]]));
  const a = positions(graph, first);
  const b = positions(reversed, second);
  for (const [path, position] of a) {
    assert.deepStrictEqual([position.x, position.y], [b.get(path).x, b.get(path).y], path);
  }
  assert.deepStrictEqual(first.subgroups, second.subgroups);
});

test('dominant group: balanced and small groups keep the first folder level', async () => {
  const balanced = dominatedGroupNotes({ inside: 100, direct: 0, elsewhere: 100 });
  const layout = await computeLayout(balanced);
  assert.deepStrictEqual(layout.subgroups.map((subgroup) => subgroup.label), ['big', 'side-a', 'side-b']);
  const small = await computeLayout(dominatedGroupNotes({ inside: 150, direct: 0, elsewhere: 1 }));
  assert.deepStrictEqual(small.subgroups.map((subgroup) => subgroup.label), ['big', 'side-a', 'side-b']);
});

test('layout: works on a graph built by graph.js', async () => {
  const { graph } = await load({ 'a/x.md': '[[y]]', 'b/y.md': '[[x]]', 'README.md': '' });
  const layout = await computeLayout(graph);
  assert.strictEqual(layout.notes.length, 3);
  assert.deepStrictEqual(layout.groups.map((group) => group.id).sort(), ['', 'a', 'b']);
});

// ---------- performance ----------

test('parse: a 512 KB single-line note is parsed in linear time', () => {
  const size = 512 * 1024;
  const hostile = [
    '['.repeat(size),
    '[[a '.repeat(size / 4),
    '`` ` ``` ````'.repeat(size / 12),
    '[x](<'.repeat(size / 5),
    '[x](a'.repeat(size / 5),
    '<!--'.repeat(size / 4),
    '[a](b.md) `c.md` [[d]] '.repeat(size / 23),
  ];
  for (const line of hostile) {
    const started = Date.now();
    parse(line);
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 3000, `parse took ${elapsed} ms for ${line.slice(0, 12)}...`);
  }
});

test('parse: unclosed links with a space after the destination stay linear on a 4 MB line', () => {
  const size = 4 * 1024 * 1024;
  const started = Date.now();
  const note = parse('[x](a b'.repeat(size / 7));
  const elapsed = Date.now() - started;
  assert.deepStrictEqual(note.links, []);
  assert.ok(elapsed < 3000, `parse took ${elapsed} ms`);
  assert.deepStrictEqual(linksOf('[a](a.md "title") [b](b.md (title)) [c](c.md no-close'), ['mdlink:a.md@1', 'mdlink:b.md@1']);
});

test('parse: frontmatter with very long lines stays fast', () => {
  const started = Date.now();
  parse(`---\nkey: ${'a, '.repeat(100000)}\nlist: [${'x,'.repeat(100000)}]\n---\n`);
  assert.ok(Date.now() - started < 3000);
});

// ---------- stats ----------

async function statsFixture(overrides = {}) {
  const { graph, issues } = await load(
    {
      'README.md': '# Root\n[[a]] [b](docs/b.md) `docs/b.md`\n',
      'docs/a.md': '# A\n[[ghost]] [[dup]]\n',
      'docs/b.md': '# B\n',
      'docs/sub/lonely.md': '# Lonely\n',
      'x/dup.md': '# Dup X\n',
      'y/dup.md': '# Dup Y\n',
    },
    overrides
  );
  const activeRules = RULE_NAMES.filter((rule) => isRuleActive(rule, graph, { rules: normalizeSettings(overrides).rules }));
  return { graph, issues, activeRules };
}

test('stats: ring buffer keeps the last items, oldest first', () => {
  const ring = stats.createRingBuffer(3);
  [1, 2, 3, 4, 5].forEach((value) => ring.push(value));
  assert.deepStrictEqual(ring.toArray(), [3, 4, 5]);
  assert.strictEqual(ring.size, 3);
  ring.toArray().push(99);
  assert.deepStrictEqual(ring.toArray(), [3, 4, 5], 'the returned array is a copy');
  assert.strictEqual(stats.MAX_WATCHER_EVENTS, 20);
});

test('stats: issue counts per active rule, zero for a rule without findings', async () => {
  const { issues, activeRules } = await statsFixture();
  const rows = stats.issueCountsByRule(issues, activeRules);
  assert.deepStrictEqual(rows.map((row) => row.rule), activeRules);
  const count = (rule) => rows.find((row) => row.rule === rule).count;
  assert.strictEqual(count('deadLink'), 1);
  assert.strictEqual(count('ambiguousWikilink'), 1);
  assert.strictEqual(count('fileWarning'), 0);
  assert.ok(!rows.some((row) => row.rule === 'orphan'), 'a disabled rule has no row');
});

test('stats: links by type count occurrences; dead and ambiguous are separate', async () => {
  const { graph } = await statsFixture();
  assert.deepStrictEqual(stats.linksByType(graph), { wikilink: 1, mdlink: 1, path: 1, dead: 1, ambiguous: 1, outside: 0 });
});

test('stats: computeStats on a graph without notes', async () => {
  const { graph, issues, activeRules } = await statsFixture();
  const empty = await load({});
  const result = stats.computeStats({ graph: empty.graph, issues: empty.issues, activeRules });
  assert.deepStrictEqual(Object.keys(result).sort(), ['issuesByRule', 'linksByType'], 'no folder health');
  assert.strictEqual(result.linksByType.wikilink, 0);
  assert.strictEqual(stats.computeStats({ graph, issues, activeRules }).issuesByRule.length, activeRules.length);
});

// ---------- recency of changes ----------

const NOW = Date.UTC(2026, 10, 30, 12, 0, 0);

test('recency: windows are ordered, cumulative counts for a given now', () => {
  assert.deepStrictEqual(recency.WINDOWS.map((w) => w.id), ['30s', '2m', '10m', '1d', '1w']);
  const ago = (milliseconds) => NOW - milliseconds;
  const times = [ago(0), ago(10_000), ago(60_000), ago(5 * 60_000), ago(3_600_000), ago(3 * 86_400_000), ago(40 * 86_400_000), null, 0];
  const counts = recency.countByWindow(times, NOW);
  assert.deepStrictEqual(counts.map((row) => row.count), [2, 3, 4, 5, 6]);
  assert.strictEqual(recency.countUnknown(times), 2);
  assert.deepStrictEqual(recency.countByWindow([], NOW).map((row) => row.count), [0, 0, 0, 0, 0]);
});

test('recency: window membership includes the edge, a future time counts as just changed, unknown is never inside', () => {
  assert.ok(recency.isWithin(NOW - 30_000, NOW, 30_000));
  assert.ok(!recency.isWithin(NOW - 30_001, NOW, 30_000));
  assert.ok(recency.isWithin(NOW + 5_000, NOW, 30_000), 'clock skew');
  assert.ok(!recency.isWithin(null, NOW, 86_400_000));
  assert.ok(!recency.isWithin(0, NOW, 86_400_000));
  assert.ok(!recency.isWithin(Number.NaN, NOW, 86_400_000));
  assert.ok(!recency.isWithin('1', NOW, 86_400_000));
});

test('recency: strength is 1 for a fresh note, falls to the minimum at the window edge, codes for outside and unknown', () => {
  assert.strictEqual(recency.strengthOf(NOW, NOW, 120_000), 1);
  assert.ok(Math.abs(recency.strengthOf(NOW - 120_000, NOW, 120_000) - recency.OLDEST_STRENGTH) < 1e-9);
  const half = recency.strengthOf(NOW - 60_000, NOW, 120_000);
  assert.ok(half < 1 && half > recency.OLDEST_STRENGTH);
  assert.strictEqual(recency.strengthOf(NOW - 120_001, NOW, 120_000), recency.OUTSIDE);
  assert.strictEqual(recency.strengthOf(null, NOW, 120_000), recency.UNKNOWN);
});

test('recency: a timer is needed only while a window is chosen; fast below 10 minutes', () => {
  assert.strictEqual(recency.tickIntervalMs(null), null);
  assert.strictEqual(recency.tickIntervalMs(30_000), 1000);
  assert.strictEqual(recency.tickIntervalMs(120_000), 1000);
  assert.ok(recency.tickIntervalMs(600_000) > 1000);
  assert.strictEqual(recency.windowById('1d').ms, 86_400_000);
  assert.strictEqual(recency.windowById('nope'), null);
});

test('recency: ages are written short', () => {
  const texts = [0, 4_999, 12_000, 150_000, 7_200_000, 3 * 86_400_000, 21 * 86_400_000, 400 * 86_400_000].map(recency.formatAge);
  assert.deepStrictEqual(texts, ['just now', 'just now', '12 s ago', '2 min ago', '2 h ago', '3 d ago', '3 w ago', '1 y ago']);
});

test('recency: the memory FileSource has no time, the Node adapter reports one', async () => {
  const memory = createMemoryFileSource({ 'a.md': '# A\n' });
  assert.ok(!recency.isKnown((await memory.stat('a.md')).mtime), 'unknown age');
  const dir = fs.mkdtempSync(path.join(tempDir, 'recency-'));
  fs.writeFileSync(path.join(dir, 'a.md'), '# A\n');
  fs.utimesSync(path.join(dir, 'a.md'), new Date(NOW), new Date(NOW));
  assert.strictEqual((await createNodeFileSource(dir).stat('a.md')).mtime, NOW);
});

// ---------- ignore files ----------

const IGNORE = '.contextmapignore';
const BOM = String.fromCharCode(0xfeff);
const note = '# N\n';
const scannedPaths = (result) => result.scan.entries.map((entry) => entry.path);

test('ignore: a name without slash matches at any depth; a slash in the middle or a leading slash anchors', async () => {
  const files = { [IGNORE]: 'drafts\n/top\nsub/inner\n', 'a.md': note, 'drafts/x.md': note, 'deep/drafts/y.md': note, 'top/t.md': note, 'deep/top/u.md': note, 'sub/inner/v.md': note, 'deep/sub/inner/w.md': note };
  assert.deepStrictEqual(scannedPaths(await load(files)), ['a.md', 'deep/sub/inner/w.md', 'deep/top/u.md']);
});

test('ignore: a trailing slash matches directories only', async () => {
  const files = { [IGNORE]: 'build-out/\n*.tmp.md/\n', 'build-out/a.md': note, 'x/build-out.md': note, 'x/ok.md': note };
  const result = await load(files);
  assert.deepStrictEqual(scannedPaths(result), ['x/build-out.md', 'x/ok.md']);
  const fileNamedLikeDir = await load({ [IGNORE]: 'notes.md/\n', 'notes.md': note });
  assert.deepStrictEqual(scannedPaths(fileNamedLikeDir), ['notes.md']);
});

test('ignore: star, double star, question mark and braces work as in globs; matching is case-insensitive', async () => {
  const files = { [IGNORE]: '*.draft.md\ngen/**/out\nv?.md\n{alpha,beta}/\n', 'a.draft.md': note, 'GEN/q/OUT/z.md': note, 'v1.md': note, 'v12.md': note, 'Alpha/a.md': note, 'beta/b.md': note, 'gamma/c.md': note };
  assert.deepStrictEqual(scannedPaths(await load(files)), ['v12.md', 'gamma/c.md']);
});

test('ignore: the last matching pattern wins within a file', async () => {
  const files = { [IGNORE]: '*.md\n!keep.md\n', 'keep.md': note, 'drop.md': note };
  assert.deepStrictEqual(scannedPaths(await load(files)), ['keep.md']);
  const reversed = { [IGNORE]: '!keep.md\n*.md\n', 'keep.md': note, 'drop.md': note };
  assert.deepStrictEqual(scannedPaths(await load(reversed)), []);
});

test('ignore: a pattern cannot re-include a file below an ignored directory', async () => {
  const files = { [IGNORE]: 'vault/\n!vault/keep.md\n', 'vault/keep.md': note, 'other.md': note };
  const result = await load(files);
  assert.deepStrictEqual(scannedPaths(result), ['other.md']);
  assert.ok(!result.source.calls.listed.includes('vault'), 'the ignored folder is never listed');
});

test('ignore: a deeper file overrides a shallower one and applies relative to its own folder', async () => {
  const files = {
    [IGNORE]: '*.draft.md\nsecret/\n',
    ['docs/' + IGNORE]: '!*.draft.md\n/local.md\n',
    'docs/a.draft.md': note,
    'docs/local.md': note,
    'docs/sub/local.md': note,
    'docs/secret/s.md': note,
    'other/b.draft.md': note,
  };
  assert.deepStrictEqual(scannedPaths(await load(files)), ['docs/a.draft.md', 'docs/sub/local.md']);
});

test('ignore: patterns of a nested file do not leak to sibling folders', async () => {
  const files = { ['a/' + IGNORE]: 'x.md\n', 'a/x.md': note, 'b/x.md': note };
  assert.deepStrictEqual(scannedPaths(await load(files)), ['b/x.md']);
});

test('ignore: backslash escapes keep a leading hash or exclamation mark literal', async () => {
  const files = { [IGNORE]: '\\#hash.md\n\\!bang.md\n# comment\n', '#hash.md': note, '!bang.md': note, 'comment.md': note };
  assert.deepStrictEqual(scannedPaths(await load(files)), ['comment.md']);
});

test('ignore: CRLF, BOM, blank lines, comments and trailing spaces are handled', async () => {
  const text = `${BOM}# comment\r\n\r\nskip-me.md   \r\n\t\r\nold/ \r\n`;
  const files = { [IGNORE]: text, 'skip-me.md': note, 'old/a.md': note, 'keep.md': note };
  assert.deepStrictEqual(scannedPaths(await load(files)), ['keep.md']);
});

test('ignore: the ignore file itself is never a note, and a symlinked ignore file is not followed', async () => {
  const plain = await load({ [IGNORE]: '*.md\n', 'a.md': note });
  assert.deepStrictEqual(scannedPaths(plain), []);
  const linked = await load({ [IGNORE]: '*.md\n', 'a.md': note }, {}, { symlinks: [IGNORE] });
  assert.deepStrictEqual(scannedPaths(linked), ['a.md']);
  assert.ok(!linked.source.calls.read.includes(IGNORE));
});

test('ignore: useIgnoreFiles=false reads no ignore file and ignores nothing', async () => {
  const result = await load({ [IGNORE]: 'a.md\n', 'a.md': note }, { useIgnoreFiles: false });
  assert.deepStrictEqual(scannedPaths(result), ['a.md']);
  assert.ok(!result.source.calls.read.includes(IGNORE));
});

test('ignore: combines with exclude and include; excluded by either is excluded', async () => {
  const files = { [IGNORE]: 'a.md\n', 'a.md': note, 'b.md': note, 'c.md': note, 'd.txt': 'x' };
  const result = await load(files, { exclude: ['b.md'] });
  assert.deepStrictEqual(scannedPaths(result), ['c.md']);
});

test('ignore: more than 1000 patterns - the first 1000 are used and one problem is reported', async () => {
  const lines = Array.from({ length: 1005 }, (_, i) => `gen${i}.md`);
  const files = { [IGNORE]: lines.join('\n'), 'gen999.md': note, 'gen1000.md': note, 'keep.md': note };
  const result = await load(files);
  assert.deepStrictEqual(scannedPaths(result), ['gen1000.md', 'keep.md']);
  assert.strictEqual(result.scan.ignoreProblems.length, 1);
  assert.ok(result.scan.ignoreProblems[0].includes('1000'));
});

test('ignore: a file over 64 KB is not read; one problem is reported and its patterns do not apply', async () => {
  const text = 'first.md\n' + ('#'.repeat(100) + '\n').repeat(700);
  assert.ok(text.length > 65536);
  const files = { [IGNORE]: text, 'first.md': note, 'other.md': note };
  const result = await load(files);
  assert.deepStrictEqual(scannedPaths(result), ['first.md', 'other.md']);
  assert.ok(!result.source.calls.read.includes(IGNORE), 'the oversized file is not read');
  assert.strictEqual(result.scan.ignoreProblems.length, 1);
  assert.ok(result.scan.ignoreProblems[0].includes('64 KB'));

  const { createIgnoreLookup } = lib('ignore-file.js');
  const source = createMemoryFileSource(files);
  assert.strictEqual(await createIgnoreLookup(source).isPathIgnored('first.md'), false);
  assert.ok(!source.calls.read.includes(IGNORE), 'the incremental lookup does not read it either');
});

test('ignore: an unreadable ignore file is reported and the scan continues', async () => {
  const result = await load({ [IGNORE]: 'a.md\n', 'a.md': note }, {}, { unreadable: [IGNORE] });
  assert.deepStrictEqual(scannedPaths(result), ['a.md']);
  assert.strictEqual(result.scan.ignoreProblems.length, 1);
  assert.ok(result.scan.ignoreProblems[0].includes(IGNORE));
});

test('ignore: an invalid pattern is skipped and reported; valid ones still apply', async () => {
  const result = await load({ [IGNORE]: '{broken\nb.md\n', 'a.md': note, 'b.md': note });
  assert.deepStrictEqual(scannedPaths(result), ['a.md']);
  assert.strictEqual(result.scan.ignoreProblems.length, 1);
});

test('ignore: a ReDoS-shaped pattern matches in linear time', async () => {
  const longName = 'a'.repeat(5000) + '.md';
  const files = { [IGNORE]: '*a*a*a*a*a*a*a*a*a*a*b\n**/*a*a*a*a*a*a*a*a*a*a*b\n', [longName]: note, 'ok.md': note };
  const startedAt = Date.now();
  const result = await load(files);
  assert.ok(Date.now() - startedAt < 3000, 'finished quickly');
  assert.deepStrictEqual(scannedPaths(result), [longName, 'ok.md'].sort());
});

test('ignore: isPathIgnored (incremental lookup) agrees with the full scan', async () => {
  const { createIgnoreLookup } = lib('ignore-file.js');
  const files = {
    [IGNORE]: 'vault/\n*.draft.md\n',
    ['docs/' + IGNORE]: '!a.draft.md\nsecret.md\n',
    ['vault/inside/' + IGNORE]: '!*.md\n',
    'vault/inside/n.md': note,
    'docs/a.draft.md': note,
    'docs/b.draft.md': note,
    'docs/secret.md': note,
    'docs/ok.md': note,
    'top.draft.md': note,
    'top.md': note,
  };
  const full = new Set(scannedPaths(await load(files)));
  const lookup = createIgnoreLookup(createMemoryFileSource(files));
  const allNotes = Object.keys(files).filter((p) => p.endsWith('.md') && !p.endsWith(IGNORE));
  for (const notePath of allNotes) {
    assert.strictEqual(!(await lookup.isPathIgnored(notePath)), full.has(notePath), notePath);
  }
});

test('ignore: normalizeSettings knows useIgnoreFiles', () => {
  assert.strictEqual(normalizeSettings({}).useIgnoreFiles, true);
  assert.strictEqual(normalizeSettings({ useIgnoreFiles: false }).useIgnoreFiles, false);
  const problems = [];
  assert.strictEqual(normalizeSettings({ useIgnoreFiles: 'no' }, (m) => problems.push(m)).useIgnoreFiles, true);
  assert.strictEqual(problems.length, 1);
});

// ---------- limits (hostile input) ----------

const HOSTILE_GLOB = '*a'.repeat(30) + 'b';

test('limits: a glob longer than 256 characters or with more than 32 wildcards is rejected and reported', () => {
  assert.throws(() => compileGlob('a'.repeat(257)), /256/);
  assert.doesNotThrow(() => compileGlob('a'.repeat(256)));
  assert.throws(() => compileGlob('*a'.repeat(33)), /32/);
  assert.doesNotThrow(() => compileGlob('*a'.repeat(32)));
  assert.throws(() => compileGlob(`{${'a,'.repeat(32)}b}`), /32/);
  assert.throws(() => compileGlob('{'.repeat(40) + 'a' + '}'.repeat(40)), /32/);

  const reports = [];
  const settings = normalizeSettings({ exclude: ['*a'.repeat(33), 'keep'] }, (message) => reports.push(message));
  assert.deepStrictEqual(settings.exclude, ['keep']);
  assert.strictEqual(reports.length, 1);
});

test('limits: at most 100 entries per glob setting and in requiredFields; each cut is reported once', () => {
  const many = Array.from({ length: 150 }, (_, i) => `gen${i}`);
  const reports = [];
  const settings = normalizeSettings(
    { include: many, exclude: many, orphanIgnore: many, requiredFields: many.map((glob) => ({ glob, fields: ['x'] })) },
    (message) => reports.push(message)
  );
  for (const name of ['include', 'exclude', 'orphanIgnore']) {
    assert.deepStrictEqual(settings[name], many.slice(0, 100), name);
  }
  assert.strictEqual(settings.requiredFields.length, 100);
  assert.strictEqual(reports.length, 4);
  assert.ok(reports.every((message) => message.includes('100')));
});

test('limits: a hostile ignore file (1000 patterns *a*a...b, long note names) never blocks the event loop for long', async () => {
  const files = { [IGNORE]: Array(1000).fill(HOSTILE_GLOB).join('\n') };
  const longName = 'a'.repeat(200);
  for (let i = 0; i < 20; i++) {
    files[`d/${longName}${i}.md`] = note;
  }
  let scan;
  const slicing = countingYield();
  const blocking = await measureBlocking(async () => {
    scan = await scanFolder(createMemoryFileSource(files), {}, { yieldFn: slicing.yieldFn });
  });
  console.log(`  hostile ignore file: ${blocking.total} ms in total, longest block ${blocking.longest} ms, ${slicing.count} yields`);
  assert.strictEqual(scan.entries.length, 20);
  assert.ok(slicing.count >= 5, `the matching yielded only ${slicing.count} times`);
  assertSlicedByTime(blocking, 'hostile ignore file');
});

test('limits: hostile orphanIgnore and requiredFields globs do not block the event loop while issues are computed', async () => {
  const notes = Array.from({ length: 50 }, (_, i) => ({ path: `${'a'.repeat(200)}${i}.md`, title: 't', description: '', fields: Object.create(null), warnings: [], links: [] }));
  const settings = {
    orphanIgnore: Array.from({ length: 100 }, (_, i) => `${HOSTILE_GLOB}${i}`),
    requiredFields: Array.from({ length: 100 }, (_, i) => ({ glob: `${HOSTILE_GLOB}${i}`, fields: ['status'] })),
    rules: { orphan: true },
  };
  const graph = buildGraph({ rootName: 'workspace', notes, settings, complete: true });
  let result;
  const slicing = countingYield();
  const { pause } = createTimeSlice({ yieldFn: slicing.yieldFn });
  const blocking = await measureBlocking(async () => {
    result = await computeIssues(graph, settings, pause);
  });
  console.log(`  hostile rule globs: ${blocking.total} ms in total, longest block ${blocking.longest} ms, ${slicing.count} yields`);
  assert.strictEqual(result.issues.filter((found) => found.rule === 'orphan').length, 50);
  assert.ok(slicing.count >= 5, `the matching yielded only ${slicing.count} times`);
  assertSlicedByTime(blocking, 'hostile rule globs');
});

test('limits: at most 1000 links per note; a note with more gets one warning', async () => {
  const parsed = parse('[[a]]\n'.repeat(1500) + '# Late heading\n');
  assert.strictEqual(parsed.links.length, 1000);
  assert.deepStrictEqual(parsed.links[999], { type: 'wikilink', target: 'a', line: 1000 });
  assert.deepStrictEqual(parsed.warnings, ['More than 1000 links; only the first 1000 are used']);
  assert.strictEqual(parsed.title, 'Late heading');
  assert.deepStrictEqual(parse('[[a]]\n'.repeat(1000)).warnings, []);

  const result = await load({ 'a.md': '# A\n', 'many.md': '[[a]] [b](a.md) `a.md`\n'.repeat(400) });
  assert.strictEqual(result.graph.edges.length, 1000);
  assert.deepStrictEqual(issuesOf(result, 'fileWarning').map((found) => found.path), ['many.md']);
});

test('limits: at most 5000 issues per folder; the result says when it was truncated', async () => {
  const deadLinks = '[[missing]]\n'.repeat(1000);
  const atLimit = {};
  for (let i = 0; i < 5; i++) {
    atLimit[`n${i}.md`] = deadLinks;
  }
  const exact = await load(atLimit);
  assert.strictEqual(exact.issues.length, 5000);
  assert.strictEqual(exact.truncated, false);

  const over = await load({ ...atLimit, 'n5.md': deadLinks, 'x/y.md': '# no description\n' }, { rules: { missingDescription: true } });
  assert.strictEqual(over.issues.length, 5000);
  assert.strictEqual(over.truncated, true);
  assert.ok(over.issues.every((found) => found.rule === 'deadLink'), 'rule order decides what is kept');
});

test('limits: an ambiguous wikilink names at most 5 candidates; links to one target share one candidate list', async () => {
  const files = { 'src.md': '[[dup]]\n[[dup]]\n' };
  for (let i = 0; i < 8; i++) {
    files[`f${i}/dup.md`] = note;
  }
  const result = await load(files);
  const [first, second] = result.graph.ambiguous;
  assert.strictEqual(first.candidates.length, 8);
  assert.strictEqual(first.candidates, second.candidates, 'one shared list, not a copy per link');
  assert.strictEqual(
    issuesOf(result, 'ambiguousWikilink')[0].message,
    'Wikilink [[dup]] matches 8 notes: f0/dup.md, f1/dup.md, f2/dup.md, f3/dup.md, f4/dup.md and 3 more'
  );
});

test('parse: a 512 KB line full of "](" is read in linear time ("[](((" and "[](<")', () => {
  for (const unit of ['[](((', '[](<']) {
    const started = Date.now();
    const parsed = parse(unit.repeat(Math.floor((512 * 1024) / unit.length)));
    const elapsed = Date.now() - started;
    assert.deepStrictEqual(parsed.links, []);
    assert.ok(elapsed < 3000, `parse took ${elapsed} ms for ${unit}`);
  }
});

test('settings: package.json, lib/settings.js and README give the same defaults', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const properties = manifest.contributes.configuration.properties;
  const settingsDefault = (name) => (name.startsWith('rules.') ? DEFAULT_SETTINGS.rules[name.slice('rules.'.length)] : DEFAULT_SETTINGS[name]);
  const resourceSettings = Object.keys(properties).filter((key) => properties[key].scope === 'resource');
  assert.ok(resourceSettings.includes('contextMap.exclude'));
  for (const key of resourceSettings) {
    const name = key.slice('contextMap.'.length);
    assert.deepStrictEqual(properties[key].default, JSON.parse(JSON.stringify(settingsDefault(name))), key);
  }

  const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
  const excludeLine = readme.split('\n').find((line) => line.startsWith('- `exclude`'));
  const defaultsText = excludeLine.slice(excludeLine.indexOf('(default'), excludeLine.indexOf(')'));
  const readmeDefaults = [...defaultsText.matchAll(/`([^`]+)`/g)].map((match) => match[1]);
  assert.deepStrictEqual(readmeDefaults, [...DEFAULT_SETTINGS.exclude]);
});

// ---------- issues text ----------

const { buildIssuesText, groupByRule } = lib('issues-text.js');
const textFolder = (overrides) => ({ name: 'docs', scanned: true, complete: true, maxFiles: 10000, noteCount: 3, issuesTruncated: false, issues: [], ...overrides });
const textIssue = (rule, notePath, line, message) => ({ rule, path: notePath, line, message, severity: 'error' });

test('issues text: header, groups in rule order, notes and issues sorted', () => {
  const folder = textFolder({
    issues: [
      textIssue('ambiguousWikilink', 'b.md', 4, 'Wikilink [[x]] matches 2 notes'),
      textIssue('deadLink', 'z.md', 9, 'Link z'),
      textIssue('deadLink', 'a/b.md', 12, 'Link ../x.md points to no file'),
      textIssue('deadLink', 'a/b.md', 3, 'Link first'),
      textIssue('deadLink', 'a/b.md', 3, 'Link A same line'),
    ],
  });
  const { text, issueCount } = buildIssuesText([folder]);
  assert.strictEqual(issueCount, 5);
  assert.strictEqual(
    text,
    [
      '# docs — 3 notes, 5 issues',
      '',
      '## Dead links (4)',
      '- a/b.md:3 — Link A same line',
      '- a/b.md:3 — Link first',
      '- a/b.md:12 — Link ../x.md points to no file',
      '- z.md:9 — Link z',
      '',
      '## Ambiguous wikilinks (1)',
      '- b.md:4 — Wikilink \\[\\[x\\]\\] matches 2 notes',
    ].join('\n')
  );
  assert.deepStrictEqual(buildIssuesText([{ ...folder, issues: [...folder.issues].reverse() }]), { text, issueCount }, 'input order does not matter');
});

test('issues text: disabled rules, one rule, unscanned folders, empty tree', () => {
  const issues = [textIssue('deadLink', 'a.md', 1, 'd'), textIssue('orphan', 'o.md', 1, 'o')];
  const folder = textFolder({ issues, rules: { deadLink: true, orphan: false } });
  assert.strictEqual(buildIssuesText([folder]).issueCount, 1);
  assert.ok(!buildIssuesText([folder]).text.includes('Orphan'));
  const onlyOrphan = buildIssuesText([textFolder({ issues })], { onlyRule: 'orphan' });
  assert.strictEqual(onlyOrphan.text, '# docs — 3 notes, 1 issue\n\n## Orphan notes (1)\n- o.md:1 — o');

  assert.deepStrictEqual(buildIssuesText([textFolder({ scanned: false })]), { text: '', issueCount: 0 });
  assert.deepStrictEqual(buildIssuesText([]), { text: '', issueCount: 0 });
  assert.strictEqual(buildIssuesText([textFolder({ noteCount: 1 })]).text, '# docs — 1 note, 0 issues\n\nNo issues.');
});

test('issues text: partial-scan and truncated banners, folder issues, multiline messages, several folders', () => {
  const folder = textFolder({
    complete: false,
    maxFiles: 50,
    issuesTruncated: true,
    issues: [textIssue('folderWithoutIndex', '', 1, 'No index note'), textIssue('deadLink', 'a.md', 2, 'two\n  lines')],
  });
  const lines = buildIssuesText([folder, textFolder({ name: 'other' })]).text.split('\n');
  assert.strictEqual(lines[1], '> Limit of 50 notes reached; raise contextMap.maxFiles or narrow contextMap.include/exclude');
  assert.strictEqual(lines[2], '> Issue list truncated at 5000');
  assert.ok(lines.includes('- a.md:2 — two lines'));
  assert.ok(lines.includes('- . — No index note'), 'folder issues have no line');
  assert.ok(lines.includes('# other — 3 notes, 0 issues'));
  assert.strictEqual(lines[lines.indexOf('# other — 3 notes, 0 issues') - 1], '');
});

test('issues text: Markdown syntax in paths, names and messages is escaped', () => {
  const payloads = ['[a](command:workbench.action.terminal.new).md', '[[[w](command:baz)]]'];
  const folder = textFolder({
    name: payloads[0],
    issues: payloads.map((payload) => textIssue('deadLink', payload, 1, `Wikilink target not found: ${payload} <b>*x*</b>`)),
  });
  const { text } = buildIssuesText([folder]);
  assert.ok(!/(^|[^\\])[\[\]()<>`]/m.test(text.replace(/^(#+ |- )/gm, '').replace(/\([0-9]+\)/g, '')), 'no unescaped link syntax');
  assert.ok(!text.includes('](command:'), 'no link destination survives');
});

test('dead links: a link to an existing file outside the scan is not dead; a missing one and a case mismatch stay', async () => {
  const { graph } = await load({
    'docs/a.md': '[hidden](../vendor/x.md) [gone](../vendor/none.md) [case](b.md)',
    'docs/B.md': '',
  });
  assert.strictEqual(graph.deadCount, 3);
  const existing = new Set(['vendor/x.md']);
  await lib('graph.js').dropExistingDeadLinks(graph, async (target) => existing.has(target));
  assert.deepStrictEqual(graph.dead.map((entry) => entry.target).sort(), ['../vendor/none.md', 'b.md']);
  assert.strictEqual(graph.deadCount, 2);
  assert.strictEqual(graph.outsideCount, 1);
});

test('issues: a very long link target is cut in the message', async () => {
  const { issues } = await load({ 'a.md': `[[${'x'.repeat(5000)}]]` });
  assert.strictEqual(issues.length, 1);
  assert.ok(issues[0].message.length < 300, `message has ${issues[0].message.length} characters`);
});

test('issues text: 5000 issues are built fast', () => {
  const issues = [];
  for (let i = 0; i < 5000; i++) {
    issues.push(textIssue('deadLink', `n/${i % 700}.md`, i % 90, `Link ${i} points to no file`));
  }
  const started = Date.now();
  const { text, issueCount } = buildIssuesText([textFolder({ noteCount: 700, issues })]);
  const elapsed = Date.now() - started;
  assert.strictEqual(issueCount, 5000);
  assert.strictEqual(text.split('\n').length, 1 + 2 + 5000);
  assert.ok(elapsed < 3000, `took ${elapsed} ms`);
  assert.strictEqual(groupByRule(issues)[0].count, 5000);
});

test('limits: a requiredFields entry uses 32 fields of at most 64 characters; a message names 5 missing fields', async () => {
  const longName = 'x'.repeat(65);
  const fields = Array.from({ length: 40 }, (_, i) => `field${String(i).padStart(2, '0')}`);
  fields[2] = longName;
  const reports = [];
  const settings = normalizeSettings({ requiredFields: [{ glob: '**', fields }] }, (message) => reports.push(message));
  const kept = settings.requiredFields[0].fields;
  assert.strictEqual(kept.length, 31);
  assert.ok(!kept.includes(longName) && !kept.includes('field32'));
  assert.deepStrictEqual(reports, [
    'contextMap.requiredFields: an entry lists more than 32 fields; only the first 32 are used',
    'contextMap.requiredFields: skipped field names longer than 64 characters',
  ]);
  const result = await load({ 'a.md': '# A\n' }, { requiredFields: [{ glob: '**', fields }] });
  assert.deepStrictEqual(
    issuesOf(result, 'requiredFields').map((found) => found.message),
    ['Missing required fields: field00, field01, field03, field04, field05 and 26 more']
  );
});

test('limits: 25000 required field names over 200 notes keep every message short', async () => {
  const fields = Array.from({ length: 25000 }, (_, i) => `field_${String(i).padStart(34, '0')}`);
  const notes = Array.from({ length: 200 }, (_, i) => parse('# N\n', {}, `n${i}.md`));
  const graph = buildGraph({ rootName: 'workspace', notes, settings: {} });
  const { issues } = await computeIssues(graph, { requiredFields: [{ glob: '**', fields }] });
  assert.strictEqual(issues.length, 200);
  const longest = Math.max(...issues.map((found) => found.message.length));
  assert.ok(longest < 500, `a message of ${longest} characters`);
});

test('limits: dead and ambiguous links are stored up to the issue cap and counted exactly', async () => {
  const linkingNote = (notePath, target) => ({
    ...parse('# N\n', {}, notePath),
    links: Array.from({ length: 1000 }, (_, i) => ({ type: 'wikilink', target, line: i + 1 })),
  });
  const notes = [parse('# D\n', {}, 'x/dup.md'), parse('# D\n', {}, 'y/dup.md')];
  for (let i = 0; i < 6; i++) {
    notes.push(linkingNote(`dead${i}.md`, 'missing'), linkingNote(`ambiguous${i}.md`, 'dup'));
  }
  const graph = buildGraph({ rootName: 'workspace', notes, settings: {} });
  assert.deepStrictEqual([graph.dead.length, graph.deadCount, graph.ambiguous.length, graph.ambiguousCount], [5001, 6000, 5001, 6000]);
  const counts = stats.linksByType(graph);
  assert.deepStrictEqual([counts.dead, counts.ambiguous], [6000, 6000]);
  for (const rules of [{}, { deadLink: false }]) {
    const { issues, truncated } = await computeIssues(graph, { rules });
    assert.deepStrictEqual([issues.length, truncated], [5000, true], JSON.stringify(rules));
  }
});

runAll();
