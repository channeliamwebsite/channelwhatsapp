import { NextResponse, type NextRequest } from "next/server";

import { db } from "@/lib/server/firebase-admin";
import { handleTicketRequest, STALE_CLAIM_MS, TICKET_TEMPLATE, type TicketDeps } from "@/lib/server/integrations/ticket";
import { listOwned, wsRef } from "@/lib/server/repo";
import { getSender } from "@/lib/server/sender";
import { createWhatsAppClient } from "@/lib/server/whatsapp/client";
import { credentialProviderFor } from "@/lib/server/whatsapp/credentials";
import { WhatsAppApiError } from "@/lib/server/whatsapp/errors";
import { recordWaMessage } from "@/lib/server/whatsapp/message-map";
import type { WhatsAppTemplate } from "@/types/template";
import type { Workspace } from "@/types/workspace";

const MAX_BODY_BYTES = 1_500_000;
const sendRef = (workspaceId: string, key: string) => wsRef(workspaceId).collection("integrationSends").doc(key);

const deps: TicketDeps = {
  secret: process.env.HUB_INTEGRATION_SECRET,
  allowedWorkspaceId: process.env.HUB_INTEGRATION_WORKSPACE_ID,
  nowMs: () => Date.now(),
  async loadWorkspace(workspaceId) {
    const snap = await wsRef(workspaceId).get();
    return snap.exists ? (snap.data() as Workspace) : null;
  },
  async findTemplate(workspaceId, name, language) {
    return (await listOwned<WhatsAppTemplate>(workspaceId, "templates")).find((t) => t.name === name && t.language === language) ?? null;
  },
  claim: (workspaceId, key) => db().runTransaction(async (tx) => {
    const ref = sendRef(workspaceId, key);
    const data = (await tx.get(ref)).data() as { status?: string; waMessageId?: string; startedAt?: string } | undefined;
    if (data?.status === "sent" && data.waMessageId) return { state: "sent" as const, waMessageId: data.waMessageId };
    if (data?.status === "sending" && Date.now() - Date.parse(data.startedAt ?? "") < STALE_CLAIM_MS) return { state: "busy" as const };
    tx.set(ref, { status: "sending", startedAt: new Date().toISOString(), template: TICKET_TEMPLATE });
    return { state: "new" as const };
  }),
  async release(workspaceId, key) {
    await sendRef(workspaceId, key).delete();
  },
  async complete(workspaceId, key, waMessageId) {
    await sendRef(workspaceId, key).set({ status: "sent", waMessageId, sentAt: new Date().toISOString() }, { merge: true });
    await recordWaMessage({ waMessageId, workspaceId, kind: "integration", crmMessageId: key });
  },
  async uploadImage(workspace, image) {
    const creds = await credentialProviderFor(workspace).resolve(workspace);
    if (!creds.ok) return { ok: false, retryable: false, error: creds.message };
    try {
      const client = createWhatsAppClient({ accessToken: creds.credentials.accessToken, apiVersion: creds.credentials.apiVersion });
      const blob = new Blob([new Uint8Array(image.bytes)], { type: image.mimeType });
      const mediaId = await client.uploadMedia(creds.credentials.phoneNumberId, blob, image.mimeType, image.mimeType === "image/png" ? "ticket-qr.png" : "ticket-qr.jpg");
      return { ok: true, mediaId, phoneNumberId: creds.credentials.phoneNumberId };
    } catch (error) {
      if (error instanceof WhatsAppApiError) return { ok: false, retryable: error.retryable, error: error.message };
      return { ok: false, retryable: true, error: "Unexpected error while uploading." };
    }
  },
  async send(workspace, message) {
    const sender = getSender(workspace);
    return sender ? sender.send(message) : { ok: false, retryable: false, error: "WhatsApp is not connected." };
  },
};

/** Server to server only (HMAC). Sends one approved QR ticket template; see lib/server/integrations/ticket.ts. */
export async function POST(request: NextRequest) {
  if (Number(request.headers.get("content-length") ?? "0") > MAX_BODY_BYTES) return NextResponse.json({ error: "Payload too large", retryable: false }, { status: 413 });
  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) return NextResponse.json({ error: "Payload too large", retryable: false }, { status: 413 });
  try {
    const result = await handleTicketRequest(raw, { timestamp: request.headers.get("x-hub-timestamp"), signature: request.headers.get("x-hub-signature") }, deps);
    return NextResponse.json(result.body, { status: result.status, headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.error("[integration] ticket request failed", { name: (error as Error)?.name, code: (error as { code?: unknown })?.code });
    return NextResponse.json({ error: "Temporary error", retryable: true }, { status: 500 });
  }
}
