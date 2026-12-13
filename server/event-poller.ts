import { BridgeHttpError, type BridgeClient } from "./bridge-client";
import type { EventsPage } from "./events";

export interface PollProblem {
  kind: "auth" | "rate_limited" | "http" | "network";
  status: number | null;
  message: string;
  retryInMs: number;
  failures: number;
}

export interface PollerOptions {
  waitSeconds: number;
  limit: number;
  baseBackoffMs: number;
  maxBackoffMs: number;
  /** 401 / 403 / 404: the key, its events permission or the address is wrong; retry rarely. */
  authBackoffMs: number;
  /** An empty page that came back this fast (bridge disabled, early return) waits the rest. */
  minCycleMs: number;
}

export const DEFAULT_POLLER_OPTIONS: PollerOptions = {
  waitSeconds: 25,
  limit: 200,
  baseBackoffMs: 2_000,
  maxBackoffMs: 5 * 60_000,
  authBackoffMs: 10 * 60_000,
  minCycleMs: 3_000,
};

export interface PollerDeps {
  client: Pick<BridgeClient, "events">;
  getCursor(): number | null;
  setCursor(cursor: number): void;
  /** Gets every page before the cursor moves past it. */
  onPage(page: EventsPage): void | Promise<void>;
  onProblem(problem: PollProblem): void;
  onRecovered(): void;
  now(): number;
  random(): number;
  sleep(ms: number, signal: AbortSignal): Promise<void>;
  log(message: string): void;
}

export type PollerState = "stopped" | "running" | "backoff" | "auth_error";

export function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted || ms <= 0) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

/** Long-polls `GET BASE/events`, one request at a time. */
export class EventPoller {
  state: PollerState = "stopped";
  lastError: string | null = null;
  lastOkAt: number | null = null;
  private failures = 0;
  private controller: AbortController | null = null;
  private loopDone: Promise<void> | null = null;

  constructor(
    private readonly deps: PollerDeps,
    private readonly options: PollerOptions = DEFAULT_POLLER_OPTIONS,
  ) {}

  start(): void {
    if (this.controller) return;
    const controller = new AbortController();
    this.controller = controller;
    this.state = "running";
    this.loopDone = this.loop(controller.signal);
  }

  async stop(): Promise<void> {
    const controller = this.controller;
    if (!controller) return;
    this.controller = null;
    controller.abort();
    await this.loopDone;
    this.loopDone = null;
    this.state = "stopped";
  }

  private async loop(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      let delay: number;
      try {
        delay = await this.pollOnce(signal);
      } catch (error) {
        // pollOnce handles its own errors; this is a bug guard so the loop never dies.
        this.deps.log(`poller loop error: ${String(error)}`);
        delay = this.options.maxBackoffMs;
      }
      if (delay > 0) await this.deps.sleep(delay, signal);
    }
  }

  private backoff(): number {
    const exponent = Math.min(this.failures - 1, 20);
    const raw = Math.min(this.options.maxBackoffMs, this.options.baseBackoffMs * 2 ** exponent);
    return Math.round(raw * (0.8 + 0.4 * this.deps.random()));
  }

  /** One request. Returns how long to wait before the next one (ms). */
  async pollOnce(signal: AbortSignal): Promise<number> {
    const cursor = this.deps.getCursor();
    const startedAt = this.deps.now();
    let page: EventsPage;
    try {
      page = await this.deps.client.events(
        { after: cursor, waitSeconds: this.options.waitSeconds, limit: this.options.limit },
        signal,
      );
    } catch (error) {
      if (signal.aborted) return 0;
      return this.failed(error);
    }

    if (this.failures > 0 || this.state !== "running") this.deps.onRecovered();
    this.failures = 0;
    this.state = "running";
    this.lastError = null;
    this.lastOkAt = this.deps.now();

    if (cursor === null) {
      // First contact: subscribe from now on.
      this.deps.setCursor(page.next_after);
      return 0;
    }

    if (page.reset) {
      // The bridge's event table was rebuilt and it answered as for after=0: its next_after is the
      // new position even though it is below the old cursor.
      this.deps.log(`bridge event history was reset (cursor ${cursor} -> ${page.next_after})`);
      await this.deps.onPage(page);
      this.deps.setCursor(page.next_after);
      return 0;
    }

    await this.deps.onPage(page);
    if (page.next_after !== cursor) this.deps.setCursor(page.next_after);
    if (page.events.length >= this.options.limit) return 0;
    const elapsed = this.deps.now() - startedAt;
    if (page.events.length === 0 && elapsed < this.options.minCycleMs) return this.options.minCycleMs - elapsed;
    return 0;
  }

  private failed(error: unknown): number {
    this.failures += 1;
    const status = error instanceof BridgeHttpError ? error.status : null;
    const message = error instanceof Error ? error.message : String(error);
    this.lastError = message;
    let kind: PollProblem["kind"];
    let retryInMs: number;
    if (status === 401 || status === 403 || status === 404) {
      kind = "auth";
      retryInMs = this.options.authBackoffMs;
      this.state = "auth_error";
    } else {
      kind = status === 429 ? "rate_limited" : status === null ? "network" : "http";
      retryInMs = this.backoff();
      this.state = "backoff";
    }
    this.deps.onProblem({ kind, status, message, retryInMs, failures: this.failures });
    return retryInMs;
  }
}
