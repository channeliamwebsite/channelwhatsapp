import assert from "node:assert/strict";
import { test } from "node:test";

import { forwardIntegrationStatus } from "@/lib/server/integrations/status-forward";
import { handleTicketRequest, signIntegration, type Claim, type TicketDeps } from "@/lib/server/integrations/ticket";
import type { OutboundMessage } from "@/lib/server/sender";
import { buildTemplatePayload } from "@/lib/server/whatsapp/payloads";
import { processWebhookBatches, type IntegrationStatus, type WebhookStore } from "@/lib/server/whatsapp/webhook";
import type { WaMessageRef } from "@/lib/server/whatsapp/message-map";
import type { WhatsAppTemplate } from "@/types/template";
import type { Workspace } from "@/types/workspace";

const SECRET = "test-integration-secret";
const NOW = 1_800_000_000_000;
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]).toString("base64");
const WS = "ws-shepower";
const KEY = "0b8dbd47-8c2e-4e56-bd63-cb53bf102510";

const template = (over: Partial<WhatsAppTemplate> = {}): WhatsAppTemplate => ({
  id: "t1", name: "shepower_utility", category: "UTILITY", language: "en", status: "approved", wabaId: "waba1",
  header: { type: "image" }, body: "Hello {{1}}, Please present this ticket at the event registration counter for entry verification.",
  footer: "ShePower Team", buttons: [], ...over,
});
const workspace = (status = "connected") => ({ id: WS, whatsappAccount: { status } }) as unknown as Workspace;
const body = (over: Record<string, unknown> = {}) => JSON.stringify({
  idempotencyKey: KEY, workspaceId: WS, to: "919800000000", template: "shepower_utility", language: "en",
  variables: ["Asha Rao"], headerImage: { mimeType: "image/png", base64: PNG }, ...over,
});
const signed = (raw: string, ts = String(NOW / 1000), secret = SECRET) => ({ timestamp: ts, signature: signIntegration(secret, ts, raw) });

function fakeDeps(over: Partial<TicketDeps> = {}) {
  const sends = new Map<string, { status: "sending" | "sent"; waMessageId?: string }>();
  const log = { uploads: [] as Uint8Array[], sent: [] as OutboundMessage[], completed: [] as string[] };
  let n = 0;
  const deps: TicketDeps = {
    secret: SECRET, allowedWorkspaceId: WS, nowMs: () => NOW,
    loadWorkspace: async (id) => (id === WS ? workspace() : null),
    findTemplate: async () => template(),
    claim: async (_w, key): Promise<Claim> => {
      const s = sends.get(key);
      if (s?.status === "sent") return { state: "sent", waMessageId: s.waMessageId! };
      if (s?.status === "sending") return { state: "busy" };
      sends.set(key, { status: "sending" });
      return { state: "new" };
    },
    release: async (_w, key) => void sends.delete(key),
    complete: async (_w, key, id) => { sends.set(key, { status: "sent", waMessageId: id }); log.completed.push(id); },
    uploadImage: async (_ws, image) => { log.uploads.push(image.bytes); return { ok: true, mediaId: "media-1", phoneNumberId: "111" }; },
    send: async (_ws, m) => { log.sent.push(m); return { ok: true, waMessageId: `wamid.${++n}` }; },
    ...over,
  };
  return { deps, log, sends };
}

test("valid request uploads this attendee's QR and sends shepower_utility with one variable", async () => {
  const { deps, log } = fakeDeps();
  const raw = body();
  const res = await handleTicketRequest(raw, signed(raw), deps);
  assert.deepEqual(res, { status: 200, body: { waMessageId: "wamid.1", duplicate: false } });
  assert.deepEqual([...log.uploads[0]], [...Buffer.from(PNG, "base64")]);
  const m = log.sent[0];
  assert.equal(m.to, "+919800000000");
  assert.deepEqual(m.variables, ["Asha Rao"]);
  assert.equal(m.template.headerMedia?.source === "upload" && m.template.headerMedia.mediaId, "media-1");
  const payload = buildTemplatePayload(m.to, m.template, m.variables) as { template: { name: string; components: unknown[] } };
  assert.equal(payload.template.name, "shepower_utility");
  assert.deepEqual(payload.template.components, [
    { type: "header", parameters: [{ type: "image", image: { id: "media-1" } }] },
    { type: "body", parameters: [{ type: "text", text: "Asha Rao" }] },
  ]);
});

test("duplicate request returns the original WhatsApp id and sends nothing", async () => {
  const { deps, log } = fakeDeps();
  const raw = body();
  await handleTicketRequest(raw, signed(raw), deps);
  const again = await handleTicketRequest(raw, signed(raw), deps);
  assert.deepEqual(again, { status: 200, body: { waMessageId: "wamid.1", duplicate: true } });
  assert.equal(log.sent.length, 1);
  assert.equal(log.uploads.length, 1);
});

