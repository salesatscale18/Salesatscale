/** Plays a call's private recording to members of its account (404 for anyone else). Never a public URL. */
import { appDb } from "@/lib/auth/account";
import { ensureUser } from "@/lib/ensure-user";
import { playRecording } from "@/lib/sources/recording-routes";

export const dynamic = "force-dynamic";

export async function GET(req: Request, { params }: { params: Promise<{ account: string; sourceId: string }> }) {
  const { account, sourceId } = await params;
  return playRecording(appDb, await ensureUser(), account, sourceId, req.headers.get("range"));
}
