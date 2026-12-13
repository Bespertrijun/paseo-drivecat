import assert from "node:assert/strict";
import { test } from "node:test";
import { parseSettings } from "../shared/settings";
import { toRuntimeConfig } from "../server/config";
import { Delivery, RETRY_MS } from "../server/delivery";
import { deliverability, paseoGateway, type AgentGateway, type PaseoApiLike } from "../server/gateway";
import { WakePolicy } from "../server/wake-policy";
import { WakeTurnTracker } from "../server/wake-turn";
import { makeEvent } from "./fake-bridge";
import { FakeGateway, makeAgent } from "./fake-gateway";

const S = 1000;

function setup(
  options: { maxWakesPerHour?: number; gateway?: AgentGateway | null; target?: () => string; debounceMs?: number } = {},
) {
  let now = 0;
  const config = toRuntimeConfig(parseSettings({ agentId: "bound", maxWakesPerHour: options.maxWakesPerHour ?? 6 }));
  const policy = new WakePolicy({ debounceMs: options.debounceMs ?? 15 * S, cooldownMs: 10 * 60 * S, maxWakesPerHour: config.maxWakesPerHour, aiCooldownFactor: 2 });
  const tracker = new WakeTurnTracker(() => now);
  const fake = new FakeGateway();
  fake.add(makeAgent("bound"));
  const gateway = options.gateway === undefined ? fake : options.gateway;
  const notices: Array<{ title: string; body: string }> = [];
  let persisted = 0;
  const delivery = new Delivery({
    policy,
    tracker,
    config: () => config,
    gateway: () => gateway,
    resolveTarget: (gw) => gw.get(options.target?.() ?? "bound"),
    notify: (notice) => void notices.push(notice),
    persist: () => void (persisted += 1),
    now: () => now,
    log: () => {},
    timeZone: "UTC",
  });
  return {
    policy,
    tracker,
    fake,
    delivery,
    notices,
    persisted: () => persisted,
    at: (ms: number) => void (now = ms),
  };
}

test("idle gate: idle / closed pass; running, active turn, pending permission, archived, error wait", () => {
  assert.deepEqual(deliverability(makeAgent("a")), { ok: true });
  assert.deepEqual(deliverability(makeAgent("a", { status: "closed" })), { ok: true });
  assert.equal(deliverability(makeAgent("a", { status: "running" })).ok, false);
  assert.equal(deliverability(makeAgent("a", { activeTurn: { turnId: "t", startedAt: null } })).ok, false);
  assert.equal(deliverability(makeAgent("a", { pendingPermissions: [{ id: "p" }] })).ok, false);
  assert.equal(deliverability(makeAgent("a", { archivedAt: "2026-12-12" })).ok, false);
  assert.equal(deliverability(makeAgent("a", { status: "error" })).ok, false);
  assert.equal(deliverability(makeAgent("a", { status: "initializing" })).ok, false);
});

test("wake messages steer instead of interrupting a turn that started after the idle check", async () => {
  const sends: Array<{ id: string; text: string; options: unknown }> = [];
  const paseo = {
    agents: { ref: (id: string) => ({ send: async (text: string, options: unknown) => void sends.push({ id, text, options }) }) },
  } as unknown as PaseoApiLike;
  await paseoGateway(paseo).send("bound", "digest", "drivecat-wake-1-1-0");
  assert.deepEqual(sends, [
    { id: "bound", text: "digest", options: { messageId: "drivecat-wake-1-1-0", activeTurnBehavior: "steer" } },
  ]);
});

test("sends once the debounce window passed and the agent is idle", async () => {
  const { policy, fake, delivery, at, tracker } = setup();
  policy.ingest([makeEvent(1)], false, 0);
  at(5 * S);
  await delivery.kick();
  assert.equal(fake.sent.length, 0, "still debouncing");
  assert.equal(delivery.nextKickIn(5 * S), 10 * S);
  at(15 * S);
  await delivery.kick();
  assert.equal(fake.sent.length, 1);
  assert.equal(fake.sent[0]!.messageId, "drivecat-wake-1-1-0");
  assert.match(fake.sent[0]!.text, /^\[DriveCat 事件提醒\]/);
  assert.equal(tracker.isWakeTurn("bound"), true, "marked as the plugin's turn");
  assert.equal(policy.hasPending(), false);
  assert.equal(delivery.nextKickIn(16 * S), null);
});

