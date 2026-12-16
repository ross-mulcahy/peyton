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

def solve(parts):
    if any(len(part)>32768 for part in parts): return {}
    try:
        if all(located(p,i,'mapping') for i,p in enumerate(parts)):
            return reconcile(parts,[entries(p,n) for p,n in zip(parts,scopes)],'mapping')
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
