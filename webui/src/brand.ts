/**
 * Single frontend source of truth for user-facing product brand strings.
 *
 * Values come from Vite build-time defines (populated by webui/brand-define.mjs
 * from config/brand.public.json or scripts/apply-brand.mjs). Technical
 * identifiers (`zy-mail` CLI, `zy-mail://` deep link, `~/.zymail`) are
 * intentionally NOT read from here and stay immutable.
 */
export const BRAND_DISPLAY_NAME: string =
  typeof __ZYMAIL_BRAND_DISPLAY_NAME__ === "string" && __ZYMAIL_BRAND_DISPLAY_NAME__.trim()
    ? __ZYMAIL_BRAND_DISPLAY_NAME__
    : "小原 Mail";

export const BRAND_SHORT_NAME: string =
  typeof __ZYMAIL_BRAND_SHORT_NAME__ === "string" && __ZYMAIL_BRAND_SHORT_NAME__.trim()
    ? __ZYMAIL_BRAND_SHORT_NAME__
    : BRAND_DISPLAY_NAME;

export const BRAND_DESCRIPTION: string =
  typeof __ZYMAIL_BRAND_DESCRIPTION__ === "string" && __ZYMAIL_BRAND_DESCRIPTION__.trim()
    ? __ZYMAIL_BRAND_DESCRIPTION__
    : "本地优先智能邮件工作台";

export const BRAND_TAGLINE: string =
  BRAND_DESCRIPTION === "本地优先智能邮件工作台"
    ? "智能邮件工作台"
    : BRAND_DESCRIPTION;

export const BRAND_PUBLISHER: string =
  typeof __ZYMAIL_BRAND_PUBLISHER__ === "string" && __ZYMAIL_BRAND_PUBLISHER__.trim()
    ? __ZYMAIL_BRAND_PUBLISHER__
    : BRAND_DISPLAY_NAME;

export function splitBrandDisplayName(displayName: string): { primary: string; accent: string | null } {
  const trimmed = displayName.trim();
  const match = /^(.*\S)\s+([A-Za-z][A-Za-z0-9.+-]*)$/.exec(trimmed);
  if (!match) {
    return { primary: trimmed, accent: null };
  }
  return { primary: match[1], accent: match[2] };
}
