import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, opendir, realpath } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import { filterIgnored, privateValues, sourceFile } from './source-repository.mjs';
import { transferText } from './goal-worker-tree.mjs';
import { isTestFile } from './test-integrity.mjs';
import { fail } from './store.mjs';

const digest = data => createHash('sha256').update(data).digest('hex');
const hostedFixture = path => path === 'peyton.browser.json' || path === 'web/peyton.records.json';
const excluded =
  /^(?:node_modules|dist|build|DerivedData|vendor|coverage|target|cache|__pycache__|logs?|backups?|artifacts?|private|credentials?|secrets?|accounts?|sessions?|messages?|exports?|downloads?|tmp|out|venv|Pods|passwords?|access_tokens?|tokens?|oauth|id_rsa|id_ed25519)(?:[._-].*)?$|\.(?:app|bundle|framework|xcarchive)$/i;
const nameOK = name =>
  /^[a-zA-Z0-9_()[\]-][a-zA-Z0-9_()[\] .+-]*$/.test(name) &&
  !/[ .]$/.test(name) &&
  !excluded.test(name) &&
  transferText(name);
const unsafe = () => fail('The existing project changed or contains unsafe paths. Inspect the folder again.', 409);
const tooLarge = () =>
  fail('Select a smaller project folder. Adoption covers up to 5,000 source files and 64 MB.', 409);
const safeText = (value, privateStrings) =>
  transferText(value) &&
  !value.includes('\uFFFD') &&
  !/\b(?:Bearer\s+\S+|(?:client[_-]?secret|secret|(?:access[_-]?)?token|password|api[_-]?key)['"]?\s*[:=]\s*['"]?[^\s'"]{8,})|(?:GOCSPX-|ya29\.)[\w-]{12,}|^From: .+@.+|\/Users\/[^/\s]+\//im.test(
    value
  ) &&
  !(
    value.includes('@') &&
    /[\w.+-]@(?![\w.-]*\.(?:test|invalid)\b|(?:[\w.-]+\.)?example\.(?:com|org|net)\b)[\w.-]+\.[a-z]{2,}\b/i.test(value)
  ) &&
  !privateStrings.some(key => value.includes(key));

// Filter names before opening source. Ignore rules run against a clean Git
// directory, with no hooks, project configuration or dependency execution.
export async function adoptionFiles(folder, dataDir, privateApp = false) {
  const values = await privateValues(dataDir);
  const names = new Map();
  let visited = 0,
    bytes = 0;
  async function walk(directory, prefix = '', depth = 0) {
    if (depth > 20) throw tooLarge();
    if ((await realpath(directory)) !== directory) throw unsafe();
    for await (const entry of await opendir(directory)) {
      if (++visited > 20000) throw tooLarge();
      const path = prefix + entry.name;
      if (entry.isFile() && entry.name === '.gitignore') {
        names.set(path, null);
        continue;
      }
      if (!nameOK(entry.name) || path.length > 200 || !safeText(path, values)) continue;
      if (entry.isDirectory()) await walk(join(directory, entry.name), path + '/', depth + 1);
      else if (
        entry.isFile() &&
        (sourceFile(path, privateApp) || hostedFixture(path)) &&
        !/^peyton\.test-profile\.json$/i.test(entry.name)
      )
        names.set(path, null);
    }
  }
  await walk(folder);
  await filterIgnored(folder, names);
  const files = new Map();
  for (const path of [...names.keys()].sort()) {
    if (basename(path) === '.gitignore') continue;
    const full = join(folder, path);
    if ((await realpath(full)) !== full) throw unsafe();
    const handle = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const meta = await handle.stat();
      if (!meta.isFile() || meta.nlink !== 1 || meta.mode & 0o7000) continue;
      if (meta.size > 4 * 1024 * 1024 || (bytes += meta.size) > 64 * 1024 * 1024 || files.size >= 5000)
        throw tooLarge();
      const data = Buffer.alloc(meta.size);
      let offset = 0;
      while (offset < data.length) {
        const { bytesRead } = await handle.read(data, offset, data.length - offset, null);
        if (!bytesRead) throw unsafe();
        offset += bytesRead;
      }
      if ((await handle.stat()).ctimeMs !== meta.ctimeMs) throw unsafe();
      if (safeText(data.toString('utf8'), values))
        files.set(path, { data, mode: hostedFixture(path) ? 0o400 : meta.mode & 0o777, sha256: digest(data) });
    } finally {
      await handle.close();
    }
  }
  if ((await realpath(folder)) !== folder) throw unsafe();
  return files;
}

