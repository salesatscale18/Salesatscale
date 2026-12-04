/**
 * Vercel Blob client-upload token for a call recording (the file goes from
 * the browser straight to Blob, never through a function body). Signed in
 * (proxy.ts), a member of the account (or a super admin acting as), and only
 * for the path, type and size the "Add call" step gave
 * (lib/sources/recording-service.ts authorizeRecordingUpload). Refused on Preview.
 */
import { NextResponse } from "next/server";
import { handleUpload, type HandleUploadBody } from "@vercel/blob/client";
import { appDb } from "@/lib/auth/account";
import { ensureUser } from "@/lib/ensure-user";
import { recordingUploadGrant } from "@/lib/sources/recording-routes";
import { SourceInputError } from "@/lib/sources/service";

export const dynamic = "force-dynamic";

export async function POST(req: Request, { params }: { params: Promise<{ account: string }> }) {
  const { account: slug } = await params;
  let body: HandleUploadBody;
  try {
    body = (await req.json()) as HandleUploadBody;
  } catch {
    return NextResponse.json({ error: "Bad request" }, { status: 400 });
  }
  if (body?.type !== "blob.generate-client-token") return NextResponse.json({ error: "Not allowed" }, { status: 400 });
  const user = await ensureUser();
  try {
    const result = await handleUpload({
      body,
      request: req,
      onBeforeGenerateToken: (pathname, clientPayload) => recordingUploadGrant(appDb, user, slug, pathname, clientPayload),
    });
    return NextResponse.json(result);
  } catch (e) {
    const message = e instanceof SourceInputError ? e.message : "The upload could not start.";
    return NextResponse.json({ error: message }, { status: e instanceof SourceInputError ? 403 : 500 });
  }
}
