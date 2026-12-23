"use client";

import { useEffect, useState } from "react";
import { AlertTriangle, RefreshCw } from "lucide-react";

import { Button } from "@/components/ui/button";
import { sampleScenario } from "@/lib/client";
import type { Transport, WireScenario } from "@/lib/types";

/** Rendered by the generator itself, so this is what it would publish. */
export function SamplePreview({ scenario, transport }: { scenario: WireScenario; transport: Transport }) {
  const requested =
    transport.kind === "webhook"
      ? (transport.batchSize ?? 1)
      : transport.kind === "rest"
        ? Math.min(
            scenario.maxRows ?? 3,
            transport.pagination && transport.pagination !== "none" ? (transport.pageSize ?? 100) : 10000,
          )
        : 3;
  const count = Math.max(1, Math.min(50, requested));
  const [records, setRecords] = useState<Record<string, unknown>[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [nonce, setNonce] = useState(0);
  const shape =
    transport.kind === "rest"
      ? {
          kind: "rest",
          pagination: transport.pagination,
          parameter: transport.parameter,
          sizeParameter: transport.sizeParameter,
          pageSize: transport.pageSize,
          recordsPath: transport.recordsPath,
          nextPath: transport.nextPath,
          countPath: transport.countPath,
          totalPath: transport.totalPath,
          query: transport.query,
        }
      : transport.kind === "webhook"
        ? {
            kind: "webhook",
            recordsPath: transport.recordsPath,
            array: transport.array,
            batchSize: transport.batchSize,
          }
        : undefined;
  const key = JSON.stringify({ scenario, shape });

  useEffect(() => {
    let cancelled = false;
    // Debounced: the scenario changes on every keystroke.
    const timer = setTimeout(async () => {
      setLoading(true);
      try {
        const input = JSON.parse(key);
        const next = await sampleScenario(input.scenario, count, input.shape);
        if (!cancelled) {
          setRecords(next);
          setError(null);
        }
      } catch (caught) {
        if (!cancelled) setError(caught instanceof Error ? caught.message : String(caught));
      } finally {
        if (!cancelled) setLoading(false);
      }
    }, 400);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [key, count, nonce]);

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center justify-between border-b px-4 py-2.5">
        <div className="grid">
          <span className="text-sm font-medium">Vorschau</span>
          <span className="text-xs text-muted-foreground">
            {requested > 50 ? "Auszug · erste 50 Datensätze" : "Vom Generator gerendert, nichts gesendet"}
          </span>
        </div>
        <Button type="button" variant="ghost" size="sm" onClick={() => setNonce((n) => n + 1)} disabled={loading}>
          <RefreshCw className={loading ? "animate-spin" : ""} /> Neu würfeln
        </Button>
      </div>
      {error ? (
        <div className="flex items-start gap-2 border-b border-error/40 bg-error/10 px-4 py-2 text-sm">
          <AlertTriangle className="mt-0.5 size-4 shrink-0" />
          <span>{error}</span>
        </div>
      ) : null}
      <div className="flex-1 overflow-y-auto bg-foreground/95 p-3 font-mono text-xs text-background/90">
        {records.length === 0 && !error ? (
          <p className="p-2 text-background/50">{loading ? "Wird gerendert…" : "Noch keine Vorschau."}</p>
        ) : null}
        {records.map((record, i) => (
          <pre
            key={i}
            className="mb-2 whitespace-pre-wrap break-all rounded border border-background/10 bg-background/5 p-2"
          >
            {JSON.stringify(record, null, 2)}
          </pre>
        ))}
      </div>
    </div>
  );
}
