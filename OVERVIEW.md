# DriveCat

Connects one Paseo agent to a DriveCat instance through DriveCat's MCP Bridge plugin.

- Adds the bridge's MCP server (HTTP, bearer key) and a short usage brief to the bound agent when it opens. The agent is chosen by id or by a label such as `drivecat=assistant`; other agents are left unchanged.
- Long-polls the bridge's event feed. Events marked for waking are merged over a short window, rate-limited per event kind and rule or drive, capped per hour, and sent to the agent as one short Chinese summary only while the agent is idle. Over the hourly cap the user gets a system notification instead.
- Answers the bound agent's permission prompts for DriveCat tools. Non-destructive DriveCat tools are allowed. In turns the plugin started, `confirm_action` and other destructive tools are denied at once and any other prompt is denied after a timeout; in the user's own turns those are left to the user. The agent's mode is never changed.
- Settings (bridge address, key, binding, server name, switches, throttles) live in a host settings screen with a connection test and a live status card.

Requires Paseo 0.18.1 or newer and DriveCat with the MCP Bridge plugin enabled.
