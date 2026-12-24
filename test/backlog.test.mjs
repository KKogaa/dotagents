// Tests for how bin/backlog publishes brief.md. Runs the real script against a fake
// `gh` that keeps issues and the project README in a JSON file.
//   node --test test/backlog.test.mjs
import "./isolate.mjs";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const tempDirs = [];
after(() => tempDirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "backlog");

const FAKE_GH = `#!/usr/bin/env node
const fs = require("fs");
const db = JSON.parse(fs.readFileSync(process.env.FAKE_GH_DB, "utf8"));
const a = process.argv.slice(2);
const flag = (n) => a[a.indexOf(n) + 1];
const out = (v) => process.stdout.write(typeof v === "string" ? v : JSON.stringify(v));
const save = () => fs.writeFileSync(process.env.FAKE_GH_DB, JSON.stringify(db));
const url = (n) => "https://github.com/o/r/issues/" + n;
const cmd = a[0] + " " + a[1];
if (cmd === "label list") out([{ name: "epic" }, { name: "story" }]);
else if (cmd === "label create") { (db.labels ||= []).push(a[2]); save(); }
else if (cmd === "issue list") out(db.issues);
else if (cmd === "issue create") {
  const number = db.issues.length + 1;
  db.issues.push({ number, title: flag("--title"), body: fs.readFileSync(0, "utf8"), url: url(number),
    labels: a.flatMap((x, i) => (x === "--label" ? [a[i + 1]] : [])) });
  save(); out(url(number));
} else if (cmd === "issue edit") {
  db.edits.push(Number(a[2]));
  db.issues.find((i) => i.number === Number(a[2])).body = fs.readFileSync(0, "utf8");
  save();
} else if (cmd === "project list") out({ projects: [{ number: 1, title: "Board", id: "P", url: "u" }] });
else if (cmd === "project edit") { db.readme = flag("--readme"); save(); }
else if (cmd === "api graphql") out({ data: { node: { fields: { nodes: db.fields } } } });
else if (cmd === "project field-create") {
  const name = flag("--name");
  db.fields.push({ name, id: "F_" + name, options: flag("--single-select-options").split(",").map((o) => ({ id: "O_" + o, name: o })) });
  save();
} else if (cmd === "project item-edit") { db.itemEdits.push([flag("--project-id"), flag("--field-id"), flag("--single-select-option-id")]); save(); }
else if (cmd === "project item-add") out({ id: "ITEM" });
else if (cmd === "project link") out("");
else if (a[0] === "api") out(a.includes("--jq") ? "1" : []);
else process.exit(1);
`;

const BACKLOG = {
  repo: "o/r",
  project: { owner: "o", title: "Board" },
  product: { name: "Thing", problem: "Nobody can do it." },
  epics: [{ id: "first", title: "First epic", stories: [
    { id: "one", title: "One", story: "As a user, I want one.", acceptance: ["it works"], priority: "P0", size: "S" },
  ] }],
};

function setup(brief) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "backlog-"));
  tempDirs.push(dir);
  fs.writeFileSync(path.join(dir, "gh"), FAKE_GH, { mode: 0o755 });
  const file = path.join(dir, "backlog.json");
  const db = path.join(dir, "db.json");
  fs.writeFileSync(file, JSON.stringify(BACKLOG));
  fs.writeFileSync(db, JSON.stringify({ issues: [], edits: [], readme: "", fields: [{ name: "Title" }], itemEdits: [] }));
  const writeBrief = (text) => fs.writeFileSync(path.join(dir, "brief.md"), text);
  if (brief) writeBrief(brief);
  const run = (cmd) => {
    const env = { ...process.env, PATH: `${dir}${path.delimiter}${process.env.PATH}`, FAKE_GH_DB: db };
    const r = spawnSync(process.execPath, [SCRIPT, cmd, file, "--json"], { env, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout.slice(r.stdout.indexOf("{")));
  };
  const read = () => JSON.parse(fs.readFileSync(db, "utf8"));
  const save = (value) => fs.writeFileSync(db, JSON.stringify(value));
  return { run, read, save, writeBrief };
}

const BRIEF = "# Thing: brief\n\n## Decisions\n- keep $& and $1 as written";

test("apply publishes brief.md to the project README and the epic body only", () => {
  const { run, read } = setup(BRIEF);
  run("apply");
  const { readme, issues: [epic, story] } = read();
  assert.equal(readme, BRIEF);
  assert.ok(epic.body.includes(BRIEF));
  assert.ok(epic.body.indexOf("backlog-id: first") < epic.body.indexOf(BRIEF));
  assert.ok(!story.body.includes(BRIEF));
});

test("re-apply refreshes only the brief block and keeps edits made on GitHub", () => {
  const { run, read, save, writeBrief } = setup(BRIEF);
  run("apply");
  const db = read();
  db.issues[0].body = `Edited on GitHub\r\n\r\n${db.issues[0].body.replace(/\n/g, "\r\n")}\r\n\r\nHuman footer`;
  save(db);
  writeBrief("Changed $& brief");
  assert.equal(run("plan").items[0].briefRefresh, true);
  assert.equal(run("apply").briefRefreshed, 1);
  const { readme, issues: [epic] } = read();
  assert.equal(readme, "Changed $& brief");
  assert.ok(epic.body.startsWith("Edited on GitHub"));
  assert.ok(epic.body.endsWith("Human footer"));
  assert.ok(epic.body.includes("Changed $& brief"));
  assert.ok(!epic.body.includes(BRIEF));
});

