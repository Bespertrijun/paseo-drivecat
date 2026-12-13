import assert from "node:assert/strict";
import { tempDir } from "./fake-gateway";
import { after, before, test } from "node:test";
import { BridgeClient } from "../server/bridge-client";
import { endpointsFor } from "../server/config";
import { abortableSleep, DEFAULT_POLLER_OPTIONS, EventPoller, type PollProblem } from "../server/event-poller";
import type { EventsPage } from "../server/events";
import { StateStore } from "../server/state-store";
import { FakeBridge, makeEvent } from "./fake-bridge";

let bridge: FakeBridge;
before(async () => {
  bridge = new FakeBridge();
  await bridge.start();
});
after(async () => bridge.stop());

function setup(options: { key?: string; dir?: string } = {}) {
  const dir = options.dir ?? tempDir("pdc-poll-");
  const store = new StateStore(dir, () => {}, 0);
  const pages: EventsPage[] = [];
  const problems: PollProblem[] = [];
  let clock = 1_000_000;
  const poller = new EventPoller(
    {
      client: new BridgeClient({ fetch, endpoints: endpointsFor(bridge.base), apiKey: options.key ?? bridge.key }),
      getCursor: () => store.get().cursor,
      setCursor: (cursor) => store.update((state) => void (state.cursor = cursor)),
      onPage: (page) => void pages.push(page),
      onProblem: (problem) => void problems.push(problem),
      onRecovered: () => {},
      now: () => clock,
      random: () => 0.5,
      sleep: abortableSleep,
      log: () => {},
    },
    { ...DEFAULT_POLLER_OPTIONS, waitSeconds: 1 },
  );
  return { dir, store, pages, problems, poller, tick: (ms: number) => (clock += ms) };
}

const signal = () => new AbortController().signal;

test("first contact subscribes from now: no after, cursor = latest", async () => {
  bridge.events = [];
  bridge.push(makeEvent(1), makeEvent(2));
  const { store, pages, poller } = setup();
  assert.equal(await poller.pollOnce(signal()), 0);
  assert.equal(store.get().cursor, 2);
  assert.equal(pages.length, 0, "old events are not replayed");
  const request = bridge.requests.at(-1)!;
  assert.equal(request.query.after, undefined);
  assert.equal(request.query.wait, "0");
  assert.equal(request.authorization, `Bearer ${bridge.key}`);
});

test("long poll delivers new events and advances the cursor, which survives a restart", async () => {
  bridge.events = [];
  bridge.push(makeEvent(1));
  const first = setup();
  await first.poller.pollOnce(signal());
  setTimeout(() => bridge.push(makeEvent(2), makeEvent(3, { wake: false })), 30);
  await first.poller.pollOnce(signal());
  assert.deepEqual(first.pages.at(-1)!.events.map((event) => event.id), [2, 3]);
  assert.equal(first.store.get().cursor, 3);
  assert.equal(bridge.requests.at(-1)!.query.after, "1");
  assert.equal(bridge.requests.at(-1)!.query.wait, "1");
  await first.store.flush();

  const second = setup({ dir: first.dir });
  assert.equal(second.store.get().cursor, 3, "cursor persisted in the plugin data dir");
  bridge.push(makeEvent(4));
  await second.poller.pollOnce(signal());
  assert.equal(bridge.requests.at(-1)!.query.after, "3");
  assert.deepEqual(second.pages.at(-1)!.events.map((event) => event.id), [4]);
});

test("gap is passed on", async () => {
  bridge.events = [];
  bridge.push(makeEvent(1));
  const { store, pages, poller } = setup();
  await poller.pollOnce(signal());
  bridge.events = [makeEvent(10), makeEvent(11)]; // 2..9 fell off the ring
  await poller.pollOnce(signal());
  assert.equal(pages.at(-1)!.gap, true);
  assert.equal(pages.at(-1)!.reset, false);
  assert.equal(store.get().cursor, 11);
});

