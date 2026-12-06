# agent-dashboard

Research and design work for rebuilding a home-lab agent dashboard into a read-only, real-time "lab operations center": machines, agents, pipeline stages and a mission graph, plus a later terminal tier and an iOS wrapper.

## What is here

- `proposal-2026-12-06/` holds the proposal.
  - `investigation-report.md`: Part 1, the investigation.
  - Part 2, the terminal integration, is kept private and is not in this repository.
  - `accounts-and-usage-panel.md`: Part 3, the accounts and usage panel.
  - `forward-plan.md`: Part 4, the forward plan.
- `proposal-2026-12-06/workshop/` holds the layout workshop prototypes: self-contained HTML pages that animate **illustrative sample data only**.

## Viewing the workshop

The pages load `sample-data.js` and `theme.css` by relative path, so serve the folder over HTTP rather than opening the files directly:

```bash
python3 -m http.server 8795 --bind 127.0.0.1 --directory proposal-2026-12-06/workshop
```

Then open http://127.0.0.1:8795/.

## Not in this repo

Live lab data, keys, server state and the dashboard's runtime files stay local by design; `.gitignore` is an allow-list.
