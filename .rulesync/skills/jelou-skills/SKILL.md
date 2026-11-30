---
name: jelou-skills
description: >-
  On-demand router for all Jelou platform skills: CLI, projects, workflows
  (build/test/audit/cost/retire), functions, databases, logs, metrics,
  WhatsApp, KYC, Shop, Sites, settings, and workspace graph. Load whenever a
  task touches Jelou.
targets:
  - '*'
---
# Jelou skills gateway

Pick the matching skill(s) below, read its `SKILL.md` at
`~/.agents/skill-packs/<skill>/SKILL.md` (plus any relative
references/scripts inside that folder), and follow its workflow.

| Skill | Use for |
|---|---|
| `jelou` | Jelou CLI setup, account switching, org secrets, and skill ownership map |
| `jelou-project` | Link a local directory to a Jelou project and fetch/push workflows |
| `jelou-graph` | Map a Jelou workspace or org monorepo as a dependency graph |
| `jelou-build-workflows` | Build, extend, or fix conversational workflows (nodes, branches, copy) |
| `jelou-test-workflows` | Test, QA, smoke-check, or debug Jelou workflows and tools |
| `jelou-audit-workflows` | Audit a Jelou bot/workflow for production readiness and risk |
| `jelou-cost-workflows` | Read-only cost diagnosis of a Jelou project down to specific nodes |
| `jelou-retire-workflows` | Evaluate whether a Jelou workflow or tool is unused and safe to retire |
| `jelou-functions` | Write, test, deploy, or debug Jelou Functions (serverless Deno handlers) |
| `jelou-databases` | Create/inspect Jelou managed databases, collections, fields, and records |
| `jelou-logs` | Triage production conversation history for real user incidents |
| `jelou-metrics` | Query Jelou company metrics catalog and compute dashboard insights |
| `jelou-whatsapp` | Manage WhatsApp numbers, Flows assets, templates, and campaigns |
| `jelou-kyc` | Jelou KYC (biometrics) CLI onboarding, status, and advanced config |
| `jelou-shop` | Jelou Shop storefront catalog, products, branches, and activation |
| `jelou-sites` | Jelou Sites static apps and webview session integration |
| `jelou-settings` | Discover and manage scoped Jelou configuration via the settings catalog |
