import Link from "next/link";
import { DEFAULT_LANGCODE, getArticleList } from "@/lib/articles";
import { RevisionMeta } from "@/components/revision-meta";
import { RenderedAt } from "@/components/rendered-at";

export default async function ArticlesPage() {
  const articles = await getArticleList(DEFAULT_LANGCODE);

  return (
    <main className="page">
      <h1>Articles</h1>
      <p>
        Fetched live from Drupal JSON:API and cached under the{" "}
        <code>{`articles-list:${DEFAULT_LANGCODE}`}</code> tag. Publishing or
        unpublishing an article invalidates this listing without touching any
        individual article&apos;s cache entry.
      </p>
      <RenderedAt />

      {articles.length === 0 ? (
        <p>No published articles yet.</p>
      ) : (
        <ul className="article-list">
          {articles.map((article) => (
            <li key={article.nid} className="article-list-item">
              <Link href={`/articles/${article.nid}/${DEFAULT_LANGCODE}`}>
                {article.title}
              </Link>
              <RevisionMeta
                nid={article.nid}
                vid={article.vid}
                langcode={article.langcode}
                changed={article.changed}
                alias={article.alias}
                tag={`article:${article.nid}:${DEFAULT_LANGCODE}`}
                compact
              />
            </li>
          ))}
        </ul>
      )}
    </main>
  );
}
