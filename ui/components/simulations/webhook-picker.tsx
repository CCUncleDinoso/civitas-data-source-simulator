import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { Field, Select } from "@/components/ui/input";
import type { WebhookChoice } from "@/lib/http";

export function WebhookPicker({ source }: { source?: string }) {
  const router = useRouter();
  const [choices, setChoices] = useState<WebhookChoice[] | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    fetch("/api/webhooks", { signal: controller.signal, cache: "no-store" })
      .then(async (response) => {
        if (!response.ok) throw Error();
        const data = await response.json();
        if (!controller.signal.aborted) setChoices(data);
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      });
    return () => controller.abort();
  }, []);
  if (failed)
    return <p role="alert">Das Portal konnte die Webhooks nicht laden. Die manuelle Eingabe bleibt möglich.</p>;
  if (!choices) return <p>Webhooks werden geladen …</p>;
  if (!choices.length) return <p>Keine Webhook-Datenquellen im Portal gefunden.</p>;
  return (
    <Field
      label="Webhook aus CIVITAS/CORE"
      hint="Die Auswahl ersetzt den Entwurf. Token separat eintragen. Nur freigegebene Quellen nehmen Daten an."
    >
      <Select
        value={source ?? ""}
        onChange={(e) => {
          if (e.target.value && confirm("Aktuellen Entwurf durch die Portal-Datenquelle ersetzen?"))
            router.push("/simulations/new?source=" + encodeURIComponent(e.target.value));
        }}
      >
        <option value="" disabled>
          Quelle wählen
        </option>
        {choices.map((w) => (
          <option key={w.id} value={w.id} disabled={!w.available}>
            {w.name}
            {w.available ? "" : " (nicht freigegeben)"}
          </option>
        ))}
      </Select>
    </Field>
  );
}
