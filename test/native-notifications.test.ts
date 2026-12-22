import assert from "node:assert/strict";
import test from "node:test";

import {
  NotificationDeduplicator,
  buildNotificationDeepLink,
  createAuthAlertNotificationPayload,
  createDraftApprovalNotificationPayload,
  createMailNotificationPayload,
  dispatchNativeNotification,
  requestNativeNotificationPermission,
  setAppBadgeCount,
  shouldShowNativeBanner,
  validateNotificationPayload,
  type NativeNotificationPayload,
} from "../webui/src/utils/nativeNotifications.ts";

test("buildNotificationDeepLink maps only whitelisted zy-mail:// routes", () => {
  assert.equal(
    buildNotificationDeepLink({ schema_version: 1, scheme: "zy-mail", action: "open" }),
    "zy-mail://open",
  );
  assert.equal(
    buildNotificationDeepLink({ schema_version: 1, scheme: "zy-mail", action: "mail", targetId: "42" }),
    "zy-mail://mail/42",
  );
  assert.equal(
    buildNotificationDeepLink({ schema_version: 1, scheme: "zy-mail", action: "draft-approve", targetId: "dr_1" }),
    "zy-mail://draft/dr_1/approve",
  );
  assert.equal(
    buildNotificationDeepLink({ schema_version: 1, scheme: "zy-mail", action: "auth-login" }),
    "zy-mail://auth/login",
  );
});

test("validateNotificationPayload rejects invalid schema, bounds, and missing target IDs", () => {
  assert.equal(
    validateNotificationPayload({
      schema_version: 1,
      category: "mail",
      title: "收到 2 封高优先级邮件",
      action: { schema_version: 1, scheme: "zy-mail", action: "mail", targetId: "99" },
    } as never).ok,
    false,
  );
  assert.equal(
    validateNotificationPayload({
      schema_version: 1,
      category: "new_mail",
      title: "新邮件",
      action: { schema_version: 1, scheme: "zy-mail", action: "mail" },
    }).reason,
    "MISSING_TARGET_ID",
  );
  assert.equal(
    validateNotificationPayload({
      schema_version: 1,
      category: "new_mail",
      title: "x".repeat(81),
      action: { schema_version: 1, scheme: "zy-mail", action: "open" },
    }).reason,
    "INVALID_TITLE",
  );
});

test("createMailNotificationPayload truncates safely and defaults sync_completed to silent", () => {
  const syncPayload = createMailNotificationPayload({
    category: "sync_completed",
    title: "  增量同步完成  ",
    action: { schema_version: 1, scheme: "zy-mail", action: "open" },
  });
  assert.equal(syncPayload.title, "增量同步完成");
  assert.equal(syncPayload.silent, true);

  const mailPayload = createMailNotificationPayload({
    category: "new_mail",
    title: "重要邮件",
    sender: "ops@example.com",
    summary: "s".repeat(300),
    threadId: "thread-1",
    action: { schema_version: 1, scheme: "zy-mail", action: "mail", targetId: "42" },
  });
  assert.equal(mailPayload.silent, false);
  assert.equal(mailPayload.body?.length, 240);

  const draftPayload = createDraftApprovalNotificationPayload({
    draftId: "dr_100",
    subject: "季度汇报",
    recipientSummary: "lead@example.com",
    requestId: "req-1",
  });
  assert.equal(draftPayload.action.action, "draft-approve");
  assert.equal(draftPayload.action.targetId, "dr_100");

  const authPayload = createAuthAlertNotificationPayload({ reason: "SID 已过期" });
  assert.equal(authPayload.action.action, "auth-login");
});

