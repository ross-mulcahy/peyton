// Fixed parser only. Neither ticket nor the reconstructed module is imported.
export const pythonLinks = String.raw`
import ast, json, pathlib, textwrap
read=lambda n: pathlib.Path(n).read_bytes().decode('utf-8')
def shape(n): return ast.dump(n,include_attributes=False)
def plain(n):
    a=n.args
    return (not n.decorator_list and not n.returns and not a.posonlyargs and not a.defaults
            and not a.vararg and not a.kwarg and not a.kwonlyargs and all(not x.annotation for x in a.args))
def signature(n): return [x.arg for x in n.args.args]

# Only one module-level definition, one directly named call and no escaped
# references. Indirect, decorated or dynamically unpacked calls stay disputed.
def inspect(source,name):
    tree=ast.parse(source)
    defs=[n for n in ast.walk(tree) if isinstance(n,(ast.FunctionDef,ast.AsyncFunctionDef,ast.ClassDef)) and n.name==name]
    refs=[n for n in ast.walk(tree) if isinstance(n,ast.Name) and n.id==name]
    if (len(defs)!=1 or defs[0] not in tree.body or not isinstance(defs[0],ast.FunctionDef)
        or len(refs)!=1 or not plain(defs[0]) or any(isinstance(n,ast.arg) and n.arg==name for n in ast.walk(tree))): return
    parents={child:n for n in ast.walk(tree) for child in ast.iter_child_nodes(n)}
    call=parents[refs[0]]
    if not isinstance(call,ast.Call) or call.func!=refs[0] or call.keywords or len(call.args)!=len(signature(defs[0])): return
    if not all(isinstance(a,ast.Name) or (isinstance(a,ast.Attribute) and isinstance(a.value,ast.Name)) for a in call.args): return
    owner=call
    while owner in parents and not isinstance(owner,ast.FunctionDef): owner=parents[owner]
    if not isinstance(owner,ast.FunctionDef) or owner==defs[0]: return
    return defs[0],call,owner

def header(part,name):
    lines=part.splitlines(keepends=True)
    index=next(i for i,s in enumerate(lines) if s.startswith('def '+name+'('))
    prefix=''.join(lines[:index])
    helpers=ast.parse(prefix).body
    if not all(isinstance(n,ast.FunctionDef) and plain(n) for n in helpers): raise ValueError()
    return prefix,[n.name for n in helpers],ast.parse(textwrap.dedent(''.join(lines[index+1:]))).body

# If both tickets append disjoint positional inputs to the same direct
# call, preserve both parameter/argument pairs in the same order. No
# statement other than a declaration or arguments is replaced.
def appended(rows,slot,defs,owners,params,args,calls,name):
    sides=['base','left','right']
    if not params[0] or len({tuple(signature(n)) for n in owners})!=1: return
    callrow=next((r for r in rows if r!=slot and r['base'].count(ast.unparse(calls[0]))==1),None)
    if not callrow: return
    merged=list(params[0])
    actual=list(args[0])
    for i,k in enumerate(sides):
        if slot[k]!='def '+name+'('+', '.join(params[i])+'):\n': return
        if callrow['base'].replace(ast.unparse(calls[0]),ast.unparse(calls[i]))!=callrow[k]: return
        if i==0: continue
        if params[i][:len(params[0])]!=params[0] or args[i][:len(args[0])]!=args[0]: return
        more=params[i][len(params[0]):]
        values=args[i][len(args[0]):]
        if not more or len(more)>4 or set(more)&set(merged) or any(v not in signature(owners[i]) for v in values): return
        merged.extend(more)
        actual.extend(values)
    target=name+'('+', '.join(actual)+')'
    return dict(name=name,owner=owners[0].name,params=merged,args=actual,helpers=[],old=None,new=target,
        fixed=[dict(index=slot['index'],code='def '+name+'('+', '.join(merged)+'):\n'),
               dict(index=callrow['index'],code=callrow['base'].replace(ast.unparse(calls[0]),target))])

def plan(data):
    src=data['sources']
    base=ast.parse(src[0])
    rows=data['slots']
    for slot in rows:
        names=[n.name for n in base.body if isinstance(n,ast.FunctionDef) and slot['base'].startswith('def '+n.name+'(')]
        if len(names)!=1: continue
        name=names[0]
        if not all('def '+name+'(' in slot[k] for k in ('left','right')): continue
        if not all(s.count(slot[k])==1 for s,k in zip(src,('base','left','right'))): continue
        parts=[inspect(s,name) for s in src]
        if not all(parts): continue
        defs,calls,owners=zip(*parts)
        if len({n.name for n in owners})!=1: continue
        params=list(map(signature,defs))
        args=[[ast.unparse(a) for a in c.args] for c in calls]
        direct=appended(rows,slot,defs,owners,params,args,calls,name)
        if direct: return direct
        for x,y in [(1,2),(2,1)]:
            # One side moved a common conversion up into the caller, the
            # other appended arguments. Prove the conversion moved verbatim.
            if params[y][:len(params[0])]!=params[0] or args[y][:len(args[0])]!=args[0]: continue
            more=params[y][len(params[0]):]
            if not more or len(more)>4 or set(params[x])&set(more): continue
            sides=['base','left','right']
            b,h1,h2=[header(slot[sides[i]],name) for i in [0,x,y]]
            if b[0] or not b[2] or h1[2] or list(map(shape,b[2]))!=list(map(shape,h2[2])): continue
            if len(b[2])!=1 or not isinstance(b[2][0],ast.Assign) or len(b[2][0].targets)!=1: continue
            move=b[2][0]
            if not isinstance(move.targets[0],ast.Name): continue
            var=move.targets[0].id
            if var not in params[x] or args[x][params[x].index(var)]!=var: continue
            if not any(shape(z)==shape(move) and z.lineno<calls[x].lineno for z in owners[x].body): continue
            if {n.id for n in ast.walk(move) if isinstance(n,ast.Name) and n.id in params[0]} != set(params[0])-set(params[x]): continue
            if any(args[0][i]!=k for i,k in enumerate(params[0])): continue
            helpers=h1[1]+h2[1]
            if len(set(helpers))!=len(helpers) or len(helpers)>8: continue
            forwarded=args[y][len(args[0]):]
            if any(a.split('.')[0] not in signature(owners[x]) for a in forwarded): continue
            if any(isinstance(z,ast.Name) and isinstance(z.ctx,ast.Store) and z.id in more for z in ast.walk(defs[x])): continue
            # Only the appended arguments may differ at the inline call.
            callslot=next((r for r in rows if r['index']!=slot['index'] and name+'(' in r['base']),None)
            if not callslot: continue
            old=ast.unparse(calls[0])
            longer=ast.unparse(calls[y])
            if callslot['base'].count(old)!=1 or callslot['base'].replace(old,longer)!=callslot[sides[y]]: continue
            assign=next((z for z in owners[x].body if isinstance(z,ast.Assign) and z.value is calls[x]),None)
            if not assign or len(assign.targets)!=1 or not isinstance(assign.targets[0],ast.Name): continue
            use=callslot[sides[x]]
            if not use.strip() or assign.targets[0].id not in use or src[x].count(use)!=1: continue
            target=ast.unparse(calls[x])
            if ast.get_source_segment(src[x],calls[x])!=target: continue
            merged=params[x]+more
            actual=args[x]+forwarded
            return dict(name=name,owner=owners[x].name,params=merged,args=actual,helpers=helpers,
                old=target,new=name+'('+', '.join(actual)+')',
                fixed=[dict(index=slot['index'],code=h1[0]+h2[0]+'def '+name+'('+', '.join(merged)+'):\n'),
                       dict(index=callslot['index'],code=use)])
# Combine independent edits in a verified literal or ordered marker list.
def align(base,left,right):
    if not base or len(base)>min(len(left),len(right)):return
    if len(left)>len(base) and len(right)>len(base):return
    result=[]
    for b,x,y in zip(base,left,right):
        if b not in (x,y) and x!=y:return
        result.append(y if x==b else x)
    return result+left[len(base):]+right[len(base):]

def declarations(text):
    tree=ast.parse(text)
    names=set()
    for stmt in tree.body:
        if not (isinstance(stmt,ast.Assign) and len(stmt.targets)==1 and isinstance(stmt.targets[0],ast.Name)
                and stmt.targets[0].id.isupper()):return
        if stmt.targets[0].id in names and not isinstance(stmt.value,ast.DictComp):return
        names.add(stmt.targets[0].id)
        for child in ast.walk(stmt):
            if isinstance(child,ast.Call) and not (isinstance(child.func,ast.Attribute)
                and child.func.attr in ('compile','items')):return
    if names:return names,{n.id for n in ast.walk(tree) if isinstance(n,ast.Name)}

def section(slot,src,trees):
    rows=[slot[k] for k in ('base','left','right')]
    index=slot['index']
    if any(len(s)>8192 for s in rows):return
    def fixed(code,rule):return dict(index=index,code=code,rule=rule)
    def locate(i):
        if src[i].count(rows[i])!=1:return -1
        return src[i][:src[i].index(rows[i])].count('\n')+1
    if not rows[0]:
        a,b=map(declarations,rows[1:])
        if not a or not b or a[0]&b[1] or b[0]&a[1]:return
        for i in (1,2):
            if not any(n.lineno==locate(i) for n in trees[i].body):return
        for i,names in enumerate((a[0]|b[0],b[0],a[0])):
            if any(isinstance(n,ast.Name) and n.id in names for n in ast.walk(trees[i])):return
        return fixed(rows[1]+'\n'+rows[2],'independent declarations')
    if all(r.lstrip().startswith('<') and r.endswith('\n') for r in rows):
        for i,r in enumerate(rows):
            line=locate(i)
            if not any(isinstance(n,ast.Constant) and isinstance(n.value,str) and
                n.lineno<line and n.end_lineno>=line+r.count('\n') for n in ast.walk(trees[i])):return
        lines=[s.splitlines(keepends=True) for s in rows]
        if len(set(map(len,lines)))!=1:return
        out=align(*lines)
        if out:return fixed(''.join(out),'separate literal lines')
    if all(r.endswith('))\n') for r in rows):
        values=[]
        for i,r in enumerate(rows):
            line=locate(i)
            if not any(isinstance(n,ast.comprehension) and isinstance(n.iter,ast.Tuple)
                and n.iter.lineno<line and n.iter.end_lineno==line+r.count('\n')-1
                and all(isinstance(v,ast.Constant) and isinstance(v.value,str) for v in n.iter.elts) for n in ast.walk(trees[i])):return
            items=ast.parse('('+r[:-2],mode='eval').body
            if not isinstance(items,ast.Tuple) or not all(isinstance(v,ast.Constant) and isinstance(v.value,str) for v in items.elts):return
            values.append([ast.get_source_segment('('+r[:-2],v) for v in items.elts])
        out=align(*values)
        if out and len(set(out))==len(out) and len(out)<=32:
            indent=rows[0][:len(rows[0])-len(rows[0].lstrip())]
            return fixed(indent+(',\n'+indent).join(out)+'))\n','ordered markers')

def sections(data):
    src=data['sources']
    trees=list(map(ast.parse,src))
    results=[]
    for slot in data['sections']:
        try:
            resolved=section(slot,src,trees)
            if resolved:results.append(resolved)
        except (ValueError,SyntaxError,IndexError):pass
    return results

data=json.loads(read('functions.json'))
if 'sections' in data:print(json.dumps(sections(data)))
elif 'ranges' in data:
    tree=ast.parse(data['ranges'])
    defs=(ast.FunctionDef,ast.AsyncFunctionDef,ast.ClassDef)
    allowed=set(tree.body)
    for cls in (n for n in tree.body if isinstance(n,ast.ClassDef)): allowed.update(cls.body)
    rows=[]
    for n in ast.walk(tree):
        if not isinstance(n,defs): continue
        rows.append(dict(name=n.name,start=n.lineno-1,end=n.end_lineno-1,
            eligible=n in allowed and isinstance(n,ast.FunctionDef) and not n.decorator_list and n.body[0].lineno>n.lineno
            and not any(isinstance(x,defs) and x is not n for x in ast.walk(n))))
    print(json.dumps(rows))
elif 'check' in data:
    f=data['check']
    n,c,owner=inspect(data['source'],f['name'])
    loaded={x.id for x in ast.walk(n) if isinstance(x,ast.Name) and isinstance(x.ctx,ast.Load)}
    if (signature(n)!=f['params'] or owner.name!=f['owner'] or not set(f['params'])<=loaded
        or [ast.unparse(a) for a in c.args]!=f['args']): raise ValueError('broken call')
    print('true')
else:
    try: print(json.dumps(plan(data)))
    except (StopIteration,ValueError,SyntaxError,IndexError): print('null')
`;
