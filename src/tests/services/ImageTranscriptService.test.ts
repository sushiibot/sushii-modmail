import { beforeEach, describe, expect, it, mock } from "bun:test";
import { ImageTranscriptService } from "services/ImageTranscriptService";
import { RuntimeConfig } from "models/runtimeConfig.model";

const guildId = "123";

function configWith(overrides: Partial<RuntimeConfig>): RuntimeConfig {
  return Object.assign(Object.create(RuntimeConfig.prototype), {
    ...RuntimeConfig.default(guildId),
    ...overrides,
  });
}

const png = (name: string, size = 100) => ({
  name,
  url: `https://cdn.example/${name}`,
  contentType: "image/png",
  size,
});

describe("ImageTranscriptService", () => {
  let transcriber: any;
  let configRepository: any;
  let toolbarService: any;
  let fetchFn: any;
  let service: ImageTranscriptService;

  const request = (attachments: any[]) => ({
    threadId: "thread-1",
    relayedMessageId: "relayed-1",
    attachments,
  });

  beforeEach(() => {
    transcriber = {
      transcribe: mock().mockResolvedValue({ label: "Screenshot", body: "> hi" }),
    };
    configRepository = {
      getConfig: mock().mockResolvedValue(configWith({ imageTranscriptNoticeShown: true })),
      setConfig: mock().mockResolvedValue(undefined),
    };
    toolbarService = {
      sendAboveToolbar: mock().mockResolvedValue({ id: "sent" }),
    };
    fetchFn = mock().mockImplementation(async () => new Response("bytes"));

    service = new ImageTranscriptService({
      guildId,
      transcriber,
      configRepository,
      toolbarService,
      fetchFn,
    });
  });

  it("only picks supported image types, up to 10", () => {
    const attachments = [
      png("a.png"),
      { name: "b.jpg", url: "u", contentType: "image/jpeg; charset=binary" },
      { name: "c.mp4", url: "u", contentType: "video/mp4" },
      { name: "d.svg", url: "u", contentType: "image/svg+xml" },
      { name: "e.txt", url: "u" },
      ...Array.from({ length: 12 }, (_, i) => png(`f${i}.png`)),
    ];

    const picked = ImageTranscriptService.transcribableImages(attachments);

    expect(picked.map((a) => a.name).slice(0, 3)).toEqual(["a.png", "b.jpg", "f0.png"]);
    expect(picked).toHaveLength(10);
  });

  it("does nothing without images, before reading config", async () => {
    await service.run(request([{ name: "v.mp4", url: "u", contentType: "video/mp4" }]));

    expect(configRepository.getConfig).not.toHaveBeenCalled();
    expect(toolbarService.sendAboveToolbar).not.toHaveBeenCalled();
  });

  it("does nothing when the server turned transcripts off", async () => {
    configRepository.getConfig.mockResolvedValue(configWith({ imageTranscripts: false }));

    await service.run(request([png("a.png")]));

    expect(transcriber.transcribe).not.toHaveBeenCalled();
    expect(toolbarService.sendAboveToolbar).not.toHaveBeenCalled();
  });

  it("posts the transcript above the toolbar in the thread", async () => {
    await service.run(request([png("a.png")]));

    expect(transcriber.transcribe).toHaveBeenCalledWith({
      data: Buffer.from("bytes"),
      contentType: "image/png",
    });
    expect(toolbarService.sendAboveToolbar).toHaveBeenCalledTimes(1);
    const [threadId, message] = toolbarService.sendAboveToolbar.mock.calls[0];
    expect(threadId).toBe("thread-1");
    expect(message.reply.messageReference).toBe("relayed-1");
    expect(configRepository.setConfig).not.toHaveBeenCalled();
  });

  it("shows the notice once and records that it was shown", async () => {
    configRepository.getConfig.mockResolvedValue(
      configWith({ imageTranscriptNoticeShown: false, _prefix: "!" } as any)
    );

    await service.run(request([png("a.png")]));

    const [, message] = toolbarService.sendAboveToolbar.mock.calls[0];
    const text = JSON.stringify(message.components.map((c: any) => c.toJSON()));
    expect(text).toContain("!settings");
    expect(configRepository.setConfig).toHaveBeenCalledWith(guildId, {
      imageTranscriptNoticeShown: true,
    });
  });

  it("doesn't record the notice when the thread closed before posting", async () => {
    configRepository.getConfig.mockResolvedValue(
      configWith({ imageTranscriptNoticeShown: false })
    );
    toolbarService.sendAboveToolbar.mockResolvedValue(null);

    await service.run(request([png("a.png")]));

    expect(configRepository.setConfig).not.toHaveBeenCalled();
  });

  it("skips images that fail and posts the rest", async () => {
    transcriber.transcribe
      .mockRejectedValueOnce(new Error("model down"))
      .mockResolvedValueOnce({ label: "Second", body: "> two" });

    await service.run(request([png("a.png"), png("b.png")]));

    const [, message] = toolbarService.sendAboveToolbar.mock.calls[0];
    const text = JSON.stringify(message.components.map((c: any) => c.toJSON()));
    expect(text).toContain("**Image 2** · *Second*");
    expect(text).not.toContain("Image 1");
  });

  it("posts nothing when every image fails", async () => {
    transcriber.transcribe.mockRejectedValue(new Error("model down"));

    await service.run(request([png("a.png")]));

    expect(toolbarService.sendAboveToolbar).not.toHaveBeenCalled();
  });

  it("skips images over the size cap without downloading them", async () => {
    await service.run(request([png("big.png", 50 * 1024 * 1024)]));

    expect(fetchFn).not.toHaveBeenCalled();
    expect(toolbarService.sendAboveToolbar).not.toHaveBeenCalled();
  });

  it("schedule never throws, even when the run fails", async () => {
    configRepository.getConfig.mockRejectedValue(new Error("db gone"));

    expect(() => service.schedule(request([png("a.png")]))).not.toThrow();
    await new Promise((r) => setTimeout(r, 0));
  });
});