test("shouldShowNativeBanner and NotificationDeduplicator prevent spam", async () => {
  const mailPayload = createMailNotificationPayload({
    category: "new_mail",
    title: "收到新邮件",
    threadId: "t-1",
    action: { schema_version: 1, scheme: "zy-mail", action: "mail", targetId: "1" },
  });
  assert.equal(shouldShowNativeBanner(mailPayload, { windowFocused: true }), false);
  assert.equal(shouldShowNativeBanner(mailPayload, { windowFocused: false }), true);

  const dedup = new NotificationDeduplicator(10_000);
  const suppressed = await dispatchNativeNotification({
    surface: "standalone-desktop",
    notificationsEnabled: true,
    windowFocused: true,
    payload: mailPayload,
  });
  assert.equal(suppressed.delivered, "suppressed_foreground");

  let count = 0;
  const first = await dispatchNativeNotification({
    surface: "standalone-desktop",
    notificationsEnabled: true,
    deduplicator: dedup,
    nowMs: 1_000,
    payload: mailPayload,
    sendPermissionGranted: async () => true,
    sendNotification: () => { count += 1; },
  });
  const second = await dispatchNativeNotification({
    surface: "standalone-desktop",
    notificationsEnabled: true,
    deduplicator: dedup,
    nowMs: 5_000,
    payload: mailPayload,
    sendPermissionGranted: async () => true,
    sendNotification: () => { count += 1; },
  });
  assert.equal(first.delivered, "native");
  assert.equal(second.delivered, "deduplicated");
  assert.equal(count, 1);
});

test("dispatchNativeNotification respects surface, preference toggle, permission, and payload validity", async () => {
  const payload: NativeNotificationPayload = {
    schema_version: 1,
    category: "new_mail" as const,
    title: "收到 2 封高优先级邮件",
    body: "摘要已就绪",
    threadId: "thread-1",
    action: { schema_version: 1 as const, scheme: "zy-mail" as const, action: "mail" as const, targetId: "99" },
  };

  const nonDesktop = await dispatchNativeNotification({
    surface: "browser-cli",
    notificationsEnabled: true,
    payload,
  });
  assert.equal(nonDesktop.delivered, "skipped_surface");

  const disabled = await dispatchNativeNotification({
    surface: "standalone-desktop",
    notificationsEnabled: false,
    payload,
  });
  assert.equal(disabled.delivered, "skipped_disabled");

  const denied = await dispatchNativeNotification({
    surface: "standalone-desktop",
    notificationsEnabled: true,
    payload,
    sendPermissionGranted: async () => false,
    requestPermission: async () => "denied",
  });
  assert.equal(denied.delivered, "skipped_permission");

  const sent: Array<{ title: string; body?: string; silent?: boolean; threadId?: string }> = [];
  const ok = await dispatchNativeNotification({
    surface: "standalone-desktop",
    notificationsEnabled: true,
    payload,
    sendPermissionGranted: async () => true,
    sendNotification: (opts) => { sent.push(opts); },
  });
  assert.equal(ok.delivered, "native");
  assert.equal(ok.deepLink, "zy-mail://mail/99");
  assert.equal(sent.length, 1);
  assert.equal(sent[0]?.title, "收到 2 封高优先级邮件");
  assert.equal(sent[0]?.threadId, "thread-1");

  const invalid = await dispatchNativeNotification({
    surface: "standalone-desktop",
    notificationsEnabled: true,
    payload: { ...payload, action: { schema_version: 1, scheme: "zy-mail", action: "draft-approve" } },
  });
  assert.equal(invalid.delivered, "invalid_payload");
});

test("requestNativeNotificationPermission and setAppBadgeCount honor desktop scope", async () => {
  assert.equal(
    await requestNativeNotificationPermission({
      isGranted: async () => false,
      request: async () => "granted",
    }),
    "granted",
  );

  const badges: Array<number | null> = [];
  assert.equal(await setAppBadgeCount("browser-cli", 5, async (v) => { badges.push(v); }), false);
  assert.equal(badges.length, 0);

  assert.equal(await setAppBadgeCount("standalone-desktop", 12, async (v) => { badges.push(v); }), true);
  assert.equal(await setAppBadgeCount("standalone-desktop", 0, async (v) => { badges.push(v); }), true);
  assert.deepEqual(badges, [12, null]);
});
