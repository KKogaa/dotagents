import { CONFIG } from "./config.mjs";
import { git } from "./git.mjs";

const SECRET_PATHS = [
  /(^|\/)(\.env[^/]*|id_[^/]*|credentials[^/]*|\.netrc|\.pgpass)(\/|$)/i,
  /\.(pem|key|p12|pfx|jks|keystore)$/i,
];

const SECRET_NAME = /(password|passwd|secret|token|api[-_]?key|private[-_]?key)[\w-]*["']?\s*[:=]\s*/.source;

const SECRET_LINES = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(AKIA|ASIA)[0-9A-Z]{16}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/,
  /\b[sr]k[-_][A-Za-z0-9_-]{20,}/,
  /\bxox[a-z]-[A-Za-z0-9-]{10,}/,
  /\bAIza[0-9A-Za-z_-]{35}/,
  /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}/,
  /:\/\/[^\s:/@]+:[^\s:/@]{6,}@/,
  new RegExp(`${SECRET_NAME}["'][^"'\\s]{12,}["']`, "i"),
  new RegExp(`${SECRET_NAME}(?=[^\\s"']*\\d)[A-Za-z0-9+/=_-]{20,}`, "i"),
];

const configured = () => CONFIG.finish.secret_patterns.map((pattern) => new RegExp(pattern, "i"));

function addedLines(worktree, file) {
  const diff = git(worktree, ["--literal-pathspecs", "diff", "HEAD", "--text", "--no-color", "--no-ext-diff", "--no-textconv", "--unified=0", "--", file],
    {}, { throwOnError: true });
  return diff.split("\n").filter((line) => line.startsWith("+")).map((line) => line.slice(1));
}

const matches = (patterns, text, own = configured()) => [...patterns, ...own].some((re) => re.test(text));

export const looksSecret = (line) => matches(SECRET_LINES, line);

export function filesWithSecrets(worktree, files) {
  const own = configured();
  return files.filter((file) => matches(SECRET_PATHS, file, own) || addedLines(worktree, file).some((line) => matches(SECRET_LINES, line, own)));
}
