import { buildDigest } from "./digest";
import { deliverability, type AgentGateway, type AgentSnapshotLike } from "./gateway";
import type { RuntimeConfig } from "./config";
import type { WakePolicy } from "./wake-policy";
import type { WakeTurnTracker } from "./wake-turn";

export interface Notice {
  title: string;
  body: string;
  key: string;
}

export interface DeliveryDeps {
  policy: WakePolicy;
  tracker: WakeTurnTracker;
  config(): RuntimeConfig | null;
  gateway(): AgentGateway | null;
  /** The bound agent's current snapshot, or null when there is none. */
  resolveTarget(gateway: AgentGateway): Promise<AgentSnapshotLike | null>;
  /** Sends a user notification at most once per `intervalMs` for `notice.key`. */
  notify(notice: Notice, intervalMs: number): void;
  persist(): void;
  now(): number;
  log(message: string): void;
  timeZone?: string;
}

/** How often a pending batch is retried while the agent is busy or unreachable. */
export const RETRY_MS = 15_000;
const MAX_SEND_ATTEMPTS = 8;
const STUCK_NOTICE_MS = 30 * 60_000;
const HOUR = 60 * 60_000;

/** Which setting the bound agent comes from: an agent id or a label. */
export function bindingKey(config: RuntimeConfig): string {
  return config.agentId ? `id:${config.agentId}` : `label:${config.agentLabel}`;
}

/**
 * Moves due batches to the bound agent through the idle gate. One run at a time; a kick during
 * a run makes it run once more.
 */
export class Delivery {
  lastSkip: string | null = null;
  lastWakeAt: number | null = null;
  private running: Promise<void> | null = null;
  private again = false;
  private retryAt = 0;
  private waitingSince: number | null = null;
  /** The last run could not send (busy agent, no Paseo handle, ...): poll again after RETRY_MS, not at once. */
  private blocked = false;

  constructor(private readonly deps: DeliveryDeps) {}

  kick(): Promise<void> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      try {
        do {
          this.again = false;
          await this.runOnce();
        } while (this.again);
      } catch (error) {
        this.blocked = true;
        this.deps.log(`delivery error: ${String(error)}`);
      } finally {
        this.running = null;
      }
    })();
    return this.running;
  }

  /** Delay until the next useful kick, or null when nothing is pending. */
  nextKickIn(now: number): number | null {
    const step = this.deps.policy.step(now);
    if (step.type === "idle") return null;
    if (step.type === "wait") return Math.max(0, step.until - now);
    if (this.retryAt > now) return this.retryAt - now;
    return this.blocked ? RETRY_MS : 0;
  }

  private skip(reason: string): void {
    this.blocked = true;
    this.lastSkip = reason;
    const now = this.deps.now();
    this.waitingSince ??= now;
    if (now - this.waitingSince >= STUCK_NOTICE_MS) {
      this.deps.notify(
        {
          title: "DriveCat：事件没能发给 Agent",
          body: `有 ${this.deps.policy.pendingEventCount()} 条事件等了 30 分钟以上：${reason}。`,
          key: "drivecat-stuck",
        },
        HOUR,
      );
    }
  }

  async runOnce(): Promise<void> {
    const { policy, tracker } = this.deps;
    const config = this.deps.config();
    const now = this.deps.now();
    const step = policy.step(now);
    this.blocked = false;
    if (step.type === "idle") {
      this.waitingSince = null;
      return;
    }
    if (step.type === "wait") return;
    if (!config) {
      this.blocked = true;
      return;
    }

    if (step.type === "breaker") {
      const batch = policy.dropBatch();
      this.deps.persist();
      const count = batch ? batch.events.length + batch.overflow : 0;
      const first = batch?.events[0]?.summary;
      this.lastSkip = `一小时内已唤醒 ${step.wakesLastHour} 次，达到上限`;
      this.deps.log(`breaker: dropped batch of ${count} event(s)`);
      this.deps.notify(
        {
          title: "DriveCat：唤醒次数已达上限",
          body:
            `过去一小时已唤醒 Agent ${step.wakesLastHour} 次（上限 ${config.maxWakesPerHour}），` +
            `这批 ${count} 条事件没有发给 Agent${first ? `，例如：${first}` : ""}${batch?.gap ? "；另有事件丢失" : ""}。请到 DriveCat 查看。`,
          key: "drivecat-breaker",
        },
        15 * 60_000,
      );
      return;
    }

    if (now < this.retryAt) return;
    const gateway = this.deps.gateway();
    if (!gateway) {
      this.skip("插件还没拿到 Paseo 接口（任意 Agent 有动静或打开本插件设置页后就会恢复）");
      return;
    }

    const binding = bindingKey(config);
    const pinned = step.type === "outbox" && step.outbox.binding === binding ? step.outbox.targetId : undefined;
    let target: AgentSnapshotLike | null;
    try {
      // A retry goes to the agent the first attempt went to (it may have received it already);
      // only when that agent is gone does the binding pick another one.
      target = pinned ? await gateway.get(pinned) : null;
      if (!target || target.archivedAt) target = await this.deps.resolveTarget(gateway);
    } catch (error) {
      this.skip(`查询绑定的 Agent 失败：${String(error)}`);
      return;
    }
    if (!target) {
      this.skip("找不到绑定的 Agent（检查设置里的 Agent ID / 标签）");
      return;
    }
    const gate = deliverability(target);
    if (!gate.ok) {
      this.skip(gate.detail);
      return;
    }

    const outbox =
      step.type === "outbox"
        ? step.outbox
        : policy.prepare(buildDigest(step.batch, config.mcpServerName, { timeZone: this.deps.timeZone }), now);
    policy.pinTarget(target.id, binding);
    this.deps.persist();

    tracker.markSending(target.id, outbox.messageId);
    try {
      await gateway.send(target.id, outbox.text, outbox.messageId);
    } catch (error) {
      tracker.sendFailed(outbox.messageId);
      policy.attemptFailed();
      const attempts = outbox.attempts;
      this.retryAt = this.deps.now() + Math.min(5 * 60_000, RETRY_MS * 2 ** Math.min(attempts, 10));
      this.skip(`发送失败：${String(error)}`);
      this.deps.log(`wake send failed (attempt ${attempts}): ${String(error)}`);
      if (attempts >= MAX_SEND_ATTEMPTS) {
        policy.dropOutbox();
        this.deps.notify(
          { title: "DriveCat：唤醒消息发不出去", body: `连续 ${attempts} 次发送失败，已放弃这批事件：${String(error)}`, key: "drivecat-send-failed" },
          HOUR,
        );
      }
      this.deps.persist();
      return;
    }
    const sentAt = this.deps.now();
    policy.delivered(sentAt);
    this.deps.persist();
    this.retryAt = 0;
    this.lastSkip = null;
    this.waitingSince = null;
    this.lastWakeAt = sentAt;
    this.deps.log(`woke agent ${target.id} with ${outbox.messageId}`);
  }
}
