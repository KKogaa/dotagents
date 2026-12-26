// The workmux, git and sh answers a spawn needs, with Claude Code the only harness installed.
import { fake, folder } from "./fakes.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnCmd } from "../bin/lib/runtime.mjs";

// respond(name, args) answers first; what it returns nothing for gets the usual answer
export function fleet(t, { live = 0, toktop, freeGb = 500, codemaxxing, trusted = true, respond = () => {} } = {}) {
  const repo = folder(t, "repo-");
  // the throwaway HOME: a --pr worker only gets a harness that already trusts its folder
  fs.writeFileSync(path.join(os.homedir(), ".claude.json"),
    JSON.stringify({ projects: trusted ? { [repo]: { hasTrustDialogAccepted: true } } : {} }));
  const names = Array.from({ length: live }, (_, i) => `w${i}`);
  const f = fake(t, (name, args) => {
    const own = respond(name, args);
    if (own !== undefined) return own;
    const line = args.join(" ");
    if (name === "sh") return { status: args.at(-1) === "claude" ? 0 : 1 };
    if (name === "toktop") return toktop?.(f.now());
    if (name === "workmux" && args[0] === "status") {
      return JSON.stringify({ agents: names.map((worktree) => ({ worktree, project: "proj", status: "working" })) });
    }
    if (name === "workmux" && line === "codemaxxing status") return codemaxxing;
    if (name === "workmux" && args[0] === "path") return folder(t);
    if (name === "git" && line.includes("--show-toplevel")) return repo;
    if (name === "git" && line.includes("symbolic-ref")) return "origin/main";
    if (name === "gh" || name === "tmux") return { status: 1 };
  });
  t.mock.method(fs, "statfsSync", () => ({ bavail: freeGb, bsize: 1e9 }));
  return {
    ...f,
    repo,
    names,
    spawn: () => f.exit(() => spawnCmd("developer", "feat/thing", { prompt: "do it", repo, "no-sync": true, json: true })),
    added: () => f.ran(/^workmux add(?!.*(--help|--dry-run))/),
  };
}
