import { NextResponse } from "next/server";
import { testWebhook } from "@/lib/server/generator";
import { requireSession, toErrorResponse } from "@/lib/server/route-helpers";

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const denied = await requireSession();
  if (denied) return denied;
  try {
    return NextResponse.json(await testWebhook((await params).id));
  } catch (error) {
    return toErrorResponse(error);
  }
}
