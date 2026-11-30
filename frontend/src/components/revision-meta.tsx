/**
 * Displays the Drupal revision/update metadata that makes staleness visible
 * during the live demo: the revision ID changes, and "last changed" moves
 * forward, the moment Drupal is edited — regardless of what the cached page
 * is currently showing.
 */

interface RevisionMetaProps {
  nid: number;
  vid: number;
  langcode: string;
  changed: string;
  alias: string | null;
  /** The exact cache tag governing this piece of data, shown for the talk. */
  tag: string;
  compact?: boolean;
}

export function RevisionMeta({
  nid,
  vid,
  langcode,
  changed,
  alias,
  tag,
  compact = false,
}: RevisionMetaProps) {
  const changedDate = new Date(changed);
  const changedLabel = Number.isNaN(changedDate.getTime())
    ? changed
    : changedDate.toLocaleString();

  if (compact) {
    return (
      <p className="meta-line">
        nid {nid} &middot; vid {vid} &middot; {langcode} &middot; changed{" "}
        {changedLabel} &middot; <code>{tag}</code>
      </p>
    );
  }

  return (
    <dl className="revision-meta">
      <div>
        <dt>Node ID</dt>
        <dd>{nid}</dd>
      </div>
      <div>
        <dt>Revision (vid)</dt>
        <dd>{vid}</dd>
      </div>
      <div>
        <dt>Language</dt>
        <dd>{langcode}</dd>
      </div>
      <div>
        <dt>Last changed in Drupal</dt>
        <dd>
          {changedLabel} <span className="muted">({changed})</span>
        </dd>
      </div>
      {alias && (
        <div>
          <dt>URL alias</dt>
          <dd>{alias}</dd>
        </div>
      )}
      <div>
        <dt>Cache tag</dt>
        <dd>
          <code>{tag}</code>
        </dd>
      </div>
    </dl>
  );
}
