import {readFileSync} from 'node:fs';
import {buildOrg, deriveRootsTotals, viewerStatus, findFieldByName, resolveFields, nodeForViewer} from './ext.mjs';

// ---- CSV -> mock Airtable table/records -------------------------------------
function parseCSV(text){
  const rows=[]; let f='',row=[],q=false;
  for(let i=0;i<text.length;i++){const c=text[i];
    if(q){ if(c==='"'){ if(text[i+1]==='"'){f+='"';i++;} else q=false; } else f+=c; }
    else if(c==='"') q=true;
    else if(c===','){row.push(f);f='';}
    else if(c==='\r'){}
    else if(c==='\n'){row.push(f);rows.push(row);row=[];f='';}
    else f+=c;}
  if(f||row.length){row.push(f);rows.push(row);}
  const head=rows.shift().map(h=>h.replace(/^\uFEFF/,''));
  return rows.filter(r=>r.length>1).map((r,i)=>Object.fromEntries(head.map((h,j)=>[h,r[j]??''])).__proto__===null?null:
    Object.assign(Object.fromEntries(head.map((h,j)=>[h,r[j]??''])),{__i:i}));
}
export function makeTable(objs){
  const names=Object.keys(objs[0]).filter(k=>k!=='__i');
  const fields=names.map((n,i)=>({id:'fld'+i,name:n,type:'singleLineText'}));
  const byName=Object.fromEntries(fields.map(f=>[f.name,f]));
  const table={fields,getFieldByNameIfExists:n=>byName[n]||null};
  const records=objs.map(o=>({
    id:'rec'+o.__i, name:o['[E] First Name, Last Name'],
    getCellValueAsString:f=>String(o[f.name]??''),
    getCellValue:f=>{const v=o[f.name]; return v===''?null:v;},
  }));
  return {table,records,objs};
}
export function load(path){ return makeTable(parseCSV(readFileSync(path,'utf8'))); }

export const COMMON={
  primaryNameSource:'[E] First Name, Last Name',
  employeeIdField:'[E/F] Position ID',
  leaderEmailField:'[E] Email',
  statusField:null, shortCodeField:null,
  employeeDecisionField:'[D] Employee Decision',
};
export const CHARTS={
  current:{...COMMON, jobTitleField:'[E] Business Title',
    departmentField:'[E] Supervisory Organization', orgFilterField:'[E] Supervisory Organization',
    parentLinkField:'[E] Manager Name \u{1F50D}',
    managerIdField:'Manager Position ID (from [E] LINK TO POSITION DATA INPUT \u{1F517})',
    visibleLeadersField:'Leader for Branching Org View (current)',
    visibleLeaderEmailsField:'[T] Current Leaders Email Addresses'},
  future:{...COMMON, jobTitleField:'[F-REF] Title',
    departmentField:'[F] Supervisory Organization \u{1F517}', orgFilterField:'[F] Supervisory Organization \u{1F517}',
    parentLinkField:'[I] Future Manager',
    managerIdField:'Position ID (Manager) (from [F] Supervisory Organization \u{1F517})',
    visibleLeadersField:'Leader for Branching Org View (future)',
    visibleLeaderEmailsField:'[T] Future Leaders Email Addresses'},
};
export function resolve(table,fields){
  const g=n=>findFieldByName(table,n);
  const departmentField=g(fields.departmentField);
  return {nameField:g(fields.primaryNameSource), jobTitleField:g(fields.jobTitleField),
    departmentField, statusField:g(fields.statusField), parentField:g(fields.parentLinkField),
    employeeIdField:g(fields.employeeIdField), managerIdField:g(fields.managerIdField),
    orgFilterField:g(fields.orgFilterField)||departmentField, leaderEmailField:g(fields.leaderEmailField),
    shortCodeField:g(fields.shortCodeField), visibleLeadersField:g(fields.visibleLeadersField),
    visibleLeaderEmailsField:g(fields.visibleLeaderEmailsField),
    employeeDecisionField:g(fields.employeeDecisionField)};
}
export {buildOrg, deriveRootsTotals, viewerStatus, findFieldByName, resolveFields, nodeForViewer};

export {findIssues} from './ext.mjs';
