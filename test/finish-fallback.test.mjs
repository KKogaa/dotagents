import { fake } from "./fakes.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { SAVED_WORK, commit, openPr, push } from "../bin/lib/finish-fallback.mjs";

const W = { name: "w", project: "proj", repo: "/repo", path: "/wt", branch: "feat/12-x" };
const TOKEN = `gh${"p"}_${"a".repeat(36)}`;
const GIT = { branch: "feat/12-x", pushTo: "feat/12-x", base: "develop", baseRef: "origin/develop", remoteHead: null, tracked: ["a.js", "b c.js"], untracked: ["notes.md"] };
const facts = ({ pr = null, ...git } = {}) => ({ git: { ...GIT, ...git }, pr });
const OPEN = { number: 7, state: "OPEN", isDraft: false, autoMerge: false };

function setup(t, { open = false, diff = "+ok", check = 0, commits = ["feat: add x", "fix: y"], issue = "OPEN", slug = "KKogaa/proj", respond = () => {} } = {}) {
  const f = fake(t, (name, args) => {
    const own = respond(name, args);
    if (own !== undefined) return own;
    if (name === "workmux" && args[0] === "list") return JSON.stringify([{ handle: "w", is_open: open }]);
    if (name === "workmux" && args[1] === "check") return check ? { status: check, stderr: "git-push-rule\nmore" } : "";
    if (args.includes("get-url")) return `https://github.com/${slug}.git`;
    if (args.includes("diff")) return diff;
    if (args.includes("log")) return commits.join("\n");
    if (name === "gh" && args[0] === "auth") return "token";
    if (name === "gh" && args[0] === "issue") return JSON.stringify({ state: issue });
    if (name === "gh" && args[1] === "create") return "https://github.com/KKogaa/proj/pull/9\n";
  });
  return { ...f, writes: () => f.ran(/^git (push|--literal-pathspecs commit)|^gh pr (create|ready|merge)/) };
}

test("a commit takes only the tracked files, with hooks on, and names the untracked ones", (t) => {
  const f = setup(t);
  const r = commit(W, facts());
  assert.deepEqual(r, { ok: true, note: "committed a.js, b c.js; left untracked: notes.md" });
  const [{ args, opts }] = f.writes();
  assert.deepEqual(args.slice(args.indexOf("--")), ["--", "a.js", "b c.js"]);
  assert.equal(opts.cwd, "/wt");
  assert.doesNotMatch(args.join(" "), /no-verify|Co-Authored/i);
  assert.deepEqual(f.ran(/^git .*\badd\b/), []);
});

for (const [what, options, git] of [
  ["a secret in an added line", { diff: `+${TOKEN}` }, {}],
  ["a secret-shaped path", {}, { tracked: ["a.js", ".env"] }],
]) {
  test(`${what} commits nothing, and only the file is named`, (t) => {
    const f = setup(t, options);
    const r = commit(W, facts(git));
    assert.deepEqual([r.ok, r.park, f.writes()], [false, true, []]);
    assert.match(r.note, options.diff ? /a\.js/ : /: \.env may/);
    assert.ok(!r.note.includes(TOKEN));
  });
}

test("a window that is still open, or that can't be looked up, commits nothing", (t) => {
  for (const options of [{ open: true }, { respond: (name, args) => (args[0] === "list" ? { status: 1 } : undefined) }]) {
    const f = setup(t, options);
    assert.equal(commit(W, facts()).park, true);
    assert.deepEqual(f.writes(), []);
  }
});

test("a hook that refuses a commit or a push fails the step, and its output is not repeated", (t) => {
  setup(t, { respond: (name, args) => (name === "git" && (args.includes("commit") || args[0] === "push") ? { status: 1, stderr: `a.js:1:${TOKEN}` } : undefined) });
  for (const [r, how] of [[commit(W, facts()), "git commit"], [push(W, facts()), "git push"]]) {
    assert.equal(r.ok, false);
    assert.ok(r.note.startsWith(`${how} failed: `));
    assert.ok(!r.note.includes(TOKEN));
  }
});

