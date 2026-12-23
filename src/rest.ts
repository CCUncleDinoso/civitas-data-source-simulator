import { randomBytes, timingSafeEqual } from "node:crypto";
import { TLSSocket } from "node:tls";
import express, { type Request } from "express";
import { envelope, paging, type Rest } from "./http-config.js";
import type { Registry } from "./registry.js";

function equal(a: unknown, b: string) {
  if (typeof a !== "string") return false;
  const bytes = Buffer.from(a),
    expected = Buffer.from(b);
  return bytes.length === expected.length && timingSafeEqual(bytes, expected);
}

const tokens = new WeakMap<Rest, { value: string; expires: number }>();
function authorized(req: Request, t: Rest) {
  const auth = req.get("authorization");
  switch (t.auth) {
    case "basic":
      return equal(auth, "Basic " + Buffer.from(t.username + ":" + t.secret).toString("base64"));
    case "bearer":
      return equal(auth, "Bearer " + t.secret);
    case "header":
      return equal(req.get(t.header ?? "X-Api-Key"), t.secret!);
    case "query":
      return equal(req.query[t.header ?? "api_key"], t.secret!);
    case "oauth2": {
      const token = tokens.get(t);
      return token && token.expires > Date.now() && equal(auth, "Bearer " + token.value);
    }
    case "mtls":
      return (
        req.socket instanceof TLSSocket &&
        req.socket.authorized &&
        req.socket.getPeerCertificate().fingerprint256?.replaceAll(":", "") === t.fingerprint?.toUpperCase()
      );
    default:
      return true;
  }
}

export function restRouter(registry: Registry) {
  const router = express.Router();
  router.post("/data/:id/token", express.urlencoded({ extended: false, limit: "16kb" }), (req, res) => {
    const t = registry.getInput(req.params.id)?.transport;
    if (t?.kind !== "rest" || t.auth !== "oauth2") return res.sendStatus(404);
    // NiFi leaves only unreserved characters unescaped according to RFC 3986.
    const encode = (s: string) =>
      encodeURIComponent(s).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
    const basic = Buffer.from(encode(t.username!) + ":" + encode(t.secret!)).toString("base64");
    if (
      !equal(req.get("authorization"), "Basic " + basic) &&
      !(equal(req.body?.client_id, t.username!) && equal(req.body?.client_secret, t.secret!))
    )
      return res.status(401).json({ error: "invalid_client" });
    if (req.body?.grant_type !== "client_credentials") return res.status(400).json({ error: "unsupported_grant_type" });
    if (t.scope && req.body.scope !== t.scope) return res.status(400).json({ error: "invalid_scope" });
    let token = tokens.get(t);
    if (!token || token.expires <= Date.now() + 1000) {
      token = { value: randomBytes(32).toString("hex"), expires: Date.now() + 3600000 };
      tokens.set(t, token);
    }
    res.set("Cache-Control", "no-store").json({
      access_token: token.value,
      token_type: "Bearer",
      expires_in: Math.floor((token.expires - Date.now()) / 1000),
    });
  });
  router.all("/data/:id", express.text({ type: () => true, limit: "1mb" }), (req, res) => {
    const t = registry.getInput(req.params.id)?.transport;
    if (t?.kind !== "rest") return res.sendStatus(404);
    const method = t.method ?? "GET";
    if (req.method !== method && !(method === "GET" && req.method === "HEAD"))
      return res.set("Allow", method).sendStatus(405);
    if (!authorized(req, t)) return res.sendStatus(401);
    if (
      Object.entries(t.headers ?? {}).some(([k, v]) => req.get(k) !== v) ||
      Object.entries(t.query ?? {}).some(([k, v]) => req.query[k] !== v) ||
      (t.body !== undefined && req.body !== t.body)
    )
      return res.sendStatus(400);
    const rows = registry.records(req.params.id)!;
    const p = paging(t);
    const paged = t.pagination && t.pagination !== "none";
    const page = t.pagination === "page";
    const cursor = t.pagination === "cursor";
    const first = page ? (t.startPage ?? 0) : 0;
    const raw = cursor && t.cursorHeader ? req.get(p.key) : req.query[p.key];
    const value = raw ?? String(first);
    const size = paged ? (req.query[p.size] ?? String(t.pageSize ?? 100)) : String(rows.length);
    if (
      paged &&
      (typeof size !== "string" ||
        !/^\d+$/.test(size) ||
        Number(size) < 1 ||
        Number(size) > 10000 ||
        typeof value !== "string" ||
        !/^\d+$/.test(value) ||
        !Number.isSafeInteger(Number(value)) ||
        Number(value) < first)
    )
      return res.sendStatus(400);
    const offset = !paged ? 0 : page ? (Number(value) - first) * Number(size) : Number(value);
    res
      .set({ "Cache-Control": "no-store", "X-Simuliert": "true" })
      .json(restPayload(t, rows.slice(offset, offset + Number(size)), offset, Number(size), rows.length));
  });
  return router;
}

export function restPayload(
  t: Rest,
  result: readonly unknown[],
  offset: number,
  size: number,
  total: number,
  pageCount = result.length,
) {
  const p = paging(t);
  const meta: [string, unknown][] = [];
  if (t.totalPath) meta.push([t.totalPath, total]);
  if (t.countPath) meta.push([t.countPath, pageCount]);
  if (p.nextPath) {
    const next = offset + pageCount;
    const params = new URLSearchParams({ ...t.query, [p.key]: String(next), [p.size]: String(size) });
    meta.push([p.nextPath, next >= total ? null : t.pagination === "cursor" ? String(next) : "?" + params]);
  }
  return envelope(result, p.recordsPath, meta);
}
