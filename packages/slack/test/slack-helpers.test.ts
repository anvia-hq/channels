import { describe, expect, it, vi } from "vitest";
import {
  createSlackUserDirectory,
  downloadSlackAttachment,
  sanitizeSlackMentions,
} from "../src/index.js";

describe("sanitizeSlackMentions", () => {
  it("escapes control sequences except allowlisted user mentions", () => {
    const text = "<!channel> <!here> <#C1> <@U1> <@U2|ann> <@U3>";

    expect(sanitizeSlackMentions(text, { allowedMentionUserIds: ["U1", "U2"] })).toBe(
      "&lt;!channel&gt; &lt;!here&gt; &lt;#C1&gt; <@U1> <@U2|ann> &lt;@U3&gt;",
    );
    expect(sanitizeSlackMentions("<@U1>")).toBe("&lt;@U1&gt;");
    expect(sanitizeSlackMentions("<@U1|<!channel>>", { allowedMentionUserIds: ["U1"] })).toBe(
      "&lt;@U1|<!channel&gt;>",
    );
  });
});

describe("downloadSlackAttachment", () => {
  const url = "https://files.slack.com/files-pri/T1-F1/chart.png";

  it("downloads bytes with the bot token and no redirects", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(new Uint8Array([7, 8])));

    const bytes = await downloadSlackAttachment(url, { botToken: "xoxb-test", fetch });

    expect([...bytes]).toEqual([7, 8]);
    expect(fetch).toHaveBeenCalledWith(
      url,
      expect.objectContaining({
        redirect: "error",
        headers: { authorization: "Bearer xoxb-test" },
      }),
    );
  });

  it("rejects non-Slack URLs before sending the token", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();

    await expect(
      downloadSlackAttachment("https://evil.example/f.png", { botToken: "xoxb-test", fetch }),
    ).rejects.toThrow(/Slack-controlled/);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("enforces the byte limit", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(
      async () => new Response(new Uint8Array([1, 2, 3, 4])),
    );

    await expect(
      downloadSlackAttachment(url, { botToken: "xoxb-test", fetch, maximumBytes: 3 }),
    ).rejects.toBeInstanceOf(RangeError);
  });
});

describe("createSlackUserDirectory", () => {
  it("shares in-flight lookups, caches until the TTL, and does not cache failures", async () => {
    let now = 0;
    const lookup = vi
      .fn<(userId: string) => Promise<string | undefined>>()
      .mockRejectedValueOnce(new Error("rate limited"))
      .mockResolvedValue("Indra");
    const directory = createSlackUserDirectory({ lookup, ttlMs: 1_000, now: () => now });

    await expect(directory.displayName("U1")).rejects.toThrow("rate limited");
    const [first, second] = await Promise.all([
      directory.displayName("U1"),
      directory.displayName("U1"),
    ]);
    expect([first, second]).toEqual(["Indra", "Indra"]);
    expect(lookup).toHaveBeenCalledTimes(2);

    await directory.displayName("U1");
    expect(lookup).toHaveBeenCalledTimes(2);

    now = 1_001;
    await directory.displayName("U1");
    expect(lookup).toHaveBeenCalledTimes(3);
  });

  it("requires a token or lookup function", () => {
    expect(() => createSlackUserDirectory({})).toThrow(TypeError);
  });
});
