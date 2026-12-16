import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";

const root = new URL("..", import.meta.url);
const files = [".rulesync/subagents/developer.md", ".rulesync/skills/no-comments/SKILL.md"];
const patternIn = (path) => readFileSync(new URL(path, root), "utf8").match(/grep -E '([^']+)' \|\| true/)[1];

const comments = [
  "+// line", "+  /* block", "+   * javadoc", "+# hash", "+#", "+<!-- html -->",
  "+-- sql", "+--[[ lua", "+; ini", "+;; lisp",
];
const code = [
  "+#[derive(Debug)]", "+#![no_std]", "+#!/usr/bin/env node", "+  --json \\", "+---",
  "+;[a, b].forEach(f);", "+    ;;", "+++ b/src/main.rs", "-// removed", " // context",
];

for (const path of files) {
  test(`comment pre-check in ${path} matches comment lines only`, () => {
    const out = execFileSync("grep", ["-E", patternIn(path)], { input: [...comments, ...code].join("\n") });
    assert.deepEqual(out.toString().trimEnd().split("\n"), comments);
  });
}
