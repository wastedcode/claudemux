import { existsSync } from "node:fs";
import type { AgentDef, HookEdge } from "../agents/types.js";
import type { Message, State } from "../types.js";
import { sleep } from "../util/sleep.js";
import { TailReader } from "./incremental.js";
import { type Belief, believe } from "./observer.js";

/**
 * The one-time budget for tolerating a LATE first transcript flush — the single
 * source of truth shared by both seams that wait for it: the read-side
 * {@link SessionObserver.settleFirstRecords} here, and the write-side
 * `anchorOwnTurn` extension in `handle.ts` (which derives its extended poll count
 * from this constant, so the two can never drift). See ADR 0009.
 *
 * claude defers the first `<id>.jsonl` write for a fresh session until after boot
 * + first-turn processing, and MCP/tool startup (loading the server + tool
 * schemas) pushes that first flush past the send/anchor window — measured 3–9 s
 * under contention. Because `messagesSince`/`turnComplete` are only called AFTER
 * `wait()→completed` (the documented contract) and `wait()` itself burns
 * wall-clock before returning, the EFFECTIVE settle deadline is read-time + this
 * budget — comfortably past the 9 s tail measured from spawn. A present /
 * already-flushed session finds its records on the first poll and pays nothing.
 */
export const FIRST_FLUSH_BUDGET_MS = 6_000;
/** Poll cadence for the first-flush settle — matches `handle.ts`'s anchor poll. */
const FIRST_FLUSH_POLL_MS = 250;

/**
 * The per-session stateful read core — the single owner of "what's true" with
 * **bounded** reads. It holds incremental {@link TailReader}s over the hook
 * rendezvous and the transcript, so each `state()`/`progress()`/`wait()` poll
 * parses only the bytes appended since the last one (O(delta), not O(file)) — the
 * fix for a long-lived session re-parsing its whole transcript every 150ms (F39).
 *
 * It accumulates the parsed edges + messages + ancestry graph across polls, and
 * resolves the transcript path from the hook's own report (free — it's already
 * in the edges) before falling back to the agent's locate. One per handle; every
 * method that reads session state defers to it. (Boot still does a one-shot full
 * read — it isn't a hot path.)
 */
export class SessionObserver {
  readonly #agent: AgentDef;
  readonly #rendezvousPath: string | undefined;
  readonly #agentSessionId: string | undefined;

  readonly #rvReader = new TailReader();
  readonly #txReader = new TailReader();
  #edges: HookEdge[] = [];
  #messages: Message[] = [];
  #parentOf = new Map<string, string | undefined>();
  #txPath: string | undefined; // memoized once resolved
  // Latches for the one-time first-flush settle (ADR 0009). `#sawRecords` is the
  // SUCCESS guard — once any record has been read the late-flush race is over and
  // the settle never runs again (a live session pays nothing). `#firstFlushSettled`
  // is the EXHAUSTED guard — once the budget has been spent once without the file
  // appearing, never block again either: a locatable-but-never-flushing session (a
  // crashed/slow resume, an adopt-miss locate, a read before the first turn) must
  // not re-pay the full budget on every messagesSince/turnComplete call.
  #sawRecords = false;
  #firstFlushSettled = false;

  constructor(o: { agent: AgentDef; rendezvousPath?: string; agentSessionId?: string }) {
    this.#agent = o.agent;
    this.#rendezvousPath = o.rendezvousPath;
    this.#agentSessionId = o.agentSessionId;
  }

