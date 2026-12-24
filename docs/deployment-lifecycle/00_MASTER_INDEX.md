# HelloDeploy Deployment Lifecycle Management

Approved scope, 2026-12-20. Target: `4hprojects/HelloDeploy`. Read AGENT_INSTRUCTIONS first, then audit, requirements, architecture, database/API, worker, freeze, UI, admin, schedules, security, tests, phases and production readiness. Track actual progress in IMPLEMENTATION_PROGRESS and OWNER_ACTIONS. This is a specification, not evidence of implementation.

Core: voluntary pause/resume of runtime, independent deployment freeze, safe restart of retained release, admin suspension integration, capacity accounting, public 503 route, durable recovery. Follow with bulk controls, platform freeze and scheduling. Defer idle sleep, request-triggered wake, literal Docker pause, new multi-node architecture and billing. Existing platform readiness gates remain binding. No public hosting activation is authorized merely by completing this feature.
