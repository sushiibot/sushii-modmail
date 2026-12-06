import { SpanKind, SpanStatusCode, type Attributes } from "@opentelemetry/api";
import { tracer } from "../tracing";
import { getCurrentBot } from "./botContext";
import { scrubSecrets, scrubUrl } from "./logger";
import { recordHttpClientDuration } from "./metrics";

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/**
 * Bun's fetch doesn't publish undici diagnostics events, so the undici
 * instrumentation never sees it; every outbound request goes through this.
 * `bot` is bound up front because discord.js's REST queue doesn't keep the
 * caller's AsyncLocalStorage context.
 */
export function createTracedFetch(
  bot?: string,
  baseFetch: FetchLike = (url, init) => fetch(url, init)
): FetchLike {
  return (url, init) => {
    const parsed = new URL(url);
    const method = (init?.method ?? "GET").toUpperCase();
    const port = parsed.port
      ? Number(parsed.port)
      : parsed.protocol === "http:"
        ? 80
        : 443;

    const metricAttributes: Attributes = {
      "http.request.method": method,
      "server.address": parsed.hostname,
      "server.port": port,
      bot: bot ?? getCurrentBot() ?? "unknown",
    };

    return tracer.startActiveSpan(
      method,
      {
        kind: SpanKind.CLIENT,
        attributes: {
          ...metricAttributes,
          // Query strings carry signed CDN access params; paths can carry webhook tokens
          "url.full": scrubUrl(`${parsed.origin}${parsed.pathname}`),
        },
      },
      async (span) => {
        const start = performance.now();
        const finish = (extra: Attributes) => {
          recordHttpClientDuration((performance.now() - start) / 1000, {
            ...metricAttributes,
            ...extra,
          });
          span.setAttributes(extra);
          span.end();
        };

        try {
          const res = await baseFetch(url, init);
          const extra: Attributes = { "http.response.status_code": res.status };
          if (res.status >= 400) {
            extra["error.type"] = String(res.status);
            span.setStatus({ code: SpanStatusCode.ERROR });
          }
          finish(extra);
          return res;
        } catch (err) {
          const errorType = err instanceof Error ? err.name : "_OTHER";
          span.recordException({
            name: errorType,
            message: scrubSecrets(err instanceof Error ? err.message : String(err)),
          });
          span.setStatus({ code: SpanStatusCode.ERROR });
          finish({ "error.type": errorType });
          throw err;
        }
      }
    );
  };
}

export const tracedFetch: FetchLike = createTracedFetch();
