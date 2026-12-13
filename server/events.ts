/** One event from `GET BASE/events` (PROTOCOL.md, 事件). */
export interface BridgeEvent {
  id: number;
  name: string;
  ts: string;
  wake: boolean;
  kind: string;
  summary: string;
  ai_related: boolean;
  ai_note: string | null;
  data?: Record<string, unknown> | null;
  /** Plugin-side mark: arrived before the bridge's history was reset, so its id now means another event. */
  stale?: boolean;
}

export interface EventsPage {
  events: BridgeEvent[];
  next_after: number;
  gap: boolean;
  /** The bridge's event table restarted (plugin reinstalled): take next_after as is. Implies gap. */
  reset: boolean;
  oldest_id: number | null;
  latest_id: number | null;
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function asText(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

/** Validates a page leniently: unknown fields are ignored, malformed events are dropped. */
export function parseEventsPage(body: unknown): EventsPage | null {
  if (!body || typeof body !== "object") return null;
  const raw = body as Record<string, unknown>;
  const nextAfter = asNumber(raw.next_after);
  if (nextAfter === null) return null;
  const events: BridgeEvent[] = [];
  for (const item of Array.isArray(raw.events) ? raw.events : []) {
    if (!item || typeof item !== "object") continue;
    const event = item as Record<string, unknown>;
    const id = asNumber(event.id);
    if (id === null) continue;
    events.push({
      id,
      name: asText(event.name, "unknown"),
      ts: asText(event.ts),
      wake: event.wake === true,
      kind: asText(event.kind, asText(event.name, "unknown")),
      summary: asText(event.summary),
      ai_related: event.ai_related === true,
      ai_note: typeof event.ai_note === "string" ? event.ai_note : null,
      data: event.data && typeof event.data === "object" ? (event.data as Record<string, unknown>) : null,
    });
  }
  events.sort((a, b) => a.id - b.id);
  return {
    events,
    next_after: nextAfter,
    gap: raw.gap === true || raw.reset === true,
    reset: raw.reset === true,
    oldest_id: asNumber(raw.oldest_id),
    latest_id: asNumber(raw.latest_id),
  };
}

// sync_rule_id: sync rounds / sync failures; drive_id: drive_auth; drive_config_id: upload;
// batch_id last: folder-transfer batches have no rule, and each one is a separate job.
const KEY_FIELDS = ["sync_rule_id", "drive_id", "drive_config_id", "batch_id"] as const;

/** Cooldown key: the event kind plus the rule, drive or folder batch it is about. */
export function cooldownKey(event: Pick<BridgeEvent, "kind" | "data">): string {
  for (const field of KEY_FIELDS) {
    const value = event.data?.[field];
    if (typeof value === "string" || typeof value === "number") return `${event.kind}:${field}=${value}`;
  }
  return `${event.kind}:`;
}
