// Fixed offline parser. No project imports, expression evaluation or test execution.
export const expectationPython = String.raw`
import ast, json, pathlib, re
from html.parser import HTMLParser
from collections import Counter

def tests(tree):
    result={}
    for owner in [tree]+[n for n in tree.body if isinstance(n,ast.ClassDef)]:
        for fn in owner.body:
            if isinstance(fn,(ast.FunctionDef,ast.AsyncFunctionDef)) and fn.name.startswith('test_'):
                key=(getattr(owner,'name',''),fn.name)
                if key in result: raise ValueError('duplicate test')
                if isinstance(owner,ast.ClassDef):
                    fn.decorator_list=owner.decorator_list+fn.decorator_list
                result[key]=fn
    return result

def assertions(n):
    return [x for x in ast.walk(n) if isinstance(x,ast.Assert) or
        (isinstance(x,ast.Call) and isinstance(x.func,ast.Attribute) and x.func.attr.startswith('assert'))]

def protections(fn):
    # A new positive assertion cannot substitute for a negative control.
    protected=Counter()
    for x in assertions(fn):
        op='assert' if isinstance(x,ast.Assert) else x.func.attr
        negative=isinstance(x,ast.Assert) and any(isinstance(v,(ast.Not,ast.NotIn,ast.NotEq,ast.IsNot)) for v in ast.walk(x))
        key=ast.dump(x) if negative or op.startswith(('assertNot','assertRaises','assertFalse','assert_not')) else op
        protected[key]+=1
    return protected

def disabled(n):
    return any(isinstance(x,(ast.Name,ast.Attribute)) and getattr(x,'id',getattr(x,'attr',None))
        in {'skip','skipIf','skipUnless','skipTest','xfail','expectedFailure'} for x in ast.walk(n))

def literal(x):
    return isinstance(x,ast.Constant) and type(x.value) in (str,int) and len(str(x.value))<=128

# Only calls to a uniquely imported name with one literal argument qualify.
def cases(tree,module,items):
    imported={a.name for n in tree.body if isinstance(n,ast.ImportFrom) and not n.level and n.module==module
              for a in n.names if not a.asname}
    counts=Counter(a.asname or a.name for n in tree.body if isinstance(n,(ast.Import,ast.ImportFrom)) for a in n.names)
    # Ignore wildcard imports and ambiguous local bindings.
    if counts['*']:return {}
    shadows={x.id for x in ast.walk(tree) if isinstance(x,ast.Name) and isinstance(x.ctx,ast.Store)}
    shadows.update(x.arg for x in ast.walk(tree) if isinstance(x,ast.arg))
    shadows.update(x.name for x in ast.walk(tree) if isinstance(x,(ast.FunctionDef,ast.AsyncFunctionDef,ast.ClassDef)))
    result={}
    for fn in items.values():
        if fn.decorator_list or disabled(fn): continue
        for line in fn.body:
            if isinstance(line,ast.Assert) and isinstance(line.test,ast.Compare) and len(line.test.ops)==1 and isinstance(line.test.ops[0],ast.Eq):
                a,b=line.test.left,line.test.comparators[0]
            elif (isinstance(line,ast.Expr) and isinstance(line.value,ast.Call) and isinstance(line.value.func,ast.Attribute)
                 and isinstance(line.value.func.value,ast.Name) and line.value.func.value.id=='self'
                 and line.value.func.attr=='assertEqual' and len(line.value.args)==2):
                a,b=line.value.args
            else: continue
            if literal(a): a,b=b,a
            if not (literal(b) and isinstance(a,ast.Call) and isinstance(a.func,ast.Name) and a.func.id in imported
                    and counts[a.func.id]==1 and len(a.args)==1 and not a.keywords and literal(a.args[0])): continue
            name=a.func.id
            if name in shadows:continue
            result.setdefault(name,[]).append((a.args[0].value,b.value,line.lineno))
    return result

# Match a plain module-level function containing only one lookup. A repair
# copies disjoint additions from the source variants, never from test literals.
def lookup(source,name):
    tree=ast.parse(source)
    defs=[n for n in tree.body if isinstance(n,ast.FunctionDef) and n.name==name]
    if len(defs)!=1 or any(isinstance(n,ast.Name) and n.id==name and isinstance(n.ctx,ast.Store) for n in ast.walk(tree)):return
    f=defs[0]
    if (f.decorator_list or len(f.args.args)!=1 or f.args.defaults or f.args.kwonlyargs or f.args.vararg
        or f.args.kwarg or f.args.posonlyargs or len(f.body)!=1 or not isinstance(f.body[0],ast.Return)):return
    ret=f.body[0]
    call=ret.value
    if not (isinstance(call,ast.Call) and isinstance(call.func,ast.Attribute) and call.func.attr=='get'
        and isinstance(call.func.value,ast.Dict) and not call.keywords and len(call.args)==2
        and isinstance(call.args[0],ast.Name) and call.args[0].id==f.args.args[0].arg and literal(call.args[1])):return
    d=call.func.value
    if len(d.keys)>64 or not all(literal(v) for v in d.keys+d.values):return
    data={k.value:v.value for k,v in zip(d.keys,d.values)}
    if len(data)!=len(d.keys):return
    lines=source.splitlines(keepends=True)
    if ret.lineno!=ret.end_lineno or ret.lineno!=f.lineno+1:return
    return data,call.args[1].value,lines[ret.lineno-1],lines[f.lineno-1],f.args.args[0].arg

def merge_lookup(name,checks,data):
    tables=[lookup(s,name) for s in data['sources']]
    if not all(tables) or len({(t[1],t[3]) for t in tables})!=1:return
    base,left,right=[t[0] for t in tables]
    extra=[set(t)-set(base) for t in (left,right)]
    if not all(extra) or extra[0]&extra[1] or any(list(t.items())[:len(base)]!=list(base.items()) for t in (left,right)):return
    merged={**left,**right}
    if len(merged)>64 or not (extra[0]|extra[1])<=set(checks) or any(merged.get(k,tables[0][1])!=v for k,v in checks.items()):return
    rows=[t[2] for t in tables]
    if any(s.count(r)!=1 or '#' in r or not r.startswith('    return ') for s,r in zip(data['sources'],rows)):return
    for slot in data['slots']:
        if [slot[k] for k in ('base','left','right')]==rows:
            return dict(index=slot['index'],code='    return '+repr(merged)+'.get('+tables[0][4]+', '+repr(tables[0][1])+')\n')

# A fixed vocabulary prevents copying markup, literal values or arbitrary test
# text to a model. An omission is a review signal, not proof of a failure.
class Features(HTMLParser):
    def __init__(self):
        super().__init__()
        self.attrs=set()
    def handle_starttag(self,tag,attrs):
        if tag not in ('table','td','th','tr','div','span','p','h1','h2'):return
        for key,value in attrs:
            if tag=='table' and key in ('cellpadding','cellspacing') and re.fullmatch(r'[0-9]{1,2}',value or ''):
                self.attrs.add((tag,key))
            if key=='style':
                for part in (value or '').split(';'):
                    k,sep,v=part.partition(':')
                    if (sep and k.strip().lower() in ('font-size','width','height','padding','margin')
                        and re.fullmatch(r'(?:0|[0-9]{1,3}(?:px|%|em|rem))',v.strip())):
                        self.attrs.add((tag,'style.'+k.strip().lower()))
def tags(s):
    parser=Features()
    if isinstance(s,str) and len(s)<16384 and '<' in s: parser.feed(s)
    return parser.attrs

def markup(fn):
    inputs=set()
    exact=set()
    positive=set()
    for x in ast.walk(fn):
        if not isinstance(x,ast.Call) or not isinstance(x.func,ast.Attribute) or not x.args:continue
        if x.func.attr in ('set_content','add_alternative') and any(k.arg=='subtype' and getattr(k.value,'value',None)=='html' for k in x.keywords):
            inputs.update(tags(getattr(x.args[0],'value',None)))
        if x.func.attr=='assertEqual' and len(x.args)>=2:
            for a in x.args[:2]:
                val=getattr(a,'value',None)
                if isinstance(val,str) and re.search(r'<[a-zA-Z]',val):exact.add(val)
        if x.func.attr=='assertIn':positive.update(tags(getattr(x.args[0],'value',None)))
    for loop in fn.body:
        if (isinstance(loop,ast.For) and isinstance(loop.target,ast.Name) and isinstance(loop.iter,(ast.List,ast.Tuple))
            and any(isinstance(x,ast.Call) and isinstance(x.func,ast.Attribute) and x.func.attr=='assertIn'
                    and x.args and isinstance(x.args[0],ast.Name) and x.args[0].id==loop.target.id for x in ast.walk(loop))):
            for v in loop.iter.elts:positive.update(tags(getattr(v,'value',None)))
    expected=set().union(*(tags(s) for s in exact))
    return (inputs-expected if exact else set()),positive|expected

def inspect(data):
    tree=ast.parse(data['merged'])
    before=tests(ast.parse(data['base']))
    after=tests(tree)
    result=dict(count=len(after),assertions=sum(len(assertions(n)) for n in after.values()),findings=[],fixed=[],lookups=[])
    if max(len(before),len(after))>500:raise ValueError('too many tests')
    for key,n in before.items():
        other=after.get(key)
        if not other or protections(n)-protections(other) or (disabled(other) and not disabled(n)):
            result['blocked']='coverage'
            return result
    if any(key not in before and disabled(n) for key,n in after.items()):
        result['blocked']='coverage'
        return result
    groups=cases(tree,data['module'],after)
    if len(groups)>32:raise ValueError('too many functions')
    for name,rows in groups.items():
        if 'candidate' in data:
            if name not in data['lookups']:continue
        elif not all(lookup(source,name) for source in data['sources']):continue
        result['lookups'].append(name)
        values={}
        for k,v,line in rows:
            if k in values and values[k][0]!=v:
                result['blocked']='incompatible'
                result['lines']=[values[k][1],line]
                return result
            values[k]=(v,line)
        if 'candidate' in data:
            t=lookup(data['candidate'],name)
            if not t:
                result['blocked']='unverified'
                return result
            for k,v,line in rows:
                if t[0].get(k,t[1])!=v:
                    result['blocked']='regression'
                    result['lines']=[line]
                    return result
        else:
            fixed=merge_lookup(name,dict((k,v[0]) for k,v in values.items()),data)
            if fixed:result['fixed'].append(fixed)
    changed=[fn for key,fn in after.items() if not disabled(fn) and
             (key not in before or ast.dump(before[key])!=ast.dump(fn))]
    checks=[(fn,*markup(fn)) for fn in after.values() if not disabled(fn)]
    for fn,missing,_ in checks:
        if fn not in changed or not missing:continue
        peer=next((other for other,_,kept in checks if fn!=other and (missing&kept or
            any(k.startswith('style.') and k in {v for _,v in kept} for _,k in missing))),None)
        if not peer:continue
        fields=sorted({key for tag,key in missing})
        if len(result['findings'])>=8:break
        if fields:result['findings'].append(dict(line=fn.lineno,peer=peer.lineno,fields=fields,
            policy=any(k.startswith('style.') for k in fields) and data['restricted']))
    if 'candidate' in data and result['findings']:
        # Key locations are corroborating evidence only. No inference of
        # runtime reachability from the occurrence of a declaration.
        locations={}
        for node in ast.walk(ast.parse(data['candidate'])):
            if isinstance(node,ast.Dict): keys=node.keys
            elif isinstance(node,ast.For) and isinstance(node.iter,(ast.List,ast.Tuple)): keys=node.iter.elts
            else: continue
            for key in keys:
                if isinstance(key,ast.Constant) and isinstance(key.value,str):locations.setdefault(key.value,key.lineno)
        for finding in result['findings']:
            finding['sourceLines']=sorted({locations[k] for field in finding['fields'] for k in [field.split('.')[-1]] if k in locations})
    return result

print(json.dumps(inspect(json.loads(pathlib.Path('expectations.json').read_text()))))
`;
