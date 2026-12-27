import fs from "node:fs";

export let program = "fleet-route";
export const setProgram = (name) => { program = name; };

export function die(msg, code = 1) {
  console.error(`${program}: ${msg}`);
  process.exit(code);
}

export function parseArgs(argv) {
  const pos = [];
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) pos.push(a);
    // `approve --human <dialog id>` takes a value, `release --human` doesn't
    else if (a === "--human" && pos[0] === "release") opts.human = true;
    else if (["--json", "--agent-cmd", "--help", "--dry-run", "--no-sync", "--spawn", "--keep-old", "--any", "--kill", "--kill-dirty", "--self", "--first-turn", "--retry", "--retry-rate-limit", "--codemaxxing", "--force", "--chains", "--refresh", "--open", "--hook", "--all", "--look", "--status", "--deliver"].includes(a)) {
      opts[a.slice(2)] = true;
    }
    else opts[a.slice(2)] = argv[++i];
  }
  return { pos, opts };
}

export function parseDuration(s, flag = "--for") {
  const m = String(s).match(/^(\d+(?:\.\d+)?)([smhd])$/);
  if (!m) die(`bad ${flag} "${s}" (use e.g. 45s, 30m, 5h, 2d)`);
  return Number(m[1]) * { s: 1e3, m: 60e3, h: 3600e3, d: 86400e3 }[m[2]];
}

/** An ISO time that names its zone; anything else would be a guess about the reset. */
export function parseUntil(s) {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(String(s)) || !Date.parse(s)) {
    die(`--until needs an ISO time with a zone, e.g. 2026-12-01T15:00:00Z or 2026-12-01T10:00:00-05:00 (got "${s}")`);
  }
  return new Date(Date.parse(s)).toISOString();
}

export const shq = (a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${String(a).replace(/'/g, "'\\''")}'`);

export function printHelp(file) {
  const lines = fs.readFileSync(file, "utf8").split("\n").slice(1);
  console.log(lines.slice(0, lines.findIndex((l) => !l.startsWith("//"))).map((l) => l.replace(/^\/\/ ?/, "")).join("\n"));
}
