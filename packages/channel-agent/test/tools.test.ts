import { Agent } from "@anvia/core";
import type { AnyTool, CompletionModel } from "@anvia/core";
import { PartialDeliveryError } from "@anvia/channel";
import { describe, expect, it, vi } from "vitest";
import {
  createChannelTools,
  serveChannelAgent,
  SqliteChannelAgentInteractionStore,
} from "../src/index.js";
import type { ChannelAgentExecutor } from "../src/index.js";
import { FakeChannel, agentApproval, agentResponse, deferred, messageEvent } from "./helpers.js";

function tool(tools: readonly AnyTool[], name: string): AnyTool {
  const found = tools.find((value) => value.name === name);

  if (found === undefined) throw new Error("Missing tool");

  return found;
}

function executor(generate: ChannelAgentExecutor["generate"]): ChannelAgentExecutor {
  return {
    generate,
    stream: () => {
      throw new Error("Tool mode must not publish model streams");
    },
  };
}

function event(id = "incoming", conversationId = "chat"): ReturnType<typeof messageEvent> {
  return messageEvent({
    id,
    platform: "test",
    conversation: { id: conversationId, kind: "direct", threadId: "thread" },
  });
}

describe("channel tools", () => {
  it("resolves platform message references without trusting their destination", async () => {
    const channel = new FakeChannel(100, true, true);
    const timestamp = "1700000000.000001";
    const tools = createChannelTools({
      channel,
      incomingMessageRef: () => ({
        id: timestamp,
        address: { platform: "test", conversationId: "untrusted" },
      }),
    });
    const service = await serveChannelAgent({
      channel,
      deliveryMode: "tools",
      agent: executor(async () => {
        await tool(tools, "channel_react").call({ reaction: "eyes" });
        return agentResponse("internal");
      }),
    });
    await channel.emit(event("Ev123"));
    await service.stop();
    expect(channel.reacted[0]?.sent).toEqual({
      id: timestamp,
      address: { platform: "test", accountId: "42", conversationId: "chat", threadId: "thread" },
    });
  });
  it("delivers explicit messages through a real agent tool loop without publishing final text", async () => {
    const channel = new FakeChannel(5);
    const tools = createChannelTools({ channel });
    let turns = 0;
    const model: CompletionModel = {
      provider: "test",
      modelId: "test",
      capabilities: {
        streaming: false,
        tools: true,
        toolChoice: true,
        imageInput: false,
        documentInput: false,
        outputSchema: false,
        reasoning: false,
      },
      async completion() {
        turns += 1;
        return {
          choice:
            turns === 1
              ? [
                  {
                    type: "tool-call",
                    toolCallId: "call-1",
                    toolName: "channel_send",
                    input: { text: "abcdefghij" },
                  },
                ]
              : [{ type: "text", text: "internal final" }],
          rawResponse: {},
          usage: agentResponse("").usage,
          finishReason: turns === 1 ? "tool-calls" : "stop",
        };
      },
    };
    const agent = new Agent({ id: "channel-test", model, tools });
    const onOutcome = vi.fn();
    const service = await serveChannelAgent({
      channel,
      agent,
      deliveryMode: "tools",
      onOutcome,
      onError(error) {
        throw error;
      },
    });
    await channel.emit(event());
    await service.stop();
    expect(channel.sent.map((value) => value.message.text)).toEqual(["abcde", "fghij"]);
    expect(
      channel.sent.every(
        (value) => value.address.conversationId === "chat" && value.address.threadId === "thread",
      ),
    ).toBe(true);
    expect(channel.edits).toHaveLength(0);
    expect(onOutcome).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: expect.objectContaining({ text: "internal final" }) }),
    );
  });

  it("supports silence and reports errors without sending fallback messages", async () => {
    const channel = new FakeChannel();
    const onError = vi.fn();
    let calls = 0;
    const service = await serveChannelAgent({
      channel,
      deliveryMode: "tools",
      onError,
      agent: executor(async () => {
        calls += 1;

        if (calls === 2) throw new Error("Agent failed");

        return agentResponse("");
      }),
    });
    await channel.emit(event("first"));
    await channel.emit(event("second"));
    await service.stop();
    expect(channel.sent).toHaveLength(0);
    expect(onError).toHaveBeenCalledOnce();
  });

  it("rejects out-of-scope calls, destination injection, and edits/deletes of unowned messages", async () => {
    const channel = new FakeChannel();
    const tools = createChannelTools({ channel });
    const send = tool(tools, "channel_send");
    await expect(send.call({ text: "outside" })).rejects.toThrow();
    const service = await serveChannelAgent({
      channel,
      deliveryMode: "tools",
      agent: executor(async () => {
        await expect(send.call({ text: "leak", conversationId: "other" })).rejects.toThrow(
          TypeError,
        );
        await expect(
          tool(tools, "channel_delete").call({ messageId: "incoming" }),
        ).rejects.toThrow();
        await expect(send.call({ text: 123 })).rejects.toThrow(TypeError);
        return agentResponse("internal");
      }),
    });
    await channel.emit(event());
    await service.stop();
    expect(channel.sent).toHaveLength(0);
    expect(channel.deleted).toHaveLength(0);
  });

  it("keeps concurrent conversation scopes separate and supports owned operations", async () => {
    class EditableChannel extends FakeChannel {
      override readonly capabilities = {
        actions: true,
        delete: true as const,
        reactions: true,
        reactionRemovals: true,
        messageEdits: true,
      };
    }
    const channel = new EditableChannel();
    const tools = createChannelTools({ channel });
    const both = deferred<void>();
    let entered = 0;
    const service = await serveChannelAgent({
      channel,
      deliveryMode: "tools",
      agent: executor(async (input) => {
        entered += 1;

        if (entered === 2) both.resolve();

        await both.promise;
        const receipt = (await tool(tools, "channel_send").call({
          text: String(input.prompt),
        })) as { messages: { id: string }[] };
        const messageId = receipt.messages[0]?.id;
        await tool(tools, "channel_edit").call({ messageId, text: "updated" });
        await tool(tools, "channel_react").call({ reaction: "ok" });
        await tool(tools, "channel_delete").call({ messageId });
        return agentResponse("internal");
      }),
    });
    await Promise.all([channel.emit(event("one", "a")), channel.emit(event("two", "b"))]);
    await service.stop();
    expect(new Set(channel.sent.map((value) => value.address.conversationId))).toEqual(
      new Set(["a", "b"]),
    );
    expect(channel.edits).toHaveLength(2);
    expect(channel.deleted).toHaveLength(2);
    expect(channel.reacted.map((value) => value.sent.id).sort()).toEqual(["one", "two"]);
  });

  it("deduplicates stable operation IDs and preserves partial-delivery evidence", async () => {
    const channel = new FakeChannel(5);
    const tools = createChannelTools({ channel });
    const send = tool(tools, "channel_send");
    const original = channel.send.bind(channel);
    vi.spyOn(channel, "send").mockImplementation(async (address, message) => {
      if (message.text === "fghij") throw new Error("Transport unavailable");

      return original(address, message);
    });
    const service = await serveChannelAgent({
      channel,
      deliveryMode: "tools",
      agent: executor(async () => {
        const context = { operationId: "stable" };
        await Promise.all([send.call({ text: "ok" }, context), send.call({ text: "ok" }, context)]);
        await expect(send.call({ text: "changed" }, context)).rejects.toThrow();
        const partial = { operationId: "partial" };
        await expect(send.call({ text: "abcdefghij" }, partial)).rejects.toBeInstanceOf(
          PartialDeliveryError,
        );
        await expect(send.call({ text: "abcdefghij" }, partial)).rejects.toBeInstanceOf(
          PartialDeliveryError,
        );
        return agentResponse("internal");
      }),
    });
    await channel.emit(event());
    await service.stop();
    expect(channel.sent.map((value) => value.message.text)).toEqual(["ok", "abcde"]);
  });

  it("blocks late tool calls after timeout", async () => {
    const channel = new FakeChannel();
    const send = tool(createChannelTools({ channel }), "channel_send");
    const released = deferred<void>();
    const finished = deferred<void>();
    const onError = vi.fn();
    const service = await serveChannelAgent({
      channel,
      deliveryMode: "tools",
      runTimeoutMs: 10,
      onError,
      agent: executor(async () => {
        await released.promise;
        await expect(send.call({ text: "late" })).rejects.toThrow();
        finished.resolve();
        return agentResponse("internal");
      }),
    });
    await channel.emit(event());
    released.resolve();
    await finished.promise;
    await service.stop();
    expect(channel.sent).toHaveLength(0);
    expect(onError).toHaveBeenCalledOnce();
  });

  it("stops split delivery when the tool-call signal aborts during a send", async () => {
    const controller = new AbortController();
    const channel = new FakeChannel(5);
    const send = tool(createChannelTools({ channel }), "channel_send");
    const original = channel.send.bind(channel);
    vi.spyOn(channel, "send").mockImplementation(async (address, message) => {
      const receipt = await original(address, message);
      controller.abort();
      return receipt;
    });
    const service = await serveChannelAgent({
      channel,
      deliveryMode: "tools",
      agent: executor(async () => {
        await expect(
          send.call({ text: "abcdefghij" }, { abortSignal: controller.signal }),
        ).rejects.toBeInstanceOf(PartialDeliveryError);
        return agentResponse("internal");
      }),
    });
    await channel.emit(event());
    await service.stop();
    expect(channel.sent.map((value) => value.message.text)).toEqual(["abcde"]);
  });

  it("blocks tool calls when shutdown starts during outcome processing", async () => {
    const channel = new FakeChannel();
    const send = tool(createChannelTools({ channel }), "channel_send");
    const entered = deferred<void>();
    const released = deferred<void>();
    const service = await serveChannelAgent({
      channel,
      deliveryMode: "tools",
      agent: executor(async () => agentResponse("internal")),
      async onOutcome() {
        entered.resolve();
        await released.promise;
        await expect(send.call({ text: "after stop" })).rejects.toThrow();
      },
    });
    const handling = channel.emit(event());
    await entered.promise;
    const stopping = service.stop();
    released.resolve();
    await Promise.all([handling, stopping]);
    expect(channel.sent).toHaveLength(0);
  });

  it("restores updated ownership after a resumed run sends and deletes before failing", async () => {
    class EditableChannel extends FakeChannel {
      override readonly capabilities = {
        actions: true,
        delete: true as const,
        reactions: false,
        reactionRemovals: false,
        messageEdits: true,
      };
    }
    const channel = new EditableChannel();
    const tools = createChannelTools({ channel });
    const store = new SqliteChannelAgentInteractionStore({ database: ":memory:" });
    const onError = vi.fn();
    let resumes = 0;
    const agent: ChannelAgentExecutor = {
      ...executor(async () => {
        await tool(tools, "channel_send").call({ text: "original" });
        return agentApproval();
      }),
      async resume() {
        resumes += 1;

        if (resumes === 1) {
          await tool(tools, "channel_send").call({ text: "progress" });
          await tool(tools, "channel_delete").call({ messageId: "1" });
          throw new Error("Resume failed");
        }

        await expect(
          tool(tools, "channel_edit").call({ messageId: "1", text: "invalid" }),
        ).rejects.toThrow();
        await tool(tools, "channel_edit").call({ messageId: "3", text: "recovered" });
        return agentResponse("internal");
      },
    };
    const service = await serveChannelAgent({
      channel,
      agent,
      deliveryMode: "tools",
      interactions: { store },
      onError,
    });
    await channel.emit(event());
    await channel.emit({ ...event("reply-1"), text: "approve" });
    await channel.emit({ ...event("reply-2"), text: "approve" });
    await service.stop();
    store.close();
    expect(onError).toHaveBeenCalledOnce();
    expect(channel.edits.map((value) => value.sent.id)).toEqual(["3"]);
    expect(channel.deleted.map((value) => value.id)).toEqual(["1"]);
  });

  it.each(["send", "delete"] as const)(
    "settles a late resumed %s before restoring ownership and releasing queued replies",
    async (operation) => {
      class EditableChannel extends FakeChannel {
        override readonly capabilities = {
          actions: true,
          delete: true as const,
          reactions: false,
          reactionRemovals: false,
          messageEdits: true,
        };
      }
      const channel = new EditableChannel(5);
      const tools = createChannelTools({ channel });
      const store = new SqliteChannelAgentInteractionStore({ database: ":memory:" });
      const released = deferred<void>();
      const started = deferred<void>();
      const aborted = deferred<void>();
      let resumes = 0;
      let resumedAgain = false;
      const originalSend = channel.send.bind(channel);
      const originalDelete = channel.delete.bind(channel);
      vi.spyOn(channel, "send").mockImplementation(async (address, message) => {
        if (message.text === "abcde") {
          started.resolve();
          await released.promise;
        }

        return originalSend(address, message);
      });
      vi.spyOn(channel, "delete").mockImplementation(async (receipt) => {
        started.resolve();
        await released.promise;
        return originalDelete(receipt);
      });
      const agent: ChannelAgentExecutor = {
        ...executor(async () => {
          await tool(tools, "channel_send").call({ text: "owned" });
          return agentApproval();
        }),
        async resume(_continuation, _response, settings) {
          resumes += 1;

          if (resumes === 1) {
            settings.abortSignal.addEventListener("abort", () => aborted.resolve(), { once: true });
            const mutation =
              operation === "send"
                ? tool(tools, "channel_send").call({ text: "abcdefghij" })
                : tool(tools, "channel_delete").call({ messageId: "1" });
            void Promise.resolve(mutation).catch(() => undefined);
            await aborted.promise;
            await expect(tool(tools, "channel_send").call({ text: "new" })).rejects.toThrow();
            await mutation;
            return agentResponse("internal");
          }

          resumedAgain = true;

          if (operation === "send") {
            const id = channel.sent.findIndex((value) => value.message.text === "abcde") + 1;
            await tool(tools, "channel_edit").call({ messageId: String(id), text: "fixed" });
          } else {
            await expect(
              tool(tools, "channel_edit").call({ messageId: "1", text: "wrong" }),
            ).rejects.toThrow();
          }

          return agentResponse("internal");
        },
      };
      const service = await serveChannelAgent({
        channel,
        agent,
        deliveryMode: "tools",
        runTimeoutMs: 20,
        interactions: { store },
      });
      await channel.emit(event());
      let finished = false;
      const first = channel.emit({ ...event("reply-1"), text: "approve" }).then(() => {
        finished = true;
      });
      await started.promise;
      const second = channel.emit({ ...event("reply-2"), text: "approve" });
      await aborted.promise;
      expect(finished).toBe(false);
      expect(resumedAgain).toBe(false);
      released.resolve();
      await Promise.all([first, second]);
      await service.stop();
      store.close();
      expect(resumedAgain).toBe(true);
      expect(channel.sent.some((value) => value.message.text === "fghij")).toBe(false);

      if (operation === "send") expect(channel.edits.at(-1)?.message.text).toBe("fixed");
      else expect(channel.deleted.map((value) => value.id)).toEqual(["1"]);
    },
  );

  it("persists owned receipts and scopes resumed tools through durable interactions", async () => {
    class EditableChannel extends FakeChannel {
      override readonly capabilities = {
        actions: true,
        delete: true as const,
        reactions: false,
        reactionRemovals: false,
        messageEdits: true,
      };
    }
    const channel = new EditableChannel();
    const tools = createChannelTools({ channel });
    const store = new SqliteChannelAgentInteractionStore({ database: ":memory:" });
    const agent: ChannelAgentExecutor = {
      ...executor(async () => {
        await tool(tools, "channel_send").call({ text: "progress" });
        return agentApproval();
      }),
      async resume() {
        await tool(tools, "channel_edit").call({ messageId: "1", text: "done" });
        await tool(tools, "channel_send").call({ text: "complete" });
        return agentResponse("internal final");
      },
    };
    const service = await serveChannelAgent({
      channel,
      agent,
      deliveryMode: "tools",
      interactions: { store },
    });
    await channel.emit(event());
    await channel.emit({ ...event("reply"), text: "approve" });
    await service.stop();
    store.close();
    expect(channel.sent).toHaveLength(3);
    expect(channel.sent[2]?.message.text).toBe("complete");
    expect(channel.edits[0]?.sent.address.conversationId).toBe("chat");
    expect(channel.edits[0]?.message.text).toBe("done");
  });
});
