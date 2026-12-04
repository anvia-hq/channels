import type {
  Channel,
  ChannelAddress,
  ChannelAttachment,
  ChannelAttachmentData,
  ChannelCapabilities,
  ChannelEvent,
  ChannelEventHandler,
  ChannelMessage,
  ChannelMessageEvent,
  SentChannelMessage,
} from "@anvia/channel";
import { splitChannelMessage } from "@anvia/channel";
import { reportChannelError, validateOutboundChannelMessage } from "@anvia/channel/adapter";
import { parseSlackMessageId, validateSlackId, validateSlackTimestamp } from "./identifiers.js";
import { normalizeSlackEvent } from "./normalize.js";
import { SlackSocketTransport } from "./slack-socket-transport.js";
import type { SlackUserDirectory } from "./slack-user-directory.js";
import { SlackWebTransport } from "./slack-web-transport.js";
import type {
  SlackPersona,
  SlackSentMessage,
  SlackSocketEvent,
  SlackTransport,
  SlackUploadFile,
} from "./types.js";

const MAX_MESSAGE_LENGTH = 4_000;

export type SlackChannelErrorContext = Readonly<{
  operation: "socket" | "handle";
  event?: SlackSocketEvent | undefined;
}>;

export type SlackMessageRef = SentChannelMessage;

export type SlackFileMessage = Readonly<{
  text: string;
  files: readonly SlackUploadFile[];
  replyToMessageId?: string | undefined;
}>;

type SlackChannelCommonOptions = Readonly<{
  onError?:
    | ((error: unknown, context: SlackChannelErrorContext) => void | Promise<void>)
    | undefined;
  userDirectory?: SlackUserDirectory | undefined;
  mentionIds?: readonly string[] | undefined;
  threadStatus?: string | undefined;
}>;

type SlackBotOptions = Readonly<{
  botToken: string;
  fetch?: typeof globalThis.fetch | undefined;
  maximumAttachmentBytes?: number | undefined;
  timeoutMs?: number | undefined;
  persona?: SlackPersona | undefined;
  allowedMentionUserIds?: readonly string[] | undefined;
}>;

export type SlackChannelOptions = SlackChannelCommonOptions &
  (
    | (SlackBotOptions &
        Readonly<{
          appToken?: string | undefined;
          transport?: never;
        }>)
    | Readonly<{
        transport: SlackTransport;
        appToken?: never;
        botToken?: never;
        fetch?: never;
        maximumAttachmentBytes?: never;
        timeoutMs?: never;
        persona?: never;
        allowedMentionUserIds?: never;
      }>
  );

const CAPABILITIES: ChannelCapabilities = {
  actions: true,
  outboundAttachments: ["image", "audio", "video", "file"],
  replies: true,
  reactions: true,
  reactionRemovals: true,
  delete: true,
  messageEdits: true,
};

const TYPING_CAPABILITIES: ChannelCapabilities = {
  actions: true,
  outboundAttachments: ["image", "audio", "video", "file"],
  replies: true,
  typing: true,
  reactions: true,
  reactionRemovals: true,
  delete: true,
  messageEdits: true,
};

export function slack(options: SlackChannelOptions): SlackChannel {
  return new SlackChannel(options);
}

export class SlackChannel implements Channel<SlackSocketEvent> {
  readonly platform = "slack";
  readonly capabilities: ChannelCapabilities;

  private readonly transport: SlackTransport;
  private readonly onError: SlackChannelCommonOptions["onError"];
  private readonly userDirectory: SlackUserDirectory | undefined;
  private readonly mentionIds: readonly string[];
  private readonly threadStatus: string | undefined;
  private running = false;

  constructor(options: SlackChannelOptions) {
    this.onError = options.onError;
    this.userDirectory = options.userDirectory;
    this.mentionIds = options.mentionIds ?? [];
    this.threadStatus = options.threadStatus;
    this.capabilities = options.threadStatus === undefined ? CAPABILITIES : TYPING_CAPABILITIES;

    if (options.transport !== undefined && options.transport !== null) {
      this.transport = options.transport;
      return;
    }

    const webOptions = {
      botToken: options.botToken,
      fetch: options.fetch,
      maximumAttachmentBytes: options.maximumAttachmentBytes,
      timeoutMs: options.timeoutMs,
      persona: options.persona,
      allowedMentionUserIds: options.allowedMentionUserIds,
    };

    this.transport =
      options.appToken === undefined
        ? new SlackWebTransport(webOptions)
        : new SlackSocketTransport({
            ...webOptions,
            appToken: options.appToken,
            onError: (error) => this.reportError(error, { operation: "socket" }),
          });
  }

