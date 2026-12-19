/**
 * @typedef {{ popover: string, dialog: string }} NativeBlurPixels
 */

/**
 * Resolve native blur tokens before Lightning CSS handles the stylesheet.
 * Safari 18 on older macOS ignores the standard property and does not apply
 * -webkit-backdrop-filter when its value contains var(). Resolving the token
 * at build time keeps the source tokenized and the final CSS compatible.
 *
 * @param {string} css
 * @param {NativeBlurPixels} pixels
 * @returns {string}
 */
export function resolveNativeBackdropBlurTokens(css, pixels) {
  let next = css;
  for (const [kind, value] of Object.entries(pixels)) {
    const pattern = new RegExp(
      `((?:-webkit-)?backdrop-filter\\s*:\\s*blur\\(\\s*)var\\(\\s*--native-${kind}-blur\\s*\\)(\\s*\\))`,
      "gu",
    );
    next = next.replace(pattern, `$1${value}$2`);
  }
  return next;
}
