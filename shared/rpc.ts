import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const StatusSchema = z.object({
  configured: z.boolean(),
  paseoReady: z.boolean(),
  boundAgentId: z.string().nullable(),
  boundBy: z.enum(["id", "label", "none"]),
  poller: z.object({
    state: z.string(),
    cursor: z.number().nullable(),
    lastError: z.string().nullable(),
    lastOkAt: z.string().nullable(),
  }),
  wake: z.object({
    pendingEvents: z.number(),
    lastWakeAt: z.string().nullable(),
    wakesLastHour: z.number(),
    lastSkip: z.string().nullable(),
  }),
  mcp: z.object({
    lastInjectedAt: z.string().nullable(),
    lastSkip: z.string().nullable(),
  }),
  tools: z.object({ known: z.number(), destructive: z.array(z.string()) }),
});

export type DriveCatStatus = z.output<typeof StatusSchema>;

export const statusRpc = defineRpc({
  name: "drivecat.status",
  input: z.object({}),
  output: StatusSchema,
});

export const testConnectionRpc = defineRpc({
  name: "drivecat.test-connection",
  input: z.object({ bridgeUrl: z.string().max(500), apiKey: z.string().max(200) }),
  output: z.object({ ok: z.boolean(), message: z.string() }),
});

/** Kept open by the settings screen; also hands the server a Paseo API handle. */
export const statusSubscription = defineSubscription({
  name: "drivecat.status.watch",
  input: z.object({}),
  event: StatusSchema,
});
