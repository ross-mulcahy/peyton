import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { materialize } from './source-control.mjs';
import { repository } from './source-repository.mjs';
import { heldCommand } from './verification.mjs';
import { fail } from './store.mjs';
import { supportsReplay } from './assertion-recovery.mjs';
import { safeExcerpt } from './build-source.mjs';
import { isTestFile } from './test-integrity.mjs';

// Contrast a failing record-enrichment fixture with the same test using its
// original record. No assertion, project file or captured value leaves the
// sandbox. Only record a location in a caller that actually saw the extra keys.
const probe = String.raw`
import ast, os, sys, json, types, unittest
filename, method, variant = sys.argv[1:]
sys.path.insert(0,os.getcwd())
tree=ast.parse(open(filename, encoding='utf8').read(),filename)
tests=[n for n in ast.walk(tree) if isinstance(n,ast.FunctionDef) and n.name==method]
if len(tests)!=1:sys.exit(2)
calls=[n for n in ast.walk(tests[0]) if isinstance(n,ast.Call) and isinstance(n.func,ast.Name)
    and n.func.id=='dict' and len(n.args)==1 and len(n.keywords)==1 and n.keywords[0].arg is None]
baseline=variant=='baseline'
if not baseline and len(calls)!=1:sys.exit(3)
keys=set()
seen=set()
def observe(record,**extra):
    if type(record)!=dict or not extra or set(record).intersection(extra):sys.exit(4)
    keys.update(extra)
    return dict(record) if variant=='control' else dict(record,**extra)
if not baseline:calls[0].func.id='_peyton_observe'
module=types.ModuleType(filename[:-3])
module.__file__=os.path.abspath(filename)
module._peyton_observe=observe
sys.modules[module.__name__]=module
exec(compile(tree,filename,'exec'),vars(module))
choices=[c for c in vars(module).values() if isinstance(c,type) and c.__module__==module.__name__ and issubclass(c,unittest.TestCase) and method in vars(c)]
if len(choices)!=1:sys.exit(5)
case=choices[0](method)
code=getattr(case,method).__code__
def contains(v):
    if type(v)==dict:return keys.issubset(v)
    return type(v) in (tuple,list) and any(type(x)==dict and keys.issubset(x) for x in v[:20])
def trace(frame,event,arg):
    if event!='call' or not keys and not baseline or len(seen)>=100:return
    path=frame.f_code.co_filename
    if not path.startswith(os.getcwd()+os.sep) or not path.endswith('.py'):return
    if baseline or any(contains(v) for v in frame.f_locals.values()):
        seen.add((os.path.relpath(path),frame.f_code.co_firstlineno))
class Result(unittest.TestResult):
    def record(self,err):
        tb=err[2]
        while tb:
            if tb.tb_frame.f_code is code:
                failures.append(tb.tb_lineno)
                return
            tb=tb.tb_next
        sys.exit(6)
    def addFailure(self,test,err):
        self.record(err)
        super().addFailure(test,err)
    def addSubTest(self,test,subtest,err):
        if err:self.record(err)
        super().addSubTest(test,subtest,err)
failures=[]
result=Result()
sys.settrace(trace)
try:case.run(result)
finally:sys.settrace(None)
if not keys and not baseline or result.testsRun!=1 or result.errors or result.skipped or len(failures)!=len(result.failures) or result.unexpectedSuccesses or result.expectedFailures:sys.exit(7)
print('HOST_DEFECT '+json.dumps([sorted(failures),sorted(seen)]))
`;

export async function proveRegression(app, run, snapshot, signal) {
  const failure = run.unitBudget.failure;
  const { file, lines, assertions, priorSha, source } = failure.production;
  const test = failure.tests[0],
    sha = run.unit.sha,
    profile = run.context.project.testProfile;
  const held = () =>
    fail('The controlled replay could not isolate one production defect. The checkpoint remains unchanged.', 409);
  if (
    process.platform !== 'darwin' ||
    !supportsReplay(profile, { name: failure.name, site: { file } }) ||
    !/^test_\w+$/.test(test) ||
    !snapshot.files.has(file) ||
    ![sha, priorSha].every(s => /^[a-f0-9]{40}$/.test(s))
  )
    throw held();
  const repo = await repository(app.dataDir, run.projectId);
  const changed = await repo.git(
    'diff',
    '--no-ext-diff',
    '--no-textconv',
    '--no-renames',
    '--name-only',
    priorSha,
    sha,
    '--'
  );
  if (changed !== (source ?? file) || !isTestFile(file) || (await repo.git('rev-parse', sha + '^')) !== priorSha)
    throw held();
  async function runCase(variant, ref = sha) {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'peyton-regression-')));
    try {
      await materialize(repo, ref, root);
      const result = await heldCommand(['/usr/bin/python3', '-I', '-B', '-', file, test, variant], {
        root,
        output: root,
        stdin: probe,
        signal,
        timeoutSeconds: 20
      });
      signal.throwIfAborted();
      const line = result.log.trim().split('\n').at(-1);
      if (!result.passed || !line?.startsWith('HOST_DEFECT ') || line.length > 4096) throw held();
      const parsed = JSON.parse(line.slice(12));
      if (!Array.isArray(parsed) || parsed.length !== 2 || !parsed.every(Array.isArray)) throw held();
      return parsed;
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
  const [failed, locations] = await runCase(source ? 'baseline' : 'original');
  if (failed.length !== assertions || lines.some(n => !failed.includes(n)) || failed.some(n => !lines.includes(n)))
    throw held();
  const hits = locations.filter(
    pair =>
      Array.isArray(pair) &&
      pair.length === 2 &&
      profile.sources?.includes(pair[0]) &&
      typeof pair[0] === 'string' &&
      safeExcerpt(pair[0], pair[0]) &&
      (!source || source === pair[0]) &&
      !isTestFile(pair[0]) &&
      pair[0].endsWith('.py') &&
      snapshot.files.has(pair[0]) &&
      Number.isSafeInteger(pair[1]) &&
      pair[1] > 0 &&
      pair[1] <= snapshot.files.get(pair[0]).bytes.toString('utf8').split('\n').length
  );
  if (!hits.length) throw held();
  if (source) {
    const [before] = await runCase('baseline', priorSha);
    if (before.length) throw held();
    return {
      sha,
      reproduced: true,
      strategy: 'production',
      experiment: 'prior-source',
      assertions,
      lines,
      affected: failed,
      residual: [],
      locations: hits,
      comparison: 'passed'
    };
  }
  const [control] = await runCase('control');
  // Separate residual assertions from the ones that respond to the input change.
  if (control.some(n => !failed.includes(n)) || control.length >= failed.length) throw held();
  const affected = failed.filter(n => !control.includes(n));
  if (!affected.length) throw held();
  return {
    sha,
    reproduced: true,
    strategy: 'production',
    experiment: 'extra-fields',
    assertions,
    lines,
    affected,
    residual: control,
    locations: hits,
    comparison: control.length ? 'residual' : 'passed'
  };
}
