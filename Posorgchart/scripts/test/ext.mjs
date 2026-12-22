const VACANT_LABEL = 'Vacant position';
const colorUtils = {getHexForColor: () => '#888', shouldUseLightTextOnColor: () => true};
function readText(record, field) {
    if (!field) return '';
    let s = '';
    try { s = record.getCellValueAsString(field); } catch { s = ''; }
    if (s && s.trim()) return s.trim();

    let v;
    try { v = record.getCellValue(field); } catch { return ''; }
    const parts = [];
    const visit = it => {
        if (it == null) return;
        if (typeof it === 'string') { if (it.trim()) parts.push(it.trim()); }
        else if (typeof it === 'number') parts.push(String(it));
        else if (typeof it === 'object') {
            if (typeof it.name === 'string' && it.name.trim()) parts.push(it.name.trim());
            else if (typeof it.value === 'string' && it.value.trim()) parts.push(it.value.trim());
            else if (typeof it.value === 'number') parts.push(String(it.value));
        }
    };
    if (Array.isArray(v)) v.forEach(visit);
    else visit(v);
    return parts.join(', ').trim();
}

function incumbentName(record, nameField) {
    const raw = nameField ? readText(record, nameField) : record.name;
    return (raw || '').trim();
}

function normName(s) {
    return String(s == null ? '' : s).normalize('NFKC').trim().toLowerCase();
}

function normId(s) {
    return String(s == null ? '' : s).normalize('NFKC').replace(/[^0-9a-zA-Z]/g, '').toUpperCase();
}

function normCode(s) {
    return String(s == null ? '' : s).normalize('NFKC').replace(/\s+/g, '').toUpperCase();
}

function readCollaboratorEmails(record, field) {
    if (!field) return [];
    let v;
    try { v = record.getCellValue(field); } catch { return []; }
    const out = [];
    const visit = it => { if (it && typeof it === 'object' && it.email) out.push(normName(it.email)); };
    if (Array.isArray(v)) v.forEach(visit);
    else visit(v);
    return out;
}

function readEmailList(record, field) {
    if (!field) return [];
    return readText(record, field)
        .split(/[,;]+/)
        .map(x => normName(x))
        .filter(Boolean);
}

function emailsOf(record, field) {
    if (!field) return [];
    return readText(record, field)
        .split(/[,;\s]+/)
        .map(x => normName(x))
        .filter(x => x.includes('@'));
}

function findFieldByName(table, name) {
    if (!name) return null;
    const exact = typeof table.getFieldByNameIfExists === 'function'
        ? table.getFieldByNameIfExists(name)
        : table.fields.find(f => f.name === name);
    if (exact) return exact;
    const norm = s => String(s).normalize('NFKC').toLowerCase().replace(/[^a-z0-9]+/g, '');
    const target = norm(name);
    if (!target) return null;
    return table.fields.find(f => norm(f.name) === target) || null;
}

function extractParentRef(record, parentField) {
    const ids = [];
    const names = [];
    if (!parentField) return {ids, names};
    let cell;
    try {
        cell = record.getCellValue(parentField);
    } catch {
        return {ids, names};
    }
    const visit = item => {
        if (item == null) return;
        if (typeof item === 'string') {
            if (item.trim()) names.push(item.trim());
        } else if (typeof item === 'object') {
            if (item.id) ids.push(item.id);
            if (item.linkedRecordId) ids.push(item.linkedRecordId);
            if (typeof item.name === 'string' && item.name.trim()) names.push(item.name.trim());
            if (typeof item.value === 'string' && item.value.trim()) names.push(item.value.trim());
        }
    };
    if (Array.isArray(cell)) cell.forEach(visit);
    else visit(cell);
    if (ids.length === 0 && names.length === 0) {
        const asStr = readText(record, parentField);
        if (asStr) names.push(asStr);
    }
    return {ids, names};
}

