---
name: azure-skills
description: >-
  On-demand router for all Azure, AKS, Entra ID, App Insights, Storage,
  Service Bus/Event Hubs, Kusto/ADX, cost, RBAC, compliance, deploy, and
  Microsoft Foundry skills. Load whenever a task touches Azure or Microsoft
  cloud resources.
targets:
  - '*'
---
# Azure skills gateway

Pick the matching skill(s) below, read its `SKILL.md` at
`~/.agents/skill-packs/<skill>/SKILL.md` (plus any relative
references/scripts inside that folder), and follow its workflow.

| Skill | Use for |
|---|---|
| `azure-prepare` | Prepare Azure apps for deployment (Bicep/Terraform, `azure.yaml`, Dockerfiles) |
| `azure-validate` | Pre-deployment validation for Azure readiness (infra, RBAC, config) |
| `azure-deploy` | Deploy already-prepared Azure apps with `.azure/deployment-plan.md` |
| `azure-diagnostics` | Debug Azure production issues (AppLens, Azure Monitor, resource health) |
| `azure-kusto` | Query Azure Data Explorer (Kusto/ADX) using KQL |
| `azure-messaging` | Troubleshoot Azure Messaging SDKs (Service Bus, Event Hubs) |
| `azure-storage` | Azure Storage (Blob, File Shares, Queue, Table, Data Lake) |
| `azure-kubernetes` | Plan, create, and configure AKS clusters |
| `airunway-aks-setup` | Set up AI Runway on AKS |
| `azure-compute` | Azure VM and VMSS sizing, pricing, autoscale, connectivity |
| `azure-ai` | Azure AI (Search, Speech, OpenAI, Document Intelligence) |
| `azure-aigateway` | Configure Azure API Management as an AI Gateway for models/MCP/agents |
| `microsoft-foundry` | Build, deploy, evaluate, fine-tune, and manage Microsoft Foundry agents/models |
| `azure-hosted-copilot-sdk` | Build/deploy GitHub Copilot SDK (`@github/copilot-sdk`) apps on Azure |
| `appinsights-instrumentation` | Instrument webapps with Azure Application Insights telemetry |
| `azure-rbac` | Find least-privilege Azure RBAC roles and generate CLI/Bicep assignments |
| `entra-app-registration` | Microsoft Entra ID app registration, OAuth 2.0, and MSAL integration |
| `entra-agent-id` | Provision Microsoft Entra Agent Identity Blueprints and Agent Identities |
| `azure-compliance` | Azure compliance/security audits (`azqr`) and Key Vault expiration checks |
| `azure-cost` | Query historical Azure costs, forecast spend, and optimize waste |
| `azure-quotas` | Check/manage Azure quotas and capacity across regions |
| `azure-reliability` | Assess/improve reliability of PaaS apps (Functions, App Service) |
| `azure-resource-lookup` | List, find, and inspect Azure resources across subscriptions/RGs |
| `azure-resource-visualizer` | Generate Mermaid architecture diagrams of Azure resource groups |
| `azure-enterprise-infra-planner` | Architect and provision enterprise Azure infrastructure |
| `azure-cloud-migrate` | Assess and migrate cross-cloud workloads (AWS/GCP/Heroku) to Azure |
| `azure-upgrade` | Upgrade Azure plans/SKUs or modernize Azure SDK dependencies |