  splitMessage(message: ChannelMessage): readonly ChannelMessage[] {
    const parts = splitChannelMessage({ message, maximumLength: MAX_MESSAGE_LENGTH });

    const replyToMessageId = message.replyToMessageId;

    if (replyToMessageId === undefined) return parts;

    return parts.map((part) =>
      part.replyToMessageId === undefined ? { ...part, replyToMessageId } : part,
    );
  }

  async loadAttachment(
    event: ChannelMessageEvent<SlackSocketEvent>,
    attachment: ChannelAttachment,
    signal?: AbortSignal,
  ): Promise<ChannelAttachmentData> {
    if (event.raw.type !== "message" && event.raw.type !== "app_mention") {
      throw new TypeError("Slack message raw event is invalid");
    }

    const file = event.raw.files.find((candidate) => candidate.id === attachment.id);

    if (file === undefined) throw new Error(`Slack attachment ${attachment.id} is unavailable`);

    return this.transport.loadAttachment(file, signal);
  }

  async start(handler: ChannelEventHandler<SlackSocketEvent>): Promise<void> {
    if (this.running) throw new Error("Slack channel is already running");

    if (typeof handler !== "function") throw new TypeError("Slack event handler is required");

    this.running = true;

    try {
      await this.transport.start(async (source) => {
        const normalized = normalizeSlackEvent(source, { mentionIds: this.mentionIds });

        if (normalized === undefined || ("sender" in normalized && normalized.sender.bot)) return;

        try {
          const event = await this.withDisplayName(normalized, source);
          await handler(event);
        } catch (error) {
          await this.reportError(error, { operation: "handle", event: source });
        }
      });
    } catch (error) {
      this.running = false;
      throw error;
    }
  }

  async stop(): Promise<void> {
    if (!this.running) return;

    this.running = false;
    await this.transport.stop();
  }

  async send(address: ChannelAddress, message: ChannelMessage): Promise<SentChannelMessage> {
    validateAddress(address);
    const replyTimestamp = validateMessage(message);
    const sent = await this.transport.send(
      address.conversationId,
      replyTimestamp ?? address.threadId,
      message,
    );

    return this.sentMessage(address, sent);
  }

  async sendFiles(address: ChannelAddress, message: SlackFileMessage): Promise<SentChannelMessage> {
    validateAddress(address);

    const { files, ...content } = message;
    validateUploadFiles(files);
    const channelMessage: ChannelMessage = { text: content.text };
    const checked: ChannelMessage = {
      text: content.text.length === 0 ? "\u200b" : content.text,
    };
    const replyTimestamp = validateMessage(
      content.replyToMessageId === undefined
        ? checked
        : { ...checked, replyToMessageId: content.replyToMessageId },
    );
    const sent = await this.transport.sendFiles(
      address.conversationId,
      replyTimestamp ?? address.threadId,
      channelMessage,
      files,
    );

    return this.sentMessage(address, sent);
  }

  async setThreadStatus(address: ChannelAddress, status: string): Promise<void> {
    validateAddress(address);

    if (address.threadId === undefined) {
      throw new TypeError("Slack thread status requires a thread ID");
    }

    if (typeof status !== "string") throw new TypeError("Slack thread status must be a string");

    await this.transport.setThreadStatus(address.conversationId, address.threadId, status);
  }

  async showTyping(address: ChannelAddress): Promise<void> {
    if (this.threadStatus === undefined || address.threadId === undefined) return;

    await this.setThreadStatus(address, this.threadStatus);
  }

  async edit(sent: SlackMessageRef, message: ChannelMessage): Promise<void> {
    const { timestamp } = validateSentMessage(sent);
    validateMessage(message);

    if (message.attachments !== undefined || message.replyToMessageId !== undefined) {
      throw new TypeError("Slack message attachments and replies cannot be edited");
    }

    await this.transport.edit(sent.address.conversationId, timestamp, message);
  }

  async delete(sent: SlackMessageRef): Promise<void> {
    const { timestamp, fileIds } = validateSentMessage(sent);

    if (fileIds.length === 0) await this.transport.delete(sent.address.conversationId, timestamp);
    else await this.transport.delete(sent.address.conversationId, timestamp, fileIds);
  }

