import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { claude } from "../agents/claude.js";
import { SessionObserver } from "./session-observer.js";

const userRec = (uuid: string, text: string) =>
  JSON.stringify({ type: "user", uuid, message: { role: "user", content: text } });
const asstRec = (uuid: string, parent: string, text: string) =>
  JSON.stringify({
    type: "assistant",
    uuid,
    parentUuid: parent,
    message: { role: "assistant", content: [{ type: "text", text }] },
  });
const PANE = { state: "unknown" as const, interrupted: false };

describe("SessionObserver — incremental belief + thread, hook-resolved transcript path", () => {
  let dir: string;
  let rv: string;
  let tx: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "cmux-so-"));
    rv = join(dir, "turns.ndjson");
    tx = join(dir, "s.jsonl");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("resolves the transcript path from the hook's report, and folds edges + messages incrementally", () => {
    // SessionStart carries the transcript_path → the observer locates the file
    // WITHOUT globbing/locate. Only a session-start edge so far → phase unknown.
    writeFileSync(
      rv,
      `1700000001.0 {"hook_event_name":"SessionStart","transcript_path":"${tx}"}\n`,
    );
    writeFileSync(tx, `${userRec("u1", "hi")}\n`);
    const obs = new SessionObserver({ agent: claude, rendezvousPath: rv });

    let b = obs.belief(PANE, false);
    expect(b.transcriptCount).toBe(1);
    expect(b.phase).toBe("unknown"); // no lifecycle edge yet
    expect(b.hookChannelHealthy).toBe(true);

    // The turn runs: append the lifecycle edges + the reply. The next poll folds
    // only the NEW lines (incremental) into the same caches.
    appendFileSync(
      rv,
      '1700000002.0 {"hook_event_name":"UserPromptSubmit"}\n1700000003.0 {"hook_event_name":"Stop"}\n',
    );
    appendFileSync(tx, `${asstRec("a1", "u1", "PONG")}\n`);

    b = obs.belief(PANE, false);
    expect(b).toMatchObject({
      phase: "done",
      state: "idle", // hook stop → idle (overrides the unknown pane)
      transcriptCount: 2,
      lastStopAt: 1_700_000_003_000,
    });

    const { messages, parentOf } = obs.thread();
    expect(messages.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(parentOf.get("a1")).toBe("u1"); // the ancestry graph is built
  });

  it("resets its caches when a file shrinks (defensive — append-only in practice)", () => {
    writeFileSync(
      rv,
      `1700000001.0 {"hook_event_name":"SessionStart","transcript_path":"${tx}"}\n`,
    );
    writeFileSync(tx, `${[userRec("u1", "one"), asstRec("a1", "u1", "r1")].join("\n")}\n`);
    const obs = new SessionObserver({ agent: claude, rendezvousPath: rv });
    expect(obs.belief(PANE, false).transcriptCount).toBe(2);

    // Transcript rewritten shorter → the TailReader resets and re-reads from 0.
    writeFileSync(tx, `${userRec("u2", "two")}\n`);
    expect(obs.thread().messages.map((m) => m.id)).toEqual(["u2"]);
  });

  it("no rendezvous (hooks off) → empty edges, belief falls back to the pane", () => {
    const obs = new SessionObserver({ agent: claude });
    const b = obs.belief({ state: "working", interrupted: false }, false);
    expect(b.hookChannelHealthy).toBe(false);
    expect(b.state).toBe("working"); // the pane is the only signal
  });

  // Fix #1 — the late-first-flush settle. The transcript path is KNOWN (the hook
  // reported it) but the file is not on disk yet; a writer creates it after N
  // polls. The settle must wait the records out (within budget), while a
  // present-from-t0 transcript must return immediately and pay no extra polls.
  describe("settleFirstRecords — bounded one-time wait for a delayed first flush", () => {
    it("returns the records once the absent file appears after a few polls (within budget)", async () => {
      // Hook names the path, but the file does NOT exist yet — the empty-mirror
      // signature (tp_exists=false at read time).
      writeFileSync(
        rv,
        `1700000001.0 {"hook_event_name":"SessionStart","transcript_path":"${tx}"}\n`,
      );
      const obs = new SessionObserver({ agent: claude, rendezvousPath: rv });
      // Confirm the early read IS empty (the bug today) and the file is seen absent.
      expect(obs.thread().messages.length).toBe(0);
      expect(obs.transcriptAddressableButAbsent()).toBe(true);

      // The first <id>.jsonl bytes land ~750ms later (3 poll cadences) — a late flush.
      const writer = setTimeout(() => {
        writeFileSync(tx, `${[userRec("u1", "hi"), asstRec("a1", "u1", "PONG")].join("\n")}\n`);
      }, 750);

      const t0 = Date.now();
      await obs.settleFirstRecords(5_000);
      const elapsed = Date.now() - t0;
      clearTimeout(writer);

      const roles = obs.thread().messages.map((m) => m.role);
      expect(roles).toEqual(["user", "assistant"]); // the contract's records, recovered
      expect(elapsed).toBeGreaterThanOrEqual(700); // it genuinely waited for the flush
      expect(elapsed).toBeLessThan(2_000); // and returned promptly once it appeared, well inside budget
      expect(obs.transcriptAddressableButAbsent()).toBe(false); // file present now
    });

    it("control — file present from t=0 returns immediately and pays no extra wait", async () => {
      writeFileSync(
        rv,
        `1700000001.0 {"hook_event_name":"SessionStart","transcript_path":"${tx}"}\n`,
      );
      writeFileSync(tx, `${[userRec("u1", "hi"), asstRec("a1", "u1", "PONG")].join("\n")}\n`);
      const obs = new SessionObserver({ agent: claude, rendezvousPath: rv });

      const t0 = Date.now();
      await obs.settleFirstRecords(5_000);
      const elapsed = Date.now() - t0;

      // First iteration finds the records → no sleep → near-zero latency (the
      // zero-blast-radius half: a fast-flush session is untouched).
      expect(elapsed).toBeLessThan(SETTLE_POLL_MS_FLOOR);
      expect(obs.thread().messages.map((m) => m.role)).toEqual(["user", "assistant"]);

      // And the latch holds: a second settle, even on a path now made absent, is a no-op.
      rmSync(tx);
      const t1 = Date.now();
      await obs.settleFirstRecords(5_000);
      expect(Date.now() - t1).toBeLessThan(SETTLE_POLL_MS_FLOOR); // never re-enters the poll
    });

    it("budget-exhausted absent file → returns empty after the budget, never hangs", async () => {
      writeFileSync(
        rv,
        `1700000001.0 {"hook_event_name":"SessionStart","transcript_path":"${tx}"}\n`,
      );
      const obs = new SessionObserver({ agent: claude, rendezvousPath: rv });
      const t0 = Date.now();
      await obs.settleFirstRecords(500); // tiny budget; file never appears
      const elapsed = Date.now() - t0;
      expect(elapsed).toBeGreaterThanOrEqual(450); // it waited the budget
      expect(elapsed).toBeLessThan(1_500); // then gave up — bounded, no hang
      expect(obs.thread().messages.length).toBe(0); // honest empty, not invented records
    });

    // The exhausted-latch (ADR 0009). A locatable-but-NEVER-flushing session — a
    // crashed/slow resume, an adopt-miss locate, a read before the first turn —
    // must spend the budget at most ONCE. Without the exhausted latch every later
    // settle re-pays the full budget, so a daemon polling recover()→turnComplete
    // would stall the budget on EVERY call against exactly the unhealthy session.
    it("never re-pays the budget: a never-flushing session settles once, then no-ops", async () => {
      writeFileSync(
        rv,
        `1700000001.0 {"hook_event_name":"SessionStart","transcript_path":"${tx}"}\n`,
      );
      const obs = new SessionObserver({ agent: claude, rendezvousPath: rv });

      const t0 = Date.now();
      await obs.settleFirstRecords(500); // first call spends the budget (file never appears)
      expect(Date.now() - t0).toBeGreaterThanOrEqual(450);

      // The latch now holds even though NO record was ever seen: the SECOND call
      // returns immediately instead of re-polling the budget (the flag-A fix).
      const t1 = Date.now();
      await obs.settleFirstRecords(500);
      expect(Date.now() - t1).toBeLessThan(SETTLE_POLL_MS_FLOOR);
      expect(obs.thread().messages.length).toBe(0); // still honest empty
    });
  });
});

// One poll cadence is 250ms; an "immediate" return must be well under it.
const SETTLE_POLL_MS_FLOOR = 200;
