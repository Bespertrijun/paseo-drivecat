import { cooldownKey, type BridgeEvent } from "./events";

export const MAX_BATCH_EVENTS = 20;
export const HOUR_MS = 60 * 60 * 1000;
const GAP_KEY = "gap:";

export interface WakeBatch {
  /** Wake events for the digest, oldest first, at most MAX_BATCH_EVENTS. */
  events: BridgeEvent[];
  /** Wake events that did not fit. */
  overflow: number;
  /** The bridge reported lost events. */
  gap: boolean;
  /** The bridge's event history restarted (reinstalled); said once in the digest. */
  reset?: boolean;
  /** Wake events dropped by the cooldown while this batch was open. */
  suppressed: number;
  /** When the first item arrived (ms); the debounce window runs from here. */
  openedAt: number;
}

export interface WakeOutbox {
  batch: WakeBatch;
  text: string;
  messageId: string;
  preparedAt: number;
  attempts: number;
  /** The agent the first attempt went to; retries stay with it (another agent would not dedup). */
  targetId?: string;
  /** The binding setting the target was resolved under; a changed binding resolves again. */
  binding?: string;
}

export interface WakePolicyState {
  batch: WakeBatch | null;
  outbox: WakeOutbox | null;
  /** Cooldown key -> time of the last wake that carried it (ms). */
  cooldowns: Record<string, number>;
  /** Times of wakes sent in the last hour (ms). */
  wakeTimes: number[];
  /** Wake events dropped by the cooldown while no batch was open; the next batch reports them. */
  carriedSuppressed?: number;
}

export interface WakePolicyOptions {
  debounceMs: number;
  cooldownMs: number;
  maxWakesPerHour: number;
  /** ai_related events cool down this many times longer. */
  aiCooldownFactor: number;
}

export type WakeStep =
  | { type: "idle" }
  | { type: "wait"; until: number }
  | { type: "ready"; batch: WakeBatch }
  | { type: "breaker"; batch: WakeBatch; wakesLastHour: number }
  | { type: "outbox"; outbox: WakeOutbox };

export function emptyWakeState(): WakePolicyState {
  return { batch: null, outbox: null, cooldowns: {}, wakeTimes: [], carriedSuppressed: 0 };
}

/**
 * Debounce, cooldown and the hourly breaker. Pure state machine: time comes in as arguments,
 * nothing here sends or waits.
 *
 * - Debounce: a batch opens at its first item and becomes due `debounceMs` later (fixed window,
 *   so a steady trickle cannot postpone it forever). Until it is delivered, later events merge in.
 * - Cooldown: a wake event whose key woke the agent less than `cooldownMs` ago (ai_related:
 *   `cooldownMs * aiCooldownFactor`) is dropped and only counted.
 * - Breaker: with `maxWakesPerHour` wakes in the last hour, a due batch is not sent; the caller
 *   notifies the user instead and drops it.
 */
export class WakePolicy {
  private state: WakePolicyState;

  constructor(
    private options: WakePolicyOptions,
    state?: WakePolicyState | null,
  ) {
    this.state = state ? structuredClone(state) : emptyWakeState();
  }

  setOptions(options: WakePolicyOptions): void {
    this.options = options;
  }

  snapshot(): WakePolicyState {
    return structuredClone(this.state);
  }

  hasPending(): boolean {
    return this.state.batch !== null || this.state.outbox !== null;
  }

  pendingEventCount(): number {
    const batch = this.state.batch;
    const outbox = this.state.outbox;
    return (batch ? batch.events.length + batch.overflow : 0) + (outbox ? outbox.batch.events.length + outbox.batch.overflow : 0);
  }

  wakesLastHour(now: number): number {
    return this.state.wakeTimes.filter((at) => now - at < HOUR_MS).length;
  }

  lastWakeAt(): number | null {
    return this.state.wakeTimes.length ? Math.max(...this.state.wakeTimes) : null;
  }

  private cooling(key: string, aiRelated: boolean, now: number): boolean {
    const last = this.state.cooldowns[key];
    if (last === undefined) return false;
    const window = this.options.cooldownMs * (aiRelated ? this.options.aiCooldownFactor : 1);
    return now - last < window;
  }

  private openBatch(now: number): WakeBatch {
    if (!this.state.batch) {
      const suppressed = this.state.carriedSuppressed ?? 0;
      this.state.carriedSuppressed = 0;
      this.state.batch = { events: [], overflow: 0, gap: false, suppressed, openedAt: now };
    }
    return this.state.batch;
  }

