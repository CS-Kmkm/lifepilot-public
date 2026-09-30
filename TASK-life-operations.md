# Life operations design revision

Goal: Incorporate the reviewed LifePilot direction across all life domains, preserving trustworthy records while making planning, execution and replanning first-class.

Scope: Update Japanese requirements, data model, architecture, development plan, README and review report; add a focused domain-workflows document. No implementation, service setup, real data access, commit, push or PR posting is required for this document-update request.

Constraints: Preserve original finance/meals/health requirements and confirmed device/privacy preferences. Clearly distinguish proposed initial scope from later automation. Do not prescribe medical targets or promise integrations not verified. Keep external-service facts already sourced; new material is product design, not vendor-capability research.

Reuse / creation plan: Extend the six existing human-facing documents. Create docs/domain-workflows.md for domain-specific decisions and examples rather than duplicating them across specifications. This is a new contract; completed TASK.md remains unchanged.

Acceptance criteria:
- LO1: Cover exercise, sleep/rest, finance, tasks, routines, supplies/equipment, meals/shopping, and calendar/time; each has supported decisions, inputs, exceptions, priority and acceptance examples.
- LO2: Define shared goals/constraints, proposed/accepted plans, actual observations, uncertain state, approval/replanning and notification limits; avoid automatic plan-to-actual conversion.
- LO3: Add logical data contracts for inventory/cooking, planned payments, routines/occurrences and proposal actions, including provenance, stale approvals, idempotency, undo and privacy lifecycle.
- LO4: Replace finance-first delivery with early cross-domain vertical scenarios and measurable planning/maintenance burden, preserving original acceptance criteria or explicitly documenting scope changes.
- LO5: Check Markdown links, requirement-to-plan coverage and diff hygiene, and obtain one independent technical/structure audit with major findings resolved. Record evidence in docs/review.md.

Open questions: Budget, service choices, OS/native tooling, user-specific activity/sleep targets and priorities need user confirmation before dependent implementation. Proposed domain scope, model boundaries and test scenarios may be decided here and labeled proposals.

Context: Existing documents; PR #1 comment https://github.com/CS-Kmkm/lifepilot/pull/1#issuecomment-5904071969 (read in preceding turn); subsequent discussion broadening food-focused analysis; supplied AGENTS.md and relevant skills.

Status: LO1–LO5 complete. Updated six documents and added docs/domain-workflows.md with eight domain sections. Defined 26 functional and 10 nonfunctional requirements; all functional IDs occur in the implementation plan. Verified 22 local links/anchors, unique requirement IDs and diff hygiene. Claude Opus 5 independent audit and scoped recheck completed with matching answer-model metadata; five major and three minor findings resolved, no remaining major/blocking in the scoped recheck. Minor recheck clarifications incorporated. Durable report: docs/review.md. No implementation, commit, push or PR posting performed. Next implementation gates remain user-specific goals, stack adoption, hosting/budget and external-service conditions. Execution local; audit separate.
