import "./isolate.mjs";
import fs from "node:fs";
import path from "node:path";

export const user = (content) => ({ type: "user", message: { role: "user", content } });

export const assistant = (id, block) => ({ type: "assistant",
  message: { id, role: "assistant", content: [typeof block === "string" ? { type: "text", text: block } : block] } });

function put(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

export function transcript(cwd, sessionId, rows) {
  put(path.join(process.env.HOME, ".claude", "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"), `${sessionId}.jsonl`),
    rows.map((r) => (typeof r === "string" ? r : JSON.stringify(r))).join("\n") + "\n");
}

export function agentState(paneId, workdir, sessionId) {
  put(path.join(process.env.XDG_STATE_HOME, "workmux", "agents", "pane.json"),
    JSON.stringify({ pane_key: { instance: "test", pane_id: paneId }, workdir, agent_session_id: sessionId }));
}
