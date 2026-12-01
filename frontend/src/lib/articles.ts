/**
 * Cached data-fetching layer for Drupal articles.
 *
 * Both functions below are the ONLY place that talks to Drupal for article
 * data, and both are marked `"use cache"`. Each is tagged with a cache tag
 * built from real, stable Drupal identifiers (the node ID and langcode) —
 * never invented IDs — so that:
 *
 *  - `getArticleList`  can be invalidated independently of any one article
 *    (e.g. when something is published/unpublished).
 *  - `getArticleByNid` can be invalidated for exactly one article in exactly
 *    one language, without touching the listing or any other article.
 *
 * This separation is what later phases will exercise via `revalidateTag()`.
 */

import { cacheLife, cacheTag } from "next/cache";
import { buildJsonApiUrl, DrupalApiError, fetchJsonApi } from "./drupal";

export { DrupalApiError };

/** Default language used wherever a caller doesn't specify one. */
export const DEFAULT_LANGCODE = process.env.DRUPAL_DEFAULT_LANGCODE ?? "en";

/** Shape of a single `node--article` resource's attributes in JSON:API. */
interface ArticleAttributes {
  drupal_internal__nid: number;
  drupal_internal__vid: number;
  langcode: string;
  status: boolean;
  title: string;
  changed: string;
  body: { value: string; processed: string; format: string } | null;
  path: { alias: string | null } | null;
}

interface JsonApiCollection {
  data: Array<{ attributes: ArticleAttributes }>;
}

/** Fields shared by the listing and detail views — keeps payloads small. */
const ARTICLE_FIELDS = [
  "drupal_internal__nid",
  "drupal_internal__vid",
  "langcode",
  "status",
  "title",
  "changed",
  "body",
  "path",
].join(",");

/** Minimal shape shown in the article listing. */
export interface ArticleSummary {
  nid: number;
  vid: number;
  title: string;
  /** The language this content actually came back in. */
  langcode: string;
  changed: string;
  alias: string | null;
}

/** Full shape shown on the article detail page. */
export interface ArticleDetail extends ArticleSummary {
  bodyHtml: string;
  /** The language that was asked for — may differ from `langcode` above
   *  when Drupal fell back to the default language (no translation yet). */
  requestedLangcode: string;
}

function toSummary(attrs: ArticleAttributes): ArticleSummary {
  return {
    nid: attrs.drupal_internal__nid,
    vid: attrs.drupal_internal__vid,
    title: attrs.title,
    langcode: attrs.langcode,
    changed: attrs.changed,
    alias: attrs.path?.alias ?? null,
  };
}

/**
 * Returns every published article in the given language, newest node first.
 *
 * Cache tag: `articles-list:<langcode>`.
 */
export async function getArticleList(
  langcode: string,
): Promise<ArticleSummary[]> {
  "use cache"; // to cache the data
  cacheTag(`articles-list:${langcode}`); // to identify cached data for individual lang specific articles
  // Explicit, not implicit: the `default` profile revalidates every 15
  // minutes on a timer, which would quietly "fix" a stale demo mid-talk.
  // `max` (30 day revalidate / 1 year expire) means this only ever changes
  // via an explicit revalidateTag()/updateTag() call — see README.
  cacheLife("max");

  const searchParams = new URLSearchParams({
    "fields[node--article]": ARTICLE_FIELDS,
    sort: "-drupal_internal__nid",
  });
  const url = buildJsonApiUrl("node/article", langcode, searchParams);
  // const doc = await fetchJsonApi<JsonApiCollection>(url);

  console.log(
    `[Next.js → Drupal] Fetching article list | language: ${langcode}`,
  );

  const doc = await fetchJsonApi<JsonApiCollection>(url);

  console.log(
    `[Next.js → Drupal] Article list received | language: ${langcode} | articles: ${doc.data.length}`,
  );

  return doc.data.map((resource) => toSummary(resource.attributes));
}

/**
 * Returns one article by its stable Drupal node ID, in the given language.
 *
 * Returns `null` when the article does not exist, is unpublished, or has
 * been deleted. Anonymous visitors must never be able to distinguish those
 * three cases from each other — all three render the same "not found" page.
 *
 * Cache tag: `article:<nid>:<langcode>`.
 */
export async function getArticleByNid(
  nid: number,
  langcode: string,
): Promise<ArticleDetail | null> {
  "use cache";
  cacheTag(`article:${nid}:${langcode}`);
  cacheLife("max");

  const searchParams = new URLSearchParams({
    "filter[drupal_internal__nid]": String(nid),
    "fields[node--article]": ARTICLE_FIELDS,
  });
  const url = buildJsonApiUrl("node/article", langcode, searchParams);
  // const doc = await fetchJsonApi<JsonApiCollection>(url);

  console.log(
    `[Next.js → Drupal] Fetching article | nid: ${nid} | language: ${langcode}`,
  );

  const doc = await fetchJsonApi<JsonApiCollection>(url);

  console.log(
    `[Next.js → Drupal] Article response received | nid: ${nid} | language: ${langcode} | found: ${doc.data.length > 0}`,
  );

  const resource = doc.data[0];
  if (!resource) {
    return null;
  }

  return {
    ...toSummary(resource.attributes),
    bodyHtml: resource.attributes.body?.processed ?? "",
    requestedLangcode: langcode,
  };
}
