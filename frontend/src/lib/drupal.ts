/**
 * Low-level client for Drupal's JSON:API.
 *
 * Deliberately dumb: build a URL, make the request, and surface transport
 * failures distinctly from "no data found" so callers — and the nearest
 * Next.js error boundary — can treat the two cases differently. Anonymous
 * requests only ever reach published content; Drupal itself enforces that
 * (verified in Phase 1: an unpublished node returns 403 directly, and is
 * silently excluded from filtered collection queries).
 */

const JSONAPI_ACCEPT = "application/vnd.api+json";
const REQUEST_TIMEOUT_MS = 8_000;

/** Thrown when Drupal is unreachable, slow, or returns an error status. */
export class DrupalApiError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "DrupalApiError";
  }
}

/** Reads the Drupal base URL from the environment. Never hardcoded. */
function getDrupalBaseUrl(): string {
  const base = process.env.DRUPAL_BASE_URL;
  if (!base) {
    throw new DrupalApiError(
      "DRUPAL_BASE_URL is not configured. Set it in frontend/.env.local " +
        "(see frontend/.env.example).",
    );
  }
  return base.replace(/\/+$/, "");
}

/**
 * Builds a JSON:API collection/resource URL, applying Drupal's language
 * path prefix for every language except the site's default (English).
 */
export function buildJsonApiUrl(
  resourcePath: string,
  langcode: string,
  searchParams: URLSearchParams,
): string {
  const base = getDrupalBaseUrl();
  const prefix = langcode === "en" ? "" : `/${langcode}`;
  return `${base}${prefix}/jsonapi/${resourcePath}?${searchParams.toString()}`;
}

/**
 * Fetches and parses a JSON:API document.
 *
 * Throws `DrupalApiError` for anything that isn't a well-formed response —
 * a network failure, a timeout, or a non-OK HTTP status. A *successful*
 * response with an empty `data` array (missing or unpublished content) is
 * NOT an error here; callers decide what that means.
 */
export async function fetchJsonApi<T>(url: string): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, {
      headers: { Accept: JSONAPI_ACCEPT },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (cause) {
    throw new DrupalApiError(`Could not reach Drupal at ${url}`, { cause });
  }

  if (!response.ok) {
    throw new DrupalApiError(
      `Drupal returned HTTP ${response.status} for ${url}`,
    );
  }

  try {
    return (await response.json()) as T;
  } catch (cause) {
    throw new DrupalApiError(`Drupal returned a non-JSON response for ${url}`, {
      cause,
    });
  }
}
