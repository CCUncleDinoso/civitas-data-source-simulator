import { afterEach, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/server/session", () => ({ getAccessToken: async () => "test" }));
vi.mock("@/lib/portal-datastructures", () => ({
  PORTAL_DATA_STRUCTURES: [{ urn: "urn:core:example", name: "Beispiel" }],
}));
vi.mock("@/lib/server/portal", () => import("../ui/lib/server/portal.js"));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.resetModules();
});

it("loads webhook choices across portal pages and keeps draft status", async () => {
  vi.stubEnv("PORTAL_BACKEND_BASE_URL", "https://portal.example.org");
  const fetchPage = vi.fn(async (url: string) => {
    const page = Number(new URL(url).searchParams.get("page"));
    return Response.json({
      page: { totalPages: 2 },
      content: Array.from({ length: page === 0 ? 100 : 1 }, (_, i) => ({
        id: String(page * 100 + i),
        name: "Device",
        webhook: {},
        dataSourceStatus: page === 0 ? "AVAILABLE" : "DRAFT",
      })),
    });
  });
  vi.stubGlobal("fetch", fetchPage);
  const { listWebhooks } = await import("../ui/lib/server/portal.js");
  const choices = await listWebhooks();
  expect(fetchPage).toHaveBeenCalledTimes(2);
  expect(choices).toHaveLength(101);
  expect(choices[100]).toMatchObject({ id: "100", available: false });
});

it("returns a notice for an unavailable portal data structure", async () => {
  vi.stubEnv("PORTAL_BACKEND_BASE_URL", "https://portal.example.org");
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ detail: "Portal offline" }, { status: 503 })),
  );
  const { findDataStructure } = await import("../ui/lib/server/datastructures.js");
  const missing = await findDataStructure("urn:core:test");
  expect(missing).toMatchObject({
    structure: undefined,
    notice: expect.stringContaining("Portal offline"),
  });
  expect(missing.notice).toContain("manuell ergänzen");
  expect(missing.notice).not.toContain("Beispiele");
});

it("identifies example fields even when their URN matches the requested structure", async () => {
  vi.stubEnv("PORTAL_BACKEND_BASE_URL", "https://portal.example.org");
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ detail: "Portal offline" }, { status: 503 })),
  );
  const { findDataStructure } = await import("../ui/lib/server/datastructures.js");
  const result = await findDataStructure("urn:core:example");
  expect(result.structure?.name).toBe("Beispiel");
  expect(result.notice).toContain("Portal offline");
  expect(result.notice).toContain("Beispielstruktur");
});
