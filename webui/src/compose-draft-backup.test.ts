import { afterEach, expect, test, vi } from "vitest";

import {
  backupIsNewer,
  clearDraftBackup,
  differingFieldLabels,
  readDraftBackup,
  writeDraftBackup,
  type ComposeDraftBackup,
} from "./compose-draft-backup";

afterEach(() => {
  window.localStorage?.clear();
  vi.unstubAllGlobals();
});

// jsdom 的 about:blank 属 opaque origin，访问 localStorage 会抛错；测试用内存替身。
function installMemoryStorage(): void {
  const map = new Map<string, string>();
  const fake = {
    get length() { return map.size; },
    clear: () => { map.clear(); },
    getItem: (key: string) => (map.has(key) ? String(map.get(key)) : null),
    key: (index: number) => [...map.keys()][index] ?? null,
    removeItem: (key: string) => { map.delete(key); },
    setItem: (key: string, value: string) => { map.set(key, String(value)); },
  } as unknown as Storage;
  Object.defineProperty(window, "localStorage", { configurable: true, value: fake });
}

installMemoryStorage();

const backup: ComposeDraftBackup = {
  compose_id: "hc_abcdefghijklmnopqrstuvwxyz234567",
  saved_at: "2026-09-16T10:00:00.000Z",
  to: ["alice@example.test"],
  cc: [],
  bcc: [],
  subject: "本地草稿",
  html_body: "<p>还没有保存成功的内容</p>",
};

test("round-trips a draft backup and clears it again", () => {
  expect(readDraftBackup(backup.compose_id)).toBeNull();

  expect(writeDraftBackup(backup)).toBe(true);
  expect(readDraftBackup(backup.compose_id)).toEqual(backup);

  clearDraftBackup(backup.compose_id);
  expect(readDraftBackup(backup.compose_id)).toBeNull();
});

test("ignores unreadable or oversized backups instead of throwing", () => {
  window.localStorage.setItem(`zymail.compose_backup.${backup.compose_id}`, "{not json");
  expect(readDraftBackup(backup.compose_id)).toBeNull();

  expect(writeDraftBackup({ ...backup, html_body: "x".repeat(300 * 1024) })).toBe(false);
  expect(readDraftBackup(backup.compose_id)).toBeNull();
});

test("offers a backup only when it is newer than the server revision and differs", () => {
  const session = { updated_at: "2026-09-16T09:00:00.000Z", subject: "服务端草稿", html_body: "<p>旧的</p>", to: [], cc: [], bcc: [] };
  expect(backupIsNewer(backup, session)).toBe(true);
  expect(backupIsNewer(backup, { ...session, updated_at: "2026-09-16T11:00:00.000Z" })).toBe(false);
  expect(backupIsNewer(backup, {
    updated_at: session.updated_at,
    subject: backup.subject,
    html_body: backup.html_body,
    to: backup.to,
    cc: backup.cc,
    bcc: backup.bcc,
  })).toBe(false);
});

test("names the fields that differ between the local draft and the server revision", () => {
  const local = { to: ["a@example.test"], cc: [], bcc: [], subject: "本地", html_body: "<p>本地正文</p>" };
  expect(differingFieldLabels(local, { ...local })).toEqual([]);
  expect(differingFieldLabels(local, { ...local, subject: "服务端", html_body: "<p>服务端正文</p>" })).toEqual(["主题", "正文"]);
  expect(differingFieldLabels(local, { ...local, to: ["b@example.test"], cc: ["c@example.test"] })).toEqual(["收件人", "抄送"]);
});
