import assert from "node:assert/strict";
import { test } from "node:test";
import { buildDigest, digestMessageId, formatEventTime } from "../server/digest";
import { cooldownKey, parseEventsPage } from "../server/events";
import { MAX_BATCH_EVENTS, WakePolicy } from "../server/wake-policy";
import { WakeTurnTracker } from "../server/wake-turn";
import { makeEvent } from "./fake-bridge";

const S = 1000;
const MIN = 60 * S;
const options = { debounceMs: 15 * S, cooldownMs: 10 * MIN, maxWakesPerHour: 6, aiCooldownFactor: 2 };

function deliver(policy: WakePolicy, now: number) {
  const step = policy.step(now);
  assert.equal(step.type, "ready");
  if (step.type !== "ready") return;
  policy.prepare(buildDigest(step.batch, "drivecat", { timeZone: "UTC" }), now);
  policy.delivered(now);
}

test("only wake events count; debounce is a fixed window from the first one", () => {
  const policy = new WakePolicy(options);
  assert.deepEqual(policy.ingest([makeEvent(1, { wake: false })], false, 0), { kept: 0, suppressed: 0 });
  assert.equal(policy.step(0).type, "idle");

  policy.ingest([makeEvent(2)], false, 0);
  assert.deepEqual(policy.step(10 * S), { type: "wait", until: 15 * S });
  policy.ingest([makeEvent(3, { data: { drive_id: 7 } })], false, 12 * S);
  assert.deepEqual(policy.step(14 * S), { type: "wait", until: 15 * S }, "later events do not push the window");
  const step = policy.step(15 * S);
  assert.equal(step.type, "ready");
  if (step.type === "ready") assert.deepEqual(step.batch.events.map((event) => event.id), [2, 3]);
});

test("busy agent: the due batch keeps absorbing events until it is sent", () => {
  const policy = new WakePolicy(options);
  policy.ingest([makeEvent(1)], false, 0);
  assert.equal(policy.step(20 * S).type, "ready");
  policy.ingest([makeEvent(2, { data: { drive_id: 3 } })], false, 40 * S);
  const step = policy.step(41 * S);
  assert.ok(step.type === "ready" && step.batch.events.length === 2);
});

test("cooldown per kind + rule/drive; ai_related cools twice as long", () => {
  const policy = new WakePolicy(options);
  policy.ingest([makeEvent(1, { data: { sync_rule_id: 5 } })], false, 0);
  deliver(policy, 15 * S);

  const t = 15 * S + 5 * MIN;
  const result = policy.ingest(
    [
      makeEvent(2, { data: { sync_rule_id: 5 } }), // same key, cooling
      makeEvent(3, { data: { sync_rule_id: 6 } }), // other rule
      makeEvent(4, { kind: "drive_auth", data: { sync_rule_id: 5 } }), // other kind
    ],
    false,
    t,
  );
  assert.deepEqual(result, { kept: 2, suppressed: 1 });
  deliver(policy, t + 15 * S);

  // 12 minutes after the first wake: a plain event of key rule 5 passes, an ai_related one does not.
  const later = 15 * S + 12 * MIN;
  assert.deepEqual(policy.ingest([makeEvent(5, { ai_related: true, data: { sync_rule_id: 5 } })], false, later), {
    kept: 0,
    suppressed: 1,
  });
  assert.deepEqual(policy.ingest([makeEvent(6, { data: { sync_rule_id: 5 } })], false, later), { kept: 1, suppressed: 0 });
  // Event 5 cooled while no batch was open: the next batch still reports it.
  const step = policy.step(later + 15 * S);
  assert.ok(step.type === "ready" && step.batch.suppressed === 1);
});

test("cooldown keys", () => {
  assert.equal(cooldownKey({ kind: "sync_run", data: { sync_rule_id: 3, drive_id: 9 } }), "sync_run:sync_rule_id=3");
  assert.equal(cooldownKey({ kind: "drive_auth", data: { drive_id: "d1" } }), "drive_auth:drive_id=d1");
  assert.equal(cooldownKey({ kind: "on_startup", data: null }), "on_startup:");
  // folder-transfer batches carry sync_rule_id: null and no drive_id: each batch cools on its own
  assert.equal(
    cooldownKey({ kind: "after_folder_transfer", data: { batch_id: 7, sync_rule_id: null } }),
    "after_folder_transfer:batch_id=7",
  );
  assert.equal(cooldownKey({ kind: "sync_run", data: { batch_id: 8, sync_rule_id: 3 } }), "sync_run:sync_rule_id=3");
});

