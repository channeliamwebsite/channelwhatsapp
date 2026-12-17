/**
 * CRM → Hub QR ticket delivery (server to server). Pure logic with injected
 * I/O, unit tested. The route wires Firestore and the existing Cloud API
 * sender; Meta credentials never leave the Hub.
 *
 * Auth: X-Hub-Timestamp (unix seconds) and
 *       X-Hub-Signature = sha256=hex(HMAC_SHA256(HUB_INTEGRATION_SECRET, `${timestamp}.${rawBody}`)).
 */
import { createHmac, timingSafeEqual } from "node:crypto";

import type { WhatsAppTemplate } from "@/types/template";
import type { Workspace } from "@/types/workspace";

import type { OutboundMessage, SendResult } from "../sender";
import { templateVariableCount } from "../whatsapp/payloads";

export const TICKET_TEMPLATE = "shepower_utility";
export const TICKET_LANGUAGE = "en";
export const MAX_SKEW_SECONDS = 300;
export const MAX_IMAGE_BYTES = 1_000_000;
/** A send that started this long ago and never finished may be claimed again. */
export const STALE_CLAIM_MS = 10 * 60_000;

export function signIntegration(secret: string, timestamp: string, raw: string) {
  return `sha256=${createHmac("sha256", secret).update(`${timestamp}.${raw}`).digest("hex")}`;
}

export function verifyIntegrationSignature(raw: string, timestamp: string | null, signature: string | null, secret: string, nowSeconds: number): "ok" | "invalid" | "expired" {
  if (!timestamp || !/^\d{9,11}$/.test(timestamp) || !signature) return "invalid";
  const given = Buffer.from(signature);
  const expected = Buffer.from(signIntegration(secret, timestamp, raw));
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return "invalid";
  if (Math.abs(nowSeconds - Number(timestamp)) > MAX_SKEW_SECONDS) return "expired";
  return "ok";
}

export type TicketRequest = {
  idempotencyKey: string;
  workspaceId: string;
  to: string;
  variables: [string];
  image: { mimeType: "image/png" | "image/jpeg"; bytes: Uint8Array };
};

const isPng = (b: Uint8Array) => b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47;
const isJpeg = (b: Uint8Array) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;

/** Validates the body; returns the request or an error message. */
export function parseTicketRequest(body: unknown): TicketRequest | string {
  const b = (body ?? {}) as Record<string, unknown>;
  if (typeof b.idempotencyKey !== "string" || !/^[A-Za-z0-9_-]{8,128}$/.test(b.idempotencyKey)) return "idempotencyKey is invalid.";
  if (typeof b.workspaceId !== "string" || !b.workspaceId || b.workspaceId.length > 128) return "workspaceId is invalid.";
  if (typeof b.to !== "string" || !/^\+?\d{8,15}$/.test(b.to)) return "to must be an international number (digits only).";
  if (b.template !== TICKET_TEMPLATE) return `template must be "${TICKET_TEMPLATE}".`;
  if (b.language !== TICKET_LANGUAGE) return `language must be "${TICKET_LANGUAGE}".`;
  const v = b.variables;
  if (!Array.isArray(v) || v.length !== 1 || typeof v[0] !== "string" || !v[0].trim() || v[0].length > 200) return "variables must hold exactly one attendee name.";
  const img = (b.headerImage ?? {}) as Record<string, unknown>;
  if (img.mimeType !== "image/png" && img.mimeType !== "image/jpeg") return "headerImage.mimeType must be image/png or image/jpeg.";
  if (typeof img.base64 !== "string" || !img.base64 || img.base64.length > Math.ceil(MAX_IMAGE_BYTES * 4 / 3) + 4) return "headerImage.base64 is missing or too large.";
  const bytes = new Uint8Array(Buffer.from(img.base64, "base64"));
  if (!(img.mimeType === "image/png" ? isPng(bytes) : isJpeg(bytes))) return "headerImage is not a valid image of the declared type.";
  return { idempotencyKey: b.idempotencyKey, workspaceId: b.workspaceId, to: `+${b.to.replace(/^\+/, "")}`, variables: [v[0].trim()], image: { mimeType: img.mimeType, bytes } };
}

export type Claim = { state: "new" } | { state: "sent"; waMessageId: string } | { state: "busy" };

