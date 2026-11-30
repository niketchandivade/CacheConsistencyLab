/**
 * POST /api/revalidate
 *
 * Receives an authenticated webhook from the Drupal `cache_lab` module after
 * an article is saved, and invalidates exactly the cache tags that are now
 * stale — never a client-supplied tag, always one derived from the
 * validated node ID and language code in the payload.
 *
 * Every log line here is a single JSON object with a consistent field set
 * (see `log()` below) matching what `WebhookDispatcher::dispatch()` logs on
 * the Drupal side: `event_id`, `nid`, `langcode`, `op`, `outcome`, `tags`.
 * Grep both sides' logs for one `event_id` to see one invalidation
 * attempt's whole round trip — see "Phase 6: observability" in the README.
 * An `event_id` is only ever logged once the payload has passed signature
 * verification; a rejected request never had a trustworthy one to log.
 *
 * Invalidation profile: `{ expire: 0 }`, not `'max'`. Both are valid
 * `revalidateTag()` profiles (Next.js 16's two-argument API — the
 * single-argument form is deprecated). The difference, verified against
 * this app's actual prerendered article pages:
 *
 *   - `'max'` marks the tag stale but keeps serving the last cached HTML
 *     (stale-while-revalidate) while a background refresh runs. The
 *     request that triggers the refresh can itself still receive the OLD
 *     content — freshness is not guaranteed on the very next request.
 *   - `{ expire: 0 }` means no stale content may be served at all: the next
 *     request for that tag blocks until Drupal has been re-fetched.
 *
 * This demo's requirement is "a subsequent request displays the current
 * Drupal version" — a guarantee, not a probability — so `{ expire: 0 }` is
 * the correct choice here, at the cost of that one request being slightly
 * slower (it waits on a live Drupal fetch instead of serving instantly from
 * cache). See README for the side-by-side behavior actually observed.
 */

import { revalidateTag } from "next/cache";
import {
  deriveTagsForEvent,
  parseArticleChangeEvent,
  verifyWebhookSignature,
  WEBHOOK_SIGNATURE_HEADER,
  WEBHOOK_TIMESTAMP_HEADER,
} from "@/lib/webhook";

/** Minimal structured logging — see README for what's safe to log and why. */
function log(
  level: "info" | "warn" | "error",
  message: string,
  fields: Record<string, unknown> = {},
) {
  // Never pass a `signature`, `secret`, or raw Authorization-style field
  // into `fields` — there is nothing in this route that would, since the
  // webhook carries its secret only as an HMAC digest, which this function
  // never receives in the first place.
  const line = { at: new Date().toISOString(), message, ...fields };
  console[level === "warn" ? "warn" : level === "error" ? "error" : "log"](
    `[cache_lab] ${JSON.stringify(line)}`,
  );
}

export async function POST(request: Request): Promise<Response> {
  const rawBody = await request.text();
  const timestampHeader = request.headers.get(WEBHOOK_TIMESTAMP_HEADER);
  const signatureHeader = request.headers.get(WEBHOOK_SIGNATURE_HEADER);

  const auth = verifyWebhookSignature(rawBody, timestampHeader, signatureHeader);
  if (!auth.ok) {
    // No event_id here: the signature hasn't verified yet, so nothing in
    // this request — including a claimed event_id — is trustworthy.
    log("warn", "webhook rejected: authentication failed", {
      outcome: "rejected_auth",
      reason: auth.reason,
    });
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }

  const payload = parseArticleChangeEvent(rawBody);
  if (!payload.ok) {
    log("warn", "webhook rejected: invalid payload", {
      outcome: "rejected_payload",
      reason: payload.reason,
    });
    return Response.json({ error: "invalid payload" }, { status: 400 });
  }

  const { event } = payload;
  const { articleTag, listTag } = deriveTagsForEvent(event);
  const tags = [articleTag, listTag];
  const receivedAt = new Date().toISOString();

  try {
    // `{ expire: 0 }` — see file header for why this profile, not 'max'.
    revalidateTag(articleTag, { expire: 0 });
    revalidateTag(listTag, { expire: 0 });
  } catch (error) {
    log("error", "revalidateTag threw unexpectedly", {
      outcome: "invalidation_error",
      event_id: event.event_id,
      nid: event.nid,
      langcode: event.langcode,
      op: event.op,
      tags,
      receivedAt,
      error: error instanceof Error ? error.message : String(error),
    });
    return Response.json({ error: "revalidation failed" }, { status: 500 });
  }

  log("info", "webhook processed: tags invalidated", {
    outcome: "processed",
    event_id: event.event_id,
    nid: event.nid,
    langcode: event.langcode,
    status: event.status,
    op: event.op,
    vid: event.vid,
    changed: event.changed,
    tags,
    receivedAt,
  });

  return Response.json({
    revalidated: true,
    event_id: event.event_id,
    tagsInvalidated: tags,
  });
}
