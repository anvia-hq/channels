import type { ChannelAttachmentData, ChannelMessage } from "@anvia/channel";

export type SlackChannelType = "channel" | "group" | "im" | "mpim" | "app_home";

export type SlackFile = Readonly<{
  id: string;
  name: string;
  mediaType: string;
  size?: number | undefined;
  privateDownloadUrl: string;
}>;

export type SlackIdentity = Readonly<{
  teamId: string;
  botUserId: string;
  botId?: string | undefined;
}>;

export type SlackPersona = Readonly<{
  username?: string | undefined;
  iconUrl?: string | undefined;
  iconEmoji?: string | undefined;
}>;

export type SlackUploadFile = Readonly<{
  filename: string;
  bytes: Uint8Array;
}>;

export type SlackSocketMessage = Readonly<{
  eventId: string;
  type: "message" | "app_mention";
  teamId: string;
  channelId: string;
  channelType?: SlackChannelType | undefined;
  timestamp: string;
  threadTimestamp?: string | undefined;
  senderId: string;
  senderDisplayName?: string | undefined;
  senderBot: boolean;
  text: string;
  files: readonly SlackFile[];
  botUserId: string;
  botId?: string | undefined;
}>;

export type SlackSocketAction = Readonly<{
  type: "action";
  eventId: string;
  teamId: string;
  channelId: string;
  channelType?: SlackChannelType | undefined;
  messageTimestamp: string;
  threadTimestamp?: string | undefined;
  senderId: string;
  senderDisplayName?: string | undefined;
  actionId: string;
  actionTimestamp: string;
  botUserId: string;
}>;

export type SlackSocketMessageEdited = Readonly<{
  type: "message-edited";
  eventId: string;
  teamId: string;
  channelId: string;
  channelType?: SlackChannelType | undefined;
  messageTimestamp: string;
  threadTimestamp?: string | undefined;
  senderId: string;
  senderDisplayName?: string | undefined;
  senderBot: boolean;
  text: string;
  files: readonly SlackFile[];
  botUserId: string;
}>;

export type SlackSocketMessageDeleted = Readonly<{
  type: "message-deleted";
  eventId: string;
  teamId: string;
  channelId: string;
  channelType?: SlackChannelType | undefined;
  messageTimestamp: string;
  threadTimestamp?: string | undefined;
  botUserId: string;
}>;

export type SlackSocketReaction = Readonly<{
  type: "reaction";
  eventId: string;
  teamId: string;
  channelId: string;
  channelType?: SlackChannelType | undefined;
  messageTimestamp: string;
  threadTimestamp?: string | undefined;
  senderId: string;
  reaction: string;
  removed: boolean;
  botUserId: string;
}>;

export type SlackSocketCommand = Readonly<{
  type: "command";

  eventId: string;
  teamId: string;
  channelId: string;
  channelType?: SlackChannelType | undefined;
  senderId: string;
  senderDisplayName?: string | undefined;

  name: string;

  text: string;
  botUserId: string;
}>;

export type SlackSocketEvent =
  | SlackSocketMessage
  | SlackSocketAction
  | SlackSocketCommand
  | SlackSocketMessageEdited
  | SlackSocketMessageDeleted
  | SlackSocketReaction;

export type SlackSentMessage = Readonly<{
  fileIds?: readonly string[] | undefined;
  channelId: string;
  timestamp: string;
  threadTimestamp?: string | undefined;
}>;

export type SlackTransportHandler = (event: SlackSocketEvent) => Promise<void>;

export interface SlackTransport {
  start(handler: SlackTransportHandler): Promise<void>;
  stop(): Promise<void>;
  send(
    channelId: string,
    threadTimestamp: string | undefined,
    message: ChannelMessage,
  ): Promise<SlackSentMessage>;
  edit(channelId: string, timestamp: string, message: ChannelMessage): Promise<void>;
  delete(channelId: string, timestamp: string, fileIds?: readonly string[]): Promise<void>;
  react(channelId: string, timestamp: string, reaction: string): Promise<void>;
  removeReaction(channelId: string, timestamp: string, reaction: string): Promise<void>;
  sendFiles(
    channelId: string,
    threadTimestamp: string | undefined,
    message: ChannelMessage,
    files: readonly SlackUploadFile[],
  ): Promise<SlackSentMessage>;
  setThreadStatus(channelId: string, threadTimestamp: string, status: string): Promise<void>;
  loadAttachment(file: SlackFile, signal?: AbortSignal): Promise<ChannelAttachmentData>;
}
