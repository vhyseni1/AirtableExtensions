import {
    initializeBlock,
    useBase,
    useCustomProperties,
    useRecords,
    useSession,
    expandRecord,
    colorUtils,
} from '@airtable/blocks/interface/ui';
import {createContext, useContext, useState, useRef, useEffect, useMemo, useCallback} from 'react';
import html2canvas from 'html2canvas';
import {jsPDF} from 'jspdf';
import './style.css';

// ─── Data source configuration ───────────────────────────────────────────────
//
// All field-name dependencies live here. Use the in-app "Fields" button to see
// how each one resolved and a sample value from the data.
//
//   tableName         : table to read from (null ⇒ first table in the base).
//   primaryNameSource : 'name' ⇒ record's primary field as the card title, or a
//                       field-name string to use a specific field.
//   jobTitleField     : job title shown on the card (null to hide).
//   departmentField   : department / org shown on the card (null to hide).
//   statusField       : optional colored accent + legend (null to disable).
//   parentLinkField   : field pointing to a person's manager. May be a
//                       linked-record field OR a lookup.
//   employeeIdField   : OPTIONAL. Each person's unique id (e.g. position/worker
//                       id). Combined with managerIdField, the hierarchy is built
//                       by id — robust when two managers share the same name.
//   managerIdField    : OPTIONAL. The manager's unique id for this person.
//
// ─── Per-leader scoping (share one interface with all leaders) ────────────────
//
// When a scoping field is configured, each signed-in leader sees ONLY their own
// branch (their node + everyone below), rooted at themselves, and can deep-dive
// any sub-branch. The signed-in user is identified by email (useSession). NOTE:
// this is DISPLAY-only scoping — the extension still loads the full table. For
// enforced row-level security, pair it with a native Airtable interface element
// filtered by `Visible to leaders = current user` (see scripts/ and RLS.md).
//
//   leaderEmailField  : OPTIONAL. Each leader's email. Matched against the
//                       signed-in user to find their node + short code.
//   shortCodeField    : OPTIONAL. Hierarchical org code (e.g. DSG, DSGA). A DSG
//                       leader sees every record whose code starts with "DSG".
//   visibleLeadersField : OPTIONAL. Multi-collaborator field listing every leader
//                       allowed to see the record (the ancestor-leader chain,
//                       precomputed by scripts/populate-visible-leaders.js). When
//                       present it takes precedence over the short-code prefix.
//   adminEmails       : emails that bypass scoping and see the whole org.
//
// Scoping only activates when leaderEmailField OR visibleLeadersField resolves;
// until then the chart shows the full org (unchanged behavior).
//
// Fields shared by both charts. A position keeps its id across the change, so
// `[E/F] Position ID` is deliberately the same on both sides — that is what the
// [E/F] prefix means, and it is what lets both trees key position → position.
const COMMON = {
    tableName: '0. Employee and Position Master List',
    primaryNameSource: '[E] First Name, Last Name',
    statusField: null,
    // The join key for BOTH charts. Position, not employee: a manager seat that
    // is not yet filled still has an id, so an unhired manager does not detach
    // the whole branch below them.
    employeeIdField: '[E/F] Position ID',
    // Identifies the signed-in person inside the extension. This is a text
    // lookup, so it CANNOT drive an Airtable "is current user" filter — that is
    // what the collaborator field in `visibleLeadersField` is for. Different
    // layers: this one personalises the display, that one enforces access.
    leaderEmailField: '[E] Email',
    // Deliberately off. The short-code mechanism expects a hierarchical org code
    // (DSG -> DSGA) for prefix matching; Roche's access model is the
    // collaborator field instead, which is more precise and takes precedence.
    shortCodeField: null,
    adminEmails: [],
    employeeDecisionField: '[D] Employee Decision',
};

// The two charts. Everything that differs between the current and the future
// organisation lives here; everything else comes from COMMON.
//
// NOTE: the two manager-id fields are lookups whose names were read off the
// Airtable grid and may be truncated there. If a chart comes up with everyone
// at the top level, check these two names first — a name that does not resolve
// is not an error, the hierarchy just silently flattens.
const CHARTS = {
    current: {
        ...COMMON,
        key: 'current',
        label: 'Current organisation',
        // [E-REF] Title does not exist in the base — the current-state analogue
        // of [F-REF] Title is the business title.
        jobTitleField: '[E] Business Title',
        departmentField: '[E] Supervisory Organization',
        orgFilterField: '[E] Supervisory Organization',
        parentLinkField: '[E] Manager Name \u{1F50D}',
        managerIdField: 'Manager Position ID (from [E] LINK TO POSITION DATA INPUT \u{1F517})',
        visibleLeadersField: 'Leader for Branching Org View (current)',
        visibleLeaderEmailsField: '[T] Current Leaders Email Addresses',
    },
    future: {
        ...COMMON,
        key: 'future',
        label: 'Future organisation',
        jobTitleField: '[F-REF] Title',
        departmentField: '[F] Supervisory Organization \u{1F517}',
        orgFilterField: '[F] Supervisory Organization \u{1F517}',
        parentLinkField: '[I] Future Manager',
        managerIdField: 'Position ID (Manager) (from [F] Supervisory Organization \u{1F517})',
        visibleLeadersField: 'Leader for Branching Org View (future)',
        visibleLeaderEmailsField: '[T] Future Leaders Email Addresses',
    },
};

// Business partners. Structurally the same as a manager chart — a field
// listing who may see each row — but the field is the permission tag's access
// list rather than the leader chain, and a BP is not in their own population.
const BP_ACCESS_FIELD = 'Access to data (from Permission Tagging)';

const BP_CHARTS = {
    current: {...CHARTS.current, label: 'Current organisation',
        visibleLeadersField: BP_ACCESS_FIELD, visibleLeaderEmailsField: null},
    future: {...CHARTS.future, label: 'Future organisation',
        visibleLeadersField: BP_ACCESS_FIELD, visibleLeaderEmailsField: null},
};

// The Interface Designer shows this in the element's properties panel, so one
// extension serves both audiences and each interface is set once. Deliberately
// not auto-detected from the data: four of the five business partners in the
// base are also managers, so a rule like "the BP field wins" would take their
// manager view away from them.
const AUDIENCE = {MANAGER: 'manager', BP: 'bp'};

function getCustomProperties() {
    return [{
        key: 'audience',
        label: 'Audience',
        type: 'enum',
        possibleValues: [
            {value: AUDIENCE.MANAGER, label: 'Managers — their own reporting line'},
            {value: AUDIENCE.BP, label: 'Business partners — the orgs they are tagged on'},
        ],
        defaultValue: AUDIENCE.MANAGER,
    }];
}

// Kept so the table lookup at the app root has one name to read.
const FIELDS = COMMON;

// Shown on any dead-end screen so a screenshot identifies the deployed build.
// Bump it when releasing.
const BUILD = 'build 2026-12-23g';

// ─── Field helpers ────────────────────────────────────────────────────────────

// Read a field as text. Falls back to getCellValue for linked-record / lookup
// fields whose getCellValueAsString can come back empty in the interface SDK.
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

const VACANT_LABEL = 'Vacant position';

// The incumbent's name. Unlike the display name, this does NOT fall back to the
// primary field — an empty result means the position has no incumbent (vacant).
function incumbentName(record, nameField) {
    const raw = nameField ? readText(record, nameField) : record.name;
    return (raw || '').trim();
}

function normName(s) {
    return String(s == null ? '' : s).normalize('NFKC').trim().toLowerCase();
}

// Normalize a hierarchical short code for prefix matching (e.g. "dsg a" → "DSGA").
// Ids are compared across field types: `[E/F] Position ID` is a Number, while
// both manager-id fields are lookups. readText calls getCellValueAsString
// first, which applies the Number field's display formatting — so a position id
// can arrive as "50,364,057" from one side and "50364057" from the other.
// Strip everything that is not alphanumeric before comparing, rather than
// depending on Airtable's formatting staying put. Without this every join fails
// silently and the whole org flattens into roots.
function normId(s) {
    return String(s == null ? '' : s).normalize('NFKC').replace(/[^0-9a-zA-Z]/g, '').toUpperCase();
}

function normCode(s) {
    return String(s == null ? '' : s).normalize('NFKC').replace(/\s+/g, '').toUpperCase();
}

// Emails of every collaborator in a multipleCollaborators cell (lowercased).
// A text field holding leader addresses, comma- or semicolon-separated. Used
// alongside the collaborator field, not instead of it: the collaborator field
// is what an Airtable "is current user" filter needs, but it silently omits
// anyone whose address does not resolve to a real Airtable user, so on its own
// it can leave a leader with no scope at all.
function readEmailList(record, field) {
    if (!field) return [];
    return readText(record, field)
        .split(/[,;]+/)
        .map(x => normName(x))
        .filter(Boolean);
}

