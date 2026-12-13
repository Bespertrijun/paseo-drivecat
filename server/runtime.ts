import type { PluginNotificationSendInput, PluginSettingsState } from "@getpaseo/plugin/server";
import type { DriveCatStatus } from "../shared/rpc";
import { parseSettings, type settingsSchema } from "../shared/settings";
import { BridgeClient, BridgeHttpError, type FetchLike } from "./bridge-client";
import { endpointsFor, isBoundAgent, normalizeBase, toRuntimeConfig, type RuntimeConfig } from "./config";
import { Delivery, RETRY_MS, type Notice } from "./delivery";
import { abortableSleep, DEFAULT_POLLER_OPTIONS, EventPoller, type PollerOptions } from "./event-poller";
import { deliverability, paseoGateway, type AgentGateway, type AgentSnapshotLike, type PaseoApiLike } from "./gateway";
import { decideOpen, MCP_PROVIDERS, type OpenRequestLike, type OpenSkipReason } from "./open-hook";
import { PermissionGuard } from "./permission-guard";
import type { PermissionRequestLike } from "./permissions";
import { StateStore } from "./state-store";
import { catalogFromBridge, FALLBACK_CATALOG, type ToolCatalog } from "./tools";
import { WakePolicy, type WakePolicyOptions } from "./wake-policy";
import { WakeTurnTracker } from "./wake-turn";

export interface RuntimeDeps {
  notifications: { send(input: PluginNotificationSendInput): Promise<unknown> };
  dataDir: string;
  fetch: FetchLike;
  now?: () => number;
  log?: (message: string) => void;
  timeZone?: string;
  tickMs?: number;
  pollerOptions?: Partial<PollerOptions>;
  /** Overrides the Paseo adapter (tests). */
  gatewayFor?: (paseo: PaseoApiLike) => AgentGateway;
}

const CATALOG_REFRESH_MS = 30 * 60_000;
const HOUR = 60 * 60_000;

const SKIP_TEXT: Record<OpenSkipReason, string> = {
  disabled: "已关闭注入",
  not_configured: "还没填 DriveCat 地址和密钥",
  not_bound: "不是绑定的 Agent",
  history: "只读历史打开",
  mcp_unsupported: "该 provider 未确认支持 MCP，没有注入（避免打开失败）",
  name_taken: "Agent 已有同名 MCP 服务器，没有注入",
};

function policyOptions(config: RuntimeConfig): WakePolicyOptions {
  return {
    debounceMs: config.debounceSeconds * 1000,
    cooldownMs: config.cooldownMinutes * 60_000,
    maxWakesPerHour: config.maxWakesPerHour,
    aiCooldownFactor: 2,
  };
}

/** Fields whose change alters what agent.open.before injects. */
function injectionKey(config: RuntimeConfig | null): string {
  if (!config) return "";
  return JSON.stringify([
    config.injectMcp,
    config.endpoints?.base ?? null,
    config.apiKey,
    config.agentId,
    config.agentLabel,
    config.mcpServerName,
  ]);
}

function connectionKey(config: RuntimeConfig | null): string {
  if (!config || !config.configured || !config.wakeOnEvents) return "";
  return JSON.stringify([config.endpoints?.base, config.apiKey]);
}

export function describeBridgeError(error: unknown): string {
  if (error instanceof BridgeHttpError) {
    if (error.status === 401) return "密钥无效、已停用或已删除（401）";
    if (error.status === 403) return `被拒绝（403）：密钥没开 events 权限，或请求带的 Origin 与 Host 不一致。${error.message}`;
    if (error.status === 404) return "地址不对（404）：找不到 MCP 桥接插件，检查插件是否已启用、地址是否正确";
    if (error.status === 429) return "同一把密钥挂起的事件请求太多（429）";
    return error.message;
  }
  if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) return "请求超时";
  const cause = error instanceof Error && error.cause instanceof Error ? `：${error.cause.message}` : "";
  return `连不上${cause || `：${String(error)}`}`;
}