// Catch undeliverable assets while the ticket is still eligible for automatic
// correction. Never echo a rejected path or file contents into the repair.
export async function screenPrivateAssets(folder, dataDir, inventory, privateApp) {
  if (inventory['peyton.test-profile.json'])
    throw fail(
      'Remove the generated peyton.test-profile.json. Peyton supplies the private app test profile. Keep the root peyton.browser.json journey.',
      409
    );
  const files = await adoptionFiles(folder, dataDir, privateApp);
  for (const [path, meta] of Object.entries(inventory)) {
    const web = path.startsWith('web/');
    if (!web && !privateApp && !hostedFixture(path)) continue;
    if (files.get(path)?.sha256 !== meta.sha256)
      throw fail(
        'A project file failed private delivery screening. Use only supported text source, tests and the required journey. Remove unsupported assets and keep sensitive data out of source.',
        409
      );
    if (!web || hostedFixture(path)) continue;
    if (
      !/^web\/(?:[A-Za-z0-9_-][\w.-]*\/)*[A-Za-z0-9_-][\w.-]*\.(?:html|css|m?js|svg)$/.test(path) ||
      path.startsWith('web/api/') ||
      /\.test\./i.test(path)
    )
      throw fail(
        'Keep only screened web assets under web/. Use inline illustrations and place tests outside web/. Preserve the browser journey and storage contract.',
        409
      );
  }
}

// Re-screen both the proposed tree and the destination. An omitted or newly
// ignored path cannot be mistaken for a deletion, replacement or new file.
export async function checkAdoptionChanges({
  tree,
  target,
  dataDir,
  changes,
  generatedJourney = false,
  privateApp = false
}) {
  const [candidate, owner] = await Promise.all([
    adoptionFiles(tree, dataDir, privateApp),
    adoptionFiles(target, dataDir, privateApp)
  ]);
  const names = new Map(changes.map(item => [item.path, null]));
  names.set('.gitignore', null);
  await filterIgnored(target, names);
  for (const item of changes) {
    if (
      (hostedFixture(item.path) &&
        !(generatedJourney && item.path === 'peyton.browser.json' && ['added', 'deleted'].includes(item.change))) ||
      !names.has(item.path) ||
      (item.change !== 'deleted' && candidate.get(item.path)?.sha256 !== item.after) ||
      (item.change !== 'added' && !owner.has(item.path))
    )
      throw unsafe();
  }
}

const languages = {
  js: 'JavaScript',
  mjs: 'JavaScript',
  cjs: 'JavaScript',
  jsx: 'JavaScript',
  ts: 'TypeScript',
  tsx: 'TypeScript',
  py: 'Python',
  rb: 'Ruby',
  go: 'Go',
  rs: 'Rust',
  java: 'Java',
  swift: 'Swift',
  sql: 'SQL',
  css: 'CSS',
  html: 'HTML',
  php: 'PHP',
  vue: 'Vue',
  svelte: 'Svelte',
  c: 'C',
  cpp: 'C++',
  cs: 'C#',
  kt: 'Kotlin',
  dart: 'Dart',
  sh: 'Shell'
};
const doc =
  /(?:^|\/)(?:readme(?:\.md)?|(?:architecture|design|decisions?|adr|requirements)(?:[-_.].*)?\.md|(?:docs?|adr|architecture)\/.*\.md)$/i;
const entry =
  /(?:^|\/)(?:server|main|app|index|cli|manage|wsgi|asgi|__main__)\.(?:[mc]?[jt]sx?|py|go|rs|rb|php|html?|swift)$/i;
