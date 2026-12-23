import { useState } from "react";
import { pairMap, type Pair } from "@/lib/http";
import { Field, Input, Select, Textarea } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import type { RestTransport, WebhookTransport } from "@/lib/types";

type Http = RestTransport | WebhookTransport;

export function HttpFields({
  value: t,
  change,
  onInvalid,
}: {
  onInvalid: (invalid: boolean) => void;
  value: Http;
  change: (t: Http) => void;
}) {
  const rest = t.kind === "rest";
  const auth = t.auth ?? (rest ? "none" : "bearer");
  const patch = (values: Record<string, unknown>) => change({ ...t, ...values });
  function input(key: string, label: string, placeholder = "", type = "text", hint?: string) {
    const value = Reflect.get(t, key);
    return (
      <Field label={label} hint={hint}>
        <Input
          type={type}
          value={value ?? ""}
          placeholder={placeholder}
          onChange={(e) =>
            patch({
              [key]: e.target.value === "" ? undefined : type === "number" ? Number(e.target.value) : e.target.value,
            })
          }
        />
      </Field>
    );
  }
  const [rows, setRows] = useState(() => ({
    headers: Object.entries(t.headers ?? {}),
    query: Object.entries(rest ? (t.query ?? {}) : {}),
  }));
  function pairs(key: "headers" | "query", label: string) {
    const values = rows[key];
    function update(entries: Pair[]) {
      const next = { ...rows, [key]: entries };
      setRows(next);
      const headers = pairMap(next.headers, true),
        query = pairMap(next.query, false);
      onInvalid(!headers || !query);
      if (headers && query) patch(rest ? { headers, query } : { headers });
    }
    return (
      <div className="grid gap-2 sm:col-span-2">
        {!pairMap(values, key === "headers") && (
          <p role="alert">
            Namen müssen ausgefüllt und eindeutig sein. Bitte vor dem Speichern oder Wechsel zu JSON korrigieren.
          </p>
        )}
        {values.map(([k, v], i) => (
          <div className="flex gap-2" key={i}>
            <Input
              aria-label="Name"
              placeholder="Name"
              value={k}
              onChange={(e) => {
                update(values.map((pair, j) => (i === j ? [e.target.value, v] : pair)));
              }}
            />
            <Input
              aria-label="Wert"
              placeholder="Wert (öffentlich)"
              value={v}
              onChange={(e) => {
                update(values.map((pair, j) => (i === j ? [k, e.target.value] : pair)));
              }}
            />
            <Button type="button" variant="outline" onClick={() => update(values.filter((_, j) => i !== j))}>
              Entfernen
            </Button>
          </div>
        ))}
        <Button
          className="w-fit"
          type="button"
          variant="outline"
          disabled={values.some(([k]) => !k)}
          onClick={() => update([...values, ["", ""]])}
        >
          + {label}
        </Button>
      </div>
    );
  }
  return (
    <div className="grid gap-4 sm:grid-cols-2">
      {rest ? (
        <Field label="HTTP-Methode">
          <Select value={t.method ?? "GET"} onChange={(e) => patch({ method: e.target.value, body: undefined })}>
            {["GET", "POST", "PUT", "PATCH", "DELETE"].map((m) => (
              <option key={m}>{m}</option>
            ))}
          </Select>
        </Field>
      ) : (
        <Field label="Webhook-URL" hint="Das Ziel muss am Generator freigegeben sein.">
          <Input
            type="url"
            value={t.url}
            placeholder="https://api.example.org/v1/webhooks/…"
            onChange={(e) => patch({ url: e.target.value, secret: t.secret === "********" ? undefined : t.secret })}
          />
        </Field>
      )}
      <Field label="Authentifizierung">
        <Select
          value={auth}
          onChange={(e) =>
            patch({
              auth: e.target.value,
              secret: undefined,
              header: undefined,
              username: undefined,
              scope: undefined,
              fingerprint: undefined,
            })
          }
        >
          <option value="none">Keine</option>
          <option value="bearer">Bearer Token</option>
          <option value="header">API-Token im Header</option>
          {rest && (
            <>
              <option value="basic">Basic Auth</option>
              <option value="query">API-Token im Query-Parameter</option>
              <option value="oauth2">OAuth 2.0 · Client Credentials</option>
              <option value="mtls">Client-Zertifikat (mTLS)</option>
            </>
          )}
        </Select>
      </Field>
      {(auth === "basic" || auth === "oauth2") && input("username", auth === "basic" ? "Benutzername" : "Client-ID")}
      {auth === "oauth2" && input("scope", "Scope (optional)")}
      {auth === "mtls" && input("fingerprint", "SHA-256-Fingerabdruck", "64 Hex-Zeichen ohne Doppelpunkte")}
      {auth === "header" && input("header", "Header-Name", "X-Api-Key")}
      {auth === "query" && input("header", "Query-Parameter", "api_key")}
      {auth !== "none" && auth !== "mtls" && (
        <div className="grid gap-2">
          {input(
            "secret",
            auth === "basic" ? "Passwort" : auth === "oauth2" ? "Client Secret" : "Token",
            "",
            "password",
            rest
              ? "Vor dem Speichern kopieren. Danach wird der Wert maskiert."
              : "Token aus dem Portal. Gespeicherte Werte sind maskiert.",
          )}
          {rest && (
            <div className="flex gap-2">
              <Button type="button" variant="outline" onClick={() => patch({ secret: crypto.randomUUID() })}>
                Generieren
              </Button>
              {t.secret && t.secret !== "********" && (
                <Button type="button" variant="outline" onClick={() => void navigator.clipboard.writeText(t.secret!)}>
                  Kopieren
                </Button>
              )}
            </div>
          )}
        </div>
      )}
      {rest ? (
        <>
          <Field label="Pagination">
            <Select
              value={t.pagination ?? "none"}
              onChange={(e) =>
                patch({
                  pagination: e.target.value,
                  parameter: undefined,
                  sizeParameter: undefined,
                  nextPath: undefined,
                  cursorHeader: undefined,
                  startPage: undefined,
                  countPath: undefined,
                  totalPath: undefined,
                })
              }
            >
              <option value="none">Keine</option>
              <option value="page">Seitennummer</option>
              <option value="offset">Limit / Offset</option>
              <option value="cursor">Cursor</option>
              <option value="link">Next Link</option>
            </Select>
          </Field>
          {t.pagination && t.pagination !== "none" && (
            <>
              {input("pageSize", "Standardgröße", "100", "number")}
              {input(
                "parameter",
                "Positionsparameter",
                t.pagination === "page" ? "page" : t.pagination === "cursor" ? "cursor" : "offset",
              )}
              {input("sizeParameter", "Größenparameter", t.pagination === "page" ? "size" : "limit")}
              {t.pagination === "page" && input("startPage", "Erste Seite", "0", "number")}
              {input("totalPath", "Pfad zur Gesamtzahl", "z. B. $.meta.total")}
              {input("countPath", "Pfad zur Anzahl pro Seite", "z. B. $.meta.count")}
              {t.pagination === "cursor" && (
                <label>
                  <input
                    type="checkbox"
                    checked={!!t.cursorHeader}
                    onChange={(e) => patch({ cursorHeader: e.target.checked })}
                  />{" "}
                  Cursor im Header
                </label>
              )}
              {(t.pagination === "cursor" || t.pagination === "link") &&
                input("nextPath", "Pfad zur Fortsetzung", t.pagination === "cursor" ? "$.next_cursor" : "$.links.next")}
            </>
          )}
          {["POST", "PATCH", "PUT"].includes(t.method ?? "") && (
            <Field label="Erwarteter Request-Body (optional)">
              <Textarea value={t.body ?? ""} onChange={(e) => patch({ body: e.target.value || undefined })} />
            </Field>
          )}
        </>
      ) : (
        <>
          {input("batchSize", "Datensätze pro Request", "1", "number")}
          <label>
            <input type="checkbox" checked={!!t.array} onChange={(e) => patch({ array: e.target.checked })} />{" "}
            Einzelwerte als Array senden
          </label>
          {input("timeoutMs", "Timeout (ms)", "10000", "number")}
          {input("retries", "Wiederholungen", "0", "number", "Kann Duplikate erzeugen. Maximal 5.")}
          {!!t.retries && input("retryDelayMs", "Wartezeit (ms)", "1000", "number")}
        </>
      )}
      {input(
        "recordsPath",
        "JSON-Pfad der Datensätze",
        rest && (t.pagination === "cursor" || t.pagination === "link" || t.countPath || t.totalPath)
          ? "$.data"
          : "z. B. $.items",
      )}
      {pairs("headers", rest ? "Erwarteter Header" : "Zusätzlicher Header")}
      {rest && pairs("query", "Erwarteter Query-Parameter")}
    </div>
  );
}