export type TicketDeps = {
  secret: string | undefined;
  allowedWorkspaceId: string | undefined;
  nowMs(): number;
  loadWorkspace(workspaceId: string): Promise<Workspace | null>;
  findTemplate(workspaceId: string, name: string, language: string): Promise<WhatsAppTemplate | null>;
  /** Atomic: reserve the key, or report the earlier send. */
  claim(workspaceId: string, key: string): Promise<Claim>;
  /** Drops the reservation so the CRM can retry. */
  release(workspaceId: string, key: string): Promise<void>;
  /** Stores the WhatsApp message id under the key and the status correlation. */
  complete(workspaceId: string, key: string, waMessageId: string): Promise<void>;
  uploadImage(workspace: Workspace, image: TicketRequest["image"]): Promise<{ ok: true; mediaId: string; phoneNumberId: string } | { ok: false; retryable: boolean; error: string }>;
  send(workspace: Workspace, message: OutboundMessage): Promise<SendResult>;
};

export type TicketResponse = { status: number; body: { waMessageId: string; duplicate: boolean } | { error: string; retryable: boolean } };

const fail = (status: number, error: string, retryable: boolean): TicketResponse => ({ status, body: { error, retryable } });

export async function handleTicketRequest(raw: string, headers: { timestamp: string | null; signature: string | null }, deps: TicketDeps): Promise<TicketResponse> {
  if (!deps.secret || !deps.allowedWorkspaceId) return fail(503, "Integration is not configured.", true);
  const check = verifyIntegrationSignature(raw, headers.timestamp, headers.signature, deps.secret, Math.floor(deps.nowMs() / 1000));
  if (check === "invalid") return fail(401, "Invalid signature.", false);
  if (check === "expired") return fail(401, "Request timestamp expired.", true);

  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return fail(400, "Body is not valid JSON.", false);
  }
  const req = parseTicketRequest(json);
  if (typeof req === "string") return fail(400, req, false);
  if (req.workspaceId !== deps.allowedWorkspaceId) return fail(403, "Workspace is not allowed for this integration.", false);

  const workspace = await deps.loadWorkspace(req.workspaceId);
  if (!workspace || workspace.whatsappAccount.status !== "connected") return fail(409, "The workspace's WhatsApp number is not connected.", false);
  const template = await deps.findTemplate(req.workspaceId, TICKET_TEMPLATE, TICKET_LANGUAGE);
  if (!template || template.status !== "approved") return fail(422, `Template “${TICKET_TEMPLATE}” (${TICKET_LANGUAGE}) is not approved by Meta. Sync templates in the Hub.`, false);
  if (template.header?.type !== "image" || templateVariableCount(template) !== 1) return fail(422, `Template “${TICKET_TEMPLATE}” must have an image header and exactly one body variable.`, false);

  const claim = await deps.claim(req.workspaceId, req.idempotencyKey);
  if (claim.state === "sent") return { status: 200, body: { waMessageId: claim.waMessageId, duplicate: true } };
  if (claim.state === "busy") return fail(409, "This message is already being sent.", true);

  let result: SendResult;
  try {
    const upload = await deps.uploadImage(workspace, req.image);
    if (!upload.ok) {
      await deps.release(req.workspaceId, req.idempotencyKey);
      return fail(upload.retryable ? 503 : 422, `QR upload failed: ${upload.error}`, upload.retryable);
    }
    result = await deps.send(workspace, {
      to: req.to,
      variables: req.variables,
      buttonUrls: [],
      template: {
        ...template,
        headerMedia: { source: "upload", mediaId: upload.mediaId, mimeType: req.image.mimeType, filename: "ticket-qr", uploadedAt: new Date(deps.nowMs()).toISOString(), phoneNumberId: upload.phoneNumberId },
      },
    });
  } catch {
    await deps.release(req.workspaceId, req.idempotencyKey).catch(() => undefined);
    return fail(500, "Unexpected error while sending.", true);
  }
  if (!result.ok) {
    await deps.release(req.workspaceId, req.idempotencyKey);
    return fail(result.retryable ? 503 : 422, result.error, result.retryable);
  }
  // Meta accepted the message: never report failure now, or the CRM would send it twice.
  await deps.complete(req.workspaceId, req.idempotencyKey, result.waMessageId).catch((error) => {
    console.error("[integration] failed to record ticket send", { code: (error as { code?: unknown })?.code });
  });
  return { status: 200, body: { waMessageId: result.waMessageId, duplicate: false } };
}
