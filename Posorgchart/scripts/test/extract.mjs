// Pull the functions under test out of frontend/index.js by name, so the suite
// exercises the shipped code instead of a copy that can drift from it.
import {readFileSync, writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
const here = dirname(fileURLToPath(import.meta.url));
// Normalise line endings first. On Windows git checks the file out with CRLF,
// and a function boundary matched as '\n}\n' then never matches — every slice
// comes back empty and the module exports nothing it claims to.
const src = readFileSync(join(here, '../../frontend/index.js'), 'utf8').replace(/\r\n/g, '\n');
const NAMES = ['readText','incumbentName','normName','normId','normCode',
  'readPeople','readEmailList','emailsOf','findFieldByName',
  'extractParentRef','resolveFields','buildOrg','deriveRootsTotals',
  'ancestorChain','nodeForViewer','viewerStatus','findIssues'];
const out = [
  "const VACANT_LABEL = 'Vacant position';",
  "const colorUtils = {getHexForColor: () => '#888', shouldUseLightTextOnColor: () => true};",
];
for (const n of NAMES) {
  const i = src.indexOf(`function ${n}(`);
  if (i < 0) throw new Error(`function ${n} not found in frontend/index.js`);
  const end = src.indexOf('\n}\n', i);
  if (end < 0) throw new Error(`could not find the end of function ${n}`);
  out.push(src.slice(i, end + 3));
}
out.push('export {buildOrg, deriveRootsTotals, viewerStatus, findFieldByName, resolveFields, nodeForViewer, findIssues};');
writeFileSync(join(here, 'ext.mjs'), out.join('\n'));
console.log(`extracted ${NAMES.length} functions`);