test("concurrent request for the same key is refused as busy (retryable)", async () => {
  const { deps, sends } = fakeDeps();
  sends.set(KEY, { status: "sending" });
  const raw = body();
  const res = await handleTicketRequest(raw, signed(raw), deps);
  assert.equal(res.status, 409);
  assert.deepEqual(res.body, { error: "This message is already being sent.", retryable: true });
});

test("invalid HMAC, wrong secret and missing headers are rejected before anything runs", async () => {
  const { deps, log } = fakeDeps();
  const raw = body();
  const tampered = body({ to: "919811111111" });
  for (const h of [signed(raw, undefined, "wrong-secret"), { ...signed(raw), signature: "sha256=00" }, { timestamp: null, signature: null }]) {
    assert.equal((await handleTicketRequest(raw, h, deps)).status, 401);
  }
  assert.equal((await handleTicketRequest(tampered, signed(raw), deps)).status, 401);
  assert.equal(log.sent.length + log.uploads.length, 0);
});

test("timestamps more than 5 minutes off are rejected", async () => {
  const { deps, log } = fakeDeps();
  const raw = body();
  const old = await handleTicketRequest(raw, signed(raw, String(NOW / 1000 - 301)), deps);
  assert.deepEqual(old, { status: 401, body: { error: "Request timestamp expired.", retryable: true } });
  assert.equal((await handleTicketRequest(raw, signed(raw, String(NOW / 1000 + 301)), deps)).status, 401);
  assert.equal((await handleTicketRequest(raw, signed(raw, String(NOW / 1000 - 299)), deps)).status, 200);
  assert.equal(log.sent.length, 1);
});

test("wrong workspace and disconnected WhatsApp are rejected", async () => {
  const { deps, log } = fakeDeps();
  const raw = body({ workspaceId: "ws-other" });
  assert.equal((await handleTicketRequest(raw, signed(raw), deps)).status, 403);
  const off = fakeDeps({ loadWorkspace: async () => workspace("disconnected") });
  const raw2 = body();
  assert.equal((await handleTicketRequest(raw2, signed(raw2), off.deps)).status, 409);
  assert.equal(log.sent.length + off.log.sent.length, 0);
});

test("unapproved, missing or mismatched templates are rejected; other templates are refused", async () => {
  for (const t of [template({ status: "pending" }), null, template({ header: { type: "none" } }), template({ body: "Hi {{1}} {{2}}" })]) {
    const { deps, log } = fakeDeps({ findTemplate: async () => t });
    const raw = body();
    assert.equal((await handleTicketRequest(raw, signed(raw), deps)).status, 422);
    assert.equal(log.sent.length, 0);
  }
  const { deps } = fakeDeps();
  for (const over of [{ template: "shepower_ticket" }, { template: "shepower_ticket_v2" }, { language: "en_US" }, { variables: ["A", "B"] }, { variables: [] }]) {
    const raw = body(over);
    assert.equal((await handleTicketRequest(raw, signed(raw), deps)).status, 400);
  }
});

test("invalid images are rejected", async () => {
  const { deps } = fakeDeps();
  for (const headerImage of [{ mimeType: "image/png", base64: Buffer.from("not an image").toString("base64") }, { mimeType: "image/gif", base64: PNG }, { mimeType: "image/jpeg", base64: PNG }]) {
    const raw = body({ headerImage });
    assert.equal((await handleTicketRequest(raw, signed(raw), deps)).status, 400);
  }
});

test("failed sends release the key so a retry sends once", async () => {
  let fail = true;
  const { deps, log } = fakeDeps();
  const base = deps.send;
  deps.send = async (ws, m) => (fail ? { ok: false, retryable: true, error: "Meta is unavailable" } : base(ws, m));
  const raw = body();
  const first = await handleTicketRequest(raw, signed(raw), deps);
  assert.deepEqual(first, { status: 503, body: { error: "Meta is unavailable", retryable: true } });
  fail = false;
  const second = await handleTicketRequest(raw, signed(raw), deps);
  assert.equal(second.status, 200);
  assert.equal((await handleTicketRequest(raw, signed(raw), deps)).body.hasOwnProperty("duplicate") && log.sent.length, 1);
});

test("a failed upload is retryable and never sends", async () => {
  const { deps, log, sends } = fakeDeps({ uploadImage: async () => ({ ok: false, retryable: true, error: "timeout" }) });
  const raw = body();
  const res = await handleTicketRequest(raw, signed(raw), deps);
  assert.equal(res.status, 503);
  assert.equal(log.sent.length, 0);
  assert.equal(sends.size, 0);
});

test("not configured → 503", async () => {
  const { deps } = fakeDeps({ secret: undefined });
  const raw = body();
  assert.equal((await handleTicketRequest(raw, signed(raw), deps)).status, 503);
});

