import * as H from './harness.mjs';
// Point this at a CSV export of the table: pass a path, set ORGCHART_CSV, or
// drop the file in scripts/test/ as data.csv.
import {existsSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
const HERE = dirname(fileURLToPath(import.meta.url));
const CSV = process.argv[2] || process.env.ORGCHART_CSV || join(HERE, 'data.csv');
if (!existsSync(CSV)) {
    console.error(`No CSV at ${CSV}\n` +
        `Export "0. Employee and Position Master List" and either save it as\n` +
        `  scripts/test/data.csv\n` +
        `or run:  npm test -- "C:\\path\\to\\export.csv"`);
    process.exit(1);
}
const all=H.load(CSV);
const {table,records,objs}=all;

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
    if(!e.includes('@')) continue;          // the list carries names too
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

// ── Business partners ───────────────────────────────────────────────────────
// A BP is scoped by the permission tag's access list rather than by a leader
// chain, matched on name or address, and is not in their own population.
const BP_FIELD='Access to data (from Permission Tagging)';
for (const key of ['current','future']) {
  const fields={...H.CHARTS[key], visibleLeadersField:BP_FIELD, visibleLeaderEmailsField:null};
  const cfg=H.resolveFields(table,fields);
  const {nodeMap:full}=H.buildOrg(records,cfg);
  const bps=new Map();
  for(const n of Object.values(full)) for(const p of n.visibleLeaders||[]) {
    bps.set(p,(bps.get(p)||0)+1);
  }
  console.log(`\n═══ ${key.toUpperCase()} · business partners ═══`);
  for (const [who,count] of [...bps].sort((a,b)=>b[1]-a[1])) {
    const s=new Set();
    for(const n of Object.values(full)) if((n.visibleLeaders||[]).includes(who)) s.add(n.id);
    const m={}; for(const id of s){const n=full[id];
      m[id]={...n,parentId:(n.parentId&&s.has(n.parentId))?n.parentId:null,
             childIds:n.childIds.filter(c=>s.has(c))};}
    const {rootIds,totals}=H.deriveRootsTotals(m);
    const top=[...rootIds].sort((a,b)=>(totals[b]||0)-(totals[a]||0))[0];
    const reach=rootIds.reduce((t,r)=>t+1+(totals[r]||0),0);
    check(`bp/${key}/${who} sees every tagged row`, reach===s.size, `${reach} vs ${s.size}`);
    check(`bp/${key}/${who} has a chart`, s.size>0 && !!top);
    console.log(`  ${who.slice(0,32).padEnd(32)} scope ${String(s.size).padStart(3)} · roots ${String(rootIds.length).padStart(2)} · opens on ${top?m[top].displayName.slice(0,24):'-'}`);
  }
}

// ── Diagnostics ─────────────────────────────────────────────────────────────
// Emptying the supervisory org empties the manager-id lookup that hangs off
// it. The field still resolves, so nothing is "missing"; the tree just
// rebuilds itself from manager names and the chart looks untouched. Pin that
// the id path really does go to zero, since that is what the banner keys on.
{
  const SO='[F] Supervisory Organization \u{1F517}';
  const MID='Position ID (Manager) (from [F] Supervisory Organization \u{1F517})';
  const blanked=H.makeTable(all.objs.map(o=>({...o,[SO]:'',[MID]:''})));
  const cfg=H.resolveFields(blanked.table,H.CHARTS.future);
  const {nodeMap}=H.buildOrg(blanked.records,cfg);
  const edges=Object.values(nodeMap).filter(n=>n.parentId).length;
  const have=new Set(blanked.records.map(r=>r.getCellValueAsString({name:'[E/F] Position ID'})).filter(Boolean));
  const byId=blanked.records.filter(r=>{const m=r.getCellValueAsString({name:MID}); return m&&have.has(m);}).length;
  check('empty manager-id field still resolves (so nothing reads as missing)', !!cfg.managerIdField);
  check('no line comes from the id path once it is empty', byId===0, `byId ${byId}`);
  check('lines are still drawn, by name fallback', edges>0, `${edges} edges`);
}

// ── Data quality detector ───────────────────────────────────────────────────
// Each class here renders as an ordinary box, which is the point of listing
// them: what is wrong is the absence of something, so the chart cannot show it.
{
  const c=H.resolveFields(table,H.CHARTS.current), f=H.resolveFields(table,H.CHARTS.future);
  const issues=H.findIssues(records,c,f);
  const of=k=>issues.filter(i=>i.kind===k);
  const named=k=>of(k).map(i=>i.name).sort();
  check('Karen is detached on current (manager 76543210 matches no position)',
    of('detached').length===1 && of('detached')[0].state==='current'
      && of('detached')[0].name.includes('Karen'), JSON.stringify(named('detached')));
  check('Jamie Lee is flagged as reporting to itself on future',
    of('selfManaged').length===1 && of('selfManaged')[0].name.includes('Jamie'),
    JSON.stringify(named('selfManaged')));
  check('the duplicate position id 29571499 is reported',
    of('duplicateId').length===2 && of('duplicateId').every(i=>i.id==='29571499'),
    JSON.stringify(of('duplicateId').map(i=>i.id)));
  check('rows with no position id are reported', of('noId').length===3, String(of('noId').length));
  check('a root WITH reports is not called unplaced',
    !named('unplaced').some(n=>n==='Bob Ross'), JSON.stringify(named('unplaced')));
  check('every issue carries a record to expand', issues.every(i=>!!i.record));
  console.log('\ndata quality: '+issues.length+' issues — '+
    [...new Set(issues.map(i=>i.kind))].sort().join(', '));
}
console.log(`\n${fail} failed, ${pass} passed`);
bad.slice(0,12).forEach(b=>console.log('  FAIL '+b));
