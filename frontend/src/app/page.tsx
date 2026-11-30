import Link from "next/link";

export default function Home() {
  return (
    <main className="page">
      <h1>Published in Drupal, Stale on the Website</h1>
      <p>
        A headless consistency lab: Drupal is the source of truth, Next.js 16
        Cache Components cache its JSON:API responses, and targeted{" "}
        <code>revalidateTag()</code> calls fix the staleness that caching
        introduces.
      </p>
      <p>
        <Link href="/articles" className="button">
          View the article listing &rarr;
        </Link>
      </p>
    </main>
  );
}
