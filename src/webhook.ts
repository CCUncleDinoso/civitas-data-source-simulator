import { setTimeout as delay } from "node:timers/promises";
import { HttpConfigError, envelope, type Webhook } from "./http-config.js";

export class Delivery {
  requests = 0;
  accepted = 0;
  rejected = 0;
  failed = 0;
  sentRecords = 0;
  status: number | null = null;
  requestId: string | null = null;
  durationMs = 0;
  error: string | null = null;
  payload: unknown = null;
}

export function checkDestination(t: Webhook) {
  const url = new URL(t.url);
  const allowed = process.env.WEBHOOK_ALLOWED_ORIGINS?.split(",").map((s) => s.trim());
  if (!allowed?.includes(url.origin))
    throw new HttpConfigError("Webhook-Ziel nicht in WEBHOOK_ALLOWED_ORIGINS freigegeben.");
  if (url.protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
    throw new HttpConfigError("Webhook benötigt HTTPS.");
}

async function problem(response: Response, redact: (text: string) => string) {
  const reader = response.body?.getReader();
  if (!reader) return "";
  try {
    let text = "";
    const decoder = new TextDecoder();
    while (text.length < 8192) {
      const chunk = await reader.read();
      if (chunk.done) break;
      text += decoder.decode(chunk.value, { stream: true });
    }
    const { detail, title, errors, violations } = JSON.parse(text, (_key, value) => {
      if (typeof value === "string") return redact(value);
      if (value && typeof value === "object" && !Array.isArray(value))
        return Object.fromEntries(Object.entries(value).map(([key, v]) => [redact(key), v]));
      return value;
    });
    return [detail ?? title, JSON.stringify(errors ?? violations)].filter(Boolean).join(" ").slice(0, 1024);
  } catch {
    return "";
  } finally {
    await reader.cancel().catch(() => {});
  }
}

function connectionError(error: unknown): string {
  if (!(error instanceof Error)) return "Verbindung fehlgeschlagen";
  if (error.name === "TimeoutError") return "Zeitüberschreitung";
  const cause = error.cause ?? error;
  const code = typeof cause === "object" && cause && "code" in cause ? String(cause.code) : "";
  switch (code) {
    case "ENOTFOUND":
    case "EAI_AGAIN":
      return "DNS-Auflösung fehlgeschlagen";
    case "ECONNREFUSED":
      return "Verbindung abgelehnt. Zielport prüfen.";
    case "ETIMEDOUT":
    case "UND_ERR_CONNECT_TIMEOUT":
      return "Zeitüberschreitung beim Verbindungsaufbau";
    case "EHOSTUNREACH":
    case "ENETUNREACH":
      return "Ziel im Netzwerk nicht erreichbar";
    case "EPROTO":
      return "TLS-Protokollfehler. HTTPS und Zielport prüfen.";
    case "UND_ERR_SOCKET":
      return "Verbindung vom Ziel geschlossen";
    case "ECONNRESET":
      return "Verbindung vom Ziel zurückgesetzt";
    default:
      if (code.startsWith("ERR_SSL_")) return "TLS-Protokollfehler. HTTPS und Zielport prüfen.";
      if (/CERT|TLS|UNABLE_TO_VERIFY|UNABLE_TO_GET_ISSUER/.test(code))
        return "TLS-Zertifikat nicht akzeptiert. Hostname und vertrauenswürdige CA prüfen.";
      return "Verbindung fehlgeschlagen";
  }
}

export async function deliver(t: Webhook, rows: Record<string, unknown>[], stats: Delivery, signal: AbortSignal) {
  checkDestination(t);
  const headers = new Headers(t.headers);
  headers.set("Content-Type", "application/json");
  if (t.auth === "header") headers.set(t.header ?? "X-Api-Key", t.secret!);
  else if (t.auth !== "none") headers.set("Authorization", "Bearer " + t.secret);
  stats.payload = envelope(t.array || rows.length > 1 ? rows : rows[0], t.recordsPath);
  const body = JSON.stringify(stats.payload);
  // A receiver may include a serialized request inside a JSON problem string.
  const secret = t.secret;
  const escaped = secret && JSON.stringify(secret).slice(1, -1);
  const redact = (value: string) => {
    if (!secret) return value;
    if (escaped && escaped !== secret) value = value.replaceAll(escaped, "***");
    return value.replaceAll(secret, "***");
  };
  for (let attempt = 0; !signal.aborted; attempt++) {
    const start = Date.now();
    stats.requests++;
    stats.sentRecords += rows.length;
    stats.status = null;
    stats.requestId = null;
    try {
      const response = await fetch(t.url, {
        method: "POST",
        headers,
        body,
        redirect: "manual",
        signal: AbortSignal.any([signal, AbortSignal.timeout(t.timeoutMs ?? 10000)]),
      });
      stats.status = response.status;
      stats.requestId = redact(response.headers.get("x-request-id") ?? "") || null;
      if (response.ok) {
        stats.accepted++;
        stats.error = null;
        await response.body?.cancel().catch(() => {});
        return true;
      }
      stats.rejected++;
      stats.error = redact(("HTTP " + response.status + " " + (await problem(response, redact))).trim());
      if (response.status < 500 && response.status !== 429 && response.status !== 408) return false;
    } catch (error) {
      if (signal.aborted) return false;
      stats.failed++;
      stats.error = connectionError(error);
    } finally {
      stats.durationMs = Date.now() - start;
    }
    if (attempt >= (t.retries ?? 0)) break;
    await delay(t.retryDelayMs ?? 1000, undefined, { signal }).catch(() => {});
  }
  return false;
}
