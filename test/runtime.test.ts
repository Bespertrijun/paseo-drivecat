import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { after, afterEach, before, test } from "node:test";
import { DriveCatRuntime } from "../server/runtime";
import { FakeBridge, makeEvent } from "./fake-bridge";
import { FakeGateway, flush, makeAgent, tempDir } from "./fake-gateway";

let bridge: FakeBridge;
before(async () => {
  bridge = new FakeBridge({ maxWaitMs: 100 });
  await bridge.start();
});
after(async () => bridge.stop());

async function until(check: () => boolean, ms = 3000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("condition not reached");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const live = new Set<DriveCatRuntime>();
afterEach(async () => {
  // A failed assertion must not leave a poller running (it would keep the test process alive).
  await Promise.all([...live].map((runtime) => runtime.dispose()));
  live.clear();
});

/** True once a request after `since` matches. */
function requested(since: number, check: (request: FakeBridge["requests"][number]) => boolean): () => boolean {
  return () => bridge.requests.slice(since).some(check);
}

function makeRuntime(gateway: FakeGateway, dataDir = tempDir("pdc-rt-")) {
  const notifications: Array<{ title: string; body: string }> = [];
  const runtime = new DriveCatRuntime({
    notifications: { send: async (input) => void notifications.push(input) },
    dataDir,
    fetch: (input, init) => fetch(input, init),
    log: () => {},
    timeZone: "UTC",
    tickMs: 20,
    pollerOptions: { waitSeconds: 1, minCycleMs: 10, baseBackoffMs: 10, maxBackoffMs: 50, authBackoffMs: 50 },
    gatewayFor: () => gateway,
  });
  live.add(runtime);
  return { runtime, notifications, dataDir };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const paseo = {} as any;

test("end to end: event -> debounce -> idle gate -> wake -> wake-turn permissions", async () => {
  bridge.events = [];
  bridge.push(makeEvent(1, { wake: true }));
  const gateway = new FakeGateway();
  gateway.add(makeAgent("bound", { labels: { drivecat: "assistant" } }));
  const { runtime, dataDir } = makeRuntime(gateway);
  const since = bridge.requests.length;
  runtime.capture(paseo);
  runtime.applyValues({ bridgeUrl: bridge.origin, apiKey: bridge.key, debounceSeconds: 0 });

  // Subscribed from now: event 1 is history.
  await until(requested(since, (request) => request.path.endsWith("/events") && request.query.after === "1"));
  assert.equal(gateway.sent.length, 0);

  bridge.push(makeEvent(2, { summary: "同步「电影」失败" }), makeEvent(3, { wake: false }));
  await until(() => gateway.sent.length === 1);
  assert.equal(gateway.sent[0]!.agentId, "bound", "found through the label fallback");
  assert.match(gateway.sent[0]!.messageId, /^drivecat-wake-2-2-/);
  assert.match(gateway.sent[0]!.text, /同步「电影」失败/);

  // The wake turn starts: DriveCat tools are allowed, confirm_action is refused.
  runtime.turnBefore("bound", "turn-1");
  runtime.permissionBefore("bound", { id: "p1", provider: "claude", name: "mcp__drivecat__list_dir", kind: "tool" });
  runtime.permissionBefore("bound", { id: "p2", provider: "claude", name: "mcp__drivecat__confirm_action", kind: "tool" });
  await flush();
  assert.deepEqual(
    gateway.responses.map((entry) => [entry.requestId, entry.response.behavior]),
    [
      ["p1", "allow"],
      ["p2", "deny"],
    ],
  );
  runtime.turnAfter("bound", "turn-1");

  // A turn the user started: confirm_action is left to the user.
  runtime.turnBefore("bound", "turn-2");
  runtime.permissionBefore("bound", { id: "p3", provider: "claude", name: "mcp__drivecat__confirm_action", kind: "tool" });
  await flush();
  assert.equal(gateway.responses.length, 2);

  const status = runtime.status();
  assert.equal(status.boundAgentId, "bound");
  assert.equal(status.poller.state, "running");
  assert.equal(status.wake.wakesLastHour, 1);
  assert.ok(status.tools.destructive.includes("confirm_action"));

  await runtime.dispose();
  const stateFile = path.join(dataDir, "state.json");
  const saved = JSON.parse(readFileSync(stateFile, "utf8"));
  assert.equal(saved.cursor, 3);
  assert.equal(saved.base, bridge.base);
  assert.equal(statSync(stateFile).mode & 0o777, 0o600);
});

test("settings change reloads the bound agent once it is idle", async () => {
  const gateway = new FakeGateway();
  gateway.add(makeAgent("a1", { status: "running", activeTurn: { turnId: "t", startedAt: null } }));
  const { runtime } = makeRuntime(gateway);
  runtime.capture(paseo);
  runtime.applyValues({ bridgeUrl: bridge.origin, apiKey: bridge.key, agentId: "a1", wakeOnEvents: false });
  await flush();
  assert.deepEqual(gateway.reloads, [], "first load is not a change");

  runtime.applyValues({ bridgeUrl: bridge.origin, apiKey: bridge.key, agentId: "a1", wakeOnEvents: false, mcpServerName: "dc2" });
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.deepEqual(gateway.reloads, [], "busy: not interrupted");

  gateway.update("a1", { status: "idle", activeTurn: null });
  runtime.turnAfter("a1", "t");
  await until(() => gateway.reloads.length === 1);
  assert.deepEqual(gateway.reloads, ["a1"]);

  // Throttle-only changes do not reload.
  runtime.applyValues({ bridgeUrl: bridge.origin, apiKey: bridge.key, agentId: "a1", wakeOnEvents: false, mcpServerName: "dc2", debounceSeconds: 30 });
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(gateway.reloads.length, 1);
  await runtime.dispose();
});

test("switching from an agent id to a label reloads both the old and the newly bound agent", async () => {
  const gateway = new FakeGateway();
  gateway.add(makeAgent("a"));
  gateway.add(makeAgent("b", { labels: { drivecat: "assistant" } }));
  const { runtime } = makeRuntime(gateway);
  runtime.capture(paseo);
  runtime.applyValues({ bridgeUrl: bridge.origin, apiKey: bridge.key, agentId: "a", wakeOnEvents: false });
  await flush();
  runtime.applyValues({
    bridgeUrl: bridge.origin,
    apiKey: bridge.key,
    agentId: "",
    agentLabel: "drivecat=assistant",
    wakeOnEvents: false,
  });
  await until(() => gateway.reloads.length === 2);
  assert.deepEqual([...gateway.reloads].sort(), ["a", "b"]);
  await runtime.dispose();
});

test("bad key: poller backs off and the user is told once", async () => {
  const gateway = new FakeGateway();
  const { runtime, notifications } = makeRuntime(gateway);
  runtime.applyValues({ bridgeUrl: bridge.base, apiKey: "dcb_wrong" });
  await until(() => notifications.length >= 1);
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(notifications.filter((notice) => /拉取事件失败/.test(notice.title)).length, 1);
  assert.match(notifications[0]!.body, /401/);
  assert.equal(runtime.status().poller.state, "auth_error");
  await runtime.dispose();
});

test("test connection reports key, tiers and the events flag", async () => {
  const { runtime } = makeRuntime(new FakeGateway());
  const ok = await runtime.testConnection(bridge.origin, bridge.key);
  assert.equal(ok.ok, true);
  assert.match(ok.message, /连接成功.*paseo.*read、organize、control/);
  bridge.eventsEnabled = false;
  assert.match((await runtime.testConnection(`${bridge.base}/mcp`, bridge.key)).message, /没开 events/);
  bridge.eventsEnabled = true;
  assert.match((await runtime.testConnection(bridge.origin, "dcb_bad")).message, /401/);
  assert.match((await runtime.testConnection("nas", bridge.key)).message, /地址格式不对/);
  assert.match((await runtime.testConnection("http://127.0.0.1:1", bridge.key)).message, /连不上/);
  await runtime.dispose();
});

test("events survive a plugin restart: undelivered batch is persisted", async () => {
  bridge.events = [];
  bridge.push(makeEvent(1));
  const gateway = new FakeGateway();
  gateway.add(makeAgent("a1", { status: "running", activeTurn: { turnId: "t", startedAt: null } }));
  const first = makeRuntime(gateway);
  const since = bridge.requests.length;
  first.runtime.capture(paseo);
  first.runtime.applyValues({ bridgeUrl: bridge.origin, apiKey: bridge.key, agentId: "a1", debounceSeconds: 0 });
  await until(requested(since, (request) => request.query.after === "1"));
  bridge.push(makeEvent(2));
  await until(() => first.runtime.status().wake.pendingEvents === 1);
  await first.runtime.dispose();

  gateway.update("a1", { status: "idle", activeTurn: null });
  const second = makeRuntime(gateway, first.dataDir);
  second.runtime.capture(paseo);
  second.runtime.applyValues({ bridgeUrl: bridge.origin, apiKey: bridge.key, agentId: "a1", debounceSeconds: 0 });
  await until(() => gateway.sent.length === 1);
  assert.match(gateway.sent[0]!.messageId, /^drivecat-wake-2-2-/);
  await second.runtime.dispose();
});
