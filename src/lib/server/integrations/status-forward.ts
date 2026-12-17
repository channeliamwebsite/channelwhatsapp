/** Forwards WhatsApp statuses of CRM ticket messages to the CRM (signed like the ticket endpoint). */
import type { IntegrationStatus } from "../whatsapp/webhook";

import { signIntegration } from "./ticket";

type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<{ ok: boolean; status: number }>;

/**
 * Two quick attempts. A network error or 5xx throws, so the webhook answers 500
 * and Meta retries the batch (everything else in it is idempotent). A 4xx is
 * logged and dropped: retrying would not change the answer.
 */
export async function forwardIntegrationStatus(event: IntegrationStatus, env: Record<string, string | undefined> = process.env, doFetch: FetchLike = (u, i) => fetch(u, i), nowMs = Date.now()) {
  const url = env.SHEPOWER_CRM_STATUS_URL;
  const secret = env.HUB_INTEGRATION_SECRET;
  if (!url || !secret) {
    console.warn("[integration] status forwarding is not configured; status not sent to the CRM");
    return;
  }
  const raw = JSON.stringify(event);
  const timestamp = String(Math.floor(nowMs / 1000));
  const headers = { "Content-Type": "application/json", "X-Hub-Timestamp": timestamp, "X-Hub-Signature": signIntegration(secret, timestamp, raw) };
  let last = "no response";
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await doFetch(url, { method: "POST", headers, body: raw, signal: AbortSignal.timeout(8_000) });
      if (res.ok) return;
      if (res.status < 500) {
        console.warn("[integration] CRM refused a status", { status: res.status });
        return;
      }
      last = `HTTP ${res.status}`;
    } catch (error) {
      last = (error as Error)?.name ?? "error";
    }
  }
  throw Object.assign(new Error(`CRM status forwarding failed (${last}).`), { code: "crm_forward_failed" });
}
