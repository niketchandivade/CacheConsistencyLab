import Link from "next/link";
import { notFound } from "next/navigation";
import { DEFAULT_LANGCODE, getArticleByNid, getArticleList } from "@/lib/articles";
import { RevisionMeta } from "@/components/revision-meta";
import { RenderedAt } from "@/components/rendered-at";

/**
 * Prerenders a page for every (nid, lang) combination that actually exists
 * in Drupal right now. Nids come straight from the live article list — never
 * hardcoded. The Spanish variant is only generated for articles that really
 * have a Spanish translation, discovered by checking whether Drupal resolves
 * it back in Spanish rather than falling back to English.
 *
 * `dynamicParams` is left at its default (true): visiting a combination not
 * listed here — a brand-new article, or a translation added after this
 * build — still renders through Incremental Static Regeneration and gets
 * cached from that point on, using the same tags.
 */
export async function generateStaticParams() {
  const articles = await getArticleList(DEFAULT_LANGCODE);

  const params = articles.map((article) => ({
    nid: String(article.nid),
    lang: DEFAULT_LANGCODE,
  }));

  for (const article of articles) {
    const spanish = await getArticleByNid(article.nid, "es");
    if (spanish && spanish.langcode === "es") {
      params.push({ nid: String(article.nid), lang: "es" });
    }
  }

  return params;
}

export default async function ArticleDetailPage({
  params,
}: PageProps<"/articles/[nid]/[lang]">) {
  const { nid, lang } = await params;
  const nidNumber = Number(nid);

  if (!Number.isInteger(nidNumber) || nidNumber <= 0) {
    notFound();
  }

  const article = await getArticleByNid(nidNumber, lang);
  if (!article) {
    notFound();
  }

  const isFallback = article.langcode !== article.requestedLangcode;

  return (
    <main className="page">
      <p>
        <Link href="/articles">&larr; All articles</Link>
      </p>
      <h1>{article.title}</h1>

      {isFallback && (
        <p className="notice">
          No {article.requestedLangcode} translation exists yet — showing the{" "}
          {article.langcode} version.
        </p>
      )}

      <RenderedAt />

      <RevisionMeta
        nid={article.nid}
        vid={article.vid}
        langcode={article.langcode}
        changed={article.changed}
        alias={article.alias}
        tag={`article:${article.nid}:${article.requestedLangcode}`}
      />

      <div
        className="article-body"
        dangerouslySetInnerHTML={{ __html: article.bodyHtml }}
      />
    </main>
  );
}
