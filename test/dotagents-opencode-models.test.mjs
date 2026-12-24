import "./isolate.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "dotagents");

function runDoctorWithFakeOpencode(opencodeScript) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dotagents-opencode-test-"));
  try {
    const bin = path.join(dir, "bin");
    const home = path.join(dir, "home");
    fs.mkdirSync(bin, { recursive: true });
    fs.mkdirSync(home, { recursive: true });

    fs.writeFileSync(
      path.join(bin, "opencode"),
      `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "1.0.0"; exit 0; fi\n${opencodeScript}\n`,
      { mode: 0o755 },
    );

    const r = spawnSync(process.execPath, [SCRIPT, "doctor", "--json"], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        HOME: home,
        DOTAGENTS_NO_CLEANUP_TIMER: "1",
        FLEET_ROUTE_TOKTOP: "off",
      },
    });
    return JSON.parse(r.stdout);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("dotagents doctor verifies configured opencode agent models against opencode models", () => {
  const okRes = runDoctorWithFakeOpencode(
    'printf "zai-coding-plan/glm-5.3\\nzai-coding-plan/glm-5.3-flash\\nzai-coding-plan/glm-5.4\\n"',
  );
  const okMsg = okRes.results.find((r) => r.message.includes("opencode agent models"));
  assert.equal(okMsg?.level, "ok");
  assert.match(okMsg?.message, /4 configured/);

  const badRes = runDoctorWithFakeOpencode(
    'printf "zai-coding-plan/glm-5.3\\nzai-coding-plan/glm-5.4\\n"',
  );
  const badMsg = badRes.results.find((r) => r.message.includes("unknown opencode agent model"));
  assert.equal(badMsg?.level, "fail");
  assert.match(badMsg?.message, /zai-coding-plan\/glm-5\.3-flash/);

  const warnRes = runDoctorWithFakeOpencode('echo "offline" >&2; exit 1');
  const warnMsg = warnRes.results.find((r) => r.message.includes("opencode agent models not verified"));
  assert.equal(warnMsg?.level, "warn");
  assert.match(warnMsg?.message, /offline/);
});
