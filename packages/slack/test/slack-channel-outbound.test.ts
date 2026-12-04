import { describe, expect, it, vi } from "vitest";
import { slack, slackMessageRef, normalizeSlackEvent } from "../src/index.js";
import type { SlackSocketEvent } from "../src/index.js";
import { fakeTransport, slackMessage } from "./helpers.js";

const address = {
  platform: "slack",
  conversationId: "C1",
  threadId: "1700000000.000001",
} as const;

describe("outbound-only channel", () => {
  it("refuses to start without an app token", async () => {
    const channel = slack({ botToken: "xoxb-test" });

    await expect(channel.start(async () => undefined)).rejects.toThrow(/outbound-only/);
  });
});

describe("message references", () => {
  it("reacts to an inbound message through a reference built from the event", async () => {
    const fake = fakeTransport();
    const channel = slack({ transport: fake.transport });
    const event = normalizeSlackEvent(slackMessage({ timestamp: "1700000005.000009" }));

    const ref = slackMessageRef(event!);
    await channel.react(ref!, ":eyes:");

    expect(ref).toMatchObject({
      id: "1700000005.000009",
      address: { platform: "slack", accountId: "T1", conversationId: "C1" },
    });
    expect(fake.react).toHaveBeenCalledWith("C1", "1700000005.000009", ":eyes:");
  });

  it("derives references from lifecycle events and skips commands", () => {
    const reaction: SlackSocketEvent = {
      type: "reaction",
      eventId: "Ev2",
      teamId: "T1",
      channelId: "D1",
      messageTimestamp: "1700000007.000001",
      senderId: "U1",
      reaction: "eyes",
      removed: false,
      botUserId: "U2",
    };
    const command: SlackSocketEvent = {
      type: "command",
      eventId: "t1",
      teamId: "T1",
      channelId: "C1",
      senderId: "U1",
      name: "ask",
      text: "",
      botUserId: "U2",
    };

    expect(slackMessageRef(normalizeSlackEvent(reaction)!)?.id).toBe("1700000007.000001");
    expect(slackMessageRef(normalizeSlackEvent(command)!)).toBeUndefined();
  });
});

describe("file messages", () => {
  it("uploads raw bytes as one grouped delivery and returns the file-carrying message ID", async () => {
    const fake = fakeTransport();
    const channel = slack({ transport: fake.transport });
    const bytes = new Uint8Array([1, 2, 3]);

    const sent = await channel.sendFiles(address, {
      text: "chart",
      files: [{ filename: "chart.png", bytes }],
    });

    expect(fake.sendFiles).toHaveBeenCalledWith("C1", "1700000000.000001", { text: "chart" }, [
      { filename: "chart.png", bytes },
    ]);
    expect(sent.id).toBe("1700000001.000002:F1");
  });
});

describe("file-only messages", () => {
  it("accepts empty text and rejects malformed files", async () => {
    const fake = fakeTransport();
    const channel = slack({ transport: fake.transport });
    const file = { filename: "a.txt", bytes: new Uint8Array([1]) };

    await channel.sendFiles(address, { text: "", files: [file] });

    expect(fake.sendFiles).toHaveBeenCalledOnce();
    await expect(channel.sendFiles(address, { text: "", files: [] })).rejects.toThrow(TypeError);
    await expect(
      channel.sendFiles(address, { text: "", files: [{ filename: "", bytes: file.bytes }] }),
    ).rejects.toThrow(TypeError);
  });
});

describe("thread status", () => {
  it("does not advertise typing unless a thread status is configured", () => {
    expect(slack({ transport: fakeTransport().transport }).capabilities.typing).toBeUndefined();
    expect(
      slack({ transport: fakeTransport().transport, threadStatus: "Thinking…" }).capabilities
        .typing,
    ).toBe(true);
  });

  it("maps showTyping to the configured assistant thread status", async () => {
    const fake = fakeTransport();
    const channel = slack({ transport: fake.transport, threadStatus: "Thinking…" });

    await channel.showTyping(address);
    await channel.showTyping({ platform: "slack", conversationId: "C1" });

    expect(fake.setThreadStatus).toHaveBeenCalledOnce();
    expect(fake.setThreadStatus).toHaveBeenCalledWith("C1", "1700000000.000001", "Thinking…");
  });

  it("requires a thread for explicit status updates", async () => {
    const channel = slack({ transport: fakeTransport().transport });

    await expect(
      channel.setThreadStatus({ platform: "slack", conversationId: "C1" }, "Working"),
    ).rejects.toThrow(/thread/);
  });
});

describe("sender display names", () => {
  it("fills missing sender names from the user directory and survives lookup failures", async () => {
    const fake = fakeTransport();
    const displayName = vi
      .fn<(userId: string) => Promise<string | undefined>>()
      .mockResolvedValueOnce("Indra Z")
      .mockRejectedValueOnce(new Error("users.info failed"));
    const onError = vi.fn();
    const handler = vi.fn<(event: unknown) => Promise<void>>(async () => undefined);
    const channel = slack({ transport: fake.transport, userDirectory: { displayName }, onError });
    await channel.start(handler);

    await fake.emit(slackMessage({ senderDisplayName: undefined }));
    await fake.emit(
      slackMessage({
        eventId: "Ev2",
        timestamp: "1700000002.000001",
        senderDisplayName: undefined,
      }),
    );
    await fake.emit(slackMessage({ eventId: "Ev3", timestamp: "1700000003.000001" }));

    expect(handler.mock.calls[0]?.[0]).toMatchObject({ sender: { displayName: "Indra Z" } });
    expect(handler.mock.calls[1]?.[0]).toMatchObject({ id: "Ev2" });
    expect(onError).toHaveBeenCalledOnce();
    expect(displayName).toHaveBeenCalledTimes(2);
  });
});

describe("mention detection", () => {
  it("recognises mobile bot-ID mentions and registered agent IDs", async () => {
    const fake = fakeTransport();
    const handler = vi.fn<(event: unknown) => Promise<void>>(async () => undefined);
    const channel = slack({ transport: fake.transport, mentionIds: ["U9"] });
    await channel.start(handler);

    await fake.emit(slackMessage({ type: "message", text: "hi <@U9>" }));
    await fake.emit(
      slackMessage({
        type: "message",
        eventId: "Ev2",
        timestamp: "1700000002.000001",
        text: "hi <@B7>",
        botId: "B7",
      }),
    );
    await fake.emit(
      slackMessage({
        type: "message",
        eventId: "Ev3",
        timestamp: "1700000003.000001",
        text: "hi <@U5>",
      }),
    );

    expect(
      handler.mock.calls.map(([event]) => (event as { mentionedBot: boolean }).mentionedBot),
    ).toEqual([true, true, false]);
  });
});
