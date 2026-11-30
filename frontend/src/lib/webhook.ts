/**
 * Authentication and payload validation for POST /api/revalidate.
 *
 * Security model: HMAC-SHA256 over `${timestamp}.${rawBody}`, using a secret
 * shared only between this app and the Drupal `cache_lab` module (never sent
 * to, or readable by, browser-side code — see route.ts for where the secret
 * is read). The timestamp is also checked against a tolerance window to
 * reject stale/replayed requests.
 *
 * Everything here operates on the RAW request body text, not a re-serialized
 * JSON.stringify() of a parsed object — any difference in byte
 * representation (key order, whitespace) would make a correctly-signed
 * request look invalid.
 */

import { createHmac, timingSafeEqual } from "node:crypto";

export const WEBHOOK_TIMESTAMP_HEADER = "x-cache-lab-timestamp";
export const WEBHOOK_SIGNATURE_HEADER = "x-cache-lab-signature";

const DEFAULT_MAX_SKEW_SECONDS = 300;

function getSecret(): string {
  const secret = process.env.REVALIDATE_WEBHOOK_SECRET;
  if (!secret) {
    throw new Error(
      "REVALIDATE_WEBHOOK_SECRET is not configured. Set it in frontend/.env.local.",
    );
  }
  return secret;
}

function getMaxSkewSeconds(): number {
  const raw = process.env.REVALIDATE_WEBHOOK_MAX_SKEW_SECONDS;
  const parsed = raw ? Number(raw) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_SKEW_SECONDS;
}

export type AuthResult =
  | { ok: true }
  | { ok: false; reason: string };

/**
 * Verifies the timestamp + HMAC signature of an inbound webhook request.
 *
 * Never logs or echoes the secret or the signature — callers must not
 * include `signatureHeader` or the computed signature in any log line.
 */
export function verifyWebhookSignature(
  rawBody: string,
  timestampHeader: string | null,
  signatureHeader: string | null,
): AuthResult {
  if (!timestampHeader || !signatureHeader) {
    return { ok: false, reason: "missing timestamp or signature header" };
  }

  const timestamp = Number(timestampHeader);
  if (!Number.isFinite(timestamp) || timestamp <= 0) {
    return { ok: false, reason: "malformed timestamp header" };
  }

  const ageSeconds = Math.abs(Date.now() / 1000 - timestamp);
  if (ageSeconds > getMaxSkewSeconds()) {
    return { ok: false, reason: "timestamp outside allowed window (possible replay)" };
  }

  let secret: string;
  try {
    secret = getSecret();
  } catch {
    return { ok: false, reason: "webhook secret not configured on this server" };
  }

  const expectedHex = createHmac("sha256", secret)
    .update(`${timestampHeader}.${rawBody}`)
    .digest("hex");

  // Signatures are hex strings of a fixed length (64 chars for SHA-256).
  // Compare as buffers and reject length mismatches before calling
  // timingSafeEqual, which throws on unequal-length inputs rather than
  // returning false — an attacker-controlled length must never reach it.
  const expected = Buffer.from(expectedHex, "hex");
  const provided = Buffer.from(signatureHeader, "hex");
  if (expected.length !== provided.length || provided.length === 0) {
    return { ok: false, reason: "invalid signature" };
  }

  if (!timingSafeEqual(expected, provided)) {
    return { ok: false, reason: "invalid signature" };
  }

  return { ok: true };
}

/**
 * The shape cache_lab.module actually sends — see WebhookDispatcher::dispatch()
 * and the `$event` array built in cache_lab.module. Field names are
 * snake_case to match that PHP array exactly, byte for byte, since this is
 * what gets `json_encode()`-d on the wire; there is no translation layer.
 */
