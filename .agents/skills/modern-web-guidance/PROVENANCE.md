# Provenance

- Source: https://github.com/GoogleChrome/modern-web-guidance, path `skills/modern-web-guidance/`
- Version: v1.0.0, commit `4dd968349e54ca45a05dd5c818fb035c9054b022` (2026-11-10). Chosen as the newest release at least two weeks old on 2026-11-25 (v1.0.1 and v1.0.2 were newer).
- License: Apache License 2.0 (`LICENSE`, copied from the repository root at that commit).
- Fetched: 2026-11-25 with `gh api repos/GoogleChrome/modern-web-guidance/tarball/<commit>`.
- Copied unchanged: `guides/**` (209 files).
- Changed (Apache-2.0 §4(b) notice): `SKILL.md` is rewritten by the LifePilot project. The upstream workflow ran the npm CLI (`npx -y modern-web-guidance@latest search|retrieve|legacy-scan`, unpinned, telemetry on by default); this copy is searched and read locally through `INDEX.tsv`, and `legacy-scan` is not available. `INDEX.tsv` is generated from the guide file names and first headings.
- Owner decision: #240, 2026-11-25 (plan C: pinned copy in the repository, telemetry off).
- Update: replace `guides/**` and `LICENSE` from a newer release commit (at least two weeks old), regenerate `INDEX.tsv`, and update this file; keep the local workflow in `SKILL.md`.
