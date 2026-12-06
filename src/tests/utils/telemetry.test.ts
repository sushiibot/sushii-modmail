import { afterAll, beforeAll, beforeEach, describe, expect, it, mock } from "bun:test";
import { context, metrics, SpanKind, SpanStatusCode, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import {
  AggregationTemporality,
  InMemoryMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader,
  type DataPoint,
  type Histogram,
} from "@opentelemetry/sdk-metrics";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { REST, type RESTOptions } from "discord.js";
import { RuntimeConfig } from "models/runtimeConfig.model";
import { OpenRouterImageTranscriber } from "services/ImageTranscriber";
import { ImageTranscriptService } from "services/ImageTranscriptService";
import { withSpan } from "../../tracing";
import { createTracedFetch } from "utils/httpTelemetry";
import { initMetrics } from "utils/metrics";

const spanExporter = new InMemorySpanExporter();
const metricExporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
const tracerProvider = new BasicTracerProvider({
  spanProcessors: [new SimpleSpanProcessor(spanExporter)],
});
const metricReader = new PeriodicExportingMetricReader({
  exporter: metricExporter,
  exportIntervalMillis: 1_000_000,
});
const meterProvider = new MeterProvider({ readers: [metricReader] });
const contextManager = new AsyncLocalStorageContextManager();

let server: ReturnType<typeof Bun.serve>;
let base: string;

beforeAll(() => {
  contextManager.enable();
  context.setGlobalContextManager(contextManager);
  trace.setGlobalTracerProvider(tracerProvider);
  metrics.setGlobalMeterProvider(meterProvider);
  initMetrics();

  server = Bun.serve({
    port: 0,
    fetch(req) {
      return new URL(req.url).pathname.endsWith("/missing")
        ? new Response("no", { status: 404 })
        : new Response("ok");
    },
  });
  base = `http://localhost:${server.port}`;
});

afterAll(async () => {
  server.stop(true);
  await tracerProvider.shutdown();
  await meterProvider.shutdown();
  trace.disable();
  metrics.disable();
  context.disable();
});

beforeEach(() => {
  spanExporter.reset();
});

async function dataPoints(name: string): Promise<DataPoint<number | Histogram>[]> {
  metricExporter.reset();
  await metricReader.forceFlush();
  return metricExporter
    .getMetrics()
    .flatMap((r) => r.scopeMetrics)
    .flatMap((s) => s.metrics)
    .filter((m) => m.descriptor.name === name)
    .flatMap((m) => m.dataPoints as DataPoint<number | Histogram>[]);
}

describe("createTracedFetch", () => {
  it("records a client span without the query string", async () => {
    const tracedFetch = createTracedFetch("lisa");

    const res = await tracedFetch(`${base}/attachments/1/2/a.png?ex=1&is=2&hm=signed`);
    expect(await res.text()).toBe("ok");

    const [span] = spanExporter.getFinishedSpans();
    expect(span.name).toBe("GET");
    expect(span.kind).toBe(SpanKind.CLIENT);
    expect(span.attributes["url.full"]).toBe(`${base}/attachments/1/2/a.png`);
    expect(span.attributes["http.response.status_code"]).toBe(200);
    expect(span.attributes["server.address"]).toBe("localhost");
    expect(span.attributes.bot).toBe("lisa");
  });

  it("redacts webhook tokens in the URL", async () => {
    await createTracedFetch("lisa")(`${base}/api/v10/webhooks/123/secret-token-value`);

    const [span] = spanExporter.getFinishedSpans();
    expect(span.attributes["url.full"]).toBe(`${base}/api/v10/webhooks/123/REDACTED`);
  });

  it("marks 4xx responses as errors", async () => {
    await createTracedFetch("lisa")(`${base}/missing`);

    const [span] = spanExporter.getFinishedSpans();
    expect(span.status.code).toBe(SpanStatusCode.ERROR);
    expect(span.attributes["error.type"]).toBe("404");
  });

  it("records network failures and rethrows", async () => {
    const failing = createTracedFetch("lisa", async () => {
      throw new TypeError("connect failed for https://x.example/webhooks/1/tok");
    });

    await expect(failing("https://x.example/a")).rejects.toThrow(TypeError);

    const [span] = spanExporter.getFinishedSpans();
    expect(span.attributes["error.type"]).toBe("TypeError");
    expect(JSON.stringify(span.events)).not.toContain("tok\"");
    expect(JSON.stringify(span.events)).toContain("REDACTED");
  });

  it("nests under the active span", async () => {
    await withSpan("message.relay_to_user", {}, () =>
      createTracedFetch("lisa")(`${base}/ok`)
    );

    const spans = spanExporter.getFinishedSpans();
    const parent = spans.find((s) => s.name === "message.relay_to_user")!;
    const child = spans.find((s) => s.name === "GET")!;
    expect(child.parentSpanContext?.spanId).toBe(parent.spanContext().spanId);
  });

  it("keeps discord.js REST calls under the active span, including queued ones", async () => {
    const rest = new REST({
      api: `${base}/api`,
      makeRequest: createTracedFetch("lisa") as unknown as RESTOptions["makeRequest"],
    }).setToken("a.b.c");

    await withSpan("message.relay_to_user", {}, () =>
      Promise.all([
        rest.get("/channels/123/messages/456"),
        rest.get("/channels/123/messages/789"),
      ])
    );

    const spans = spanExporter.getFinishedSpans();
    const parent = spans.find((s) => s.name === "message.relay_to_user")!;
    const requests = spans.filter((s) => s.name === "GET");
    expect(requests).toHaveLength(2);
    for (const span of requests) {
      expect(span.parentSpanContext?.spanId).toBe(parent.spanContext().spanId);
    }
  });

  it("keeps paths out of the duration metric", async () => {
    await createTracedFetch("lisa")(`${base}/channels/123456789/messages`);

    const points = await dataPoints("http.client.request.duration");
    expect(points.length).toBeGreaterThan(0);
    const allowed = new Set([
      "bot",
      "http.request.method",
      "server.address",
      "server.port",
      "http.response.status_code",
      "error.type",
    ]);
    for (const point of points) {
      for (const key of Object.keys(point.attributes)) {
        expect(allowed.has(key)).toBe(true);
      }
    }
  });
});

describe("OpenRouterImageTranscriber telemetry", () => {
  const image = { data: Buffer.from("private-image-bytes"), contentType: "image/png" };

  const completion = (overrides: Record<string, unknown> = {}) =>
    new Response(
      JSON.stringify({
        id: "gen-1",
        model: "google/gemini-3.1-flash-lite",
        provider: "Google",
        choices: [
          {
            finish_reason: "stop",
            message: { content: "Discord DM screenshot\n\n> secret user text" },
          },
        ],
        usage: { prompt_tokens: 1200, completion_tokens: 80, cost: 0.0004 },
        ...overrides,
      })
    );

  it("records a GenAI span with usage and no content", async () => {
    const transcriber = new OpenRouterImageTranscriber(
      "key",
      "google/gemini-3.1-flash-lite",
      "none",
      mock().mockResolvedValue(completion())
    );

    await transcriber.transcribe(image);

    const [span] = spanExporter.getFinishedSpans();
    expect(span.name).toBe("chat google/gemini-3.1-flash-lite");
    expect(span.kind).toBe(SpanKind.CLIENT);
    expect(span.attributes).toMatchObject({
      "gen_ai.operation.name": "chat",
      "gen_ai.provider.name": "openrouter",
      "gen_ai.request.model": "google/gemini-3.1-flash-lite",
      "gen_ai.response.model": "google/gemini-3.1-flash-lite",
      "gen_ai.response.id": "gen-1",
      "gen_ai.usage.input_tokens": 1200,
      "gen_ai.usage.output_tokens": 80,
      "openrouter.provider": "Google",
      "openrouter.cost": 0.0004,
    });
    expect(span.attributes["gen_ai.response.finish_reasons"]).toEqual(["stop"]);

    const serialized = JSON.stringify([span.attributes, span.events]);
    expect(serialized).not.toContain("secret user text");
    expect(serialized).not.toContain("base64");

    const tokens = await dataPoints("gen_ai.client.token.usage");
    const types = tokens.map((p) => p.attributes["gen_ai.token.type"]).sort();
    expect(types).toContain("input");
    expect(types).toContain("output");

    const cost = await dataPoints("openrouter_cost_credits");
    expect(cost.reduce((n, p) => n + (p.value as number), 0)).toBeGreaterThan(0);
  });

  it("still records usage when a billed response is cut off", async () => {
    const transcriber = new OpenRouterImageTranscriber(
      "key",
      "google/gemini-3.1-flash-lite",
      "none",
      mock().mockResolvedValue(
        completion({ choices: [{ finish_reason: "length", message: { content: "..." } }] })
      )
    );

    await expect(transcriber.transcribe(image)).rejects.toThrow("finish_reason: length");

    const [span] = spanExporter.getFinishedSpans();
    expect(span.status.code).toBe(SpanStatusCode.ERROR);
    expect(span.attributes["error.type"]).toBe("finish_reason_length");
    expect(span.attributes["gen_ai.usage.output_tokens"]).toBe(80);

    const durations = await dataPoints("gen_ai.client.operation.duration");
    expect(
      durations.some((p) => p.attributes["error.type"] === "finish_reason_length")
    ).toBe(true);
  });
});

describe("ImageTranscriptService tracing", () => {
  it("runs as its own trace, linked to the relay that scheduled it", async () => {
    const config = Object.assign(Object.create(RuntimeConfig.prototype), {
      ...RuntimeConfig.default("g"),
      imageTranscriptNoticeShown: true,
    });
    const service = new ImageTranscriptService({
      guildId: "g",
      transcriber: { transcribe: async () => ({ label: "Screenshot", body: "> hi" }) },
      configRepository: {
        getConfig: async () => config,
        setConfig: async () => config,
      },
      toolbarService: { sendAboveToolbar: async () => ({ id: "sent" }) as any },
      fetchFn: async () => new Response("bytes"),
    });

    await withSpan("message.relay_to_staff", {}, async () => {
      service.schedule({
        threadId: "t",
        relayedMessageId: "m",
        attachments: [{ name: "a.png", url: "https://cdn.example/a.png", contentType: "image/png" }],
      });
    });

    for (let i = 0; i < 50; i++) {
      if (spanExporter.getFinishedSpans().some((s) => s.name === "image_transcript.run")) break;
      await Bun.sleep(5);
    }

    const spans = spanExporter.getFinishedSpans();
    const relay = spans.find((s) => s.name === "message.relay_to_staff")!;
    const run = spans.find((s) => s.name === "image_transcript.run")!;

    expect(run.parentSpanContext).toBeUndefined();
    expect(run.spanContext().traceId).not.toBe(relay.spanContext().traceId);
    expect(run.links[0].context.spanId).toBe(relay.spanContext().spanId);
    expect(run.attributes).toMatchObject({
      "image_transcript.images": 1,
      "image_transcript.transcribed": 1,
      "image_transcript.parts": 1,
      "image_transcript.outcome": "posted",
    });
  });
});
