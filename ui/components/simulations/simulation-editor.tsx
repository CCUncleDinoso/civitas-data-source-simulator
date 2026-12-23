"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { AlertTriangle, ArrowLeft, Check, Database, Plus, Save } from "lucide-react";

import { PageBody } from "@/components/layout/page-body";
import { FieldEditor } from "@/components/simulations/field-editor";
import { HttpFields } from "./http-fields";
import { SamplePreview } from "@/components/simulations/sample-preview";
import { ViewToggle } from "@/components/simulations/simulation-detail";
import { Button } from "@/components/ui/button";
import { Card, CardHeader } from "@/components/ui/card";
import { CheckedField } from "@/components/ui/checked-field";
import { Field, Input, Select, Textarea } from "@/components/ui/input";
import { NumberInput } from "@/components/ui/parsed-input";
import { Switch } from "@/components/ui/switch";
import { fromJson, toInput, toJson, toScenario } from "@/lib/api-json";
import { createSimulation, saveSimulation } from "@/lib/client";
import { topicFor } from "@/lib/slug";
import { specMessages } from "@/lib/spec-checks";
import {
  hasRows,
  MAX_REPLACE_ROWS_PER_SECOND,
  MAX_REST_ROWS,
  replaceLimit,
  type Cadence,
  type FieldSpec,
  type SimulationDraft,
  type SqlTransport,
  type Transport,
  type WriteMode,
} from "@/lib/types";

const MQTT_FIELDS: FieldSpec[] = [
  { name: "sensorId", spec: { kind: "constant", value: "sensor-001" } },
  { name: "timestamp", spec: { kind: "now" } },
];

/**
 * A table needs a key, and only the running number can produce unique values.
 * Starting a table simulation without one leaves a form that cannot be saved.
 */
const SQL_FIELDS: FieldSpec[] = [
  { name: "id", spec: { kind: "sequence", prefix: "row-", start: 1, padTo: 5 } },
  { name: "erfasst_am", spec: { kind: "now" } },
  { name: "messwert", spec: { kind: "randomWalk", min: 0, max: 100, step: 5, integer: false } },
];

function emptyDraft(brokerUrl: string): SimulationDraft {
  return {
    name: "",
    description: "",
    enabled: false,
    transport: { kind: "mqtt", url: brokerUrl, topic: "" },
    scenario: { intervalSeconds: 10, fields: MQTT_FIELDS },
  };
}

const sameFields = (a: FieldSpec[], b: FieldSpec[]) => JSON.stringify(a) === JSON.stringify(b);

const INTERVAL_PRESETS = [1, 5, 10, 30, 60, 300, 900, 3600];

/** Rows only: master data such as a cadastre exists whole instead of growing. */
const CADENCES: { cadence: Cadence; label: string }[] = [
  { cadence: "interval", label: "Im Takt" },
  { cadence: "fillToLimit", label: "Alles auf einmal" },
];

const WRITE_MODES: { mode: WriteMode; label: string }[] = [
  { mode: "append", label: "Anhängen" },
  { mode: "replace", label: "Ersetzen" },
];

const TRANSPORT_LABEL: Record<Transport["kind"], string> = {
  mqtt: "MQTT-Nachrichten",
  sql: "SQL-Tabelle",
  rest: "REST",
  webhook: "Webhook",
};

/** Empty means the service's default; anything typed must be a whole number in range. */
function rowsError(value: number | undefined, from: number, to: number): string | undefined {
  if (value === undefined || (Number.isInteger(value) && value >= from && value <= to)) return undefined;
  return `Eine ganze Zahl von ${from} bis ${to.toLocaleString("de-DE")}.`;
}

