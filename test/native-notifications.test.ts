import assert from "node:assert/strict";
import test from "node:test";

import {
  buildNotificationDeepLink,
  dispatchNativeNotification,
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

test("dispatchNativeNotification respects surface, preference toggle, and permission", async () => {
  const payload = {
    schema_version: 1,
    category: "new_mail",
    title: "收到 2 封高优先级邮件",
    body: "摘要已就绪",
    threadId: "thread-1",
    action: { schema_version: 1, scheme: "zy-mail", action: "mail", targetId: "99" },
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

  let sent = null;
  const ok = await dispatchNativeNotification({
    surface: "standalone-desktop",
    notificationsEnabled: true,
    payload,
    sendPermissionGranted: async () => true,
    sendNotification: (opts) => { sent = opts; },
  });
  assert.equal(ok.delivered, "native");
  assert.equal(ok.deepLink, "zy-mail://mail/99");
  assert.equal(sent?.title, "收到 2 封高优先级邮件");
  assert.equal(sent?.threadId, "thread-1");
});
