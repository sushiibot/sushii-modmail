import { getLogger } from "utils/logger";

export interface ImageInput {
  data: Buffer;
  contentType: string;
}

export interface ImageTranscript {
  // Short description of what the image is, e.g. "Discord DM screenshot"
  label: string;
  // Discord markdown
  body: string;
}

export interface ImageTranscriber {
  /** Throws on any failure, including truncated output. */
  transcribe(image: ImageInput): Promise<ImageTranscript>;
}

export const TRANSCRIPT_SYSTEM_PROMPT = `You transcribe images that users send to a Discord server's moderation team. Staff read your output inside Discord and search it later, so it must contain the image's exact words.

Output format:
Line 1: a short plain-text label for what the image is, under 60 characters. Examples: "Discord DM screenshot", "Instagram comments screenshot", "Server rules screenshot", "Photo, no readable text".
Line 2: empty.
Line 3 onward: the transcription.

Transcription rules:
- Copy every piece of readable text verbatim, in its original language. Never translate, summarize, fix spelling, or guess. Write [unreadable] for text you cannot read.
- Use Discord markdown to keep the structure:
  - Chat messages: a line "**username** · timestamp" (omit the timestamp if none is shown), then each message from that person on its own line starting with "> ".
  - Replies or quoted messages inside a chat: put "-# replying to username: quoted text" above the reply.
  - Lists as "- " items, numbered lists as "1. ", section titles as "### ".
  - Code, commands, or terminal output inside \`\`\` code blocks.
- Keep usernames and other text exactly as written, including underscores and asterisks. Do not add backslashes.
- Write mentions as plain text as shown in the image (@name, #channel), never as <@id>, <#id> or <@&id> syntax.
- Write links exactly as the visible text shows them. Never use [text](url) masked link syntax.
- Leave out interface elements with no information: buttons, navigation bars, input placeholders, phone status bars.
- If the image has no readable text, write a single sentence describing it, in italics.
- Output nothing besides the label, the empty line, and the transcription.`;

const MAX_OUTPUT_TOKENS = 8000;
const REQUEST_TIMEOUT_MS = 90_000;
const MAX_LABEL_LENGTH = 80;

type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

export type ReasoningEffort = "none" | "minimal" | "low" | "medium" | "high";

interface ChatCompletionResponse {
  choices?: {
    finish_reason?: string | null;
    message?: { content?: string | null };
  }[];
  error?: { message?: string };
}

export class OpenRouterImageTranscriber implements ImageTranscriber {
  private logger = getLogger(this.constructor.name);

  constructor(
    private readonly apiKey: string,
    private readonly model: string,
    private readonly reasoningEffort: ReasoningEffort = "none",
    private readonly fetchFn: FetchFn = fetch
  ) {}

  async transcribe(image: ImageInput): Promise<ImageTranscript> {
    const dataUrl = `data:${image.contentType};base64,${image.data.toString("base64")}`;

    const res = await this.fetchFn(
      "https://openrouter.ai/api/v1/chat/completions",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: this.model,
          max_tokens: MAX_OUTPUT_TOKENS,
          temperature: 0,
          reasoning: { effort: this.reasoningEffort },
          messages: [
            { role: "system", content: TRANSCRIPT_SYSTEM_PROMPT },
            {
              role: "user",
              content: [
                { type: "text", text: "Transcribe this image." },
                { type: "image_url", image_url: { url: dataUrl } },
              ],
            },
          ],
        }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      }
    );

    const json = (await res.json().catch(() => null)) as ChatCompletionResponse | null;

    if (!res.ok) {
      throw new Error(
        `OpenRouter request failed with status ${res.status}: ${json?.error?.message ?? "no error message"}`
      );
    }

    const choice = json?.choices?.[0];
    // A 200 with finish_reason "length" is a cut-off transcript, not a short one.
    if (choice?.finish_reason !== "stop") {
      throw new Error(
        `OpenRouter transcript did not finish (finish_reason: ${choice?.finish_reason ?? "missing"})`
      );
    }

    const content = choice.message?.content?.trim();
    if (!content) {
      throw new Error("OpenRouter returned an empty transcript");
    }

    this.logger.debug(
      { model: this.model, length: content.length },
      "Image transcribed"
    );

    return parseTranscript(content);
  }
}

export function parseTranscript(content: string): ImageTranscript {
  const trimmed = content.trim();
  const match = /^([^\n]*)\n[ \t]*\n([\s\S]+)$/.exec(trimmed);

  if (!match) {
    return { label: "Image", body: trimmed };
  }

  const label =
    match[1]
      .replace(/[*_~`|#>\\]/g, "")
      .trim()
      .slice(0, MAX_LABEL_LENGTH) || "Image";

  return { label, body: match[2].trim() };
}
