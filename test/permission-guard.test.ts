import assert from "node:assert/strict";
import { test } from "node:test";
import { parseSettings } from "../shared/settings";
import { toRuntimeConfig } from "../server/config";
import { paseoGateway, type AgentGateway, type PaseoApiLike } from "../server/gateway";
import { PermissionGuard } from "../server/permission-guard";
import type { PermissionRequestLike } from "../server/permissions";
import { DriveCatRuntime } from "../server/runtime";
import { FALLBACK_CATALOG } from "../server/tools";
import { WakeTurnTracker } from "../server/wake-turn";
import { FakeBridge, makeEvent } from "./fake-bridge";
import { FakeGateway, flush, makeAgent, tempDir } from "./fake-gateway";

const req = (overrides: Partial<PermissionRequestLike>): PermissionRequestLike => ({
  id: "p1",
  provider: "claude",
  name: "Bash",
  kind: "tool",
  ...overrides,
});

// One request of each class, in each provider's real shape.
const SAFE = [
  req({ id: "s-claude", name: "mcp__drivecat__list_dir" }),
  req({ id: "s-opencode", provider: "opencode", name: "drivecat_trigger_sync" }),
  req({
    id: "s-codex",
    provider: "codex",
    name: "CodexMcpElicitation",
    title: "MCP approval: drivecat",
    description: 'Allow drivecat to run tool "query_logs"?',
    metadata: { serverName: "drivecat" },
  }),
];
const DESTRUCTIVE = [
  req({ id: "d-claude", name: "mcp__drivecat__confirm_action" }),
  req({ id: "d-opencode", provider: "opencode", name: "drivecat_confirm_action" }),
  req({
    id: "d-codex",
    provider: "codex",
    name: "CodexMcpElicitation",
    title: "MCP approval: drivecat",
    description: 'Allow drivecat to run tool "confirm_action"?',
    metadata: { serverName: "drivecat" },
  }),
];
const UNKNOWN = req({ id: "u-claude", name: "mcp__drivecat__brand_new_tool" });
const OTHER = [
  req({ id: "o-bash", name: "Bash" }),
  req({ id: "o-codex", provider: "codex", name: "CodexBash" }),
  req({ id: "o-opencode", provider: "opencode", name: "edit" }),
];

interface FakeTimer {
  callback: () => void;
  ms: number;
  cleared: boolean;
}

