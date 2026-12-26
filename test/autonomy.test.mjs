// Codemaxxing is on when the window, the project or every project has it, as workmux reports it.
import { fake } from "./fakes.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { autonomyCmd, workerAutonomy } from "../bin/lib/runtime.mjs";
import { autonomy } from "../bin/lib/workmux.mjs";

const PROJECT_OFF = "Codemaxxing is OFF for this project (not set)\n";
const PROJECT_ON = "⚡ Codemaxxing is ON for this project (/repo/.workmux.yaml)\n";

function ask(t, { window = "", status = PROJECT_OFF } = {}) {
  const f = fake(t, (name, args) => {
    if (name === "tmux") return window;
    if (name === "workmux" && args.join(" ") === "codemaxxing status") return status;
  });
  return { ...autonomy("%1", "/repo"), f };
}

const answer = ({ autonomy: value, source }) => ({ autonomy: value, source });

test("project on with the window unset is codemaxxing, asked in the project folder", (t) => {
  const got = ask(t, { status: PROJECT_ON });
  assert.deepEqual(answer(got), { autonomy: "codemaxxing", source: "project" });
  assert.equal(got.f.ran(/^workmux codemaxxing status$/)[0].opts.cwd, "/repo");
});

test("on for every project is codemaxxing even when the project line says off", (t) => {
  const got = ask(t, { status: `⚡ Codemaxxing is ON globally (applies to this project)\n${PROJECT_OFF}` });
  assert.deepEqual(answer(got), { autonomy: "codemaxxing", source: "global" });
});

test("window on is codemaxxing", (t) => {
  assert.deepEqual(answer(ask(t, { window: "1\n" })), { autonomy: "codemaxxing", source: "window" });
});

test("both off is attended", (t) => {
  assert.deepEqual(answer(ask(t)), { autonomy: "attended", source: null });
});

test("a workmux too old to answer is attended", (t) => {
  const status = { status: 2, stderr: "error: unrecognized subcommand 'codemaxxing'" };
  assert.deepEqual(answer(ask(t, { status })), { autonomy: "attended", source: null });
});

const GLOBAL_ON = `⚡ Codemaxxing is ON globally (applies to this project)\n${PROJECT_OFF}`;

function command(t, { orchestrator = "", on = "", status = PROJECT_OFF } = {}, opts = {}) {
  const tmux = { "@workmux_orchestrator": orchestrator, "@workmux_orchestrator_codemaxxing": on };
  fake(t, (name, args) => {
    if (name === "tmux") return tmux[args.at(-1)];
    if (name === "workmux" && args.join(" ") === "codemaxxing status") return status;
  });
  const streams = { out: [], err: [] };
  t.mock.method(console, "log", (line) => streams.out.push(line));
  t.mock.method(console, "error", (line) => streams.err.push(line));
  process.env.TMUX_PANE = "%1";
  t.after(() => delete process.env.TMUX_PANE);
  autonomyCmd(opts);
  return streams;
}

const OFF = { orchestrator: "id-1\n" };

test("the command says which setting decided after the word callers parse", (t) => {
  const lines = [
    [{ ...OFF, on: "1\n" }, "codemaxxing (orchestrator switch is on)"],
    [{ status: PROJECT_ON }, "codemaxxing (project setting is on)"],
    [{ status: GLOBAL_ON }, "codemaxxing (global setting is on)"],
    [OFF, "attended (orchestrator switch, project setting and global setting are off)"],
  ];
  for (const [setup, line] of lines) assert.deepEqual(command(t, setup), { out: [line], err: [] });
});

test("an orchestrator whose switch is off is warned that the project setting makes it codemaxxing", (t) => {
  const { out, err } = command(t, { ...OFF, status: PROJECT_ON });
  assert.deepEqual(out, ["codemaxxing (project setting is on)"]);
  assert.match(err.join("\n"), /own switch is off, but the run is codemaxxing because the project setting is on/);
});

test("--json carries the reason and the warning, and prints nothing on stderr", (t) => {
  const { out, err } = command(t, { ...OFF, status: GLOBAL_ON }, { json: true });
  const got = JSON.parse(out.join("\n"));
  assert.deepEqual([got.autonomy, got.source, got.reason], ["codemaxxing", "global", "global setting is on"]);
  assert.match(got.warning, /because the global setting is on/);
  assert.deepEqual(err, []);
});

const PARENT = { pane: "%1", orchestrator: "id-1" };

test("--json names the orchestrator that called, or null outside one's window", (t) => {
  const parentOf = (setup) => JSON.parse(command(t, setup, { json: true }).out.join("\n")).parent;
  assert.deepEqual(parentOf(OFF), PARENT);
  assert.equal(parentOf({}), null);
});

function workerNow(t, { orchestrator = "id-1\n", on = "", status = PROJECT_OFF, parent = PARENT, tmuxFails = false } = {}) {
  const tmux = { "@workmux_orchestrator": orchestrator, "@workmux_orchestrator_codemaxxing": on };
  fake(t, (name, args) => {
    if (name === "tmux") return tmuxFails ? { status: 1 } : tmux[args.at(-1)];
    if (name === "workmux" && args.join(" ") === "codemaxxing status") return status;
  });
  return workerAutonomy({ repo: "/repo", autonomy: "codemaxxing", parent });
}

for (const [what, setup, expected] of [
  ["its orchestrator's switch on", { on: "1\n" }, "codemaxxing"],
  ["its orchestrator's switch off", {}, "attended"],
  ["the project on", { status: PROJECT_ON }, "codemaxxing"],
  ["its orchestrator's pane now another orchestrator's", { orchestrator: "id-2\n", on: "1\n" }, "attended"],
  ["its orchestrator's pane closed", { tmuxFails: true }, "attended"],
  ["no orchestrator recorded", { parent: null, on: "1\n" }, "attended"],
  ["workmux failing", { status: { status: 2 } }, "attended"],
]) {
  test(`a worker recorded as codemaxxing is ${expected} with ${what}`, (t) => assert.equal(workerNow(t, setup), expected));
}
