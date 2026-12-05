import {
  ContainerBuilder,
  MessageFlags,
  SeparatorBuilder,
  TextDisplayBuilder,
  type MessageCreateOptions,
} from "discord.js";
import { HexColor } from "./Color";

export interface TranscriptBlock {
  // 1-based position among the message's images, shown when there are several
  imageNumber: number;
  label: string;
  body: string;
}

// Discord caps all text displays in one message at 4000 characters
const MESSAGE_TEXT_BUDGET = 3900;
// Room for the header, which isn't final until the part count is known
const HEADER_RESERVE = 120;
const MAX_CHUNK_LENGTH = 3000;
// Each segment costs a separator and a text display; stays far under 40 components
const MAX_SEGMENTS_PER_MESSAGE = 12;

interface Segment {
  text: string;
}

export class ImageTranscriptView {
  static noticeText(prefix: string): string {
    return `-# ℹ️ Image transcripts are on by default. To turn them off, run \`${prefix}settings\` and click **Toggle Image Transcripts**. This note only shows once.`;
  }

  static buildMessages(
    blocks: TranscriptBlock[],
    options: { replyToMessageId: string; totalImages: number; notice?: string }
  ): MessageCreateOptions[] {
    const showNumbers = options.totalImages > 1;
    const segments: Segment[] = blocks.flatMap((block) =>
      splitText(neutralizeLinks(block.body), MAX_CHUNK_LENGTH).map((chunk, i) => {
        const name = showNumbers ? `**Image ${block.imageNumber}** · ` : "";
        const label = i === 0 ? `*${block.label}*` : `*${block.label}, continued*`;
        return { text: `${name}${label}\n${chunk}` };
      })
    );

    const noticeLength = options.notice ? options.notice.length : 0;
    const budget = MESSAGE_TEXT_BUDGET - HEADER_RESERVE - noticeLength;

    const parts: Segment[][] = [];
    let current: Segment[] = [];
    let currentLength = 0;

    for (const segment of segments) {
      const full =
        current.length >= MAX_SEGMENTS_PER_MESSAGE ||
        currentLength + segment.text.length > budget;
      if (current.length > 0 && full) {
        parts.push(current);
        current = [];
        currentLength = 0;
      }
      current.push(segment);
      currentLength += segment.text.length;
    }
    if (current.length > 0) {
      parts.push(current);
    }

    const imageCount =
      options.totalImages === 1 ? "1 image" : `${options.totalImages} images`;

    return parts.map((part, index) => {
      const partLabel = parts.length > 1 ? ` (${index + 1}/${parts.length})` : "";
      const container = new ContainerBuilder().setAccentColor(HexColor.Gray);

      container.addTextDisplayComponents(
        new TextDisplayBuilder().setContent(
          `### 📝 Image transcript${partLabel}\n-# Auto-generated from ${imageCount} · may contain mistakes`
        )
      );

      for (const segment of part) {
        container.addSeparatorComponents(new SeparatorBuilder());
        container.addTextDisplayComponents(
          new TextDisplayBuilder().setContent(segment.text)
        );
      }

      if (options.notice && index === parts.length - 1) {
        container.addSeparatorComponents(new SeparatorBuilder());
        container.addTextDisplayComponents(
          new TextDisplayBuilder().setContent(options.notice)
        );
      }

      return {
        components: [container],
        flags: [MessageFlags.IsComponentsV2, MessageFlags.SuppressNotifications],
        allowedMentions: { parse: [] },
        reply: {
          messageReference: options.replyToMessageId,
          failIfNotExists: false,
        },
      };
    });
  }
}

const MASKED_LINK = /\[([^\]]*)\]\(\s*<?(https?:\/\/[^\s)>]+)>?\s*\)/gi;
const BARE_URL = /<?(https?:\/\/[^\s<>`]+?)>?(?=[.,!?;:)\]]*(?:\s|$))/gi;

/**
 * Wraps URLs in inline code so screenshots of scam links can't become
 * clickable, and unwraps masked links so the real address is visible.
 * Code blocks and existing inline code are left alone.
 */
export function neutralizeLinks(text: string): string {
  let inFence = false;

  return text
    .split("\n")
    .map((line) => {
      if (/^\s*```/.test(line)) {
        inFence = !inFence;
        return line;
      }
      if (inFence) {
        return line;
      }

      return line
        .split(/(`[^`]*`)/)
        .map((part, i) => {
          if (i % 2 === 1) {
            return part;
          }
          return part
            .replace(MASKED_LINK, (_m, label: string, url: string) =>
              label.trim() ? `${label} (${url})` : url
            )
            .replace(BARE_URL, (_m, url: string) => `\`${url}\``);
        })
        .join("");
    })
    .join("\n");
}

/**
 * Splits on line boundaries into chunks of at most `maxLength`, closing and
 * reopening a ``` code block that a split lands inside so each chunk renders
 * on its own.
 */
export function splitText(text: string, maxLength: number): string[] {
  if (text.length <= maxLength) {
    return [text];
  }

  const fenceReserve = 8;
  const limit = maxLength - fenceReserve;
  const lines = text
    .split("\n")
    .flatMap((line) => hardWrap(line, limit));

  const chunks: string[] = [];
  let current: string[] = [];
  let currentLength = 0;
  let openFence: string | null = null;
  let fenceAtChunkStart: string | null = null;

  const flush = () => {
    let chunk = current.join("\n");
    if (fenceAtChunkStart !== null) {
      chunk = `${fenceAtChunkStart}\n${chunk}`;
    }
    if (openFence !== null) {
      chunk += "\n```";
    }
    chunks.push(chunk);
    fenceAtChunkStart = openFence;
    current = [];
    currentLength = 0;
  };

  for (const line of lines) {
    const added = line.length + (current.length > 0 ? 1 : 0);
    if (current.length > 0 && currentLength + added > limit) {
      flush();
    }
    current.push(line);
    currentLength += line.length + (current.length > 1 ? 1 : 0);

    const fence = /^\s*(```\S*)/.exec(line);
    if (fence) {
      openFence = openFence === null ? fence[1] : null;
    }
  }

  if (current.length > 0) {
    flush();
  }

  return chunks;
}

function hardWrap(line: string, limit: number): string[] {
  if (line.length <= limit) {
    return [line];
  }
  const pieces: string[] = [];
  for (let i = 0; i < line.length; i += limit) {
    pieces.push(line.slice(i, i + limit));
  }
  return pieces;
}
