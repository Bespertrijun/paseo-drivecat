import { authorizationHeader, type BridgeEndpoints } from "./config";
import { parseEventsPage, type EventsPage } from "./events";
import type { BridgeToolInfo } from "./tools";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export class BridgeHttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | null,
    message: string,
  ) {
    super(message);
    this.name = "BridgeHttpError";
  }
}

export interface BridgeClientOptions {
  fetch: FetchLike;
  endpoints: BridgeEndpoints;
  apiKey: string;
}

function withTimeout(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

async function readError(response: Response): Promise<BridgeHttpError> {
  let code: string | null = null;
  let message = `HTTP ${response.status}`;
  try {
    const body = (await response.json()) as { error?: { code?: unknown; message?: unknown } };
    if (typeof body?.error?.code === "string") code = body.error.code;
    if (typeof body?.error?.message === "string") message = `HTTP ${response.status}: ${body.error.message}`;
  } catch {
    // Not JSON; the status says enough.
  }
  return new BridgeHttpError(response.status, code, message);
}

export interface PingResult {
  ok: boolean;
  plugin_version?: string;
  api_version?: number;
  key?: { name?: string; prefix?: string; tiers?: Record<string, unknown>; events?: boolean };
  missing_capabilities?: string[];
}

/** The three REST calls the plugin makes. Never sends the key anywhere but the bridge. */
export class BridgeClient {
  constructor(private readonly options: BridgeClientOptions) {}

  private async get(url: string, signal: AbortSignal | undefined, timeoutMs: number): Promise<unknown> {
    const response = await this.options.fetch(url, {
      method: "GET",
      headers: { Authorization: authorizationHeader(this.options.apiKey), Accept: "application/json" },
      signal: withTimeout(signal, timeoutMs),
    });
    if (!response.ok) throw await readError(response);
    return response.json();
  }

  async ping(signal?: AbortSignal): Promise<PingResult> {
    return (await this.get(this.options.endpoints.ping, signal, 10_000)) as PingResult;
  }

  async tools(signal?: AbortSignal): Promise<BridgeToolInfo[]> {
    const body = (await this.get(this.options.endpoints.tools, signal, 15_000)) as { tools?: unknown };
    return Array.isArray(body?.tools) ? (body.tools as BridgeToolInfo[]) : [];
  }

  /** `after: null` asks for the current position only (subscribe from now). */
  async events(
    query: { after: number | null; waitSeconds: number; limit: number },
    signal?: AbortSignal,
  ): Promise<EventsPage> {
    const url = new URL(this.options.endpoints.events);
    if (query.after !== null) url.searchParams.set("after", String(query.after));
    url.searchParams.set("wait", String(query.after === null ? 0 : query.waitSeconds));
    url.searchParams.set("limit", String(query.limit));
    const body = await this.get(url.toString(), signal, (query.waitSeconds + 15) * 1000);
    const page = parseEventsPage(body);
    if (!page) throw new BridgeHttpError(502, "bad_response", "事件接口返回格式不对");
    return page;
  }
}
