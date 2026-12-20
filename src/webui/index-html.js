/** Keep production assets root-relative so pre-1.27.1 update verifiers can inspect them. */
export function rootRelativeWebuiIndex(html) {
  return html.replace(
    /(\b(?:src|href)=["'])\.\/(assets\/[^"']+)(["'])/giu,
    "$1/$2$3",
  );
}
