---
name: modern-web-guidance
description: |
  Modern web platform best practices (Chrome team guides, pinned local copy v1.0.0). Use when implementing or changing web UI, CSS layout or animation, forms, accessibility, performance, security or client-side JS in this repository: look up the matching guide in this folder first. Not for backend, SQL, CI, tooling or tests. Never run the `modern-web-guidance` npm CLI: this copy is read locally only.
---

# Modern Web Guidance (local, pinned)

Local copy of [GoogleChrome/modern-web-guidance](https://github.com/GoogleChrome/modern-web-guidance) `skills/modern-web-guidance` at v1.0.0 (commit `4dd968349e54ca45a05dd5c818fb035c9054b022`, Apache-2.0, see `LICENSE` and `PROVENANCE.md`). The guides are unchanged; this file replaces the upstream workflow, which ran `npx -y modern-web-guidance@latest …` (an unpinned package with telemetry on by default). Owner decision (#240, 2026-11-25): pinned local copy, no CLI, no telemetry.

## Workflow

1. **Search**: `INDEX.tsv` lists every guide as `id <TAB> path <TAB> title` (209 guides). Search it, and if needed the guide texts, for 2–5 words naming the UI primitive or platform capability (e.g. `dialog`, `form validation`, `text scale`, `focus`, `color contrast`), e.g. `rg -i "dialog" .agents/skills/modern-web-guidance/INDEX.tsv`. Translate a domain intent into the implied UI primitive ("confirm first" → `dialog`).
2. **Retrieve**: read the matching guide in full from its path, plus the broad discipline guide that applies (`accessibility`, `css`, `forms`, `html`, `performance`, `security`, `color`, `typography` …). Where a guide says `See <id> (via npx -y modern-web-guidance@latest retrieve "<id>")`, read `guides/**/<id>.md` instead; never run npx.
3. **Verify**: check the change against the guide: the modern pattern and the fallbacks the guide requires for features that are not Baseline Widely available, without forcing unrequested features.
4. **Disclose**: when a guide shaped a change, name the guide id and the rule that mattered in the work report or PR (one line each). Do not cite guides from memory.

The upstream `legacy-scan` command is not available in this copy (it needs the CLI).

## Browser support

Guides assume Baseline Widely available features are safe without fallbacks; for features that are not, follow the guide's fallback advice unless the project states another browser-support policy.

## In this repository

LifePilot is a Next.js app (read `node_modules/next/dist/docs/` before Next-specific code, per AGENTS.md). UI changes follow the repository's rule: alter only the requested elements and check the affected pages before and after (`pnpm eval:ui --suite capture`, docs/evaluation/ui.md). The evaluation's own measurements (axe, contrast, overflow, flows) stay the evidence; these guides are guidance, not a pass/fail gate.