function maxRowsError(value: number | undefined, transport: Transport["kind"], replaceAt?: number): string | undefined {
  if (value === undefined || Number.isNaN(value)) {
    return transport === "rest"
      ? "Pflicht: jeder Abruf liefert die ganze Liste."
      : "Pflicht: jeder Pipeline-Lauf liest die ganze Tabelle.";
  }
  // A replace rewrites every row each tick, so the interval sets the limit.
  if (replaceAt !== undefined) return rowsError(value, 1, replaceLimit(Number.isFinite(replaceAt) ? replaceAt : 1));
  return rowsError(value, 1, transport === "rest" ? MAX_REST_ROWS : 100_000);
}

function intervalError(value: number): string | undefined {
  return Number.isFinite(value) && value >= 1 && value <= 3600 ? undefined : "1 bis 3600.";
}

function validate(draft: SimulationDraft): string[] {
  const errors: string[] = [];
  const fill = hasRows(draft.transport) && draft.scenario.cadence === "fillToLimit";
  const replace = !fill && draft.scenario.writeMode === "replace";
  if (!draft.name.trim()) errors.push("Ein Name fehlt.");
  if (draft.transport.kind === "webhook") {
    if (!draft.transport.url.trim()) errors.push("Webhook-URL fehlt.");
  } else if (draft.transport.kind === "mqtt") {
    // The generator checks the address itself and says what is wrong with it.
    if (!draft.transport.url.trim()) errors.push("Die Broker-Adresse fehlt.");
    if (!draft.transport.topic.trim()) errors.push("Das Topic fehlt.");
  } else {
    if (draft.transport.kind === "rest" && !fill && !replace) {
      errors.push("Eine REST-Liste wächst nicht: „Ersetzen“ oder „Alles auf einmal“ wählen.");
    }
    if (draft.transport.kind === "sql") {
      if (!draft.transport.table.trim()) errors.push("Der Tabellenname fehlt.");
      const key = draft.scenario.fields.find((f) => f.name === draft.scenario.primaryKey);
      if (!key) errors.push("Eine SQL-Simulation braucht einen Primärschlüssel.");
      else if (replace && key.spec.kind !== "sequence") {
        errors.push("Beim Ersetzen braucht der Primärschlüssel eine laufende Nummer.");
      }
      for (const f of draft.scenario.fields) {
        if (f.name.includes(".")) errors.push(`Spaltennamen dürfen keine Punkte enthalten: ${f.name}`);
      }
    }
    const maxRows = maxRowsError(
      draft.scenario.maxRows,
      draft.transport.kind,
      replace ? draft.scenario.intervalSeconds : undefined,
    );
    if (maxRows) errors.push(`${replace ? "Zeilen je Takt" : "Obergrenze (Zeilen)"}: ${maxRows}`);
    // A fill or a replace writes a whole set at once; these two are not used then.
    const seedRows = fill || replace ? undefined : rowsError(draft.scenario.seedRows, 0, 10_000);
    if (seedRows) errors.push(`Zeilen beim Start: ${seedRows}`);
    const insertsPerTick = fill || replace ? undefined : rowsError(draft.scenario.insertsPerTick, 0, 100);
    if (insertsPerTick) errors.push(`Zeilen pro Tick: ${insertsPerTick}`);
  }
  if (draft.scenario.fields.length === 0) errors.push("Mindestens ein Feld wird gebraucht.");
  const names = draft.scenario.fields.map((f) => f.name.trim());
  if (names.some((n) => !n)) errors.push("Jedes Feld braucht einen Namen.");
  if (new Set(names).size !== names.length) errors.push("Feldnamen müssen eindeutig sein.");
  for (const f of draft.scenario.fields) errors.push(...specMessages(f.name, f.spec));
  if (!fill && intervalError(draft.scenario.intervalSeconds)) {
    errors.push("Der Takt muss zwischen 1 s und 1 h liegen.");
  }
  return errors;
}

