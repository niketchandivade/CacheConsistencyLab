/**
 * Proves, visibly, that caching is real rather than claimed.
 *
 * `RenderedAtValue` calls `connection()` before reading the clock, which
 * defers it to request time (see the Next.js docs on random values and
 * timestamps under Cache Components). Wrapped in `<Suspense>`, it streams in
 * fresh on every single request, while the cached article data elsewhere on
 * the same page does not change until its tag is revalidated.
 *
 * During the demo: refresh the page. This timestamp always moves. The
 * article body only moves after an invalidation.
 */

import { Suspense } from "react";
import { connection } from "next/server";

async function RenderedAtValue() {
  await connection();
  return <>{new Date().toISOString()}</>;
}

export function RenderedAt() {
  return (
    <p className="muted rendered-at">
      Page HTML generated at{" "}
      <Suspense fallback="…">
        <RenderedAtValue />
      </Suspense>{" "}
      — this always changes on refresh; the article data below only changes
      after cache invalidation.
    </p>
  );
}
