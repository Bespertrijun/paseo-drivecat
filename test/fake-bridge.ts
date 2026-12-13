// A stand-in for DriveCat's MCP Bridge (PROTOCOL.md v1) over real HTTP, for tests only.
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { BridgeEvent } from "../server/events";

export const BRIDGE_PATH = "/api/plugins/f0b216002557b0a1/v1";

export interface RecordedRequest {
  method: string;
  path: string;
  query: Record<string, string>;
  authorization: string | undefined;
}

export interface FakeBridgeOptions {
  key?: string;
  /** Long-poll cap so tests stay fast. */
  maxWaitMs?: number;
  /** Retained ring size (oldest dropped beyond it). */
  ring?: number;
}

export function makeEvent(id: number, overrides: Partial<BridgeEvent> = {}): BridgeEvent {
  return {
    id,
    name: "on_error",
    ts: "2026-12-12T08:00:00+00:00",
    wake: true,
    kind: "sync_run",
    summary: `事件 ${id}`,
    ai_related: false,
    ai_note: null,
    data: { sync_rule_id: 1 },
    ...overrides,
  };
}

export class FakeBridge {
  readonly key: string;
  readonly requests: RecordedRequest[] = [];
  events: BridgeEvent[] = [];
  /** Statuses to answer the next requests with, in order (any path). */
  failures: number[] = [];
  eventsEnabled = true;
  tools = [
    { name: "list_dir", annotations: { readOnlyHint: true }, tier: "read" },
    { name: "trigger_sync", annotations: { destructiveHint: false }, tier: "control" },
    { name: "delete_items", annotations: { destructiveHint: false }, tier: "delete" },
    { name: "confirm_action", annotations: { destructiveHint: true }, tier: "delete" },
  ];
  private server: http.Server | null = null;
  private waiters = new Set<() => void>();
  private readonly maxWaitMs: number;
  private readonly ring: number;
  origin = "";

  constructor(options: FakeBridgeOptions = {}) {
    this.key = options.key ?? `dcb_${"A".repeat(43)}`;
    this.maxWaitMs = options.maxWaitMs ?? 200;
    this.ring = options.ring ?? 2000;
  }

  get base(): string {
    return `${this.origin}${BRIDGE_PATH}`;
  }

  get latestId(): number {
    return this.events.at(-1)?.id ?? 0;
  }

  async start(): Promise<void> {
    this.server = http.createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((resolve) => this.server!.listen(0, "127.0.0.1", resolve));
    const { port } = this.server.address() as AddressInfo;
    this.origin = `http://127.0.0.1:${port}`;
  }

  async stop(): Promise<void> {
    for (const wake of this.waiters) wake();
    this.server?.closeAllConnections();
    await new Promise<void>((resolve) => this.server?.close(() => resolve()) ?? resolve());
  }

  push(...events: BridgeEvent[]): void {
    this.events.push(...events);
    if (this.events.length > this.ring) this.events = this.events.slice(-this.ring);
    for (const wake of this.waiters) wake();
  }

  /** Simulates a reinstall: the event table is purged and ids restart at 1. */
  purge(): void {
    this.events = [];
  }

  private json(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
    res.writeHead(status, { "content-type": "application/json", ...headers });
    res.end(JSON.stringify(body));
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", this.origin);
    const query = Object.fromEntries(url.searchParams.entries());
    this.requests.push({ method: req.method ?? "", path: url.pathname, query, authorization: req.headers.authorization });

    const failure = this.failures.shift();
    if (failure !== undefined) {
      return this.json(res, failure, { error: { code: "forced", message: `forced ${failure}` } });
    }
    if (!url.pathname.startsWith(BRIDGE_PATH)) return this.json(res, 404, { error: { code: "not_found", message: "no plugin" } });
    if (req.headers.authorization !== `Bearer ${this.key}`) {
      return this.json(
        res,
        401,
        { error: { code: "unauthorized", message: "bad key" } },
        { "www-authenticate": 'Bearer realm="DriveCat MCP Bridge"' },
      );
    }
    const route = url.pathname.slice(BRIDGE_PATH.length);
    if (route === "/ping") {
      return this.json(res, 200, {
        ok: true,
        plugin_version: "0.1.0",
        api_version: 1,
        host_api_version: 3,
        key: { id: 1, name: "paseo", prefix: "dcb_AAAA", tiers: { read: true, organize: true, control: true, delete: false }, events: this.eventsEnabled },
        missing_capabilities: [],
      });
    }
    if (route === "/tools") return this.json(res, 200, { tools: this.tools });
    if (route === "/events") return this.events_(res, query);
    return this.json(res, 404, { error: { code: "not_found", message: route } });
  }

  private async events_(res: http.ServerResponse, query: Record<string, string>): Promise<void> {
    if (!this.eventsEnabled) return this.json(res, 403, { error: { code: "forbidden", message: "events disabled for key" } });
    const limit = Math.min(200, Math.max(1, Number(query.limit ?? 200)));
    const wait = Math.min(25, Math.max(0, Number(query.wait ?? 25)));
    const meta = () => ({ oldest_id: this.events[0]?.id ?? null, latest_id: this.latestId });
    if (query.after === undefined) {
      return this.json(res, 200, { events: [], next_after: this.latestId, gap: false, reset: false, ...meta() });
    }
    let after = Number(query.after);
    let reset = false;
    if (after > this.latestId) {
      after = 0;
      reset = true;
    }
    const select = () => this.events.filter((event) => event.id > after).slice(0, limit);
    let found = select();
    if (found.length === 0 && wait > 0 && !reset) {
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          this.waiters.delete(done);
          resolve();
        };
        const timer = setTimeout(done, Math.min(wait * 1000, this.maxWaitMs));
        this.waiters.add(done);
      });
      found = select();
    }
    const oldest = this.events[0]?.id ?? 0;
    const gap = reset || (this.events.length > 0 && oldest > after + 1);
    const nextAfter = found.length ? found.at(-1)!.id : after;
    return this.json(res, 200, { events: found, next_after: nextAfter, gap, reset, ...meta() });
  }
}