export function SimulationEditor({
  id,
  initial,
  initialMode = "fields",
  fromDataStructure,
  defaultBrokerUrl = "",
  webhooks = [],
}: {
  id?: string;
  initial?: SimulationDraft;
  initialMode?: "fields" | "json";
  /** Portal data structure the fields came from, if any. */
  fromDataStructure?: string;
  defaultBrokerUrl?: string;
  webhooks?: { id: string; name: string }[];
}) {
  const router = useRouter();
  const isEdit = Boolean(id);
  const [draft, setDraft] = useState<SimulationDraft>(() => initial ?? emptyDraft(defaultBrokerUrl));
  // The topic follows the name until someone types one. A saved topic may have subscribers.
  const [topicTouched, setTopicTouched] = useState(isEdit);
  const [submitted, setSubmitted] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [mode, setMode] = useState<"fields" | "json">(initialMode);
  const [jsonText, setJsonText] = useState(() => (initialMode === "json" ? toJson(draft) : ""));
  const [jsonError, setJsonError] = useState<string | null>(null);
  const [jsonApplied, setJsonApplied] = useState(false);
  const lastSql = useRef<SqlTransport | null>(initial?.transport.kind === "sql" ? initial.transport : null);
  const errors = validate(draft);
  const rows = hasRows(draft.transport);
  const fill = rows && draft.scenario.cadence === "fillToLimit";
  const replace = rows && !fill && draft.scenario.writeMode === "replace";
  const unit = draft.transport.kind === "rest" ? "Liste" : "Tabelle";
  // The platform never deletes, so rows that a replace drops stay there for good.
  const dropsRows =
    replace &&
    initial !== undefined &&
    initial.transport.kind === draft.transport.kind &&
    (initial.scenario.writeMode !== "replace" || (draft.scenario.maxRows ?? 0) < (initial.scenario.maxRows ?? 0));

  const setFields = (fields: FieldSpec[]) => setDraft((d) => ({ ...d, scenario: { ...d.scenario, fields } }));

  const setName = (name: string) =>
    setDraft((d) =>
      !topicTouched && d.transport.kind === "mqtt"
        ? { ...d, name, transport: { ...d.transport, topic: topicFor(name) } }
        : { ...d, name },
    );

  const switchMode = (next: "fields" | "json") => {
    if (next === "json") {
      setJsonText(toJson(draft));
      setJsonError(null);
      setJsonApplied(false);
    }
    setMode(next);
  };

  const applyJson = () => {
    try {
      setDraft(fromJson(jsonText));
      setTopicTouched(true);
      setJsonError(null);
      setJsonApplied(true);
    } catch (error) {
      setJsonError(error instanceof Error ? error.message : String(error));
      setJsonApplied(false);
    }
  };

  const jsonDirty = mode === "json" && jsonText !== toJson(draft);

  const save = async () => {
    setSubmitted(true);
    setSaveError(null);
    let toSave = draft;
    if (mode === "json") {
      try {
        toSave = fromJson(jsonText);
        setDraft(toSave);
        setJsonError(null);
      } catch (error) {
        setJsonError(error instanceof Error ? error.message : String(error));
        return;
      }
    }
    if (validate(toSave).length > 0) return;

    setSaving(true);
    try {
      const input = toInput(toSave);
      const saved = id ? await saveSimulation(id, input) : await createSimulation(input);
      router.push(`/simulations/${saved.id}`);
      router.refresh();
    } catch (error) {
      // A 502 means the broker or database refused; nothing was registered.
      setSaveError(error instanceof Error ? error.message : String(error));
      setSaving(false);
    }
  };

  /**
   * Swaps the starting fields when they are still untouched, so a table opens
   * ready to save rather than with message-shaped leftovers. Fields the user
   * edited are kept; a table then only gains the key it cannot do without.
   */
  const switchTransport = (kind: Transport["kind"]) => {
    // The table typed before comes back with the switch.
    if (draft.transport.kind === "sql") lastSql.current = draft.transport;
    setDraft((d) => {
      if (kind === d.transport.kind) return d;

      if (kind === "webhook")
        return {
          ...d,
          transport: initial?.transport.kind === "webhook" ? initial.transport : { kind, url: "", auth: "bearer" },
          scenario: { ...d.scenario, primaryKey: undefined, cadence: undefined, writeMode: undefined },
        };
      if (kind === "mqtt") {
        const fields = sameFields(d.scenario.fields, SQL_FIELDS) ? MQTT_FIELDS : d.scenario.fields;
        // A saved simulation gets its own address back, not a new one.
        const saved = isEdit && initial?.transport.kind === "mqtt" ? initial.transport : null;
        return {
          ...d,
          transport: saved ?? { kind: "mqtt", url: defaultBrokerUrl, topic: topicFor(d.name) },
          // A broker keeps no rows, so there is nothing to fill or replace.
          scenario: { ...d.scenario, fields, primaryKey: undefined, cadence: undefined, writeMode: undefined },
        };
      }

      const untouched = sameFields(d.scenario.fields, MQTT_FIELDS);
      let fields = untouched ? SQL_FIELDS : d.scenario.fields;
      if (!fields.some((f) => f.spec.kind === "sequence")) {
        fields = [SQL_FIELDS[0], ...fields];
      }
      const maxRows = d.scenario.maxRows ?? (kind === "rest" ? 100 : 5000);
      // A key that no longer names a field is picked again.
      const primaryKey = fields.some((f) => f.name === d.scenario.primaryKey)
        ? d.scenario.primaryKey
        : fields.find((f) => f.spec.kind === "sequence")?.name;
      return {
        ...d,
        transport:
          kind === "rest"
            ? initial?.transport.kind === "rest"
              ? initial.transport
              : { kind: "rest" }
            : (lastSql.current ?? { kind: "sql", table: "" }),
        scenario: {
          ...d.scenario,
          fields,
          primaryKey,
          seedRows: d.scenario.seedRows ?? 100,
          insertsPerTick: d.scenario.insertsPerTick ?? 1,
          maxRows: kind === "rest" ? Math.min(maxRows, MAX_REST_ROWS) : maxRows,
          // A REST list does not grow; see the service's validation.
          writeMode: kind === "rest" ? "replace" : d.scenario.writeMode,
        },
      };
    });
  };

  const setScenario = (patch: Partial<SimulationDraft["scenario"]>) =>
    setDraft((d) => ({ ...d, scenario: { ...d.scenario, ...patch } }));

  return (
    <PageBody>
      <Link
        href={id ? `/simulations/${id}` : "/simulations"}
        className="mb-2 inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
      >
        <ArrowLeft className="size-3.5" /> Zurück
      </Link>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl">{isEdit ? "Simulation bearbeiten" : "Neue Simulation"}</h1>
        <ViewToggle value={mode} onChange={switchMode} labels={{ fields: "Formular", json: "JSON (Experten)" }} />
      </div>

      {fromDataStructure ? (
        <div className="mb-4 flex items-center gap-2 rounded-md border bg-muted/50 px-3 py-2 text-sm">
          <Database className="size-4 text-muted-foreground" />
          Felder aus der Portal-Datenstruktur <span className="font-medium">{fromDataStructure}</span> vorbelegt. Jeder
          Generator ist ein Vorschlag – anpassen, was nicht passt.
        </div>
      ) : null}

      {saveError ? (
        <div className="mb-4 flex items-start gap-2 rounded-md border border-error/40 bg-error/10 px-3 py-2 text-sm">
          <AlertTriangle className="mt-0.5 size-4 shrink-0" />
          <div>
            <span className="font-medium">Speichern fehlgeschlagen.</span> <span>{saveError}</span>
          </div>
        </div>
      ) : null}

      {submitted && errors.length > 0 ? (
        <ul className="mb-4 list-disc rounded-md border border-error/40 bg-error/10 px-3 py-2 pl-7 text-sm">
          {errors.map((e) => (
            <li key={e}>{e}</li>
          ))}
        </ul>
      ) : null}

      <div className="grid gap-5 xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        {mode === "json" ? (
          <Card className="flex flex-col overflow-hidden">
            <CardHeader
              title="Konfiguration (JSON)"
              description="Der Body von PUT /simulations/{id}, so wie die Control-API ihn prüft."
              action={
                <Button
                  type="button"
                  variant={jsonDirty ? "default" : "outline"}
                  size="sm"
                  onClick={applyJson}
                  disabled={!jsonDirty && jsonApplied}
                >
                  <Check /> {jsonApplied && !jsonDirty ? "Übernommen" : "Übernehmen"}
                </Button>
              }
            />
            {jsonError ? (
              <div className="border-b border-error/40 bg-error/10 px-4 py-2 text-sm">{jsonError}</div>
            ) : null}
            <textarea
              value={jsonText}
              onChange={(e) => {
                setJsonText(e.target.value);
                setJsonApplied(false);
              }}
              spellCheck={false}
              aria-label="Konfiguration als JSON"
              className="min-h-[36rem] flex-1 resize-y bg-foreground/95 p-4 font-mono text-xs leading-relaxed text-background/90 outline-none"
            />
          </Card>
        ) : (
          <div className="flex flex-col gap-5">
            <Card>
              <CardHeader title="Allgemein" />
              <div className="grid gap-4 px-5 py-4">
                <div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_auto]">
                  <Field label="Name">
                    <Input
                      value={draft.name}
                      onChange={(e) => setName(e.target.value)}
                      placeholder="z. B. Verkehrszählung Hauptstraße"
                    />
                  </Field>
                  <Field label="Nach dem Speichern">
                    <label className="flex h-9 items-center gap-2 text-sm">
                      <Switch checked={draft.enabled} onCheckedChange={(enabled) => setDraft({ ...draft, enabled })} />
                      {draft.enabled ? "sofort senden" : "pausiert anlegen"}
                    </label>
                  </Field>
                </div>
                <Field label="Beschreibung" hint="Wofür ist diese Simulation da? Erscheint in der Liste.">
                  <Textarea
                    value={draft.description}
                    onChange={(e) => setDraft({ ...draft, description: e.target.value })}
                  />
                </Field>
              </div>
            </Card>

            <Card>
              <CardHeader title="Ziel" description="Wohin die Daten gehen." />
              <div className="grid gap-4 px-5 py-4">
                <div className="flex flex-wrap gap-1 rounded-md bg-muted p-1 text-sm sm:w-fit">
                  {(["mqtt", "sql", "rest", "webhook"] as const).map((kind) => (
                    <button
                      key={kind}
                      type="button"
                      onClick={() => switchTransport(kind)}
                      className={`rounded px-4 py-1.5 font-medium transition-colors ${
                        draft.transport.kind === kind
                          ? "bg-background shadow-xs"
                          : "text-muted-foreground hover:text-foreground"
                      }`}
                    >
                      {TRANSPORT_LABEL[kind]}
                    </button>
                  ))}
                </div>
                {draft.transport.kind === "webhook" && webhooks.length > 0 && (
                  <Field
                    label="Webhook aus CIVITAS/CORE"
                    hint="Öffnet einen neuen Entwurf mit der Datenstruktur der Quelle. Token separat eintragen."
                  >
                    <Select
                      value={draft.origin?.dataSource?.id ?? ""}
                      onChange={(e) => {
                        if (e.target.value && confirm("Aktuellen Entwurf durch die Portal-Datenquelle ersetzen?"))
                          router.push("/simulations/new?source=" + encodeURIComponent(e.target.value));
                      }}
                    >
                      <option value="">Manuell konfigurieren</option>
                      {webhooks.map((w) => (
                        <option key={w.id} value={w.id}>
                          {w.name}
                        </option>
                      ))}
                    </Select>
                  </Field>
                )}
                {(draft.transport.kind === "rest" || draft.transport.kind === "webhook") && (
                  <HttpFields value={draft.transport} change={(transport) => setDraft({ ...draft, transport })} />
                )}
                {draft.transport.kind === "webhook" ? null : draft.transport.kind === "mqtt" ? (
                  <div className="grid gap-4 sm:grid-cols-2">
                    <Field label="Broker" hint="So, wie der Generator den Broker erreicht – nicht Ihr Browser.">
                      <Input
                        placeholder="mqtt://broker:1883"
                        value={draft.transport.url}
                        onChange={(e) =>
                          setDraft({
                            ...draft,
                            transport: {
                              kind: "mqtt",
                              url: e.target.value,
                              topic: draft.transport.kind === "mqtt" ? draft.transport.topic : "",
                            },
                          })
                        }
                        className="font-mono"
                      />
                    </Field>
                    <Field
                      label="Topic"
                      hint={
                        topicTouched
                          ? "Die Pipeline abonniert genau dieses Topic."
                          : "Die Pipeline abonniert genau dieses Topic. Folgt dem Namen, bis Sie es selbst ändern."
                      }
                    >
                      <Input
                        placeholder="civitas/name-der-simulation"
                        value={draft.transport.topic}
                        onChange={(e) => {
                          setTopicTouched(true);
                          setDraft({
                            ...draft,
                            transport: {
                              kind: "mqtt",
                              url: draft.transport.kind === "mqtt" ? draft.transport.url : "",
                              topic: e.target.value,
                            },
                          });
                        }}
                        className="font-mono"
                      />
                    </Field>
                  </div>
                ) : (
                  <div className="grid gap-4 sm:grid-cols-2">
                    {draft.transport.kind === "sql" ? (
                      <>
                        <Field
                          label="Tabelle"
                          hint="Mit Schema, z. B. kataster.kiez_baeume. Die Datenbank kommt aus der Generator-Konfiguration."
                        >
                          <Input
                            value={draft.transport.table}
                            onChange={(e) => setDraft({ ...draft, transport: { kind: "sql", table: e.target.value } })}
                            className="font-mono"
                          />
                        </Field>
                        <Field label="Primärschlüssel" hint="Nur „Laufende Nummer“ liefert eindeutige Werte.">
                          <Select
                            value={draft.scenario.primaryKey ?? ""}
                            onChange={(e) => setScenario({ primaryKey: e.target.value || undefined })}
                          >
                            <option value="">– wählen –</option>
                            {draft.scenario.fields.map((f) => (
                              <option key={f.name} value={f.name}>
                                {f.name}
                              </option>
                            ))}
                          </Select>
                        </Field>
                      </>
                    ) : (
                      <p className="text-sm text-muted-foreground sm:col-span-2">
                        Abruf beim Generator · {draft.transport.method ?? "GET"} /data/{id ?? "〈ID〉"}
                      </p>
                    )}
                    {!fill && !replace && (
                      <>
                        <CheckedField
                          label="Zeilen beim Start"
                          hint="Damit die Karte nie leer ist."
                          error={rowsError(draft.scenario.seedRows, 0, 10_000)}
                          showError={submitted}
                        >
                          {(invalid) => (
                            <NumberInput
                              value={draft.scenario.seedRows}
                              integer
                              placeholder="0"
                              invalid={invalid}
                              onValueChange={(seedRows) =>
                                setDraft((d) => ({ ...d, scenario: { ...d.scenario, seedRows } }))
                              }
                            />
                          )}
                        </CheckedField>
                        <CheckedField
                          label="Zeilen pro Tick"
                          error={rowsError(draft.scenario.insertsPerTick, 0, 100)}
                          showError={submitted}
                        >
                          {(invalid) => (
                            <NumberInput
                              value={draft.scenario.insertsPerTick}
                              integer
                              placeholder="1"
                              invalid={invalid}
                              onValueChange={(insertsPerTick) =>
                                setDraft((d) => ({ ...d, scenario: { ...d.scenario, insertsPerTick } }))
                              }
                            />
                          )}
                        </CheckedField>
                      </>
                    )}
                    <CheckedField
                      label={replace ? "Zeilen je Takt" : "Obergrenze (Zeilen)"}
                      hint={
                        replace
                          ? `Jeder Takt ersetzt die ganze ${unit} durch so viele frische Zeilen, mit denselben Schlüsseln. Höchstens ${MAX_REPLACE_ROWS_PER_SECOND.toLocaleString("de-DE")} Zeilen pro Sekunde, bei diesem Takt also ${replaceLimit(Number.isFinite(draft.scenario.intervalSeconds) ? draft.scenario.intervalSeconds : 1).toLocaleString("de-DE")}.`
                          : draft.transport.kind === "rest"
                            ? `Pflicht, höchstens ${MAX_REST_ROWS.toLocaleString("de-DE")}: jeder Abruf liefert die ganze Liste.`
                            : "Pflicht: jeder Pipeline-Lauf liest die ganze Tabelle."
                      }
                      error={maxRowsError(
                        draft.scenario.maxRows,
                        draft.transport.kind,
                        replace ? draft.scenario.intervalSeconds : undefined,
                      )}
                      showError={submitted}
                    >
                      {(invalid) => (
                        <NumberInput
                          value={draft.scenario.maxRows}
                          integer
                          invalid={invalid}
                          onValueChange={(maxRows) => setDraft((d) => ({ ...d, scenario: { ...d.scenario, maxRows } }))}
                        />
                      )}
                    </CheckedField>
                  </div>
                )}
              </div>
            </Card>

            <Card>
              <CardHeader title="Takt" description="Wie oft Daten erzeugt werden." />
              <div className="grid gap-3 px-5 py-4">
                {rows && (
                  <div className="flex flex-wrap gap-1">
                    {CADENCES.map(({ cadence, label }) => (
                      <button
                        key={cadence}
                        type="button"
                        onClick={() => setScenario({ cadence })}
                        className={`rounded-full border px-3 py-1 text-xs font-medium transition-colors ${
                          (draft.scenario.cadence ?? "interval") === cadence
                            ? "border-primary bg-primary text-primary-foreground"
                            : "hover:bg-muted"
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                )}
                {fill ? (
                  <p className="text-xs text-muted-foreground">
                    Beim Start wird die {unit} bis zur Obergrenze befüllt, danach kommen keine Zeilen dazu. Ein Neustart
                    ergänzt nur, was fehlt. Richtig für Stammdaten wie ein Baumkataster.
                  </p>
                ) : (
                  <>
                    {draft.transport.kind === "rest" && (
                      <p className="text-xs text-muted-foreground">
                        Bei jedem Takt wird die ganze Liste neu geschrieben, mit denselben Schlüsseln. Eine wachsende
                        Liste gibt es nicht: sie lebt im Speicher und würde nach einem Neustart von vorn zählen.
                      </p>
                    )}
                    {draft.transport.kind === "sql" && (
                      <div className="grid gap-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-xs text-muted-foreground">Bei jedem Takt:</span>
                          <div className="flex flex-wrap gap-1 rounded-md bg-muted p-1 text-xs">
                            {WRITE_MODES.map(({ mode, label }) => (
                              <button
                                key={mode}
                                type="button"
                                aria-pressed={(draft.scenario.writeMode ?? "append") === mode}
                                onClick={() => setScenario({ writeMode: mode })}
                                className={`rounded px-3 py-1 font-medium transition-colors ${
                                  (draft.scenario.writeMode ?? "append") === mode
                                    ? "bg-background shadow-xs"
                                    : "text-muted-foreground hover:text-foreground"
                                }`}
                              >
                                {label}
                              </button>
                            ))}
                          </div>
                        </div>
                        <p className="text-xs text-muted-foreground">
                          {replace
                            ? `Die ganze ${unit} wird geleert und neu geschrieben, mit denselben Schlüsseln. Sie zeigt immer nur den aktuellen Stand, und die Plattform überschreibt ihre Zeilen.`
                            : `Neue Zeilen kommen hinten dazu, bis die Obergrenze erreicht ist. Die ${unit} wächst zu einem Verlauf.`}
                        </p>
                      </div>
                    )}
                    {dropsRows ? (
                      <p className="flex items-start gap-2 rounded-md border border-warn/50 bg-warn/15 px-3 py-2 text-xs">
                        <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                        Zeilen, die dadurch aus der {unit} verschwinden, bleiben auf der Plattform mit ihren letzten
                        Werten stehen: die Plattform löscht nie. Bei Bedarf dort von Hand aufräumen.
                      </p>
                    ) : null}
                    <div className="flex flex-wrap gap-1">
                      {INTERVAL_PRESETS.map((s) => (
                        <button
                          key={s}
                          type="button"
                          onClick={() => setDraft({ ...draft, scenario: { ...draft.scenario, intervalSeconds: s } })}
                          className={`rounded-full border px-3 py-1 text-xs font-medium transition-colors ${
                            draft.scenario.intervalSeconds === s
                              ? "border-primary bg-primary text-primary-foreground"
                              : "hover:bg-muted"
                          }`}
                        >
                          {s < 60 ? `${s} s` : s < 3600 ? `${s / 60} min` : "1 h"}
                        </button>
                      ))}
                    </div>
                    <CheckedField
                      label="Intervall in Sekunden"
                      hint="1 bis 3600."
                      className="sm:w-64"
                      error={intervalError(draft.scenario.intervalSeconds)}
                      showError={submitted}
                    >
                      {(invalid) => (
                        <NumberInput
                          value={draft.scenario.intervalSeconds}
                          invalid={invalid}
                          onValueChange={(seconds) =>
                            setDraft((d) => ({
                              ...d,
                              scenario: { ...d.scenario, intervalSeconds: seconds ?? Number.NaN },
                            }))
                          }
                        />
                      )}
                    </CheckedField>
                  </>
                )}
              </div>
            </Card>

            <Card>
              <CardHeader
                title="Felder"
                description="Jedes Feld der Nachricht bzw. jede Spalte der Zeile und wie ihr Wert entsteht."
                action={
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() =>
                      setFields([
                        ...draft.scenario.fields,
                        { name: "", spec: { kind: "randomWalk", min: 0, max: 100, step: 5, integer: false } },
                      ])
                    }
                  >
                    <Plus /> Feld
                  </Button>
                }
              />
              <div className="grid gap-3 bg-muted/30 px-5 py-4">
                {draft.scenario.fields.map((field, index) => (
                  <FieldEditor
                    key={index}
                    field={field}
                    isPrimaryKey={draft.transport.kind === "sql" && draft.scenario.primaryKey === field.name}
                    showErrors={submitted}
                    onChange={(next) => setFields(draft.scenario.fields.map((f, i) => (i === index ? next : f)))}
                    onRemove={() => setFields(draft.scenario.fields.filter((_, i) => i !== index))}
                  />
                ))}
                {draft.scenario.fields.length === 0 ? (
                  <p className="text-sm text-muted-foreground">Noch keine Felder.</p>
                ) : null}
              </div>
            </Card>
          </div>
        )}

        <Card className="flex min-h-[28rem] flex-col overflow-hidden xl:sticky xl:top-0 xl:max-h-[calc(100svh-6rem)]">
          <SamplePreview transport={draft.transport} scenario={toScenario(draft)} />
        </Card>
      </div>

      <div className="mt-5 flex justify-end gap-2">
        <Button variant="outline" asChild>
          <Link href={id ? `/simulations/${id}` : "/simulations"}>Abbrechen</Link>
        </Button>
        <Button onClick={() => void save()} disabled={saving}>
          <Save /> {saving ? "Speichern…" : isEdit ? "Speichern" : "Anlegen"}
        </Button>
      </div>
    </PageBody>
  );
}