export class DriveCatRuntime {
  private config: RuntimeConfig | null = null;
  private readonly store: StateStore;
  private readonly policy: WakePolicy;
  private readonly tracker: WakeTurnTracker;
  private readonly delivery: Delivery;
  private readonly guard: PermissionGuard;
  private poller: EventPoller | null = null;
  private pollerGeneration = 0;
  private catalog: ToolCatalog = FALLBACK_CATALOG;
  private catalogAt = 0;
  private paseo: PaseoApiLike | null = null;
  private gateway: AgentGateway | null = null;
  private readonly labelBound = new Set<string>();
  private readonly pendingReload = new Set<string>();
  private readonly noticeAt = new Map<string, number>();
  private mcpStatus: { lastInjectedAt: number | null; lastSkip: string | null } = { lastInjectedAt: null, lastSkip: null };
  private kickTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly tickTimer: ReturnType<typeof setInterval>;
  private readyResolve!: () => void;
  readonly ready: Promise<void>;
  private disposed = false;
  private readonly now: () => number;
  private readonly log: (message: string) => void;

  constructor(private readonly deps: RuntimeDeps) {
    this.now = deps.now ?? Date.now;
    this.log = deps.log ?? ((message) => console.log(`[drivecat] ${message}`));
    this.ready = new Promise((resolve) => (this.readyResolve = resolve));
    this.store = new StateStore(deps.dataDir, this.log);
    this.tracker = new WakeTurnTracker(this.now);
    this.policy = new WakePolicy(
      { debounceMs: 15_000, cooldownMs: 600_000, maxWakesPerHour: 6, aiCooldownFactor: 2 },
      this.store.get().wake,
    );
    this.delivery = new Delivery({
      policy: this.policy,
      tracker: this.tracker,
      config: () => this.config,
      gateway: () => this.gateway,
      resolveTarget: (gateway) => this.resolveTarget(gateway),
      notify: (notice, interval) => this.notify(notice, interval),
      persist: () => this.persistWake(),
      now: this.now,
      log: this.log,
      timeZone: deps.timeZone,
    });
    this.guard = new PermissionGuard({
      config: () => this.config,
      catalog: () => this.catalog,
      tracker: this.tracker,
      isBound: (agentId) => this.isBound(agentId),
      gateway: () => this.gateway,
      notify: (notice, interval) => this.notify(notice, interval),
      log: this.log,
      setTimer: (callback, ms) => {
        const timer = setTimeout(callback, ms);
        timer.unref?.();
        return timer;
      },
      clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    });
    this.tickTimer = setInterval(() => this.tick(), deps.tickMs ?? RETRY_MS);
    this.tickTimer.unref?.();
  }

  // ---- settings -------------------------------------------------------------------------------

  applySettings(state: PluginSettingsState<typeof settingsSchema>): void {
    if (state.status !== "ready") {
      this.log(`settings invalid, keeping the previous ones: ${state.error}`);
      if (!this.config) this.applyValues(parseSettings({}));
      return;
    }
    this.applyValues(state.values);
  }

  applyValues(values: unknown): void {
    if (this.disposed) return;
    const previous = this.config;
    const next = toRuntimeConfig(parseSettings(values));
    this.config = next;
    this.policy.setOptions(policyOptions(next));

    const boundChanged = !previous || previous.agentId !== next.agentId || previous.agentLabel !== next.agentLabel;
    const oldBound = previous ? this.boundIds(previous) : [];
    if (boundChanged) this.labelBound.clear();

    if (connectionKey(previous) !== connectionKey(next)) void this.restartPoller();
    if (!next.wakeOnEvents && this.policy.hasPending()) {
      this.policy.clearPending();
      this.persistWake();
    }
    if (previous?.endpoints?.base !== next.endpoints?.base || previous?.apiKey !== next.apiKey) {
      this.catalog = FALLBACK_CATALOG;
      this.catalogAt = 0;
      void this.refreshCatalog();
    }
    if (previous && injectionKey(previous) !== injectionKey(next)) {
      // Running sessions keep what they opened with until they reopen; reload the affected ones
      // once they are idle (the old binding to drop the server, the new one to add it).
      for (const id of [...oldBound, ...this.boundIds(next)]) this.pendingReload.add(id);
      void this.resolveBound().then((agent) => {
        // A label binding only knows its agent after this lookup: reload that one too.
        if (agent && this.config === next) this.pendingReload.add(agent.id);
        void this.processReloads();
      });
    }
    this.readyResolve();
    this.scheduleKick();
  }

