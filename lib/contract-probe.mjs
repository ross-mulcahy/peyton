import { heldCommand } from './verification.mjs';
import { safeExcerpt } from './build-source.mjs';
import { fail } from './store.mjs';

// Compare equality failures in the original unittest methods without
// returning rows, messages or arbitrary operands to the orchestrator.
// An expected field value must come from an existing literal assertion in
// an independent test and be present in the draft fixture as well.
const probe = String.raw`
import unittest, sys, os, ast, json, inspect, re
sys.path.insert(0,os.getcwd())
mode, target, *wanted=sys.argv[1:]
def cases(group):
    for item in group:
        if isinstance(item,unittest.TestSuite):yield from cases(item)
        elif item._testMethodName in wanted:yield item
tests=list(cases(unittest.defaultTestLoader.discover('.')))
if sorted(c._testMethodName for c in tests)!=sorted(wanted):sys.exit(1)
def literal(node):
    if isinstance(node,ast.Constant) and type(node.value) in (str,int,bytes):
        return node.value.decode('ascii','ignore') if type(node.value)==bytes else node.value
seen=[]
errors=[]
original=unittest.TestCase.assertEqual
def equality(self,a,b,*args,**kwargs):
    if type(a)==list and type(b)==list and len(a)==len(b) and a and a!=b:
        small,large=(a,b) if mode=='missing' else (b,a)
        if all(type(x)==dict for x in a+b):
            delta=set(large[0])-set(small[0])
            if len(delta)==1:
                key=next(iter(delta))
                if all(set(y)==set(x)|delta and key not in x and all(x[k]==y[k] for k in x) for x,y in zip(small,large)):
                    seen.append((self._testMethodName,key,[x[key] for x in large],sorted(set.intersection(*(set(x) for x in small)))))
    return original(self,a,b,*args,**kwargs)
unittest.TestCase.assertEqual=equality
class Result(unittest.TestResult):
    def record(self,test,err):
        method=getattr(test,test._testMethodName).__code__
        tb=err[2]
        while tb:
            if tb.tb_frame.f_code is method:
                errors.append(tb.tb_lineno)
                return
            tb=tb.tb_next
        sys.exit(2)
    def addFailure(self,test,err):
        self.record(test,err)
        super().addFailure(test,err)
    def addSubTest(self,test,subtest,err):
        if err:self.record(test,err)
        super().addSubTest(test,subtest,err)
r=Result()
unittest.TestSuite(tests).run(r)
if r.errors or r.skipped or r.expectedFailures or r.unexpectedSuccesses or len(errors)!=len(r.failures):sys.exit(3)
out={'lines':sorted(errors)}
if mode=='missing':
    if sorted(x[0] for x in seen)!=sorted(wanted) or len(errors)!=len(wanted) or len(set(x[1] for x in seen))!=1:sys.exit(4)
    key=seen[0][1]
    fixture=ast.parse(open(target,encoding='utf8').read())
    constants=[literal(x) for x in ast.walk(fixture) if isinstance(x,ast.Constant)]
    refs=set()
    for test in tests:
        tree=ast.parse(open(inspect.getfile(getattr(test,test._testMethodName)),encoding='utf8').read())
        method=next(f for f in ast.walk(tree) if isinstance(f,ast.FunctionDef) and f.name==test._testMethodName)
        for n in ast.walk(method):
            if isinstance(n,ast.Call) and isinstance(n.func,ast.Attribute) and n.func.attr=='assertEqual' and len(n.args)==2:
                left,right=n.args
                if isinstance(left,ast.Subscript) and literal(getattr(left.slice,'value',left.slice) if type(left.slice).__name__=='Index' else left.slice)==key:
                    v=literal(right)
                    if v in constants and any(v in row[2] for row in seen):refs.add(v)
    if len(refs)!=1:sys.exit(5)
    out.update(key=key,expected=refs.pop(),fields=sorted(set.intersection(*(set(row[3]) for row in seen))))
if mode=='residual':
    if len(seen)!=1 or len(errors)!=1 or len(set(seen[0][2]))!=1:sys.exit(6)
    out.update(key=seen[0][1],expected=seen[0][2][0])
print('CONTRACT '+json.dumps(out))
`;

export const publicField = k =>
  typeof k === 'string' &&
  /^[a-zA-Z_]\w{0,47}$/.test(k) &&
  safeExcerpt('field', k) &&
  !/auth|token|key|session|signature|cookie/i.test(k);

export async function witness(root, mode, file, tests, signal) {
  const held = () => fail('The check comparison did not identify a unique, independently supported expectation.', 409);
  const r = await heldCommand(['/usr/bin/python3', '-I', '-B', '-', mode, file, ...tests], {
    root,
    output: root,
    signal,
    stdin: probe,
    timeoutSeconds: 40
  });
  signal.throwIfAborted();

  const line = r.log.trim().split('\n').at(-1);
  if (!r.passed || !line?.startsWith('CONTRACT ') || line.length > 2000) throw held();
  const data = JSON.parse(line.slice(9));
  if (!Array.isArray(data?.lines) || !data.lines.every(x => Number.isSafeInteger(x) && x > 0)) throw held();
  if (mode === 'negative') return { lines: data.lines };

  if (
    !publicField(data.key) ||
    !(typeof data.expected === 'string' || Number.isSafeInteger(data.expected)) ||
    !/^\d{1,8}$/.test(String(data.expected)) ||
    (mode === 'missing' && (!Array.isArray(data.fields) || !data.fields.length || !data.fields.every(publicField)))
  )
    throw held();
  return { key: data.key, expected: data.expected, fields: data.fields, lines: data.lines };
}