export interface ArticleChangeEvent {
  /**
   * A correlation ID generated fresh per dispatch attempt by
   * `_cache_lab_build_event()` — never persisted anywhere (no delivery
   * ledger was added for this). Logged verbatim on both sides, so grepping
   * one event_id across Drupal's watchdog and this app's server log shows
   * one invalidation attempt's whole round trip. See "Phase 6:
   * observability" in the README.
   */
  event_id: string;
  entity_type: "node";
  bundle: "article";
  nid: number;
  vid: number;
  langcode: string;
  status: boolean;
  changed: string;
  /**
   * 'insert'/'update' come from a live Drupal save (see cache_lab.module).
   * 'reconcile' comes from the `cache-lab:reconcile` Drush command —
   * re-asserting an article's current state, typically after a lost or
   * simulated-dropped webhook. All three are authenticated identically and
   * invalidate tags identically; `op` only affects what gets logged.
   */
  op: "insert" | "update" | "reconcile";
}

export type PayloadResult =
  | { ok: true; event: ArticleChangeEvent }
  | { ok: false; reason: string };

/** Loose but safe runtime validation — never trust shape from the wire. */
function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

const LANGCODE_PATTERN = /^[a-z]{2,3}(-[A-Za-z0-9]+)*$/;

/**
 * Parses and validates the webhook payload. Only called after the signature
 * has already been verified — this is shape validation, not authentication.
 *
 * Cache tags are derived from this validated `nid`/`langcode` elsewhere
 * (route.ts), never from any client-supplied tag string — there is no such
 * field in this payload, by design.
 */
export function parseArticleChangeEvent(rawBody: string): PayloadResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return { ok: false, reason: "body is not valid JSON" };
  }

  if (typeof parsed !== "object" || parsed === null) {
    return { ok: false, reason: "body must be a JSON object" };
  }

  const p = parsed as Record<string, unknown>;

  if (!isNonEmptyString(p.event_id)) {
    return { ok: false, reason: "event_id must be a non-empty string" };
  }
  if (p.entity_type !== "node") {
    return { ok: false, reason: "unsupported entity_type (expected 'node')" };
  }
  if (p.bundle !== "article") {
    return { ok: false, reason: "unsupported bundle (expected 'article')" };
  }
  if (typeof p.nid !== "number" || !Number.isInteger(p.nid) || p.nid <= 0) {
    return { ok: false, reason: "nid must be a positive integer" };
  }
  if (typeof p.vid !== "number" || !Number.isInteger(p.vid) || p.vid <= 0) {
    return { ok: false, reason: "vid must be a positive integer" };
  }
  if (!isNonEmptyString(p.langcode) || !LANGCODE_PATTERN.test(p.langcode)) {
    return { ok: false, reason: "langcode must be a short language code, e.g. 'en' or 'es'" };
  }
  if (typeof p.status !== "boolean") {
    return { ok: false, reason: "status must be a boolean" };
  }
  if (!isNonEmptyString(p.changed) || Number.isNaN(Date.parse(p.changed))) {
    return { ok: false, reason: "changed must be a valid ISO 8601 timestamp" };
  }
  if (p.op !== "insert" && p.op !== "update" && p.op !== "reconcile") {
    return { ok: false, reason: "op must be 'insert', 'update' or 'reconcile'" };
  }

  return {
    ok: true,
    event: {
      event_id: p.event_id,
      entity_type: "node",
      bundle: "article",
      nid: p.nid,
      vid: p.vid,
      langcode: p.langcode,
      status: p.status,
      changed: p.changed,
      op: p.op,
    },
  };
}

/**
 * Derives the two cache tags affected by an article change — always from
 * the validated event's own nid/langcode, never from client input.
 *
 * The listing tag is invalidated on every relevant save, not only on
 * publish/unpublish transitions. For this demo that's an accepted
 * simplification (a title or body edit doesn't change what's *listed*, but
 * checking that precisely would need to diff against the previous
 * revision — not worth the complexity here).
 */
export function deriveTagsForEvent(event: ArticleChangeEvent): {
  articleTag: string;
  listTag: string;
} {
  return {
    articleTag: `article:${event.nid}:${event.langcode}`,
    listTag: `articles-list:${event.langcode}`,
  };
}