test("a push names the worker's branch, with hooks on and no force", (t) => {
  const f = setup(t);
  assert.equal(push(W, facts()).ok, true);
  const [{ args, opts }] = f.writes();
  assert.deepEqual(args, ["push", "origin", "HEAD:refs/heads/feat/12-x"]);
  assert.deepEqual([opts.cwd, opts.env.GH_TOKEN], ["/wt", "token"]);
  assert.deepEqual(f.ran(/codemaxxing check/)[0].args, ["codemaxxing", "check", "--cwd", "/wt", "--", "git", ...args]);
});

for (const [what, status, note] of [["refused", 2, /refused by git-push-rule$/], ["unavailable", 1, /could not check/], ["killed", null, /could not check/]]) {
  test(`a deny check that is ${what} parks the push and the PR and changes nothing`, (t) => {
    const f = setup(t, { respond: (name, args) => (args[1] === "check" ? { status, stderr: "git-push-rule\n" } : undefined) });
    for (const r of [push(W, facts({ pr: { ...OPEN, autoMerge: true } })), openPr(W, facts())]) {
      assert.deepEqual([r.ok, r.park], [false, true]);
      assert.match(r.note, note);
    }
    assert.deepEqual(f.writes(), []);
  });
}

test("a push to an open PR first turns its auto-merge off, and makes it a draft when it adds saved work", (t) => {
  const f = setup(t, { commits: [SAVED_WORK] });
  const r = push(W, facts({ pr: { ...OPEN, autoMerge: true } }));
  assert.deepEqual([r.ok, r.note], [true, "turned off the auto-merge of #7; made #7 a draft; pushed to feat/12-x"]);
  assert.equal(f.ran(/codemaxxing check .*--disable-auto/).length, 1);
  assert.deepEqual(f.writes().map((c) => c.line.split(" ").slice(0, 3).join(" ")), ["gh pr merge", "gh pr ready", "git push origin"]);
  assert.match(f.writes()[1].line, /ready 7 .*--undo/);
  const plain = setup(t);
  push(W, facts({ pr: OPEN }));
  assert.equal(plain.writes().length, 1);
});

test("a push that fails still says what was done to the PR", (t) => {
  setup(t, { respond: (name, args) => (name === "git" && args[0] === "push" ? { status: 1 } : undefined) });
  assert.match(push(W, facts({ pr: { ...OPEN, autoMerge: true } })).note, /^turned off the auto-merge of #7; git push failed/);
});

test("a PR that can't be held back is not pushed to", (t) => {
  for (const [pr, word] of [[{ ...OPEN, autoMerge: true }, "merge"], [OPEN, "ready"]]) {
    const f = setup(t, { commits: [SAVED_WORK], respond: (name, args) => (name === "gh" && args[1] === word ? { status: 1, stderr: "no" } : undefined) });
    assert.equal(push(W, facts({ pr })).ok, false);
    assert.deepEqual(f.ran(/^git push/), []);
  }
});

const option = (args, name) => args[args.indexOf(name) + 1];

test("a PR gets its title from the first commit, its body from all, and closes the branch's open issue", (t) => {
  const f = setup(t);
  assert.deepEqual(openPr(W, facts()), { ok: true, note: "opened https://github.com/KKogaa/proj/pull/9" });
  const [{ args }] = f.writes();
  assert.deepEqual(["--head", "--base", "--title"].map((name) => option(args, name)), ["feat/12-x", "develop", "feat: add x"]);
  assert.match(option(args, "--body"), /^ {4}feat: add x\n {4}fix: y$/m);
  assert.match(option(args, "--body"), /^Closes #12$/m);
  assert.ok(!args.includes("--draft"));
});

test("a PR with saved work is a draft, and a closed issue is not named", (t) => {
  const f = setup(t, { commits: ["feat: add x", SAVED_WORK], issue: "CLOSED" });
  assert.match(openPr(W, facts()).note, /as a draft$/);
  const [{ args }] = f.writes();
  assert.ok(args.includes("--draft"));
  assert.doesNotMatch(option(args, "--body"), /Closes/);
});