function resolveFields(table, fields) {
        const nameField = fields.primaryNameSource && fields.primaryNameSource !== 'name'
            ? findFieldByName(table, fields.primaryNameSource)
            : null;
        const parentField = fields.parentLinkField
            ? findFieldByName(table, fields.parentLinkField)
            : (table.fields.find(f => f.type === 'multipleRecordLinks') || null);
        const departmentField = findFieldByName(table, fields.departmentField);
        return {
            nameField,
            jobTitleField: findFieldByName(table, fields.jobTitleField),
            departmentField,
            statusField: findFieldByName(table, fields.statusField),
            parentField,
            employeeIdField: findFieldByName(table, fields.employeeIdField),
            managerIdField: findFieldByName(table, fields.managerIdField),
            // Org filter field, falling back to the department/supervisory org.
            orgFilterField: findFieldByName(table, fields.orgFilterField) || departmentField,
            leaderEmailField: findFieldByName(table, fields.leaderEmailField),
            shortCodeField: findFieldByName(table, fields.shortCodeField),
            visibleLeadersField: findFieldByName(table, fields.visibleLeadersField),
            visibleLeaderEmailsField: findFieldByName(table, fields.visibleLeaderEmailsField),
            employeeDecisionField: findFieldByName(table, fields.employeeDecisionField),
        };
}

function buildOrg(records, cfg) {
    const {parentField, nameField, jobTitleField, departmentField, statusField,
        employeeIdField, managerIdField, orgFilterField, leaderEmailField,
        shortCodeField, visibleLeadersField, visibleLeaderEmailsField,
        employeeDecisionField} = cfg;

    // Map each decision value to its native Airtable colour (so the chip matches
    // the single-select swatches exactly). Keyed by normalised choice name.
    const decisionStyleByName = {};
    const choices = employeeDecisionField
        && employeeDecisionField.options
        && employeeDecisionField.options.choices;
    if (Array.isArray(choices)) {
        choices.forEach(c => {
            if (!c || !c.name) return;
            const hex = c.color ? colorUtils.getHexForColor(c.color) : null;
            decisionStyleByName[normName(c.name)] = hex
                ? {bg: hex, fg: colorUtils.shouldUseLightTextOnColor(c.color) ? '#ffffff' : '#1f2937'}
                : null;
        });
    }

    const nodeMap = {};
    const idByName = {};
    const idByEmployeeId = {}; // employee-id value → record id
    const placedById = {};  // same key → does that row have a manager?

    records.forEach(r => {
        const incumbent = incumbentName(r, nameField);
        const vacant = !incumbent;
        const jobTitle = readText(r, jobTitleField);
        // Vacant seats show the role title as the headline (fall back to a
        // generic label only if there's no title either).
        const displayName = vacant ? (jobTitle || VACANT_LABEL) : incumbent;
        nodeMap[r.id] = {
            id: r.id,
            record: r,
            displayName,
            vacant,
            jobTitle,
            department: readText(r, departmentField),
            org: readText(r, orgFilterField),
            status: readText(r, statusField),
            emails: emailsOf(r, leaderEmailField),
            shortCode: normCode(readText(r, shortCodeField)),
            visibleLeaders: [
                ...readCollaboratorEmails(r, visibleLeadersField),
                ...readEmailList(r, visibleLeaderEmailsField),
            ],
            decision: readText(r, employeeDecisionField),
            decisionStyle: decisionStyleByName[normName(readText(r, employeeDecisionField))] || null,
            childIds: [],
            parentId: null,
        };
        // Don't index vacant "names" — they'd collide and mis-match by name.
        if (!vacant) {
            [displayName, r.name].forEach(n => {
                const k = normName(n);
                if (k && !(k in idByName)) idByName[k] = r.id;
            });
        }
        if (employeeIdField) {
            const eid = normId(readText(r, employeeIdField));
            if (eid) {
                // Two rows can share a position id — in the live base one seat
                // appears twice, once as a bare stub with no manager and no
                // organisation. Taking the first would hang that position's
                // reports off the stub, so prefer the row that is actually
                // placed in the hierarchy. Among equals, the first still wins.
                const placed = !!normId(readText(r, managerIdField));
                if (!(eid in idByEmployeeId)) {
                    idByEmployeeId[eid] = r.id;
                    placedById[eid] = placed;
                } else if (placed && !placedById[eid]) {
                    idByEmployeeId[eid] = r.id;
                    placedById[eid] = true;
                }
            }
        }
    });

    // Prefer a true id over name matching (names are ambiguous for duplicates):
    //   1. explicit manager-id → employee-id mapping (most reliable),
    //   2. linked-record id from the manager lookup/link,
    //   3. name match as a last resort.
    const resolveParentId = r => {
        if (managerIdField) {
            const mid = normId(readText(r, managerIdField));
            if (mid && idByEmployeeId[mid] && idByEmployeeId[mid] !== r.id) return idByEmployeeId[mid];
        }
        const {ids, names} = extractParentRef(r, parentField);
        for (const id of ids) {
            if (nodeMap[id] && id !== r.id) return id;
        }
        for (const nm of names) {
            const id = idByName[normName(nm)];
            if (id && id !== r.id) return id;
        }
        return null;
    };

    records.forEach(r => {
        const pid = resolveParentId(r);
        if (pid && nodeMap[pid]) {
            nodeMap[r.id].parentId = pid;
            nodeMap[pid].childIds.push(r.id);
        }
    });

    const byName = (a, b) => nodeMap[a].displayName.localeCompare(nodeMap[b].displayName);
    Object.values(nodeMap).forEach(n => n.childIds.sort(byName));
    const rootIds = Object.keys(nodeMap).filter(id => !nodeMap[id].parentId).sort(byName);

    const totals = {};
    const computeTotal = (id, stack) => {
        if (totals[id] != null) return totals[id];
        if (stack.has(id)) return 0;
        stack.add(id);
        let sum = 0;
        nodeMap[id].childIds.forEach(c => { sum += 1 + computeTotal(c, stack); });
        stack.delete(id);
        totals[id] = sum;
        return sum;
    };
    Object.keys(nodeMap).forEach(id => computeTotal(id, new Set()));

    return {nodeMap, rootIds, totals};
}