// The viewer's own address, from a field that may be a plain email or a lookup.
// readText joins a multi-value lookup with ", ", so comparing the whole cell
// with === silently fails the moment the lookup returns more than one value.
// Compare the parts.
function emailsOf(record, field) {
    if (!field) return [];
    return readText(record, field)
        .split(/[,;\s]+/)
        .map(x => normName(x))
        .filter(x => x.includes('@'));
}

// Everyone named by an access field, as normalised tokens — addresses AND
// display names, because the field may be a collaborator field (which carries
// both), a lookup of one, or plain text holding either. The signed-in user is
// matched against this list by email or by name, so neither shape blocks it.
function readPeople(record, field) {
    if (!field) return [];
    const out = [];
    let v;
    try { v = record.getCellValue(field); } catch { v = null; }
    const visit = it => {
        if (!it) return;
        if (typeof it === 'string') {
            // A plain-text cell holds the whole list in one string; pushing it
            // unsplit makes one token nobody ever matches.
            it.split(/[,;]+/).forEach(x => { const t = normName(x); if (t) out.push(t); });
            return;
        }
        if (typeof it === 'object') {
            if (it.email) out.push(normName(it.email));
            if (it.name) out.push(normName(it.name));
        }
    };
    if (Array.isArray(v)) v.forEach(visit);
    else visit(v);
    // Fall back to the rendered text when the cell gives no objects at all.
    if (out.length === 0) {
        readText(record, field).split(/[,;]+/).forEach(x => {
            const t = normName(x);
            if (t) out.push(t);
        });
    }
    return out;
}

// Resolve a configured field NAME to a field instance, tolerating whitespace and
// decorative symbols (e.g. the "🔗" link emoji). Returns null if unset/not found.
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

// Candidate manager references from a cell. Handles linked-record fields (ids)
// and lookups (linkedRecordId and/or the looked-up manager name).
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

// ─── Org model ────────────────────────────────────────────────────────────────

// Resolve a chart's configured names against the live table. Shared, so the
// shell and the chart can never resolve them differently.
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
                ...readPeople(r, visibleLeadersField),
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

// Compute rootIds + descendant totals for an arbitrary node map (used after the
// full tree is pruned to a single leader's scope).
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

// ─── Avatars & status colors ──────────────────────────────────────────────────

const AVATAR_COLORS = [
    '#2563eb', '#7c3aed', '#db2777', '#dc2626', '#ea580c',
    '#d97706', '#16a34a', '#0891b2', '#4f46e5', '#0d9488',
];

function colorFromString(s) {
    let h = 0;
    const str = String(s || '');
    for (let i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) >>> 0;
    return AVATAR_COLORS[h % AVATAR_COLORS.length];
}

