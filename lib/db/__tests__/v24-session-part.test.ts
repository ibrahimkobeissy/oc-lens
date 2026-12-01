import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { detectGeneration } from "../canonical";
import { openReadOnly, query } from "../connection";
import { checkSchema } from "../schema-guard";
import { cleanupTempDir, makeTempDir } from "./test-db";
import { costBreakdown } from "@/lib/pricing/breakdown";
import { agentUsage } from "@/lib/queries/agents";
import { failureReport, sessionFailureReport } from "@/lib/queries/failures";
import { detectLoops } from "@/lib/queries/loops";
import { contentMissingWarning, getReplay, subagentTree } from "@/lib/queries/replay";
import { sessionTransfer } from "@/lib/queries/session-transfer";
import { listSessions } from "@/lib/queries/sessions";
import { readTodos } from "@/lib/queries/todos";
import { fileChanges, toolUsage } from "@/lib/queries/tools";
import { buildV24Fixture, buildV2Fixture, V2_CHILD_SESSION, V2_MAIN_SESSION, V2_MAIN_STEPS, V2_MODEL } from "@/test/fixtures/v2-fixture";
import type { PricingConfig, ReplayTurn } from "@/types/oc";

/**
 * opencode 2.4 moved assistant step content from `session_message.data.content`
 * into `session_part` rows (data-model §8.8). Before oc-lens read that table,
 * every 2.4 session replayed as blank turns and reported no tool calls at all.
 * `buildV24Fixture` holds the same history as `buildV2Fixture`, just stored the
 * 2.4 way, so every query must return identical results for both.
 */

const PRICING: PricingConfig = {
  version: 1,
  prices: { [`${V2_MODEL.providerID}/${V2_MODEL.id}`]: { inputPerMTok: 1, outputPerMTok: 1, cacheReadPerMTok: 1, cacheWritePerMTok: 1, currency: "USD" } },
  updatedAt: 1,
};

let dir: string;
let v2Path: string;
let v24Path: string;

beforeAll(() => {
  dir = makeTempDir();
  v2Path = join(dir, "v2.db");
  v24Path = join(dir, "v24.db");
  buildV2Fixture(v2Path);
  buildV24Fixture(v24Path);
});

afterAll(() => cleanupTempDir(dir));

function withDb<T>(path: string, cb: (db: DatabaseSync) => T): T {
  const db = openReadOnly(path);
  try {
    return cb(db);
  } finally {
    db.close();
  }
}

/** Runs `read` against both fixtures and returns both results. */
function both<T>(read: (db: DatabaseSync) => T): [T, T] {
  return [withDb(v2Path, read), withDb(v24Path, read)];
}

function mutate(path: string, sql: string): void {
  const writable = new DatabaseSync(path);
  writable.exec(sql);
  writable.close();
}

