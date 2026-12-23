import { execFileSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { get } from "node:https";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { beforeAll, afterAll, it, expect, vi } from "vitest";

const dir = mkdtempSync(join(tmpdir(), "simulator-test-"));
const file = (name: string) => join(dir, name);
const pem = (name: string) => readFileSync(file(name));
const openssl = (...args: string[]) => execFileSync("openssl", args, { cwd: dir, stdio: "ignore" });
const receiver = createServer((req, res) => {
  req.resume();
  res.writeHead(202, { "X-Request-Id": "trial" }).end();
});
let api: Server, https: Server;
function port(server: Server) {
  const address = server.address();
  if (!address || typeof address === "string") throw Error("Server not listening");
  return address.port;
}
const call = (path: string, body?: unknown, method = body ? "POST" : "GET") =>
  fetch("http://127.0.0.1:" + port(api) + path, {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
const fields = { id: { kind: "sequence" } };
const put = async (id: string, transport: object) => {
  const response = await call(
    "/simulations/" + id,
    { enabled: false, transport, scenario: { fields, writeMode: "replace", maxRows: 3 } },
    "PUT",
  );
  expect(response.status).toBe(200);
};
beforeAll(async () => {
  openssl(
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-subj",
    "/CN=TestCA",
    "-keyout",
    "ca.key",
    "-out",
    "ca.crt",
    "-days",
    "1",
  );
  writeFileSync(file("ext"), "subjectAltName=IP:127.0.0.1\n");
  for (const name of ["client", "server"]) {
    openssl(
      "req",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-subj",
      "/CN=" + name,
      "-keyout",
      name + ".key",
      "-out",
      name + ".csr",
    );
    openssl(
      "x509",
      "-req",
      "-in",
      name + ".csr",
      "-CA",
      "ca.crt",
      "-CAkey",
      "ca.key",
      "-CAcreateserial",
      "-out",
      name + ".crt",
      "-days",
      "1",
      "-extfile",
      "ext",
    );
  }
  receiver.listen(0, "127.0.0.1");
  await once(receiver, "listening");
  for (const [key, value] of Object.entries({
    PORT: "0",
    SIMULATOR_LISTEN_HOST: "127.0.0.1",
    REST_TLS_PORT: "0",
    REST_TLS_CERT: file("server.crt"),
    REST_TLS_KEY: file("server.key"),
    REST_TLS_CA: file("ca.crt"),
    SIMULATOR_AUTH_DISABLED: "1",
    SIMULATOR_STATE_DSN: "",
    SIMULATOR_STATE_IN_MEMORY: "1",
    WEBHOOK_ALLOWED_ORIGINS: "http://127.0.0.1:" + port(receiver),
  }))
    vi.stubEnv(key, value);
  const service = await import("./index.js");
  api = service.server;
  https = service.tls!;
  await Promise.all([api, https].map((s) => (s.listening ? Promise.resolve() : once(s, "listening"))));
}, 20000);
afterAll(() => {
  for (const server of [api, https, receiver]) {
    server?.close();
    server?.closeAllConnections();
  }
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

function secure(path: string, client = false, listener = https) {
  return new Promise<number | undefined>((resolve, reject) => {
    get(
      {
        hostname: "127.0.0.1",
        port: port(listener),
        path,
        ca: pem("ca.crt"),
        agent: false,
        headers: { Authorization: "Bearer demo" },
        ...(client ? { cert: pem("client.crt"), key: pem("client.key") } : {}),
      },
      (res) => {
        res.resume();
        resolve(res.statusCode);
      },
    ).on("error", reject);
  });
}
it("serves HTTPS without requiring a client certificate except for mTLS sources", async () => {
  const fingerprint = new X509Certificate(pem("client.crt")).fingerprint256.replaceAll(":", "");
  await put("cert", { kind: "rest", auth: "mtls", fingerprint });
  await put("token", { kind: "rest", auth: "bearer", secret: "demo" });
  expect(await secure("/data/token")).toBe(200);
  expect(await secure("/data/cert")).toBe(401);
  expect(await secure("/data/cert", true)).toBe(200);
  await put("cert", { kind: "rest", auth: "mtls", fingerprint: "0".repeat(64) });
  expect(await secure("/data/cert", true)).toBe(401);
  expect(await secure("/simulations")).toBe(404);
});
it.each([80, 120])("previews 50 rows with accurate page metadata for %i rows", async (maxRows) => {
  const response = await call("/sample", {
    scenario: { fields, maxRows },
    count: 50,
    shape: { kind: "rest", pagination: "cursor", pageSize: 100, countPath: "$.count", totalPath: "$.total" },
  });
  const [page] = (await response.json()).records;
  expect(page.data).toHaveLength(50);
  expect(page).toMatchObject({
    count: Math.min(maxRows, 100),
    total: maxRows,
    next_cursor: maxRows > 100 ? "100" : null,
  });
});
it("masks a webhook secret and sends one test request while paused", async () => {
  const transport = { kind: "webhook", url: process.env.WEBHOOK_ALLOWED_ORIGINS, auth: "bearer", secret: "demo" };
  const path = "/simulations/hook";
  expect((await call(path, { enabled: false, transport, scenario: { fields } }, "PUT")).status).toBe(200);
  expect((await (await call(path)).json()).input.transport.secret).toBe("********");
  const response = await call(path + "/test", {});
  expect(await response.json()).toMatchObject({
    enabled: false,
    delivery: { requests: 1, accepted: 1, requestId: "trial" },
  });
});

it("serves Bearer HTTPS with only a standard TLS secret and refuses mTLS without a client CA", async () => {
  const { createRestServer } = await import("./index.js");
  const listener = createRestServer(file("server.crt"), file("server.key")).listen(0, "127.0.0.1");
  try {
    await once(listener, "listening");
    await put("ordinary", { kind: "rest", auth: "bearer", secret: "demo" });
    await put("mutual", {
      kind: "rest",
      auth: "mtls",
      fingerprint: new X509Certificate(pem("client.crt")).fingerprint256.replaceAll(":", ""),
    });
    expect(await secure("/data/ordinary", false, listener)).toBe(200);
    expect(await secure("/data/mutual", true, listener)).toBe(401);
  } finally {
    listener.close();
    listener.closeAllConnections();
  }
});
