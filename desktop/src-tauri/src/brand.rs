//! Compile-time brand constants.
//!
//! `build.rs` always materializes `$OUT_DIR/brand_constants.rs`:
//! - without `ZYMAIL_BRAND_RS`, from `config/brand.public.json` so a clean
//!   `cargo check`/`cargo test` works with no generated files checked in;
//! - with `ZYMAIL_BRAND_RS`, from the output of `scripts/apply-brand.mjs`
//!   for an external brand override.
//!
//! Only user-facing display strings live here. Technical identifiers
//! (`com.zymail.desktop`, `com.zymail.webui`, `zy-mail://`, `zymail`,
//! `dsh-coremail`, `dsh-mail`, `product=zymail`, ...) stay unchanged.

include!(concat!(env!("OUT_DIR"), "/brand_constants.rs"));

/// `true` when the compiled constants come from the tracked public defaults
/// rather than an external `apply-brand.mjs` override.
#[allow(dead_code)]
pub fn uses_public_defaults() -> bool {
    matches!(option_env!("ZYMAIL_BRAND_OVERRIDE_ACTIVE"), Some("0"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn brand_constants_are_usable_display_strings() {
        for (name, value) in [
            ("DISPLAY_NAME", DISPLAY_NAME),
            ("SHORT_NAME", SHORT_NAME),
            ("DESCRIPTION", DESCRIPTION),
            ("PUBLISHER", PUBLISHER),
        ] {
            assert!(!value.trim().is_empty(), "{name} must not be empty");
            assert_eq!(
                value,
                value.trim(),
                "{name} must not have surrounding whitespace"
            );
            assert!(
                !value.chars().any(char::is_control),
                "{name} must not contain control characters"
            );
        }
    }

    #[test]
    fn public_defaults_match_brand_public_json() {
        if !uses_public_defaults() {
            return;
        }
        let brand: serde_json::Value =
            serde_json::from_str(include_str!("../../../config/brand.public.json"))
                .expect("config/brand.public.json must be valid JSON");
        assert_eq!(brand["schema_version"].as_u64(), Some(1));
        assert_eq!(DISPLAY_NAME, brand["displayName"].as_str().unwrap());
        assert_eq!(SHORT_NAME, brand["shortName"].as_str().unwrap());
        assert_eq!(DESCRIPTION, brand["description"].as_str().unwrap());
        assert_eq!(PUBLISHER, brand["publisher"].as_str().unwrap());
    }
}