describe("opencode 2.4 session_part storage", () => {
  it("really stores the main session's content in session_part, with empty in-row content", () => {
    withDb(v24Path, (db) => {
      expect(query<{ n: number }>(db, "SELECT count(*) AS n FROM main.session_part WHERE session_id = ?", [V2_MAIN_SESSION])[0]!.n).toBeGreaterThan(0);
      expect(query<{ n: number }>(db, "SELECT count(*) AS n FROM main.session_message WHERE type = 'assistant' AND session_id = ? AND json_array_length(data, '$.content') > 0", [V2_MAIN_SESSION])[0]!.n).toBe(0);
      // The child keeps in-row content, as opencode 2.4's own `session import` writes it.
      expect(query<{ n: number }>(db, "SELECT count(*) AS n FROM main.session_part WHERE session_id = ?", [V2_CHILD_SESSION])[0]!.n).toBe(0);
    });
  });

  it("is a v2 database the schema guard accepts", () => {
    expect(withDb(v24Path, detectGeneration)).toBe("v2");
    expect(withDb(v24Path, checkSchema)).toBeNull();
  });

  it("refuses a session_part whose envelope changed, rather than reading it as no content", () => {
    const path = join(dir, "v24-broken.db");
    buildV24Fixture(path);
    mutate(path, "DROP INDEX session_part_session_message_idx; ALTER TABLE session_part RENAME COLUMN ordinal TO position");
    expect(withDb(path, checkSchema)).toEqual({ table: "session_part", missingColumns: ["ordinal"] });
  });

  it("replays exactly what the in-row layout replays", () => {
    const [v2, v24] = both((db) => getReplay(db, V2_MAIN_SESSION, [], PRICING));
    expect(v24).toEqual(v2);
    const types = v24.data!.turns.flatMap((turn) => turn.parts.map((part) => part.data.type));
    expect(types).toEqual(expect.arrayContaining(["reasoning", "tool", "text"]));
  });

  it("feeds tools, loops, todos, failures, costs, agents, and the subagent tree identically", () => {
    const reads: ((db: DatabaseSync) => unknown)[] = [
      (db) => listSessions(db, {}, PRICING),
      (db) => toolUsage(db),
      (db) => fileChanges(db, V2_MAIN_SESSION),
      (db) => detectLoops(db, {}, PRICING),
      (db) => readTodos(db),
      (db) => sessionFailureReport(db, PRICING, V2_MAIN_SESSION),
      (db) => failureReport(db, PRICING),
      (db) => costBreakdown(db, PRICING),
      (db) => agentUsage(db, {}, PRICING),
      (db) => subagentTree(db, V2_MAIN_SESSION),
    ];
    for (const read of reads) {
      const [v2, v24] = both(read);
      expect(v24).toEqual(v2);
    }
    // Not vacuous: the loop that only the tool parts reveal is found.
    expect(withDb(v24Path, (db) => detectLoops(db, {}, PRICING)).data.incidents.length).toBeGreaterThan(0);
  });

  it("reads a message from in-row content when it has both, never from both", () => {
    const path = join(dir, "v24-both.db");
    buildV24Fixture(path);
    const before = withDb(path, (db) => getReplay(db, V2_CHILD_SESSION)).data!;
    const message = before.turns.find((turn) => turn.role === "assistant")!.messageId;
    mutate(path, `INSERT INTO session_part (message_id, session_id, ordinal, type, call_id, time_created, time_updated, data)
      VALUES ('${message}', '${V2_CHILD_SESSION}', 0, 'text', NULL, 1, 1, '{"type":"text","text":"duplicate"}')`);
    expect(withDb(path, (db) => getReplay(db, V2_CHILD_SESSION)).data).toEqual(before);
  });

  it("leaves the database file byte-identical", () => {
    const hash = () => createHash("sha256").update(readFileSync(v24Path)).digest("hex");
    const before = hash();
    withDb(v24Path, (db) => {
      getReplay(db, V2_MAIN_SESSION, [], PRICING);
      detectLoops(db, {}, PRICING);
      sessionTransfer(db, V2_MAIN_SESSION);
    });
    expect(hash()).toBe(before);
  });

  it("exports for `opencode session import` with content back in-row, as opencode 2.4's own export does", () => {
    const [v2, v24] = both((db) => sessionTransfer(db, V2_MAIN_SESSION));
    expect(v24).toEqual(v2);
  });
});

describe("transcript-content-missing tripwire", () => {
  it("warns when opencode stores content somewhere oc-lens does not read", () => {
    // What oc-lens saw before it read session_part: empty content, nothing else.
    const path = join(dir, "v24-unread.db");
    buildV24Fixture(path);
    mutate(path, "DROP TABLE session_part");
    const replay = withDb(path, (db) => getReplay(db, V2_MAIN_SESSION, [], PRICING));
    expect(replay.warnings).toContainEqual(expect.objectContaining({ code: "transcript-content-missing", count: V2_MAIN_STEPS }));
  });

  it("stays silent on readable sessions", () => {
    for (const path of [v2Path, v24Path]) {
      for (const id of [V2_MAIN_SESSION, V2_CHILD_SESSION]) {
        expect(withDb(path, (db) => getReplay(db, id)).warnings.map((w) => w.code)).not.toContain("transcript-content-missing");
      }
    }
  });

  it("ignores a single empty step and sessions with no output", () => {
    const step = (output: number): ReplayTurn => ({
      messageId: `m${output}`, role: "assistant", agent: "build", timeCreated: 1, timeCompleted: 2, durationMs: 1,
      tokens: { input: 10, output, reasoning: 0, cacheRead: 0, cacheWrite: 0 }, cost: { amount: 0, priced: false },
      parts: [{ id: `p${output}`, data: { type: "step-start" } }],
    });
    expect(contentMissingWarning([])).toBeNull();
    expect(contentMissingWarning([step(5)])).toBeNull();
    expect(contentMissingWarning([step(0), step(0), step(0)])).toBeNull();
    expect(contentMissingWarning([step(5), step(6)])?.count).toBe(2);
    // A readable compaction summary does not mask unreadable steps.
    const summary: ReplayTurn = { ...step(7), agent: "compaction", parts: [{ id: "s", data: { type: "text", text: "summary" } }] };
    expect(contentMissingWarning([step(5), step(6), summary])?.count).toBe(2);
  });
});