test("re-apply with the same brief edits nothing", () => {
  const { run, read } = setup(BRIEF);
  run("apply");
  const edits = read().edits.length;
  assert.equal(run("plan").items[0].briefRefresh, false);
  assert.equal(run("apply").briefRefreshed, 0);
  assert.equal(read().edits.length, edits);
});

test("a brief that quotes the end marker is not duplicated on re-apply", () => {
  const { run, read, writeBrief } = setup("Ends with <!-- brief:end --> in the text");
  run("apply");
  const { body } = read().issues[0];
  assert.equal(run("apply").briefRefreshed, 0);
  assert.equal(read().issues[0].body, body);
  writeBrief("Short brief");
  run("apply");
  assert.ok(!read().issues[0].body.includes("in the text"));
});

test("an epic created without a brief gets the block appended once there is one", () => {
  const { run, read, writeBrief } = setup(null);
  run("apply");
  writeBrief(BRIEF);
  assert.equal(run("apply").briefRefreshed, 1);
  assert.ok(read().issues[0].body.includes(BRIEF));
  assert.ok(read().issues[0].body.includes("backlog-id: first"));
});

test("without brief.md the README comes from the product fields and epics have no brief", () => {
  const { run, read } = setup(null);
  assert.equal(run("plan").brief, false);
  run("apply");
  const { readme, issues: [epic] } = read();
  assert.match(readme, /\*\*Problem:\*\* Nobody can do it\./);
  assert.ok(!epic.body.includes("Product brief"));
});

test("apply creates missing Priority and Size fields once and sets the story's options", () => {
  const { run, read } = setup(null);
  run("apply");
  run("apply");
  const { fields, itemEdits } = read();
  assert.deepEqual(fields.map((f) => f.name), ["Title", "Priority", "Size"]);
  assert.ok(itemEdits.some((e) => e.join() === "P,F_Priority,O_P0"));
  assert.ok(itemEdits.some((e) => e.join() === "P,F_Size,O_S"));
});

test("story labels are checked, created when missing and set on the new issue", () => {
  const { run, read } = setup(null);
  const file = path.join(tempDirs.at(-1), "backlog.json");
  const withLabels = (labels, notes = "New screen") => {
    const backlog = { ...structuredClone(BACKLOG), designSystem: "docs/design-system.md" };
    Object.assign(backlog.epics[0].stories[0], { labels, notes });
    fs.writeFileSync(file, JSON.stringify(backlog));
  };
  const validate = () => spawnSync(process.execPath, [SCRIPT, "validate", file], { encoding: "utf8" });
  for (const bad of [["huge"], ["hard", "epic"], "hard"]) {
    withLabels(bad);
    const r = validate();
    assert.equal(r.status, 1);
    assert.match(r.stdout, /labels must be a list of hard,ui,design/);
  }
  for (const vague of [null, "", "Boundaries: src/home.", "Replaces: "]) {
    withLabels(["ui"], vague);
    const r = validate();
    assert.equal(r.status, 1, String(vague));
    assert.match(r.stdout, /a ui story's notes must say "Replaces: \.\.\."/);
  }
  for (const clear of ["Replaces: the old list", "Boundaries: src/home.\n\nRemoves: the banner", "new screen for settings"]) {
    withLabels(["ui"], clear);
    assert.equal(validate().status, 0, clear);
  }
  withLabels(["hard"], null);
  assert.equal(validate().status, 0);
  withLabels(["hard", "ui"]);
  assert.equal(validate().status, 0);
  assert.deepEqual(run("plan").items[1].labels, ["hard", "ui"]);
  run("apply");
  const { labels, issues } = read();
  assert.deepEqual(labels, ["hard", "ui", "design"]);
  assert.deepEqual(issues.map((i) => i.labels), [["epic"], ["story", "hard", "ui"]]);
});

test("ui stories need a design system or a design story behind them", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "backlog-design-"));
  tempDirs.push(dir);
  const file = path.join(dir, "backlog.json");
  const validate = (backlog) => {
    fs.writeFileSync(file, JSON.stringify(backlog));
    return spawnSync(process.execPath, [SCRIPT, "validate", file], { encoding: "utf8" });
  };
  const story = (id, extra) => ({ ...structuredClone(BACKLOG.epics[0].stories[0]), id, notes: "New screen", ...extra });
  const withStories = (stories, extra) => ({ ...BACKLOG, epics: [{ ...BACKLOG.epics[0], stories }], ...extra });
  const ui = (dependsOn) => story("screen", { labels: ["ui"], dependsOn });
  const design = story("look", { labels: ["design"], dependsOn: [] });

  const bare = validate(withStories([ui([]), design]));
  assert.equal(bare.status, 1);
  assert.match(bare.stdout, /story screen: a ui story needs "designSystem"/);
  assert.equal(validate(withStories([ui([])], { designSystem: "docs/design-system.md" })).status, 0);
  assert.equal(validate(withStories([ui([])], { designSystem: " " })).status, 1);
  assert.equal(validate(withStories([ui(["look"]), design])).status, 0);
  assert.equal(validate(withStories([ui(["api"]), story("api", { dependsOn: ["look"] }), design])).status, 0);
  assert.equal(validate(withStories([ui(["api"]), story("api", { dependsOn: [] }), design])).status, 1);
});

test("the schema example is a valid backlog", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "backlog-schema-"));
  tempDirs.push(dir);
  const file = path.join(dir, "backlog.json");
  fs.writeFileSync(file, spawnSync(process.execPath, [SCRIPT, "schema"], { encoding: "utf8" }).stdout);
  const r = spawnSync(process.execPath, [SCRIPT, "validate", file], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});
