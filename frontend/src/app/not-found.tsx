import Link from "next/link";

/**
 * Shown for a missing article, an unpublished one, and a deleted one alike.
 * Anonymous visitors must not be able to tell those three cases apart — see
 * `getArticleByNid` in src/lib/articles.ts.
 */
export default function NotFound() {
  return (
    <main className="page">
      <h1>Not found</h1>
      <p>This page doesn&apos;t exist, isn&apos;t published, or was removed.</p>
      <p>
        <Link href="/articles">Back to articles</Link>
      </p>
    </main>
  );
}
