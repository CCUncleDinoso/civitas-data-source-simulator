import { listWebhooks } from "@/lib/server/portal";
import { requireSession } from "@/lib/server/route-helpers";

export async function GET() {
  const denied = await requireSession();
  if (denied) return denied;
  try {
    return Response.json(await listWebhooks(), { headers: { "Cache-Control": "no-store" } });
  } catch {
    return Response.json({ error: "Webhook-Datenquellen konnten nicht geladen werden." }, { status: 502 });
  }
}
