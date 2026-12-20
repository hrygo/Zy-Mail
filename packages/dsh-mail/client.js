/**
 * dsh-mail — the floating mail entry and the native-app panel.
 *
 * A standalone Client module: it registers two entries in the frame-wide
 * overlay slot, talks only to the Host's `/api/dsh-mail/*` routes, and never
 * reads mail, credentials or another plugin's DOM. All UI text is resolved
 * through the Client locale service, with a local zh/en fallback so the entry
 * is usable before a locale bundle is installed.
 *
 * Panel actions never call the old browser workbench or start a service. They
 * post one fixed action to the Host, which asks the native Zy-Mail app through
 * desktop-ipc first and falls back to a fixed zy-mail:// deep link. Approval
 * itself only ever happens inside the native app.
 */
window.__ModuleLoader__.load({
  id: "dsh-coremail",
  factory(require) {
    const React = require("react");
    const h = React.createElement;

    const API = "/api/dsh-mail/email";
    const ENTRY_ID = "dsh-mail";
    const OVERLAY_ID = "dsh-mail-setup";
    const PANEL_MAX_HEIGHT = 680;
    const DOWNLOAD_URL = "https://github.com/hrygo/Zy-Mail/releases/latest";
    const DEEP_LINK_OPEN = "zy-mail://open";
    const DEEP_LINK_LOGIN = "zy-mail://auth/login";

    const MESSAGES = {"zh":{"entry":"邮件","panelTitle":"邮件","panelEyebrow":"Zy-Mail 原生 App 工作台","overview":"概览","notifyMail":"未读邮件","notifyPriorityMail":"待处理高优","notifyAction":"待办","notifyDraft":"待审批草稿","notifyApprovedDraft":"已批准待发草稿","close":"关闭","refresh":"刷新","retry":"重新检查","pinPanel":"保持展开","unpinPanel":"取消固定","statusSection":"状态","guide":"安装与使用说明","download":"下载 Zy-Mail 原生 App","downloadHint":"前往 GitHub Releases 下载当前平台的安装包","openWorkbench":"打开完整工作台","login":"去登录","loginHint":"将在 Zy-Mail 原生 App 中打开登录页","reviewDraftButton":"审阅 / 批准","reviewDraftsTitle":"待审批草稿","reviewDraftHint":"审阅会在 Zy-Mail 原生 App 的受保护界面中打开；批准只在 Zy-Mail 内完成。","noSubject":"（无主题）","appLabel":"原生 App","appRunning":"运行中","appInstalled":"已安装（未运行）","appMissing":"未安装","appUnknown":"未知","runtime":"运行时","configuration":"配置","session":"登录","loading":"正在检查…","statusUnknown":"状态未知","installGuideTitle":"安装 Zy-Mail 原生 App","installGuideBody":"未检测到 Zy-Mail 原生 App。安装后回到这里点击「刷新」即可；工作台、登录和草稿审阅都在原生 App 中完成。","installGuideStep1":"下载当前平台的 Zy-Mail 原生 App 安装包并完成安装。","installGuideStep2":"按网页引导完成首次启动与登录（全在原生 App 内完成）。","installGuideStep3":"回到本面板点击「刷新」，即可经 zy-mail:// 或 desktop-ipc 唤起。","installGuidePlatform":"当前平台没有可用的原生 App 安装包；请使用 CLI 或查看安装说明。","nextInstallApp":"未检测到 Zy-Mail 原生 App：请下载安装，再回来刷新。","nextOnboard":"请在 Zy-Mail 原生 App 中完成首次配置（姓名与工作邮箱）。","nextLogin":"请打开 Zy-Mail 原生 App 完成登录。","nextOpen":"Zy-Mail 原生 App 已就绪，可以打开完整工作台。","nextRetry":"当前状态需要重新检查；不会自动安装或启动服务。","nextNodeUnavailable":"当前 DSH 未提供可用的 Node 运行时，请按说明修复后重试。","nodeUnavailable":"当前 DSH 未提供可用的 Node 运行时，请升级 DSH 或按说明修复后重试。","statusLoading":"正在检查…","sessionStaleWarning":"登录状态已过期，请在 Zy-Mail 原生 App 中重新登录。","skillConflictWarning":"当前 Agent 正在使用另一份 zy-mail Skill，请按 Skill 说明修复后重试。","skillOutdatedWarning":"随包 Skill 与 Zy-Mail 版本不一致，请重新加载或升级插件。","agentCliMissing":"宿主 PATH 上没有找到 zy-mail CLI。","agentCliDifferent":"宿主 PATH 上的 zy-mail CLI 与插件使用的运行时不一致。","promptVerifyCli":"请按 zy-mail Skill 的 doctor 路由核验 CLI 与运行时。","btnVerifyCli":"让 Agent 核验 CLI","hostConfigUnsupported":"宿主配置含不支持的字段，部分设置可能被忽略。","versionMismatch":"邮件插件与 Zy-Mail 版本不一致","versionMismatchVersions":"运行中插件 {running} · 磁盘 Zy-Mail {disk}","versionMismatchDetail":"请查看状态并重新加载 DSH；不会自动安装或升级。","searchPlaceholder":"搜索邮件（主题、发件人或 #编号）","searchLoading":"正在搜索…","searchNoResults":"没有匹配的邮件","searchRecent":"最近邮件","searchResultsTitle":"搜索结果","searchClear":"清除搜索","mailsEmpty":"暂无邮件摘要","unreadLabel":"未读","pendingActionsLabel":"待办","mailOpenHint":"在 Zy-Mail 原生 App 中打开这封邮件","mailOpenBlocked":"请先安装 Zy-Mail 原生 App，再打开邮件。","reviewPending":"待审批","actionReady":"已唤起 Zy-Mail。","noticeActionDeepLink":"已通过 zy-mail:// Deep Link 唤起 Zy-Mail 原生 App。","noticeActionIpc":"已通过 desktop-ipc 通知 Zy-Mail 原生 App。","noticeReadyLogin":"已打开 Zy-Mail 登录页。","noticeReadyReview":"已在 Zy-Mail 中打开草稿审阅。","noticeReadyOpen":"已唤起 Zy-Mail 原生 App。","noticeReadyMail":"已在 Zy-Mail 中打开这封邮件。","errorPrefix":"邮件操作失败","errorAppNotInstalled":"未检测到 Zy-Mail 原生 App，请先下载并安装。","errorDeepLinkOpenFailed":"无法唤起 Zy-Mail 原生 App，请确认已安装后重试。","errorDeepLinkUnavailable":"当前环境无法打开 zy-mail:// 链接。","errorSetupBusy":"另一个邮件操作仍在进行，请稍候重试。","errorDraftIdInvalid":"草稿标识无效。","errorMessageIdInvalid":"邮件标识无效。","errorRuntimeInvalid":"Zy-Mail runtime 不可用；请先按说明修复运行时。","errorStateFailed":"无法读取邮件状态，请稍后重试。","errorActionFailed":"邮件操作失败，请稍后重试。","errorStateUnknown":"无法读取配置或登录状态，请刷新后重试。","errorInvalidAction":"未知或格式错误的邮件动作。","agentActionsTitle":"让 Agent 处理","promptBrief":"今日邮件摘要","promptActions":"梳理待办","promptDraft":"协助起草回复","promptBriefRequest":"请按 zy-mail Skill 的 query 路由，只读整理今天的本地来信：提炼核心议题、结论与优先待办，并标注来源。","promptActionsRequest":"请按 zy-mail Skill 的 query 路由，列出本地未完成邮件待办，按截止时间排序并标明逾期与高优项。","promptDraftRequest":"请按 zy-mail Skill 的 send-and-reply 路由，为最近的邮件起草回复并给出预览与草稿 ID；批准只在 Zy-Mail 原生 App 中完成。","copied":"已复制","copiedPrompt":"已将提示词插入输入框","copyFailed":"复制失败，请手动选择文本","promptFallbackLabel":"复制下面的提示词到输入框","detailsShow":"显示状态详情","detailsHide":"收起状态详情","observedAt":"更新于 {time}","guideOpenFailed":"无法打开安装说明，请手动访问地址。","closeBlocked":"操作进行中，完成前不能关闭面板。","draftOnly":"草稿","unknownDraft":"未命名草稿"},"en":{"entry":"Mail","panelTitle":"Mail","panelEyebrow":"Zy-Mail native app workspace","overview":"Overview","notifyMail":"Unread mail","notifyPriorityMail":"Priority mail","notifyAction":"To-dos","notifyDraft":"Drafts to review","notifyApprovedDraft":"Approved drafts","close":"Close","refresh":"Refresh","retry":"Check again","pinPanel":"Keep open","unpinPanel":"Unpin","statusSection":"Status","guide":"Install and usage guide","download":"Download the Zy-Mail native app","downloadHint":"Open GitHub Releases to download the package for this platform","openWorkbench":"Open the full workspace","login":"Sign in","loginHint":"The sign-in page opens inside the Zy-Mail native app","reviewDraftButton":"Review / approve","reviewDraftsTitle":"Drafts waiting for review","reviewDraftHint":"Review opens in the protected Zy-Mail app; approval only happens inside Zy-Mail.","noSubject":"(no subject)","appLabel":"Native app","appRunning":"Running","appInstalled":"Installed (not running)","appMissing":"Not installed","appUnknown":"Unknown","runtime":"Runtime","configuration":"Configuration","session":"Session","loading":"Checking…","statusUnknown":"Unknown status","installGuideTitle":"Install the Zy-Mail native app","installGuideBody":"The Zy-Mail native app was not detected. Install it, then come back and press Refresh; the workspace, sign-in and draft review all happen in the native app.","installGuideStep1":"Download and install the Zy-Mail native app package for this platform.","installGuideStep2":"Follow the first-run and sign-in steps inside the native app.","installGuideStep3":"Return to this panel and press Refresh; it is then opened through zy-mail:// or desktop-ipc.","installGuidePlatform":"No native app package exists for this platform; use the CLI or the guide.","nextInstallApp":"Zy-Mail native app not found: download it, then refresh.","nextOnboard":"Finish the first-run configuration (name and work email) in the Zy-Mail native app.","nextLogin":"Open the Zy-Mail native app to sign in.","nextOpen":"The Zy-Mail native app is ready; open the full workspace.","nextRetry":"The state needs another look; nothing will be installed or started automatically.","nextNodeUnavailable":"This DSH host has no usable Node runtime; fix it and try again.","nodeUnavailable":"This DSH host has no usable Node runtime; upgrade DSH or follow the guide.","statusLoading":"Checking…","sessionStaleWarning":"The session expired. Sign in again inside the Zy-Mail native app.","skillConflictWarning":"The Agent is using another zy-mail Skill copy; fix it as described and retry.","skillOutdatedWarning":"The bundled Skill does not match this Zy-Mail version; reload or upgrade the plugin.","agentCliMissing":"No zy-mail CLI was found on the host PATH.","agentCliDifferent":"The host PATH zy-mail CLI differs from the runtime this plugin uses.","promptVerifyCli":"Use the zy-mail Skill's doctor route to verify the CLI and runtime.","btnVerifyCli":"Ask the Agent to verify","hostConfigUnsupported":"The host config has unsupported fields; some settings may be ignored.","versionMismatch":"The mail plugin and Zy-Mail versions differ","versionMismatchVersions":"running plugin {running} · Zy-Mail on disk {disk}","versionMismatchDetail":"Check the status and reload DSH; nothing is installed or upgraded automatically.","searchPlaceholder":"Search mail (subject, sender or #id)","searchLoading":"Searching…","searchNoResults":"No matching mail","searchRecent":"Recent mail","searchResultsTitle":"Search results","searchClear":"Clear search","mailsEmpty":"No mail summary yet","unreadLabel":"Unread","pendingActionsLabel":"To-dos","mailOpenHint":"Open this mail in the Zy-Mail native app","mailOpenBlocked":"Install the Zy-Mail native app before opening mail.","reviewPending":"Awaiting review","actionReady":"Zy-Mail was opened.","noticeActionDeepLink":"Opened the Zy-Mail native app through the zy-mail:// deep link.","noticeActionIpc":"Notified the Zy-Mail native app through desktop-ipc.","noticeReadyLogin":"Opened the Zy-Mail sign-in page.","noticeReadyReview":"Opened the draft review in Zy-Mail.","noticeReadyOpen":"Opened the Zy-Mail native app.","noticeReadyMail":"Opened this mail in Zy-Mail.","errorPrefix":"Mail action failed","errorAppNotInstalled":"The Zy-Mail native app was not detected. Download and install it first.","errorDeepLinkOpenFailed":"Could not open the Zy-Mail native app. Confirm it is installed and retry.","errorDeepLinkUnavailable":"This environment cannot open zy-mail:// links.","errorSetupBusy":"Another mail action is still running; try again shortly.","errorDraftIdInvalid":"The draft id is invalid.","errorMessageIdInvalid":"The message id is invalid.","errorRuntimeInvalid":"The Zy-Mail runtime is not usable; fix it following the guide.","errorStateFailed":"Could not read the mail state; try again later.","errorActionFailed":"The mail action failed; try again later.","errorStateUnknown":"Could not read the configuration or session state; refresh and retry.","errorInvalidAction":"Unknown or malformed mail action.","agentActionsTitle":"Ask the Agent","promptBrief":"Today's mail summary","promptActions":"Review to-dos","promptDraft":"Help draft a reply","promptBriefRequest":"Following the zy-mail Skill query route, read today's local mail and summarise the key topics, conclusions and priority to-dos with sources.","promptActionsRequest":"Following the zy-mail Skill query route, list all unfinished mail to-dos, sorted by due date, marking overdue and priority items.","promptDraftRequest":"Following the zy-mail Skill send-and-reply route, draft a reply for a recent mail with a preview and draft id; approval only happens inside the Zy-Mail native app.","copied":"Copied","copiedPrompt":"Prompt inserted into the composer","copyFailed":"Copy failed; select the text manually","promptFallbackLabel":"Copy this prompt into the composer","detailsShow":"Show details","detailsHide":"Hide details","observedAt":"Updated at {time}","guideOpenFailed":"Could not open the guide; visit the address manually.","closeBlocked":"An action is running; the panel cannot close yet.","draftOnly":"Draft","unknownDraft":"Untitled draft"}};

    let localeService = null;

    function activeLocale() {
      try {
        const value = String(localeService?.getLocale?.()?.active ?? "zh");
        return value.toLowerCase().startsWith("zh") ? "zh" : "en";
      } catch {
        return "zh";
      }
    }

    function t(key, params = {}) {
      const dict = MESSAGES[activeLocale()] ?? MESSAGES.en;
      let template = dict[key] ?? MESSAGES.en[key] ?? key;
      if (typeof template === "string" && params && typeof params === "object") {
        for (const [name, value] of Object.entries(params)) {
          template = template.replaceAll("{" + name + "}", () => String(value));
        }
      }
      return template;
    }

    // Stable control codes get actionable text; unknown codes stay verbatim.
    const ERROR_MESSAGE_KEYS = {
      EMAIL_APP_NOT_INSTALLED: "errorAppNotInstalled",
      EMAIL_DEEP_LINK_OPEN_FAILED: "errorDeepLinkOpenFailed",
      EMAIL_DEEP_LINK_UNAVAILABLE: "errorDeepLinkUnavailable",
      EMAIL_SETUP_BUSY: "errorSetupBusy",
      EMAIL_DRAFT_ID_INVALID: "errorDraftIdInvalid",
      EMAIL_MESSAGE_ID_INVALID: "errorMessageIdInvalid",
      EMAIL_RUNTIME_INVALID: "errorRuntimeInvalid",
      EMAIL_STATE_UNKNOWN: "errorStateUnknown",
      EMAIL_ACTION_INVALID: "errorInvalidAction",
      MAIL_ACTION_INVALID: "errorInvalidAction",
      MAIL_STATE_FAILED: "errorStateFailed",
      MAIL_ACTION_FAILED: "errorActionFailed",
      EMAIL_ACTION_FAILED: "errorActionFailed",
    };

    function errorText(code) {
      const key = ERROR_MESSAGE_KEYS[code];
      return key ? t(key) : String(code ?? "");
    }

    function isLoopbackUrl(value) {
      try {
        const url = new URL(String(value));
        const port = Number(url.port);
        return url.protocol === "http:"
          && (url.hostname === "127.0.0.1" || url.hostname === "[::1]")
          && url.username === "" && url.password === ""
          && /^\d{1,5}$/u.test(url.port) && port >= 1 && port <= 65535
          && (url.pathname === "/" || url.pathname === "")
          && url.search === "" && url.hash === "";
      } catch {
        return false;
      }
    }

    function isGuideUrl(value) {
      try {
        const url = new URL(String(value));
        const port = Number(url.port);
        return url.protocol === "http:"
          && (url.hostname === "127.0.0.1" || url.hostname === "[::1]")
          && url.username === "" && url.password === ""
          && /^\d{1,5}$/u.test(url.port) && port >= 1 && port <= 65535
          && url.pathname === "/dsh-mail/install-guide"
          && url.search === "" && url.hash === "";
      } catch {
        return false;
      }
    }

    function isDownloadUrl(value) {
      return value === DOWNLOAD_URL;
    }

    function isPositiveId(value) {
      if (typeof value !== "string" || value.length < 1 || value.length > 18 || value[0] === "0") return false;
      for (const ch of value) {
        if (ch < "0" || ch > "9") return false;
      }
      return Number.isSafeInteger(Number(value));
    }

    function isDraftId(value) {
      if (typeof value !== "string" || !value.startsWith("dr_") || value.length <= 3 || value.length > 123) return false;
      for (let index = 3; index < value.length; index += 1) {
        const ch = value[index];
        const code = ch.charCodeAt(0);
        const ok = (code >= 48 && code <= 57) || (code >= 65 && code <= 90)
          || (code >= 97 && code <= 122) || ch === "_" || ch === "-";
        if (!ok) return false;
      }
      return true;
    }

    // The four fixed navigation-only routes from contracts/deep-link-v1.schema.json.
    function isDeepLinkUrl(value) {
      if (value === DEEP_LINK_OPEN || value === DEEP_LINK_LOGIN) return true;
      if (typeof value !== "string" || !value.startsWith("zy-mail://")) return false;
      try {
        const url = new URL(value);
        if (url.username !== "" || url.password !== "" || url.port !== "" || url.search !== "" || url.hash !== "") return false;
        if (url.hostname === "mail") return isPositiveId(url.pathname.slice(1));
        if (url.hostname === "draft") {
          const parts = url.pathname.split("/");
          return parts.length === 3 && parts[0] === "" && isDraftId(parts[1]) && parts[2] === "approve";
        }
        return false;
      } catch {
        return false;
      }
    }

    const VIEW_ALIASES = Object.freeze({
      today: "open", inbox: "open", mail: "open", search: "open", compose: "open",
      drafts: "open", "mail-drafts": "open", actions: "open", knowledge: "open",
      "knowledge-workbench": "open", login: "login", auth: "login",
    });

    function buildViewDeepLink(viewOrAlias) {
      const kind = VIEW_ALIASES[viewOrAlias];
      if (kind === "login") return DEEP_LINK_LOGIN;
      if (kind === "open") return DEEP_LINK_OPEN;
      return null;
    }

    function mailDeepLinkFor(mailId) {
      const text = String(mailId ?? "");
      return isPositiveId(text) ? "zy-mail://mail/" + text : null;
    }

    function draftDeepLinkFor(draftId) {
      return isDraftId(draftId) ? "zy-mail://draft/" + draftId + "/approve" : null;
    }

    function notificationCountText(count) {
      if (!Number.isInteger(count) || count <= 0) return "0";
      return count > 99 ? "99+" : String(count);
    }

    const NOTIFICATION_KINDS = [
      { kind: "priority_mail", labelKey: "notifyPriorityMail" },
      { kind: "mail", labelKey: "notifyMail" },
      { kind: "draft", labelKey: "notifyDraft" },
      { kind: "approved_draft", labelKey: "notifyApprovedDraft" },
      { kind: "action", labelKey: "notifyAction" },
    ];

    /** Only bounded non-negative counts are shown; unknown shapes are ignored. */
    function notificationItems(data) {
      const raw = data?.notifications;
      if (raw === null || raw === undefined || typeof raw !== "object" || Array.isArray(raw)) return [];
      const items = [];
      for (const definition of NOTIFICATION_KINDS) {
        const count = raw[definition.kind];
        if (!Number.isInteger(count) || count <= 0) continue;
        items.push({ ...definition, count: Math.min(count, 999) });
      }
      return items;
    }

    function appStateText(app) {
      const state = app?.state;
      if (state === "running") return t("appRunning");
      if (state === "installed") return t("appInstalled");
      if (state === "missing") return t("appMissing");
      return t("appUnknown");
    }

    function hasNativeApp(data) {
      return data?.native_app?.installed === true;
    }

    function isWorkbenchReady(data) {
      return data?.runtime?.state === "ready";
    }

    const store = {
      data: null,
      lastDataSignature: null,
      status: "loading",
      open: false,
      busy: false,
      refreshing: false,
      pinned: false,
      notice: null,
      lastError: null,
      inputActions: null,
      anchorEl: null,
      anchorRect: null,
      pickerQuery: "",
      searchResults: null,
      searchLoading: false,
      searchExecutedQuery: "",
      showDetails: false,
      promptFallbackText: null,
      lastMailCount: null,
      lastPriorityCount: null,
      lastSeenMailIds: null,
      hasNewArrival: false,
      hasNewPriorityArrival: false,
      listeners: new Set(),
      subscribe(listener) {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
      },
      set(patch) {
        if (!patch || typeof patch !== "object") return;
        const keys = Object.keys(patch);
        if (keys.length > 0 && keys.every((key) => Object.is(this[key], patch[key]))) return;
        Object.assign(this, patch);
        for (const listener of [...this.listeners]) listener();
      },
    };

    function useStore() {
      const [, force] = React.useState(0);
      React.useEffect(() => store.subscribe(() => force((value) => value + 1)), []);
      return store;
    }

    function closePanel() {
      if (store.busy) return;
      store.set({ open: false, pickerQuery: "", searchResults: null, searchLoading: false, searchExecutedQuery: "" });
    }

    function clearNotice() {
      if (store.notice !== null) store.set({ notice: null });
    }

    function noticeText(notice) {
      if (!notice || typeof notice !== "object") return "";
      if (notice.code === "EMAIL_ACTION_READY") {
        if (notice.via === "desktop-ipc") return t("noticeActionIpc");
        if (notice.action === "login") return t("noticeReadyLogin");
        if (notice.action === "review_draft") return t("noticeReadyReview");
        if (notice.action === "open_mail") return t("noticeReadyMail");
        if (notice.action === "open") return t("noticeReadyOpen");
        return t("noticeActionDeepLink");
      }
      return errorText(notice.code);
    }

    function measureAnchorRect(explicitEl = null) {
      const el = explicitEl ?? store.anchorEl
        ?? (typeof document !== "undefined" ? document.querySelector?.('[data-dsh-mail-float="true"]') : null);
      if (!el || typeof el.getBoundingClientRect !== "function") return null;
      const rect = el.getBoundingClientRect();
      const width = typeof window !== "undefined" && Number.isFinite(window.innerWidth) ? window.innerWidth : 1280;
      const height = typeof window !== "undefined" && Number.isFinite(window.innerHeight) ? window.innerHeight : 800;
      const maxHeight = Math.max(240, Math.min(PANEL_MAX_HEIGHT, height - rect.bottom - 24));
      const left = Math.max(8, Math.min(rect.left, Math.max(8, width - 432)));
      return { left, bottom: Math.max(8, height - rect.bottom + 8), maxHeight };
    }

    function openExternal(url) {
      if (typeof window === "undefined" || typeof window.open !== "function") {
        store.set({ notice: { code: "POPUP_BLOCKED", url } });
        return null;
      }
      let opened = null;
      try {
        opened = window.open(url, "_blank");
        if (opened) {
          try { opened.opener = null; } catch { /* ignore cross-origin opener */ }
        }
      } catch {
        opened = null;
      }
      if (!opened) store.set({ notice: { code: "POPUP_BLOCKED", url } });
      return opened;
    }

    function updateMailArrival(data) {
      const mails = Array.isArray(data?.recent_mails) ? data.recent_mails : [];
      const mailCount = Number.isInteger(data?.notifications?.mail) ? data.notifications.mail : null;
      const priorityCount = Number.isInteger(data?.notifications?.priority_mail) ? data.notifications.priority_mail : null;
      const ids = new Set(mails.map((mail) => Number(mail?.id)).filter(Number.isSafeInteger));
      const prevIds = store.lastSeenMailIds;
      const prevMail = store.lastMailCount;
      const prevPriority = store.lastPriorityCount;
      let newArrival = store.hasNewArrival;
      let newPriority = store.hasNewPriorityArrival;
      if (prevIds !== null && mails.length > 0) {
        const fresh = mails.filter((mail) => !prevIds.has(Number(mail?.id)));
        const important = fresh.some((mail) => mail?.unread === true || mail?.level === "P0" || mail?.level === "P1");
        const countRose = prevMail !== null && mailCount !== null && mailCount > prevMail;
        const priorityRose = prevPriority !== null && priorityCount !== null && priorityCount > prevPriority;
        if (important || countRose) newArrival = true;
        if (fresh.some((mail) => mail?.level === "P0") || priorityRose) newPriority = true;
      }
      store.lastSeenMailIds = ids;
      store.lastMailCount = mailCount;
      store.lastPriorityCount = priorityCount;
      if (newArrival !== store.hasNewArrival || newPriority !== store.hasNewPriorityArrival) {
        store.set({ hasNewArrival: newArrival, hasNewPriorityArrival: newPriority });
      }
    }

    let stateInflight = null;
    let stateInflightFresh = false;

    async function fetchState({ signal, fresh = false, query } = {}) {
      const q = String(query === undefined ? (store.pickerQuery ?? "") : query).trim().slice(0, 80);
      while (stateInflight !== null) {
        if (!fresh || stateInflightFresh) return stateInflight;
        try { await stateInflight; } catch { /* ignore prior non-fresh failure */ }
        if (signal?.aborted) return null;
      }
      const run = (async () => {
        if (fresh) store.set({ refreshing: true });
        try {
          const params = new URLSearchParams();
          if (q !== "") params.set("q", q);
          if (fresh) params.set("fresh", "1");
          const suffix = params.toString();
          const response = await fetch(API + (suffix === "" ? "" : "?" + suffix), {
            credentials: "same-origin",
            cache: "no-store",
            signal,
            headers: { accept: "application/json" },
          });
          let body = null;
          try { body = await response.json(); } catch { body = null; }
          if (!response.ok) {
            const error = Object.assign(new Error(body?.error?.code ?? "MAIL_STATE_FAILED"), {
              code: body?.error?.code ?? "MAIL_STATE_FAILED",
            });
            throw error;
          }
          const wasFetchError = store.status === "error";
          updateMailArrival(body);
          let nextSignature = null;
          try {
            const { observed_at: _ignoredObservedAt, ...sigPayload } = (body && typeof body === "object") ? body : {};
            nextSignature = JSON.stringify(sigPayload);
          } catch { nextSignature = null; }
          const patch = { data: body, lastDataSignature: nextSignature, status: "ready", refreshing: false };
          if (fresh || wasFetchError) patch.lastError = null;
          store.set(patch);
          return body;
        } catch (error) {
          if (error?.name === "AbortError") {
            if (fresh) store.set({ refreshing: false });
            return null;
          }
          store.set({ status: "error", lastDataSignature: null, lastError: error?.code ?? "MAIL_STATE_FAILED", refreshing: false });
          return null;
        }
      })();
      stateInflight = run;
      stateInflightFresh = Boolean(fresh);
      try { return await run; } finally {
        if (stateInflight === run) {
          stateInflight = null;
          stateInflightFresh = false;
        }
      }
    }

    async function searchMails(rawQuery, { signal } = {}) {
      const q = String(rawQuery ?? "").trim().slice(0, 80);
      if (q === "") {
        store.set({ searchResults: null, searchLoading: false, searchExecutedQuery: "" });
        return [];
      }
      store.set({ searchLoading: true });
      try {
        const response = await fetch(API + "?q=" + encodeURIComponent(q), {
          credentials: "same-origin",
          cache: "no-store",
          signal,
          headers: { accept: "application/json" },
        });
        let body = null;
        try { body = await response.json(); } catch { body = null; }
        if (signal?.aborted) return null;
        if (String(store.pickerQuery ?? "").trim().toLowerCase() !== q.toLowerCase()) return null;
        if (response.ok && Array.isArray(body?.recent_mails)) {
          store.set({ searchResults: body.recent_mails, searchLoading: false, searchExecutedQuery: q });
          return body.recent_mails;
        }
        store.set({ searchResults: null, searchLoading: false, searchExecutedQuery: "" });
        return [];
      } catch (error) {
        if (error?.name === "AbortError") return null;
        store.set({ searchResults: null, searchLoading: false, searchExecutedQuery: "" });
        return [];
      }
    }

    let actionInflight = null;
    /**
     * Post one fixed action. The Host maps it to desktop-ipc or a deep link;
     * this function only ever sends {action}, {action,draft_id} or
     * {action,message_id}. No credential, path or free-form field is allowed.
     */
    async function postAction(payload) {
      if (actionInflight !== null) return actionInflight;
      const run = (async () => {
        store.set({ busy: true, lastError: null, notice: null });
        try {
          const response = await fetch(API + "/action", {
            method: "POST",
            credentials: "same-origin",
            cache: "no-store",
            headers: {
              "content-type": "application/json",
              "x-dsh-mail-request": "1",
              accept: "application/json",
            },
            body: JSON.stringify(payload),
          });
          let body = null;
          try { body = await response.json(); } catch { body = null; }
          const result = body?.action ?? null;
          if (response.ok && result?.state === "ready") {
            store.set({ busy: false, notice: { code: "EMAIL_ACTION_READY", tone: "success", via: result.via ?? null, action: result.action ?? payload?.action ?? null } });
            await fetchState({ fresh: true });
            return result;
          }
          const code = result?.code ?? body?.error?.code ?? "MAIL_ACTION_FAILED";
          await fetchState({ fresh: true });
          store.set({ busy: false, lastError: code, notice: { code, tone: "error" } });
          return result ?? { state: "error", code };
        } catch (error) {
          if (error?.name !== "AbortError") {
            const code = error?.code ?? "MAIL_ACTION_FAILED";
            store.set({ busy: false, lastError: code, notice: { code, tone: "error" } });
            return { state: "error", code };
          }
          return null;
        } finally {
          store.set({ busy: false });
        }
      })();
      actionInflight = run;
      try { return await run; } finally { actionInflight = null; }
    }

    function statusText() {
      if (store.status === "loading") return t("statusLoading");
      if (store.status === "error") return store.lastError ?? t("statusUnknown");
      const data = store.data;
      if (data?.runtime?.code === "VERSION_MISMATCH") return t("versionMismatch");
      const code = data?.next_action?.code;
      if (code === "INSTALL_APP") return t("nextInstallApp");
      if (code === "ONBOARD") return t("nextOnboard");
      if (code === "LOGIN") return t("nextLogin");
      if (code === "OPEN") return t("nextOpen");
      if (code === "RETRY") return t("nextRetry");
      if (code === "NODE_UNAVAILABLE") return t("nextNodeUnavailable");
      return t("statusUnknown");
    }

    function primaryText(code) {
      if (code === "OPEN") return t("openWorkbench");
      if (code === "ONBOARD") return t("nextOnboard");
      if (code === "LOGIN") return t("login");
      if (code === "INSTALL_APP") return t("download");
      if (code === "NODE_UNAVAILABLE" || code === "RETRY") return t("retry");
      return t("retry");
    }

    function hoverTooltipText(snapshot) {
      const data = snapshot.data;
      const countText = (count) => Number.isInteger(count) && count >= 0 ? count : "—";
      const entries = [
        ["notifyPriorityMail", data?.notifications?.priority_mail],
        ["notifyMail", data?.notifications?.mail],
        ["notifyDraft", data?.notifications?.draft],
        ["notifyApprovedDraft", data?.notifications?.approved_draft],
      ];
      if (Number.isInteger(data?.notifications?.action)) entries.push(["notifyAction", data.notifications.action]);
      const counts = entries.map(([label, count]) => t(label) + ": " + countText(count)).join("｜");
      const arrivalPrefix = snapshot.hasNewArrival ? t("notifyMail") + " ↑｜" : "";
      return arrivalPrefix + "Zy-Mail: " + appStateText(data?.native_app) + "｜" + counts;
    }

    function statusColor(snapshot) {
      if (snapshot.busy || snapshot.status === "loading") return "var(--dsh-text-tertiary, #8E8E93)";
      if (snapshot.status === "error") return "var(--dsh-text-error, #FF3B30)";
      const data = snapshot.data;
      if (!data) return "var(--dsh-text-tertiary, #8E8E93)";
      if (data.runtime?.state !== "ready") return "var(--dsh-text-warn, #FF9F0A)";
      if (data.native_app?.state === "running") return "var(--dsh-text-success, #34C759)";
      if (data.native_app?.installed === true) return "var(--dsh-text-brand, #007AFF)";
      return "var(--dsh-text-warn, #FF9F0A)";
    }

    async function sendPromptToComposer(promptText) {
      const actions = store.inputActions;
      let inserted = false;
      if (actions && typeof actions.captureInsertion === "function" && typeof actions.insertText === "function") {
        try {
          const span = actions.captureInsertion();
          if (span) inserted = Boolean(actions.insertText(promptText, span));
        } catch {
          inserted = false;
        }
      }
      if (inserted) {
        store.set({ promptFallbackText: null });
        if (!store.pinned) closePanel();
        return { success: true, method: "composer" };
      }
      try {
        if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(promptText);
          return { success: true, method: "clipboard" };
        }
      } catch {
        // Fall through to the manual copy box.
      }
      store.set({ promptFallbackText: promptText });
      return { success: false, method: "fallback_manual" };
    }

    function svgIcon(size, strokeWidth, ...paths) {
      return h("svg", { width: size, height: size, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": "true", style: { display: "block", flex: "0 0 auto" } },
        paths.map((path, index) => h("path", { key: index, d: path })),
      );
    }
    const mailGlyph = (size = 15) => svgIcon(size, 1.8, "M3 6h18v12H3z", "M3 7l9 6 9-6");
    const refreshGlyph = (size = 13) => svgIcon(size, 1.8, "M20 11a8 8 0 1 0-2.3 5.7", "M20 4v7h-7");
    const pinGlyph = (size = 13) => svgIcon(size, 1.8, "M9 4h6l-1 6 3 3H7l3-3z", "M12 13v7");
    const closeGlyph = (size = 14) => svgIcon(size, 1.9, "M6 6l12 12", "M18 6L6 18");
    const externalGlyph = (size = 13) => svgIcon(size, 1.8, "M14 4h6v6", "M20 4l-9 9", "M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5");
    const searchGlyph = (size = 13) => svgIcon(size, 1.8, "M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14z", "M16.5 16.5L21 21");
    const warningGlyph = (size = 13) => svgIcon(size, 1.8, "M12 3l9 17H3z", "M12 9v5", "M12 17h.01");
    const draftGlyph = (size = 12) => svgIcon(size, 1.8, "M5 4h10l4 4v12H5z", "M9 12h6", "M9 16h4");
    const actionGlyph = (size = 12) => svgIcon(size, 1.8, "M9 11l3 3 7-7", "M20 12v7a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h11");
    const sendGlyph = (size = 12) => svgIcon(size, 1.8, "M4 12l16-8-6 16-3-6z");
    const priorityGlyph = (size = 12) => svgIcon(size, 1.8, "M12 4l9 16H3z", "M12 10v4");

    function openWorkbenchDirect() {
      if (store.hasNewArrival || store.hasNewPriorityArrival) {
        store.set({ hasNewArrival: false, hasNewPriorityArrival: false });
      }
      if (!hasNativeApp(store.data)) {
        store.set({ open: true, showDetails: true });
        return;
      }
      return postAction({ action: "open" });
    }

    function MailFloat({ inputActions } = {}) {
      const snapshot = useStore();
      const floatRef = React.useRef(null);
      React.useEffect(() => {
        store.inputActions = inputActions ?? null;
        return () => {
          if (store.inputActions === inputActions) store.inputActions = null;
        };
      }, [inputActions]);
      React.useEffect(() => {
        if (floatRef.current) store.anchorEl = floatRef.current;
        return () => {
          if (store.anchorEl === floatRef.current) store.anchorEl = null;
        };
      }, []);
      React.useEffect(() => {
        const controller = new AbortController();
        let disposed = false;
        let timer = null;
        const schedule = () => {
          if (disposed) return;
          timer = setTimeout(async () => {
            if (disposed) return;
            if (typeof document === "undefined" || !document.hidden) {
              try { await fetchState({ signal: controller.signal }); } catch { /* handled inside fetchState */ }
            }
            schedule();
          }, 4_000);
          timer?.unref?.();
        };
        Promise.resolve(
          (typeof document === "undefined" || !document.hidden)
            ? fetchState({ signal: controller.signal })
            : null,
        ).catch(() => {}).finally(schedule);
        const onVisibility = () => { if (typeof document === "undefined" || !document.hidden) fetchState({ fresh: true }); };
        if (typeof document !== "undefined") document.addEventListener?.("visibilitychange", onVisibility);
        return () => {
          disposed = true;
          if (timer !== null) clearTimeout(timer);
          controller.abort();
          if (typeof document !== "undefined") document.removeEventListener?.("visibilitychange", onVisibility);
        };
      }, []);

      const notifications = notificationItems(snapshot.data);
      const hasPriorityBadge = notifications.some((item) => item.kind === "priority_mail");
      const priorityCount = notifications.find((item) => item.kind === "priority_mail")?.count ?? 0;
      // In the compact capsule a duplicate unread badge equal to the priority count adds noise.
      const capsuleNotifications = notifications.filter((item) => !(item.kind === "mail" && hasPriorityBadge && item.count === priorityCount));
      const notifySummary = notifications.map((item) => t(item.labelKey) + " " + item.count).join("；");
      const label = t("entry");
      const spokenStatus = statusText().replace(/[。.!！]+$/u, "");
      const ariaLabel = notifySummary === "" ? label + "：" + spokenStatus : label + "：" + spokenStatus + "；" + notifySummary;
      const tooltip = hoverTooltipText(snapshot);
      const dotColor = statusColor(snapshot);

      const handleMainClick = (event) => {
        if (snapshot.busy) return;
        if (event?.currentTarget) store.anchorEl = event.currentTarget;
        if (event?.metaKey || event?.ctrlKey) {
          event.preventDefault?.();
          event.stopPropagation?.();
          openWorkbenchDirect();
          return;
        }
        const nextOpen = !snapshot.open;
        store.set({
          open: nextOpen,
          hasNewArrival: nextOpen ? false : snapshot.hasNewArrival,
          hasNewPriorityArrival: nextOpen ? false : snapshot.hasNewPriorityArrival,
          anchorRect: nextOpen ? measureAnchorRect(event?.currentTarget ?? floatRef.current) : snapshot.anchorRect,
        });
      };

      const handleExternalClick = (event) => {
        event?.stopPropagation?.();
        event?.preventDefault?.();
        openWorkbenchDirect();
      };

      const showExternal = hasNativeApp(snapshot.data);

      return h("div", {
        ref: floatRef,
        "data-dsh-mail-float": "true",
        "data-new-arrival": snapshot.hasNewArrival ? "true" : undefined,
        "data-new-priority": snapshot.hasNewPriorityArrival ? "true" : undefined,
        role: "group",
        "aria-label": ariaLabel,
        title: tooltip,
        style: {
          position: "relative",
          display: "inline-flex",
          alignItems: "center",
          gap: 2,
          borderRadius: 10,
          border: "1px solid var(--dsh-border-subtle, rgba(0,0,0,0.09))",
          background: "var(--dsh-bg-capsule, rgba(255,255,255,0.7))",
          padding: 2,
          cursor: "pointer",
          userSelect: "none",
        },
      },
        h("button", {
          type: "button",
          "aria-label": label,
          "aria-haspopup": "dialog",
          "aria-controls": "dsh-mail-panel",
          "aria-expanded": Boolean(snapshot.open),
          disabled: Boolean(snapshot.busy),
          onClick: handleMainClick,
          style: {
            appearance: "none", border: "none", background: "transparent",
            display: "inline-flex", alignItems: "center", gap: 5,
            padding: "3px 7px", borderRadius: 8, cursor: "pointer",
            color: "var(--dsh-text-primary, inherit)", fontSize: 12.5, fontWeight: 550,
          },
        },
          mailGlyph(15),
          h("span", null, label),
          capsuleNotifications.length > 0
            ? h("span", { "aria-hidden": "true", style: { display: "inline-flex", alignItems: "center", gap: 3 } },
              capsuleNotifications.map((item) => h("span", {
                key: item.kind,
                title: t(item.labelKey) + " " + item.count,
                style: { display: "inline-flex", alignItems: "center", gap: 2, fontSize: 11, fontWeight: 600 },
              },
                item.kind === "priority_mail" ? priorityGlyph(11) : item.kind === "mail" ? mailGlyph(11)
                  : item.kind === "draft" ? draftGlyph(11) : item.kind === "approved_draft" ? sendGlyph(12) : actionGlyph(12),
                h("span", null, notificationCountText(item.count)),
              )))
            : null,
          h("span", {
            "aria-hidden": "true",
            style: { width: 6, height: 6, borderRadius: "50%", background: dotColor, display: "inline-block" },
          }),
        ),
        showExternal ? h("span", { style: { width: 1, height: 18, background: "var(--dsh-border-subtle, rgba(0,0,0,0.1))" } }) : null,
        showExternal ? h("button", {
          type: "button",
          "data-dsh-mail-external": "true",
          "aria-label": t("openWorkbench"),
          title: t("openWorkbench"),
          onClick: handleExternalClick,
          style: {
            appearance: "none", border: "none", background: "transparent",
            display: "inline-flex", alignItems: "center", justifyContent: "center",
            padding: "4px 5px", borderRadius: 7, cursor: "pointer", color: "inherit",
          },
        }, externalGlyph(13)) : null,
      );
    }

    function MailOverlay() {
      const snapshot = useStore();
      const panelRef = React.useRef(null);
      const [copied, setCopied] = React.useState("");

      React.useEffect(() => {
        if (typeof window === "undefined" || typeof window.addEventListener !== "function") return undefined;
        const onKeyDown = (event) => {
          if (!store.open) return;
          const tag = String(event.target?.tagName ?? "").toUpperCase();
          if (tag === "INPUT" || tag === "TEXTAREA") {
            if (event.key === "Escape") closePanel();
            return;
          }
          if (event.key === "Escape") { event.preventDefault?.(); closePanel(); }
          else if (event.key === "o" || event.key === "O") { event.preventDefault?.(); openWorkbenchDirect(); }
          else if (event.key === "l" || event.key === "L") { event.preventDefault?.(); postAction({ action: "login" }); }
          else if (event.key === "r" || event.key === "R") { event.preventDefault?.(); fetchState({ fresh: true }); }
        };
        window.addEventListener("keydown", onKeyDown);
        return () => window.removeEventListener("keydown", onKeyDown);
      }, []);

      React.useEffect(() => {
        const q = String(store.pickerQuery ?? "").trim();
        if (q === "") {
          if (store.searchResults !== null) store.set({ searchResults: null });
          if (store.searchLoading) store.set({ searchLoading: false });
          return undefined;
        }
        const timer = setTimeout(() => { searchMails(q); }, 240);
        timer?.unref?.();
        return () => clearTimeout(timer);
      }, [snapshot.pickerQuery]);

      if (!snapshot.open) return null;
      const data = snapshot.data;
      const action = data?.next_action ?? { code: "UNKNOWN" };
      const busy = Boolean(snapshot.busy);
      const app = data?.native_app ?? null;
      const installed = hasNativeApp(data);
      const workbenchReady = isWorkbenchReady(data);
      const notifications = notificationItems(data);
      const recentMails = Array.isArray(data?.recent_mails) ? data.recent_mails : [];
      const reviewDrafts = Array.isArray(data?.review_drafts) ? data.review_drafts : [];
      const q = String(snapshot.pickerQuery ?? "").trim();
      const searching = q !== "";
      const searchExact = searching && String(snapshot.searchExecutedQuery ?? "").toLowerCase() === q.toLowerCase();
      const mailsToShow = searchExact && Array.isArray(snapshot.searchResults) ? snapshot.searchResults : recentMails;
      const searchPending = searching && !searchExact && Boolean(snapshot.searchLoading);
      const downloadUrl = isDownloadUrl(data?.download_url) ? data.download_url : DOWNLOAD_URL;
      const guideUrl = typeof data?.guide_url === "string" && isGuideUrl(data.guide_url) ? data.guide_url : null;
      const notice = snapshot.notice;
      const isMissing = data !== null && data !== undefined && installed !== true;
      const detailsVisible = Boolean(snapshot.showDetails);
      const isPinned = Boolean(snapshot.pinned);
      const observedText = (() => {
        if (typeof data?.observed_at !== "string") return null;
        const when = Date.parse(data.observed_at);
        if (!Number.isFinite(when)) return null;
        try {
          const text = new Date(when).toLocaleTimeString(activeLocale() === "zh" ? "zh-CN" : "en-US", { hour: "2-digit", minute: "2-digit", hour12: false });
          return t("observedAt", { time: text });
        } catch {
          return null;
        }
      })();

      const primary = () => {
        if (busy) return;
        if (action.code === "INSTALL_APP") { openExternal(downloadUrl); return undefined; }
        if (action.code === "OPEN" || action.code === "ONBOARD") return postAction({ action: "open" });
        if (action.code === "LOGIN") return postAction({ action: "login" });
        return fetchState({ fresh: true });
      };

      const toggleDetails = () => store.set({ showDetails: !detailsVisible });

      const banner = (key, text, options = {}) => h("div", {
        key,
        "data-banner": key,
        role: options.tone === "error" ? "alert" : "status",
        style: {
          display: "flex", alignItems: "flex-start", gap: 6, padding: "7px 9px", borderRadius: 9,
          border: "1px solid var(--dsh-border-subtle, rgba(0,0,0,0.08))",
          background: options.tone === "error" ? "var(--dsh-badge-error-bg, rgba(255,69,58,0.12))"
            : options.tone === "success" ? "var(--dsh-badge-success-bg, rgba(48,209,88,0.12))"
              : "var(--dsh-bg-subtle, rgba(0,0,0,0.04))",
          fontSize: 12, lineHeight: 1.5,
        },
      },
        warningGlyph(13),
        h("span", { style: { flex: 1 } }, text),
        options.actionLabel ? h("button", {
          type: "button", onClick: options.onAction, disabled: busy,
          style: { appearance: "none", border: "1px solid var(--dsh-border-strong, rgba(0,0,0,0.16))", background: "transparent", borderRadius: 6, padding: "2px 6px", fontSize: 11.5, cursor: "pointer", color: "inherit" },
        }, options.actionLabel) : null,
      );

      const banners = [];
      if (data?.runtime?.code === "VERSION_MISMATCH") {
        banners.push(banner("version-mismatch", t("versionMismatch") + " · " + t("versionMismatchVersions", {
          running: data.runtime.running_version ?? "?", disk: data.runtime.disk_version ?? "?",
        })));
      }
      if (data?.agent?.config_issues?.includes("CONFIG_UNSUPPORTED_FIELDS")) {
        banners.push(banner("config", t("hostConfigUnsupported")));
      }
      if (data?.session?.state === "stale" || data?.session?.state === "login_required") {
        banners.push(banner("session", t("sessionStaleWarning"), {
          actionLabel: t("login"),
          onAction: () => postAction({ action: "login" }),
        }));
      }
      if (workbenchReady && data?.agent?.skill_effective === false) {
        banners.push(banner("skill-conflict", t("skillConflictWarning"), { actionLabel: t("btnVerifyCli"), onAction: () => sendPromptToComposer(t("promptVerifyCli")) }));
      }
      if (workbenchReady && data?.agent?.skill_effective === true && data?.agent?.skill_in_sync === false) {
        banners.push(banner("skill-outdated", t("skillOutdatedWarning")));
      }
      if (workbenchReady && (data?.agent?.cli?.host_path === "missing" || data?.agent?.cli?.host_path === "different_runtime")) {
        banners.push(banner("cli", t(data.agent.cli.host_path === "missing" ? "agentCliMissing" : "agentCliDifferent"), {
          actionLabel: t("btnVerifyCli"), onAction: () => sendPromptToComposer(t("promptVerifyCli")),
        }));
      }
      if (notice && notice.code !== "EMAIL_ACTION_READY") {
        banners.push(banner("notice-error", noticeText(notice), { tone: "error" }));
      } else if (snapshot.lastError) {
        banners.push(banner("last-error", errorText(snapshot.lastError), { tone: "error" }));
      }
      if (notice && notice.code === "EMAIL_ACTION_READY") {
        banners.push(banner("notice", noticeText(notice), { tone: "success" }));
      }

      const header = h("div", { style: { display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" } },
        h("div", { style: { display: "flex", alignItems: "center", gap: 6, minWidth: 0, flex: "1 1 auto" } },
          h("span", { style: { display: "inline-flex" } }, mailGlyph(14)),
          h("h2", { id: "dsh-mail-title", style: { margin: 0, fontSize: 14, fontWeight: 650 } }, t("panelTitle")),
          notifications.length > 0 ? h("div", { "aria-label": t("overview"), style: { display: "inline-flex", gap: 4, flexWrap: "wrap" } },
            notifications.map((item) => h("button", {
              type: "button",
              key: item.kind,
              "data-overview-pill": item.kind,
              title: t(item.labelKey) + " " + item.count,
              onClick: () => { if (installed) postAction({ action: "open" }); else store.set({ showDetails: true }); },
              style: {
                appearance: "none", border: "1px solid var(--dsh-border-subtle, rgba(0,0,0,0.1))",
                background: "var(--dsh-bg-subtle, rgba(0,0,0,0.04))", borderRadius: 999,
                padding: "1px 6px", fontSize: 11, cursor: "pointer", color: "inherit",
              },
            }, t(item.labelKey) + " " + notificationCountText(item.count))),
          ) : null,
        ),
        h("div", { style: { display: "inline-flex", gap: 2, flex: "0 0 auto" } },
          h("button", { type: "button", "data-panel-refresh": "true", "aria-label": t("refresh"), title: t("refresh"), disabled: busy, onClick: () => fetchState({ fresh: true }), style: { appearance: "none", border: "none", background: "transparent", padding: 5, borderRadius: 6, cursor: "pointer", color: "inherit" } }, refreshGlyph(13)),
          h("button", { type: "button", "data-panel-pin": "true", "aria-label": isPinned ? t("unpinPanel") : t("pinPanel"), title: isPinned ? t("unpinPanel") : t("pinPanel"), "aria-pressed": isPinned, onClick: () => store.set({ pinned: !isPinned }), style: { appearance: "none", border: "none", background: "transparent", padding: 5, borderRadius: 6, cursor: "pointer", color: "inherit" } }, pinGlyph(13)),
          h("button", { type: "button", "data-panel-close": "true", "aria-label": t("close"), title: t("close"), onClick: closePanel, style: { appearance: "none", border: "none", background: "transparent", padding: 5, borderRadius: 6, cursor: "pointer", color: "inherit" } }, closeGlyph(14)),
        ),
      );

      const installGuide = isMissing ? h("section", { "data-install-guide": "true", "aria-label": t("installGuideTitle"), style: { display: "flex", flexDirection: "column", gap: 6, padding: "10px 10px", borderRadius: 10, border: "1px solid var(--dsh-badge-warn-border, rgba(255,159,10,0.3))", background: "var(--dsh-badge-warn-bg, rgba(255,159,10,0.1))" } },
        h("strong", { style: { fontSize: 12.5 } }, t("installGuideTitle")),
        h("p", { style: { margin: 0, fontSize: 12, lineHeight: 1.55 } }, t("installGuideBody")),
        !app?.platform_supported ? h("p", { style: { margin: 0, fontSize: 11.5 } }, t("installGuidePlatform")) : null,
        h("ol", { style: { margin: 0, paddingLeft: 18, fontSize: 11.5, lineHeight: 1.6 } },
          h("li", null, t("installGuideStep1")),
          h("li", null, t("installGuideStep2")),
          h("li", null, t("installGuideStep3")),
        ),
        h("div", { style: { display: "flex", gap: 8, flexWrap: "wrap" } },
          h("a", {
            href: downloadUrl, target: "_blank", rel: "noopener noreferrer", "data-download-link": "true",
            onClick: (event) => { event?.preventDefault?.(); openExternal(downloadUrl); },
            style: { fontSize: 12, fontWeight: 600 },
          }, t("download")),
          guideUrl ? h("a", {
            href: guideUrl, target: "_blank", rel: "noopener noreferrer", "data-guide-link": "true",
            onClick: (event) => { event?.preventDefault?.(); openExternal(guideUrl); },
            style: { fontSize: 12 },
          }, t("guide")) : null,
        ),
      ) : null;

      const searchBar = h("div", { style: { display: "flex", gap: 4 } },
        h("input", {
          type: "search",
          "data-dsh-mail-search": "true",
          placeholder: t("searchPlaceholder"),
          "aria-label": t("searchPlaceholder"),
          value: snapshot.pickerQuery ?? "",
          onChange: (event) => {
            const value = String(event?.target?.value ?? "");
            store.set({ pickerQuery: value });
            if (value.trim() === "") store.set({ searchResults: null, searchLoading: false, searchExecutedQuery: "" });
          },
          onKeyDown: (event) => { if (event.key === "Enter") { event.preventDefault?.(); searchMails(store.pickerQuery); } },
          style: {
            flex: "1 1 auto", minWidth: 0, fontSize: 12.5, padding: "6px 8px", borderRadius: 8,
            border: "1px solid var(--dsh-border-subtle, rgba(0,0,0,0.12))",
            background: "var(--dsh-bg-input, rgba(0,0,0,0.04))", color: "inherit",
          },
        }),
        searching ? h("button", {
          type: "button", "data-search-clear": "true", onClick: () => store.set({ pickerQuery: "", searchResults: null, searchLoading: false, searchExecutedQuery: "" }),
          style: { appearance: "none", border: "1px solid var(--dsh-border-subtle, rgba(0,0,0,0.12))", borderRadius: 8, background: "transparent", padding: "0 7px", fontSize: 11.5, cursor: "pointer", color: "inherit" },
        }, t("searchClear")) : null,
      );

      const mailList = h("section", { "data-mails-section": "true" },
        h("div", { style: { display: "flex", alignItems: "center", gap: 6, marginBottom: 4 } },
          h("span", { style: { fontSize: 11.5, fontWeight: 600, letterSpacing: "0.02em" } }, searching ? t("searchResultsTitle") : t("searchRecent")),
          searchPending ? h("span", { style: { fontSize: 11 } }, t("searchLoading")) : null,
        ),
        mailsToShow.length === 0 ? h("p", { style: { margin: "2px 0", fontSize: 12 } }, searchPending ? t("searchLoading") : (searching ? t("searchNoResults") : t("mailsEmpty"))) : null,
        mailsToShow.map((mail) => {
          const unread = mail?.unread === true;
          const pending = Number.isInteger(mail?.pending_actions) ? mail.pending_actions : 0;
          return h("button", {
            type: "button",
            key: String(mail.id),
            "data-mail-row": String(mail.id),
            "data-mail-open": String(mail.id),
            "data-mail-unread": unread ? "true" : undefined,
            title: t("mailOpenHint"),
            disabled: busy,
            onClick: () => postAction({ action: "open_mail", message_id: String(mail.id) }),
            style: {
              display: "flex", alignItems: "center", gap: 6, width: "100%", textAlign: "left",
              appearance: "none", border: "1px solid var(--dsh-border-hairline, rgba(0,0,0,0.06))",
              borderRadius: 8, marginBottom: 3, padding: "5px 7px", background: "transparent", color: "inherit", cursor: "pointer",
              fontWeight: unread ? 600 : 400, fontSize: 12,
            },
          },
            h("span", { "aria-hidden": "true", style: { width: 6, height: 6, borderRadius: "50%", background: unread ? "var(--dsh-text-brand, #007AFF)" : "transparent", flex: "0 0 auto" } }),
            h("span", { style: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", flex: "1 1 auto" } }, mail?.subject ?? t("noSubject")),
            h("span", { style: { fontSize: 11, opacity: 0.65, flex: "0 0 auto" } }, mail?.sender ?? ""),
            mail?.level === "P0" || mail?.level === "P1" ? h("span", { "data-mail-level": mail.level, style: { fontSize: 10.5, fontWeight: 700 } }, mail.level) : null,
            pending > 0 ? h("span", { "data-mail-pending": String(pending), title: t("pendingActionsLabel"), style: { fontSize: 10.5 } }, "⚑" + pending) : null,
          );
        }),
      );

      const draftSection = reviewDrafts.length > 0 ? h("section", { "data-review-drafts": "true" },
        h("div", { style: { display: "flex", alignItems: "center", gap: 6, marginBottom: 4 } },
          draftGlyph(12),
          h("span", { style: { fontSize: 11.5, fontWeight: 600 } }, t("reviewDraftsTitle")),
          h("span", { style: { fontSize: 11, opacity: 0.7 } }, t("reviewDraftHint")),
        ),
        reviewDrafts.map((draft) => h("div", {
          key: draft.draft_id,
          "data-review-draft": draft.draft_id,
          style: { display: "flex", alignItems: "center", gap: 6, padding: "4px 0" },
        },
          h("span", { style: { flex: "1 1 auto", fontSize: 12, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, draft.subject ?? t("noSubject")),
          draft.to ? h("span", { style: { fontSize: 11, opacity: 0.65 } }, draft.to) : null,
          h("button", {
            type: "button", "data-review-draft-approve": draft.draft_id, disabled: busy,
            onClick: () => postAction({ action: "review_draft", draft_id: draft.draft_id }),
            style: { appearance: "none", border: "1px solid var(--dsh-border-strong, rgba(0,0,0,0.16))", borderRadius: 7, padding: "2px 7px", fontSize: 11.5, cursor: "pointer", color: "inherit", background: "transparent" },
          }, t("reviewDraftButton")),
        )),
      ) : null;

      const agentActions = workbenchReady ? h("section", { "data-agent-actions": "true" },
        h("div", { style: { fontSize: 11.5, fontWeight: 600, marginBottom: 4 } }, t("agentActionsTitle")),
        h("div", { style: { display: "flex", gap: 4, flexWrap: "wrap" } },
          [["brief", "promptBrief", "promptBriefRequest"], ["actions", "promptActions", "promptActionsRequest"], ["draft", "promptDraft", "promptDraftRequest"]].map(([id, labelKey, requestKey]) => h("button", {
            key: id, type: "button", "data-agent-prompt": id, disabled: busy,
            onClick: () => sendPromptToComposer(t(requestKey)),
            style: { appearance: "none", border: "1px solid var(--dsh-border-subtle, rgba(0,0,0,0.12))", background: "var(--dsh-bg-subtle, rgba(0,0,0,0.04))", borderRadius: 7, padding: "3px 8px", fontSize: 11.5, cursor: "pointer", color: "inherit" },
          }, t(labelKey))),
        ),
      ) : null;

      const fallbackBox = snapshot.promptFallbackText ? h("div", { "data-prompt-fallback": "true" },
        h("div", { style: { fontSize: 11.5, marginBottom: 4 } }, t("promptFallbackLabel")),
        h("textarea", { readOnly: true, value: snapshot.promptFallbackText, style: { width: "100%", minHeight: 64, fontSize: 11.5, borderRadius: 8, border: "1px solid var(--dsh-border-subtle, rgba(0,0,0,0.12))", padding: 6, background: "transparent", color: "inherit" } }),
        h("div", { style: { display: "flex", gap: 6, marginTop: 4, alignItems: "center" } },
          h("button", { type: "button", onClick: async () => { try { await navigator.clipboard.writeText(snapshot.promptFallbackText); setCopied(t("copied")); } catch { setCopied(t("copyFailed")); } }, style: { appearance: "none", border: "1px solid var(--dsh-border-strong, rgba(0,0,0,0.16))", borderRadius: 7, padding: "2px 7px", fontSize: 11.5, cursor: "pointer", color: "inherit", background: "transparent" } }, copied || t("copied") === "" ? copied : t("copied")),
          h("button", { type: "button", onClick: () => store.set({ promptFallbackText: null }), style: { appearance: "none", border: "none", background: "transparent", fontSize: 11.5, cursor: "pointer", color: "inherit" } }, t("close")),
        ),
      ) : null;

      const actionBar = h("div", { style: { display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" } },
        h("button", {
          type: "button", "data-dsh-btn": "primary", disabled: busy, onClick: primary,
          style: { appearance: "none", border: "none", borderRadius: 8, padding: "6px 11px", fontSize: 12, fontWeight: 600, cursor: busy ? "default" : "pointer", background: "var(--dsh-btn-primary-bg, #007AFF)", color: "#fff" },
        }, busy ? t("loading") : primaryText(action.code)),
        installed && action.code !== "OPEN" ? h("button", {
          type: "button", "data-open-workbench": "true", disabled: busy, onClick: () => postAction({ action: "open" }),
          style: { appearance: "none", border: "1px solid var(--dsh-border-strong, rgba(0,0,0,0.16))", borderRadius: 8, padding: "6px 10px", fontSize: 12, cursor: "pointer", color: "inherit", background: "transparent" },
        }, t("openWorkbench")) : null,
        action.code === "LOGIN" ? h("span", { style: { fontSize: 11.5, opacity: 0.7 } }, t("loginHint")) : null,
      );

      const details = detailsVisible ? h("div", { "data-panel-details": "true", style: { fontSize: 11.5, display: "flex", flexDirection: "column", gap: 3 } },
        h("div", null, t("runtime") + ": " + (data?.runtime?.state ?? "unknown")),
        h("div", null, t("configuration") + ": " + (data?.configuration?.state ?? "unknown")),
        h("div", null, t("session") + ": " + (data?.session?.state ?? "unknown")),
        h("div", null, t("appLabel") + ": " + appStateText(app)),
        data?.runtime?.version ? h("div", null, "version: " + data.runtime.version) : null,
        observedText ? h("div", null, observedText) : null,
        action.code ? h("div", null, "next_action: " + action.code) : null,
      ) : null;

      const footer = h("div", { style: { display: "flex", flexDirection: "column", gap: 5 } },
        actionBar,
        h("div", { style: { display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", fontSize: 11.5 } },
          h("button", { type: "button", "data-details-toggle": "true", onClick: toggleDetails, style: { appearance: "none", border: "none", background: "transparent", padding: 0, fontSize: 11.5, cursor: "pointer", textDecoration: "underline", color: "inherit" } }, detailsVisible ? t("detailsHide") : t("detailsShow")),
          !isMissing && guideUrl ? h("a", { href: guideUrl, target: "_blank", rel: "noopener noreferrer", "data-guide-link": "true", onClick: (event) => { event?.preventDefault?.(); openExternal(guideUrl); }, style: { fontSize: 11.5 } }, t("guide")) : null,
          isMissing ? h("a", { href: downloadUrl, target: "_blank", rel: "noopener noreferrer", "data-download-link": "true", onClick: (event) => { event?.preventDefault?.(); openExternal(downloadUrl); }, style: { fontSize: 11.5 } }, t("download")) : null,
        ),
        details,
      );

      return h("div", {
        style: {
          position: "fixed", inset: 0, zIndex: 80, display: "flex", alignItems: "flex-end", justifyContent: "flex-start",
          pointerEvents: isPinned ? "none" : "auto",
          padding: snapshot.anchorRect ? "0 0 " + snapshot.anchorRect.bottom + "px " + snapshot.anchorRect.left + "px" : "16px",
        },
        onMouseDown: (event) => { if (!isPinned && event.target === event.currentTarget) closePanel(); },
      },
        h("div", {
          ref: panelRef,
          id: "dsh-mail-panel",
          role: "dialog",
          tabIndex: -1,
          "aria-modal": isPinned ? "false" : "true",
          "aria-labelledby": "dsh-mail-title",
          "aria-busy": busy,
          "data-dsh-theme": "auto",
          "data-panel": "true",
          onMouseDown: (event) => event.stopPropagation(),
          style: {
            width: "min(420px, calc(100vw - 24px))",
            maxHeight: snapshot.anchorRect ? snapshot.anchorRect.maxHeight + "px" : "min(680px, calc(100vh - 32px))",
            pointerEvents: "auto",
            overflowY: "auto",
            display: "flex", flexDirection: "column", gap: 8,
            padding: 10, borderRadius: 14,
            border: "1px solid var(--dsh-border-subtle, rgba(0,0,0,0.1))",
            background: "var(--dsh-bg-panel-solid, #fff)",
            color: "var(--dsh-text-primary, #1C1C1E)",
            boxShadow: "var(--dsh-shadow-panel, 0 18px 48px rgba(0,0,0,0.18))",
          },
        },
          header,
          banners,
          installGuide,
          searchBar,
          mailList,
          draftSection,
          agentActions,
          fallbackBox,
          footer,
        ),
      );
    }

    const STYLE_TEXT = [
      "#dsh-mail-panel[data-panel='true'] { color-scheme: light; }",
      "#dsh-mail-panel[data-dsh-theme='dark'], :root[data-theme='dark'] #dsh-mail-panel, html[data-theme='dark'] #dsh-mail-panel, body[data-theme='dark'] #dsh-mail-panel, body.dark #dsh-mail-panel { color-scheme: dark; --dsh-text-primary: #F5F5F7; --dsh-text-secondary: rgba(235,235,245,0.72); --dsh-text-tertiary: rgba(235,235,245,0.56); --dsh-text-error: #FF7A70; --dsh-text-warn: #FFC247; --dsh-text-success: #5CE082; --dsh-text-brand: #64AEFF; --dsh-bg-panel-solid: #1C1D22; --dsh-bg-subtle: rgba(255,255,255,0.065); --dsh-bg-input: rgba(0,0,0,0.24); --dsh-bg-hover: rgba(255,255,255,0.105); --dsh-border-subtle: rgba(255,255,255,0.085); --dsh-border-strong: rgba(255,255,255,0.16); --dsh-border-hairline: rgba(255,255,255,0.065); --dsh-btn-primary-bg: #0A6CD8; --dsh-badge-error-bg: rgba(255,69,58,0.14); --dsh-badge-warn-bg: rgba(255,159,10,0.14); --dsh-badge-success-bg: rgba(48,209,88,0.14); }",
      "#dsh-mail-panel[data-dsh-theme='light'] { --dsh-text-primary: #1C1C1E; --dsh-text-secondary: rgba(60,60,67,0.72); --dsh-text-tertiary: rgba(60,60,67,0.56); --dsh-text-error: #D70015; --dsh-text-warn: #B25000; --dsh-text-success: #248A3D; --dsh-text-brand: #007AFF; --dsh-bg-panel-solid: #FFFFFF; --dsh-bg-subtle: rgba(0,0,0,0.04); --dsh-bg-input: rgba(0,0,0,0.04); --dsh-bg-hover: rgba(0,0,0,0.05); --dsh-border-subtle: rgba(0,0,0,0.09); --dsh-border-strong: rgba(0,0,0,0.16); --dsh-border-hairline: rgba(0,0,0,0.06); --dsh-btn-primary-bg: #007AFF; --dsh-badge-error-bg: rgba(255,69,58,0.10); --dsh-badge-warn-bg: rgba(255,159,10,0.10); --dsh-badge-success-bg: rgba(48,209,88,0.10); }",
      "#dsh-mail-panel a { color: var(--dsh-text-brand, #007AFF); }",
      "#dsh-mail-panel button:focus-visible, #dsh-mail-panel input:focus-visible, #dsh-mail-panel a:focus-visible { outline: 2px solid var(--dsh-text-brand, #007AFF); outline-offset: 1px; }",
      "#dsh-mail-panel [data-mail-row]:hover { background: var(--dsh-bg-hover, rgba(0,0,0,0.05)); }",
      "[data-dsh-mail-float='true']:hover { background: var(--dsh-bg-hover, rgba(0,0,0,0.06)); }",
      "[data-dsh-mail-float='true'][data-new-arrival='true'] { box-shadow: 0 0 0 2px var(--dsh-badge-brand-border, rgba(10,132,255,0.3)); }",
      "@media (prefers-reduced-motion: reduce) { #dsh-mail-panel *, [data-dsh-mail-float] * { transition: none !important; animation: none !important; } }",
      "[data-plugin-detail='dsh-mail'] [data-plugin-row='include:dsh-mail'] code ~ code, [data-plugin-detail='dsh-mail'] [data-plugin-row='dsh-mail'] code ~ code, [data-plugin-detail='dsh-coremail'] [data-plugin-row='include:dsh-mail'] code ~ code, [data-plugin-detail='dsh-coremail'] [data-plugin-row='dsh-mail'] code ~ code { display: none; }",
    ].join("\n");

    function resetStoreState() {
      stateInflight = null;
      stateInflightFresh = false;
      actionInflight = null;
      Object.assign(store, {
        data: null, lastDataSignature: null, status: "loading", open: false, busy: false,
        refreshing: false, pinned: false, notice: null, lastError: null, inputActions: null,
        anchorEl: null, anchorRect: null, pickerQuery: "", searchResults: null, searchLoading: false,
        searchExecutedQuery: "", showDetails: false, promptFallbackText: null, lastMailCount: null,
        lastPriorityCount: null, lastSeenMailIds: null, hasNewArrival: false, hasNewPriorityArrival: false,
      });
    }

    const client = {
      name: "dsh-mail",
      inject: ["slots", "locale"],
      apply(ctx) {
        localeService = ctx.locale ?? null;
        if (typeof document !== "undefined" && document.head && typeof ctx.effect === "function") {
          ctx.effect(() => {
            const style = document.createElement("style");
            style.textContent = STYLE_TEXT;
            style.setAttribute("data-dsh-mail-style", "true");
            document.head.appendChild(style);
            return () => style.remove();
          });
        }
        if (typeof ctx.effect === "function" && typeof ctx.locale?.subscribe === "function") {
          ctx.effect(() => ctx.locale.subscribe(() => store.set({})));
        }
        ctx.slots.inject("conversation.input.left", () => {
          return ctx.slots.register({
            name: "conversation.input.left",
            id: ENTRY_ID,
            order: 25,
            label: () => t("entry"),
          }, MailFloat);
        });
        ctx.slots.inject("shell.overlay", () => {
          return ctx.slots.register({
            name: "shell.overlay",
            id: OVERLAY_ID,
            order: 80,
          }, MailOverlay);
        });
      },
      __test: {
        store,
        resetStore: resetStoreState,
        fetchState,
        searchMails,
        postAction,
        MailFloat,
        MailOverlay,
        notificationItems,
        notificationCountText,
        t,
        MESSAGES,
        errorText,
        noticeText,
        statusText,
        primaryText,
        hoverTooltipText,
        measureAnchorRect,
        appStateText,
        updateMailArrival,
        isLoopbackUrl,
        isGuideUrl,
        isDownloadUrl,
        isDeepLinkUrl,
        isPositiveId,
        isDraftId,
        buildViewDeepLink,
        mailDeepLinkFor,
        draftDeepLinkFor,
        sendPromptToComposer,
        openExternal,
        closePanel,
        clearNotice,
        hasNativeApp,
        isWorkbenchReady,
      },
    };
    return client;
  },
});
