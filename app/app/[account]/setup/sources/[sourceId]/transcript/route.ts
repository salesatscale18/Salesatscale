/** A call's transcript as a TXT download, for members of its account (404 for anyone else). */
import { appDb } from "@/lib/auth/account";
import { ensureUser } from "@/lib/ensure-user";
import { transcriptDownload } from "@/lib/sources/recording-routes";

export const dynamic = "force-dynamic";

export async function GET(_req: Request, { params }: { params: Promise<{ account: string; sourceId: string }> }) {
  const { account, sourceId } = await params;
  return transcriptDownload(appDb, await ensureUser(), account, sourceId);
}
