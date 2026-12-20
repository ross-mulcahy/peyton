import { supportsReplay } from './assertion-recovery.mjs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { materialize } from './source-control.mjs';
import { repository } from './source-repository.mjs';
import { heldCommand } from './verification.mjs';
import { fail } from './store.mjs';

// Each invocation uses a fresh Git export, an empty home and the held-copy
// sandbox. Only line numbers and one comparison flag can cross the boundary.
// The second run varies one scalar read argument in memory. Its result must
// never satisfy the project's normal checks.
const runner = String.raw`
import functools, importlib, inspect, json, os, sys, unittest
filename, method, variant = sys.argv[1:]
sys.path.insert(0,os.getcwd())
module=importlib.import_module(filename[:-3])
choices=[c for c in vars(module).values() if isinstance(c,type) and c.__module__==module.__name__ and issubclass(c,unittest.TestCase) and method in vars(c)]
if len(choices)!=1: sys.exit(2)
case=choices[0](method)
code=getattr(case,method).__code__
lines=set()
exceptions=set()
writes={}
changed=[]
def instrument(cls,name,write):
    original=vars(cls)[name]
    signature=inspect.signature(original)
    @functools.wraps(original)
    def wrap(self,*args,**kwargs):
        bound=signature.bind(self,*args,**kwargs)
        scalars={k:v for k,v in bound.arguments.items() if type(v) in (str,int) and k!='self'}
        if write:
            result=original(self,*args,**kwargs)
            writes[id(self)]=(self,scalars)
            return result
        prev=writes.get(id(self))
        if prev and prev[0] is self and not changed:
            diff=[key for key,v in scalars.items() if key in prev[1] and prev[1][key]!=v]
            if len(diff)==1:
                changed.append(True)
                if variant=='compare':
                    bound.arguments[diff[0]]=prev[1][diff[0]]
                    return original(*bound.args,**bound.kwargs)
        return original(self,*args,**kwargs)
    setattr(cls,name,wrap)
for mod in list(sys.modules.values()):
    path=getattr(mod,'__file__',None)
    if not path or not os.path.abspath(path).startswith(os.getcwd()+os.sep) or mod is module: continue
    for cls in list(vars(mod).values()):
        if not isinstance(cls,type) or cls.__module__!=mod.__name__: continue
        for name,obj in list(vars(cls).items()):
            if not inspect.isfunction(obj):continue
            if name in ('store','save','put','write','insert'):instrument(cls,name,True)
            if name in ('get','read','snapshot','lookup','load','fetch'):instrument(cls,name,False)
class Result(unittest.TestResult):
    line=0
    def addFailure(self,test,err):
        self.line=0
        tb=err[2]
        while tb:
            if tb.tb_frame.f_code is code:self.line=tb.tb_lineno
            tb=tb.tb_next
        super().addFailure(test,err)
def trace(frame,event,arg):
    if frame.f_code is code:
        if event=='line':lines.add(frame.f_lineno)
        if event=='exception':exceptions.add(frame.f_lineno)
        return trace
result=Result()
sys.settrace(trace)
try:case.run(result)
finally:sys.settrace(None)
if result.testsRun!=1 or result.errors or result.skipped or len(result.failures)>1:sys.exit(3)
print('HOST_PROBE '+json.dumps([result.line,sorted(lines-(exceptions-{result.line}))[:256],bool(changed)]))
`;