  private boundIds(config: RuntimeConfig): string[] {
    return config.agentId ? [config.agentId] : [...this.labelBound];
  }

  private isBound(agentId: string): boolean {
    const config = this.config;
    if (!config) return false;
    return config.agentId ? agentId === config.agentId : this.labelBound.has(agentId);
  }

  // ---- Paseo handle ---------------------------------------------------------------------------

  /** Paseo hands its API only to hooks and RPC handlers; keep the first one we see. */
  capture(paseo: PaseoApiLike | undefined): void {
    if (!paseo || this.paseo === paseo || this.disposed) return;
    const first = this.paseo === null;
    this.paseo = paseo;
    this.gateway = (this.deps.gatewayFor ?? paseoGateway)(paseo);
    if (first) {
      void this.resolveBound().then(() => {
        void this.delivery.kick();
        void this.processReloads();
      });
    }
  }

  private async resolveBound(): Promise<AgentSnapshotLike | null> {
    const gateway = this.gateway;
    if (!gateway) return null;
    try {
      return await this.resolveTarget(gateway);
    } catch (error) {
      this.log(`resolving the bound agent failed: ${String(error)}`);
      return null;
    }
  }

  private async resolveTarget(gateway: AgentGateway): Promise<AgentSnapshotLike | null> {
    const config = this.config;
    if (!config) return null;
    let agent: AgentSnapshotLike | null = null;
    if (config.agentId) {
      agent = await gateway.get(config.agentId);
    } else if (config.label) {
      agent = await gateway.findByLabel(config.label);
      if (agent) this.labelBound.add(agent.id);
    }
    if (agent) this.observeCapability(agent);
    return agent;
  }

  /** A provider outside the built-in list that turns out to take MCP servers gets injected next open. */
  private observeCapability(agent: AgentSnapshotLike): void {
    if (agent.capabilities?.supportsMcpServers !== true || MCP_PROVIDERS.has(agent.provider)) return;
    if (this.store.get().mcpCapable[agent.id]) return;
    this.store.update((state) => {
      state.mcpCapable[agent.id] = true;
    });
    if (this.config?.injectMcp) this.pendingReload.add(agent.id);
  }

  private async processReloads(): Promise<void> {
    const gateway = this.gateway;
    if (!gateway || this.pendingReload.size === 0) return;
    for (const id of [...this.pendingReload]) {
      try {
        const agent = await gateway.get(id);
        if (!agent || agent.archivedAt || agent.status === "closed") {
          // No live session: its next open runs the hook anyway.
          this.pendingReload.delete(id);
          continue;
        }
        if (agent.status !== "idle" || !deliverability(agent).ok) continue;
        this.pendingReload.delete(id);
        await gateway.reload(id);
        this.log(`reloaded agent ${id} to apply DriveCat settings`);
      } catch (error) {
        this.pendingReload.delete(id);
        this.log(`reload of ${id} failed: ${String(error)}`);
      }
    }
  }

  // ---- hooks ----------------------------------------------------------------------------------