test("hourly breaker: at the limit the due batch is reported, not sent", () => {
  const policy = new WakePolicy({ ...options, maxWakesPerHour: 2, cooldownMs: 0 });
  let now = 0;
  for (let i = 1; i <= 2; i += 1) {
    policy.ingest([makeEvent(i)], false, now);
    now += 15 * S;
    deliver(policy, now);
  }
  policy.ingest([makeEvent(3)], false, now);
  now += 15 * S;
  const step = policy.step(now);
  assert.equal(step.type, "breaker");
  assert.equal(policy.dropBatch()?.events[0]?.id, 3);
  assert.equal(policy.step(now).type, "idle");
  // An hour after the first wake the budget is back.
  policy.ingest([makeEvent(4)], false, 61 * MIN);
  assert.equal(policy.step(61 * MIN + 15 * S).type, "ready");
});

test("gap opens a batch (once per cooldown); reset always does", () => {
  const policy = new WakePolicy(options);
  policy.ingest([], true, 0);
  const step = policy.step(15 * S);
  assert.ok(step.type === "ready" && step.batch.gap && step.batch.events.length === 0);
  deliver(policy, 15 * S);
  policy.ingest([], true, 20 * S);
  assert.equal(policy.step(40 * S).type, "idle", "repeated gap inside the cooldown is not a new wake");
  policy.ingest([], true, 25 * S, true);
  const reset = policy.step(40 * S);
  assert.ok(reset.type === "ready" && reset.batch.reset === true && reset.batch.gap);
});