  /** Takes one page from the bridge. Returns how many wake events were kept and dropped. */
  ingest(
    events: readonly BridgeEvent[],
    gap: boolean,
    now: number,
    reset = false,
  ): { kept: number; suppressed: number } {
    let kept = 0;
    let suppressed = 0;
    if (reset && this.state.batch) {
      // Ids restart after a reset: what is waiting is from the old numbering. Keep it for the
      // digest, but it no longer deduplicates (a new #1 is another event) and loses its id there.
      this.state.batch.events = this.state.batch.events.map((event) => ({ ...event, stale: true }));
    }
    for (const event of events) {
      if (!event.wake) continue;
      if (this.cooling(cooldownKey(event), event.ai_related, now)) {
        suppressed += 1;
        continue;
      }
      const batch = this.openBatch(now);
      if (batch.events.some((existing) => !existing.stale && existing.id === event.id)) continue;
      if (batch.events.length < MAX_BATCH_EVENTS) batch.events.push(event);
      else batch.overflow += 1;
      kept += 1;
    }
    if (reset) {
      // Rare and important: always said, whatever the gap cooldown.
      const batch = this.openBatch(now);
      batch.gap = true;
      batch.reset = true;
    } else if (gap) {
      if (this.state.batch || !this.cooling(GAP_KEY, false, now)) this.openBatch(now).gap = true;
    }
    if (suppressed > 0) {
      if (this.state.batch) this.state.batch.suppressed += suppressed;
      else this.state.carriedSuppressed = (this.state.carriedSuppressed ?? 0) + suppressed;
    }
    return { kept, suppressed };
  }

  /** What to do now. Does not change state. */
  step(now: number): WakeStep {
    if (this.state.outbox) return { type: "outbox", outbox: this.state.outbox };
    const batch = this.state.batch;
    if (!batch) return { type: "idle" };
    const due = batch.openedAt + this.options.debounceMs;
    if (now < due) return { type: "wait", until: due };
    const wakesLastHour = this.wakesLastHour(now);
    if (wakesLastHour >= this.options.maxWakesPerHour) return { type: "breaker", batch, wakesLastHour };
    return { type: "ready", batch };
  }

  /** Freezes the due batch with its digest; new events open a fresh batch from here on. */
  prepare(digest: { text: string; messageId: string }, now: number): WakeOutbox {
    if (this.state.outbox) return this.state.outbox;
    const batch = this.state.batch;
    if (!batch) throw new Error("no batch to prepare");
    this.state.batch = null;
    this.state.outbox = { batch, text: digest.text, messageId: digest.messageId, preparedAt: now, attempts: 0 };
    return this.state.outbox;
  }

  /** Pins the outbox to the agent it is about to be sent to. */
  pinTarget(targetId: string, binding: string): void {
    if (this.state.outbox) {
      this.state.outbox.targetId = targetId;
      this.state.outbox.binding = binding;
    }
  }

  attemptFailed(): void {
    if (this.state.outbox) this.state.outbox.attempts += 1;
  }

  /** The outbox reached the agent: start cooldowns and count the wake. */
  delivered(now: number): void {
    const outbox = this.state.outbox;
    if (!outbox) return;
    for (const event of outbox.batch.events) this.state.cooldowns[cooldownKey(event)] = now;
    if (outbox.batch.gap) this.state.cooldowns[GAP_KEY] = now;
    this.state.wakeTimes = [...this.state.wakeTimes.filter((at) => now - at < HOUR_MS), now];
    this.state.outbox = null;
    this.prune(now);
  }

  /** Breaker tripped: the batch is dropped (the user gets a notification instead). */
  dropBatch(): WakeBatch | null {
    const batch = this.state.batch;
    this.state.batch = null;
    return batch;
  }

  /** Gives up on the frozen outbox only; the batch collecting newer events stays. */
  dropOutbox(): void {
    this.state.outbox = null;
  }

  /** Forgets everything pending, e.g. when the bridge address changes. */
  clearPending(): void {
    this.state.batch = null;
    this.state.outbox = null;
    this.state.carriedSuppressed = 0;
  }

  private prune(now: number): void {
    const keep = this.options.cooldownMs * Math.max(1, this.options.aiCooldownFactor);
    for (const [key, at] of Object.entries(this.state.cooldowns)) {
      if (now - at >= keep) delete this.state.cooldowns[key];
    }
  }
}
