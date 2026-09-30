# Requirements and development foundation

Goal: Produce a reviewable Japanese requirements and design package for a personal life-management web app covering money, meals, and health, with low-friction ingestion and trustworthy reusable data.

Scope: Requirements, conceptual data model, ingestion and UI contracts, architecture options, implementation backlog, and verification report. No application implementation, service provisioning, real personal-data import, commits, or deployment.

Constraints: Windows / PowerShell. Confirm the package manager before scaffolding. User-facing documents in Japanese; this agent-facing contract in English. User uses iPhone SE gen2, Apple Watch SE, and PC with remote access. External OCR processing is allowed only without training use. User requests maintainability/efficiency and a comparison involving pnpm and Rust. Do not assume browser access to native health stores. No existing repository files were found.

Reuse / creation plan: Create README.md as an entry point and focused docs for requirements, data design, architecture/integrations, implementation plan, and review results. Do not create package manifests or executable migrations before stack confirmation. Use primary vendor documentation for changing integration capabilities.

Acceptance criteria:
- AC1: Requirements cover income/expenses and breakdowns, meals, sleep/activity, input/review, correction, export, and deletion; each MVP requirement has a verifiable acceptance case.
- AC2: Data design defines ownership, provenance, money/unit/time semantics, duplicate handling, revisions, and dashboard aggregation; examples distinguish purchase from consumption and missing values from zero.
- AC3: Architecture distinguishes recommendations from decisions, identifies native-health integration constraints, OCR validation/fallback, security and backup boundaries, and references primary sources.
- AC4: Implementation backlog provides dependencies, implementation gates, test scenarios, and a first vertical slice without selecting an unconfirmed task runner.
- AC5: Check local document links and consistency, perform one independent technical/structure audit, resolve major findings, and record the result and remaining user decisions.

Open questions:
- Main devices and remote access: confirmed above. No existing finance apps.
- External processing: conditional authorization confirmed; exact provider, retention and settings must meet the no-training requirement before enablement.
- Stack and package manager: recommend TypeScript/Next.js/pnpm/PostgreSQL, compare Rust without scaffolding; final adoption at implementation start.
- Budget, hosting region, OS versions, native build environment: needs user confirmation before dependent implementation.
- Detailed table boundaries, MVP scope proposal, acceptance examples: may decide myself, label proposed priorities and targets.

Context: User request, supplied AGENTS.md, task-contract/doc-review/subagent-delegation skills, and cited primary documentation. No relevant prior-task memory entry was found.

Status: AC1–AC5 complete. Six Japanese documents authored; 14 functional requirements map to the implementation plan; 13 local links and the README anchor checked. Independent Claude Opus 5 technical/structure audit and scoped recheck completed with matching answer-model metadata. Major findings resolved; minor clarifications integrated. Durable report: docs/review.md. No application, service provisioning, imports, commits, or deployment performed. Future implementation starts with user decisions on stack adoption, budget/hosting, and OS/native tooling, then D00–D02. Execution stayed local; audit was separate.
