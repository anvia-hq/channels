import { AsyncLocalStorage } from "node:async_hooks";
import type { AnyTool, JsonObject, ToolCallContext } from "@anvia/core";
import { PartialDeliveryError, sendChannelMessage, validateChannelMessage } from "@anvia/channel";
import type {
  Channel,
  ChannelAddress,
  ChannelEvent,
  ChannelMessage,
  SentChannelMessage,
} from "@anvia/channel";
import { eventAddress } from "./options.js";

type ChannelToolScope = {
  channel: Channel;
  event: ChannelEvent;
  address: ChannelAddress;
  sourceMessageId: string;
  signal: AbortSignal;
  active: boolean;
  sent: Map<string, SentChannelMessage>;
  inFlight: Set<Promise<unknown>>;
};

const scopes = new AsyncLocalStorage<ChannelToolScope>();

export function channelToolMessages(): readonly SentChannelMessage[] {
  const scope = scopes.getStore();

  return scope === undefined ? [] : Array.from(scope.sent.values());
}

export async function settleChannelTools(): Promise<void> {
  const scope = scopes.getStore();

  if (scope !== undefined) {
    scope.active = false;
    await Promise.allSettled(scope.inFlight);
  }
}

export function setChannelToolSignal(signal: AbortSignal): void {
  const scope = scopes.getStore();

  if (scope !== undefined) scope.signal = AbortSignal.any([scope.signal, signal]);
}

export async function withChannelToolScope<Value>(
  channel: Channel,
  event: ChannelEvent,
  signal: AbortSignal,
  run: () => Promise<Value>,
  messages: readonly SentChannelMessage[] = [],
): Promise<Value> {
  const scope: ChannelToolScope = {
    channel,
    event,
    address: eventAddress(event),
    sourceMessageId: event.type === "action" ? event.messageId : event.id,
    signal,
    active: true,
    inFlight: new Set(),
    sent: new Map(
      messages.map((message) => [message.id, { id: message.id, address: eventAddress(event) }]),
    ),
  };
  try {
    return await scopes.run(scope, run);
  } finally {
    scope.active = false;
  }
}

export type ChannelToolsOptions<RawEvent = unknown> = Readonly<{
  channel: Channel<RawEvent>;
  incomingMessageRef?: (event: ChannelEvent<RawEvent>) => SentChannelMessage | undefined;
}>;

