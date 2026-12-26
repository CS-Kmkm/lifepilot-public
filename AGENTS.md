<!-- BEGIN:nextjs-agent-rules -->

# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

# Repository pointers

- Toolchain, local startup, and DB rules: README.md (ローカルで起動). Verify with `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm build`; CI-gate script tests: `node --test scripts/ci/*.test.mjs` (docs/ci-quality-gates.md).
- Layout: `src/` app; `tests/` vitest (`tests/browser` = Playwright); `scripts/` ai-worker, ci, derived-search; `docs/` specs; `.ai/` local agent records, never committed (history, not requirements; docs that point there refer to local files).
- Spec entry: docs/refactoring/README.md. Older-version docs are history.
- Use only synthetic loopback databases named `lifepilot_lp2_*`; never point tests or browser runs at real data.
- Evaluation (#229): `pnpm eval:doctor` / `eval:ui` / `eval:test` / `eval:ie` / `eval:smoke` run on disposable embedded PostgreSQL and write `.ai/eval-runs/<run-id>/run.json`; contract and result formats in docs/evaluation/README.md. Prefer them over hand-started servers.