  async react(sent: SlackMessageRef, reaction: string): Promise<void> {
    const { timestamp } = validateSentMessage(sent);

    if (typeof reaction !== "string" || reaction.length === 0) {
      throw new TypeError("Slack reaction must not be empty");
    }

    await this.transport.react(sent.address.conversationId, timestamp, reaction);
  }

  async unreact(sent: SlackMessageRef, reaction: string): Promise<void> {
    const { timestamp } = validateSentMessage(sent);

    if (typeof reaction !== "string" || reaction.length === 0) {
      throw new TypeError("Slack reaction must not be empty");
    }

    await this.transport.removeReaction(sent.address.conversationId, timestamp, reaction);
  }

  private sentMessage(address: ChannelAddress, sent: SlackSentMessage): SentChannelMessage {
    const sentAddress: {
      platform: string;
      accountId?: string;
      conversationId: string;
      threadId?: string;
    } = {
      platform: this.platform,
      conversationId: sent.channelId,
    };

    if (address.accountId !== undefined) sentAddress.accountId = address.accountId;

    if (sent.threadTimestamp !== undefined) sentAddress.threadId = sent.threadTimestamp;

    const fileIds = sent.fileIds ?? [];
    return {
      id: [sent.timestamp, ...fileIds].join(":"),
      address: sentAddress,
    };
  }

  private async withDisplayName(
    event: ChannelEvent<SlackSocketEvent>,
    source: SlackSocketEvent,
  ): Promise<ChannelEvent<SlackSocketEvent>> {
    if (
      this.userDirectory === undefined ||
      !("sender" in event) ||
      event.sender.displayName !== undefined
    ) {
      return event;
    }

    try {
      const displayName = await this.userDirectory.displayName(event.sender.id);

      if (displayName === undefined) return event;

      return { ...event, sender: { ...event.sender, displayName } };
    } catch (error) {
      await this.reportError(error, { operation: "handle", event: source });
      return event;
    }
  }

  private reportError(error: unknown, context: SlackChannelErrorContext): Promise<void> {
    return reportChannelError(this.onError, error, context);
  }
}

function validateAddress(address: ChannelAddress): void {
  if (address.platform !== "slack") {
    throw new TypeError(`Slack channel cannot use a ${address.platform} address`);
  }

  validateSlackId(address.conversationId, "Slack conversation ID");

  if (address.threadId !== undefined) {
    validateSlackTimestamp(address.threadId, "Slack thread ID");
  }
}

function validateMessage(message: ChannelMessage): string | undefined {
  validateOutboundChannelMessage(message, {
    platformLabel: "Slack",
    maximumLength: MAX_MESSAGE_LENGTH,
  });

  if (message.replyToMessageId !== undefined) {
    return parseSlackMessageId(message.replyToMessageId).timestamp;
  }

  return undefined;
}

function validateSentMessage(
  sent: SlackMessageRef,
): Readonly<{ timestamp: string; fileIds: readonly string[] }> {
  validateAddress(sent.address);
  return parseSlackMessageId(sent.id);
}

export function slackMessageRef(
  event: ChannelEvent<SlackSocketEvent>,
): SlackMessageRef | undefined {
  const raw = event.raw;
  const timestamp = rawMessageTimestamp(raw);

  if (timestamp === undefined) return undefined;

  const address: {
    platform: string;
    accountId?: string;
    conversationId: string;
    threadId?: string;
  } = { platform: "slack", conversationId: event.conversation.id };

  if (event.accountId !== undefined) address.accountId = event.accountId;

  if (event.conversation.threadId !== undefined) address.threadId = event.conversation.threadId;

  return { id: timestamp, address };
}

function rawMessageTimestamp(raw: SlackSocketEvent): string | undefined {
  switch (raw.type) {
    case "message":
    case "app_mention":
      return raw.timestamp;
    case "command":
      return undefined;
    default:
      return raw.messageTimestamp;
  }
}

function validateUploadFiles(files: readonly SlackUploadFile[]): void {
  if (!Array.isArray(files) || files.length === 0) {
    throw new TypeError("Slack file message requires at least one file");
  }

  for (const file of files) {
    if (typeof file.filename !== "string" || file.filename.length === 0) {
      throw new TypeError("Slack file name must not be empty");
    }

    if (!(file.bytes instanceof Uint8Array)) {
      throw new TypeError("Slack file bytes must be a Uint8Array");
    }
  }
}
