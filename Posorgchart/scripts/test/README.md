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

    npm test                                 # extract, then run the suite
    npm test -- "C:\path\to\export.csv"      # against a specific export

It needs a CSV export of the table. Save it as `scripts/test/data.csv`
(gitignored), set `ORGCHART_CSV`, or pass the path as above.

Run it against a fresh export whenever the data changes — it reports any
leader whose chart stops reconciling, including manager ids that point at no
position.

It also covers the **business partner** audience: scope driven by the
permission tag's access list rather than a leader chain, matched on name or
address, with the BP outside their own population.

Three failures this caught, each of which rendered a plausible-looking chart:
a walk that aborted at its own root so no subtree was ever added; a viewer
lookup that landed on a duplicate stub row with no reports; and tab gating that
counted reports by manager id while the tree also linked by name.
