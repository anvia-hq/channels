import type {
  ChannelActionEvent,
  ChannelCommandEvent,
  ChannelConversation,
  ChannelConversationKind,
  ChannelEvent,
  ChannelMessageEvent,
} from "@anvia/channel";
import { isChannelActionId } from "@anvia/channel";
import { attachmentTypeFromMediaType } from "@anvia/channel/adapter";
import type { Mutable } from "@anvia/channel/adapter";
import { isSlackId, isSlackTimestamp } from "./identifiers.js";
import type {
  SlackSocketAction,
  SlackSocketCommand,
  SlackSocketEvent,
  SlackSocketMessage,
  SlackSocketMessageDeleted,
  SlackSocketMessageEdited,
  SlackSocketReaction,
} from "./types.js";

const SLACK_CHANNEL_TYPES = new Set(["channel", "group", "im", "mpim", "app_home"]);

export type SlackNormalizeOptions = Readonly<{
  mentionIds?: readonly string[] | undefined;
}>;

export function normalizeSlackEvent(
  event: SlackSocketEvent,
  options: SlackNormalizeOptions = {},
): ChannelEvent<SlackSocketEvent> | undefined {
  if (event.type === "action") return normalizeSlackAction(event);

  if (event.type === "command") return normalizeSlackCommand(event);

  if (event.type === "message-edited") return normalizeSlackEdit(event);

  if (event.type === "message-deleted") return normalizeSlackDelete(event);

  if (event.type === "reaction") return normalizeSlackReaction(event);

  return normalizeSlackMessage(event, options);
}

export function normalizeSlackCommand(
  command: SlackSocketCommand,
): ChannelCommandEvent<SlackSocketEvent> | undefined {
  if (!validSlackCommand(command)) return undefined;

  return {
    type: "command",
    id: command.eventId,
    platform: "slack",
    accountId: command.teamId,
    conversation: conversation(
      command.channelId,
      conversationKind(command.channelType, command.channelId),
      undefined,
    ),
    sender: sender(command.senderId, false, command.senderDisplayName),
    name: command.name,
    text: command.text,
    raw: command,
  };
}

export function normalizeSlackMessage(
  message: SlackSocketMessage,
  options: SlackNormalizeOptions = {},
): ChannelMessageEvent<SlackSocketMessage> | undefined {
  if (!validSlackMessage(message) || (message.text.length === 0 && message.files.length === 0)) {
    return undefined;
  }

  const event: Mutable<ChannelMessageEvent<SlackSocketMessage>> = {
    type: "message",
    id: message.eventId,
    platform: "slack",
    accountId: message.teamId,
    conversation: conversation(
      message.channelId,
      conversationKind(message.channelType, message.channelId),
      message.threadTimestamp,
    ),
    sender: sender(message.senderId, message.senderBot, message.senderDisplayName),
    text: message.text,
    attachments: message.files.map(normalizedFile),
    mentionedBot:
      message.type === "app_mention" || mentionsAny(message.text, mentionIds(message, options)),
    raw: message,
  };

  if (message.threadTimestamp !== undefined && message.threadTimestamp !== message.timestamp) {
    event.replyTo = { messageId: message.threadTimestamp };
  }

  return event;
}

export function normalizeSlackAction(
  action: SlackSocketAction,
): ChannelActionEvent<SlackSocketAction> | undefined {
  if (!validSlackAction(action)) return undefined;

  return {
    type: "action",
    id: action.eventId,
    platform: "slack",
    accountId: action.teamId,
    conversation: conversation(
      action.channelId,
      conversationKind(action.channelType, action.channelId),
      action.threadTimestamp,
    ),
    sender: sender(action.senderId, false, action.senderDisplayName),
    messageId: action.messageTimestamp,
    actionId: action.actionId,
    raw: action,
  };
}

function normalizeSlackEdit(
  event: SlackSocketMessageEdited,
): ChannelEvent<SlackSocketMessageEdited> | undefined {
  if (
    !validLifecycleBase(event) ||
    !isSlackId(event.senderId) ||
    typeof event.text !== "string" ||
    typeof event.senderBot !== "boolean" ||
    (event.senderDisplayName !== undefined && typeof event.senderDisplayName !== "string") ||
    !Array.isArray(event.files) ||
    !event.files.every(validFile)
  ) {
    return undefined;
  }

  return {
    type: "message-edited",
    id: event.eventId,
    platform: "slack",
    accountId: event.teamId,
    conversation: eventConversation(event),
    sender: sender(event.senderId, event.senderBot, event.senderDisplayName),
    messageId: event.messageTimestamp,
    text: event.text,
    attachments: event.files.map(normalizedFile),
    raw: event,
  };
}

function normalizeSlackDelete(
  event: SlackSocketMessageDeleted,
): ChannelEvent<SlackSocketMessageDeleted> | undefined {
  if (!validLifecycleBase(event)) return undefined;

  return {
    type: "message-deleted",
    id: event.eventId,
    platform: "slack",
    accountId: event.teamId,
    conversation: eventConversation(event),
    messageId: event.messageTimestamp,
    raw: event,
  };
}

function normalizeSlackReaction(
  event: SlackSocketReaction,
): ChannelEvent<SlackSocketReaction> | undefined {
  if (
    !validLifecycleBase(event) ||
    !isSlackId(event.senderId) ||
    typeof event.reaction !== "string" ||
    event.reaction.length === 0 ||
    typeof event.removed !== "boolean"
  ) {
    return undefined;
  }

  return {
    type: "reaction",
    id: event.eventId,
    platform: "slack",
    accountId: event.teamId,
    conversation: eventConversation(event),
    sender: { id: event.senderId, bot: event.senderId === event.botUserId },
    messageId: event.messageTimestamp,
    reaction: event.reaction,
    removed: event.removed,
    raw: event,
  };
}

