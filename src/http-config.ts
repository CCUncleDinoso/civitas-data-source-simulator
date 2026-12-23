import { z } from "zod";

const name = z.string().regex(/^[A-Za-z_][A-Za-z0-9_-]{0,62}$/);
const path = z
  .string()
  .max(255)
  .regex(/^\$\.[A-Za-z_][\w-]*(\.[A-Za-z_][\w-]*|\[(?:0|[1-9]\d{0,2})\])*$/);
const header = name.refine(
  (n) =>
    !/^(host|connection|content-length|content-type|transfer-encoding|upgrade|expect|cookie|proxy-.*|te|trailer|keep-alive)$/i.test(
      n,
    ),
);
export class HttpConfigError extends Error {}

const secret = z.string().regex(/^[!-~]{1,4096}$/);
const shared = {
  secret: secret.optional(),
  header: header.optional(),
  recordsPath: path.optional(),
};
const pageSize = z.int().min(1).max(10000);

export const restTransportSchema = z
  .object({
    kind: z.literal("rest"),
    ...shared,
    auth: z.enum(["none", "basic", "bearer", "header", "query", "oauth2", "mtls"]).optional(),
    username: z
      .string()
      .regex(/^[^:\r\n]{1,128}$/)
      .optional(),
    scope: z.string().max(255).optional(),
    fingerprint: z
      .string()
      .regex(/^[a-fA-F0-9]{64}$/)
      .optional(),
    method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]).optional(),
    pagination: z.enum(["none", "page", "offset", "cursor", "link"]).optional(),
    pageSize: pageSize.optional(),
    startPage: z.int().min(0).optional(),
    parameter: name.optional(),
    sizeParameter: name.optional(),
    cursorHeader: z.boolean().optional(),
    nextPath: path.optional(),
    countPath: path.optional(),
    totalPath: path.optional(),
    headers: z
      .record(
        header.refine((n) => !/^authorization$/i.test(n)),
        z.string().regex(/^[ -~]*$/),
      )
      .optional(),
    query: z.record(name, z.string()).optional(),
    body: z.string().max(65536).optional(),
  })
  .superRefine((t, ctx) => {
    const error = (message: string) => ctx.addIssue({ code: "custom", message });
    if (t.auth && !["none", "mtls"].includes(t.auth) && !t.secret) error("Zugangsdaten fehlen.");
    if ((t.auth === "oauth2" || t.auth === "basic") && !t.username) error("Benutzername oder Client-ID fehlt.");
    if (t.auth === "mtls" && !t.fingerprint) error("SHA-256-Fingerabdruck fehlt.");
    if (t.body && !["POST", "PUT", "PATCH"].includes(t.method ?? "GET"))
      error("Request-Body nur für POST, PUT und PATCH.");
    const p = paging(t);
    const paths = [p.recordsPath, p.nextPath, t.countPath, t.totalPath].filter((v): v is string => !!v);
    if (
      paths.some((a, i) => paths.some((b, j) => i !== j && (b === a || b.startsWith(a + ".") || b.startsWith(a + "["))))
    )
      error("JSON-Pfade überschneiden sich.");
    const containers = new Map<string, string>();
    for (const key of paths) {
      const parts = key.match(/\.[\w-]+|\[\d+\]/g) ?? [];
      let prefix = "";
      for (const part of parts) {
        if (containers.has(prefix) && containers.get(prefix) !== part[0])
          error("JSON-Pfade benötigen unterschiedliche Container.");
        containers.set(prefix, part[0]!);
        prefix += part;
      }
    }
    const query = Object.keys(t.query ?? {});
    const headers = Object.keys(t.headers ?? {});
    if (t.auth === "query") query.push(t.header ?? "api_key");
    else if (t.auth === "header") headers.push(t.header ?? "X-Api-Key");
    else if (["basic", "bearer", "oauth2"].includes(t.auth ?? "")) headers.push("Authorization");
    if (t.pagination && t.pagination !== "none") {
      query.push(p.size);
      if (t.pagination === "cursor" && t.cursorHeader) {
        if (!header.safeParse(p.key).success) error("Ungültiger Cursor-Header.");
        headers.push(p.key);
      } else query.push(p.key);
    }
    if (new Set(query).size !== query.length || new Set(headers.map((h) => h.toLowerCase())).size !== headers.length)
      error("Parameter oder Header doppelt vergeben.");
  });

export type Rest = z.infer<typeof restTransportSchema>;
export function paging(t: {
  pagination?: string;
  parameter?: string;
  sizeParameter?: string;
  recordsPath?: string;
  nextPath?: string;
  countPath?: string;
  totalPath?: string;
}) {
  const cursor = t.pagination === "cursor",
    link = t.pagination === "link",
    page = t.pagination === "page";
  return {
    key: t.parameter ?? (cursor ? "cursor" : page ? "page" : "offset"),
    size: t.sizeParameter ?? (page ? "size" : "limit"),
    recordsPath: t.recordsPath ?? (cursor || link || t.countPath || t.totalPath ? "$.data" : undefined),
    nextPath: cursor || link ? (t.nextPath ?? (cursor ? "$.next_cursor" : "$.links.next")) : undefined,
  };
}

export const webhookTransportSchema = z
  .object({
    kind: z.literal("webhook"),
    ...shared,
    url: z.url({ protocol: /^https?$/ }).refine((value) => {
      if (!URL.canParse(value)) return false;
      const url = new URL(value);
      return !url.username && !url.password && !url.search && !url.hash;
    }),
    auth: z.enum(["none", "bearer", "header"]).optional(),
    headers: z
      .record(
        header.refine((n) => !/^authorization$/i.test(n)),
        z.string().regex(/^[ -~]*$/),
      )
      .optional(),
    batchSize: z.int().min(1).max(1000).optional(),
    array: z.boolean().optional(),
    timeoutMs: z.int().min(100).max(60000).optional(),
    retries: z.int().min(0).max(5).optional(),
    retryDelayMs: z.int().min(100).max(60000).optional(),
  })
  .superRefine((t, ctx) => {
    if (t.auth !== "none" && !t.secret) ctx.addIssue({ code: "custom", message: "Webhook-Token fehlt." });
    if (
      t.auth === "header" &&
      Object.keys(t.headers ?? {}).some((h) => h.toLowerCase() === (t.header ?? "X-Api-Key").toLowerCase())
    )
      ctx.addIssue({ code: "custom", message: "Token-Header doppelt vergeben." });
  });
export type Webhook = z.infer<typeof webhookTransportSchema>;

export function envelope(records: unknown, recordsPath?: string, metadata: [string, unknown][] = []): unknown {
  if (!recordsPath) return records;
  // Build fresh containers only, never follow inherited properties.
  const root: Record<string, unknown> = Object.create(null);
  for (const [key, value] of [[recordsPath, records] as const, ...metadata]) {
    const parts = key.slice(1).match(/\.[\w-]+|\[\d+\]/g)!;
    let node = root;
    parts.forEach((part, i) => {
      const field = part.startsWith(".") ? part.slice(1) : part.slice(1, -1);
      const next = parts[i + 1];
      if (!next) node[field] = value;
      else {
        if (!Object.hasOwn(node, field)) node[field] = next.startsWith("[") ? [] : Object.create(null);
        node = node[field] as Record<string, unknown>;
      }
    });
  }
  return root;
}
