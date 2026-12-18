export const DSH_APP_PREFIX = "/api/dsh-mail/app";

/** Keep production assets root-relative so pre-1.27.1 update verifiers can inspect them. */
export function rootRelativeWebuiIndex(html) {
  return html.replace(
    /(\b(?:src|href)=["'])\.\/(assets\/[^"']+)(["'])/giu,
    "$1/$2$3",
  );
}

/** Restore the managed DSH prefix only in the served HTML; bundles keep their relative chunk URLs. */
export function scopedWebuiIndex(html, proxyPrefix) {
  if (proxyPrefix !== DSH_APP_PREFIX) return html;
  return html.replace(
    /(\b(?:src|href)=["'])\/(assets\/[^"']+)(["'])/giu,
    `$1${DSH_APP_PREFIX}/$2$3`,
  );
}