function validLifecycleBase(
  event: SlackSocketMessageEdited | SlackSocketMessageDeleted | SlackSocketReaction,
): boolean {
  return (
    typeof event.eventId === "string" &&
    event.eventId.length > 0 &&
    isSlackId(event.teamId) &&
    isSlackId(event.channelId) &&
    validChannelType(event.channelType) &&
    isSlackTimestamp(event.messageTimestamp) &&
    (event.threadTimestamp === undefined || isSlackTimestamp(event.threadTimestamp)) &&
    isSlackId(event.botUserId)
  );
}

function eventConversation(
  event: SlackSocketMessageEdited | SlackSocketMessageDeleted | SlackSocketReaction,
): ChannelConversation {
  return conversation(
    event.channelId,
    conversationKind(event.channelType, event.channelId),
    event.threadTimestamp,
  );
}

function normalizedFile(file: SlackSocketMessage["files"][number]) {
  const attachment: {
    id: string;
    type: "image" | "audio" | "video" | "file";
    mediaType: string;
    filename: string;
    size?: number;
  } = {
    id: file.id,
    type: attachmentTypeFromMediaType(file.mediaType),
    mediaType: file.mediaType,
    filename: file.name,
  };

  if (file.size !== undefined) attachment.size = file.size;

  return attachment;
}

function mentionIds(message: SlackSocketMessage, options: SlackNormalizeOptions): string[] {
  const ids = [message.botUserId];

  if (options.mentionIds !== undefined) ids.push(...options.mentionIds);

  if (message.botId !== undefined) ids.push(message.botId);

  return ids;
}

function mentionsAny(text: string, ids: readonly string[]): boolean {
  return ids.some((id) => text.includes(`<@${id}>`) || text.includes(`<@${id}|`));
}

function conversation(
  id: string,
  kind: ChannelConversationKind,
  threadId?: string,
): ChannelConversation {
  if (threadId === undefined) return { id, kind };

  return { id, kind, threadId };
}

function sender(id: string, bot: boolean, displayName?: string) {
  if (displayName === undefined) return { id, bot };

  return { id, displayName, bot };
}

function validSlackCommand(command: SlackSocketCommand): boolean {
  return (
    command.type === "command" &&
    typeof command.eventId === "string" &&
    command.eventId.length > 0 &&
    isSlackId(command.teamId) &&
    isSlackId(command.channelId) &&
    validChannelType(command.channelType) &&
    isSlackId(command.senderId) &&
    (command.senderDisplayName === undefined || typeof command.senderDisplayName === "string") &&
    typeof command.name === "string" &&
    command.name.length > 0 &&
    typeof command.text === "string" &&
    isSlackId(command.botUserId)
  );
}

function validSlackAction(action: SlackSocketAction): boolean {
  return (
    action.type === "action" &&
    typeof action.eventId === "string" &&
    action.eventId.length > 0 &&
    isSlackId(action.teamId) &&
    isSlackId(action.channelId) &&
    validChannelType(action.channelType) &&
    isSlackTimestamp(action.messageTimestamp) &&
    (action.threadTimestamp === undefined || isSlackTimestamp(action.threadTimestamp)) &&
    isSlackId(action.senderId) &&
    (action.senderDisplayName === undefined || typeof action.senderDisplayName === "string") &&
    isChannelActionId(action.actionId) &&
    isSlackTimestamp(action.actionTimestamp) &&
    isSlackId(action.botUserId)
  );
}

function conversationKind(
  channelType: SlackSocketMessage["channelType"],
  channelId: string,
): ChannelConversationKind {
  if (channelType === undefined) return channelId.startsWith("D") ? "direct" : "channel";

  if (channelType === "im" || channelType === "app_home") return "direct";

  if (channelType === "mpim") return "group";

  return "channel";
}

function validChannelType(channelType: SlackSocketMessage["channelType"]): boolean {
  return channelType === undefined || SLACK_CHANNEL_TYPES.has(channelType);
}

function validSlackMessage(message: SlackSocketMessage): boolean {
  return (
    typeof message.eventId === "string" &&
    message.eventId.length > 0 &&
    (message.type === "message" || message.type === "app_mention") &&
    isSlackId(message.teamId) &&
    isSlackId(message.channelId) &&
    isSlackTimestamp(message.timestamp) &&
    (message.threadTimestamp === undefined || isSlackTimestamp(message.threadTimestamp)) &&
    isSlackId(message.senderId) &&
    (message.senderDisplayName === undefined || typeof message.senderDisplayName === "string") &&
    typeof message.senderBot === "boolean" &&
    typeof message.text === "string" &&
    Array.isArray(message.files) &&
    message.files.every(validFile) &&
    isSlackId(message.botUserId)
  );
}

function validFile(file: SlackSocketMessage["files"][number]): boolean {
  return (
    typeof file.id === "string" &&
    file.id.length > 0 &&
    typeof file.name === "string" &&
    file.name.length > 0 &&
    typeof file.mediaType === "string" &&
    file.mediaType.length > 0 &&
    (file.size === undefined || (Number.isSafeInteger(file.size) && file.size >= 0)) &&
    typeof file.privateDownloadUrl === "string"
  );
}
