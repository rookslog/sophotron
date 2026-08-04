---
name: Bug report
about: Something isn't working
title: 'bug: '
labels: bug
---

**What happened**
A clear description of the bug.

**Which tool / command**
e.g. `get_pdf`, `search_papers`, `npm run smoke`, the MCP client you're using.

**Steps to reproduce**
1.
2.

**Expected vs actual**

**Environment**
- Node version:
- Install method: npm / MCPB / from source
- Semantic Scholar key set? (yes/no)

**Diagnostics**
Output of `npm run check-key` (it never prints your key) and any stderr from the server.

> Note: external access changes over time — if a source 403s, run `npm run check-key` and see "Live-access reality" in CLAUDE.md before filing.