test("reset: ids restarted below the cursor; next_after is taken as is", async () => {
  bridge.events = [];
  bridge.push(makeEvent(1), makeEvent(2), makeEvent(3), makeEvent(4), makeEvent(5));
  const { store, pages, poller } = setup();
  await poller.pollOnce(signal());
  assert.equal(store.get().cursor, 5);
  bridge.purge();
  bridge.push(makeEvent(1), makeEvent(2));
  await poller.pollOnce(signal());
  const page = pages.at(-1)!;
  assert.equal(page.reset, true);
  assert.equal(page.gap, true);
  assert.deepEqual(page.events.map((event) => event.id), [1, 2]);
  assert.equal(store.get().cursor, 2, "moved backwards on purpose");
  bridge.push(makeEvent(3));
  await poller.pollOnce(signal());
  assert.equal(bridge.requests.at(-1)!.query.after, "2");
  assert.deepEqual(pages.at(-1)!.events.map((event) => event.id), [3]);
});

test("an empty page that came back fast waits out the minimum cycle (bridge disabled / early return)", async () => {
  bridge.events = [];
  bridge.push(makeEvent(1));
  const { poller } = setup();
  await poller.pollOnce(signal());
  // Nothing new: the fake answers empty after its short wait; the test clock did not move.
  assert.equal(await poller.pollOnce(signal()), DEFAULT_POLLER_OPTIONS.minCycleMs);
});

test("errors back off exponentially; 401/403/404 back off long and report", async () => {
  bridge.events = [];
  bridge.push(makeEvent(1));
  const { poller, problems } = setup();
  await poller.pollOnce(signal());

  bridge.failures = [500, 502, 429];
  const d1 = await poller.pollOnce(signal());
  const d2 = await poller.pollOnce(signal());
  const d3 = await poller.pollOnce(signal());
  assert.deepEqual([d1, d2, d3], [2000, 4000, 8000]);
  assert.deepEqual(problems.map((problem) => problem.kind), ["http", "http", "rate_limited"]);
  assert.equal(poller.state, "backoff");

  bridge.failures = [401];
  assert.equal(await poller.pollOnce(signal()), DEFAULT_POLLER_OPTIONS.authBackoffMs);
  assert.equal(problems.at(-1)!.kind, "auth");
  assert.equal(problems.at(-1)!.status, 401);
  assert.equal(poller.state, "auth_error");

  bridge.eventsEnabled = false;
  assert.equal(await poller.pollOnce(signal()), DEFAULT_POLLER_OPTIONS.authBackoffMs);
  assert.equal(problems.at(-1)!.status, 403);
  bridge.eventsEnabled = true;

  setTimeout(() => bridge.push(makeEvent(2)), 20);
  await poller.pollOnce(signal());
  assert.equal(poller.state, "running");
  assert.equal(poller.lastError, null);
});

test("a wrong key is a 401 with the bridge's error body", async () => {
  const { poller, problems } = setup({ key: "dcb_wrong" });
  assert.equal(await poller.pollOnce(signal()), DEFAULT_POLLER_OPTIONS.authBackoffMs);
  assert.equal(problems[0]!.status, 401);
  assert.match(problems[0]!.message, /bad key/);
});

test("network failure counts as a failure, capped backoff", async () => {
  const store = new StateStore(tempDir("pdc-net-"), () => {}, 0);
  const problems: PollProblem[] = [];
  const poller = new EventPoller(
    {
      client: new BridgeClient({ fetch, endpoints: endpointsFor("http://127.0.0.1:1/api/plugins/f0b216002557b0a1/v1"), apiKey: "k" }),
      getCursor: () => store.get().cursor,
      setCursor: () => {},
      onPage: () => {},
      onProblem: (problem) => void problems.push(problem),
      onRecovered: () => {},
      now: Date.now,
      random: () => 0.5,
      sleep: abortableSleep,
      log: () => {},
    },
    { ...DEFAULT_POLLER_OPTIONS, maxBackoffMs: 5000 },
  );
  const delays: number[] = [];
  for (let i = 0; i < 5; i += 1) delays.push(await poller.pollOnce(signal()));
  assert.deepEqual(delays, [2000, 4000, 5000, 5000, 5000]);
  assert.equal(problems[0]!.kind, "network");
});

test("start/stop: the loop delivers pages and stops promptly", async () => {
  bridge.events = [];
  bridge.push(makeEvent(1));
  const { poller, pages } = setup();
  poller.start();
  await new Promise((resolve) => setTimeout(resolve, 50));
  bridge.push(makeEvent(2));
  for (let i = 0; i < 50 && !pages.some((page) => page.events.some((event) => event.id === 2)); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(pages.some((page) => page.events.some((event) => event.id === 2)));
  const started = Date.now();
  await poller.stop();
  assert.ok(Date.now() - started < 1000);
  assert.equal(poller.state, "stopped");
});