test("reset: a new event reusing an old id is kept; old events stay in the digest without ids", () => {
  const policy = new WakePolicy(options);
  policy.ingest([makeEvent(1, { summary: "同步失败" }), makeEvent(50, { data: { drive_id: 5 } })], false, 0);
  const result = policy.ingest(
    [makeEvent(1, { kind: "drive_auth", summary: "网盘授权过期", data: { drive_id: 9 } })],
    true,
    5 * S,
    true,
  );
  assert.deepEqual(result, { kept: 1, suppressed: 0 });
  const step = policy.step(15 * S);
  assert.ok(step.type === "ready");
  if (step.type !== "ready") return;
  assert.deepEqual(
    step.batch.events.map((event) => [event.id, event.summary, event.stale === true]),
    [[1, "同步失败", true], [50, "事件 50", true], [1, "网盘授权过期", false]],
  );
  const { text } = buildDigest(step.batch, "drivecat", { timeZone: "UTC" });
  assert.match(text, /- （重装前的事件，已无法查询）.*同步失败/);
  assert.match(text, /- #1 .*网盘授权过期/);
  assert.doesNotMatch(text, /#50/);
  // A repeat of the new #1 on the next page is still a duplicate.
  assert.deepEqual(policy.ingest([makeEvent(1, { kind: "drive_auth", data: { drive_id: 9 } })], false, 6 * S), {
    kept: 0,
    suppressed: 0,
  });
});

test("outbox: a failed send retries the same frozen digest; new events wait in a new batch", () => {
  const policy = new WakePolicy(options);
  policy.ingest([makeEvent(1)], false, 0);
  const step = policy.step(15 * S);
  assert.equal(step.type, "ready");
  if (step.type !== "ready") return;
  const outbox = policy.prepare(buildDigest(step.batch, "drivecat"), 15 * S);
  policy.attemptFailed();
  policy.ingest([makeEvent(2, { data: { drive_id: 1 } })], false, 20 * S);
  const again = policy.step(30 * S);
  assert.ok(again.type === "outbox" && again.outbox.messageId === outbox.messageId && again.outbox.attempts === 1);
  policy.delivered(30 * S);
  const next = policy.step(40 * S);
  assert.ok(next.type === "ready" && next.batch.events[0]!.id === 2);
});

test("batch size is capped; the rest is counted", () => {
  const policy = new WakePolicy({ ...options, cooldownMs: 0 });
  policy.ingest(
    Array.from({ length: MAX_BATCH_EVENTS + 5 }, (_, i) => makeEvent(i + 1, { data: { drive_id: i } })),
    false,
    0,
  );
  const step = policy.step(15 * S);
  assert.ok(step.type === "ready" && step.batch.events.length === MAX_BATCH_EVENTS && step.batch.overflow === 5);
  assert.equal(policy.pendingEventCount(), MAX_BATCH_EVENTS + 5);
});

test("state round-trips through a snapshot", () => {
  const policy = new WakePolicy(options);
  policy.ingest([makeEvent(1)], true, 0);
  const restored = new WakePolicy(options, JSON.parse(JSON.stringify(policy.snapshot())));
  assert.deepEqual(restored.step(15 * S), policy.step(15 * S));
});

test("digest: short Chinese text with ids, times, summaries; points to recent_events; no raw data", () => {
  const batch = {
    events: [
      makeEvent(12, { summary: "同步「电影」本轮 3 个文件失败", data: { secret: "do-not-dump", path: "/x" } }),
      makeEvent(13, { kind: "drive_auth", summary: "网盘 A 授权过期", ai_related: true, ai_note: "AI 10 分钟前触发了同步" }),
    ],
    overflow: 0,
    gap: true,
    suppressed: 2,
    openedAt: 0,
  };
  const { text, messageId } = buildDigest(batch, "drivecat", { timeZone: "UTC" });
  assert.equal(messageId, "drivecat-wake-12-13-gap-0");
  assert.match(text, /^\[DriveCat 事件提醒\]/);
  assert.match(text, /#12 12-12 08:00 \[sync_run\] 同步「电影」本轮 3 个文件失败/);
  assert.match(text, /#13 .*\[drive_auth\] 网盘 A 授权过期［AI 相关：AI 10 分钟前触发了同步］/);
  assert.match(text, /有事件丢失，请查日志/);
  assert.match(text, /上次提醒以来另有 2 条同类事件因冷却没有单独提醒/);
  assert.match(text, /recent_events/);
  assert.doesNotMatch(text, /do-not-dump|secret/);
  assert.ok(text.length < 600, `digest is ${text.length} chars`);
});

test("digest: reset line, overflow line, long summaries clipped, stable message ids", () => {
  const events = Array.from({ length: 12 }, (_, i) => makeEvent(i + 1, { summary: "很长".repeat(200) }));
  const batch = { events, overflow: 3, gap: true, reset: true, suppressed: 0, openedAt: 5 };
  const { text } = buildDigest(batch, "dc");
  assert.match(text, /事件记录被重置过/);
  assert.doesNotMatch(text, /有事件丢失，请查日志/);
  assert.match(text, /另有 7 条/);
  assert.match(text, /`dc` 的 recent_events/);
  assert.ok(text.split("\n").every((line) => line.length < 260));
  assert.equal(digestMessageId(batch), "drivecat-wake-1-12-reset-5");
  assert.equal(digestMessageId(batch), digestMessageId(structuredClone(batch)));
  assert.equal(digestMessageId({ events: [], overflow: 0, gap: true, suppressed: 0, openedAt: 77 }), "drivecat-wake-gap-25");
  // Ids restart after a bridge reset or with another DriveCat: the same ids later must not be
  // dropped by the daemon as a duplicate message.
  const again = { events: [makeEvent(1), makeEvent(12)], overflow: 0, gap: false, suppressed: 0, openedAt: 1_797_000_000_000 };
  assert.notEqual(digestMessageId(again), digestMessageId({ ...again, openedAt: again.openedAt + 60_000 }));
  assert.equal(formatEventTime("not a date"), "时间未知");
});

test("events page parsing is lenient and ordered", () => {
  const page = parseEventsPage({
    events: [{ id: 3, name: "after_sync", wake: true }, { nope: 1 }, { id: 2, name: "on_error", kind: "upload" }],
    next_after: 3,
    gap: false,
    reset: true,
    latest_id: 3,
  });
  assert.ok(page);
  assert.deepEqual(page!.events.map((event) => [event.id, event.kind, event.wake]), [
    [2, "upload", false],
    [3, "after_sync", true],
  ]);
  assert.equal(page!.gap, true, "reset implies gap");
  assert.equal(parseEventsPage({ events: [] }), null);
});

test("wake turn tracker: claim, user takeover, end", () => {
  let now = 0;
  const tracker = new WakeTurnTracker(() => now, 30 * S);
  tracker.markSending("a", "m1");
  assert.equal(tracker.isWakeTurn("a"), true, "between send and turn start");
  tracker.turnStarted("a", "t1");
  assert.equal(tracker.isWakeTurn("a"), true);
  assert.equal(tracker.isWakeTurn("b"), false);
  tracker.turnStarted("b", "x");
  assert.equal(tracker.isWakeTurn("a"), true, "other agents do not matter");
  tracker.turnEnded("a", "t1");
  assert.equal(tracker.isWakeTurn("a"), false);

  tracker.markSending("a", "m2");
  tracker.turnStarted("a", "t2");
  tracker.turnStarted("a", "t3"); // the user sent something: a new turn
  assert.equal(tracker.isWakeTurn("a"), false);

  tracker.markSending("a", "m3");
  now += 31 * S;
  assert.equal(tracker.isWakeTurn("a"), false, "stale mark expires");
  tracker.turnStarted("a", "t4");
  assert.equal(tracker.isWakeTurn("a"), false, "a turn long after the send is the user's");

  tracker.markSending("a", "m4");
  tracker.sendFailed("m4");
  assert.equal(tracker.isWakeTurn("a"), false);
});
