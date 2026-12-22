# Manager test harness

Runs the extension's own functions — `buildOrg`, `deriveRootsTotals`,
`viewerStatus`, `nodeForViewer`, `resolveFields` — over a CSV export of
`0. Employee and Position Master List`, for **every leader on both charts**,
and checks three things per leader:

- every configured field name resolves against the real columns;
- the number of direct reports the tab gating counts equals the number the
  drawn tree has;
- the subtree the viewer is shown equals the subtree the hierarchy gives them.

The functions are extracted from `frontend/index.js` by name rather than
re-implemented, so the harness tests the shipped code. Re-extract after
changing any of them:

    node scripts/test/extract.mjs            # refresh ext.mjs from frontend/index.js
    node scripts/test/managers.test.mjs      # run the suite

Point `CSV` in `managers.test.mjs` at a fresh export when the data changes.

Three failures this caught, each of which rendered a plausible-looking chart:
a walk that aborted at its own root so no subtree was ever added; a viewer
lookup that landed on a duplicate stub row with no reports; and tab gating that
counted reports by manager id while the tree also linked by name.
