import fs from "node:fs/promises";
import path from "node:path";
import { zstdDecompressSync } from "node:zlib";

const MAX_DB_BYTES = 64 * 1024 * 1024;
const MAX_EVENT_BYTES = 64 * 1024;
const MAX_ROWS = 64;

async function isPlainOwnedFile(file, limit) {
  try {
    const stat = await fs.lstat(file);
    return stat.isFile() && stat.nlink === 1 && stat.size <= limit && await fs.realpath(file) === file;
  } catch {
    return false;
  }
}

function readPayload(row) {
  if ((row.text !== null) === (row.compressed !== null)) {
    throw new Error("Unexpected native transcript payload");
  }
  const input = row.text ?? zstdDecompressSync(row.compressed, { maxOutputLength: MAX_EVENT_BYTES }).toString("utf8");
  return JSON.parse(input);
}

export async function readOwnedNativeHistory({ scratch, agentId, sessionId, input, reply, messageText }) {
  if (!/^cc-talk-delegation-[0-9a-f]{32}$/u.test(path.basename(scratch)) ||
      agentId !== "talk-delegation-fixture" || typeof sessionId !== "string" ||
      !/^[a-zA-Z0-9_-]{1,128}$/u.test(sessionId) || await fs.realpath(scratch) !== scratch) {
    return { status: "unavailable", reason: "invalid-owned-target" };
  }
  const databasePath = path.join(scratch, "state", "agents", agentId, "agent", "openclaw-agent.sqlite");
  if (!await isPlainOwnedFile(databasePath, MAX_DB_BYTES)) {
    return { status: "unavailable", reason: "canonical-store-not-present" };
  }
  for (const suffix of ["-wal", "-shm"]) {
    const sibling = databasePath + suffix;
    let present = true;
    try {
      await fs.lstat(sibling);
    } catch (error) {
      if (error?.code !== "ENOENT") return { status: "unavailable", reason: "unsafe-sibling" };
      present = false;
    }
    if (present && !await isPlainOwnedFile(sibling, MAX_DB_BYTES)) {
      return { status: "unavailable", reason: "unsafe-sibling" };
    }
  }
  let database;
  try {
    const { DatabaseSync } = await import("node:sqlite");
    database = new DatabaseSync(databasePath, { readOnly: true });
    const rows = database.prepare(`
      SELECT seq,
        CASE WHEN length(CAST(event_json AS BLOB)) <= ? THEN event_json END AS text,
        CASE WHEN length(event_zstd) <= ? THEN event_zstd END AS compressed
      FROM transcript_events WHERE session_id = ? ORDER BY seq LIMIT ?
    `).all(MAX_EVENT_BYTES, MAX_EVENT_BYTES, sessionId, MAX_ROWS + 1);
    if (rows.length > MAX_ROWS) return { status: "unavailable", reason: "row-budget" };
    const users = [];
    const replies = [];
    let wrappedInputs = 0;
    for (const row of rows) {
      const event = readPayload(row);
      if (event?.type !== "message") continue;
      const message = event.message;
      const text = messageText(message?.content);
      if (message?.role === "user") {
        const count = text.split(input).length - 1;
        if (count) {
          wrappedInputs += count;
          users.push({ seq: row.seq, run: message.__openclaw?.steerTargetRunId });
        }
      } else if (message?.role === "assistant" && text === reply) {
        replies.push({ seq: row.seq, run: message.__openclaw?.runId });
      }
    }
    const inputRun = users[0]?.run;
    const finalRun = replies[0]?.run;
    return {
      status: "read",
      wrappedInputs,
      inputRows: users.length,
      exactFinalRows: replies.length,
      finalFollowsInput: users.length === 1 && replies.length === 1 && replies[0].seq > users[0].seq,
      runBinding: typeof inputRun === "string" && inputRun && typeof finalRun === "string" && finalRun
        ? inputRun === finalRun ? "same" : "different"
        : "unreported",
    };
  } catch {
    return { status: "unavailable", reason: "native-rows-not-observed" };
  } finally {
    database?.close();
  }
}
