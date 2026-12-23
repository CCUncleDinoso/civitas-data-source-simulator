import "server-only";

import { PORTAL_DATA_STRUCTURES } from "@/lib/portal-datastructures";
import { fetchPortalDataStructures, PortalError, portalConfigured } from "@/lib/server/portal";
import type { PortalDataStructure } from "@/lib/types";

export type StructureSource = "portal" | "examples";

export interface StructureResult {
  structures: PortalDataStructure[];
  source: StructureSource;
  /** Why the portal was not used, when it was not. */
  notice: string | null;
}

/**
 * The instance's data structures, read from the portal. Falls back to the
 * bundled examples when there is no portal to ask or it cannot be reached, and
 * always says which of the two the page is showing — a page that silently
 * shows examples as if they were real would be worse than an error.
 */
export async function getDataStructures(): Promise<StructureResult> {
  if (!portalConfigured()) {
    return {
      structures: PORTAL_DATA_STRUCTURES,
      source: "examples",
      notice: "Kein Portal konfiguriert (PORTAL_BACKEND_BASE_URL).",
    };
  }
  try {
    const structures = await fetchPortalDataStructures();
    if (structures.length === 0) {
      return { structures, source: "portal", notice: null };
    }
    return { structures, source: "portal", notice: null };
  } catch (error) {
    const detail = error instanceof PortalError ? error.message : String(error);
    return {
      structures: PORTAL_DATA_STRUCTURES,
      source: "examples",
      notice: `Das Portal konnte nicht gelesen werden. ${detail}`,
    };
  }
}

/**
 * Finds a structure by its URN, logical or versioned: the list holds each
 * structure's current version, while a link may name another version, or none
 * (the marketplace links with the logical URN of the version a source uses).
 */
export async function findDataStructure(urn?: string) {
  if (!urn) return { structure: undefined, notice: null };
  const { structures, source, notice } = await getDataStructures();
  const structure =
    structures.find((s) => s.urn === urn) ?? structures.find((s) => logicalUrn(s.urn) === logicalUrn(urn));
  return {
    structure,
    notice: !structure
      ? (notice ?? "Datenstruktur nicht gefunden.") + " Bitte die Felder manuell ergänzen."
      : source === "examples"
        ? notice + " Die Felder stammen aus einer mitgelieferten Beispielstruktur."
        : null,
  };
}

/** `urn:core:…:<name>:<disambiguator>:<version>` without its version; other URNs unchanged. */
function logicalUrn(urn: string): string {
  return urn.startsWith("urn:core:") ? urn.replace(/:\d+\.\d+\.\d+$/, "") : urn;
}
