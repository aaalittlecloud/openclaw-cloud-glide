import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { readHostAgents } from "./src/agents.ts";
import { resolveConfig } from "./src/config.ts";
import { createMemoryWriterTool } from "./src/memory-writer.ts";
import { createScheduler } from "./src/service.ts";
import { createState, openKeyedStore } from "./src/state.ts";
import { createStatusTool } from "./src/tools.ts";

/**
 * CloudGlide host entry.
 *
 * Registration stays cheap: config, state handle, two tools (status + the
 * restricted memory writer) and one scheduler service.
 */
export default definePluginEntry({
  id: "cloud-glide",
  name: "CloudGlide",
  description:
    "Browses the news and videos on a schedule and writes what it noticed into the agent's daily memory.",
  register(api) {
    try {
      const config = resolveConfig(api.pluginConfig);
      const state = createState(Date.now(), () => openKeyedStore(api, config.agentId), api.logger);
      const scheduler = createScheduler(config, api.logger, state, api);
      const hostAgents = readHostAgents(api);

      api.registerTool(
        createStatusTool(config, {
          getState: () => state.get(),
          persistent: state.persistent,
          hostAgents,
        }),
      );

      // 受限写记忆工具：subagent 唯一可用的工具（由 write.ts 通过 toolsAlsoAllow 授权）。
      api.registerTool(
        createMemoryWriterTool({
          api: api as Parameters<typeof createMemoryWriterTool>[0]["api"],
          config,
          logger: api.logger,
        }),
      );

      api.registerService({
        apiVersion: 2,
        id: "cloud-glide.scheduler",
        reload: { configPrefixes: ["plugins.entries.cloud-glide.config"] },
        start: scheduler.start,
        stop: scheduler.stop,
      });
    } catch (error) {
      // A broken plugin must never take the whole Gateway down with it.
      api.logger.error(`cloud-glide: registration failed; plugin stays dormant — ${error instanceof Error ? error.message : String(error)}`);
    }
  },
});
