import Link from "next/link";

import { AppHeader } from "@/components/layout/app-header";
import { SimulationEditor } from "@/components/simulations/simulation-editor";
import { findDataStructure } from "@/lib/server/datastructures";
import { getDefaultBrokerUrl } from "@/lib/server/generator";
import { portalConfigured, fetchPortalDataSource } from "@/lib/server/portal";
import { bindToDataSource, draftFromDataStructure } from "@/lib/suggest";
import { requireSession } from "@/lib/server/session";

/**
 * `?from=<urn>` pre-fills the form; `&source=<id>` binds it to the portal data
 * source it is meant for (the marketplace links here when a shared use case
 * has a source without demo data). Read on the server: a client hook would need
 * a Suspense boundary, which rendered the editor twice and left the preview's
 * state in the copy nobody sees.
 */
export default async function NewSimulationPage({
  searchParams,
}: {
  searchParams: Promise<{ from?: string; mode?: string; source?: string }>;
}) {
  const { from, mode, source } = await searchParams;
  const query = new URLSearchParams(
    Object.entries({ from, mode, source }).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
  );
  await requireSession(`/simulations/new${query.size ? `?${query}` : ""}`);
  const [selected, brokerUrl, dataSource] = await Promise.all([
    findDataStructure(from),
    getDefaultBrokerUrl(),
    source ? fetchPortalDataSource(source) : Promise.resolve(undefined),
  ]);
  const { structure: ds, notice } =
    !selected.structure && dataSource?.webhook && dataSource.modelUrn && dataSource.modelUrn !== from
      ? await findDataStructure(dataSource.modelUrn)
      : selected;
  const draft = ds ? draftFromDataStructure(ds, brokerUrl) : undefined;

  return (
    <>
      <AppHeader
        breadcrumb={
          <span className="flex items-center gap-1.5">
            <Link href="/simulations" className="text-muted-foreground hover:text-foreground">
              Simulationen
            </Link>
            <span className="text-muted-foreground">/</span>
            <span>Neue Simulation</span>
          </span>
        }
      />
      {source && !dataSource && (
        <p role="alert">Die Datenquelle konnte nicht geladen werden. Bitte Portalzugriff prüfen.</p>
      )}
      {notice && <p role="alert">{notice}</p>}
      <SimulationEditor
        key={`${ds?.urn ?? "blank"}:${dataSource?.id ?? ""}`}
        showWebhooks={portalConfigured()}
        initial={
          draft && dataSource
            ? bindToDataSource(draft, dataSource)
            : dataSource?.webhook
              ? bindToDataSource(
                  {
                    name: "",
                    description: "",
                    enabled: false,
                    transport: dataSource.webhook,
                    scenario: { intervalSeconds: 10, fields: [] },
                  },
                  dataSource,
                )
              : draft
        }
        defaultBrokerUrl={brokerUrl}
        fromDataStructure={ds?.name}
        initialMode={mode === "json" ? "json" : "fields"}
      />
    </>
  );
}
