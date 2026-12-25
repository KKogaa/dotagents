// The workmux, git and sh answers a spawn needs, with Claude Code the only harness installed.
import { fake, folder } from "./fakes.mjs";
import fs from "node:fs";
import { spawnCmd } from "../bin/lib/runtime.mjs";

export function fleet(t, { live = 0, toktop, freeGb = 500, codemaxxing, orchestratorOn = false } = {}) {
  const repo = folder(t, "repo-");
  const names = Array.from({ length: live }, (_, i) => `w${i}`);
  if (orchestratorOn) {
    process.env.TMUX_PANE = "%9";
    t.after(() => delete process.env.TMUX_PANE);
  }
  const f = fake(t, (name, args) => {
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
    if (name === "tmux" && orchestratorOn && args.at(-1) === "@workmux_orchestrator_codemaxxing") return "1\n";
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
