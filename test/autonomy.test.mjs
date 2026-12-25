// Only the orchestrator's own switch makes a run unattended; the project and global settings just explain.
import { fake } from "./fakes.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { autonomyCmd } from "../bin/lib/runtime.mjs";
import { autonomy } from "../bin/lib/workmux.mjs";

const PROJECT_OFF = "Codemaxxing is OFF for this project (not set)\n";
const PROJECT_ON = "⚡ Codemaxxing is ON for this project (/repo/.workmux.yaml)\n";
const GLOBAL_ON = `⚡ Codemaxxing is ON globally (applies to this project)\n${PROJECT_OFF}`;
const TOO_OLD = { status: 2, stderr: "error: unrecognized subcommand 'codemaxxing'" };
const OFF = { orchestrator: "id-1\n" };
const ON = { ...OFF, on: "1\n" };

function answers(t, { orchestrator = "", on = "", status = PROJECT_OFF } = {}) {
  const tmux = {
    "@workmux_orchestrator": orchestrator,
    "@workmux_orchestrator_codemaxxing": on,
    "#{window_name}": "orchestrator-docs\n",
  };
  return fake(t, (name, args) => {
    if (name === "tmux") return tmux[args.at(-1)];
    if (name === "workmux" && args.join(" ") === "codemaxxing status") return status;
  });
}

function ask(t, setup) {
  const f = answers(t, setup);
  return { ...autonomy("%1", "/repo"), f };
}

const decision = ({ autonomy: value, source, project }) => ({ autonomy: value, source, project });

function command(t, setup, opts = {}) {
  answers(t, setup);
  const streams = { out: [], err: [] };
  t.mock.method(console, "log", (line) => streams.out.push(line));
  t.mock.method(console, "error", (line) => streams.err.push(line));
  process.env.TMUX_PANE = "%1";
  t.after(() => delete process.env.TMUX_PANE);
  autonomyCmd(opts);
  return streams;
}

test("the orchestrator's switch on is codemaxxing without a warning", (t) => {
  const got = ask(t, ON);
  assert.deepEqual(decision(got), { autonomy: "codemaxxing", source: "window", project: null });
  assert.equal(got.warning, null);
});

test("a project that is on leaves an orchestrator whose switch is off attended, with a warning", (t) => {
  const got = ask(t, { ...OFF, status: PROJECT_ON });
  assert.deepEqual(decision(got), { autonomy: "attended", source: "window", project: "project" });
  assert.match(got.warning, /for this project.*workmux codemaxxing on --orchestrator '?orchestrator-docs/);
  assert.equal(got.f.ran(/^workmux codemaxxing status$/)[0].opts.cwd, "/repo");
});

test("codemaxxing on for every project warns the same way", (t) => {
  const got = ask(t, { ...OFF, status: GLOBAL_ON });
  assert.deepEqual(decision(got), { autonomy: "attended", source: "window", project: "global" });
  assert.match(got.warning, /for every project/);
});

test("an orchestrator with both switches off is attended without a warning", (t) => {
  const got = ask(t, OFF);
  assert.deepEqual(decision(got), { autonomy: "attended", source: "window", project: null });
  assert.equal(got.warning, null);
});

test("the human's own session stays attended in a project that is on, without a warning", (t) => {
  const got = ask(t, { status: PROJECT_ON });
  assert.deepEqual(decision(got), { autonomy: "attended", source: null, project: "project" });
  assert.equal(got.warning, null);
});

test("outside tmux is attended even in a project that is on", (t) => {
  answers(t, { ...ON, status: PROJECT_ON });
  assert.deepEqual(decision(autonomy(undefined, "/repo")), { autonomy: "attended", source: null, project: "project" });
});

test("a workmux too old to answer only loses the explanation", (t) => {
  const off = ask(t, { ...OFF, status: TOO_OLD });
  assert.deepEqual(decision(off), { autonomy: "attended", source: "window", project: null });
  assert.equal(off.warning, null);
  assert.equal(ask(t, { ...ON, status: TOO_OLD }).autonomy, "codemaxxing");
});

test("the command says which switch decided after the word callers parse", (t) => {
  assert.deepEqual(command(t, ON), { out: ["codemaxxing (orchestrator switch is on)"], err: [] });
  assert.deepEqual(command(t, OFF), { out: ["attended (orchestrator switch is off)"], err: [] });
  assert.deepEqual(command(t), { out: ["attended (not an orchestrator window)"], err: [] });
});

test("the command warns on stderr, and only inside the JSON with --json", (t) => {
  const setup = { ...OFF, status: PROJECT_ON };
  const plain = command(t, setup);
  assert.deepEqual(plain.out, ["attended (orchestrator switch is off)"]);
  assert.match(plain.err.join("\n"), /own switch is off/);
  const { out, err } = command(t, setup, { json: true });
  const got = JSON.parse(out.join("\n"));
  assert.deepEqual(decision(got), { autonomy: "attended", source: "window", project: "project" });
  assert.match(got.warning, /own switch is off/);
  assert.deepEqual(err, []);
});
