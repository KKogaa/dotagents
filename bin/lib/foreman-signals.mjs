import { die } from "./cli.mjs";
import { ghCall } from "./git.mjs";

export const SIGNAL_ITEM_RE = /^(?:ci:\S(?:.*\S)?|alert:\d+)$/;

const CI_EVENTS = new Set(["push", "schedule", "workflow_dispatch", "merge_group"]);
const CI_NO_VERDICT = new Set(["cancelled", "skipped"]);
const CI_RED = new Set(["failure", "timed_out", "startup_failure"]);
const SEVERITY_RANK = { note: 1, low: 1, warning: 2, medium: 2, error: 3, high: 3, critical: 4 };
const NO_CODE_SCANNING = /no analysis found|(?:not|must be) enabled/i;
const CI_RUN_FIELDS = "workflowName,status,conclusion,event,url,createdAt";

function branchStem(item) {
  const [kind, ...rest] = item.split(":");
  const name = rest.join(":").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  return `fix/${kind}-${name || "workflow"}`;
}

/** A branch per dispatch: worker cleanup keeps local branches, so a reused name would start from the old fix. */
export const newSignalBranch = (item) => `${branchStem(item)}-t${Math.floor(Date.now() / 1000)}`;

export const isSignalBranch = (item, branch) => new RegExp(`^${branchStem(item)}-t\\d{10}(?:-handoff-[a-z0-9]+)*$`).test(String(branch || ""));

const firstLine = (text) => text.split("\n")[0];

function read(gh, slug, args, what) {
  const r = ghCall(gh, args, slug);
  if (!r.ok) die(`could not read ${what} of ${slug}: ${firstLine(r.err)}`);
  return JSON.parse(r.out);
}

function mergedAfter({ slug, prsOf }, item, evidenceAt) {
  return prsOf(slug).some((p) => isSignalBranch(item, p.headRefName) && Date.parse(p.mergedAt) > Date.parse(evidenceAt));
}

const defaultBranch = ({ slug, gh }) => read(gh, slug, ["api", `repos/${slug}`], "the default branch").default_branch;

function ciMain(context) {
  const { slug, gh, signals } = context;
  const base = defaultBranch(context);
  const runs = read(gh, slug, ["run", "list", "-R", slug, "--branch", base, "--limit", String(signals.run_list_limit),
    "--json", CI_RUN_FIELDS], "the CI runs");
  const latest = new Map();
  for (const run of runs.filter((x) => CI_EVENTS.has(x.event) && !CI_NO_VERDICT.has(x.conclusion))) {
    if (!latest.has(run.workflowName)) latest.set(run.workflowName, run);
  }
  return [...latest.values()]
    .filter((run) => CI_RED.has(run.conclusion) && !mergedAfter(context, `ci:${run.workflowName}`, run.createdAt))
    .map((run) => ({
      item: `ci:${run.workflowName}`, title: `${run.workflowName} is red on ${base}`, url: run.url,
      reason: `ci-main: ${run.workflowName} ${run.conclusion}`,
      task: `Bug fix: the latest "${run.workflowName}" run on ${base} ended in ${run.conclusion}. Read its failed logs (${run.url}), ` +
        "fix the root cause and change only what turns it green.",
    }));
}

const rankOf = ({ rule }) => Math.max(SEVERITY_RANK[rule.severity] || 0, SEVERITY_RANK[rule.security_severity_level] || 0);

function openAlerts({ slug, gh }) {
  const r = ghCall(gh, ["api", `repos/${slug}/code-scanning/alerts?state=open&per_page=100`, "--paginate", "--jq", ".[] | @json"], slug);
  if (r.ok) return r.out.split("\n").filter(Boolean).map((line) => JSON.parse(line));
  if (NO_CODE_SCANNING.test(r.err)) return [];
  return die(`could not read the code-scanning alerts of ${slug}: ${firstLine(r.err)}`);
}

function alertItem(alert) {
  const { path, start_line: line } = alert.most_recent_instance.location;
  const { severity: level, security_severity_level: security } = alert.rule;
  const severity = (SEVERITY_RANK[security] || 0) >= rankOf(alert) ? security : level;
  const where = `${path}:${line}`;
  return {
    item: `alert:${alert.number}`, title: `${alert.rule.id} at ${where}`, url: alert.html_url,
    reason: `code-scanning: ${severity} #${alert.number} ${alert.rule.id}`,
    task: `Bug fix: code-scanning alert #${alert.number}, rule ${alert.rule.id} (${severity}) at ${where}. ` +
      "Fix the flagged code and nothing else. Never dismiss the alert or turn the rule off.",
  };
}

function codeScanning(context) {
  const { slug, gh, signals } = context;
  const min = SEVERITY_RANK[signals.min_severity] ||
    die(`config error: foreman.signals.min_severity must be one of ${Object.keys(SEVERITY_RANK).join(", ")}`);
  const alerts = openAlerts(context).filter((a) => rankOf(a) >= min)
    .sort((a, b) => rankOf(b) - rankOf(a) || a.number - b.number);
  let analysedAt;
  const awaitingAnalysis = (item) => {
    if (!mergedAfter(context, item, 0)) return false;
    analysedAt ??= read(gh, slug, ["api", `repos/${slug}/code-scanning/analyses?ref=refs/heads/${defaultBranch(context)}&per_page=1`],
      "the latest analysis")[0]?.created_at;
    return mergedAfter(context, item, analysedAt);
  };
  return alerts.map(alertItem).filter((x) => !awaitingAnalysis(x.item));
}

export const SIGNAL_SOURCES = { "ci-main": ciMain, "code-scanning": codeScanning };