function setup(options: { settings?: Record<string, unknown>; gateway?: AgentGateway } = {}) {
  const fake = new FakeGateway();
  fake.add(makeAgent("bound"));
  const gateway = options.gateway ?? fake;
  const tracker = new WakeTurnTracker();
  const notices: string[] = [];
  const timers: FakeTimer[] = [];
  const config = toRuntimeConfig(parseSettings({ agentId: "bound", unattendedDenySeconds: 300, ...options.settings }));
  const guard = new PermissionGuard({
    config: () => config,
    catalog: () => FALLBACK_CATALOG,
    tracker,
    isBound: (id) => id === "bound",
    gateway: () => gateway,
    notify: (notice) => void notices.push(notice.title),
    log: () => {},
    setTimer: (callback, ms) => {
      const timer: FakeTimer = { callback, ms, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimer: (handle) => void ((handle as FakeTimer).cleared = true),
  });
  const startWakeTurn = () => {
    tracker.markSending("bound", "drivecat-wake-1-1-0");
    tracker.turnStarted("bound", "wake-turn");
  };
  return { fake, guard, tracker, notices, timers, startWakeTurn };
}

test("interactive turn: only safe DriveCat tools are answered; the rest stays in the user's dialog", async () => {
  const { fake, guard, timers } = setup();
  for (const request of SAFE) assert.equal(guard.handle("bound", request).action, "allow", request.id);
  for (const request of [...DESTRUCTIVE, UNKNOWN, ...OTHER]) {
    assert.equal(guard.handle("bound", request).action, "ignore", request.id);
  }
  await flush();
  assert.deepEqual(
    fake.responses.map((entry) => [entry.requestId, entry.response.behavior]),
    SAFE.map((request) => [request.id, "allow"]),
  );
  assert.equal(timers.length, 0, "no timeout in an interactive turn");
});

test("the user typing during a wake turn makes it interactive again", async () => {
  const { fake, guard, tracker, startWakeTurn } = setup();
  startWakeTurn();
  tracker.turnStarted("bound", "user-turn");
  assert.equal(guard.handle("bound", DESTRUCTIVE[0]!).action, "ignore");
  await flush();
  assert.equal(fake.responses.length, 0);
});

test("wake turn: confirm_action / unknown DriveCat tools are denied at once, with an explanation", async () => {
  const { fake, guard, notices, startWakeTurn } = setup();
  startWakeTurn();
  for (const request of [...DESTRUCTIVE, UNKNOWN]) {
    assert.equal(guard.handle("bound", request).action, "deny_now", request.id);
  }
  await flush();
  assert.equal(fake.responses.length, DESTRUCTIVE.length + 1);
  for (const entry of fake.responses) {
    assert.equal(entry.response.behavior, "deny");
    if (entry.response.behavior === "deny") {
      assert.match(entry.response.message, /无人值守/);
      assert.notEqual(entry.response.interrupt, true, "the agent may still write its summary");
    }
  }
  assert.match(fake.responses[0]!.response.behavior === "deny" ? fake.responses[0]!.response.message : "", /confirm_action/);
  assert.equal(notices.length, DESTRUCTIVE.length + 1, "the user is told");
  // Safe tools still go through in a wake turn.
  assert.equal(guard.handle("bound", SAFE[0]!).action, "allow");
});

test("wake turn: other tools wait for the timeout, then are denied only if still pending", async () => {
  const { fake, guard, timers, notices, startWakeTurn } = setup();
  startWakeTurn();
  fake.update("bound", { pendingPermissions: [{ id: "o-bash" }, { id: "o-codex" }, { id: "o-opencode" }] });
  for (const request of OTHER) assert.equal(guard.handle("bound", request).action, "deny_after_timeout");
  assert.deepEqual(timers.map((timer) => timer.ms), [300_000, 300_000, 300_000]);
  await flush();
  assert.equal(fake.responses.length, 0, "nothing before the timeout");

  guard.resolved("o-codex"); // the user answered it in time
  assert.equal(timers[1]!.cleared, true);
  fake.update("bound", { pendingPermissions: [{ id: "o-bash" }] }); // o-opencode was answered elsewhere

  timers[0]!.callback();
  timers[2]!.callback();
  await flush();
  await flush();
  assert.deepEqual(
    fake.responses.map((entry) => [entry.requestId, entry.response.behavior]),
    [["o-bash", "deny"]],
  );
  assert.equal(notices.length, 1);
  assert.equal(guard.pendingTimers(), 0);
});

test("fallback switch off: nothing is answered in any turn", async () => {
  const { fake, guard, timers, startWakeTurn } = setup({ settings: { permissionFallback: false } });
  for (const request of [...SAFE, ...DESTRUCTIVE, ...OTHER]) assert.equal(guard.handle("bound", request).action, "ignore");
  startWakeTurn();
  for (const request of [...SAFE, ...DESTRUCTIVE, UNKNOWN, ...OTHER]) {
    assert.equal(guard.handle("bound", request).action, "ignore");
  }
  await flush();
  assert.equal(fake.responses.length, 0);
  assert.equal(timers.length, 0);
});

test("other agents are never touched, wake turn or not", async () => {
  const { fake, guard, tracker } = setup();
  tracker.markSending("someone", "m");
  tracker.turnStarted("someone", "t");
  for (const request of [...SAFE, ...DESTRUCTIVE, ...OTHER]) assert.equal(guard.handle("someone", request).action, "ignore");
  await flush();
  assert.equal(fake.responses.length, 0);
});

/**
 * A Paseo API stand-in that records every call made on it. Agent handles accept any method, so
 * a mode or option change would show up in `calls` rather than fail.
 */
function recordingPaseo() {
  const calls: string[] = [];
  /** Every call with its arguments: a mode change can hide in options too (send's sessionMode). */
  const withArgs: Array<{ call: string; args: unknown[] }> = [];
  const snapshot = makeAgent("bound", { pendingPermissions: [{ id: "o-bash" }] });
  const handle = (id: string) =>
    new Proxy(
      {},
      {
        get: (_target, property) => {
          if (property === "then") return undefined;
          return async (...args: unknown[]) => {
            calls.push(`agents.ref(${id}).${String(property)}`);
            withArgs.push({ call: `agents.ref(${id}).${String(property)}`, args: structuredClone(args) });
            if (property === "refresh") return { agent: snapshot, project: null };
            if (property === "respondToPermission") {
              const requestId = (args[0] as { requestId: string }).requestId;
              snapshot.pendingPermissions = snapshot.pendingPermissions.filter((pending) => pending.id !== requestId);
            }
            return undefined;
          };
        },
      },
    );
  const paseo = {
    agents: {
      ref: (id: string) => handle(id),
      list: async () => {
        calls.push("agents.list");
        return { entries: [{ agent: snapshot, project: null }], pageInfo: {}, requestId: "r" };
      },
    },
  } as unknown as PaseoApiLike;
  return { paseo, calls, withArgs, snapshot };
}

const ALLOWED_PASEO_CALLS = /^agents\.(list|ref\(bound\)\.(refresh|send|respondToPermission|reload))$/;

test("the agent's mode and options are never changed (checked at the Paseo API boundary)", async () => {
  const { paseo, calls } = recordingPaseo();
  const { guard, timers, startWakeTurn } = setup({ gateway: paseoGateway(paseo) });
  for (const request of [...SAFE, ...DESTRUCTIVE, ...OTHER]) guard.handle("bound", request);
  startWakeTurn();
  for (const request of [...SAFE, ...DESTRUCTIVE, UNKNOWN, ...OTHER]) guard.handle("bound", request);
  for (const timer of timers) timer.callback();
  await flush();
  await flush();
  assert.ok(calls.includes("agents.ref(bound).respondToPermission"));
  for (const call of calls) assert.match(call, ALLOWED_PASEO_CALLS);

  // The whole runtime too: permission answers and the settings reload (wake delivery: next test).
  const runtime = new DriveCatRuntime({
    notifications: { send: async () => ({ status: "sent" }) },
    dataDir: tempDir("pdc-guard-"),
    fetch: async () => {
      throw new Error("offline");
    },
    log: () => {},
    tickMs: 60_000,
  });
  try {
    runtime.capture(paseo);
    runtime.applyValues({ agentId: "bound", wakeOnEvents: false });
    runtime.turnBefore("bound", "t1");
    runtime.permissionBefore("bound", SAFE[0]!);
    runtime.permissionBefore("bound", DESTRUCTIVE[0]!);
    runtime.turnAfter("bound", "t1");
    runtime.applyValues({ agentId: "bound", wakeOnEvents: false, mcpServerName: "dc2" });
    await new Promise((resolve) => setTimeout(resolve, 50));
  } finally {
    await runtime.dispose();
  }
  assert.ok(calls.includes("agents.ref(bound).reload"));
  for (const call of calls) assert.match(call, ALLOWED_PASEO_CALLS);
  assert.ok(!calls.some((call) => /mode|setOptions|setMetadata|update/i.test(call)));
});

test("a real wake send through the Paseo gateway passes only messageId + steer, never a mode", async () => {
  const bridge = new FakeBridge({ maxWaitMs: 100 });
  await bridge.start();
  const { paseo, calls, withArgs, snapshot } = recordingPaseo();
  snapshot.pendingPermissions = []; // idle, nothing pending: the idle gate lets the wake through
  const runtime = new DriveCatRuntime({
    notifications: { send: async () => ({ status: "sent" }) },
    dataDir: tempDir("pdc-guard-wake-"),
    fetch: (input, init) => fetch(input, init),
    log: () => {},
    tickMs: 20,
    pollerOptions: { waitSeconds: 1, minCycleMs: 10, baseBackoffMs: 10, maxBackoffMs: 50, authBackoffMs: 50 },
  });
  const until = async (check: () => boolean) => {
    const deadline = Date.now() + 3000;
    while (!check()) {
      if (Date.now() > deadline) throw new Error("condition not reached");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  try {
    runtime.capture(paseo);
    runtime.applyValues({ bridgeUrl: bridge.origin, apiKey: bridge.key, agentId: "bound", debounceSeconds: 0 });
    await until(() => bridge.requests.some((r) => r.path.endsWith("/events") && r.query.after === "0"));
    bridge.push(makeEvent(1, { summary: "同步失败" }));
    await until(() => calls.includes("agents.ref(bound).send"));
  } finally {
    await runtime.dispose();
    await bridge.stop();
  }
  const sends = withArgs.filter((entry) => entry.call === "agents.ref(bound).send");
  assert.equal(sends.length, 1);
  const [text, options] = sends[0]!.args as [string, Record<string, unknown>];
  assert.match(text, /同步失败/);
  assert.deepEqual(Object.keys(options).sort(), ["activeTurnBehavior", "messageId"]);
  assert.equal(options.activeTurnBehavior, "steer");
  for (const call of calls) assert.match(call, ALLOWED_PASEO_CALLS);
  for (const entry of withArgs) assert.doesNotMatch(JSON.stringify(entry.args), /sessionMode|modeId/);
});
