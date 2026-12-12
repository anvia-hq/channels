import { describe, expect, it } from "vitest";
import { normalizeSlackEvent, normalizeSlackMessage } from "../src/index.js";
import { slackMessage } from "./helpers.js";

describe("normalizeSlackMessage", () => {
  it("normalizes direct messages", () => {
    const message = slackMessage({
      type: "message",
      channelId: "D1",
      channelType: "im",
      text: "hello",
    });

    expect(normalizeSlackMessage(message)).toEqual({
      type: "message",
      id: "Ev1",
      platform: "slack",
      accountId: "T1",
      conversation: { id: "D1", kind: "direct" },
      sender: { id: "U1", displayName: "Indra", bot: false },
      text: "hello",
      attachments: [],
      mentionedBot: false,
      raw: message,
    });
  });

  it("normalizes image files and accepts file-only messages", () => {
    expect(
      normalizeSlackMessage(
        slackMessage({
          text: "",
          files: [
            {
              id: "F1",
              name: "image.png",
              mediaType: "image/png",
              size: 123,
              privateDownloadUrl: "https://files.slack.com/image.png",
            },
          ],
        }),
      )?.attachments,
    ).toEqual([
      {
        id: "F1",
        type: "image",
        mediaType: "image/png",
        filename: "image.png",
        size: 123,
      },
    ]);
  });

  it("normalizes channel mentions and multiparty threads", () => {
    expect(normalizeSlackMessage(slackMessage())?.mentionedBot).toBe(true);
    expect(
      normalizeSlackMessage(
        slackMessage({
          type: "message",
          channelId: "G1",
          channelType: "mpim",
          threadTimestamp: "1700000000.000000",
        }),
      ),
    ).toMatchObject({
      conversation: {
        id: "G1",
        kind: "group",
        threadId: "1700000000.000000",
      },
      mentionedBot: true,
    });
  });

  it("preserves reply references and normalizes lifecycle events", () => {
    expect(
      normalizeSlackMessage(
        slackMessage({
          timestamp: "1700000001.000002",
          threadTimestamp: "1700000000.000001",
        }),
      ),
    ).toMatchObject({ replyTo: { messageId: "1700000000.000001" } });
    expect(
      normalizeSlackEvent({
        type: "message-deleted",
        eventId: "Ev2",
        teamId: "T1",
        channelId: "C1",
        channelType: "channel",
        messageTimestamp: "1700000001.000002",
        botUserId: "U2",
      }),
    ).toMatchObject({ type: "message-deleted", messageId: "1700000001.000002" });
  });

  it("ignores empty and malformed messages", () => {
    expect(normalizeSlackMessage(slackMessage({ text: "" }))).toBeUndefined();
    expect(normalizeSlackMessage(slackMessage({ channelId: "invalid-id" }))).toBeUndefined();
  });
});

describe("normalizeSlackCommand", () => {
  it("normalizes command socket events", () => {
    expect(
      normalizeSlackEvent({
        type: "command",
        eventId: "trigger-1",
        teamId: "T1",
        channelId: "D1",
        channelType: "im",
        senderId: "U1",
        senderDisplayName: "indra",
        name: "ask",
        text: "hello",
        botUserId: "B1",
      }),
    ).toEqual({
      type: "command",
      id: "trigger-1",
      platform: "slack",
      accountId: "T1",
      conversation: { id: "D1", kind: "direct" },
      sender: { id: "U1", displayName: "indra", bot: false },
      name: "ask",
      text: "hello",
      raw: {
        type: "command",
        eventId: "trigger-1",
        teamId: "T1",
        channelId: "D1",
        channelType: "im",
        senderId: "U1",
        senderDisplayName: "indra",
        name: "ask",
        text: "hello",
        botUserId: "B1",
      },
    });
  });

  it("rejects malformed command socket events", () => {
    const base = {
      type: "command" as const,
      eventId: "trigger-1",
      teamId: "T1",
      channelId: "D1",
      channelType: "im" as const,
      senderId: "U1",
      name: "ask",
      text: "hello",
      botUserId: "B1",
    };

    expect(normalizeSlackEvent({ ...base, eventId: "" })).toBeUndefined();
    expect(normalizeSlackEvent({ ...base, channelId: "bad-channel" })).toBeUndefined();
    expect(normalizeSlackEvent({ ...base, name: "" })).toBeUndefined();
    expect(normalizeSlackEvent({ ...base, senderId: "123" })).toBeUndefined();
  });
});

describe("events without a Slack channel type", () => {
  it("infers the conversation kind from the channel ID without inventing a raw channel type", () => {
    const reaction = (channelId: string) =>
      normalizeSlackEvent({
        type: "reaction",
        eventId: "Ev9",
        teamId: "T1",
        channelId,
        messageTimestamp: "1700000000.000001",
        senderId: "U1",
        reaction: "eyes",
        removed: false,
        botUserId: "U2",
      });

    expect(reaction("D1")).toMatchObject({ conversation: { id: "D1", kind: "direct" } });
    expect(reaction("C1")).toMatchObject({ conversation: { id: "C1", kind: "channel" } });
    expect(reaction("C1")?.raw).not.toHaveProperty("channelType", "channel");
  });
});