test("zero debounce sends at once; a busy agent is polled every RETRY_MS, not in a tight loop", async () => {
  const { policy, fake, delivery, at } = setup({ debounceMs: 0 });
  at(1000);
  policy.ingest([makeEvent(1)], false, 1000);
  assert.equal(delivery.nextKickIn(1000), 0, "due now: no 15 s floor");
  await delivery.kick();
  assert.equal(fake.sent.length, 1);
  fake.update("bound", { status: "running" });
  policy.ingest([makeEvent(2, { data: { drive_id: 2 } })], false, 2000);
  at(2000);
  assert.equal(delivery.nextKickIn(2000), 0);
  await delivery.kick();
  assert.equal(fake.sent.length, 1, "busy: waits");
  assert.equal(delivery.nextKickIn(2000), RETRY_MS, "after a blocked run: retry later");
});

test("busy agent: nothing is sent, events keep merging, sent when idle", async () => {
  const { policy, fake, delivery, at } = setup();
  fake.update("bound", { status: "running", activeTurn: { turnId: "u1", startedAt: null } });
  policy.ingest([makeEvent(1)], false, 0);
  at(20 * S);
  await delivery.kick();
  assert.equal(fake.sent.length, 0);
  assert.equal(delivery.lastSkip, "Agent 正在工作");
  policy.ingest([makeEvent(2, { data: { drive_id: 2 } })], false, 25 * S);

  fake.update("bound", { status: "idle", activeTurn: null, pendingPermissions: [{ id: "p" }] });
  at(30 * S);
  await delivery.kick();
  assert.equal(fake.sent.length, 0, "a pending permission also blocks");

  fake.update("bound", { pendingPermissions: [] });
  at(35 * S);
  await delivery.kick();
  assert.equal(fake.sent.length, 1);
  assert.equal(fake.sent[0]!.messageId, "drivecat-wake-1-2-0");
  assert.match(fake.sent[0]!.text, /#1 .*\n- #2 /);
});

test("send failure: same messageId on retry (daemon dedups), backoff between attempts", async () => {
  const { policy, fake, delivery, at, tracker } = setup();
  fake.failSends = 1;
  policy.ingest([makeEvent(7)], false, 0);
  at(15 * S);
  await delivery.kick();
  assert.equal(fake.sent.length, 0);
  assert.equal(tracker.isWakeTurn("bound"), false, "the failed send does not leave a wake mark");
  policy.ingest([makeEvent(8, { data: { drive_id: 8 } })], false, 16 * S);
  at(20 * S);
  await delivery.kick();
  assert.equal(fake.sent.length, 0, "waits for the retry backoff");
  at(60 * S);
  await delivery.kick();
  assert.equal(fake.sent.length, 1);
  assert.equal(fake.sent[0]!.messageId, "drivecat-wake-7-7-0", "the frozen digest, not a merged one");
  at(80 * S);
  await delivery.kick();
  assert.equal(fake.sent.length, 2);
  assert.match(fake.sent[1]!.messageId, /^drivecat-wake-8-8-/);
});

test("giving up on a digest after 8 failed sends keeps the events that arrived meanwhile", async () => {
  const { policy, fake, delivery, at, notices } = setup();
  fake.failSends = 8;
  policy.ingest([makeEvent(7)], false, 0);
  let t = 15 * S;
  at(t);
  await delivery.kick();
  policy.ingest([makeEvent(8, { data: { drive_id: 8 } })], false, t + S);
  for (let attempt = 2; attempt <= 8; attempt += 1) {
    at((t += 10 * 60 * S));
    await delivery.kick();
  }
  assert.equal(fake.sent.length, 0);
  assert.equal(notices.filter((n) => /连续 8 次发送失败/.test(n.body)).length, 1);
  assert.equal(policy.hasPending(), true, "event 8 is still waiting");
  at((t += 10 * 60 * S));
  await delivery.kick();
  assert.equal(fake.sent.length, 1);
  assert.match(fake.sent[0]!.messageId, /^drivecat-wake-8-8-/);
  assert.equal(policy.hasPending(), false);
});

test("a retry stays with the agent the first attempt went to, even if the binding now resolves to another", async () => {
  let current = "A";
  const { policy, fake, delivery, at } = setup({ target: () => current });
  fake.add(makeAgent("A"));
  fake.add(makeAgent("B"));
  fake.lostReplies = 1;
  policy.ingest([makeEvent(7)], false, 0);
  at(15 * S);
  await delivery.kick();
  assert.deepEqual(fake.sent.map((s) => s.agentId), ["A"], "A got it, the reply was lost");
  current = "B";
  at(60 * S);
  await delivery.kick();
  assert.deepEqual(fake.sent.map((s) => s.agentId), ["A"], "the retry went to A again (deduplicated there)");
  assert.equal(policy.hasPending(), false);
});

test("a retry picks a new agent when the pinned one was archived", async () => {
  let current = "A";
  const { policy, fake, delivery, at } = setup({ target: () => current });
  fake.add(makeAgent("A"));
  fake.add(makeAgent("B"));
  fake.failSends = 1;
  policy.ingest([makeEvent(7)], false, 0);
  at(15 * S);
  await delivery.kick();
  fake.update("A", { archivedAt: "2026-12-12" });
  current = "B";
  at(60 * S);
  await delivery.kick();
  assert.deepEqual(fake.sent.map((s) => s.agentId), ["B"]);
});

test("breaker: over the hourly limit the user gets a notification instead", async () => {
  const { policy, fake, delivery, at, notices } = setup({ maxWakesPerHour: 1 });
  policy.ingest([makeEvent(1)], false, 0);
  at(15 * S);
  await delivery.kick();
  assert.equal(fake.sent.length, 1);
  policy.ingest([makeEvent(2, { data: { drive_id: 9 }, summary: "网盘 B 失败" })], false, 20 * S);
  at(40 * S);
  await delivery.kick();
  assert.equal(fake.sent.length, 1);
  assert.equal(notices.length, 1);
  assert.match(notices[0]!.title, /上限/);
  assert.match(notices[0]!.body, /网盘 B 失败/);
  assert.equal(policy.hasPending(), false);
});

test("no Paseo handle yet / no bound agent: waits, then tells the user after 30 minutes", async () => {
  const noPaseo = setup({ gateway: null });
  noPaseo.policy.ingest([makeEvent(1)], false, 0);
  noPaseo.at(15 * S);
  await noPaseo.delivery.kick();
  assert.match(noPaseo.delivery.lastSkip ?? "", /Paseo 接口/);
  assert.equal(noPaseo.notices.length, 0);
  noPaseo.at(15 * S + 31 * 60 * S);
  await noPaseo.delivery.kick();
  assert.equal(noPaseo.notices.length, 1);
  assert.ok(noPaseo.policy.hasPending(), "kept until it can be delivered");

  const missing = setup();
  missing.fake.agents.clear();
  missing.policy.ingest([makeEvent(1)], false, 0);
  missing.at(15 * S);
  await missing.delivery.kick();
  assert.match(missing.delivery.lastSkip ?? "", /找不到绑定的 Agent/);
});

test("concurrent kicks run one delivery at a time", async () => {
  const { policy, fake, delivery, at } = setup();
  policy.ingest([makeEvent(1)], false, 0);
  at(15 * S);
  await Promise.all([delivery.kick(), delivery.kick(), delivery.kick()]);
  assert.equal(fake.sent.length, 1);
});
