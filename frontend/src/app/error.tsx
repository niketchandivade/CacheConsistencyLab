"use client";

/**
 * Catches `DrupalApiError` (network failure, timeout, non-OK status) thrown
 * from src/lib/drupal.ts — distinct from the 404 case, which is handled by
 * not-found.tsx instead of throwing. Keeps the upstream failure message
 * user-facing-safe: no stack trace, no internal URLs.
 */
export default function Error({
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <main className="page">
      <h1>Drupal is temporarily unavailable</h1>
      <p>
        We couldn&apos;t load content from Drupal just now. This is usually
        transient — try again in a moment.
      </p>
      <button type="button" onClick={() => reset()}>
        Try again
      </button>
    </main>
  );
}
