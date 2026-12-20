import { match as matchPinyin } from "pinyin-pro";
import { config } from "../config.js";
import {
  getContactBinding,
  isContactEmail,
  normalizeContactEmail,
  normalizeContactName,
  resolveContact,
} from "./contact-bindings.js";
import { configureContactDirectoryStore } from "../infrastructure/sqlite/contact-directory-store.js";

// Compatibility facade: the SQLite/ranking store lives in the infrastructure layer.
configureContactDirectoryStore({
  matchPinyin, config, getContactBinding, isContactEmail, normalizeContactEmail, normalizeContactName, resolveContact,
});

export * from "../infrastructure/sqlite/contact-directory-store.js";
