import { describe, expect, it } from "bun:test";
import { MessageFlags, MessageFlagsBitField } from "discord.js";
import {
  ImageTranscriptView,
  neutralizeLinks,
  splitText,
  type TranscriptBlock,
} from "views/ImageTranscriptView";

function json(message: { components?: readonly unknown[] }) {
  return (message.components ?? []).map((c: any) => c.toJSON());
}

function textOf(component: any): string[] {
  if (component.type === 10) return [component.content];
  return (component.components ?? []).flatMap(textOf);
}

function countComponents(component: any): number {
  return 1 + (component.components ?? []).reduce(
    (n: number, c: any) => n + countComponents(c),
    0
  );
}

const block = (body: string, imageNumber = 1): TranscriptBlock => ({
  imageNumber,
  label: "Discord DM screenshot",
  body,
});

describe("splitText", () => {
  it("returns short text unchanged", () => {
    expect(splitText("hello\nworld", 100)).toEqual(["hello\nworld"]);
  });

  it("splits on line boundaries within the limit", () => {
    const lines = Array.from({ length: 50 }, (_, i) => `line ${i} ${"x".repeat(20)}`);
    const chunks = splitText(lines.join("\n"), 200);

    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(200);
    }
    expect(chunks.join("\n")).toBe(lines.join("\n"));
  });

  it("hard-wraps a single line longer than the limit", () => {
    const chunks = splitText("y".repeat(500), 100);

    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(100);
    }
    expect(chunks.join("")).toBe("y".repeat(500));
  });

  it("closes and reopens a code block a split lands inside", () => {
    const code = Array.from({ length: 40 }, (_, i) => `console.log(${i});`);
    const text = ["intro", "```js", ...code, "```", "outro"].join("\n");

    const chunks = splitText(text, 300);

    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      const fences = chunk.match(/^```/gm) ?? [];
      expect(fences.length % 2).toBe(0);
      expect(chunk.length).toBeLessThanOrEqual(300);
    }
    expect(chunks[1].startsWith("```js\n")).toBe(true);
  });
});

describe("ImageTranscriptView.buildMessages", () => {
  const options = { replyToMessageId: "relayed-1", totalImages: 1 };

  it("builds one silent, mention-free reply to the screenshot", () => {
    const [message, ...rest] = ImageTranscriptView.buildMessages(
      [block("**alice** · Today\n> hi")],
      options
    );

    expect(rest).toHaveLength(0);
    expect(message.reply).toEqual({
      messageReference: "relayed-1",
      failIfNotExists: false,
    });
    expect(message.allowedMentions).toEqual({ parse: [] });

    const flags = new MessageFlagsBitField(message.flags as any);
    expect(flags.has(MessageFlags.IsComponentsV2)).toBe(true);
    expect(flags.has(MessageFlags.SuppressNotifications)).toBe(true);

    const text = json(message).flatMap(textOf).join("\n");
    expect(text).toContain("### 📝 Image transcript\n");
    expect(text).toContain("Auto-generated from 1 image");
    expect(text).toContain("*Discord DM screenshot*\n**alice** · Today\n> hi");
    expect(text).not.toContain("Image 1");
  });

  it("labels each image when there are several", () => {
    const [message] = ImageTranscriptView.buildMessages(
      [block("first", 1), block("third", 3)],
      { ...options, totalImages: 3 }
    );

    const text = json(message).flatMap(textOf).join("\n");
    expect(text).toContain("Auto-generated from 3 images");
    expect(text).toContain("**Image 1** · *Discord DM screenshot*\nfirst");
    expect(text).toContain("**Image 3** · *Discord DM screenshot*\nthird");
  });

  it("puts the notice only on the last part", () => {
    const longBody = Array.from({ length: 300 }, (_, i) => `> message number ${i}`).join("\n");
    const notice = ImageTranscriptView.noticeText("!");

    const messages = ImageTranscriptView.buildMessages([block(longBody)], {
      ...options,
      notice,
    });

    expect(messages.length).toBeGreaterThan(1);
    const texts = messages.map((m) => json(m).flatMap(textOf).join("\n"));
    expect(texts.at(-1)).toContain("`!settings`");
    for (const text of texts.slice(0, -1)) {
      expect(text).not.toContain("Toggle Image Transcripts");
    }
    expect(texts[0]).toContain(`(1/${messages.length})`);
    expect(texts[1]).toContain("*Discord DM screenshot, continued*");
  });

  it("keeps every part within Discord's text and component limits", () => {
    const body = Array.from({ length: 400 }, (_, i) => `- rule ${i}: ${"z".repeat(60)}`).join("\n");
    const blocks = Array.from({ length: 10 }, (_, i) => block(body, i + 1));

    const messages = ImageTranscriptView.buildMessages(blocks, {
      ...options,
      totalImages: 10,
      notice: ImageTranscriptView.noticeText("-"),
    });

    for (const message of messages) {
      const components = json(message);
      const totalText = components.flatMap(textOf).join("").length;
      expect(totalText).toBeLessThanOrEqual(4000);
      const total = components.reduce((n, c) => n + countComponents(c), 0);
      expect(total).toBeLessThanOrEqual(40);
    }
  });
});

describe("neutralizeLinks", () => {
  it("wraps bare URLs in inline code, keeping trailing punctuation outside", () => {
    expect(neutralizeLinks("> claim here: https://free-nitro.example/gift.")).toBe(
      "> claim here: `https://free-nitro.example/gift`."
    );
  });

  it("unwraps masked links so the real address shows", () => {
    expect(neutralizeLinks("[Steam gift](https://steamcommunlty.example/x)")).toBe(
      "Steam gift (`https://steamcommunlty.example/x`)"
    );
  });

  it("strips angle brackets around a URL", () => {
    expect(neutralizeLinks("see <https://a.example/b>")).toBe("see `https://a.example/b`");
  });

  it("handles several URLs on one line", () => {
    expect(neutralizeLinks("http://a.example and https://b.example/c?d=1")).toBe(
      "`http://a.example` and `https://b.example/c?d=1`"
    );
  });

  it("leaves inline code and code blocks alone", () => {
    const text = ["`https://already.example`", "```", "curl https://x.example", "```"].join("\n");
    expect(neutralizeLinks(text)).toBe(text);
  });

  it("is applied to transcript text", () => {
    const [message] = ImageTranscriptView.buildMessages(
      [block("> go to https://scam.example now")],
      { replyToMessageId: "r", totalImages: 1 }
    );
    const text = json(message).flatMap(textOf).join("\n");
    expect(text).toContain("> go to `https://scam.example` now");
  });
});