test("named-parameter template sends parameter_name; positional templates are unchanged", () => {
  const named = buildTemplatePayload("+919800000000", template({ body: "Hello {{attendee_name}}, welcome", headerMedia: { source: "link", link: "https://x.test/a.png" } }), ["Asha"]) as { template: { components: { type: string; parameters: unknown[] }[] } };
  assert.deepEqual(named.template.components[1], { type: "body", parameters: [{ type: "text", text: "Asha", parameter_name: "attendee_name" }] });
  const plain = buildTemplatePayload("+919800000000", template({ header: { type: "none" }, body: "Hi {{1}} at {{2}}" }), ["A", "B"]) as { template: { components: unknown[] } };
  assert.deepEqual(plain.template.components, [{ type: "body", parameters: [{ type: "text", text: "A" }, { type: "text", text: "B" }] }]);
});

// ---- status forwarding ----
const ref = (over: Partial<WaMessageRef>): WaMessageRef => ({ waMessageId: "wamid.1", workspaceId: WS, kind: "integration", crmMessageId: KEY, createdAt: "", ...over });
function store(refs: Record<string, WaMessageRef>, forwarded: IntegrationStatus[], forward?: (e: IntegrationStatus) => Promise<void>): WebhookStore {
  return {
    findWorkspaceIdByPhoneNumberId: async () => WS,
    ingestInbound: async () => ({ contactId: "c", conversationId: "v", duplicate: false }),
    optOutContact: async () => undefined,
    lookupWaMessage: async (_w, id) => refs[id] ?? null,
    applyConversationStatus: async () => undefined,
    ingestFunnelEvent: async () => undefined,
    activeCampaignIds: async () => [],
    forwardIntegrationStatus: forward ?? (async (e) => void forwarded.push(e)),
  };
}
const batch = (...statuses: { waMessageId: string; status: "sent" | "delivered" | "read" | "failed" }[]) => [{ phoneNumberId: "111", inbound: [], statuses: statuses.map((s) => ({ ...s, timestamp: "2026-12-17T10:00:00.000Z", recipientId: "919800000000" })) }];

test("webhook forwards sent/delivered/read/failed only for integration messages", async () => {
  const forwarded: IntegrationStatus[] = [];
  const refs = { "wamid.1": ref({}), "wamid.f": ref({ waMessageId: "wamid.f", kind: "funnel", crmMessageId: undefined, campaignId: "c1", contactId: "k1" }) };
  await processWebhookBatches(batch(
    { waMessageId: "wamid.1", status: "sent" }, { waMessageId: "wamid.1", status: "delivered" }, { waMessageId: "wamid.1", status: "read" },
    { waMessageId: "wamid.f", status: "delivered" }, { waMessageId: "wamid.unknown", status: "delivered" },
  ) as never, store(refs, forwarded));
  assert.deepEqual(forwarded.map((e) => [e.crmMessageId, e.waMessageId, e.status]), [[KEY, "wamid.1", "sent"], [KEY, "wamid.1", "delivered"], [KEY, "wamid.1", "read"]]);
});

test("a failed forward propagates so Meta retries the webhook", async () => {
  const s = store({ "wamid.1": ref({}) }, [], async () => { throw new Error("down"); });
  await assert.rejects(processWebhookBatches(batch({ waMessageId: "wamid.1", status: "failed" }) as never, s));
});

test("forwarder signs the body, retries once on 5xx, drops 4xx, throws when the CRM stays down", async () => {
  const env = { SHEPOWER_CRM_STATUS_URL: "https://crm.test/hook?source=hub", HUB_INTEGRATION_SECRET: SECRET };
  const event: IntegrationStatus = { crmMessageId: KEY, waMessageId: "wamid.1", status: "delivered", timestamp: "t" };
  const calls: { headers: Record<string, string>; body: string }[] = [];
  const answers = [503, 200];
  await forwardIntegrationStatus(event, env, async (_u, i) => { calls.push(i); return { ok: answers[calls.length - 1] === 200, status: answers[calls.length - 1] }; }, NOW);
  assert.equal(calls.length, 2);
  const { headers, body: raw } = calls[0];
  assert.equal(headers["X-Hub-Signature"], signIntegration(SECRET, headers["X-Hub-Timestamp"], raw));
  assert.deepEqual(JSON.parse(raw), event);
  let n = 0;
  await forwardIntegrationStatus(event, env, async () => { n++; return { ok: false, status: 401 }; }, NOW);
  assert.equal(n, 1);
  await assert.rejects(forwardIntegrationStatus(event, env, async () => ({ ok: false, status: 500 }), NOW));
  await forwardIntegrationStatus(event, {}, async () => { throw new Error("must not be called"); }, NOW);
});