  /** Incrementally fold new rendezvous lines into the cached edges. */
  #refreshEdges(): void {
    const path = this.#rendezvousPath;
    const hooks = this.#agent.hooks;
    if (path === undefined || hooks === undefined) return;
    const { reset, lines } = this.#rvReader.poll(path);
    if (reset) this.#edges = [];
    for (const line of lines) {
      const edge = hooks.parseMarker(line);
      if (edge !== null) this.#edges.push(edge);
    }
  }

  /**
   * The transcript path: the hook-reported one (from the edges we already hold —
   * authoritative, no extra read) preferred over the agent's fragile locate.
   * Memoized once non-undefined (it is stable for a session's lifetime).
   */
  #resolveTxPath(): string | undefined {
    if (this.#txPath !== undefined) return this.#txPath;
    for (let i = this.#edges.length - 1; i >= 0; i--) {
      const p = this.#edges[i]?.transcriptPath;
      if (p !== undefined) {
        this.#txPath = p;
        return p;
      }
    }
    const transcript = this.#agent.transcript;
    if (transcript !== undefined && this.#agentSessionId !== undefined) {
      this.#txPath = transcript.locate({ agentSessionId: this.#agentSessionId }) ?? undefined;
    }
    return this.#txPath;
  }

  /** Incrementally fold new transcript lines into the cached messages + graph. */
  #refreshTranscript(): void {
    const transcript = this.#agent.transcript;
    const path = this.#resolveTxPath();
    if (path === undefined || transcript === undefined) return;
    const { reset, lines } = this.#txReader.poll(path);
    if (reset) {
      this.#messages = [];
      this.#parentOf = new Map();
    }
    for (const line of lines) {
      const m = transcript.parseLine(line);
      if (m !== null) this.#messages.push(m);
      const e = transcript.parseEdge?.(line);
      if (e !== null && e !== undefined) this.#parentOf.set(e.id, e.parentId);
    }
    if (this.#messages.length > 0) this.#sawRecords = true;
  }

  /**
   * The one fused {@link Belief}, given the caller's pre-classified pane and the
   * handle's authoritative interrupt flag. Refreshes both channels first.
   */
  belief(
    pane: { state: State; interrupted: boolean; nonEmpty?: boolean },
    weInterrupted: boolean,
  ): Belief {
    this.#refreshEdges();
    this.#refreshTranscript();
    const lastMessage = this.#messages[this.#messages.length - 1];
    return believe({
      edges: this.#edges,
      transcriptCount: this.#messages.length,
      ...(lastMessage === undefined ? {} : { lastMessageRole: lastMessage.role }),
      pane,
      weInterrupted,
    });
  }

  /**
   * Is the transcript **addressable** — do we hold an `agentSessionId` to locate
   * it by, or has a hook edge reported its path? This is addressability, NOT file
   * existence: a fresh session with an id (transcript not flushed yet) is
   * locatable and reads empty legitimately. `false` means we have NO handle on
   * where the transcript lives (an adopt-miss, a non-claudemux session, or a fork
   * before its first hook edge) — reads are blind, and the handle throws
   * `TranscriptUnlocatable` rather than returning a deceptive empty.
   */
  transcriptLocatable(): boolean {
    if (this.#agentSessionId !== undefined) return true;
    this.#refreshEdges();
    return this.#edges.some((e) => e.transcriptPath !== undefined);
  }

  /** The accumulated messages + ancestry graph (for `messagesSince`/`turnComplete`). */
  thread(): { messages: readonly Message[]; parentOf: Map<string, string | undefined> } {
    this.#refreshEdges(); // so the hook transcript-path is preferred on a first read
    this.#refreshTranscript();
    return { messages: this.#messages, parentOf: this.#parentOf };
  }

  /**
   * One-time bounded settle for a delayed first transcript flush (ADR 0009). Run
   * BEFORE the first `thread()`-backed read of a session: if no record has been
   * seen yet, poll up to `budgetMs` for the first records to land on disk. A
   * session whose transcript is already present/flushed returns on the first
   * iteration (no added latency), and once any record has been seen the latch
   * makes every later call a no-op. This converts an empty read caused by a late
   * first flush — the file simply not yet written when the caller (correctly,
   * post-`wait()→completed`) reads — into the records the contract owes, without
   * changing ordering or returning more than the transcript holds.
   *
   * The read-side complement of `wait()`'s cross-process flush gate (`io/wait.ts`,
   * the `replyOnDisk` check): that gate holds `completed` until the reply is on
   * disk for the SAME-process observer, but a separate CLI process rebuilds the
   * observer cold and can still read before the flush — this settle closes that
   * residual window. Bounded once — on success (`#sawRecords`) AND on exhaustion
   * (`#firstFlushSettled`) — so a never-flushing session never re-waits.
   */
  async settleFirstRecords(budgetMs: number = FIRST_FLUSH_BUDGET_MS): Promise<void> {
    // Past the first flush (records seen), or already spent the budget once.
    if (this.#sawRecords || this.#firstFlushSettled) return;
    const deadline = Date.now() + budgetMs;
    for (;;) {
      this.#refreshEdges(); // re-resolve the hook-reported path on the way in
      this.#refreshTranscript(); // sets #sawRecords the moment the first records land
      if (this.#sawRecords) return;
      if (Date.now() >= deadline) {
        // Budget spent and still nothing on disk. Latch so every later call is a
        // no-op: a subsequent messagesSince/turnComplete still re-reads the file
        // (via thread()) and surfaces records that land later — it just never
        // BLOCKS for the full budget again. Bounds the unhealthy-session path
        // (the daemon recover()→turnComplete loop against a crashed/slow resume).
        this.#firstFlushSettled = true;
        return;
      }
      await sleep(FIRST_FLUSH_POLL_MS);
    }
  }

  /**
   * Is the transcript **addressable** (we know where it lives) but the file is
   * **not yet on disk** (Fix #2)? This is the late-first-flush signature: the hook
   * channel named the path or we hold an id to locate by, yet no `<id>.jsonl`
   * exists — claude hasn't written its first bytes. Distinct from
   * {@link transcriptLocatable} (addressability alone) so `anchorOwnTurn` can tell
   * "the file isn't created yet" (keep waiting) from "the file exists but my
   * record isn't in it yet" (the normal flush trail). Returns `false` when the
   * file is present (so a normal session keeps its exact anchor behaviour) or when
   * the transcript is unaddressable.
   */
  transcriptAddressableButAbsent(): boolean {
    this.#refreshEdges(); // a hook edge may have just reported the path
    const path = this.#resolveTxPath();
    if (path === undefined) return false;
    return !existsSync(path);
  }
}
