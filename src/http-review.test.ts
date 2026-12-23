import { afterEach, expect, it, vi } from "vitest";
import { Registry } from "./registry.js";
import { MemoryStore } from "./store.js";
import { simulationInputSchema } from "./types.js";
import { envelope, restTransportSchema, webhookTransportSchema } from "./http-config.js";
import { deliver, Delivery } from "./webhook.js";
import { connector, pairMap, webhookChoices, type Pair } from "../ui/lib/http.js";

const origin = "https://api.example.org";
const webhook = { kind: "webhook", url: origin, auth: "bearer", secret: "demo" } as const;
const input = simulationInputSchema.parse({
  transport: webhook,
  scenario: { intervalSeconds: 1, fields: { id: { kind: "sequence" } } },
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it.each(["create", "enable", "edit"])("does not deliver during a failing %s", async (action) => {
  vi.useFakeTimers();
  vi.stubEnv("WEBHOOK_ALLOWED_ORIGINS", origin);
  const send = vi.fn();
  vi.stubGlobal("fetch", send);
  const store = new MemoryStore();
  const registry = new Registry({ store });
  if (action !== "create") await registry.put("w", { ...input, enabled: false });
  vi.spyOn(store, "save").mockImplementation(async () => {
    await vi.advanceTimersByTimeAsync(2000);
    throw Error("not saved");
  });
  await expect(action === "enable" ? registry.setEnabled("w", true) : registry.put("w", input)).rejects.toThrow(
    "not saved",
  );
  await vi.advanceTimersByTimeAsync(2000);
  expect(send).not.toHaveBeenCalled();
  await registry.shutdown();
});

it("pauses without a delivery failure", async () => {
  vi.useFakeTimers();
  vi.stubEnv("WEBHOOK_ALLOWED_ORIGINS", origin);
  vi.stubGlobal(
    "fetch",
    vi.fn(
      (_url, { signal }) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))),
    ),
  );
  const registry = new Registry();
  await registry.put("w", input);
  await vi.advanceTimersByTimeAsync(1000);
  await registry.setEnabled("w", false);
  await vi.advanceTimersByTimeAsync(1000);
  expect(registry.get("w")).toMatchObject({
    enabled: false,
    lastError: null,
    delivery: { requests: 1, failed: 0, error: null },
  });
  await registry.shutdown();
});

it.each([
  ["ERR_SSL_WRONG_VERSION_NUMBER", "TLS-Protokoll"],
  ["EPROTO", "HTTPS"],
  ["UND_ERR_SOCKET", "geschlossen"],
  ["EHOSTUNREACH", "Netzwerk"],
  ["ENOTFOUND", "DNS"],
  ["ECONNREFUSED", "Zielport"],
  ["CERT_HAS_EXPIRED", "TLS"],
  ["ETIMEDOUT", "Zeitüberschreitung"],
])("explains %s without echoing credentials", async (code, message) => {
  vi.stubEnv("WEBHOOK_ALLOWED_ORIGINS", origin);
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("demo", { cause: { code } })));
  const stats = new Delivery();
  await deliver(webhook, [{}], stats, new AbortController().signal);
  expect(stats.error).toContain(message);
  expect(stats.error).not.toContain("demo");
});
it("redacts tokens in problem responses and request ids", async () => {
  vi.stubEnv("WEBHOOK_ALLOWED_ORIGINS", origin);
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockResolvedValue(
        Response.json({ detail: "rejected demo" }, { status: 422, headers: { "X-Request-Id": "demo" } }),
      ),
  );
  const stats = new Delivery();
  await deliver(webhook, [{}], stats, new AbortController().signal);
  expect(stats.error).toContain("rejected ***");
  expect(stats.requestId).toBe("***");
});
it("accepts platform paths and headers and compares canonical segments", () => {
  for (const header of ["9-Token", "X.Token", "x".repeat(256)]) {
    const t = webhookTransportSchema.parse({
      ...webhook,
      auth: "header",
      header,
      recordsPath: "$[0]['sensor data'].items",
    });
    expect(envelope([1], t.recordsPath)).toEqual([{ "sensor data": { items: [1] } }]);
  }
  expect(webhookTransportSchema.safeParse({ ...webhook, recordsPath: "$[1000]" }).success).toBe(true);
  expect(webhookTransportSchema.safeParse({ ...webhook, recordsPath: "$[10000]" }).success).toBe(false);
  expect(
    restTransportSchema.safeParse({ kind: "rest", recordsPath: "$['items']", countPath: "$.items.n" }).success,
  ).toBe(false);
  expect(restTransportSchema.safeParse({ kind: "rest", recordsPath: "$[0]", countPath: "$.n" }).success).toBe(false);
});
it("preserves temporary key collisions and distinguishes query case", () => {
  const rows: Pair[] = [
    ["X-Api", "one"],
    ["X-Api", "two"],
  ];
  expect(pairMap(rows, true)).toBeNull();
  rows[1]![0] = "X-Api-Version";
  expect(pairMap(rows, true)).toEqual({ "X-Api": "one", "X-Api-Version": "two" });
  rows[1]![0] = "x-api";
  expect(pairMap(rows, true)).toBeNull();
  expect(pairMap(rows, false)).toEqual({ "X-Api": "one", "x-api": "two" });
});
it("shows only released webhooks as available and excludes credentials", () => {
  const options = webhookChoices(
    ["DRAFT", "AVAILABLE"].map((dataSourceStatus) => ({
      id: dataSourceStatus,
      name: "test",
      webhook: {},
      dataSourceStatus,
      secret: "demo",
    })),
  );
  expect(options.map((o) => o.available)).toEqual([false, true]);
  expect(JSON.stringify(options)).not.toContain("demo");
});
it("uses the HTTPS port for authenticated REST and OAuth token URLs", () => {
  expect(connector({ kind: "rest", auth: "mtls" }, "/data/test", "Test").baseUrl).toBe(
    "https://generator.example.org:4443",
  );
  expect(connector({ kind: "rest", auth: "oauth2" }, "/data/test", "Test").authentication.tokenUrl).toBe(
    "https://generator.example.org:4443/data/test/token",
  );
});

it("redacts a token before clipping detail and serializing nested violations", async () => {
  vi.stubEnv("WEBHOOK_ALLOWED_ORIGINS", origin);
  const secret = 'sensitive"\\token';
  for (const problem of [{ detail: "a".repeat(1018) + secret }, { violations: [{ message: secret }] }]) {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json(problem, { status: 422 })));
    const stats = new Delivery();
    await deliver({ ...webhook, secret }, [{}], stats, new AbortController().signal);
    expect(stats.error).toContain("***");
    expect(stats.error).not.toContain("sens");
  }
});

it("redacts JSON embedded in a webhook problem string", async () => {
  vi.stubEnv("WEBHOOK_ALLOWED_ORIGINS", origin);
  const secret = 'se"c\\ret';
  const detail = "got " + JSON.stringify({ token: secret });
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ detail }, { status: 422 })));
  const stats = new Delivery();
  await deliver({ ...webhook, secret }, [{}], stats, new AbortController().signal);
  expect(stats.error).toBe('HTTP 422 got {"token":"***"}');
});