const testFile = path => isTestFile(path) || /(?:^|\/)test(?:[-_.].*)?\.[mc]?[jt]s$|(?:^|\/)test[^/]*\.py$/i.test(path);
/** @type {Array<[string,RegExp|null,RegExp?]>} */
const signals = [
  ['Web interface', /\.(?:html?|jsx|tsx|vue|svelte)$|(?:^|\/)(?:public|frontend|client)\//i],
  [
    'HTTP service',
    /(?:^|\/)(?:server\.|api\/|routes\/)/i,
    /(?:from\s+|require\s*\(\s*)['"](?:node:http|express|fastify|koa)['"]|(?:import|from)\s+(?:flask|django|fastapi|http\.server)\b/
  ],
  ['PostgreSQL', null, /(?:from\s+|require\s*\(\s*)['"](?:pg|postgres)['"]|(?:import|from)\s+(?:psycopg2?|asyncpg)\b/],
  [
    'SQLite',
    null,
    /(?:from\s+|require\s*\(\s*)['"](?:node:sqlite|better-sqlite3|sqlite3)['"]|(?:import|from)\s+sqlite3\b/
  ],
  ['Schema or migrations', /\.sql$|(?:^|\/)(?:migrations?|schema)[/.]/i]
];

export async function inspectAdoption(folder, dataDir, workspace) {
  const files = await adoptionFiles(folder, dataDir);
  if (!files.size) throw fail('No eligible source files found. Select a folder containing a supported project.', 409);
  const names = [...files.keys()];
  const counts = new Map();
  const evidence = new Map();
  for (const [path, file] of files) {
    const language = languages[extname(path).slice(1).toLowerCase()];
    if (!language) continue;
    counts.set(language, (counts.get(language) ?? 0) + 1);
    if (testFile(path)) continue;
    const sample = file.data.subarray(0, 32000).toString();
    for (const [label, pattern, imports] of signals) {
      if (!pattern?.test(path) && !imports?.test(sample)) continue;
      if (!evidence.has(label)) evidence.set(label, []);
      if (evidence.get(label).length < 3) evidence.get(label).push(path);
    }
  }
  const tests = names.filter(testFile);
  const documents = names.filter(path => doc.test(path)).slice(0, 6);
  const entrypoints = names.filter(path => entry.test(path) && !testFile(path)).slice(0, 6);
  const risks = [],
    drafts = [];
  const propose = (title, requirements, acceptance) => drafts.push({ title, requirements, acceptance });
  if (!tests.length) {
    risks.push('No conventional test files were found in screened source.');
    propose(
      'Cover the main workflow with regression tests',
      'Add regression coverage for ' +
        (entrypoints[0] ?? 'the primary user flow') +
        ' and demonstrate a failing case before fixing it.',
      'A repeatable test checks a successful use and a failure path. Record the command and its result.'
    );
  } else {
    risks.push('Test files were found. Their results are unknown until a suite runs.');
    propose(
      'Establish a repeatable test baseline',
      'Establish a repeatable baseline for ' +
        tests[0] +
        ' in a separate copy and record failures before changing code.',
      'Document the local test command, dependencies, executed test count and any failures. Repeat the check on a clean copy.'
    );
  }
  if ([...evidence.keys()].some(label => /PostgreSQL|SQLite|Schema/.test(label))) {
    risks.push('Storage changes may affect persisted data.');
    propose(
      'Verify schema upgrades and rollback',
      'Test schema upgrades and rollback against disposable populated data.',
      'Record the schema and sample records before the upgrade and after rollback. Verify data survives without connecting to a live database.'
    );
  }
  if (!documents.length) {
    risks.push('No README or architecture notes found.');
    propose(
      'Write a local development guide',
      'Document the entry points, local setup and test workflow.',
      'The guide identifies prerequisites, startup and test commands verified on a clean copy. Use example configuration only.'
    );
  }
  const fingerprint = digest(
    JSON.stringify([1, workspace, folder, drafts, ...[...files].map(([path, file]) => [path, file.mode, file.sha256])])
  );
  return {
    fingerprint,
    name: nameOK(basename(folder)) ? basename(folder).slice(0, 100) : 'Existing project',
    fileCount: files.size,
    languages: [...counts].sort((a, b) => b[1] - a[1]).map(([name, count]) => ({ name, count })),
    architecture: [...evidence].map(([label, paths]) => ({ label, paths })),
    entrypoints,
    documents,
    tests: tests.slice(0, 6),
    testCount: tests.length,
    risks,
    drafts,
    proposals: drafts.map(draft => draft.requirements)
  };
}
