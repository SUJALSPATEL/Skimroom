import { createServer, request as httpRequest } from "node:http";
import type {
  IncomingHttpHeaders,
  IncomingMessage,
  Server,
  ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";

import { LocalProxy, type LocalProxyOptions } from "../../src/proxy/local-proxy.js";
import type { ProxyAddress } from "../../src/proxy/types.js";

export interface CapturedUpstreamRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: IncomingHttpHeaders;
  readonly body: Buffer;
}

export type MockUpstreamHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  body: Buffer,
  captured: CapturedUpstreamRequest,
) => void | Promise<void>;

export interface MockUpstream {
  readonly url: string;
  readonly port: number;
  readonly requests: CapturedUpstreamRequest[];
  close(): Promise<void>;
}

export async function startMockUpstream(
  handler?: MockUpstreamHandler,
): Promise<MockUpstream> {
  const requests: CapturedUpstreamRequest[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const captured: CapturedUpstreamRequest = {
        method: req.method ?? "",
        url: req.url ?? "",
        headers: req.headers,
        body,
      };
      requests.push(captured);
      if (handler === undefined) {
        res.statusCode = 200;
        res.setHeader("content-type", "application/json");
        res.setHeader("request-id", "req_upstream_default");
        res.end(JSON.stringify({ ok: true, bytes: body.length }));
        return;
      }
      const handled = (async () => handler(req, res, body, captured))();
      void handled.catch(() => {
        if (!res.headersSent) {
          res.statusCode = 500;
          res.end("mock handler failed");
        } else if (!res.destroyed) {
          res.destroy();
        }
      });
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      resolve();
    });
  });
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${String(address.port)}`,
    port: address.port,
    requests,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    },
  };
}

export interface StartedProxy {
  readonly proxy: LocalProxy;
  readonly address: ProxyAddress;
  readonly url: string;
}

export async function startTestProxy(
  upstreamUrl: string,
  options: LocalProxyOptions = {},
): Promise<StartedProxy> {
  const proxy = new LocalProxy({
    host: "127.0.0.1",
    port: 0,
    upstreamBaseUrl: upstreamUrl,
    ...options,
  });
  const address = await proxy.start();
  return { proxy, address, url: address.url };
}

export interface ProxyTestResponse {
  readonly statusCode: number;
  readonly headers: IncomingHttpHeaders;
  readonly body: Buffer;
  readonly bodyText: string;
}

export interface ProxyTestRequestOptions {
  readonly method?: string;
  readonly path?: string;
  readonly headers?: Record<string, string>;
  readonly body?: string | Buffer;
}

export function proxyRequest(
  baseUrl: string,
  options: ProxyTestRequestOptions = {},
): Promise<ProxyTestResponse> {
  return new Promise((resolve, reject) => {
    const url = new URL(options.path ?? "/v1/messages", baseUrl);
    const body =
      options.body === undefined
        ? undefined
        : Buffer.isBuffer(options.body)
          ? options.body
          : Buffer.from(options.body, "utf8");
    const headers: Record<string, string> = { ...options.headers };
    if (body !== undefined && headers["content-length"] === undefined) {
      headers["content-length"] = String(body.length);
    }
    const req = httpRequest(
      url,
      {
        method: options.method ?? "POST",
        headers,
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => {
          chunks.push(chunk);
        });
        res.on("end", () => {
          const responseBody = Buffer.concat(chunks);
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: responseBody,
            bodyText: responseBody.toString("utf8"),
          });
        });
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    if (body !== undefined) {
      req.end(body);
    } else {
      req.end();
    }
  });
}

export const VALID_MESSAGES_BODY = {
  model: "claude-sonnet-5",
  max_tokens: 256,
  system: "You are a careful assistant.",
  messages: [{ role: "user", content: "Hello from the proxy tests" }],
  tools: [
    {
      name: "lookup",
      description: "Look up an item",
      input_schema: { type: "object", properties: { id: { type: "string" } } },
    },
  ],
};

export function anthropicHeaders(
  extra: Record<string, string> = {},
): Record<string, string> {
  return {
    "content-type": "application/json",
    "x-api-key": "test-secret-api-key",
    "anthropic-version": "2023-06-01",
    ...extra,
  };
}

export function wait(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
