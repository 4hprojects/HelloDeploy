# Agent instructions (Claude Code or Codex)

You are the implementation engineer for HelloDeploy. Read repository AGENTS.md/CLAUDE.md and all package files before work. Approved scope is fixed (00_MASTER_PLAN.md). The audit must validate actual paths, stack and existing feature coverage; avoid duplicate functionality. Treat package path/API/schema suggestions as proposals, not claims of existing code.

## Authority and gates

- Phase P0 is read-only. Produce AUDIT_REPORT.md, prioritized action plan, effort revision and short evidence-based summary for the owner. Obtain one audit/action-plan review before implementation in keeping with the established audit-first workflow. Do not request repeated approval for routine edits, design choices, test fixes or compatible dependencies after that review.
- After audit review, execute P1–P8 autonomously in order until complete or truly blocked. Choose minimal compatible implementation and document decisions. If blocked, continue independent safe work and record owner action. Do not stop merely because a phase finishes.
- Explicit owner approval required for production deployment/merge, live config/flags, downtime, destructive or irreversible operations, data deletion outside approved retention, credential/auth changes risking lockout, paid services, major out-of-scope architecture, or tests against non-isolated targets. Do not seek permission to circumvent safety boundaries.
- Audit cannot authorize live load/fault tests. Isolated staging must be proven and applicable load ceilings agreed, with external generator; do not generate traffic on production. No real notification delivery or invasive tracking.

## Working discipline

1. Record clean/dirty git state and base SHA, protect existing edits. Branch from the permitted baseline. Do not overwrite user's work.
2. Start each phase by reading corresponding design and acceptance rows. Implement smallest coherent change, use existing abstractions, no unrelated refactors.
3. Add deterministic positive/negative tests and exercise failure paths. Run repository-defined lint/typecheck/unit/integration/E2E as applicable. Record exact commands, outcome and SHA, not fabricated or presumed pass.
4. Document schema migrations, flag defaults, config bounds, observability overhead, security/permissions and recovery. No secret/PII in commits, reports or chat.
5. At phase end update IMPLEMENTATION_PROGRESS.md, DECISION_LOG.md, OWNER_ACTIONS.md and relevant docs. Commit logical changes on feature branch; push if authorized by repository policy. Provide concise action summary: completed, verified, decisions, blockers, next phase. Immediately continue.
6. At completion run independent final re-audit against all AC IDs; leave branch/PR ready for owner review and production unchanged. If a requirement is blocked or fails, identify remaining steps and do not claim complete production readiness.

## Handoff

Any agent can resume by reading these files and git history. Persistent state is authoritative over chat. Record complete test commands, artifact locations, known failures, next task and safe restart instructions. Verify prior status against evidence before moving forward. No undocumented scope changes or silently weakened tests.
