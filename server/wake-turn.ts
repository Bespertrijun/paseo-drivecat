/**
 * Knows which turn the plugin started. The plugin only sends to an idle agent and marks the send
 * before it goes out; the first `agent.turn.before` of that agent within `claimWindowMs` is the
 * wake turn. Any later turn of the agent (the user typed, interrupting or after it) ends it, as
 * does the wake turn's own `agent.turn.after`.
 */
export class WakeTurnTracker {
  private pending: { agentId: string; messageId: string; at: number } | null = null;
  private active: { agentId: string; turnId: string | null; messageId: string } | null = null;

  constructor(
    private readonly now: () => number = Date.now,
    private readonly claimWindowMs = 30_000,
  ) {}

  /** Call right before `send`; the turn may start before `send` resolves. */
  markSending(agentId: string, messageId: string): void {
    this.pending = { agentId, messageId, at: this.now() };
  }

  sendFailed(messageId: string): void {
    if (this.pending?.messageId === messageId) this.pending = null;
  }

  turnStarted(agentId: string, turnId: string | null): void {
    const pending = this.pending;
    if (pending && pending.agentId === agentId) {
      this.pending = null;
      if (this.now() - pending.at <= this.claimWindowMs) {
        this.active = { agentId, turnId, messageId: pending.messageId };
        return;
      }
    }
    if (this.active?.agentId === agentId && (this.active.turnId === null || this.active.turnId !== turnId)) {
      this.active = null;
    }
  }

  turnEnded(agentId: string, turnId: string | null): void {
    const active = this.active;
    if (!active || active.agentId !== agentId) return;
    if (active.turnId === null || turnId === null || active.turnId === turnId) this.active = null;
  }

  /** The agent's current turn is the plugin's (also between send and turn start). */
  isWakeTurn(agentId: string): boolean {
    if (this.active?.agentId === agentId) return true;
    const pending = this.pending;
    return pending !== null && pending.agentId === agentId && this.now() - pending.at <= this.claimWindowMs;
  }

  activeMessageId(agentId: string): string | null {
    return this.active?.agentId === agentId ? this.active.messageId : null;
  }

  reset(): void {
    this.pending = null;
    this.active = null;
  }
}