function deriveRootsTotals(nodeMap) {
    const ids = Object.keys(nodeMap);
    const byName = (a, b) => nodeMap[a].displayName.localeCompare(nodeMap[b].displayName);
    const rootIds = ids.filter(id => !nodeMap[id].parentId).sort(byName);
    const totals = {};
    const compute = (id, stack) => {
        if (totals[id] != null) return totals[id];
        if (stack.has(id)) return 0;
        stack.add(id);
        let sum = 0;
        nodeMap[id].childIds.forEach(c => { if (nodeMap[c]) sum += 1 + compute(c, stack); });
        stack.delete(id);
        totals[id] = sum;
        return sum;
    };
    ids.forEach(id => compute(id, new Set()));
    return {nodeMap, rootIds, totals};
}

function ancestorChain(nodeMap, id) {
    const chain = [];
    let cur = nodeMap[id] ? nodeMap[id].parentId : null;
    let guard = 0;
    const seen = new Set([id]);
    while (cur && nodeMap[cur] && !seen.has(cur) && guard < 200) {
        chain.push(cur);
        seen.add(cur);
        cur = nodeMap[cur].parentId;
        guard++;
    }
    return chain.reverse();
}

function nodeForViewer(nodeMap, viewerEmail) {
    if (!viewerEmail) return null;
    const hits = Object.values(nodeMap).filter(n => n.emails.includes(viewerEmail));
    if (hits.length <= 1) return hits[0] || null;
    return hits.slice(1).reduce((best, n) => {
        if (n.childIds.length !== best.childIds.length) {
            return n.childIds.length > best.childIds.length ? n : best;
        }
        if (!!n.parentId !== !!best.parentId) return n.parentId ? n : best;
        return best;
    }, hits[0]);
}

function viewerStatus(nodeMap, recordCount, viewerEmail) {
    if (!viewerEmail) return {resolved: false, found: false, directs: 0, anyRows: recordCount > 0};
    const own = nodeForViewer(nodeMap, viewerEmail);
    if (!own) return {resolved: true, found: false, directs: 0, anyRows: recordCount > 0};
    return {resolved: true, found: true, directs: own.childIds.length, anyRows: recordCount > 0};
}

export {buildOrg, deriveRootsTotals, viewerStatus, findFieldByName, resolveFields, nodeForViewer};