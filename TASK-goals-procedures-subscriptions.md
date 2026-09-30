# Goals, procedures and subscriptions revision

Goal: Extend the existing Japanese LifePilot design with long-term goals, administrative/life procedures and subscriptions, plus shared principles for increasing/decreasing desired outcomes, freshness, pausing, recovery and optional management.

Scope: Update the seven existing human-facing documents; retain earlier uncommitted edits. No implementation, real records, external account operations, commits, pushes or PR posting.

Constraints: New domains use shared plans, tasks, payments and provenance. Document actual deadlines/terms as user-verified inputs, not legal facts. App tracking suspension must not imply a contract cancellation. Domain opt-out must not silently delete history or existing obligations. Preserve existing functional requirements and distinguish proposed priorities from implementation authorization.

Reuse / creation plan: Extend domain-workflows.md and sections of data-model.md; update requirements, architecture, development plan, README and review report. No new human-facing document is needed. Previous completed contracts remain unchanged.

Acceptance criteria:
- GS1: Three new domains have decisions, inputs, states, exceptions, P0/P1 boundaries and concrete acceptance cases.
- GS2: Shared rules cover increase/decrease/maintain/protect, review timing and source freshness, pause/reduce/retire, temporary capacity, automation failure and opt-out/resumption.
- GS3: Data/API contracts distinguish goal progress from activity, submission from completion, subscription tracking from service status, scheduled charges from actual spending; lifecycle and idempotency are explicit.
- GS4: Requirements map to staged implementation and boundary tests without discarding earlier work. User-specific targets and service terms stay undecided.
- GS5: Links, unique requirement IDs, plan coverage and diff hygiene pass; one independent technical/structure audit and bounded correction recheck resolve major findings; evidence recorded in docs/review.md.

Open questions: User-specific long-term goals, budgets, actual procedures and subscription contracts need user confirmation before use, not before documentation. Model/schema boundaries and proposed scope may be decided here.

Context: Prior seven docs and the latest user request. Shared memory contains no relevant prior-task entry. Execution stays local; independent audit follows subagent-delegation.

Status: GS1–GS5 complete. Seven human-facing documents updated; 11 domains, 34 unique functional and 10 unique nonfunctional requirements, all functional IDs covered by the development plan, 22 local links/anchors verified. Diff hygiene passed. Claude CLI claude-opus-5 with high requested performed an independent technical/structure audit and two bounded rechecks; answer model metadata verified. All major findings resolved, final minor clarifications locally checked. Evidence and limitations are in docs/review.md. No implementation, commits, pushes or PR posting performed.
