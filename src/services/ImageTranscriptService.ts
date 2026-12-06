import { SpanStatusCode, trace, type Link } from "@opentelemetry/api";
import type { Message, MessageCreateOptions } from "discord.js";
import type { RelayAttachment } from "models/relayMessage";
import type { RuntimeConfig } from "models/runtimeConfig.model";
import type { UpdateConfig } from "repositories/runtimeConfig.repository";
import { tracer } from "../tracing";
import { tracedFetch } from "utils/httpTelemetry";
import { getLogger } from "utils/logger";
import { recordImageTranscript } from "utils/metrics";
import {
  ImageTranscriptView,
  type TranscriptBlock,
} from "views/ImageTranscriptView";
import type { ImageTranscriber } from "./ImageTranscriber";

// Image types OpenRouter accepts as input
const SUPPORTED_CONTENT_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);
// Base64 grows this by a third; keeps requests under provider inline-data limits
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_IMAGES_PER_MESSAGE = 10;

type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

export interface TranscriptRequest {
  threadId: string;
  // The relayed user message in the staff thread
  relayedMessageId: string;
  attachments: RelayAttachment[];
}

interface Deps {
  guildId: string;
  transcriber: ImageTranscriber;
  configRepository: {
    getConfig(guildId: string): Promise<RuntimeConfig>;
    setConfig(guildId: string, changes: UpdateConfig): Promise<RuntimeConfig>;
  };
  toolbarService: {
    sendAboveToolbar(
      threadChannelId: string,
      content: MessageCreateOptions
    ): Promise<Message | null>;
  };
  fetchFn?: FetchFn;
}

export class ImageTranscriptService {
  private logger = getLogger(this.constructor.name);
  private fetchFn: FetchFn;

  constructor(private readonly deps: Deps) {
    this.fetchFn = deps.fetchFn ?? tracedFetch;
  }

  static transcribableImages(attachments: RelayAttachment[]): RelayAttachment[] {
    return attachments
      .filter((a) => {
        const type = a.contentType?.split(";")[0].trim().toLowerCase();
        return type !== undefined && SUPPORTED_CONTENT_TYPES.has(type);
      })
      .slice(0, MAX_IMAGES_PER_MESSAGE);
  }

  /** Fire-and-forget: never throws and never delays the relay. */
  schedule(request: TranscriptRequest): void {
    if (ImageTranscriptService.transcribableImages(request.attachments).length === 0) {
      return;
    }

    // Its own trace, linked to the relay: the relay span ends long before transcription does
    const parent = trace.getActiveSpan()?.spanContext();
    const links: Link[] = parent ? [{ context: parent }] : [];

    tracer.startActiveSpan(
      "image_transcript.run",
      { root: true, links, attributes: { "thread.id": request.threadId } },
      (span) =>
        this.run(request)
          .catch((err) => {
            span.recordException(err instanceof Error ? err : String(err));
            span.setStatus({ code: SpanStatusCode.ERROR });
            this.logger.error(
              { err, threadId: request.threadId, messageId: request.relayedMessageId },
              "Image transcript failed"
            );
          })
          .finally(() => span.end())
    );
  }

  async run(request: TranscriptRequest): Promise<void> {
    const span = trace.getActiveSpan();
    const images = ImageTranscriptService.transcribableImages(request.attachments);
    if (images.length === 0) {
      return;
    }

    span?.setAttribute("image_transcript.images", images.length);

    const config = await this.deps.configRepository.getConfig(this.deps.guildId);
    if (!config.imageTranscripts) {
      span?.setAttribute("image_transcript.outcome", "disabled");
      return;
    }

    const results = await Promise.all(
      images.map((image, index) => this.transcribeOne(image, index + 1))
    );
    const blocks = results.filter((b): b is TranscriptBlock => b !== null);
    span?.setAttribute("image_transcript.transcribed", blocks.length);

    if (blocks.length === 0) {
      span?.setAttribute("image_transcript.outcome", "none_transcribed");
      return;
    }

    const showNotice = !config.imageTranscriptNoticeShown;
    const messages = ImageTranscriptView.buildMessages(blocks, {
      replyToMessageId: request.relayedMessageId,
      totalImages: images.length,
      notice: showNotice
        ? ImageTranscriptView.noticeText(config.prefix)
        : undefined,
    });
    span?.setAttribute("image_transcript.parts", messages.length);

    for (const message of messages) {
      const sent = await this.deps.toolbarService.sendAboveToolbar(
        request.threadId,
        message
      );
      if (!sent) {
        // Thread was closed or deleted while transcribing
        span?.setAttribute("image_transcript.outcome", "thread_closed");
        return;
      }
    }

    span?.setAttribute("image_transcript.outcome", "posted");

    if (showNotice) {
      await this.deps.configRepository.setConfig(this.deps.guildId, {
        imageTranscriptNoticeShown: true,
      });
    }
  }

  private async transcribeOne(
    image: RelayAttachment,
    imageNumber: number
  ): Promise<TranscriptBlock | null> {
    if (image.size !== undefined && image.size > MAX_IMAGE_BYTES) {
      recordImageTranscript("skipped_too_large");
      return null;
    }

    try {
      const res = await this.fetchFn(image.url);
      if (!res.ok) {
        throw new Error(`Image download failed with status ${res.status}`);
      }
      const data = Buffer.from(await res.arrayBuffer());
      if (data.length > MAX_IMAGE_BYTES) {
        recordImageTranscript("skipped_too_large");
        return null;
      }

      const transcript = await this.deps.transcriber.transcribe({
        data,
        contentType: image.contentType!.split(";")[0].trim().toLowerCase(),
      });

      recordImageTranscript("success");
      return { imageNumber, ...transcript };
    } catch (err) {
      recordImageTranscript("failure");
      this.logger.warn(
        { err, name: image.name },
        "Failed to transcribe image, skipping it"
      );
      return null;
    }
  }
}
