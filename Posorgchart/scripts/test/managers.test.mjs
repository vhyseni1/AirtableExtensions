import * as H from './harness.mjs';
const CSV='/root/.claude/uploads/02000d6c-8025-5d84-8183-5c0027bd6ebb/6970e57a-0._Employee_and_Position_Master_List-All_Records_2.csv';
const {table,records,objs}=H.load(CSV);

// The scope + prune the component performs, transcribed from WorkdayChart.
function scopeAndPrune(full, viewerEmail, cfg){
  const s=new Set();
  for(const n of Object.values(full)) if(n.visibleLeaders?.includes(viewerEmail)) s.add(n.id);
  const me=H.nodeForViewer(full,viewerEmail);
  if(me){ const seen=new Set(); const w=id=>{ if(!id||seen.has(id))return; seen.add(id); s.add(id); full[id]?.childIds.forEach(w); }; w(me.id); }
  if(s.size>0){
    const selfIn=Object.values(full).some(n=>s.has(n.id)&&n.emails.includes(viewerEmail));
    if(!selfIn){ const p=new Set();
      for(const id of s){const n=full[id]; if(n?.parentId&&!s.has(n.parentId)) p.add(n.parentId);}
      p.forEach(pid=>{ if(full[pid]) s.add(pid); }); }
  } else {
    const own=Object.values(full).find(n=>n.emails.includes(viewerEmail));
    if(!own) return null;                       // unrestricted
    const walk=id=>{ if(!id||s.has(id))return; s.add(id); full[id]?.childIds.forEach(walk); };
    walk(own.id);
  }
  const m={};
  for(const id of s){ const n=full[id]; if(!n) continue;
    m[id]={...n, parentId:(n.parentId&&s.has(n.parentId))?n.parentId:null,
           childIds:n.childIds.filter(c=>s.has(c))}; }
  return m;
}

let pass=0, fail=0; const bad=[];
const check=(n,c,d='')=>{ c?pass++:(fail++,bad.push(`${n}${d?' — '+d:''}`)); };

for (const key of ['current','future']) {
  const cfg=H.resolveFields(table,H.CHARTS[key]);
  const {nodeMap:full}=H.buildOrg(records,cfg);
  // raw truth: subtree sizes straight from the built hierarchy, no scoping
  const rawTotal=(id,seen=new Set())=>{ if(seen.has(id))return 0; seen.add(id);
    return full[id].childIds.reduce((s,c)=>s+1+rawTotal(c,seen),0); };

  const leaders=new Map();
  for(const n of Object.values(full)) for(const e of n.visibleLeaders||[]) {
    if(!leaders.has(e)) leaders.set(e,0); leaders.set(e,leaders.get(e)+1);
  }
  console.log(`\n═══ ${key.toUpperCase()} — ${leaders.size} leaders, ${Object.keys(full).length} nodes ═══`);
  console.log(`${'leader'.padEnd(34)}${'tagged'.padStart(7)}${'direct'.padStart(7)}${'shown'.padStart(7)}${'raw'.padStart(6)}  ok`);
  for (const [email] of [...leaders].sort((a,b)=>b[1]-a[1])) {
    const vs=H.viewerStatus(full, records.length, email);
    const m=scopeAndPrune(full,email,cfg);
    const map=m||full;
    const {totals}=H.deriveRootsTotals(map);
    const own=H.nodeForViewer(map,email);
    const shown=own?totals[own.id]:null;
    const raw=own?rawTotal(own.id):null;
    const tagged=leaders.get(email);
    const ok = shown===null ? 'n/a' : (shown===raw?'yes':'NO');
    if(shown!==null) check(`${key}/${email} total matches hierarchy`, shown===raw, `shown ${shown} vs ${raw}`);
    if(vs.found) check(`${key}/${email} directs match`, vs.directs===(own?own.childIds.length:-1),
                       `viewerStatus ${vs.directs} vs node ${own?own.childIds.length:'-'}`);
    console.log(`${email.slice(0,34).padEnd(34)}${String(tagged).padStart(7)}${String(vs.directs).padStart(7)}${String(shown??'-').padStart(7)}${String(raw??'-').padStart(6)}  ${ok}`);
  }
}
console.log(`\n${fail} failed, ${pass} passed`);
bad.slice(0,12).forEach(b=>console.log('  FAIL '+b));
