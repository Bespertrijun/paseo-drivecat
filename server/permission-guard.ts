import type { RuntimeConfig } from "./config";
import type { Notice } from "./delivery";
import type { AgentGateway, PermissionResponse } from "./gateway";
import {
  classifyPermission,
  decidePermission,
  denyMessage,
  type PermissionAction,
  type PermissionClass,
  type PermissionRequestLike,
} from "./permissions";
import type { ToolCatalog } from "./tools";
import type { WakeTurnTracker } from "./wake-turn";

export interface GuardDeps {
  config(): RuntimeConfig | null;
  catalog(): ToolCatalog;
  tracker: WakeTurnTracker;
  isBound(agentId: string): boolean;
  gateway(): AgentGateway | null;
  notify(notice: Notice, intervalMs: number): void;
  log(message: string): void;
  setTimer(callback: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
}

/**
 * Answers the bound agent's permission prompts (D3). Decides synchronously, answers off the hook
 * so the hook returns at once. Never changes the agent's mode.
 */
export class PermissionGuard {
  private readonly timers = new Map<string, { agentId: string; handle: unknown }>();

  constructor(private readonly deps: GuardDeps) {}

  handle(agentId: string, request: PermissionRequestLike): { action: PermissionAction; classification: PermissionClass } {
    const config = this.deps.config();
    if (!config) return { action: "ignore", classification: { kind: "other" } };
    const classification = classifyPermission(request, config.mcpServerName, this.deps.catalog());
    const action = decidePermission({
      bound: this.deps.isBound(agentId),
      enabled: config.permissionFallback,
      wakeTurn: this.deps.tracker.isWakeTurn(agentId),
      classification,
    });
    switch (action) {
      case "allow":
        this.respond(agentId, request.id, { behavior: "allow" }, "allow");
        break;
      case "deny_now":
        this.respond(
          agentId,
          request.id,
          { behavior: "deny", message: denyMessage(classification, config.unattendedDenySeconds) },
          "deny",
        );
        this.deps.notify(
          {
            title: "DriveCat：已拒绝无人值守回合里的高风险操作",
            body: `自动唤醒的回合请求了${"tool" in classification ? ` ${classification.tool}` : "无法识别的 DriveCat 操作"}，已拒绝，等你回来确认。`,
            key: `drivecat-deny-${request.id}`,
          },
          0,
        );
        break;
      case "deny_after_timeout":
        this.armTimeout(agentId, request, config.unattendedDenySeconds);
        break;
      case "ignore":
        break;
    }
    return { action, classification };
  }

  /** The prompt was answered (by anyone): forget its timer. */
  resolved(requestId: string): void {
    const entry = this.timers.get(requestId);
    if (!entry) return;
    this.deps.clearTimer(entry.handle);
    this.timers.delete(requestId);
  }

  pendingTimers(): number {
    return this.timers.size;
  }

  dispose(): void {
    for (const entry of this.timers.values()) this.deps.clearTimer(entry.handle);
    this.timers.clear();
  }

  private armTimeout(agentId: string, request: PermissionRequestLike, seconds: number): void {
    this.resolved(request.id);
    const handle = this.deps.setTimer(() => {
      this.timers.delete(request.id);
      void this.expire(agentId, request, seconds);
    }, seconds * 1000);
    this.timers.set(request.id, { agentId, handle });
  }

  private async expire(agentId: string, request: PermissionRequestLike, seconds: number): Promise<void> {
    const gateway = this.deps.gateway();
    if (!gateway) return;
    try {
      const agent = await gateway.get(agentId);
      if (!agent?.pendingPermissions.some((pending) => pending.id === request.id)) return;
      await gateway.respond(agentId, request.id, {
        behavior: "deny",
        message: denyMessage({ kind: "other" }, seconds),
      });
      this.deps.log(`denied unattended permission ${request.name} (${request.id}) after ${seconds}s`);
      this.deps.notify(
        {
          title: "DriveCat：无人值守回合的权限请求已超时拒绝",
          body: `自动唤醒的回合请求「${request.title || request.name}」，${Math.round(seconds / 60)} 分钟无人处理，已拒绝。`,
          key: `drivecat-timeout-${request.id}`,
        },
        0,
      );
    } catch (error) {
      this.deps.log(`timeout deny failed for ${request.id}: ${String(error)}`);
    }
  }

  private respond(agentId: string, requestId: string, response: PermissionResponse, label: string): void {
    const gateway = this.deps.gateway();
    if (!gateway) return;
    void gateway.respond(agentId, requestId, response).then(
      () => this.deps.log(`${label} permission ${requestId}`),
      (error: unknown) => this.deps.log(`${label} permission ${requestId} failed: ${String(error)}`),
    );
  }
}
