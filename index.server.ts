import type { PluginServerContext } from "@getpaseo/plugin/server";
import { statusRpc, statusSubscription, testConnectionRpc } from "./shared/rpc";
import { settingsDefinition } from "./shared/settings";
import { DriveCatRuntime } from "./server/runtime";
import { defaultDataDir } from "./server/state-store";

function log(message: string): void {
  console.log(`[drivecat] ${message}`);
}

/** Event hooks must never throw into Paseo. */
function guarded(name: string, run: () => void): void {
  try {
    run();
  } catch (error) {
    log(`${name} handler error: ${String(error)}`);
  }
}

export default function contribute(server: PluginServerContext) {
  const runtime = new DriveCatRuntime({
    notifications: server.notifications,
    dataDir: defaultDataDir(),
    fetch: (input, init) => fetch(input, init),
    log,
  });

  const settings = server.registerSettings(settingsDefinition);
  void settings.read().then(
    (state) => runtime.applySettings(state),
    (error: unknown) => {
      log(`reading settings failed: ${String(error)}`);
      runtime.applyValues({});
    },
  );
  const stopSettings = settings.subscribe((state) => runtime.applySettings(state));

  const cleanups: Array<() => void> = [
    stopSettings,
    server.addHook("agent.open.before", async ({ request }, context) => {
      guarded("open", () => runtime.capture(context.paseo));
      return runtime.openBefore(request);
    }),
    server.addHook("agent.turn.before", async ({ agent, turnId }, context) => {
      guarded("turn.before", () => {
        runtime.capture(context.paseo);
        runtime.turnBefore(agent.id, turnId);
      });
    }),
    server.addHook("agent.turn.after", async ({ agent, turnId }, context) => {
      guarded("turn.after", () => {
        runtime.capture(context.paseo);
        runtime.turnAfter(agent.id, turnId);
      });
    }),
    server.addHook("agent.permission.before", async ({ agent, request }, context) => {
      guarded("permission.before", () => {
        runtime.capture(context.paseo);
        runtime.permissionBefore(agent.id, request);
      });
    }),
    server.addHook("agent.permission.after", async ({ agent, requestId }, context) => {
      guarded("permission.after", () => {
        runtime.capture(context.paseo);
        runtime.permissionAfter(agent.id, requestId);
      });
    }),
    server.addHook("agent.create.after", async (_payload, context) => {
      guarded("create.after", () => runtime.capture(context.paseo));
    }),
    server.addHook("agent.archive.after", async ({ agent }, context) => {
      guarded("archive.after", () => {
        runtime.capture(context.paseo);
        runtime.agentArchived(agent.id);
      });
    }),
  ];

  server.handle(statusRpc, async (_input, context) => {
    runtime.capture(context.paseo);
    return runtime.status();
  });

  server.handle(testConnectionRpc, async (input, context) => {
    runtime.capture(context.paseo);
    return runtime.testConnection(input.bridgeUrl, input.apiKey);
  });

  // Not async: a settled promise would close the subscription.
  server.handle(statusSubscription, (_input, context) => {
    runtime.capture(context.paseo);
    void context.push(runtime.status()).catch(() => {});
    const timer = setInterval(() => {
      void context.push(runtime.status()).catch(() => {});
    }, 5_000);
    context.signal.addEventListener("abort", () => clearInterval(timer), { once: true });
  });

  return () => {
    for (const cleanup of cleanups) {
      try {
        cleanup();
      } catch {
        // Paseo is tearing the plugin down already.
      }
    }
    void runtime.dispose();
  };
}
