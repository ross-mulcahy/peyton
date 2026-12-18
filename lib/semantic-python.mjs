// Fixed, isolated parser. The project is data only: never import it, evaluate
// expressions, load its environment or put its text on a command line.
export const inspectPython = String.raw`
import ast, json, pathlib, textwrap
from collections import Counter
def read(name):
    return pathlib.Path(name).read_bytes().decode('utf-8')

def constants(tree):
    result = {}
    stores = Counter(n.id for n in ast.walk(tree) if isinstance(n, ast.Name) and isinstance(n.ctx, ast.Store))
    for node in tree.body:
        if isinstance(node, ast.Assign) and len(node.targets)==1 and isinstance(node.targets[0],ast.Name):
            name=node.targets[0].id
            if (name.isupper() and isinstance(node.value,ast.Constant)
                and isinstance(node.value.value,str) and stores[name]==1):
                result[name]=node.value.value
    return result

def key(node, names):
    if isinstance(node,ast.Constant) and isinstance(node.value,str):
        return node.value
    if isinstance(node,ast.Name):
        return names.get(node.id)

def validate(tree):
    names=constants(tree)
    for node in ast.walk(tree):
        if isinstance(node,(ast.Module,ast.ClassDef,ast.FunctionDef,ast.AsyncFunctionDef)):
            defs=[n.name for n in node.body if isinstance(n,(ast.FunctionDef,ast.AsyncFunctionDef)) and not n.decorator_list]
            if len(defs)!=len(set(defs)): raise ValueError('duplicate function')
        if isinstance(node,ast.Dict):
            known=[key(k,names) for k in node.keys]
            keys=[k for k in known if k is not None]
            if len(keys)!=len(set(keys)):
                raise ValueError('duplicate')
    return names

# A region can contain several entries on one line. Keep each expression
# verbatim and use its actual dictionary key, including literal aliases.
def entries(part,names):
    if not part: return {}
    if '#' in part or not part.rstrip().endswith(','): raise ValueError()
    fragment='{\n'+part+'}'
    node=ast.parse(fragment,mode='eval').body
    if not isinstance(node,ast.Dict) or len(node.keys)>128: raise ValueError()
    out={}
    for k,v in zip(node.keys,node.values):
        label=key(k,names)
        if label is None or label in out or not all(isinstance(n,(ast.Tuple,ast.List,ast.Load,ast.Constant,ast.Name)) for n in ast.walk(v)):
            raise ValueError()
        if any(isinstance(n,ast.Name) and n.id not in names for n in ast.walk(v)): raise ValueError()
        out[label]=ast.get_source_segment(fragment,k)+': '+ast.get_source_segment(fragment,v)
    return out

def functions(part):
    if not part: return {}
    source=textwrap.dedent(part)
    tree=ast.parse(source)
    if not tree.body or tree.body[0].lineno!=1 or '#' in part or len(tree.body)>32: raise ValueError()
    out={}
    lines=part.splitlines(keepends=True)
    for i,node in enumerate(tree.body):
        if (not isinstance(node,(ast.FunctionDef,ast.AsyncFunctionDef)) or node.name in out or
            node.decorator_list or node.args.defaults or any(node.args.kw_defaults)): raise ValueError()
        end=tree.body[i+1].lineno-1 if i+1<len(tree.body) else len(lines)
        out[node.name]=''.join(lines[node.lineno-1:end])
    return out

def reconcile(parts, tables, kind):
    base,a,b=tables
    # Never infer a rename or pick a side on delete/change or reordering.
    if any(list(side)[:len(base)]!=list(base) for side in [a,b]): return {}
    out=[]
    for label in dict.fromkeys([*base,*a,*b]):
        x,y,z=base.get(label),a.get(label),b.get(label)
        if y!=z and y!=x and z!=x:
            return {'hazard':'key' if kind=='mapping' else 'function'}
        out.append(z if y==x else y)
    if not out: return {}
    if kind=='mapping':
        first=next(p for p in parts if p)
        indent=first[:len(first)-len(first.lstrip())]
        code=''.join(indent+v+',\n' for v in out)
    else:
        code=''.join(out)
    return {'code':code,'rule':kind}

# A fragment that looks like code inside a docstring is not a declaration.
def located(part,index,kind):
    if not part: return True
    source=sources[index]
    start=source.find(part)
    if start<0 or source.find(part,start+1)>=0: return False
    line=source.count('\n',0,start)+1
    return line in locations[index][kind]

def locations_for(tree):
    return {'mapping':{k.lineno for node in ast.walk(tree) if isinstance(node,ast.Dict) for k in node.keys if k},
            'function':{n.lineno for n in ast.walk(tree) if isinstance(n,(ast.FunctionDef,ast.AsyncFunctionDef))}}

# Only trace new, numeric fixture identities. A literal may move when the
# other ticket assigned the same identity through an immutable named key.
def fixture_refs(parts):
    if parts[0]: return
    for side,peer in ((1,2),(2,1)):
        if not parts[side] or not parts[peer]: continue
        def mapping(index):
            line=sources[index].count('\n',0,sources[index].index(parts[index]))+1
            for n in trees[index].body:
                if (isinstance(n,ast.Assign) and len(n.targets)==1 and isinstance(n.targets[0],ast.Name)
                    and isinstance(n.value,ast.Dict) and n.lineno<line<n.end_lineno):
                    return n.targets[0].id,n.value
            return '',None
        name,table=mapping(side)
        other,alias_table=mapping(peer)
        if not name or name!=other or not name.startswith(('DEMO_','FIXTURE_','SAMPLE_')): continue
        ids=[k.value for k in table.keys if isinstance(k,ast.Constant) and isinstance(k.value,str)
             and k.value.isascii() and k.value.isdigit() and 0<len(k.value)<=6
             and k.value[0]!='0' and k.value not in scopes[0].values()]
        found=[(k.id,scopes[peer][k.id]) for k in alias_table.keys if isinstance(k,ast.Name)
               and k.id.endswith(('_UID','_ID')) and scopes[peer].get(k.id) in ids]
        if len(found)!=1: continue
        alias,value=found[0]
        if alias in scopes[0] or alias in scopes[side]: continue
        if any(isinstance(n,ast.Constant) and n.value==value for n in ast.walk(trees[0])): continue
        if any(isinstance(n,ast.Name) and n.id==alias for n in ast.walk(trees[side])): continue
        allowed=set()
        tree=trees[side]
        for n in tree.body:
            if (isinstance(n,ast.Assign) and len(n.targets)==1 and isinstance(n.targets[0],ast.Name)
                and n.targets[0].id.startswith(name.split('_')[0]+'_') and isinstance(n.value,ast.Dict)):
                allowed.update(n.value.keys)
                for v in n.value.values:
                    if isinstance(v,ast.Tuple) and len(v.elts)==2 and isinstance(v.elts[1],(ast.List,ast.Tuple)):
                        allowed.update(v.elts[1].elts)
            if isinstance(n,ast.FunctionDef) and n.name.startswith(('smoke','check_demo')):
                for d in ast.walk(n):
                    if isinstance(d,ast.Dict):
                        for k,v in zip(d.keys,d.values):
                            if key(k,{}) in ('uid','id'): allowed.add(v)
                    if (isinstance(d,ast.Assign) and len(d.targets)==1 and isinstance(d.targets[0],ast.Name)
                        and d.targets[0].id=='expected' and isinstance(d.value,ast.Dict)):
                        for v in d.value.values:
                            if isinstance(v,ast.List): allowed.update(v.elts)
        refs=[n for n in ast.walk(tree) if isinstance(n,ast.Constant) and n.value==value]
        if not refs or len(refs)>32 or any(n not in allowed for n in refs): continue
        return dict(side=side,value=value,alias=alias,lines=sorted(n.lineno for n in refs))

# Restrict import merging to additive, absolute module-level imports.
# Preserve each side's order and refuse aliases, rebinding and removals.
def imports(parts):
    def bindings(part, i):
        if not part: return {}
        if '#' in part or ';' in part or not part.endswith('\n') or sources[i].count(part)!=1: raise ValueError()
        line=sources[i][:sources[i].index(part)].count('\n')+1
        top={n.lineno for n in trees[i].body if isinstance(n,(ast.Import,ast.ImportFrom))}
        result={}
        for node in ast.parse(part).body:
            if node.lineno+line-1 not in top or node.lineno!=node.end_lineno: raise ValueError()
            if isinstance(node,ast.Import): module=''
            elif isinstance(node,ast.ImportFrom) and not node.level and node.module!='__future__': module=node.module
            else: raise ValueError()
            for item in node.names:
                if item.asname or not item.name.isidentifier() or item.name in result: raise ValueError()
                result[item.name]=module
        return result
    base,left,right=[bindings(part,i) for i,part in enumerate(parts)]
    if not left or not right or not base.items()<=left.items() or not base.items()<=right.items(): return {}
    if any(left[k]!=right[k] for k in left.keys() & right.keys()): return {}
    additions=(left.keys()|right.keys())-base.keys()
    if not additions: return {}
    for i,side in enumerate((base,left,right)):
        for node in trees[i].body:
            if isinstance(node,(ast.Import,ast.ImportFrom)):
                for item in node.names:
                    name=item.asname or item.name.split('.')[0]
                    if name=='*' or (name in additions and (name not in side or node.lineno not in import_lines(parts[i],i))):
                        return {}
            elif any((isinstance(n,ast.Name) and isinstance(n.ctx,ast.Store) and n.id in additions) or
                     (isinstance(n,(ast.FunctionDef,ast.ClassDef,ast.AsyncFunctionDef)) and n.name in additions)
                     for n in ast.walk(node)):
                return {}
    extra=[('from '+module+' ' if module else '')+'import '+name+'\n'
           for name,module in right.items() if name not in left]
    return dict(code=parts[1]+''.join(extra),rule='imports')

def import_lines(part,i):
    if not part: return ()
    start=sources[i][:sources[i].index(part)].count('\n')+1
    return range(start,start+part.count('\n'))

def solve(parts):
    if any(len(part)>32768 for part in parts): return {}
    if all(not p or p.startswith(('from ','import ')) for p in parts):
        try: return imports(parts)
        except (ValueError,SyntaxError): return {}
    try:
        if all(located(p,i,'mapping') for i,p in enumerate(parts)):
            result=reconcile(parts,[entries(p,n) for p,n in zip(parts,scopes)],'mapping')
            if result.get('hazard')=='key': result['fixture']=fixture_refs(parts)
            return result
    except (ValueError,SyntaxError): pass
    try:
        if all(located(p,i,'function') for i,p in enumerate(parts)):
            return reconcile(parts,[functions(p) for p in parts],'function')
        return {}
    except (ValueError,SyntaxError): return {}

chunks=json.loads(read('regions'))
sources=[read(f) for f in ('base','left','right')]
trees=[ast.parse(s) for s in sources]
scopes=[validate(t) for t in trees]
locations=[locations_for(t) for t in trees]
result=[solve(c) for c in chunks]
if all('code' in item for item in result):
    pieces=json.loads(read('pieces'))
    source=pieces[0]+''.join(item['code']+p for item,p in zip(result,pieces[1:]))
    validate(ast.parse(source))
print(json.dumps(result))
`;