export function createChannelTools<RawEvent>(
  options: ChannelToolsOptions<RawEvent>,
): readonly AnyTool[] {
  const channel = options.channel;
  const tools: AnyTool[] = [];
  const operations = new Map<
    string,
    { input: string; result: Promise<unknown>; messages: readonly SentChannelMessage[] }
  >();
  const add = (
    name: string,
    description: string,
    properties: JsonObject,
    required: string[],
    execute: (args: Record<string, unknown>, scope: ChannelToolScope) => Promise<unknown>,
  ): void => {
    tools.push({
      name,
      definition: () => ({
        name,
        description,
        parameters: { type: "object", properties, required, additionalProperties: false },
      }),
      async call(input, context?: ToolCallContext) {
        const scope = scopes.getStore();

        if (scope === undefined || scope.channel !== channel || !scope.active) {
          throw new Error("Channel tools require an active channel agent run");
        }

        scope.signal.throwIfAborted();
        context?.abortSignal?.throwIfAborted();

        if (typeof input !== "object" || input === null || Array.isArray(input)) {
          throw new TypeError("Channel tool arguments must be an object");
        }

        const args = input as Record<string, unknown>;

        if (required.some((key) => args[key] === undefined)) {
          throw new TypeError("Missing required channel tool argument");
        }

        if (Object.keys(args).some((key) => !Object.hasOwn(properties, key))) {
          throw new TypeError("Unknown channel tool argument");
        }

        const serialized = JSON.stringify(args);
        const operationId = context?.operationId;
        const key =
          operationId === undefined
            ? undefined
            : JSON.stringify([scope.address, name, operationId]);
        const previous = key === undefined ? undefined : operations.get(key);

        if (previous !== undefined) {
          if (previous.input !== serialized)
            throw new Error("Channel operation reused with different arguments");

          const result = await previous.result;
          for (const message of previous.messages)
            scope.sent.set(message.id, { id: message.id, address: scope.address });

          if (name === "channel_delete") scope.sent.delete(readString(args, "messageId"));

          return result;
        }

        if (key !== undefined && operations.size >= 1_000) {
          throw new Error(
            "Channel tool operation cache is full; recreate tools before accepting more durable operations",
          );
        }

        const operation: {
          input: string;
          result: Promise<unknown>;
          messages: readonly SentChannelMessage[];
        } = {
          input: serialized,
          result: Promise.resolve().then(() => {
            scope.signal.throwIfAborted();
            context?.abortSignal?.throwIfAborted();
            const callScope: ChannelToolScope = {
              ...scope,
              signal:
                context?.abortSignal === undefined
                  ? scope.signal
                  : AbortSignal.any([scope.signal, context.abortSignal]),
              get active() {
                return scope.active;
              },
            };
            return execute(args, callScope);
          }),
          messages: [],
        };

        if (key !== undefined) {
          operations.set(key, operation);
        }

        scope.inFlight.add(operation.result);
        try {
          const result = await operation.result;
          operation.messages = sendResultMessages(result, scope);
          return result;
        } catch (error) {
          if (key !== undefined && !(error instanceof PartialDeliveryError)) operations.delete(key);

          throw error;
        } finally {
          scope.inFlight.delete(operation.result);
        }
      },
    });
  };
  const text = { type: "string", minLength: 1 };
  add(
    "channel_send",
    "Send a message to the current conversation. Final assistant text is not delivered. Use this tool for all user-facing replies.",
    { text },
    ["text"],
    async (args, scope) => {
      const message = readMessage(args);
      const sent = await sendChannelMessage({
        channel: {
          platform: channel.platform,
          splitMessage: (value) => channel.splitMessage(value),
          start: (handler) => channel.start(handler),
          stop: () => channel.stop(),
          async send(address, part) {
            scope.signal.throwIfAborted();

            if (!scope.active) throw new Error("Channel run is no longer active");

            const receipt = await channel.send(address, part);
            scope.sent.set(receipt.id, receipt);
            return receipt;
          },
        },
        address: scope.address,
        message,
      });
      return { messages: sent.map((receipt) => ({ id: receipt.id })) };
    },
  );

  if (channel.capabilities?.messageEdits === true && channel.edit !== undefined) {
    add(
      "channel_edit",
      "Edit one message sent by tools in this run. The replacement must fit one platform message.",
      { messageId: text, text },
      ["messageId", "text"],
      async (args, scope) => {
        const receipt = ownedMessage(args, scope);
        const message = readMessage(args);

        if (channel.splitMessage(message).length !== 1)
          throw new RangeError("Edited message must fit one platform message");

        await channel.edit?.(receipt, message);
        return { id: receipt.id };
      },
    );
  }

  if (channel.capabilities?.reactions === true && channel.react !== undefined) {
    add(
      "channel_react",
      "React to the incoming message or a message sent by tools in this run. Omit messageId to react to the incoming message.",
      { messageId: text, reaction: text },
      ["reaction"],
      async (args, scope) => {
        const source =
          options.incomingMessageRef === undefined
            ? { id: scope.sourceMessageId, address: scope.address }
            : options.incomingMessageRef(scope.event as ChannelEvent<RawEvent>);
        const id = args.messageId === undefined ? source?.id : readString(args, "messageId");

        if (id === undefined) throw new Error("Incoming event has no reactable message reference");

        const receipt =
          id === source?.id ? { id, address: scope.address } : ownedMessage(args, scope);
        await channel.react?.(receipt, readString(args, "reaction"));
        return { id };
      },
    );
  }

  if (channel.capabilities?.delete === true && channel.delete !== undefined) {
    add(
      "channel_delete",
      "Delete one message sent by tools in this run. Cannot delete other messages.",
      { messageId: text },
      ["messageId"],
      async (args, scope) => {
        const receipt = ownedMessage(args, scope);
        await channel.delete?.(receipt);
        scope.sent.delete(receipt.id);
        return { id: receipt.id };
      },
    );
  }

  return tools;
}

function sendResultMessages(
  result: unknown,
  scope: ChannelToolScope,
): readonly SentChannelMessage[] {
  if (
    typeof result !== "object" ||
    result === null ||
    !("messages" in result) ||
    !Array.isArray(result.messages)
  )
    return [];

  const messages: SentChannelMessage[] = [];
  for (const value of result.messages) {
    const receipt = scope.sent.get(value.id);

    if (receipt !== undefined) messages.push(receipt);
  }
  return messages;
}

function readString(args: Record<string, unknown>, key: string): string {
  const value = args[key];

  if (typeof value !== "string" || value.length === 0)
    throw new TypeError(`Channel tool ${key} must be a nonempty string`);

  return value;
}

function readMessage(args: Record<string, unknown>): ChannelMessage {
  const message = { text: readString(args, "text") };
  validateChannelMessage(message);
  return message;
}

function ownedMessage(args: Record<string, unknown>, scope: ChannelToolScope): SentChannelMessage {
  const receipt = scope.sent.get(readString(args, "messageId"));

  if (receipt === undefined) throw new Error("Message was not sent by tools in this run");

  return receipt;
}
