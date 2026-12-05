import { describe, expect, it, mock } from "bun:test";
import {
  OpenRouterImageTranscriber,
  parseTranscript,
} from "services/ImageTranscriber";

function response(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status });
}

function completion(content: string, finishReason = "stop") {
  return { choices: [{ finish_reason: finishReason, message: { content } }] };
}

const image = { data: Buffer.from("png-bytes"), contentType: "image/png" };

describe("parseTranscript", () => {
  it("splits the label line from the body", () => {
    expect(parseTranscript("Discord DM screenshot\n\n**a** · now\n> hi")).toEqual({
      label: "Discord DM screenshot",
      body: "**a** · now\n> hi",
    });
  });

  it("strips markdown from the label", () => {
    expect(parseTranscript("**Receipt**\n\ntotal $4").label).toBe("Receipt");
  });

  it("falls back to a generic label when there's no blank line", () => {
    expect(parseTranscript("just text\nmore")).toEqual({
      label: "Image",
      body: "just text\nmore",
    });
  });
});

describe("OpenRouterImageTranscriber", () => {
  it("sends a text prompt then the image as a data URL, with reasoning off", async () => {
    const fetchFn = mock().mockResolvedValue(
      response(200, completion("Photo\n\n*A cat.*"))
    );
    const transcriber = new OpenRouterImageTranscriber(
      "key-123",
      "test/model",
      "none",
      fetchFn
    );

    const result = await transcriber.transcribe(image);

    expect(result).toEqual({ label: "Photo", body: "*A cat.*" });
    const [url, init] = fetchFn.mock.calls[0];
    expect(url).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(init.headers.Authorization).toBe("Bearer key-123");
    const body = JSON.parse(init.body);
    expect(body.model).toBe("test/model");
    expect(body.reasoning).toEqual({ effort: "none" });
    expect(body.messages[1].content[0]).toEqual({
      type: "text",
      text: "Transcribe this image.",
    });
    expect(body.messages[1].content[1].image_url.url).toBe(
      `data:image/png;base64,${Buffer.from("png-bytes").toString("base64")}`
    );
  });

  it("passes a configured reasoning effort through", async () => {
    const fetchFn = mock().mockResolvedValue(response(200, completion("L\n\nbody")));
    const transcriber = new OpenRouterImageTranscriber("k", "m", "minimal", fetchFn);

    await transcriber.transcribe(image);

    expect(JSON.parse(fetchFn.mock.calls[0][1].body).reasoning).toEqual({
      effort: "minimal",
    });
  });

  it("rejects a transcript cut off by the token limit", async () => {
    const fetchFn = mock().mockResolvedValue(
      response(200, completion("Label\n\npartial", "length"))
    );
    const transcriber = new OpenRouterImageTranscriber("k", "m", "none", fetchFn);

    await expect(transcriber.transcribe(image)).rejects.toThrow("length");
  });

  it("rejects an error response", async () => {
    const fetchFn = mock().mockResolvedValue(
      response(402, { error: { message: "Insufficient credits" } })
    );
    const transcriber = new OpenRouterImageTranscriber("k", "m", "none", fetchFn);

    await expect(transcriber.transcribe(image)).rejects.toThrow("Insufficient credits");
  });

  it("rejects an empty transcript", async () => {
    const fetchFn = mock().mockResolvedValue(response(200, completion("   ")));
    const transcriber = new OpenRouterImageTranscriber("k", "m", "none", fetchFn);

    await expect(transcriber.transcribe(image)).rejects.toThrow("empty");
  });
});
