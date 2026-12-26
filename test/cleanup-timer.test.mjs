import { fake } from "./fakes.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { installCleanupTimer } from "../bin/dotagents";

const SERVICE = path.join(process.env.XDG_CONFIG_HOME, "systemd", "user", "dotagents-cleanup.service");

test("the timer's service runs finish --all, then cleanup --kill whatever finish did", (t) => {
  t.mock.property(process, "platform", "linux");
  fake(t, (name) => (name === "sh" ? process.execPath : undefined));
  installCleanupTimer({});
  const service = fs.readFileSync(SERVICE, "utf8");
  assert.match(service, /^Environment="LC_CTYPE=C\.UTF-8"$/m);
  assert.match(service, /^KillMode=process$/m);
  const [, command] = /^ExecStart=\/bin\/sh -c '(.*)'$/m.exec(service);
  assert.match(command, /fleet-worker" finish --all; "[^"]+" "[^"]+fleet-worker" cleanup --kill; \} >> "[^"]+cleanup\.log" 2>&1$/);
});
