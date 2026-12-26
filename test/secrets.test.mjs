import { fake } from "./fakes.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { CONFIG } from "../bin/lib/config.mjs";
import { filesWithSecrets } from "../bin/lib/secrets.mjs";

const diffOf = (t, lines) => fake(t, (name, args) => (args.includes("diff") ? `+++ b/file\n@@ -1 +1 @@\n${lines}\n` : undefined));

for (const file of [".env", "app/.env.local", "certs/site.pem", "server.key", "home/id_ed25519", "credentials.json", ".aws/credentials"]) {
  test(`the path ${file} looks like a secret`, (t) => {
    diffOf(t, "+ok");
    assert.deepEqual(filesWithSecrets("/w", ["a.js", file]), [file]);
  });
}

for (const [what, line] of [
  ["a private key", `-----BEGIN RSA ${"PRIVATE"} KEY-----`],
  ["a GitHub token", `gh${"p"}_${"a".repeat(36)}`],
  ["an API key", `s${"k"}-${"a1".repeat(12)}`],
  ["a cloud key id", `AK${"IA"}${"A".repeat(16)}`],
  ["a password in a URL", `db://user:${"x".repeat(8)}@host/db`],
  ["a quoted password", `password = "${"x".repeat(12)}"`],
  ["an env assignment", `API_TOKEN=${"x1".repeat(12)}`],
  ...["AWS_SECRET_ACCESS_KEY=", "secretAccessKey: ", "SECRET_KEY = ", "secret_key_base: ", "PRIVATE_KEY="].map((name) => [`${name}…`, `${name}${"x1".repeat(12)}`]),
]) {
  test(`an added line with ${what} looks like a secret, a removed one does not`, (t) => {
    diffOf(t, `+${line}`);
    assert.deepEqual(filesWithSecrets("/w", ["a.js"]), ["a.js"]);
    diffOf(t, `-${line}`);
    assert.deepEqual(filesWithSecrets("/w", ["a.js"]), []);
  });
}

test("ordinary code that talks about tokens is not a secret", (t) => {
  diffOf(t, "+const token = readToken(process.env.GH_TOKEN);\n+const tokens = [];\n+// ask for the password: once\n+task-list-of-many-long-words");
  assert.deepEqual(filesWithSecrets("/w", ["src/tokens.js"]), []);
});

test("finish.secret_patterns adds patterns for paths and lines", (t) => {
  t.after(() => { CONFIG.finish.secret_patterns = []; });
  CONFIG.finish.secret_patterns = ["^vault/", "corp-[0-9]{4}"];
  diffOf(t, "+ok");
  assert.deepEqual(filesWithSecrets("/w", ["vault/a", "b"]), ["vault/a"]);
  diffOf(t, "+id corp-1234");
  assert.deepEqual(filesWithSecrets("/w", ["b"]), ["b"]);
});

test("a diff that can't be read is an error, not a clean file", (t) => {
  fake(t, () => ({ status: 128, stderr: "fatal: bad" }));
  assert.throws(() => filesWithSecrets("/w", ["a.js"]), /git .* failed/);
});
