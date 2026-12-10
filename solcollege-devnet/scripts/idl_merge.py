import json,sys,re
lines=open(sys.argv[1]).read().splitlines()
addr='';consts=[];events=[];errors=[];types={};idl=None;st=None;buf=[]
for l in lines:
    if st is None:
        m=re.match(r'--- IDL begin (\w+) ---',l)
        if m: st=m.group(1); buf=[]
        continue
    if st=='address': addr=re.sub(r'[^A-Za-z0-9]','',l); st=None; continue
    if l==f'--- IDL end {st} ---':
        j=json.loads('\n'.join(buf))
        if st=='const': consts.append(j)
        elif st=='event':
            events.append(j['event']); [types.__setitem__(t['name'],t) for t in j['types']]
        elif st=='errors': errors=j
        elif st=='program': idl=j
        st=None; continue
    buf.append(l)
for t in idl.get('types',[]): types[t['name']]=t
idl['address']=addr; idl['constants']=consts; idl['events']=events; idl['errors']=errors; idl['types']=[types[k] for k in sorted(types)]
json.dump(idl,open(sys.argv[2],'w'),indent=2)
print(addr,len(idl['instructions']),'ix',len(idl['accounts']),'accts',len(events),'events',len(errors),'errors')
# Strip Rust module paths from type names (what `anchor idl build` does by default)
import collections
short=lambda n: n.split('::')[-1]
c=collections.Counter(short(t['name']) for t in idl['types']); dup=[k for k,v in c.items() if v>1]
assert not dup, dup
def fix(o):
    if isinstance(o,dict): return {k:(short(v) if k=='name' and isinstance(v,str) and '::' in v else fix(v)) for k,v in o.items()}
    if isinstance(o,list): return [fix(x) for x in o]
    return o
idl=fix(idl); json.dump(idl,open(sys.argv[2],'w'),indent=2); print('stripped')
