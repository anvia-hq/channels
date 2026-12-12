import { Agent, type AnyTool, type CompletionModel, type MemoryStore } from "@anvia/core";

export function createAgent(
  model: CompletionModel,
  memoryStore: MemoryStore,
  tools: readonly AnyTool[] = [],
): Agent {
  return new Agent({
    id: "slack-assistant",
    model,
    tools,
    instructions:
      "You are a concise and helpful assistant. Answer in the language used by the person messaging you. Use channel_send for every user-facing reply. Final assistant text is internal and is not sent to Slack.",
    memory: {
      store: memoryStore,
      savePolicy: "turn",
    },
  });
}