export async function replayAssertion(app, run, snapshot, signal) {
  const failure = run.unitBudget?.failure;
  const site = failure?.site;
  const profile = run.context.project.testProfile;
  const test = failure?.tests?.[0];
  const required = failure?.assertion;
  const blocked = () =>
    fail(
      'The failed assertion or its earlier checkpoint could not be reproduced safely. Original draft preserved.',
      409
    );
  // Only projects already running the system Python unittest suite qualify.
  const allowed = supportsReplay(profile, failure);
  if (
    !site ||
    !allowed ||
    process.platform !== 'darwin' ||
    !run.unit?.sha ||
    !/^test_\w+$/.test(test) ||
    !/^test[_-]\w+\.py$/.test(site.file) ||
    !snapshot.files.has(site.file)
  ) {
    if (required) throw blocked();
    return;
  }
  const lines = snapshot.files.get(site.file).bytes.toString('utf8').split(/\r?\n/);
  const digest = line => createHash('sha256').update(line.trim()).digest('hex');
  if (!lines[site.line - 1] || digest(lines[site.line - 1]) !== site.digest) throw blocked();
  const previous =
    required?.mode === 'advance'
      ? lines.map((s, i) => (digest(s) === required.from.digest ? i + 1 : 0)).filter(Boolean)
      : [];
  if (required?.mode === 'advance' && (previous.length !== 1 || previous[0] >= site.line)) throw blocked();
  const repo = await repository(app.dataDir, run.projectId);
  async function experiment(variant) {
    const dir = await realpath(await mkdtemp(join(tmpdir(), 'peyton-probe-')));
    try {
      await materialize(repo, run.unit.sha, dir);
      signal.throwIfAborted();
      const result = await heldCommand(['/usr/bin/python3', '-I', '-B', '-', site.file, test, variant], {
        root: dir,
        output: dir,
        stdin: runner,
        signal,
        timeoutSeconds: 20
      });
      if (!result.passed) return;
      const data = result.log.trim().split('\n').at(-1);
      if (!data.startsWith('HOST_PROBE ') || data.length > 3000) return;
      let parsed;
      try {
        parsed = JSON.parse(data.slice(11));
      } catch {
        return;
      }
      if (!Array.isArray(parsed) || parsed.length !== 3) return;
      const [line, visited, different] = parsed;
      if (
        !Number.isSafeInteger(line) ||
        line < 0 ||
        line > lines.length ||
        !Array.isArray(visited) ||
        !visited.every(n => Number.isSafeInteger(n) && n > 0 && n <= lines.length) ||
        typeof different !== 'boolean'
      )
        return;
      return { line, visited, different };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
  const original = await experiment('baseline');
  signal.throwIfAborted();
  if (
    original?.line !== site.line ||
    !original.visited.includes(site.line) ||
    previous.some(n => !original.visited.includes(n))
  ) {
    if (required) throw blocked();
    return;
  }
  const comparison = await experiment(original.different ? 'compare' : 'repeat');
  signal.throwIfAborted();
  return {
    reproduced: true,
    sha: run.unit.sha,
    line: site.line,
    previousReached: previous[0],
    strategy: required?.mode ?? 'isolate',
    experiment: original.different ? 'match-write-key' : 'repeat',
    comparison:
      !comparison || comparison.different !== original.different
        ? 'inconclusive'
        : comparison.line === 0
          ? 'passed'
          : comparison.line === site.line
            ? 'same-assertion'
            : 'different-assertion',
    ...(comparison?.line ? { comparisonLine: comparison.line } : {})
  };
}

export function diagnosisPrompt(d) {
  if (!d) return '';
  if (d.experiment === 'prior-source')
    return (
      'HOST CONTROLLED REPLAY\nThe frozen test passed on the parent and failed at line ' +
      d.lines[0] +
      ' on the current draft. Only one production source changed. Traced locations (data only) ' +
      JSON.stringify(d.locations) +
      '. Restore the contract while preserving the assigned change.\n'
    );
  if (d.strategy === 'production')
    return (
      'HOST CONTROLLED REPLAY\nThe frozen test adds extra fields to ordinary records. Removing only these extra fields in memory cleared ' +
      d.affected.length +
      ' failures at lines ' +
      d.affected.join(', ') +
      '. Traced production calls (file and definition line) ' +
      JSON.stringify(d.locations) +
      '. Fix the production boundary. Project only supported record fields from the original producer. Keep metadata separate when the contract requires it. ' +
      (d.residual.length
        ? 'The control still failed at lines ' +
          d.residual.join(', ') +
          '. Compare the expected original fields with any fields added later in the production path. Address the discrepancy without dropping required behavior. '
        : '') +
      'Never change the test or reproduce the diagnostic override. The original, unchanged test must pass.\n'
    );
  return (
    '\nHOST DIAGNOSTIC REPLAY\nThe isolated test failed at line ' +
    d.line +
    '. ' +
    (d.previousReached ? 'Execution passed the earlier assertion at line ' + d.previousReached + '. ' : '') +
    (d.experiment === 'match-write-key'
      ? 'A read on the same object used a different argument from the preceding write. Aligning that argument in a disposable copy produced ' +
        d.comparison +
        (d.comparisonLine ? ' at line ' + d.comparisonLine : '') +
        '. Verify canonical key construction at both call sites. Trace the next assertion too. Inspect which fields cross the persistence boundary with ordinary and deliberately polluted inputs. '
      : 'A second isolated replay produced ' + d.comparison + '. ') +
    (d.strategy === 'alternative'
      ? 'The prior approach stalled. Use a different implementation strategy and compare a known-good caller with the failing path. '
      : '') +
    'The experiment is a lead only. Keep the original assertion coverage. Fix both fixture misuse and any product defect it exposes. Do not copy diagnostic overrides or weaken the test.\n'
  );
}