  /** agent.open.before. Never throws, never calls the network; other agents get `undefined` (unchanged). */
  async openBefore<Request extends OpenRequestLike>(request: Request): Promise<Request | undefined> {
    try {
      if (!this.config) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([this.ready, new Promise<void>((resolve) => (timer = setTimeout(resolve, 2000)))]);
        clearTimeout(timer);
      }
      const config = this.config;
      if (!config) return undefined;
      if (!config.agentId && isBoundAgent(config, request.agentId, request.labels)) this.labelBound.add(request.agentId);
      const decision = decideOpen(request, config, this.store.get().mcpCapable[request.agentId] === true);
      if (decision.inject) {
        this.mcpStatus = { lastInjectedAt: this.now(), lastSkip: null };
        this.log(`injected MCP server "${config.mcpServerName}" into agent ${request.agentId} (${request.provider})`);
        return decision.result;
      }
      if (decision.reason === "mcp_unsupported" || decision.reason === "name_taken") {
        this.mcpStatus = { ...this.mcpStatus, lastSkip: `${request.agentId}：${SKIP_TEXT[decision.reason]}` };
        this.log(`not injecting into ${request.agentId}: ${decision.reason}`);
      }
      return undefined;
    } catch (error) {
      this.log(`agent.open.before error (request left unchanged): ${String(error)}`);
      return undefined;
    }
  }

  turnBefore(agentId: string, turnId: string | null): void {
    this.tracker.turnStarted(agentId, turnId);
  }

  turnAfter(agentId: string, turnId: string | null): void {
    this.tracker.turnEnded(agentId, turnId);
    if (this.isBound(agentId)) {
      void this.delivery.kick();
      void this.processReloads();
    }
  }

  permissionBefore(agentId: string, request: PermissionRequestLike): void {
    this.guard.handle(agentId, request);
  }

  permissionAfter(agentId: string, requestId: string): void {
    this.guard.resolved(requestId);
    if (this.isBound(agentId)) this.scheduleKick();
  }

  agentArchived(agentId: string): void {
    this.labelBound.delete(agentId);
  }

  // ---- events ---------------------------------------------------------------------------------

  private async restartPoller(): Promise<void> {
    const generation = ++this.pollerGeneration;
    const old = this.poller;
    this.poller = null;
    if (old) await old.stop();
    // A later restart owns the poller now; everything below is synchronous.
    if (generation !== this.pollerGeneration) return;
    const config = this.config;
    if (this.disposed || !config || !config.configured || !config.wakeOnEvents || !config.endpoints) return;
    const base = config.endpoints.base;
    if (this.store.get().base !== base) {
      // Another bridge: its ids mean nothing here. Start from now.
      this.store.update((state) => {
        state.base = base;
        state.cursor = null;
      });
      this.policy.clearPending();
      this.persistWake();
    }
    const client = new BridgeClient({ fetch: this.deps.fetch, endpoints: config.endpoints, apiKey: config.apiKey });
    const poller = new EventPoller(
      {
        client,
        getCursor: () => this.store.get().cursor,
        setCursor: (cursor) => this.store.update((state) => void (state.cursor = cursor)),
        onPage: (page) => {
          const result = this.policy.ingest(page.events, page.gap, this.now(), page.reset);
          if (page.events.length || page.gap) {
            this.log(`events: ${page.events.length} new, ${result.kept} to wake, ${result.suppressed} cooling${page.reset ? ", history reset" : page.gap ? ", gap" : ""}`);
          }
          this.persistWake();
          this.scheduleKick();
        },
        onProblem: (problem) => {
          this.log(`events poll failed (${problem.kind}, #${problem.failures}): ${problem.message}; retry in ${Math.round(problem.retryInMs / 1000)}s`);
          if (problem.kind === "auth") {
            this.notify(
              {
                title: "DriveCat：拉取事件失败",
                body: `${describeBridgeError(new BridgeHttpError(problem.status ?? 0, null, problem.message))}。请检查 DriveCat 插件设置。`,
                key: `drivecat-auth-${problem.status}`,
              },
              HOUR,
            );
          }
        },
        onRecovered: () => this.log("events poll recovered"),
        now: this.now,
        random: Math.random,
        sleep: abortableSleep,
        log: this.log,
      },
      { ...DEFAULT_POLLER_OPTIONS, ...this.deps.pollerOptions },
    );
    this.poller = poller;
    poller.start();
  }

  private async refreshCatalog(): Promise<void> {
    const config = this.config;
    if (!config?.configured || !config.endpoints) return;
    this.catalogAt = this.now();
    try {
      const client = new BridgeClient({ fetch: this.deps.fetch, endpoints: config.endpoints, apiKey: config.apiKey });
      const tools = await client.tools();
      if (this.config === config) this.catalog = catalogFromBridge(tools);
    } catch (error) {
      this.log(`tool list unavailable, using the built-in list: ${describeBridgeError(error)}`);
    }
  }

  // ---- scheduling -----------------------------------------------------------------------------

  private persistWake(): void {
    const snapshot = this.policy.snapshot();
    this.store.update((state) => {
      state.wake = snapshot;
    });
  }

  private scheduleKick(): void {
    if (this.disposed) return;
    const delay = this.delivery.nextKickIn(this.now());
    if (delay === null) return;
    if (this.kickTimer) clearTimeout(this.kickTimer);
    this.kickTimer = setTimeout(() => {
      this.kickTimer = null;
      void this.delivery.kick().then(() => this.scheduleKick());
    }, Math.min(delay, RETRY_MS));
    this.kickTimer.unref?.();
  }

  private tick(): void {
    if (this.disposed) return;
    if (this.policy.hasPending()) void this.delivery.kick();
    if (this.pendingReload.size) void this.processReloads();
    if (this.config?.configured && this.now() - this.catalogAt > CATALOG_REFRESH_MS) void this.refreshCatalog();
  }

  private notify(notice: Notice, intervalMs: number): void {
    const now = this.now();
    const last = this.noticeAt.get(notice.key);
    if (intervalMs > 0 && last !== undefined && now - last < intervalMs) return;
    // Only rate-limited notices need their time; per-request ones (interval 0) would pile up forever.
    if (intervalMs > 0) this.noticeAt.set(notice.key, now);
    this.deps.notifications
      .send({ title: notice.title, body: notice.body, key: notice.key })
      .catch((error: unknown) => this.log(`notification failed: ${String(error)}`));
  }

  // ---- RPC ------------------------------------------------------------------------------------

  status(): DriveCatStatus {
    const config = this.config;
    const now = this.now();
    const iso = (ms: number | null | undefined) => (ms ? new Date(ms).toISOString() : null);
    const bound = config?.agentId ? config.agentId : ([...this.labelBound][0] ?? null);
    return {
      configured: Boolean(config?.configured),
      paseoReady: this.gateway !== null,
      boundAgentId: bound,
      boundBy: config?.agentId ? "id" : config?.label ? "label" : "none",
      poller: {
        state: this.poller?.state ?? (config?.wakeOnEvents ? "stopped" : "disabled"),
        cursor: this.store.get().cursor,
        lastError: this.poller?.lastError ?? null,
        lastOkAt: iso(this.poller?.lastOkAt),
      },
      wake: {
        pendingEvents: this.policy.pendingEventCount(),
        lastWakeAt: iso(this.delivery.lastWakeAt ?? this.policy.lastWakeAt()),
        wakesLastHour: this.policy.wakesLastHour(now),
        lastSkip: this.delivery.lastSkip,
      },
      mcp: { lastInjectedAt: iso(this.mcpStatus.lastInjectedAt), lastSkip: this.mcpStatus.lastSkip },
      tools: { known: this.catalog.names.size, destructive: [...this.catalog.destructive] },
    };
  }

  async testConnection(bridgeUrl: string, apiKey: string): Promise<{ ok: boolean; message: string }> {
    const base = normalizeBase(bridgeUrl);
    if (!base) return { ok: false, message: "地址格式不对：要 http(s):// 开头，例如 http://nas:9100" };
    if (!apiKey.trim()) return { ok: false, message: "还没填访问密钥（dcb_ 开头）" };
    const client = new BridgeClient({ fetch: this.deps.fetch, endpoints: endpointsFor(base), apiKey: apiKey.trim() });
    try {
      const ping = await client.ping();
      const tiers = Object.entries(ping.key?.tiers ?? {})
        .filter(([, on]) => on === true)
        .map(([tier]) => tier);
      const notes: string[] = [];
      if (!ping.key?.events) notes.push("这把密钥没开 events，事件唤醒不会工作");
      if (ping.missing_capabilities?.length) notes.push(`DriveCat 缺少能力：${ping.missing_capabilities.join("、")}`);
      if (ping.api_version !== undefined && ping.api_version !== 1) notes.push(`桥接接口版本 ${ping.api_version}，本插件按 v1 编写`);
      return {
        ok: true,
        message:
          `连接成功：桥接插件 ${ping.plugin_version ?? "?"}，密钥「${ping.key?.name ?? ping.key?.prefix ?? "?"}」，` +
          `权限：${tiers.length ? tiers.join("、") : "无"}` +
          (notes.length ? `。注意：${notes.join("；")}` : ""),
      };
    } catch (error) {
      return { ok: false, message: describeBridgeError(error) };
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    clearInterval(this.tickTimer);
    if (this.kickTimer) clearTimeout(this.kickTimer);
    this.guard.dispose();
    this.pollerGeneration += 1;
    const poller = this.poller;
    this.poller = null;
    if (poller) await poller.stop();
    await this.store.flush();
  }

  /** Test hook: wait until in-flight delivery settles. */
  async settle(): Promise<void> {
    await this.delivery.kick();
  }
}
