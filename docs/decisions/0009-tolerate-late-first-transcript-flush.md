# 0009. Tolerate a late first transcript flush — a bounded settle/anchor, one shared budget

**Status:** accepted
**Date:** 2026-06-18

## Context

claude writes a session's conversation to `<id>.jsonl` *append-only*, but the
**first** write for a fresh session is deferred until after boot + first-turn
processing. Under load — and especially when MCP servers and tool schemas are
loading — that first flush slips **3–9 s** behind the moment the turn is
otherwise "done." We measured it directly: under 20 concurrent heavy tool-MCP
sessions, ~1/20 turns flushed their first record 5–9 s after `wait()→completed`.

This collides with two seams that read the transcript shortly after a turn:

1. **The write-side anchor.** `send()` does not return a positional cursor — it
   anchors on the *id of the user record this send produced* (ADR-adjacent: "a
   real id, never a count"). `anchorOwnTurn` polls the transcript for that record
   for a fixed window (12 × 250 ms = 3 s). If the first flush is late, the record
   is not on disk inside that window and `send()` falls back to the
   `DELIVERY_UNCONFIRMED` sentinel — telling the consumer "re-send me" for a turn
   that actually landed.

2. **The read-side mirror.** `messagesSince(cursor)` / `turnComplete(cursor)` are
   called *after* `wait()→completed`. But `wait()`'s cross-process flush gate
   (`io/wait.ts`, `replyOnDisk`) falls back to the **pane** when the transcript is
   blind (`transcriptCount === 0`), so `completed` can legitimately fire before
   the first record exists. A separate CLI process — which rebuilds its
   `SessionObserver` cold on every invocation — then reads the still-absent file
   and returns `[]` / `false`, even though the contract owes records.

Both are the *same* phenomenon (a late first flush), observed from opposite
sides of the send/read split. The naïve "wait longer everywhere" risks two
regressions: stalling the **healthy** fast-flush path (the overwhelming common
case), and stalling the **unhealthy** never-flushing path (a crashed/slow
resume) on every call.

## Decision

Tolerate the late first flush at both seams, gated so neither regression occurs,
against **one shared budget**.

- **`FIRST_FLUSH_BUDGET_MS = 6_000`** (`src/observe/session-observer.ts`) is the
  single source of truth. The read-side settle uses it directly; the write-side
  anchor derives its extended poll count from it
  (`Math.ceil(FIRST_FLUSH_BUDGET_MS / ANCHOR_POLL_MS) = 24`), so the two seams
  cannot drift apart.

- **Write-side (`anchorOwnTurn`).** Past the base 3 s window, keep polling out to
  the shared budget **only while `SessionObserver.transcriptAddressableButAbsent()`
  is true** — the path is known but the file does not yet exist. A session whose
  file is already present never crosses the base window, so its behaviour is
  byte-for-byte unchanged. The extension applies only to the full first-turn
  anchor, never the shorter lost-Enter retry (which must report promptly).

- **Read-side (`settleFirstRecords`).** Before the first `thread()`-backed read,
  if no record has been seen, poll up to the shared budget for the first records
  to land. It is bounded **twice**: `#sawRecords` (success — records seen, the
  common case, returns on the first poll with zero added latency) and
  `#firstFlushSettled` (exhaustion — the budget was spent once and the file never
  appeared). The exhaustion latch is load-bearing: without it a
  locatable-but-never-flushing session would re-pay the full budget on *every*
  `messagesSince`/`turnComplete`, stalling exactly the daemon `recover()→
  turnComplete` loop that walks crashed/slow resumes.

**Why 6 s is sufficient despite a 9 s tail.** The budget is measured from the
*read*, not from spawn. The read-side settle only runs after `wait()→completed`,
and `wait()` itself burns wall-clock (pane stabilization, the stop-edge settle)
before returning. So the effective deadline is `read-time + 6 s`, which lands
well past the 9-s-from-spawn tail. The write-side anchor runs earlier (from
`send`), but a flush past its 6 s is *expected* to fall back to the sentinel —
the read-side settle then restores the mirror on the consumer's follow-up read.
The two seams overlap on purpose; neither has to cover the tail alone.

## Consequences

- **The healthy path is untouched.** A present/fast-flush transcript finds its
  records on the first poll of either seam — no added latency, no extra polls.
  The present-from-t0 controls assert this directly (the anchor keeps its exact
  3 s window; the settle returns sub-poll).

- **The unhealthy path is bounded once.** A never-flushing session waits the
  budget a single time, then every later read is a no-op that still re-reads the
  file (so records that land later are surfaced) but never blocks again.

- **The settle holds the per-handle mutex for up to the budget, once.** A
  concurrent `kill()`/`state()` on the same handle queues behind a first-ever
  settle. Bounded by the budget and the once-only latch; not moved outside the
  mutex (that would reopen the byte-interleaving the mutex exists to prevent).

- **The stateless CLI pays the budget per-invocation, not per-process-lifetime.**
  `claudemux messages` / `turn-complete` rebuild the observer cold each call, so
  the in-process latches reset between invocations. This is inherent to
  statelessness — there is no shared state to latch across processes — and is
  acceptable: a script that polls the CLI against a never-flushing session should
  bound its own retries, exactly as it must for any other "not ready yet" read.

- **The write anchor keys on file *existence*, not record presence.** The
  extension engages while `existsSync(path)` is false. claude is observed to
  create `<id>.jsonl` only at its first content (the live repro's 0-sentinel
  result requires a genuinely absent file), so this matches reality. A
  hypothetical future claude that pre-created a zero-byte file would not engage
  the extension — but the read-side `settleFirstRecords` (which keys on records
  being *readable*, not the file existing) is the backstop: it would still wait
  the records out on the consumer's follow-up read. The two seams deliberately
  use different "is it flushed?" signals; the read side is the stronger one.

- **A send + read pair on one never-flushing session can serialize both budgets.**
  `send()`'s extended anchor (≤6 s) and a follow-up `messagesSince`/`turnComplete`'s
  settle (≤6 s) hold *separate* latches (the anchor does not trip the observer's
  `#firstFlushSettled`), so a single unhealthy session can pay up to ~12 s of
  serialized blocking across the pair before both give up. Bounded and one-time
  per observer; accepted rather than coupling the write-anchor's "found my
  record?" question to the read-settle's "any records at all?" question, which
  are genuinely different.

- **The sentinel semantics are unchanged.** A flush past the write-side budget
  still returns `DELIVERY_UNCONFIRMED`, which still reads empty in
  `messagesSince` (re-send semantics preserved); recovery rides the read-side
  settle plus a positional `"0"`/prior-id cursor, never the sentinel.

## Evidence

Verified against the code at HEAD, not assumed: `wait()` declares `completed`
with `replyOnDisk = transcriptCount === 0 || lastMessageRole === "assistant"`
(`src/io/wait.ts`), so completion can precede the first flush — the read-side
hole this closes. The daemon consumer `recover()` calls `turnComplete(lastCursor)`
on a resumed (possibly never-flushed) session (`src/compose.ts`) — the
unhealthy-path loop the exhaustion latch bounds. Live: the unmodified build
reproduced 1/20 `DELIVERY_UNCONFIRMED` + empty `messagesSince("0")` under 20
concurrent heavy tool-MCP sessions; the fixed build returned `[user, assistant]`
on 20/20 with 0 sentinels (claude 2.1.181). Regression coverage:
`settleFirstRecords` (late-file-appears, present-from-t0 zero-cost, budget
exhaustion, and the never-re-pays exhausted latch) and the `anchorOwnTurn`
extension (absent-then-present anchors a real cursor; present-from-t0 keeps the
exact 3 s window).