function initials(name) {
    const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
    if (parts.length === 0) return '?';
    if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
    return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

const STATUS_PALETTE = [
    '#3b82f6', '#22c55e', '#f59e0b', '#ef4444', '#8b5cf6',
    '#06b6d4', '#ec4899', '#84cc16', '#f97316', '#14b8a6',
];

function buildStatusColors(nodeMap) {
    const vals = new Set();
    Object.values(nodeMap).forEach(n => { if (n.status) vals.add(n.status); });
    const m = {};
    [...vals].sort().forEach((v, i) => { m[v] = STATUS_PALETTE[i % STATUS_PALETTE.length]; });
    return m;
}

// ─── Export (PNG / PDF / paginated PDF) ──────────────────────────────────────

async function renderChartCanvas(el, {scale = 2} = {}) {
    el.classList.add('exporting');
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    try {
        return await html2canvas(el, {
            scale,
            backgroundColor: '#ffffff',
            useCORS: true,
            logging: false,
            width: el.scrollWidth,
            height: el.scrollHeight,
            windowWidth: el.scrollWidth,
            windowHeight: el.scrollHeight,
        });
    } finally {
        el.classList.remove('exporting');
    }
}

function downloadDataUrl(dataUrl, filename) {
    const a = document.createElement('a');
    a.href = dataUrl;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
}

function timestamp() {
    return new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
}

async function exportPNG(boardEl) {
    const canvas = await renderChartCanvas(boardEl, {scale: 3});
    downloadDataUrl(canvas.toDataURL('image/png'), `org-chart-${timestamp()}.png`);
}

// ── Vector PDF ────────────────────────────────────────────────────────────
// Drawn with jsPDF vector primitives (not a screenshot), so text and borders
// stay razor-sharp at any zoom and every card has a true solid border.

const PDF_COLORS = {
    name: [15, 23, 42],
    title: [71, 85, 105],
    dept: [148, 163, 184],
    blue: [37, 99, 235],
    border: [148, 163, 184],     // solid report-card border
    borderFocus: [37, 99, 235],  // manager border
    divider: [226, 232, 240],
    page: [148, 163, 184],
    vacant: [180, 83, 9],        // amber "VACANT" marker
};

// Draw centered, wrapped text limited to maxLines; returns the y after the text.
function drawCenteredLines(pdf, text, cx, y, maxW, lh, maxLines) {
    if (!text) return y;
    const lines = pdf.splitTextToSize(String(text), maxW).slice(0, maxLines);
    lines.forEach((ln, i) => pdf.text(ln, cx, y + i * lh, {align: 'center'}));
    return y + lines.length * lh;
}

function drawPersonCard(pdf, x, y, w, h, card, isFocus) {
    const p = 8;
    const cx = x + w / 2;
    const innerW = w - p * 2;

    // White card with a true border (heavier + blue for managers, dashed grey
    // for vacant positions).
    pdf.setFillColor(255, 255, 255);
    if (card.vacant) {
        pdf.setDrawColor(...PDF_COLORS.dept);
        pdf.setLineWidth(isFocus ? 1.2 : 0.9);
        pdf.setLineDashPattern([3, 2], 0);
    } else if (isFocus) {
        pdf.setDrawColor(...PDF_COLORS.borderFocus);
        pdf.setLineWidth(1.4);
    } else {
        pdf.setDrawColor(...PDF_COLORS.border);
        pdf.setLineWidth(0.8);
    }
    pdf.roundedRect(x, y, w, h, 6, 6, 'FD');
    pdf.setLineDashPattern([], 0);
    if (isFocus && !card.vacant) {
        // Blue accent bar across the top edge.
        pdf.setFillColor(...PDF_COLORS.borderFocus);
        pdf.rect(x + 6, y, w - 12, 3, 'F');
    }

    let cy = y + 15;
    pdf.setFont('helvetica', card.vacant ? 'bolditalic' : 'bold');
    pdf.setFontSize(isFocus ? 9.6 : 8.8);
    pdf.setTextColor(...(card.vacant ? PDF_COLORS.title : PDF_COLORS.name));
    cy = drawCenteredLines(pdf, card.name, cx, cy, innerW, isFocus ? 11 : 10, 2);

    if (card.vacant) {
        pdf.setFont('helvetica', 'bold');
        pdf.setFontSize(7.4);
        pdf.setTextColor(...PDF_COLORS.vacant);
        pdf.text('VACANT', cx, cy + 4, {align: 'center'});
        cy += 8;
    } else if (card.title) {
        pdf.setFont('helvetica', 'normal');
        pdf.setFontSize(isFocus ? 7.8 : 7.6);
        pdf.setTextColor(...PDF_COLORS.title);
        cy = drawCenteredLines(pdf, card.title, cx, cy + 3, innerW, 9, 2);
    }
    if (card.dept) {
        pdf.setFontSize(7.2);
        pdf.setTextColor(...PDF_COLORS.dept);
        drawCenteredLines(pdf, card.dept, cx, cy + 2, innerW, 8, 1);
    }

    // Divider + the parenthesized team line pinned to the bottom.
    const footY = y + h - 8;
    pdf.setDrawColor(...PDF_COLORS.divider);
    pdf.setLineWidth(0.6);
    pdf.line(x + p, footY - 9, x + w - p, footY - 9);
    pdf.setFontSize(7.6);
    if (card.directs > 0) {
        pdf.setFont('helvetica', 'bold');
        pdf.setTextColor(...PDF_COLORS.blue);
        const t = `(${card.directs} direct report${card.directs !== 1 ? 's' : ''} · ${card.total} total)`;
        pdf.text(pdf.splitTextToSize(t, innerW)[0], cx, footY, {align: 'center'});
    } else {
        pdf.setFont('helvetica', 'normal');
        pdf.setTextColor(...PDF_COLORS.dept);
        pdf.text('(Individual contributor)', cx, footY, {align: 'center'});
    }
}

// Banner header used by org-filter sections (org name + position count).
function drawOrgBanner(pdf, x, y, w, h, name, count) {
    pdf.setFillColor(239, 246, 255);
    pdf.setDrawColor(...PDF_COLORS.borderFocus);
    pdf.setLineWidth(0.8);
    pdf.roundedRect(x, y, w, h, 5, 5, 'FD');
    pdf.setFillColor(...PDF_COLORS.borderFocus);
    pdf.rect(x, y + 4, 4, h - 8, 'F');
    pdf.setFont('helvetica', 'bold');
    pdf.setFontSize(12);
    pdf.setTextColor(...PDF_COLORS.name);
    pdf.text(pdf.splitTextToSize(String(name), w - 170)[0], x + 14, y + h / 2 + 4);
    pdf.setFont('helvetica', 'normal');
    pdf.setFontSize(9);
    pdf.setTextColor(...PDF_COLORS.title);
    pdf.text(`${count} position${count !== 1 ? 's' : ''}`, x + w - 12, y + h / 2 + 4, {align: 'right'});
}

// sections: [{kind:'manager'|'org', header, reports:[card,...]}].
// Each section starts on a new page; its header (manager card, or org banner)
// repeats on top of each of its pages; footer reads "Page x / y".
function exportVectorPDF(sections) {
    const pdf = new jsPDF({orientation: 'landscape', unit: 'pt', format: 'a4'});
    const pageW = pdf.internal.pageSize.getWidth();
    const pageH = pdf.internal.pageSize.getHeight();
    const margin = 28;
    const footer = 18;
    const headerGap = 14;
    const colGap = 12;
    const rowGap = 12;
    const availW = pageW - margin * 2;

    const targetCardW = 150;
    const cols = Math.max(1, Math.min(6, Math.floor((availW + colGap) / (targetCardW + colGap))));
    const cardW = (availW - (cols - 1) * colGap) / cols;
    const cardH = 88;
    const mgrW = Math.min(2 * cardW + colGap, availW);
    const orgHeaderH = 38;

    const headerHFor = sec => (sec.kind === 'org' ? orgHeaderH : cardH);
    const rowsPerPageFor = sec => {
        const avail = pageH - margin - footer - (margin + headerHFor(sec) + headerGap);
        return Math.max(1, Math.floor((avail + rowGap) / (cardH + rowGap)));
    };
    const pagesFor = sec =>
        Math.max(1, Math.ceil(Math.ceil(sec.reports.length / cols) / rowsPerPageFor(sec)) || 1);
    const totalPages = sections.reduce((s, sec) => s + pagesFor(sec), 0);

    let pageIndex = 0;
    sections.forEach(sec => {
        const headerH = headerHFor(sec);
        const gridTop = margin + headerH + headerGap;
        const rowsPerPage = rowsPerPageFor(sec);
        const rowsTotal = Math.ceil(sec.reports.length / cols);
        const nPages = pagesFor(sec);
        for (let pg = 0; pg < nPages; pg++) {
            if (pageIndex > 0) pdf.addPage();
            if (sec.kind === 'org') {
                drawOrgBanner(pdf, margin, margin, availW, orgHeaderH, sec.header.name, sec.header.count);
            } else {
                drawPersonCard(pdf, margin + (availW - mgrW) / 2, margin, mgrW, cardH, sec.header, true);
            }

            const startRow = pg * rowsPerPage;
            const endRow = Math.min(rowsTotal, startRow + rowsPerPage);
            for (let row = startRow; row < endRow; row++) {
                const y = gridTop + (row - startRow) * (cardH + rowGap);
                for (let c = 0; c < cols; c++) {
                    const idx = row * cols + c;
                    if (idx >= sec.reports.length) break;
                    const x = margin + c * (cardW + colGap);
                    drawPersonCard(pdf, x, y, cardW, cardH, sec.reports[idx], false);
                }
            }

            pdf.setFont('helvetica', 'normal');
            pdf.setFontSize(8);
            pdf.setTextColor(...PDF_COLORS.page);
            pdf.text(`Page ${pageIndex + 1} / ${totalPages}`, pageW - margin - 64, pageH - margin / 2);
            pageIndex++;
        }
    });

    pdf.save(`org-chart-${timestamp()}.pdf`);
}

function ExportMenu({boardRef, getData}) {
    const [open, setOpen] = useState(false);
    const [busy, setBusy] = useState(false);
    const ref = useRef(null);

    useEffect(() => {
        if (!open) return;
        const onDoc = e => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
        document.addEventListener('mousedown', onDoc);
        return () => document.removeEventListener('mousedown', onDoc);
    }, [open]);

    const run = useCallback(async fn => {
        setBusy(true);
        setOpen(false);
        try {
            await fn();
        } catch (err) {
            window.alert('Export failed: ' + (err && err.message ? err.message : err));
        } finally {
            setBusy(false);
        }
    }, []);

    return (
        <div className="export-wrap" ref={ref}>
            <button className="tb-btn" onClick={() => setOpen(o => !o)} disabled={busy} title="Export">
                {busy ? 'Exporting…' : 'Export ▾'}
            </button>
            {open && (
                <div className="menu">
                    <button onClick={() => run(() => exportVectorPDF(getData()))}>PDF (crisp vector)</button>
                    <button onClick={() => run(() => boardRef.current && exportPNG(boardRef.current))}>PNG image</button>
                </div>
            )}
        </div>
    );
}

// ─── Checkbox filter (searchable, multi-select) ──────────────────────────────
// options: array of {value, label, sub?}

function CheckboxFilter({label, options, selected, onChange}) {
    const [open, setOpen] = useState(false);
    const [q, setQ] = useState('');
    const ref = useRef(null);

    useEffect(() => {
        if (!open) return;
        const onDoc = e => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
        document.addEventListener('mousedown', onDoc);
        return () => document.removeEventListener('mousedown', onDoc);
    }, [open]);

    const filtered = useMemo(() => {
        const needle = q.trim().toLowerCase();
        if (!needle) return options;
        return options.filter(o =>
            o.label.toLowerCase().includes(needle) ||
            (o.sub && o.sub.toLowerCase().includes(needle)));
    }, [q, options]);

    const toggle = useCallback(value => {
        const next = new Set(selected);
        if (next.has(value)) next.delete(value);
        else next.add(value);
        onChange(next);
    }, [selected, onChange]);

    const count = selected.size;

    return (
        <div className="filter-wrap" ref={ref}>
            <button
                className={`tb-btn ${count > 0 ? 'tb-btn-active' : ''}`}
                onClick={() => setOpen(o => !o)}
                title={`Filter by ${label}`}
            >
                {label}{count > 0 ? ` (${count})` : ''} ▾
            </button>
            {open && (
                <div className="menu filter-menu" onClick={e => e.stopPropagation()}>
                    <input
                        className="filter-search"
                        value={q}
                        placeholder={`Search ${label.toLowerCase()}…`}
                        onChange={e => setQ(e.target.value)}
                        autoFocus
                    />
                    <div className="filter-actions">
                        <button onClick={() => onChange(new Set(filtered.map(o => o.value)))}>
                            Select shown
                        </button>
                        <button onClick={() => onChange(new Set())}>Clear</button>
                    </div>
                    <div className="filter-list">
                        {filtered.length === 0 && <div className="filter-empty">No matches</div>}
                        {filtered.map(o => (
                            <label key={o.value} className="filter-option">
                                <input
                                    type="checkbox"
                                    checked={selected.has(o.value)}
                                    onChange={() => toggle(o.value)}
                                />
                                <span className="filter-option-text">
                                    <span className={`filter-option-label${o.vacant ? ' vacant' : ''}`}>{o.label}</span>
                                    {o.sub && <span className="filter-option-sub">{o.sub}</span>}
                                </span>
                            </label>
                        ))}
                    </div>
                </div>
            )}
        </div>
    );
}

// ─── Search (jump to anyone) ──────────────────────────────────────────────────

function SearchBox({nodeMap, onJump}) {
    const [q, setQ] = useState('');
    const [open, setOpen] = useState(false);
    const ref = useRef(null);

    useEffect(() => {
        const onDoc = e => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
        document.addEventListener('mousedown', onDoc);
        return () => document.removeEventListener('mousedown', onDoc);
    }, []);

    const matches = useMemo(() => {
        const needle = q.trim().toLowerCase();
        if (!needle) return [];
        const out = [];
        for (const n of Object.values(nodeMap)) {
            if (
                n.displayName.toLowerCase().includes(needle) ||
                (n.jobTitle && n.jobTitle.toLowerCase().includes(needle)) ||
                (n.department && n.department.toLowerCase().includes(needle))
            ) {
                out.push(n);
                if (out.length >= 30) break;
            }
        }
        return out.sort((a, b) => a.displayName.localeCompare(b.displayName));
    }, [q, nodeMap]);

    return (
        <div className="search-wrap" ref={ref}>
            <input
                className="search-input"
                value={q}
                placeholder="Search people…"
                onChange={e => { setQ(e.target.value); setOpen(true); }}
                onFocus={() => setOpen(true)}
            />
            {open && q.trim() && (
                <div className="menu search-menu">
                    {matches.length === 0 && <div className="search-empty">No matches</div>}
                    {matches.map(n => (
                        <button key={n.id} onClick={() => { onJump(n.id); setOpen(false); setQ(''); }}>
                            <span className="search-name">{n.displayName}</span>
                            {n.jobTitle && <span className="search-meta">{n.jobTitle}</span>}
                        </button>
                    ))}
                </div>
            )}
        </div>
    );
}

// ─── Modals ───────────────────────────────────────────────────────────────────

// ─── Person card ──────────────────────────────────────────────────────────────

// Whether the per-employee "decision" chip is shown. Provided once at the board
// root rather than drilled through every section/tree level (parallel to the
// avatar toggle, which is prop-drilled). Always false during export.
const DecisionContext = createContext(false);

function PersonCard({node, variant, directs, total, statusColor, showAvatar, onDrill, onOpen}) {
    const showDecision = useContext(DecisionContext);
    const drillable = variant === 'report' && directs > 0;
    const cls = ['person-card', `person-card-${variant}`, 'clickable'];
    if (!showAvatar) cls.push('no-avatar');
    if (node.vacant) cls.push('vacant');
    // Reports drill into their own subtree; the focus card opens the record.
    const onClick = variant === 'report' ? () => onDrill(node.id) : () => onOpen(node);
    const title = variant === 'report'
        ? `Drill into ${node.displayName}`
        : `Open ${node.displayName} in Airtable`;
    return (
        <div
            className={cls.join(' ')}
            style={statusColor ? {borderLeftColor: statusColor, borderLeftWidth: 4} : undefined}
            onClick={onClick}
            title={title}
        >
            {showAvatar && (
                <div
                    className="person-avatar"
                    style={{background: node.vacant ? '#cbd5e1' : colorFromString(node.displayName)}}
                >
                    {node.vacant ? '—' : initials(node.displayName)}
                </div>
            )}
            <div className="person-info">
                <div className="person-name">{node.displayName}</div>
                {node.vacant
                    ? <div className="vacant-badge">Vacant</div>
                    : (node.jobTitle && <div className="person-title">{node.jobTitle}</div>)}
                {node.department && <div className="person-dept">{node.department}</div>}
            </div>
            <div className="person-foot">
                {directs > 0 ? (
                    <span className="person-reports">
                        ({directs} direct report{directs !== 1 ? 's' : ''} · {total} total)
                    </span>
                ) : (
                    <span className="person-ic">(Individual contributor)</span>
                )}
            </div>
            {showDecision && node.decision && (
                <div className="person-decision">
                    <span
                        className="decision-chip"
                        style={node.decisionStyle
                            ? {background: node.decisionStyle.bg, color: node.decisionStyle.fg, borderColor: node.decisionStyle.bg}
                            : undefined}
                    >
                        {node.decision}
                    </span>
                </div>
            )}
            {drillable && <div className="person-drill">▾</div>}
        </div>
    );
}

// A manager + their direct reports (used by the Manager filter view).
function ManagerSection({node, nodeMap, totals, statusColors, showAvatar, onDrill, onOpen}) {
    const children = node.childIds.map(id => nodeMap[id]);
    return (
        <div className="manager-section">
            <PersonCard
                node={node}
                variant="focus"
                directs={node.childIds.length}
                total={totals[node.id] || 0}
                statusColor={node.status ? statusColors[node.status] : null}
                showAvatar={showAvatar}
                onDrill={onDrill}
                onOpen={onOpen}
            />
            {children.length > 0 && (
                <>
                    <div className="connector-vertical" />
                    <div className="reports-grid">
                        {children.map(child => (
                            <PersonCard
                                key={child.id}
                                node={child}
                                variant="report"
                                directs={child.childIds.length}
                                total={totals[child.id] || 0}
                                statusColor={child.status ? statusColors[child.status] : null}
                                showAvatar={showAvatar}
                                onDrill={onDrill}
                                onOpen={onOpen}
                            />
                        ))}
                    </div>
                </>
            )}
        </div>
    );
}

// An organization + the positions in it (used by the Organization filter view).
function OrgSection({org, members, totals, statusColors, showAvatar, onDrill, onOpen}) {
    return (
        <div className="manager-section">
            <div className="org-header">
                <span className="org-header-name">{org}</span>
                <span className="org-header-count">
                    {members.length} position{members.length !== 1 ? 's' : ''}
                </span>
            </div>
            <div className="reports-grid">
                {members.map(n => (
                    <PersonCard
                        key={n.id}
                        node={n}
                        variant="report"
                        directs={n.childIds.length}
                        total={totals[n.id] || 0}
                        statusColor={n.status ? statusColors[n.status] : null}
                        showAvatar={showAvatar}
                        onDrill={onDrill}
                        onOpen={onOpen}
                    />
                ))}
            </div>
        </div>
    );
}

// ─── Main Workday-style chart ─────────────────────────────────────────────────

function WorkdayChart({table, fields, viewerName = '', isBP = false}) {
    const records = useRecords(table);
    const [focusIdState, setFocusIdState] = useState(null);
    const [managerFilter, setManagerFilter] = useState(() => new Set());
    const [orgFilter, setOrgFilter] = useState(() => new Set());
    const [showAvatars, setShowAvatars] = useState(true);
    const [showDecision, setShowDecision] = useState(true);
    const boardRef = useRef(null);

    const cfg = useMemo(() => resolveFields(table, fields),
        // `fields` switches with the tab, so the config must re-resolve with it.
        [table, fields]);
    const cfgKey = Object.values(cfg).map(f => (f ? f.id : '∅')).join('|');

    const {nodeMap: fullNodeMap} = useMemo(
        () => buildOrg(records, cfg),
        // eslint-disable-next-line react-hooks/exhaustive-deps
        [records, cfgKey],
    );

    // ─── Per-leader scoping ──────────────────────────────────────────────────
    // Identify the signed-in user and restrict the org to their branch. Scoping
    // is off (full org) until leaderEmailField or visibleLeadersField is set.
    const session = useSession();
    const viewerEmail = normName(session && session.currentUser ? session.currentUser.email : '');
    const adminSet = useMemo(
        () => new Set((fields.adminEmails || []).map(normName)),
        [fields.adminEmails],
    );
    const scopingConfigured = !!(cfg.leaderEmailField || cfg.visibleLeadersField);
    const isAdmin = adminSet.has(viewerEmail);

    // Set of record ids the viewer may see, or null = unrestricted (full org).
    const scope = useMemo(() => {
        if (!scopingConfigured || isAdmin) return null;
        // A business partner is not a node in the hierarchy, so nothing about
        // the tree should narrow what they see. Which rows they may see was
        // already decided upstream, by the interface's own filter on the
        // permission tag. Re-deciding it here is a second gate that can only
        // disagree with the first — and did: the filter admitted all 63 rows
        // while the extension matched the viewer's display name against the
        // tag and found nothing, so an authorised BP saw an empty screen.
        // Draw what Airtable handed us.
        if (isBP) return null;
        if (!viewerEmail) return new Set(); // public share / unidentifiable
        // 1) Collaborator field ("Visible to leaders") takes precedence.
        if (cfg.visibleLeadersField) {
            const s = new Set();
            for (const n of Object.values(fullNodeMap)) {
                const ls = n.visibleLeaders || [];
                if (ls.includes(viewerEmail) || (viewerName && ls.includes(viewerName))) s.add(n.id);
            }
            // Whatever the access field says, a manager sees the people who
            // report to them. Two leaders in the live base are tagged on a
            // single row while the manager field gives them three and five
            // reports; without this they get a tab and an all-but-empty chart.
            // This only ever shows rows Airtable already handed us — the access
            // field is for enforcement, and enforcement happens upstream.
            const me = isBP ? null : nodeForViewer(fullNodeMap, viewerEmail);
            if (me) {
                // `seen` is separate from `s` on purpose. Guarding the walk on
                // `s` aborts at the root whenever the viewer's own row is
                // already in scope — which is the normal case — and the subtree
                // below it never gets added at all.
                const seen = new Set();
                const walk = id => {
                    if (!id || seen.has(id)) return;
                    seen.add(id);
                    s.add(id);
                    const n = fullNodeMap[id];
                    if (n) n.childIds.forEach(walk);
                };
                walk(me.id);
            }
            if (s.size > 0) {
                // Roche's access script puts the leader in their OWN list, so the
                // scoped set normally already contains the leader's seat and is
                // correctly rooted at them.
                //
                // Only when it does not — an access list of subordinates alone —
                // pull in the parent of the top of the branch, so the leader still
                // appears as the top box rather than the chart starting at their
                // reports. Doing it unconditionally would show the viewer their own
                // manager, one level higher than they should see.
                const selfNode = isBP ? null : nodeForViewer(fullNodeMap, viewerEmail);
                const selfInScope = isBP || (!!selfNode && s.has(selfNode.id));
                if (!selfInScope) {
                    const parents = new Set();
                    for (const id of s) {
                        const n = fullNodeMap[id];
                        if (n && n.parentId && !s.has(n.parentId)) parents.add(n.parentId);
                    }
                    parents.forEach(pid => { if (fullNodeMap[pid]) s.add(pid); });
                }
                return s;
            }
        }
        // 2) Nothing matched the access fields. That is not the same as "no
        //    access": it is what happens when the collaborator field cannot be
        //    read, or when the leader simply was not written into it. We can
        //    still draw their organisation, because the hierarchy itself says
        //    who reports to them — so fall back to their own seat plus
        //    everyone beneath it. Enforcement is the native Airtable filter's
        //    job; failing closed here only hides a chart the person is
        //    entitled to see.
        const own = nodeForViewer(fullNodeMap, viewerEmail);
        if (own) {
            const s = new Set();
            const walk = id => {
                if (!id || s.has(id)) return;
                s.add(id);
                const n = fullNodeMap[id];
                if (n) n.childIds.forEach(walk);
            };
            walk(own.id);
            if (s.size > 0) return s;
        }
        // 3) No row of the viewer's own to anchor on. That is normal here: the
        //    access field does not always list a leader on their own position,
        //    so an interface filtered on "is current user" delivers the team
        //    without the leader. Returning an empty set would read as "no view
        //    available" while the person's whole organisation sits in the rows
        //    we were handed. Show those rows instead — Airtable has already
        //    decided which ones reach us.
        if (!own && Object.keys(fullNodeMap).length > 0) return null;
        // 4) Fall back to short-code prefix from the viewer's own leader node.
        const leaderNode = own;
        if (leaderNode && leaderNode.shortCode) {
            const code = leaderNode.shortCode;
            const s = new Set();
            for (const n of Object.values(fullNodeMap)) {
                if (n.shortCode && n.shortCode.startsWith(code)) s.add(n.id);
            }
            s.add(leaderNode.id);
            return s;
        }
        return new Set();
         
    }, [scopingConfigured, isAdmin, viewerEmail, viewerName, isBP, fullNodeMap, cfg.visibleLeadersField]);

    const noView = scopingConfigured && !isAdmin && (!scope || scope.size === 0);

    // Prune the full tree to the scoped branch (parent/child links clipped to scope).
    const {nodeMap, rootIds, totals} = useMemo(() => {
        if (!scope) return deriveRootsTotals(fullNodeMap);
        const m = {};
        for (const id of scope) {
            const n = fullNodeMap[id];
            if (!n) continue;
            m[id] = {
                ...n,
                parentId: (n.parentId && scope.has(n.parentId)) ? n.parentId : null,
                childIds: n.childIds.filter(c => scope.has(c)),
            };
        }
        return deriveRootsTotals(m);
    }, [scope, fullNodeMap]);

    // How many rows name a manager that is not among the rows we were given.
    // A row whose PARENT is missing shows up as a stray root, which is at least
    // visible. A row whose CHILDREN are missing cannot be detected from in here
    // at all — the branch simply ends, and a truncated org looks exactly like a
    // small one. That is why the row count sits in the toolbar.
    const dangling = useMemo(() => {
        if (!cfg.managerIdField || !cfg.employeeIdField) return 0;
        const have = new Set();
        (records || []).forEach(r => {
            const e = normId(readText(r, cfg.employeeIdField));
            if (e) have.add(e);
        });
        let n = 0;
        (records || []).forEach(r => {
            const m = normId(readText(r, cfg.managerIdField));
            if (m && !have.has(m)) n++;
        });
        return n;
    }, [records, cfg.managerIdField, cfg.employeeIdField]);

    // Which configured fields the element does not expose.
    //
    // An interface extension sees only the fields the element is set to show,
    // not every field in the table, so a name that is spelled correctly still
    // fails to resolve until someone ticks it in Data > Fields. Nothing errors:
    // without a manager field every row becomes a root and the chart renders a
    // flat list that looks like data. Name the fields and name the fix.
    const missingFields = useMemo(() => {
        const need = [
            ['the reporting lines', 'managerIdField'],
            ['the join key', 'employeeIdField'],
            ['the name on each card', 'primaryNameSource'],
        ];
        // Not needed for a BP any more: the interface filter decides their rows.
        return need
            .filter(([, k]) => fields[k] && !cfg[k === 'primaryNameSource' ? 'nameField' : k])
            .map(([what, k]) => ({what, name: fields[k]}));
    }, [cfg, fields]);

    // The id field is how the tree is meant to be built. When it is missing but
    // the manager NAME field is present, the chart still draws lines — by name
    // match, which is the least reliable rung of the ladder and wrong wherever
    // two people share a name or a name is an alias. Saying "no reporting
    // lines" there is plainly false: the reader can see lines. Say what is
    // actually happening instead.
    // How many reporting lines came from the id field, which is the reliable
    // path, versus the name fallback.
    //
    // A field that resolves but is EMPTY was invisible: emptying the
    // supervisory org empties the manager-id lookup that hangs off it, the
    // tree quietly rebuilds itself from manager names, and the chart looks
    // untouched. The id field resolving is not the same as it being used.
    const linkSource = useMemo(() => {
        const edges = Object.values(fullNodeMap).filter(n => n.parentId).length;
        if (!cfg.managerIdField || !cfg.employeeIdField) return {edges, byId: 0};
        const have = new Set();
        (records || []).forEach(r => {
            const e = normId(readText(r, cfg.employeeIdField));
            if (e) have.add(e);
        });
        let byId = 0;
        (records || []).forEach(r => {
            const m = normId(readText(r, cfg.managerIdField));
            if (m && have.has(m)) byId++;
        });
        return {edges, byId};
    }, [records, fullNodeMap, cfg.managerIdField, cfg.employeeIdField]);

    const drawsByName = linkSource.edges > 0 && linkSource.byId === 0;
    const mapWarning = (missingFields.length === 0 && !drawsByName) ? null : (
        <>
            {drawsByName
                ? <>All {linkSource.edges} reporting lines here were matched on{' '}
                    <strong>manager name</strong>, not on position id
                    {missingFields.length > 0
                        ? <>, because the id field below is not exposed</>
                        : <>, because <code>{fields.managerIdField}</code> is empty on every
                            row that reached this chart</>}.
                    Name matching is unreliable wherever a name is duplicated or an alias,
                    so treat this chart as approximate.</>
                : <>This element does not expose {missingFields.length === 1 ? 'a field' : 'fields'} the
                    chart needs, so it cannot draw reporting lines.</>}
            {missingFields.length > 0 && (
                <>
                    {' '}Add {missingFields.length === 1 ? 'it' : 'them'} under{' '}
                    <strong>Data &rsaquo; Fields</strong> in the element&rsquo;s settings:
                    <ul className="map-warning-list">
                        {missingFields.map(f => (
                            <li key={f.name}><code>{f.name}</code> — {f.what}</li>
                        ))}
                    </ul>
                </>
            )}
        </>
    );

    const statusColors = useMemo(() => buildStatusColors(nodeMap), [nodeMap]);
    const hasStatus = Object.keys(statusColors).length > 0;

    // Managers = people with at least one direct report.
    const managerOptions = useMemo(() => {
        return Object.values(nodeMap)
            .filter(n => n.childIds.length > 0)
            .sort((a, b) => a.displayName.localeCompare(b.displayName))
            .map(n => {
                const count = `${n.childIds.length} report${n.childIds.length !== 1 ? 's' : ''}`;
                // Vacant seats read "Role title (Vacant)"; the title is already the label.
                const label = n.vacant ? `${n.displayName} (Vacant)` : n.displayName;
                const sub = n.vacant ? count : count + (n.jobTitle ? ` · ${n.jobTitle}` : '');
                return {value: n.id, label, sub, vacant: n.vacant};
            });
    }, [nodeMap]);

    // Organizations = distinct values of the org field, with a position count.
    const orgOptions = useMemo(() => {
        const counts = new Map();
        Object.values(nodeMap).forEach(n => {
            const org = (n.org || '').trim();
            if (org) counts.set(org, (counts.get(org) || 0) + 1);
        });
        return [...counts.entries()]
            .sort((a, b) => a[0].localeCompare(b[0]))
            .map(([org, c]) => ({value: org, label: org, sub: `${c} position${c !== 1 ? 's' : ''}`}));
    }, [nodeMap]);

    // The Manager and Organization filters are mutually exclusive — selecting in
    // one clears the other so the board shows a single, unambiguous view.
    const selectManagers = useCallback(next => {
        setManagerFilter(next);
        if (next.size) setOrgFilter(new Set());
    }, []);
    const selectOrgs = useCallback(next => {
        setOrgFilter(next);
        if (next.size) setManagerFilter(new Set());
    }, []);

    const defaultFocusId = useMemo(() => {
        if (rootIds.length === 0) return null;
        // The viewer's own seat, when it is in view. The access field does not
        // always list a leader on their own position, so their reports can end
        // up as separate roots; picking the largest then lands on one report's
        // branch, or on whichever name sorts first. Their own card is the right
        // place to open.
        // A business partner reads someone else's organisation, so there is no
        // "my card" to open on; the largest root is the top of what they were
        // given.
        const mine = isBP ? null : nodeForViewer(nodeMap, viewerEmail);
        if (mine) return mine.id;
        return [...rootIds].sort((a, b) => (totals[b] || 0) - (totals[a] || 0))[0];
    }, [rootIds, totals, nodeMap, viewerEmail, isBP]);

    const focusId = (focusIdState && nodeMap[focusIdState]) ? focusIdState : defaultFocusId;
    const focus = focusId ? nodeMap[focusId] : null;

    const chain = useMemo(
        () => (focusId ? ancestorChain(nodeMap, focusId) : []),
        [nodeMap, focusId],
    );

    const drill = useCallback(id => setFocusIdState(id), []);
    // Clicking a card while a filter is active jumps back to normal navigation.
    const drillFromFilter = useCallback(id => {
        setManagerFilter(new Set());
        setOrgFilter(new Set());
        setFocusIdState(id);
    }, []);
    const openRecord = useCallback(node => { if (node && node.record) expandRecord(node.record); }, []);

    const managerActive = managerFilter.size > 0;
    const orgActive = orgFilter.size > 0;
    const filterActive = managerActive || orgActive;
    const selectedManagers = useMemo(
        () => [...managerFilter].filter(id => nodeMap[id]),
        [managerFilter, nodeMap],
    );
    // Selected orgs → the positions in each, sorted managers-first then by name.
    const selectedOrgs = useMemo(() => {
        if (!orgActive) return [];
        return [...orgFilter].sort((a, b) => a.localeCompare(b)).map(org => ({
            org,
            members: Object.values(nodeMap)
                .filter(n => (n.org || '').trim() === org)
                .sort((a, b) =>
                    (b.childIds.length > 0) - (a.childIds.length > 0) ||
                    a.displayName.localeCompare(b.displayName)),
        }));
    }, [orgActive, orgFilter, nodeMap]);

    // Build the sections the vector PDF draws: a manager section (manager card +
    // direct reports) per manager, OR an org section (org banner + members) per
    // organization, OR the focused manager when no filter is active.
    const buildExportData = useCallback(() => {
        const toCard = n => ({
            name: n.displayName,
            // For vacant seats the title is already the headline, so don't repeat it.
            title: n.vacant ? '' : n.jobTitle,
            dept: n.department,
            directs: n.childIds.length,
            total: totals[n.id] || 0,
            vacant: n.vacant,
        });
        if (orgActive) {
            return selectedOrgs.map(({org, members}) => ({
                kind: 'org',
                header: {name: org, count: members.length},
                reports: members.map(toCard),
            }));
        }
        const ids = managerActive
            ? [...selectedManagers].sort((a, b) => nodeMap[a].displayName.localeCompare(nodeMap[b].displayName))
            : (focusId ? [focusId] : []);
        return ids.map(id => ({
            kind: 'manager',
            header: toCard(nodeMap[id]),
            reports: nodeMap[id].childIds.map(c => toCard(nodeMap[c])),
        }));
    }, [orgActive, selectedOrgs, managerActive, selectedManagers, focusId, nodeMap, totals]);

    if (noView) {
        return (
            <div className="org-root">
                <div className="toolbar">
                    <span className="app-title">Org Chart</span>
                </div>
                <div className="empty-state">
                    This org chart is personalized per leader, and there is no view
                    available for{viewerEmail ? <> <strong>{viewerEmail}</strong></> : ' your account'}.
                    If you should have access, ask an administrator to add your email as
                    a leader, or to the admin list.
                </div>
            </div>
        );
    }

    if (!focus) {
        return (
            <div className="org-root">
                <div className="toolbar">
                    <span className="app-title">Org Chart</span>
                </div>
                <div className="empty-state">
                    No people to display. Check that the name and manager fields
                    resolved, or configure a table in the Data panel.
                </div>
            </div>
        );
    }

    const children = focus.childIds.map(id => nodeMap[id]);

    return (
        <DecisionContext.Provider value={showDecision}>
        <div className="org-root">
            {/* Toolbar */}
            <div className="toolbar">
                <div className="toolbar-left">
                    <span className="app-title">Org Chart</span>
                    <span className="row-count" title={
                        `${(records || []).length} rows reached this chart.` +
                        (dangling ? ` ${dangling} of them name a manager that is not among them.` : '')
                    }>
                        {(records || []).length} positions{dangling ? ` · ${dangling} detached` : ''}
                    </span>
                    <CheckboxFilter
                        label="Manager"
                        options={managerOptions}
                        selected={managerFilter}
                        onChange={selectManagers}
                    />
                    {cfg.orgFilterField && (
                        <CheckboxFilter
                            label="Organization"
                            options={orgOptions}
                            selected={orgFilter}
                            onChange={selectOrgs}
                        />
                    )}
                    {filterActive && (
                        <button
                            className="tb-btn tb-btn-clear"
                            onClick={() => { setManagerFilter(new Set()); setOrgFilter(new Set()); }}
                            title="Clear filters"
                        >
                            {orgActive
                                ? `Clear · ${selectedOrgs.length} org${selectedOrgs.length !== 1 ? 's' : ''}`
                                : `Clear · ${selectedManagers.length} manager${selectedManagers.length !== 1 ? 's' : ''}`}
                        </button>
                    )}
                </div>
                <div className="toolbar-right">
                    {hasStatus && (
                        <div className="legend">
                            {Object.entries(statusColors).map(([label, color]) => (
                                <span key={label} className="legend-item">
                                    <span className="legend-dot" style={{background: color}} />
                                    {label}
                                </span>
                            ))}
                        </div>
                    )}
                    <SearchBox nodeMap={nodeMap} onJump={drillFromFilter} />
                    <button
                        className={`tb-btn ${showAvatars ? 'tb-btn-active' : ''}`}
                        onClick={() => setShowAvatars(v => !v)}
                        title={showAvatars ? 'Hide avatar circles' : 'Show avatar circles'}
                    >
                        Avatars
                    </button>
                    {cfg.employeeDecisionField && (
                        <button
                            className={`tb-btn ${showDecision ? 'tb-btn-active' : ''}`}
                            onClick={() => setShowDecision(v => !v)}
                            title={showDecision ? 'Hide employee decision' : 'Show employee decision'}
                        >
                            Decision
                        </button>
                    )}
                    <ExportMenu boardRef={boardRef} getData={buildExportData} />
                </div>
            </div>

            {/* Breadcrumb (focus mode only) */}
            {!filterActive && (
                <div className="breadcrumb">
                    {chain.length === 0 && <span className="crumb crumb-current">Top of organization</span>}
                    {chain.map(id => (
                        <span key={id} className="crumb-wrap">
                            <button className="crumb" onClick={() => drill(id)}>{nodeMap[id].displayName}</button>
                            <span className="crumb-sep">›</span>
                        </span>
                    ))}
                    {chain.length > 0 && <span className="crumb crumb-current">{focus.displayName}</span>}
                </div>
            )}

            {mapWarning && (
                <div className="map-warning" role="status">{mapWarning}</div>
            )}
            {/* Board */}
            <div className="board-scroll">
                {orgActive ? (
                    <div className="board board-filtered" ref={boardRef}>
                        {selectedOrgs.length === 0 && (
                            <div className="no-reports">No matching organizations.</div>
                        )}
                        {selectedOrgs.map(({org, members}) => (
                            <OrgSection
                                key={org}
                                org={org}
                                members={members}
                                totals={totals}
                                statusColors={statusColors}
                                showAvatar={showAvatars}
                                onDrill={drillFromFilter}
                                onOpen={openRecord}
                            />
                        ))}
                    </div>
                ) : managerActive ? (
                    <div className="board board-filtered" ref={boardRef}>
                        {selectedManagers.length === 0 && (
                            <div className="no-reports">No matching managers.</div>
                        )}
                        {selectedManagers
                            .sort((a, b) => nodeMap[a].displayName.localeCompare(nodeMap[b].displayName))
                            .map(id => (
                                <ManagerSection
                                    key={id}
                                    node={nodeMap[id]}
                                    nodeMap={nodeMap}
                                    totals={totals}
                                    statusColors={statusColors}
                                    showAvatar={showAvatars}
                                    onDrill={drillFromFilter}
                                    onOpen={openRecord}
                                />
                            ))}
                    </div>
                ) : (
                    <div className="board" ref={boardRef}>
                        {focus.parentId && nodeMap[focus.parentId] && (
                            <button
                                className="up-btn"
                                onClick={() => drill(focus.parentId)}
                                title={`Up to ${nodeMap[focus.parentId].displayName}`}
                            >
                                ↑ {nodeMap[focus.parentId].displayName}
                            </button>
                        )}

                        <div className="focus-row">
                            <PersonCard
                                node={focus}
                                variant="focus"
                                directs={focus.childIds.length}
                                total={totals[focus.id] || 0}
                                statusColor={focus.status ? statusColors[focus.status] : null}
                                showAvatar={showAvatars}
                                onDrill={drill}
                                onOpen={openRecord}
                            />
                        </div>

                        {children.length > 0 ? (
                            <>
                                <div className="connector-vertical" />
                                <div className="reports-label">
                                    {children.length} direct report{children.length !== 1 ? 's' : ''}
                                </div>
                                <div className="reports-grid">
                                    {children.map(child => (
                                        <PersonCard
                                            key={child.id}
                                            node={child}
                                            variant="report"
                                            directs={child.childIds.length}
                                            total={totals[child.id] || 0}
                                            statusColor={child.status ? statusColors[child.status] : null}
                                            showAvatar={showAvatars}
                                            onDrill={drill}
                                            onOpen={openRecord}
                                        />
                                    ))}
                                </div>
                            </>
                        ) : (
                            <div className="no-reports">No direct reports</div>
                        )}
                    </div>
                )}
            </div>
        </div>
        </DecisionContext.Provider>
    );
}

// ─── App ────────────────────────────────────────────────────────────────────

// The viewer's node, when more than one row carries their address.
//
// One seat in the live base appears twice: a bare stub and the real position.
// Both carry the same email, and the reports hang off the real one, so taking
// whichever comes first can land on the stub — which reports no team, hides the
// tab, and roots the chart on an empty card. Prefer the row the hierarchy
// actually uses.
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

// Is the signed-in person a manager in this state, and are they in the data at
// all? Deliberately derived from the same two fields that draw the chart, so it
// can never disagree with what the chart shows.
//
// Roche's access script includes a person in their own access list, which makes
// three cases distinguishable: no rows at all means the viewer has not been
// provisioned, their own row alone means they are not a manager in this state,
// and their row plus reports means they are.
// Is the signed-in person a manager in this state, and did any rows arrive?
//
// Counted off the BUILT TREE, not by re-matching manager ids. The tree resolves
// a parent by manager id first, then the link field, then a name match, so
// counting ids alone disagreed with it: a manager whose reports link by name
// was told they had none while their chart showed a full team. One source.
function viewerStatus(nodeMap, recordCount, viewerEmail) {
    if (!viewerEmail) return {resolved: false, found: false, directs: 0, anyRows: recordCount > 0};
    const own = nodeForViewer(nodeMap, viewerEmail);
    if (!own) return {resolved: true, found: false, directs: 0, anyRows: recordCount > 0};
    return {resolved: true, found: true, directs: own.childIds.length, anyRows: recordCount > 0};
}

function Shell({children}) {
    return (
        <div className="org-root">
            <div className="toolbar"><span className="app-title">Org Chart</span></div>
            {children}
        </div>
    );
}

// ─── Org structure issues ────────────────────────────────────────────────────
//
// Written for the person who has to act on it, not the person who wrote the
// detector. Every class below draws as a perfectly ordinary box — a broken
// reporting line and the chief executive both appear with no line going up —
// so the list says what it means for the organisation and who can fix it.
const ISSUE_KINDS = {
    detached: {
        label: 'Manager is missing from the data',
        severity: 'break',
        meaning: 'This position names a manager who is not in the data, so the ' +
            'reporting line cannot be drawn. The position and everyone beneath it ' +
            'appear at the very top of the chart, as though they were the most ' +
            'senior team in the organisation.',
        action: 'Ask the project team to check who this position reports to.',
    },
    selfManaged: {
        label: 'Position reports to itself',
        severity: 'break',
        meaning: 'The manager of this position is the position itself. Nothing ' +
            'beneath it can be placed on the chart.',
        action: 'Ask the project team to set the correct manager.',
    },
    duplicateId: {
        label: 'The same position appears twice',
        severity: 'break',
        meaning: 'Two rows share one position ID. The team is split between the ' +
            'two copies, so the headcount shown is lower than it really is and one ' +
            'copy usually looks empty.',
        action: 'Ask the project team to merge or remove the duplicate.',
    },
    noId: {
        label: 'Position has no ID',
        severity: 'break',
        meaning: 'Without an ID this position cannot be linked to a manager or to ' +
            'anyone reporting to it, so it does not appear on the chart at all.',
        action: 'Ask the project team to add the position ID.',
    },
    unplaced: {
        label: 'Not yet attached to the organisation',
        severity: 'decision',
        meaning: 'No manager, no organisation and nobody reporting to it. Nothing ' +
            'is broken — this position has simply not been placed yet, which is ' +
            'normal for a new or vacant seat.',
        action: 'Confirm where this position should sit, or whether it belongs in ' +
            'scope at all.',
    },
};

const SEVERITY = {
    break: {title: 'Needs fixing', note: 'These stop the chart showing the organisation correctly.'},
    decision: {title: 'Needs a decision', note: 'Nothing is broken — someone needs to say where these belong.'},
};

const WHERE = {current: 'Current org', future: 'Future org', both: 'Both'};

function findIssues(records, cfgCurrent, cfgFuture) {
    const out = [];
    const idOf = r => normId(readText(r, cfgCurrent.employeeIdField));
    const counts = new Map();
    (records || []).forEach(r => {
        const id = idOf(r);
        if (id) counts.set(id, (counts.get(id) || 0) + 1);
    });
    const known = new Set(counts.keys());
    const seenDup = new Map();

    (records || []).forEach(r => {
        const id = idOf(r);
        // A vacant seat has no name, so several land in the list as identical
        // rows that can only be told apart by opening each one. Fall back to
        // the job title, which is what the seat actually is.
        const name = readText(r, cfgCurrent.nameField)
            || readText(r, cfgFuture.jobTitleField)
            || readText(r, cfgCurrent.jobTitleField)
            || 'Vacant position';
        const push = (kind, state, detail) =>
            out.push({kind, state, detail, record: r, name, id: id || '—'});

        if (!id) { push('noId', 'both', 'No position ID on this row'); return; }
        if (counts.get(id) > 1) {
            seenDup.set(id, (seenDup.get(id) || 0) + 1);
            push('duplicateId', 'both',
                `Copy ${seenDup.get(id)} of ${counts.get(id)} sharing ID ${id}`);
        }

        [['current', cfgCurrent], ['future', cfgFuture]].forEach(([state, cfg]) => {
            const mgr = normId(readText(r, cfg.managerIdField));
            if (mgr && mgr === id) { push('selfManaged', state, 'Its own manager'); return; }
            if (mgr && !known.has(mgr)) {
                push('detached', state, `Reports to position ${mgr}, which is not in the data`);
                return;
            }
            if (!mgr) {
                const hasOrg = !!readText(r, cfg.departmentField).trim();
                // Reports in EITHER state, not just this one. The chief executive
                // has no manager and no organisation by definition, and when the
                // row below him happens to be broken he has no current reports
                // either — which flagged the top of the organisation as floating.
                // Someone the future org still reports to was never unplaced.
                const hasReports = [cfgCurrent, cfgFuture].some(c =>
                    (records || []).some(o => normId(readText(o, c.managerIdField)) === id));
                if (!hasOrg && !hasReports) push('unplaced', state, 'No manager and no organisation');
            }
        });
    });
    return out;
}

function IssuesView({table, records}) {
    const cfgCurrent = useMemo(() => resolveFields(table, CHARTS.current), [table]);
    const cfgFuture = useMemo(() => resolveFields(table, CHARTS.future), [table]);
    const issues = useMemo(
        () => findIssues(records, cfgCurrent, cfgFuture),
        [records, cfgCurrent, cfgFuture],
    );
    const grouped = useMemo(() => {
        const g = {};
        issues.forEach(i => { (g[i.kind] = g[i.kind] || []).push(i); });
        return g;
    }, [issues]);

    const total = (records || []).length;
    const kinds = Object.keys(ISSUE_KINDS).filter(k => grouped[k]);
    const breaks = issues.filter(i => ISSUE_KINDS[i.kind].severity === 'break').length;

    if (issues.length === 0) {
        return (
            <div className="issues-wrap">
                <div className="issues-clear">
                    <div className="issues-tick">✓</div>
                    <h2>Nothing to look at</h2>
                    <p>All {total} positions are correctly connected in both organisations.</p>
                </div>
            </div>
        );
    }

    return (
        <div className="issues-wrap">
            <div className="issues-head">
                <h2>Org structure issues</h2>
                <p>
                    {breaks > 0
                        ? <>{breaks} of the {total} positions {breaks === 1 ? 'is' : 'are'} not
                            showing correctly on the chart{issues.length > breaks
                                ? <>, and {issues.length - breaks} {issues.length - breaks === 1
                                    ? 'needs a decision' : 'need a decision'}</> : ''}.</>
                        : <>{issues.length} {issues.length === 1 ? 'position needs' : 'positions need'} a
                            decision. Nothing is broken.</>}
                    {' '}Select any row to open it in Airtable.
                </p>
                {/* An interface extension only ever sees the rows the element's
                    filter hands it, so "the manager is not in the data" can mean
                    "not in YOUR data". Nothing here can tell the two apart — the
                    rows simply never arrive — so say it rather than let someone
                    raise a correction for a row that is perfectly fine. */}
                <p className="issues-caveat">
                    This covers the {total} positions shared with you. A position
                    that reports to someone outside your access will appear below as
                    a missing manager, even where the data is correct.
                </p>
            </div>
            {['break', 'decision'].map(sev => {
                const ks = kinds.filter(k => ISSUE_KINDS[k].severity === sev);
                if (!ks.length) return null;
                return (
                    <div className="issue-band" key={sev}>
                        <div className="issue-band-head">
                            <span className={`issue-dot ${sev}`} />
                            <h3>{SEVERITY[sev].title}</h3>
                            <p>{SEVERITY[sev].note}</p>
                        </div>
                        {ks.map(kind => (
                            <section className="issue-group" key={kind}>
                                <h4>
                                    {ISSUE_KINDS[kind].label}
                                    <span className={`issue-count ${sev}`}>{grouped[kind].length}</span>
                                </h4>
                                <p className="issue-blurb">{ISSUE_KINDS[kind].meaning}</p>
                                <p className="issue-action"><strong>What to do:</strong> {ISSUE_KINDS[kind].action}</p>
                                <table className="issue-table">
                                    <thead>
                                        <tr>
                                            <th>Position</th><th>ID</th>
                                            <th>Applies to</th><th>Detail</th>
                                        </tr>
                                    </thead>
                                    <tbody>
                                        {grouped[kind].map((i, n) => (
                                            <tr key={`${kind}-${n}`} onClick={() => expandRecord(i.record)}
                                                title="Open this position in Airtable">
                                                <td>{i.name}</td>
                                                <td className="issue-id">{i.id}</td>
                                                <td><span className={`issue-state ${i.state}`}>{WHERE[i.state]}</span></td>
                                                <td className="issue-detail">{i.detail}</td>
                                            </tr>
                                        ))}
                                    </tbody>
                                </table>
                            </section>
                        ))}
                    </div>
                );
            })}
        </div>
    );
}

function OrgChartShell({table}) {
    const records = useRecords(table);
    const session = useSession();
    const viewerEmail = normName(session && session.currentUser ? session.currentUser.email : '');
    const viewerName = normName(session && session.currentUser ? session.currentUser.name : '');
    const [picked, setPicked] = useState(null);

    const {customPropertyValueByKey} = useCustomProperties(getCustomProperties);
    const isBP = customPropertyValueByKey?.audience === AUDIENCE.BP;
    const charts = isBP ? BP_CHARTS : CHARTS;

    const adminSet = useMemo(
        () => new Set((COMMON.adminEmails || []).map(normName)),
        [],
    );
    const isAdmin = adminSet.has(viewerEmail);

    // A business partner manages nobody, so "do you have direct reports" would
    // hide both tabs. For them the question is whether the permission tag puts
    // any rows in their scope.
    const audienceOf = nodeMap => (isBP
        ? Object.values(nodeMap).filter(n => n.visibleLeaders.includes(viewerEmail)
            || (viewerName && n.visibleLeaders.includes(viewerName))).length
        : null);

    const current = useMemo(() => {
        const {nodeMap} = buildOrg(records || [], resolveFields(table, charts.current));
        const st = viewerStatus(nodeMap, (records || []).length, viewerEmail);
        return isBP ? {...st, found: true, directs: audienceOf(nodeMap)} : st;
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [records, table, viewerEmail, viewerName, isBP, charts]);
    const future = useMemo(() => {
        const {nodeMap} = buildOrg(records || [], resolveFields(table, charts.future));
        const st = viewerStatus(nodeMap, (records || []).length, viewerEmail);
        return isBP ? {...st, found: true, directs: audienceOf(nodeMap)} : st;
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [records, table, viewerEmail, viewerName, isBP, charts]);

    // An admin is not scoped to a branch, so the manager test does not apply to
    // them — they get both charts.
    //
    // The viewer's own row may be absent even when they are a manager. Roche's
    // access field does not always list a leader on their own position, so an
    // interface filtered on "is current user" hands the extension that leader's
    // whole team and not their own seat. Their reports are right there; the one
    // row we would have anchored on is the one missing. When that happens we
    // cannot count anyone's reports, so we show both charts and let each render
    // what it was given — the rows that arrived are already the rows Airtable
    // decided this person may see.
    const anchored = current.found || future.found;
    const available = useMemo(() => {
        if (isAdmin) return ['current', 'future'];
        if (!anchored) return ['current', 'future'];
        // "Do you have direct reports" is the right question for a manager and
        // a meaningless one for a BP: they manage nobody and are authorised to
        // read both states. Asking it of them hid both tabs.
        if (isBP) return ['current', 'future', 'issues'];
        const a = [];
        if (current.directs > 0) a.push('current');
        if (future.directs > 0) a.push('future');
        return a;
    }, [isAdmin, isBP, anchored, current.directs, future.directs]);

    const view = picked && available.includes(picked) ? picked : available[0];

    // Printed under any dead-end message. Three different causes have been
    // producing one sentence, and from a screenshot they look identical: no
    // rows at all, rows but no row of the viewer's own, or a field name that
    // did not resolve. Say which, and say which build said it, so the next
    // report is one line instead of a round trip.
    //
    // A business partner's numbers are NOT reports — `directs` holds how many
    // rows tag them in the access field. Printing "reports now 0" at someone
    // who manages nobody by definition reads as "you manage nobody", and sends
    // them to the reporting lines when the answer is in the tagging. Say which
    // audience this element is set to, and for a BP say whether the access
    // field resolved and whether it holds anything for ANYONE: that separates
    // a field that is not exposed, a field that was emptied, and a person who
    // is simply not on it.
    const bpAccess = useMemo(() => {
        if (!isBP) return null;
        const cfgNow = resolveFields(table, charts.current);
        return {name: charts.current.visibleLeadersField, resolved: !!cfgNow.visibleLeadersField};
    }, [table, isBP, charts]);

    const diagnostic = isBP
        ? `${BUILD} · audience BP · rows ${(records || []).length}` +
            ' · every row delivered is drawn; the interface filter decides which'
        : `${BUILD} · audience manager · rows ${(records || []).length}` +
            ` · email field ${current.resolved ? 'resolved' : 'NOT RESOLVED'}` +
            ` · your row ${current.found || future.found ? 'found' : 'not found'}` +
            ` · reports now ${current.directs}, future ${future.directs}`;

    if (!viewerEmail) {
        return (
            <Shell>
                <div className="empty-state">
                    This org chart is personalised, and your account could not be
                    identified. If you are signed in and still see this, ask an
                    administrator to check your email against the employee record.
                </div>
            </Shell>
        );
    }

    // Not in the data at all — no rows reached the extension. This is the only
    // case that is genuinely a provisioning gap. Having no row of your OWN is
    // not: see the note on `anchored` above.
    if (!isAdmin && !current.anyRows && !future.anyRows) {
        return (
            <Shell>
                <div className="empty-state">
                    We could not find a record for <strong>{viewerEmail}</strong> in
                    the organisation data. This is a set-up issue rather than
                    anything about your role — please contact the project team.
                    <div className="empty-diag">{diagnostic}</div>
                </div>
            </Shell>
        );
    }

    // Scenario 4: present in the data, managing no one in either state.
    if (available.length === 0) {
        return (
            <Shell>
                <div className="empty-state">
                    {isBP
                        ? <>No positions reached this chart. The interface filter
                            on <code>{bpAccess.name}</code> is returning no rows for
                            your account — ask the project team to check it.</>
                        /* PLACEHOLDER — awaiting agreed wording from HR. */
                        : <>There is no org chart to show for your account.</>}
                    <div className="empty-diag">{diagnostic}</div>
                </div>
            </Shell>
        );
    }

    return (
        <div className="org-root org-root-tabbed">
            {available.length > 1 && (
                <div className="chart-tabs" role="tablist">
                    {available.map(k => (
                        <button
                            key={k}
                            role="tab"
                            aria-selected={view === k}
                            className={`chart-tab${view === k ? ' active' : ''}`}
                            onClick={() => setPicked(k)}
                        >
                            {k === 'issues' ? 'Org structure issues' : charts[k].label}
                        </button>
                    ))}
                </div>
            )}
            {/* `key` remounts the chart on a tab change so no filter, focus or
                zoom carries over from the other organisation. */}
            {view === 'issues'
                ? <IssuesView table={table} records={records} />
                : <WorkdayChart key={`${view}-${isBP ? 'bp' : 'mgr'}`} table={table}
                    fields={charts[view]} viewerName={viewerName} isBP={isBP} />}
        </div>
    );
}

function OrgChartApp() {
    const base = useBase();
    const namedTable = FIELDS.tableName
        ? (typeof base.getTableByNameIfExists === 'function'
            ? base.getTableByNameIfExists(FIELDS.tableName)
            : base.tables.find(t => t.name === FIELDS.tableName))
        : null;
    const table = namedTable || base.tables[0];

    if (!table) {
        return (
            <div style={{padding: 16, color: '#dc2626'}}>
                {FIELDS.tableName
                    ? `Table "${FIELDS.tableName}" not found. Check tableName in the FIELDS config, or configure a table in the Data panel.`
                    : 'No table found. Please configure a table in the Data panel.'}
            </div>
        );
    }

    return <OrgChartShell table={table} />;
}

initializeBlock({interface: () => <OrgChartApp />});
