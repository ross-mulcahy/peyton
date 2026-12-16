import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdir, mkdtemp, writeFile, rm, realpath, readFile } from 'node:fs/promises';
import {
  readinessPlan,
  nativeResult,
  buildPreview,
  previewInputs,
  reviewBuild
} from '../lib/integration-readiness.mjs';
import { createWorkspace, scanFolder } from '../lib/ticket-workspace.mjs';
import { inputsFor } from '../lib/integration-group.mjs';
import { saveDraft } from '../lib/conflict-draft.mjs';
import { evidencePanel } from '../public/evidence-panel.js';
import { png } from './fixture-png.mjs';
const binary = 'build/Example.app/Contents/MacOS/Example';
const profile = () => ({
  version: 1,
  enabled: true,
  sources: ['build.sh'],
  targets: [binary],
  commands: [{ name: 'Build', kind: 'build', argv: ['/bin/bash', 'build.sh'] }],
  native: { executable: binary }
});
const report = {
  format: 'peyton-native-smoke',
  passed: true,
  version: '1.0',
  build: '5',
  checks: [{ name: 'Shows preview', passed: true }]
};

test('AU-38 only a configured local build and matching native report qualify', () => {
  assert.ok(readinessPlan({ testProfile: profile() }));
  for (const patch of [
    { enabled: false },
    { sources: [] },
    { targets: [binary, 'outside'] },
    { native: { executable: 'other' } },
    { commands: [...profile().commands, ...profile().commands] },
    { commands: [{ name: 'Build', kind: 'build', argv: ['/bin/bash', '-c', 'true'] }] }
  ]) {
    assert.equal(readinessPlan({ testProfile: { ...profile(), ...patch } }), undefined);
  }
  const identity = { version: '1.0', build: '5' };
  assert.equal(nativeResult(report, identity), 1);
  for (const patch of [
    { format: 'other' },
    { build: '4' },
    { version: '1.1' },
    { passed: false },
    { checks: [] },
    { checks: [{ passed: false, name: 'Broken' }] }
  ])
    assert.throws(() => nativeResult({ ...report, ...patch }, identity));
});

test(
  'AU-38 a cancelled check or failed build cannot publish a preview',
  { skip: process.platform !== 'darwin' },
  async t => {
    const temp = await realpath(await mkdtemp(join(tmpdir(), 'peyton-review-fixture-')));
    t.after(() => rm(temp, { recursive: true, force: true }));
    const source = join(temp, 'source');
    await mkdir(source);
    await writeFile(join(source, 'build.sh'), 'exit 2\n');
    const opts = {
      project: { testProfile: profile() },
      temp,
      source,
      dataDir: temp,
      inputs: 'abc',
      signal: AbortSignal.timeout(10000)
    };
    for (const active of [false, true])
      assert.deepEqual(await buildPreview({ ...opts, current: async () => active }), { ready: false, step: 'build' });
    await assert.rejects(readFile(join(temp, 'review-builds')), e => e.code === 'ENOENT');
  }
);

test(
  'AU-38 ad hoc desktop snapshot stays held, replay rejects changes to sources, evidence and bundle',
  { skip: process.platform !== 'darwin', timeout: 120000 },
  async t => {
    const dataDir = await realpath(await mkdtemp(join(tmpdir(), 'peyton-desktop-review-')));
    t.after(() => rm(dataDir, { recursive: true, force: true }));
    const source = join(dataDir, 'fixture'),
      temp = join(dataDir, 'work');
    await mkdir(source);
    await mkdir(temp);
    await writeFile(join(source, 'icon.png'), png());
    await writeFile(
      join(source, 'main.c'),
      `#include <stdio.h>
#include <stdlib.h>
#include <string.h>
int main(int argc,char **argv){
 if(argc!=2||strcmp(argv[1],"--smoke-test"))return 3;
 char path[2048];char buffer[2048];
 snprintf(path,sizeof(path),"%s/report.json",getenv("PEYTON_TEST_OUTPUT_DIR"));
 FILE *out=fopen(path,"w");fputs(${JSON.stringify(JSON.stringify(report))},out);fclose(out);
 snprintf(path,sizeof(path),"%s/screenshot.png",getenv("PEYTON_TEST_OUTPUT_DIR"));
 FILE *in=fopen("Example.app/Contents/Resources/icon.png","rb");out=fopen(path,"wb");
 size_t n=fread(buffer,1,sizeof(buffer),in);fwrite(buffer,1,n,out);fclose(out);return 0;
}`
    );
    await writeFile(
      join(source, 'build.sh'),
      `set -eu
app=build/Example.app
mkdir -p $app/Contents/{MacOS,Resources}
cp icon.png $app/Contents/Resources/
cat >$app/Contents/Info.plist <<END
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>Example</string>
<key>CFBundleIdentifier</key><string>local.peyton.test</string>
<key>CFBundleShortVersionString</key><string>1.0</string>
<key>CFBundleVersion</key><string>5</string>
<key>CFBundlePackageType</key><string>APPL</string>
</dict></plist>
END
/usr/bin/clang main.c -o ${binary}
/usr/bin/codesign --force --sign - $app
`
    );
    const project = {
      id: 'p',
      workspace: 'test',
      path: source,
      testProfile: profile(),
      isolation: 'ticket',
      folderAccess: { mode: 'read-write', path: source }
    };
    const tickets = [];
    for (const id of ['one', 'two']) {
      const copy = await createWorkspace({ folder: source, dataDir, projectId: 'p', ticketId: id });
      tickets.push({
        id,
        projectId: 'p',
        workCopy: { ...copy, folder: source, status: 'active' },
        status: 'ready',
        revision: 1
      });
    }
    const app = {
      dataDir,
      queue: { preferences: () => ({}) },
      projectPath: realpath,
      store: {
        get: (k, id) => (k === 'projects' ? project : k === 'tickets' ? tickets.find(t => t.id === id) : mission)
      }
    };
    const inputs = previewInputs(project, await inputsFor(app, project, tickets), await scanFolder(source));
    const preview = await buildPreview({
      dataDir,
      source,
      temp,
      inputs,
      project,
      signal: AbortSignal.timeout(100000),
      current: async () => true
    });
    assert.ok(preview.ready, JSON.stringify(preview));
    assert.equal(preview.count, 1);
    const fingerprint = '0'.repeat(64),
      draft = await saveDraft(dataDir, { projectId: 'p', runId: 'draft', fingerprint, files: [] });
    const mission = {
      projectId: 'p',
      ticketIds: tickets.map(t => t.id),
      runId: 'new',
      heldOnly: true,
      status: 'stopped',
      conflictRepair: { preview, draft, draftRunId: 'draft', fingerprint, status: 'draft' }
    };
    const html = String(evidencePanel({ tickets, autopilot: [mission] }, project, x => x));
    assert.match(html, /Replay offline demo/);
    assert.match(html, /Ready for offline review/);
    assert.doesNotMatch(html, /Combined tests passed/);
    const read = file => reviewBuild(app, 'p', preview.key, file);
    assert.deepEqual(await read('screenshot.png'), png());
    assert.deepEqual(await read('replay'), { passed: true, count: 1 });
    tickets[0].revision++;
    await assert.rejects(read('replay'));
    tickets[0].revision--;
    const folder = join(dataDir, 'review-builds', preview.key);
    await writeFile(join(folder, 'screenshot.png'), 'changed');
    await assert.rejects(read('screenshot.png'));
    await writeFile(join(folder, 'app/Example.app/Contents/Resources/icon.png'), 'changed');
    await assert.rejects(read('replay'));
  }
);
