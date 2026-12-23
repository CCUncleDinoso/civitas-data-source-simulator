import express from "express";
import { once } from "node:events";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Registry } from "./registry.js";
import { restRouter } from "./rest.js";
import { simulationInputSchema } from "./types.js";
import { Delivery, deliver } from "./webhook.js";

let registry: Registry;
let url: string;
let close: () => void;
const fields = { id: { kind: "sequence", prefix: "s-" } };
const rest = (options: object = {}) =>
  simulationInputSchema.parse({
    transport: { kind: "rest", ...options },
    scenario: { fields, writeMode: "replace", maxRows: 3 },
  });
beforeEach(async () => {
  registry = new Registry();
  const server = express().use(restRouter(registry)).listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw Error();
  url = "http://127.0.0.1:" + address.port + "/data/test";
  close = () => {
    server.close();
    server.closeAllConnections();
  };
});
afterEach(async () => {
  close();
  await registry.shutdown();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it("keeps the plain array and requires the configured request on edit", async () => {
  await registry.put("test", rest());
  expect(await (await fetch(url)).json()).toHaveLength(3);
  await registry.put(
    "test",
    rest({
      method: "POST",
      body: "{}",
      headers: { "X-Mode": "all" },
      query: { site: "a" },
      auth: "bearer",
      secret: "key",
    }),
  );
  expect((await fetch(url)).status).toBe(405);
  expect((await fetch(url, { method: "POST" })).status).toBe(401);
  const init = { method: "POST", body: "{}", headers: { Authorization: "Bearer key", "X-Mode": "all" } };
  expect((await fetch(url, init)).status).toBe(400);
  expect((await fetch(url + "?site=a", init)).status).toBe(200);
});

it.each([
  ["basic", { username: "a" }, "", { Authorization: "Basic " + Buffer.from("a:key").toString("base64") }],
  ["header", { header: "X-Key" }, "", { "X-Key": "key" }],
  ["query", { header: "apikey" }, "?apikey=key", {}],
] as const)("checks %s credentials", async (auth, options, query, headers) => {
  await registry.put("test", rest({ auth, ...options, secret: "key" }));
  expect((await fetch(url)).status).toBe(401);
  expect((await fetch(url + query, { headers })).status).toBe(200);
});

it("exchanges client credentials and invalidates access tokens after edits", async () => {
  await registry.put("test", rest({ auth: "oauth2", username: "client", secret: "key", scope: "read" }));
  const headers = { Authorization: "Basic " + Buffer.from("client:key").toString("base64") };
  const body = new URLSearchParams({ grant_type: "client_credentials", scope: "read" });
  const token = await (await fetch(url + "/token", { method: "POST", body, headers })).json();
  const init = { headers: { Authorization: "Bearer " + token.access_token } };
  expect((await fetch(url, init)).status).toBe(200);
  await registry.put("test", rest({ auth: "oauth2", username: "client", secret: "new" }));
  expect((await fetch(url, init)).status).toBe(401);
});

it("uses the first page, custom parameters and per-page counts", async () => {
  await registry.put("test", rest({ pagination: "page", parameter: "p", startPage: 1 }));
  expect((await fetch(url + "?p=0")).status).toBe(400);
  expect(await (await fetch(url + "?p=2&size=2")).json()).toHaveLength(1);
  await registry.put(
    "test",
    rest({ pagination: "offset", recordsPath: "$.items", countPath: "$.meta.count", totalPath: "$.meta.total" }),
  );
  expect(await (await fetch(url + "?offset=2&limit=2")).json()).toMatchObject({
    items: [{}],
    meta: { count: 1, total: 3 },
  });
});
it.each(["link", "cursor"])("follows %s until the last page", async (pagination) => {
  await registry.put("test", rest({ pagination, pageSize: 2, cursorHeader: true }));
  const first = await (await fetch(url)).json();
  expect(first.data).toHaveLength(2);
  const last = await (pagination === "link"
    ? fetch(new URL(first.links.next, url))
    : fetch(url, { headers: { cursor: first.next_cursor } }));
  const json = await last.json();
  expect(json.data).toHaveLength(1);
  expect(pagination === "link" ? json.links.next : json.next_cursor).toBeNull();
});

it("sends one real batch while paused and reports validation errors", async () => {
  const target = express()
    .use(express.json())
    .post("/", (req, res) => {
      if (req.get("authorization") !== "Bearer abc" || req.body.items.length !== 2) return res.sendStatus(400);
      res.set("X-Request-Id", "req").status(422).json({ detail: "missing value" });
    })
    .listen(0, "127.0.0.1");
  await once(target, "listening");
  try {
    const address = target.address();
    if (!address || typeof address === "string") throw Error();
    const origin = "http://127.0.0.1:" + address.port;
    const input = simulationInputSchema.parse({
      enabled: false,
      transport: { kind: "webhook", url: origin, secret: "abc", batchSize: 2, recordsPath: "$.items" },
      scenario: { fields },
    });
    vi.stubEnv("WEBHOOK_ALLOWED_ORIGINS", "");
    await expect(registry.put("w", input)).rejects.toThrow("WEBHOOK_ALLOWED_ORIGINS");
    vi.stubEnv("WEBHOOK_ALLOWED_ORIGINS", origin);
    await registry.put("w", input);
    expect(await registry.testWebhook("w")).toMatchObject({
      enabled: false,
      lastError: "HTTP 422 missing value",
      delivery: { requests: 1, rejected: 1, sentRecords: 2, requestId: "req" },
    });
    await expect(
      registry.put("w", { ...input, transport: { kind: "webhook", url: origin + "/other", secret: "********" } }),
    ).rejects.toThrow("Zugangsdaten");
  } finally {
    target.close();
    target.closeAllConnections();
  }
});
it("retries transient errors with the same body only when configured", async () => {
  vi.stubEnv("WEBHOOK_ALLOWED_ORIGINS", "https://api.example.org");
  const send = vi
    .fn()
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(new Response(null, { status: 202 }));
  vi.stubGlobal("fetch", send);
  const stats = new Delivery();
  expect(
    await deliver(
      { kind: "webhook", url: "https://api.example.org", auth: "none", retries: 1, retryDelayMs: 100 },
      [{ id: 1 }],
      stats,
      new AbortController().signal,
    ),
  ).toBe(true);
  expect(stats).toMatchObject({ accepted: 1, rejected: 1, requests: 2, status: 202 });
  expect(send.mock.calls[0]?.[1].body).toBe(send.mock.calls[1]?.[1].body);
});

it("validates response paths, pagination names and destination URLs", () => {
  expect(() => rest({ pagination: "cursor", recordsPath: "$.data", nextPath: "$.data.next" })).toThrow();
  expect(() => rest({ pagination: "page", parameter: "size" })).toThrow();
  expect(() => rest({ pagination: "cursor", recordsPath: "$.data[0]", nextPath: "$.data.next" })).toThrow();
  expect(
    simulationInputSchema.safeParse({
      transport: { kind: "webhook", url: "invalid", auth: "none" },
      scenario: { fields },
    }).success,
  ).toBe(false);
});

it("sends on schedule, keeps the token across edits and stops when paused", async () => {
  vi.useFakeTimers();
  try {
    vi.stubEnv("WEBHOOK_ALLOWED_ORIGINS", "https://api.example.org");
    const send = vi.fn().mockImplementation(async () => new Response(null, { status: 202 }));
    vi.stubGlobal("fetch", send);
    const input = simulationInputSchema.parse({
      transport: {
        kind: "webhook",
        url: "https://api.example.org/path",
        auth: "header",
        header: "X-Token",
        secret: "key",
        batchSize: 2,
      },
      scenario: { fields, intervalSeconds: 2 },
    });
    await registry.put("w", input);
    await registry.put("w", { ...input, transport: { ...input.transport, secret: "********" } });
    await vi.advanceTimersByTimeAsync(2000);
    expect(send.mock.calls[0]?.[1].headers.get("X-Token")).toBe("key");
    expect(registry.get("w")).toMatchObject({ publishedCount: 2, delivery: { requests: 1, accepted: 1 } });
    expect(registry.list()[0]?.delivery?.payload).toBeNull();
    await registry.setEnabled("w", false);
    await vi.advanceTimersByTimeAsync(6000);
    expect(send).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

it("follows a cursor in a query parameter", async () => {
  await registry.put("test", rest({ pagination: "cursor", pageSize: 2, parameter: "after" }));
  const first = await (await fetch(url)).json();
  const last = await (await fetch(url + "?after=" + first.next_cursor)).json();
  expect(last.data).toHaveLength(1);
  expect(last.next_cursor).toBeNull();
});
it("reports an actual request timeout", async () => {
  vi.stubEnv("WEBHOOK_ALLOWED_ORIGINS", new URL(url).origin);
  const stats = new Delivery();
  vi.stubGlobal(
    "fetch",
    vi.fn(
      (_url, { signal }) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))),
    ),
  );
  await deliver({ kind: "webhook", url, auth: "none", timeoutMs: 100 }, [{}], stats, new AbortController().signal);
  expect(stats).toMatchObject({ failed: 1, error: "Zeitüberschreitung" });
});
