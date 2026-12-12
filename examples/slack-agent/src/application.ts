import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";

import { createChannelAgent, createChannelTools } from "@anvia/channel-agent";
import { slackMessageRef } from "@anvia/slack";
import { SqliteMemoryClient } from "@anvia/memory-sqlite";
import { createAgent } from "./agents.js";
import { createSlackChannel } from "./channels.js";
import { createModel } from "./models.js";
import type { SlackAgentApplication, SlackAgentConfig } from "./types.js";

export async function createApplication(config: SlackAgentConfig): Promise<SlackAgentApplication> {
  await mkdir(dirname(config.memoryPath), { recursive: true });

  const memoryClient = new SqliteMemoryClient({ path: config.memoryPath });

  try {
    const memoryStore = memoryClient.memoryStore();
    await memoryStore.ensure();

    const channel = createSlackChannel(config);
    const channelAgent = createChannelAgent({
      channel,
      agent: createAgent(
        createModel(config),
        memoryStore,
        createChannelTools({ channel, incomingMessageRef: slackMessageRef }),
      ),
      deliveryMode: "tools",
      onError(error, context) {
        process.stderr.write(`[channel-agent:${context.stage}] ${String(error)}\n`);
      },
    });
    let stopPromise: Promise<void> | undefined;

    return {
      modelId: config.modelId,
      async start() {
        if (stopPromise !== undefined) {
          throw new Error("Slack agent application is already stopped");
        }

        await channelAgent.start();
      },
      stop() {
        stopPromise ??= (async () => {
          try {
            await channelAgent.stop();
          } finally {
            await memoryClient.close();
          }
        })();

        return stopPromise;
      },
    };
  } catch (error) {
    await memoryClient.close();
    throw error;
  }
}
