import type { ChannelAttachmentData, ChannelMessage } from "@anvia/channel";
import { isRecord } from "@anvia/channel/adapter";
import type { Mutable } from "@anvia/channel/adapter";
import { ignoreSlackMissing } from "./file-delivery.js";
import { isSlackDownloadUrl, isSlackId, isSlackTimestamp } from "./identifiers.js";
import {
  createSlackWebClient,
  sanitizeSlackMessage,
  slackMessageBody,
} from "./slack-web-client.js";
import type { SlackWebClient } from "./slack-web-client.js";
import type {
  SlackPersona,
  SlackSentMessage,
  SlackTransport,
  SlackTransportHandler,
  SlackUploadFile,
} from "./types.js";

export { slackMessageBody };
export type { SlackWebClient };

export const DEFAULT_MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;

export type SlackWebTransportOptions = Readonly<{
  botToken: string;
  fetch?: typeof globalThis.fetch | undefined;
  maximumAttachmentBytes?: number | undefined;
  timeoutMs?: number | undefined;
  persona?: SlackPersona | undefined;
  allowedMentionUserIds?: readonly string[] | undefined;
}>;

export class SlackWebTransport implements SlackTransport {
  protected readonly web: SlackWebClient;
  protected readonly maximumAttachmentBytes: number;
  protected readonly allowedMentionUserIds: readonly string[];

  constructor(options: SlackWebTransportOptions, webClient?: SlackWebClient) {
    validateToken(options.botToken, "Slack bot token");
    this.web =
      webClient ??
      createSlackWebClient(options.botToken, {
        fetch: options.fetch,
        timeoutMs: options.timeoutMs,
        persona: options.persona,
      });
    this.maximumAttachmentBytes = options.maximumAttachmentBytes ?? DEFAULT_MAX_ATTACHMENT_BYTES;
    this.allowedMentionUserIds = options.allowedMentionUserIds ?? [];

    if (!Number.isSafeInteger(this.maximumAttachmentBytes) || this.maximumAttachmentBytes <= 0) {
      throw new TypeError("Slack maximum attachment size must be a positive integer");
    }
  }

  async start(_handler: SlackTransportHandler): Promise<void> {
    throw new Error("Slack channel is outbound-only; provide an appToken to receive events");
  }

  async stop(): Promise<void> {}

  async send(
    channelId: string,
    threadTimestamp: string | undefined,
    message: ChannelMessage,
  ): Promise<SlackSentMessage> {
    const sanitized = sanitizeSlackMessage(message, this.allowedMentionUserIds);

    if ((message.attachments?.length ?? 0) > 0) {
      return this.web.postFileMessage(
        channelId,
        threadTimestamp,
        sanitized,
        this.maximumAttachmentBytes,
      );
    }

    return sentMessage(
      await this.web.postMessage(channelId, threadTimestamp, sanitized),
      threadTimestamp,
    );
  }

  async sendFiles(
    channelId: string,
    threadTimestamp: string | undefined,
    message: ChannelMessage,
    files: readonly SlackUploadFile[],
  ): Promise<SlackSentMessage> {
    if (files.length === 0) throw new TypeError("Slack file message requires files");

    for (const file of files) {
      if (file.bytes.byteLength > this.maximumAttachmentBytes) {
        throw new RangeError(
          `Slack attachment must not exceed ${this.maximumAttachmentBytes} bytes`,
        );
      }
    }

    return this.web.postFiles(
      channelId,
      threadTimestamp,
      sanitizeSlackMessage(message, this.allowedMentionUserIds),
      files,
    );
  }

  async setThreadStatus(channelId: string, threadTimestamp: string, status: string): Promise<void> {
    await this.web.setThreadStatus(channelId, threadTimestamp, status);
  }

  async edit(channelId: string, timestamp: string, message: ChannelMessage): Promise<void> {
    await this.web.updateMessage(
      channelId,
      timestamp,
      sanitizeSlackMessage(message, this.allowedMentionUserIds),
    );
  }

  async delete(channelId: string, timestamp: string, fileIds?: readonly string[]): Promise<void> {
    if (fileIds === undefined || fileIds.length === 0) {
      await this.web.deleteMessage(channelId, timestamp);
      return;
    }

    const results = await Promise.allSettled(
      fileIds.map((fileId) =>
        ignoreSlackMissing(() => this.web.deleteFile(fileId), "file_not_found"),
      ),
    );
    const failures: unknown[] = results.flatMap((result) =>
      result.status === "rejected" ? [result.reason] : [],
    );

    try {
      await ignoreSlackMissing(
        () => this.web.deleteMessage(channelId, timestamp),
        "message_not_found",
      );
    } catch (error) {
      failures.push(error);
    }

    if (failures.length > 0) {
      throw new AggregateError(failures, "Slack message deletion was incomplete");
    }
  }

  async react(channelId: string, timestamp: string, reaction: string): Promise<void> {
    await this.web.addReaction(channelId, timestamp, reaction.replace(/^:|:$/g, ""));
  }

  async removeReaction(channelId: string, timestamp: string, reaction: string): Promise<void> {
    await this.web.removeReaction(channelId, timestamp, reaction.replace(/^:|:$/g, ""));
  }

  async loadAttachment(
    file: Parameters<SlackTransport["loadAttachment"]>[0],
    signal?: AbortSignal,
  ): Promise<ChannelAttachmentData> {
    if (file.size !== undefined && file.size > this.maximumAttachmentBytes) {
      throw new RangeError(`Slack attachment must not exceed ${this.maximumAttachmentBytes} bytes`);
    }

    if (!isSlackDownloadUrl(file.privateDownloadUrl)) {
      throw new TypeError("Slack attachment download URL is not a Slack-controlled HTTPS URL");
    }

    const bytes = await this.web.downloadFile(
      file.privateDownloadUrl,
      this.maximumAttachmentBytes,
      signal,
    );
    return { type: "data", data: Buffer.from(bytes).toString("base64") };
  }
}

function sentMessage(value: unknown, fallbackThread: string | undefined): SlackSentMessage {
  if (!isRecord(value) || !isSlackId(value.channel) || !isSlackTimestamp(value.ts)) {
    throw new TypeError("Slack chat.postMessage response is invalid");
  }

  const responseThread =
    isRecord(value.message) && isSlackTimestamp(value.message.thread_ts)
      ? value.message.thread_ts
      : fallbackThread;
  const sent: Mutable<SlackSentMessage> = {
    channelId: value.channel,
    timestamp: value.ts,
  };

  if (responseThread !== undefined) sent.threadTimestamp = responseThread;

  return sent;
}

export function validateToken(value: string, label: string): void {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new TypeError(`${label} must not be empty`);
  }
}
