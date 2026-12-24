// Codemaxxing is on when the window, the project or every project has it, as workmux reports it.
import { fake } from "./fakes.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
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
