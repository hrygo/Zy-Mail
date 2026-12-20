/**
 * dsh-mail — the floating mail entry and the setup panel.
 *
 * A standalone Client module: it registers two entries in the frame-wide
 * overlay slot, talks only to the Host's `/api/dsh-mail/*` routes, and never
 * reads mail, credentials or another plugin's DOM. All UI text is resolved
 * through the Client locale service, with a local zh/en fallback so the entry
 * is usable before a locale bundle is installed.
 */
window.__ModuleLoader__.load({
  id: "dsh-coremail",
  factory(require) {
    const React = require("react");
    const h = React.createElement;

    const API = "/api/dsh-mail/email";
    const ENTRY_ID = "dsh-mail";
    const OVERLAY_ID = "dsh-mail-setup";
    // Ceiling for the floating panel when the window is tall enough; the real
    // limit is the free space above the composer, so the default panel fits its
    // content instead of opening with a scrollbar.
    const PANEL_MAX_HEIGHT = 680;

    const MESSAGES = {
      zh: {
        entry: "邮件",
        panelTitle: "邮件工作台",
        panelEyebrow: "Zy-Mail 本地工作台",
        notifications: "通知",
        notifyMail: "未读邮件",
        notifyPriorityMail: "待处理高优",
        notifyAction: "待办",
        notifyDraft: "待审批草稿",
        notifyApprovedDraft: "已批准待发草稿",
        stepRuntime: "运行时",
        stepOnboard: "配置",
        stepLogin: "登录",
        stepWebui: "服务",
        stepCompleted: "已就绪",
        stepCurrent: "进行中",
        stepPending: "待完成",
        readyServiceRunning: "Zy-Mail 邮件工作台已就绪",
        serviceUrl: "本地服务地址",
        terminalTip: "请在终端中执行该命令，执行完毕后点击下方「刷新」即可。",
        overview: "今日概览",
        statusSection: "服务状态",
        close: "关闭",
        refresh: "刷新",
        retry: "重新检查",
        copy: "复制命令",
        copied: "已复制",
        copyFailed: "复制失败，请手动选择命令",
        open: "打开邮件",
        setup: "准备并启动",
        setupRunning: "正在准备并启动…",
        onboard: "配置 Zy-Mail",
        login: "登录 Zy-Mail",
        copyOnboard: "复制配置命令",
        copyLogin: "复制登录命令",
        guide: "产品与安装说明",
        commandLabel: "终端命令",
        diagnosticsLabel: "诊断兜底（终端命令）",
        identityName: "用户姓名（一般是中文）",
        identityEmail: "工作邮箱",
        identitySave: "保存并继续",
        identitySaved: "身份信息已保存。",
        browserLogin: "在原生 App 中登录",
        browserLoginOpening: "正在唤起 Zy-Mail 原生 App…",
        browserLoginRunning: "正在等待 Zy-Mail 原生 App 完成登录…",
        browserLoginHint: "将在 Zy-Mail 原生 App 的登录窗口中完成登录。密码与 2FA 只在原生 App 内输入；完成后面板会自动继续。",
        loginCompleted: "登录已完成，远端会话已恢复。",
        nodeUnavailable: "当前 DSH 未提供可用的 Node 运行时，请升级 DSH 后重试。",
        statusUnknown: "状态未知",
        statusLoading: "正在检查…",
        runtime: "运行时",
        configuration: "配置",
        session: "登录",
        webui: "原生 App",
        nextSetup: "点击下方按钮唤起 Zy-Mail 原生 App；若未安装，请先下载安装。",
        nextOnboard: "填写姓名与工作邮箱即可完成首配；密码不会进入面板。",
        nextLogin: "点击下方按钮，在 Zy-Mail 原生 App 中完成登录；面板不会接收凭据。",
        nextNodeUnavailable: "当前 DSH 未提供可用的 Node 运行时，请升级 DSH 或联系管理员注入 nodePath。",
        nextOpen: "Zy-Mail 原生 App 已就绪，可以打开。",
        nextMigration: "目标版本已暂存。请将以下交接文件交给 Agent，按原作业的迁移指南核验备份和目标运行时。",
        nextMigrationUnverified: "当前无法核验原迁移交接。请回到发起升级的入口查看原作业。",
        nextRetry: "当前状态需要重新检查；不会自动执行安装。",
        versionMismatch: "邮件插件与 Zy-Mail 版本不一致",
        versionMismatchVersions: "运行中插件 {running} · 磁盘 Zy-Mail {disk}",
        versionMismatchUpgrade: "确认「准备并启动」后，安装器将验证并升级本机 Zy-Mail。",
        versionMismatchDetail: "「刷新 / 重新检查」只会重新检测，不会重载 DSH 进程里已加载的插件。",
        versionMismatchReload: "可先在 DSH「插件」页把 dsh-mail 关闭再启用（无需退出 DSH）；仍不一致时，完全退出并重新打开 DSH，或按标准升级流程安装匹配版本。",
        busy: "正在执行，请稍候…",
        popupBlocked: "新窗口未能打开，请点击下面的链接。",
        errorPrefix: "邮件操作失败",
        runtimeInvalid: "Zy-Mail runtime 不可用；请先修复运行时。",
        confirmHint: "仅唤起已安装的 Zy-Mail 原生 App，不会安装服务、登录或修改数据。",
        pinPanel: "保持展开",
        unpinPanel: "取消固定",
        promptFocusBrief: "今日聚焦简报",
        promptFocusBriefDesc: "提炼核心议题与优先待办",
        promptDeepAnalysis: "深度研判邮件",
        promptDeepAnalysisDesc: "读线程+上下文+给建议",
        promptAuditTodos: "逾期与待办审计",
        promptAuditTodosDesc: "按截止日排优先级并说明截断",
        promptKnowledgeSearch: "检索邮件知识库",
        promptKnowledgeSearchDesc: "查项目结论与历史脉络",
        promptDraftReply: "起草回复 / 写新草稿",
        promptDraftReplyDesc: "拟定草稿并调用原生 App 预览审批",
        promptBriefRequest: "请按 zy-mail Skill 的 query 路由，整理「{timeText} · {filterText}」范围内的本地来信，提炼核心议题、结论及优先待办。日期按北京时间。",
        promptAnalyzeRequest: "请按 zy-mail Skill 的 query 路由，只读研判 {target} 所指的邮件及会话，概括要点、影响和下一步。",
        promptAuditTodosRequest: "请按 zy-mail Skill 的 query 路由，按截止时间列出本地全部未完成邮件待办，标明逾期与高优项并说明覆盖范围。",
        promptKnowledgeRequest: "请按 zy-mail Skill 的 knowledge-capture 路由，只读检索与 {target} 相关的本地知识和邮件脉络，给出最新结论与来源。",
        promptDraftPreviewRequest: "请按 zy-mail Skill 的 send-and-reply 路由，为 {target} 起草回复并提供原生 App 审批预览。",
        promptDraftOnlyRequest: "请按 zy-mail Skill 的 send-and-reply 路由，为 {target} 仅保存本地回复草稿，提供草稿 ID 和摘要。",
        promptMailSender: "发件人 {sender}",
        promptAnalysisKeyword: "【项目、主题或发件人】",
        promptMailKeyword: "【邮件主题或发件人】",
        scopePillsLabel: "范围筛选",
        scopeToday: "今日",
        scope3Days: "近 3 天",
        scopeWeek: "本周",
        scopeUnread: "全部未读",
        filterP0P1: "P0+P1 高优",
        filterP0Only: "P0 主送",
        filterAttachments: "含附件邮件",
        localWorkspaceReady: "本地邮件工作台已就绪",
        sessionNormal: "远端会话：正常",
        sessionStaleWarning: "远端会话已过期，本地历史仍可查看。点击右侧按钮可在 Zy-Mail 原生 App 中重新登录",
        agentCliMissing: "Agent 命令环境尚未核验：宿主 PATH 未找到 zy-mail。请在 Agent 的命令环境配置 PATH，并确认使用所选运行时。",
        agentCliDifferent: "Agent 命令环境尚未核验：宿主 PATH 指向另一套 Zy-Mail。请在 Agent 的命令环境核对并调整 PATH。",
        agentCliUnverified: "Agent 命令环境尚未核验：请在该环境确认 zy-mail 可运行且指向所选运行时。",
        btnVerifyCli: "让 Agent 核验",
        promptVerifyCli: "请先调用 zymail_status，再按 zy-mail Skill 的 install-and-recovery 路由核验当前 Agent 实际使用的 CLI 与 Skill，报告未就绪项。",
        skillConflictWarning: "当前生效的 zy-mail Skill 与 CLI 入口冲突（可能被旧副本遮蔽），请检查或移除冲突副本。",
        skillOutdatedWarning: "当前生效的 zy-mail Skill 与运行时发行包的文件不一致，请检查说明、参考文件和资产。",
        hostConfigUnsupported: "宿主配置含不支持的设置；请检查插件配置。这些设置不会限制 CLI 写入。",
        promptDraftInline: "请按 zy-mail Skill 的 query 路由读取 {target} 的邮件上下文，只在对话中起草回复正文供我审阅。",
        approvedRelayTitle: "份草稿已批准，等待投递",
        approvedRelayGuide: "请回到发起草稿预览的会话继续投递。",
        btnViewDrafts: "查看草稿",
        awaitingApprovalTitle: "份草稿等待你在原生 App 中审批",
        btnGoDrafts: "前往草稿箱审批",
        btnExplainDiff: "让 Agent 解读改动",
        promptExplainDiff: "请按 zy-mail Skill 的 send-and-reply 路由，只读解读待审批草稿与原邮件的主要改动。目标不明确时请先向我确认。",
        dockTitle: "打开 Zy-Mail 原生 App",
        dockToday: "今日",
        dockCompose: "写信",
        dockDrafts: "草稿",
        dockActions: "待办",
        dockKnowledge: "知识",
        copiedManual: "已生成指令，请按 ⌘C 复制：",
        externalDirect: "直达原生 App",
        hoverDirectTip: "⌘+点击打开原生 App",
        newMailArrival: "收到新邮件",
        shortcutsHint: "Agent 快捷指令",
        pickerTitleAnalyze: "选择要深度研判的邮件",
        pickerTitleDraft: "选择要起草回复的邮件",
        pickerBack: "返回",
        pickerUseTemplate: "直接填入通用模板",
        pickerFilterPlaceholder: "搜索邮件主题、发件人或正文关键词（回车交由 Agent 检索）…",
        pickerEmpty: "未找到匹配邮件，按回车或点击上方按钮交由 Agent 全库检索",
        pickerDraftOnly: "仅拟稿",
        pickerDraftOnlyTip: "仅创建本地草稿，不发起原生 App 预览审批",
        pickerDraftInline: "对话内",
        pickerDraftInlineTip: "在对话中直接起草回复正文供审阅复制",
        pickerTitleKnowledge: "检索邮件知识库与脉络",
        pickerKnowledgePlaceholder: "输入项目、议题或发件人关键词（回车直接检索）…",
        pickerCustomAnalyze: "直接研判「{query}」相关邮件",
        pickerCustomDraft: "针对「{query}」起草邮件",
        pickerCustomKnowledge: "检索「{query}」相关知识与脉络",
        openMailInWebui: "在原生 App 中打开此邮件",
        focusMailsTitle: "待处理焦点邮件",
        focusMailsAll: "展开",
        focusMailsCollapse: "收起",
        focusActionAnalyze: "研判",
        focusActionDraft: "拟稿",
        searchReturnShortcuts: "返回快捷指令",
        searchReturnShortcutsHint: "按 Esc 或点击返回快捷指令",
        tabSearchAndFocus: "搜索与焦点",
        tabQuickActions: "快捷指令",
        toggleScopeFilters: "展开或收起范围筛选",
        errorOfflineBundleMissing: "插件内的离线运行时包缺失，请重新安装插件后重试。",
        errorOfflineBundleInvalid: "插件内的离线运行时包校验失败，请重新安装插件。",
        errorOfflineVersionMismatch: "离线运行时与插件版本不一致，请更新插件。",
        errorPayloadFailed: "运行时准备失败，可展开下方诊断兜底查看命令或重试。",
        errorRuntimeInvalid: "运行时不可用，请先修复 Zy-Mail 运行时或升级 DSH。",
        errorSetupBusy: "另有邮件设置正在进行，请稍后重试。",
        errorIdentityAlreadyConfigured: "Zy-Mail 已有身份配置，请刷新面板后继续。",
        errorUpgradeRequired: "请先通过 Zy-Mail 标准升级流程对齐版本，再准备邮件工作台。",
        errorProfileUnavailable: "组织运行配置缺失或无效，请使用组织提供的 Zy-Mail 安装包。",
        errorBrowserInstallFailed: "认证组件下载未完成，请检查网络后重试。",
        errorLoginFailed: "登录未在 Zy-Mail 原生 App 中完成，请重试。",
        errorSetupStateUnknown: "暂时无法读取配置或登录状态，请刷新后重试。",
      nextInstallApp: "未检测到 Zy-Mail 原生 App：请下载安装，再回来刷新。",
      downloadApp: "下载 Zy-Mail 原生 App",
      loginHandoff: "已在 Zy-Mail 原生 App 中打开登录窗口，完成登录后本面板会自动继续。",
      errorAppNotInstalled: "未检测到 Zy-Mail 原生 App；请下载并安装后重试。",
      errorDeepLinkOpenFailed: "无法唤起 Zy-Mail 原生 App；请确认已安装后重试。",
      errorDeepLinkUnavailable: "当前环境无法打开 Zy-Mail 原生 App 的链接。",
      errorViewInvalid: "目标视图无效。",
      errorMessageIdInvalid: "邮件 ID 无效。",
      errorDraftIdInvalid: "草稿 ID 无效。",
      errorActionInvalid: "不支持的邮件操作。",
      },
      en: {
        entry: "Mail",
        panelTitle: "Mail Workspace",
        panelEyebrow: "Zy-Mail local workspace",
        notifications: "Notifications",
        notifyMail: "Unread mail",
        notifyPriorityMail: "Pending priority",
        notifyAction: "To-dos",
        notifyDraft: "Pending approval drafts",
        notifyApprovedDraft: "Approved drafts",
        stepRuntime: "Runtime",
        stepOnboard: "Config",
        stepLogin: "Login",
        stepWebui: "Service",
        stepCompleted: "Ready",
        stepCurrent: "Current",
        stepPending: "Pending",
        readyServiceRunning: "Zy-Mail local workspace is ready",
        serviceUrl: "Local URL",
        terminalTip: "Run the command in your terminal, then click Refresh below.",
        overview: "Today's Overview",
        statusSection: "Service Status",
        close: "Close",
        refresh: "Refresh",
        retry: "Check again",
        copy: "Copy command",
        copied: "Copied",
        copyFailed: "Copy failed; select the command manually",
        open: "Open mail",
        setup: "Prepare and start",
        setupRunning: "Preparing and starting…",
        onboard: "Configure Zy-Mail",
        login: "Sign in to Zy-Mail",
        copyOnboard: "Copy setup command",
        copyLogin: "Copy login command",
        guide: "Product and installation guide",
        commandLabel: "Terminal command",
        diagnosticsLabel: "Diagnostics fallback (terminal command)",
        identityName: "Name (usually in Chinese)",
        identityEmail: "Work email",
        identitySave: "Save and continue",
        identitySaved: "Identity saved.",
        browserLogin: "Sign in in the native app",
        browserLoginOpening: "Opening the Zy-Mail native app…",
        browserLoginRunning: "Waiting for sign-in in the Zy-Mail native app…",
        browserLoginHint: "The login screen opens in the Zy-Mail native app. Enter the password and 2FA there; the panel continues automatically when you are done.",
        loginCompleted: "Sign-in complete; remote session restored.",
        nodeUnavailable: "This DSH host did not provide a usable Node runtime. Upgrade DSH and try again.",
        statusUnknown: "Status unknown",
        statusLoading: "Checking…",
        runtime: "Runtime",
        configuration: "Configuration",
        session: "Sign-in",
        webui: "native app",
        nextSetup: "Click below to open the Zy-Mail native app; if it is not installed, download and install it first.",
        nextOnboard: "Enter your name and work email to finish setup. No password enters the panel.",
        nextLogin: "Use the button below to sign in inside the Zy-Mail native app. The panel never receives credentials.",
        nextNodeUnavailable: "This DSH host did not provide a usable Node runtime. Upgrade DSH or ask an administrator to inject nodePath.",
        nextOpen: "The Zy-Mail native app is ready to open.",
        nextMigration: "The target release is staged. Give the Agent the handoff file below so it can verify the backup and staged runtime using the original migration guide.",
        nextMigrationUnverified: "The original migration handoff could not be verified. Return to the entry that started the upgrade and review the original job.",
        nextRetry: "This state needs another check; nothing is installed automatically.",
        versionMismatch: "The mail plugin and Zy-Mail versions differ",
        versionMismatchVersions: "Loaded plugin {running} · Zy-Mail on disk {disk}",
        versionMismatchUpgrade: "Confirm Prepare and Launch to verify and upgrade the local Zy-Mail installation.",
        versionMismatchDetail: "Refresh and Check again only run the probe again; they do not reload the plugin already loaded in the DSH process.",
        versionMismatchReload: "Turn dsh-mail off and on again on DSH's Plugins page (no DSH restart needed); if it still differs, quit DSH completely and reopen it, or use the standard Zy-Mail upgrade to install the matching version.",
        busy: "Working, please wait…",
        popupBlocked: "The new window did not open. Use the link below.",
        errorPrefix: "Mail action failed",
        runtimeInvalid: "The Zy-Mail runtime is not usable; repair the runtime first.",
        confirmHint: "Opens the installed Zy-Mail native app only; it does not install services, sign in, or modify data.",
        pinPanel: "Pin panel",
        unpinPanel: "Unpin panel",
        promptFocusBrief: "Today's Focused Briefing",
        promptFocusBriefDesc: "Summarize key topics and prioritized to-dos",
        promptDeepAnalysis: "In-Depth Email Analysis",
        promptDeepAnalysisDesc: "Read thread + context + provide suggestions",
        promptAuditTodos: "Overdue & To-Do Audit",
        promptAuditTodosDesc: "Prioritize by deadline and note truncations",
        promptKnowledgeSearch: "Search Mail Knowledge Base",
        promptKnowledgeSearchDesc: "Query project conclusions & background",
        promptDraftReply: "Draft Reply / Compose",
        promptDraftReplyDesc: "Draft reply and trigger native app preview & approval",
        promptBriefRequest: "Use the zy-mail Skill's query route to summarize key topics, conclusions, and priority to-dos in cached incoming mail matching {timeText} · {filterText}. Use Beijing time for dates.",
        promptAnalyzeRequest: "Use the zy-mail Skill's query route to review the cached emails and conversations identified by {target}. Summarize the key points, impact, and next steps.",
        promptAuditTodosRequest: "Use the zy-mail Skill's query route to list all open mail to-dos in the local cache by deadline. Flag overdue and high-priority items and explain the coverage.",
        promptKnowledgeRequest: "Use the zy-mail Skill's knowledge-capture route for a read-only review of local knowledge and mail history about {target}. Summarize the latest findings and cite their sources.",
        promptDraftPreviewRequest: "Use the zy-mail Skill's send-and-reply route to draft a reply for {target} and provide the native app approval preview.",
        promptDraftOnlyRequest: "Use the zy-mail Skill's send-and-reply route to save only a local reply draft for {target}. Give me its ID and a summary.",
        promptMailSender: "from {sender}",
        promptAnalysisKeyword: "[project, topic, or sender]",
        promptMailKeyword: "[email subject or sender]",
        scopePillsLabel: "Scope Filters",
        scopeToday: "Today",
        scope3Days: "Last 3 Days",
        scopeWeek: "This Week",
        scopeUnread: "All Unread",
        filterP0P1: "P0+P1 Priority",
        filterP0Only: "P0 Direct Only",
        filterAttachments: "With Attachments",
        localWorkspaceReady: "Local mail workspace is ready",
        sessionNormal: "Remote session: Active",
        sessionStaleWarning: "Remote session expired; local history remains available. Sign in again in the Zy-Mail native app",
        agentCliMissing: "Agent command access is unverified: zy-mail was not found on the host PATH. Configure PATH in the Agent's command environment and check the selected runtime.",
        agentCliDifferent: "Agent command access is unverified: the host PATH points to a different Zy-Mail. Check the Agent's command environment and PATH.",
        agentCliUnverified: "Agent command access is unverified. Check that zy-mail runs in the Agent's environment and uses the selected runtime.",
        btnVerifyCli: "Verify via Agent",
        promptVerifyCli: "Call zymail_status first. Use the zy-mail Skill's install-and-recovery route to check which CLI and Skill this Agent actually uses and report anything that needs attention.",
        skillConflictWarning: "The active zy-mail Skill conflicts with the CLI entry (possibly shadowed by an older copy). Please resolve the conflicting copy.",
        skillOutdatedWarning: "The active zy-mail Skill files differ from the runtime release. Check the instructions, references, and assets.",
        hostConfigUnsupported: "The host configuration contains unsupported settings. Review the plugin configuration; those settings do not restrict CLI writes.",
        promptDraftInline: "Use the zy-mail Skill's query route to read the mail context for {target}. Draft the reply text in this chat for my review.",
        approvedRelayTitle: "draft(s) approved, waiting for delivery",
        approvedRelayGuide: "Return to the conversation where the draft was previewed to continue delivery.",
        btnViewDrafts: "View Drafts",
        awaitingApprovalTitle: "draft(s) waiting for your native app approval",
        btnGoDrafts: "Go to Drafts for Approval",
        btnExplainDiff: "Ask Agent to Explain Changes",
        promptExplainDiff: "Use the zy-mail Skill's send-and-reply route for a read-only review of the main changes in the pending draft compared with the original email. Ask me if the target is unclear.",
        dockTitle: "Open Zy-Mail native app",
        dockToday: "Today",
        dockCompose: "Compose",
        dockDrafts: "Drafts",
        dockActions: "To-Dos",
        dockKnowledge: "Knowledge",
        copiedManual: "Command generated. Please press ⌘C to copy:",
        externalDirect: "Direct to native app",
        hoverDirectTip: "⌘+Click to open native app",
        newMailArrival: "New email arrived",
        shortcutsHint: "Agent Quick Actions",
        pickerTitleAnalyze: "Select Email to Analyze",
        pickerTitleDraft: "Select Email to Reply To",
        pickerBack: "Back",
        pickerUseTemplate: "Use generic template",
        pickerFilterPlaceholder: "Search subject, sender, or body keyword (Enter to ask Agent)…",
        pickerEmpty: "No matching emails; press Enter or click above to ask Agent",
        pickerDraftOnly: "Draft Only",
        pickerDraftOnlyTip: "Create local draft only without triggering native app preview",
        pickerDraftInline: "In Chat",
        pickerDraftInlineTip: "Draft reply text directly in chat for review and copy",
        pickerTitleKnowledge: "Search Mail Knowledge & Context",
        pickerKnowledgePlaceholder: "Enter project, topic, or sender keyword (Press Enter)…",
        pickerCustomAnalyze: "Analyze emails about \"{query}\"",
        pickerCustomDraft: "Draft email for \"{query}\"",
        pickerCustomKnowledge: "Search knowledge for \"{query}\"",
        openMailInWebui: "Open this email in native app",
        focusMailsTitle: "Focus Emails",
        focusMailsAll: "More",
        focusMailsCollapse: "Collapse",
        focusActionAnalyze: "Analyze",
        focusActionDraft: "Draft",
        searchReturnShortcuts: "Back to Quick Actions",
        searchReturnShortcutsHint: "Press Esc or click to return to Quick Actions",
        tabSearchAndFocus: "Search & Focus",
        tabQuickActions: "Quick Actions",
        toggleScopeFilters: "Toggle scope filters",
        errorOfflineBundleMissing: "The plugin's offline runtime bundle is missing. Reinstall the plugin and try again.",
        errorOfflineBundleInvalid: "The plugin's offline runtime bundle failed verification. Reinstall the plugin.",
        errorOfflineVersionMismatch: "The offline runtime and this plugin are on different versions. Update the plugin.",
        errorPayloadFailed: "Runtime preparation failed. Expand diagnostics below for a command or retry.",
        errorRuntimeInvalid: "The runtime is not usable. Repair Zy-Mail or upgrade DSH first.",
        errorSetupBusy: "Another mail setup action is in progress. Try again shortly.",
        errorIdentityAlreadyConfigured: "Zy-Mail already has an identity. Refresh the panel to continue.",
        errorUpgradeRequired: "Use the standard Zy-Mail upgrade to align versions before preparing the mail workbench.",
        errorProfileUnavailable: "The organization profile is missing or invalid. Use the Zy-Mail package provided by your organization.",
        errorBrowserInstallFailed: "The browser download did not complete. Check your network and try again.",
        errorLoginFailed: "Sign-in did not complete in the Zy-Mail native app. Try again.",
        errorSetupStateUnknown: "Could not read the configuration or sign-in state. Refresh and try again.",
      nextInstallApp: "No Zy-Mail native app was detected. Download and install it, then refresh.",
      downloadApp: "Download Zy-Mail native app",
      loginHandoff: "The sign-in window opened in the Zy-Mail native app. This panel continues automatically once you finish.",
      errorAppNotInstalled: "The Zy-Mail native app is not installed. Download and install it, then try again.",
      errorDeepLinkOpenFailed: "Could not open the Zy-Mail native app. Check that it is installed and try again.",
      errorDeepLinkUnavailable: "This environment cannot open the Zy-Mail native app link.",
      errorViewInvalid: "The target view is invalid.",
      errorMessageIdInvalid: "The message id is invalid.",
      errorDraftIdInvalid: "The draft id is invalid.",
      errorActionInvalid: "Unsupported mail action.",
      },
    };

    const PICKER_PROMPT_KEYS = {
      analyze: "promptAnalyzeRequest",
      knowledge: "promptKnowledgeRequest",
      draft: "promptDraftPreviewRequest",
      draft_only: "promptDraftOnlyRequest",
      draft_inline: "promptDraftInline",
    };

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
        for (const [k, v] of Object.entries(params)) {
          template = template.replaceAll(`{${k}}`, () => String(v));
        }
      }
      return template;
    }

    // Setup failures arrive as stable control codes. Show a short, actionable
    // sentence for the codes the panel itself can produce; keep unknown codes
    // verbatim so diagnostics never lose information.
    const ERROR_MESSAGE_KEYS = {
      EMAIL_OFFLINE_BUNDLE_MISSING: "errorOfflineBundleMissing",
      EMAIL_OFFLINE_BUNDLE_INVALID: "errorOfflineBundleInvalid",
      EMAIL_OFFLINE_VERSION_MISMATCH: "errorOfflineVersionMismatch",
      EMAIL_PAYLOAD_FAILED: "errorPayloadFailed",
      EMAIL_RUNTIME_INVALID: "errorRuntimeInvalid",
      EMAIL_SETUP_BUSY: "errorSetupBusy",
      EMAIL_IDENTITY_ALREADY_CONFIGURED: "errorIdentityAlreadyConfigured",
      EMAIL_UPGRADE_REQUIRED: "errorUpgradeRequired",
      EMAIL_MIGRATION_UNVERIFIED: "nextMigrationUnverified",
      EMAIL_PROFILE_UNAVAILABLE: "errorProfileUnavailable",
      EMAIL_BROWSER_INSTALL_FAILED: "errorBrowserInstallFailed",
      EMAIL_LOGIN_FAILED: "errorLoginFailed",
      EMAIL_STATE_UNKNOWN: "errorSetupStateUnknown",
      EMAIL_APP_NOT_INSTALLED: "errorAppNotInstalled",
      EMAIL_DEEP_LINK_OPEN_FAILED: "errorDeepLinkOpenFailed",
      EMAIL_DEEP_LINK_UNAVAILABLE: "errorDeepLinkUnavailable",
      EMAIL_VIEW_INVALID: "errorViewInvalid",
      EMAIL_MESSAGE_ID_INVALID: "errorMessageIdInvalid",
      EMAIL_DRAFT_ID_INVALID: "errorDraftIdInvalid",
      EMAIL_ACTION_INVALID: "errorActionInvalid",
    };
    function errorText(code) {
      const key = ERROR_MESSAGE_KEYS[code];
      return key ? t(key) : String(code ?? "");
    }

    function isMacPlatform() {
      if (typeof navigator === "undefined" || !navigator) return true;
      const hint = String(navigator.userAgentData?.platform || navigator.platform || navigator.userAgent || "").trim();
      if (!hint) return true;
      if (/\b(mac|darwin|iphone|ipad|ipod)\b/i.test(hint) || /macintosh|mac os/i.test(hint)) return true;
      return !/(win|linux|cros|chrome\s*os|x11)/i.test(hint);
    }

    function localizeShortcut(text) {
      const value = String(text ?? "");
      if (!value || isMacPlatform()) return value;
      return value.replace(/⌘\+/g, "Ctrl+").replace(/⌘([A-Za-z])/g, "Ctrl+$1");
    }

    const WEBUI_VIEW_MAP = {
      today: "today",
      inbox: "mail",
      mail: "mail",
      search: "search",
      drafts: "mail-drafts",
      "mail-drafts": "mail-drafts",
      compose: "compose",
      actions: "actions",
      knowledge: "knowledge-workbench",
      "knowledge-workbench": "knowledge-workbench",
    };
    const VALID_WEBUI_VIEWS = new Set(["today", "mail", "search", "compose", "mail-drafts", "actions", "knowledge-workbench"]);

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

    function isViewUrl(value) {
      try {
        const url = new URL(String(value));
        const port = Number(url.port);
        if (url.protocol !== "http:") return false;
        if (url.hostname !== "127.0.0.1" && url.hostname !== "[::1]") return false;
        if (url.username !== "" || url.password !== "") return false;
        if (!/^\d{1,5}$/u.test(url.port) || port < 1 || port > 65535) return false;
        if (url.pathname !== "/" && url.pathname !== "") return false;
        if (url.hash !== "") return false;
        const view = url.searchParams.get("view");
        if (!view || !VALID_WEBUI_VIEWS.has(view)) return false;
        const keys = [...url.searchParams.keys()];
        return keys.length === 1 && keys[0] === "view";
      } catch {
        return false;
      }
    }

    function buildViewUrl(base, viewOrAlias) {
      if (!isLoopbackUrl(base)) return null;
      const canonical = WEBUI_VIEW_MAP[viewOrAlias];
      if (!canonical) return null;
      const url = new URL(String(base));
      url.pathname = "/";
      url.search = `?view=${encodeURIComponent(canonical)}`;
      url.hash = "";
      return url.href;
    }

    function buildMailUrl(base, mailId) {
      if (!isLoopbackUrl(base)) return null;
      const numId = Number(mailId);
      if (!Number.isSafeInteger(numId) || numId <= 0) return null;
      const url = new URL(String(base));
      url.pathname = "/";
      url.search = `?view=mail&mail_id=${numId}`;
      url.hash = "";
      return url.href;
    }

    function isMailUrl(value) {
      try {
        const url = new URL(String(value));
        const port = Number(url.port);
        if (url.protocol !== "http:") return false;
        if (url.hostname !== "127.0.0.1" && url.hostname !== "[::1]") return false;
        if (url.username !== "" || url.password !== "") return false;
        if (!/^\d{1,5}$/u.test(url.port) || port < 1 || port > 65535) return false;
        if (url.pathname !== "/" && url.pathname !== "") return false;
        if (url.hash !== "") return false;
        const keys = [...url.searchParams.keys()];
        if (keys.length !== 2 || keys[0] !== "view" || keys[1] !== "mail_id") return false;
        const mailId = Number(url.searchParams.get("mail_id"));
        return url.searchParams.get("view") === "mail" && Number.isSafeInteger(mailId) && mailId > 0;
      } catch {
        return false;
      }
    }

    function isLocalWebuiReady(data) {
      const isReady = data?.next_action?.code === "OPEN";
      const isSessionStale = data?.runtime?.state === "ready"
        && data?.webui?.state === "running"
        && (data?.session?.state === "stale" || data?.session?.state === "login_required");
      return isReady || isSessionStale;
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
      viewportWidth: null,
      activeScopeTime: "today",
      activeScopeFilter: "p0p1",
      pickerMode: null,
      pickerQuery: "",
      searchResults: null,
      searchLoading: false,
      searchExecutedQuery: "",
      selectedSearchIndex: -1,
      focusExpanded: false,
      scopeExpanded: false,
      minimalTab: "focus",
      dismissedDiagKey: null,
      promptFallbackText: null,
      lastMailCount: null,
      lastPriorityCount: null,
      lastSeenMailIds: null,
      newArrivalMailIds: [],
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
        if (keys.length > 0 && keys.every((key) => Object.is(this[key], patch[key]))) {
          return;
        }
        if ("data" in patch && !("lastDataSignature" in patch)) {
          this.lastDataSignature = null;
        }
        Object.assign(this, patch);
        for (const listener of [...this.listeners]) listener();
      },
    };

    const TRANSIENT_NOTICE_CODES = new Set([
      "EMAIL_LOGIN_READY",
      "EMAIL_IDENTITY_SAVED",
      "COPIED_PROMPT",
      "POPUP_BLOCKED",
    ]);
    let noticeTimer = null;

    function cancelNoticeTimer() {
      if (noticeTimer !== null) {
        clearTimeout(noticeTimer);
        noticeTimer = null;
      }
    }

    function clearNotice() {
      cancelNoticeTimer();
      if (store.notice !== null) {
        store.set({ notice: null });
      }
    }

    function setTransientNotice(notice, ttlMs = 4_000) {
      cancelNoticeTimer();
      store.set({ notice });
      if (ttlMs > 0) {
        noticeTimer = setTimeout(() => {
          noticeTimer = null;
          if (store.notice === notice) {
            store.set({ notice: null });
          }
        }, ttlMs);
        noticeTimer?.unref?.();
      }
    }

    function reconcileNotice(currentNotice, nextData, { fresh = false } = {}) {
      if (!currentNotice) return null;
      const code = currentNotice.code;
      if (code === "EMAIL_LOGIN_REQUIRED" && nextData?.session?.state === "ready") return null;
      if (code === "EMAIL_ONBOARD_REQUIRED" && nextData?.configuration?.state === "ready") return null;
      if (code === "NODE_UNAVAILABLE" && nextData?.runtime?.state === "ready") return null;
      if (fresh && (code === "EMAIL_LOGIN_READY" || code === "EMAIL_IDENTITY_SAVED" || code === "COPIED_PROMPT")) {
        return null;
      }
      return currentNotice;
    }

    function measureAnchorRect(explicitEl = null) {
      const el = explicitEl
        ?? store.anchorEl
        ?? (typeof document !== "undefined" ? document.querySelector?.('[data-dsh-mail-float="true"]') : null);
      if (!el || typeof el.getBoundingClientRect !== "function") return null;
      const floatRect = el.getBoundingClientRect();
      if (!floatRect || (floatRect.width <= 0 && floatRect.height <= 0)) return null;

      let curr = el.parentElement;
      let composerRect = null;
      for (let depth = 0; curr && depth < 7; depth += 1) {
        const hasEditor = typeof curr.querySelector === "function"
          && Boolean(curr.querySelector('textarea, [contenteditable="true"], [role="textbox"]'));
        if (typeof curr.getBoundingClientRect === "function") {
          const r = curr.getBoundingClientRect();
          if (hasEditor && r.width >= 260 && r.height >= 44 && r.height <= 420) {
            composerRect = r;
            break;
          }
          if (!composerRect && r.width >= 320 && r.height >= 52 && r.height <= 320) {
            composerRect = r;
          }
        }
        curr = curr.parentElement;
      }

      const target = composerRect ?? floatRect;
      const vw = typeof window !== "undefined" && Number.isFinite(window.innerWidth) && window.innerWidth > 0
        ? window.innerWidth
        : 1280;
      const vh = typeof window !== "undefined" && Number.isFinite(window.innerHeight) && window.innerHeight > 0
        ? window.innerHeight
        : 800;
      const panelWidth = Math.min(524, vw - 24);
      const left = Math.max(12, Math.min(Math.round(target.left), vw - panelWidth - 12));
      const bottom = Math.max(56, Math.round(vh - target.top + 8));
      // The panel grows to its content instead of being clipped at a fixed 540px:
      // the cap is the room actually available above the composer, so a default
      // open panel shows every section without a scrollbar. PANEL_MAX_HEIGHT is
      // only a comfort ceiling for tall windows, not a layout budget.
      const available = vh - bottom - 12;
      const maxHeight = Math.max(0, Math.min(PANEL_MAX_HEIGHT, available));
      return { left, bottom, maxHeight };
    }

    function resolvePanelLayout({
      maxHeight = PANEL_MAX_HEIGHT,
      viewportWidth = 1280,
      bannerCount = 0,
      isSearching = false,
      pickerMode = null,
      focusExpanded = false,
      scopeExpanded = false,
      hasFallbackBox = false,
      hasExpandedSetupDetails = false,
    } = {}) {
      const safeMaxHeight = Number.isFinite(maxHeight) && maxHeight > 0 ? maxHeight : PANEL_MAX_HEIGHT;
      const safeViewportWidth = Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 1280;
      const panelWidth = Math.min(524, Math.max(0, safeViewportWidth - 24));
      const safeBannerCount = Number.isInteger(bannerCount) && bannerCount > 0 ? bannerCount : 0;
      const fallbackPenalty = hasFallbackBox ? 96 : 0;
      const effectiveBudget = Math.max(0, safeMaxHeight - safeBannerCount * 44 - fallbackPenalty);

      let density = "normal";
      if (effectiveBudget < 420) {
        density = "minimal";
      } else if (effectiveBudget < 540) {
        density = "compact";
      }

      const isNarrow = panelWidth < 460;
      const isUltraNarrow = panelWidth < 360;
      const hideDockLabels = panelWidth < 380;
      const allowOuterScroll = density === "minimal"
        || safeMaxHeight < 360
        || effectiveBudget < 320
        || (density === "compact" && Boolean(scopeExpanded) && effectiveBudget < 460)
        || (Boolean(hasExpandedSetupDetails) && effectiveBudget < 500);
      const hideShortcutsForSearch = Boolean(isSearching) && !pickerMode;
      const hideShortcutsForFocusExpand = Boolean(focusExpanded) && !pickerMode && density === "compact";
      const useMinimalTabs = density === "minimal" && !pickerMode;

      return {
        density,
        effectiveBudget,
        panelWidth,
        isNarrow,
        isUltraNarrow,
        hideDockLabels,
        allowOuterScroll,
        hideShortcutsForSearch,
        hideShortcutsForFocusExpand,
        useMinimalTabs,
        collapseScopeBarByDefault: density !== "normal",
        hideCardDescriptions: density !== "normal",
        hideDockTitle: density !== "normal",
        maxFocusPreviewItems: density === "normal" ? 2 : 1,
      };
    }

    function isEditableElement(el) {
      if (!el || typeof el !== "object") return false;
      const tag = String(el.tagName ?? "").toLowerCase();
      if (tag === "input" || tag === "textarea" || tag === "select") return true;
      if (el.isContentEditable === true) return true;
      const ce = String(el.getAttribute?.("contenteditable") ?? "").toLowerCase();
      if (ce === "true" || ce === "plaintext-only" || (ce === "" && Boolean(el.hasAttribute?.("contenteditable")))) return true;
      if (String(el.getAttribute?.("role") ?? "").toLowerCase() === "textbox") return true;
      return false;
    }

    function focusHostComposer() {
      const el = store.anchorEl
        ?? (typeof document !== "undefined" ? document.querySelector?.('[data-dsh-mail-float="true"]') : null);
      let curr = el?.parentElement ?? null;
      for (let depth = 0; curr && depth < 8; depth += 1) {
        if (typeof curr.querySelector === "function") {
          const editor = curr.querySelector('textarea, [contenteditable="true"], [role="textbox"]');
          if (editor && typeof editor.focus === "function") {
            try { editor.focus(); } catch { /* ignore */ }
            return true;
          }
        }
        curr = curr.parentElement;
      }
      return false;
    }

    function useStore() {
      const [, force] = React.useState(0);
      React.useEffect(() => store.subscribe(() => force((value) => value + 1)), []);
      return store;
    }

    function updateMailArrival(currMail, currPriority = null, recentMails = null) {
      const hasPriority = Number.isInteger(currPriority);
      const currIds = Array.isArray(recentMails) && (recentMails.length > 0 || currMail === 0)
        ? recentMails.map((m) => String(m?.id ?? "")).filter(Boolean)
        : null;
      if (!Number.isInteger(currMail)) {
        if (hasPriority) store.lastPriorityCount = currPriority;
        if (currIds) store.lastSeenMailIds = currIds;
        return;
      }
      if (store.lastMailCount === null) {
        store.lastMailCount = currMail;
        if (hasPriority) store.lastPriorityCount = currPriority;
        if (currIds) store.lastSeenMailIds = currIds;
        store.newArrivalMailIds = [];
        store.hasNewArrival = false;
        store.hasNewPriorityArrival = false;
        return;
      }
      const priorityIncreased = hasPriority && store.lastPriorityCount !== null && currPriority > store.lastPriorityCount;
      let newUnreadIds = [];
      let newPriorityById = false;
      if (currIds && Array.isArray(store.lastSeenMailIds)) {
        const prevSet = new Set(store.lastSeenMailIds);
        const newlyAdded = Array.isArray(recentMails)
          ? recentMails.filter((m) => m?.unread && m?.id && !prevSet.has(String(m.id)))
          : [];
        newUnreadIds = newlyAdded.map((m) => String(m.id));
        newPriorityById = newlyAdded.some((m) => m.level === "P0" || m.level === "P1");
      }
      if (currMail > store.lastMailCount || priorityIncreased || newUnreadIds.length > 0) {
        store.hasNewArrival = true;
        if (priorityIncreased || newPriorityById) {
          store.hasNewPriorityArrival = true;
        }
        if (newUnreadIds.length > 0) {
          const mergedIds = new Set([...(store.newArrivalMailIds ?? []), ...newUnreadIds]);
          store.newArrivalMailIds = [...mergedIds];
        }
      } else if (currMail <= 0 || currMail < store.lastMailCount) {
        store.hasNewArrival = false;
        store.hasNewPriorityArrival = false;
        store.newArrivalMailIds = [];
      }
      store.lastMailCount = currMail;
      if (hasPriority) store.lastPriorityCount = currPriority;
      if (currIds) store.lastSeenMailIds = currIds;
    }

    function formatMailTime(rawDate) {
      if (typeof rawDate !== "string" || rawDate.trim() === "") return "";
      const ms = Date.parse(rawDate);
      if (!Number.isFinite(ms)) return "";
      const nowMs = Date.now();
      const diffMin = Math.floor((nowMs - ms) / 60_000);
      if (diffMin >= 0 && diffMin < 1) return activeLocale() === "zh" ? "刚刚" : "now";
      if (diffMin >= 1 && diffMin < 60) return `${diffMin}m`;
      const d = new Date(ms);
      const nowD = new Date(nowMs);
      const pad2 = (n) => String(n).padStart(2, "0");
      if (d.getFullYear() === nowD.getFullYear() && d.getMonth() === nowD.getMonth() && d.getDate() === nowD.getDate()) {
        return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
      }
      return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
    }

    function formatSyncTime(rawIso) {
      if (typeof rawIso !== "string" || rawIso.trim() === "") return "";
      const ms = Date.parse(rawIso);
      if (!Number.isFinite(ms)) return "";
      const d = new Date(ms);
      const pad2 = (n) => String(n).padStart(2, "0");
      return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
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

    /**
     * 1.x view URLs stay the internal description of a workbench target. The
     * click no longer opens a browser: it converts the target into one fixed
     * navigation-only action for the native Zy-Mail App (deep link fallback).
     */
    function nativeActionForWebuiUrl(value) {
      try {
        const url = new URL(String(value));
        const view = url.searchParams.get("view");
        const mailId = url.searchParams.get("mail_id");
        if (view === "mail" && typeof mailId === "string" && /^[1-9][0-9]{0,17}$/u.test(mailId)) {
          return { action: "open_mail", message_id: mailId };
        }
        if (view !== null && VALID_WEBUI_VIEWS.has(view)) return { action: "open_view", view };
        return { action: "open" };
      } catch {
        return { action: "open" };
      }
    }

    function openWebuiView(url) {
      const payload = nativeActionForWebuiUrl(url);
      Promise.resolve(postAction(payload)).then((res) => {
        if (res?.state === "ready") schedulePostActionRefresh();
      }).catch(() => {});
      return true;
    }

    function schedulePostActionRefresh() {
      for (const delayMs of [1_500, 4_000, 8_000, 15_000]) {
        const timer = setTimeout(() => {
          if (typeof document !== "undefined" && document.hidden) return;
          fetchState({ fresh: true });
        }, delayMs);
        timer?.unref?.();
      }
    }

    async function sendPromptToComposer(promptText) {
      const actions = store.inputActions;
      let inserted = false;
      if (actions && typeof actions.captureInsertion === "function" && typeof actions.insertText === "function") {
        try {
          const span = actions.captureInsertion();
          if (span) {
            inserted = Boolean(actions.insertText(promptText, span));
          }
        } catch {
          inserted = false;
        }
      }
      if (inserted) {
        store.set({ promptFallbackText: null });
        if (!store.pinned) {
          closePanel();
        } else {
          focusHostComposer();
        }
        schedulePostActionRefresh();
        return { success: true, method: "composer" };
      }
      // Fallback 1: Clipboard
      try {
        if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(promptText);
          setTransientNotice({ code: "COPIED_PROMPT", message: t("copied"), tone: "success" }, 2_500);
          if (!store.pinned) {
            const closeTimer = setTimeout(() => { if (!store.pinned) closePanel(); }, 1000);
            closeTimer?.unref?.();
          }
          schedulePostActionRefresh();
          return { success: true, method: "clipboard" };
        }
      } catch {
        // Fallback 2: Manual copy inside panel
      }
      store.set({ promptFallbackText: promptText });
      return { success: false, method: "fallback_manual" };
    }

    let stateInflight = null;
    let stateInflightFresh = false;
    async function fetchState({ signal, fresh = false } = {}) {
      while (stateInflight !== null) {
        if (!fresh || stateInflightFresh) return stateInflight;
        try { await stateInflight; } catch { /* ignore prior non-fresh failure */ }
        if (signal?.aborted) return null;
      }
      const run = (async () => {
        if (fresh) store.set({ refreshing: true });
        try {
          const response = await fetch(fresh ? `${API}?fresh=1` : API, {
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
          const prevArrival = store.hasNewArrival;
          const prevPriorityArrival = store.hasNewPriorityArrival;
          const wasFetchError = store.status === "error";
          updateMailArrival(body?.notifications?.mail, body?.notifications?.priority_mail, body?.recent_mails);
          let nextSignature = null;
          try {
            const { observed_at: _ignoredObservedAt, ...sigPayload } = (body && typeof body === "object") ? body : {};
            nextSignature = JSON.stringify(sigPayload);
          } catch { nextSignature = null; }
          const nextNotice = reconcileNotice(store.notice, body, { fresh });
          const noticeChanged = !Object.is(nextNotice, store.notice);
          if (noticeChanged && nextNotice === null) cancelNoticeTimer();
          const isUnchangedPoll = !fresh
            && !store.open
            && store.status === "ready"
            && prevArrival === store.hasNewArrival
            && prevPriorityArrival === store.hasNewPriorityArrival
            && !noticeChanged
            && nextSignature !== null
            && store.lastDataSignature === nextSignature;
          if (!isUnchangedPoll) {
            store.set(fresh
              ? { data: body, lastDataSignature: nextSignature, status: "ready", lastError: null, dismissedDiagKey: null, refreshing: false, ...(noticeChanged ? { notice: nextNotice } : {}) }
              : wasFetchError
                ? { data: body, lastDataSignature: nextSignature, status: "ready", lastError: null, ...(noticeChanged ? { notice: nextNotice } : {}) }
                : { data: body, lastDataSignature: nextSignature, status: "ready", ...(noticeChanged ? { notice: nextNotice } : {}) });
          }
          return body;
        } catch (error) {
          if (error?.name === "AbortError") {
            if (fresh) store.set({ refreshing: false });
            return null;
          }
          store.set(fresh
            ? { status: "error", lastDataSignature: null, lastError: error?.code ?? "MAIL_STATE_FAILED", refreshing: false }
            : { status: "error", lastDataSignature: null, lastError: error?.code ?? "MAIL_STATE_FAILED" });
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
      const q = typeof rawQuery === "string" ? rawQuery.trim() : "";
      if (!q) {
        store.set({ searchResults: null, searchLoading: false, searchExecutedQuery: "" });
        return [];
      }
      store.set({ searchLoading: true });
      try {
        const response = await fetch(`${API}?q=${encodeURIComponent(q)}`, {
          credentials: "same-origin",
          cache: "no-store",
          signal,
          headers: { accept: "application/json" },
        });
        let body = null;
        try { body = await response.json(); } catch { body = null; }
        if (signal?.aborted) return null;
        const activeQuery = String(store.pickerQuery ?? "").trim();
        if (activeQuery !== "" && activeQuery.toLowerCase() !== q.toLowerCase()) {
          return null;
        }
        if (response.ok && Array.isArray(body?.recent_mails)) {
          if (activeQuery === "") {
            store.set({ searchResults: null, searchLoading: false, searchExecutedQuery: "" });
            return [];
          }
          store.set({
            searchResults: body.recent_mails,
            searchLoading: false,
            searchExecutedQuery: q,
          });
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

    let setupInflight = null;
    async function postSetup() {
      if (setupInflight !== null) return setupInflight;
      const run = (async () => {
        cancelNoticeTimer();
        store.set({ busy: true, lastError: null, notice: null });
        try {
          const response = await fetch(`${API}/setup`, {
            method: "POST",
            credentials: "same-origin",
            cache: "no-store",
            headers: { "content-type": "application/json", "x-dsh-mail-request": "1" },
            body: JSON.stringify({ confirm: true }),
          });
          let body = null;
          try { body = await response.json(); } catch { body = null; }
          const result = body?.setup ?? null;
          if (result?.state === "ready") {
            // Native App handoff: no browser window. The app answers the deep
            // link; the state refresh (and the post-action poll below) picks
            // up the running sidecar when it is ready.
            store.set({ busy: false });
            await fetchState({ fresh: true });
            if (result.code && result.code !== "EMAIL_READY") {
              setTransientNotice({ code: result.code, tone: "success" }, 4_000);
            }
            return result;
          }
          if (result?.state === "onboard_required" || result?.state === "login_required") {
            store.set({ busy: false, notice: { code: result.code } });
            await fetchState({ fresh: true });
            return result;
          }
          if (result?.state === "migration_required" && result.migration_handoff) {
            store.set({ busy: false, notice: { code: result.code, migration_handoff: result.migration_handoff } });
            await fetchState({ fresh: true });
            return result;
          }
          const code = result?.code ?? body?.error?.code ?? "EMAIL_SETUP_FAILED";
          await fetchState({ fresh: true });
          store.set({ busy: false, lastError: code });
          return result;
        } catch (error) {
          if (error?.name !== "AbortError") store.set({ busy: false, lastError: error?.code ?? "EMAIL_SETUP_FAILED" });
          return null;
        } finally {
          store.set({ busy: false });
        }
      })();
      setupInflight = run;
      try { return await run; } finally { setupInflight = null; }
    }

    let actionInflight = null;
    /** Fixed panel actions only: identity (name/email) and browser login. */
    async function postAction(payload) {
      if (actionInflight !== null) return actionInflight;
      const run = (async () => {
        cancelNoticeTimer();
        store.set({ busy: true, lastError: null, notice: null });
        try {
          // No AbortSignal here on purpose: a browser login that has opened must
          // be allowed to finish even if the panel closes or the tab is hidden.
          const response = await fetch(`${API}/action`, {
            method: "POST",
            credentials: "same-origin",
            cache: "no-store",
            headers: { "content-type": "application/json", "x-dsh-mail-request": "1" },
            body: JSON.stringify(payload),
          });
          let body = null;
          try { body = await response.json(); } catch { body = null; }
          const result = body?.action ?? null;
          if (result?.state === "ready") {
            store.set({ busy: false });
            await fetchState({ fresh: true });
            setTransientNotice({ code: result.code, tone: "success" }, 4_000);
            return result;
          }
          const code = result?.code ?? body?.error?.code ?? "MAIL_ACTION_FAILED";
          await fetchState({ fresh: true });
          store.set({ busy: false, lastError: code });
          return result;
        } catch (error) {
          if (error?.name !== "AbortError") store.set({ busy: false, lastError: error?.code ?? "MAIL_ACTION_FAILED" });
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
      const state = store.data;
      if (state?.runtime?.code === "VERSION_MISMATCH") return t("versionMismatch");
      if (state?.next_action?.code === "OPEN") return t("nextOpen");
      if (state?.next_action?.code === "SETUP") return t("nextSetup");
      if (state?.next_action?.code === "ONBOARD") return t("nextOnboard");
      if (state?.next_action?.code === "LOGIN") return t("nextLogin");
      if (state?.next_action?.code === "INSTALL_APP") return t("nextInstallApp");
      if (state?.next_action?.code === "MIGRATION") return t("nextMigration");
      if (state?.next_action?.code === "MIGRATION_UNVERIFIED") return t("nextMigrationUnverified");
      if (state?.next_action?.code === "RETRY") return t("nextRetry");
      if (state?.next_action?.code === "NODE_UNAVAILABLE") return t("nextNodeUnavailable");
      return t("statusUnknown");
    }

    function commandText() {
      const action = store.data?.next_action;
      const explicit = action?.absolute_command ?? action?.command ?? "";
      if (explicit) return explicit;
      if (store.data?.session?.state === "stale" || store.data?.session?.state === "login_required") {
        return "zy-mail login";
      }
      return "";
    }

    const NOTIFICATION_KINDS = [
      { kind: "priority_mail", glyph: "priority", labelKey: "notifyPriorityMail" },
      { kind: "mail", glyph: "mail", labelKey: "notifyMail" },
      { kind: "draft", glyph: "draft", labelKey: "notifyDraft" },
      { kind: "approved_draft", glyph: "approved", labelKey: "notifyApprovedDraft" },
      { kind: "action", glyph: "action", labelKey: "notifyAction" },
    ];

    function notificationItems(state) {
      const raw = state?.notifications;
      if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return [];
      const items = [];
      for (const definition of NOTIFICATION_KINDS) {
        const count = raw[definition.kind];
        if (!Number.isInteger(count) || count <= 0) continue;
        items.push({ ...definition, count: Math.min(count, 999) });
      }
      return items;
    }

    function notificationCountText(count) {
      return count > 99 ? "99+" : String(count);
    }

    function svgIcon(size, strokeWidth, ...paths) {
      return h("svg", {
        width: size, height: size, viewBox: "0 0 24 24", fill: "none",
        stroke: "currentColor", strokeWidth, strokeLinecap: "round", strokeLinejoin: "round",
        "aria-hidden": "true", style: { flex: "0 0 auto", display: "block" },
      }, ...paths);
    }

    function mailGlyph(size = 16) {
      return svgIcon(size, 1.75,
        h("rect", { x: 3, y: 5, width: 18, height: 14, rx: 2.2 }),
        h("path", { d: "m3.5 7 8.5 5.8L20.5 7" }),
      );
    }

    function priorityGlyph(size = 12) {
      return svgIcon(size, 2,
        h("path", { d: "M12 3c1.5 3.2 4.5 5.2 4.5 9.2a4.5 4.5 0 1 1-9 0c0-2.3 1.2-4.1 2.4-5.5.4 1.4 1.3 2.2 2.1 2.5C11.7 7 11.5 4.8 12 3Z" }),
      );
    }

    function actionGlyph(size = 12) {
      return svgIcon(size, 1.9,
        h("circle", { cx: 12, cy: 12, r: 8.8 }),
        h("path", { d: "m8.4 12.1 2.4 2.4 4.9-5.1" }),
      );
    }

    function draftGlyph(size = 12) {
      return svgIcon(size, 1.9,
        h("path", { d: "M12 20h9" }),
        h("path", { d: "M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z" }),
      );
    }

    function sendGlyph(size = 12) {
      return svgIcon(size, 1.9,
        h("path", { d: "M21.5 3.5 10.8 14.2" }),
        h("path", { d: "m21.5 3.5-6.8 17-3.9-6.3-6.3-3.9Z" }),
      );
    }

    function externalLinkGlyph(size = 13) {
      return svgIcon(size, 1.9,
        h("path", { d: "M7 17 17 7" }),
        h("path", { d: "M8 7h9v9" }),
      );
    }

    function refreshGlyph(size = 13) {
      return svgIcon(size, 1.85,
        h("path", { d: "M20 11a8.1 8.1 0 0 0-15.5-2m-.5-4v4h4" }),
        h("path", { d: "M4 13a8.1 8.1 0 0 0 15.5 2m.5 4v-4h-4" }),
      );
    }

    function pinGlyph(size = 13, active = false) {
      return h("svg", {
        width: size, height: size, viewBox: "0 0 24 24",
        fill: active ? "currentColor" : "none",
        stroke: "currentColor", strokeWidth: 1.85, strokeLinecap: "round", strokeLinejoin: "round",
        "aria-hidden": "true", style: { flex: "0 0 auto", display: "block" },
      },
        h("path", { d: "M9 4h6l-1 6 3 3v2H7v-2l3-3-1-6Z" }),
        h("path", { d: "M12 15v6" }),
      );
    }

    function closeGlyph(size = 14) {
      return svgIcon(size, 1.9,
        h("path", { d: "M18 6 6 18" }),
        h("path", { d: "m6 6 12 12" }),
      );
    }

    function sunGlyph(size = 13) {
      return svgIcon(size, 1.8,
        h("circle", { cx: 12, cy: 12, r: 4 }),
        h("path", { d: "M12 2.5v2.2M12 19.3v2.2M4.9 4.9l1.6 1.6M17.5 17.5l1.6 1.6M2.5 12h2.2M19.3 12h2.2M4.9 19.1l1.6-1.6M17.5 6.5l1.6-1.6" }),
      );
    }

    function composeGlyph(size = 13) {
      return svgIcon(size, 1.8,
        h("path", { d: "M12 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" }),
        h("path", { d: "M18.4 2.6a2.1 2.1 0 0 1 3 3L12 15l-4 1 1-4Z" }),
      );
    }

    function folderGlyph(size = 13) {
      return svgIcon(size, 1.8,
        h("path", { d: "M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" }),
      );
    }

    function bookGlyph(size = 13) {
      return svgIcon(size, 1.8,
        h("path", { d: "M2 4h6a4 4 0 0 1 4 4v12a3 3 0 0 0-3-3H2Z" }),
        h("path", { d: "M22 4h-6a4 4 0 0 0-4 4v12a3 3 0 0 1 3-3h7Z" }),
      );
    }

    function inboxGlyph(size = 13) {
      return svgIcon(size, 1.8,
        h("path", { d: "M3 13h5l2 3h4l2-3h5" }),
        h("rect", { x: 3, y: 5, width: 18, height: 14, rx: 2.2 }),
      );
    }

    function sparkGlyph(size = 13) {
      return svgIcon(size, 1.8,
        h("path", { d: "M13 3 4 14h7l-1 7 9-11h-7Z" }),
      );
    }

    function searchGlyph(size = 13) {
      return svgIcon(size, 1.85,
        h("circle", { cx: 11, cy: 11, r: 7 }),
        h("path", { d: "m20 20-3.8-3.8" }),
      );
    }

    function briefGlyph(size = 14) {
      return svgIcon(size, 1.8,
        h("rect", { x: 4, y: 4, width: 16, height: 16, rx: 2.5 }),
        h("path", { d: "M8 9h8M8 13h8M8 17h5" }),
      );
    }

    function paperclipGlyph(size = 11) {
      return svgIcon(size, 1.9,
        h("path", { d: "m21.4 11.1-9.2 9.2a6 6 0 0 1-8.5-8.5l9.2-9.2a4 4 0 0 1 5.7 5.7l-9.2 9.2a2 2 0 0 1-2.8-2.8l8.5-8.5" }),
      );
    }

    function warningGlyph(size = 13) {
      return svgIcon(size, 1.9,
        h("path", { d: "m10.3 3.9-8.1 14a2 2 0 0 0 1.7 3h16.2a2 2 0 0 0 1.7-3l-8.1-14a2 2 0 0 0-3.4 0Z" }),
        h("path", { d: "M12 9v4M12 17h.01" }),
      );
    }

    function chevronRightGlyph(size = 12) {
      return svgIcon(size, 2,
        h("path", { d: "m9 6 6 6-6 6" }),
      );
    }

    function chevronLeftGlyph(size = 12) {
      return svgIcon(size, 2,
        h("path", { d: "m15 18-6-6 6-6" }),
      );
    }

    let themeCache = null;
    function invalidateThemeCache() {
      themeCache = null;
    }

    function detectIsDarkTheme(force = false) {
      if (typeof document === "undefined") return true;
      const docEl = document.documentElement;
      const body = document.body;
      const dt = docEl?.getAttribute?.("data-theme") ?? "";
      const dm = docEl?.getAttribute?.("data-mode") ?? "";
      const bt = body?.getAttribute?.("data-theme") ?? "";
      const bm = body?.getAttribute?.("data-mode") ?? "";
      const dc = typeof docEl?.className === "string" ? docEl.className : "";
      const bc = typeof body?.className === "string" ? body.className : "";
      const domKey = `${dt}|${dm}|${bt}|${bm}|${dc}|${bc}`;

      const themeAttr = dt || dm || bt || bm;
      if (themeAttr === "light") {
        themeCache = { value: false, checkedAt: Date.now(), domKey, docRef: document };
        return false;
      }
      if (themeAttr === "dark") {
        themeCache = { value: true, checkedAt: Date.now(), domKey, docRef: document };
        return true;
      }
      if (docEl?.classList?.contains?.("light") || body?.classList?.contains?.("light")) {
        themeCache = { value: false, checkedAt: Date.now(), domKey, docRef: document };
        return false;
      }
      if (docEl?.classList?.contains?.("dark") || body?.classList?.contains?.("dark")) {
        themeCache = { value: true, checkedAt: Date.now(), domKey, docRef: document };
        return true;
      }

      const now = Date.now();
      if (!force && themeCache && themeCache.docRef === document && themeCache.domKey === domKey && (now - themeCache.checkedAt) < 1500) {
        return themeCache.value;
      }

      let resolved = null;
      try {
        const computed = (typeof window !== "undefined" && window.getComputedStyle) ? window.getComputedStyle(docEl || body) : null;
        const bgBase = computed?.getPropertyValue?.("--dsw-alias-bg-base")?.trim() || computed?.getPropertyValue?.("--dsw-alias-bg-overlay")?.trim();
        if (bgBase) {
          const match = bgBase.match(/#([0-9a-fA-F]{3,8})/);
          if (match) {
            let hex = match[1];
            if (hex.length === 3) hex = hex.split("").map((c) => c + c).join("");
            const r = parseInt(hex.slice(0, 2), 16);
            const g = parseInt(hex.slice(2, 4), 16);
            const b = parseInt(hex.slice(4, 6), 16);
            resolved = (0.299 * r + 0.587 * g + 0.114 * b) < 128;
          } else {
            const rgbMatch = bgBase.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
            if (rgbMatch) {
              const r = parseInt(rgbMatch[1], 10);
              const g = parseInt(rgbMatch[2], 10);
              const b = parseInt(rgbMatch[3], 10);
              resolved = (0.299 * r + 0.587 * g + 0.114 * b) < 128;
            }
          }
        }
      } catch { /* ignore */ }

      if (resolved === null && typeof window !== "undefined" && typeof window.matchMedia === "function") {
        try {
          if (window.matchMedia("(prefers-color-scheme: light)").matches) resolved = false;
        } catch { /* ignore */ }
      }
      const finalValue = resolved === null ? true : resolved;
      themeCache = { value: finalValue, checkedAt: now, domKey, docRef: document };
      return finalValue;
    }

    function hoverTooltipText(snapshot) {
      const data = snapshot.data;
      const webState = data?.webui?.state === "running" ? t("readyServiceRunning") : (data?.webui?.state ?? t("statusUnknown"));
      const countText = (count) => Number.isInteger(count) && count >= 0 ? count : "—";
      const entries = [
        ["notifyPriorityMail", data?.notifications?.priority_mail],
        ["notifyMail", data?.notifications?.mail],
        ["notifyDraft", data?.notifications?.draft],
        ["notifyApprovedDraft", data?.notifications?.approved_draft],
      ];
      if (Number.isInteger(data?.notifications?.action)) {
        entries.push(["notifyAction", data.notifications.action]);
      }
      const counts = entries.map(([label, count]) => `${t(label)}: ${countText(count)}`).join("｜");
      const arrivalPrefix = snapshot.hasNewArrival ? `${t("newMailArrival")}｜` : "";
      return `${arrivalPrefix}工作台: ${webState}｜${counts}（${localizeShortcut(t("hoverDirectTip"))}）`;
    }

    function openDirectWebui(snapshot) {
      if (store.hasNewArrival || store.hasNewPriorityArrival) {
        store.set({ hasNewArrival: false, hasNewPriorityArrival: false });
      }
      const base = snapshot.data?.webui?.url;
      if (!isLoopbackUrl(base)) {
        store.set({ open: true });
        return;
      }
      const hasDrafts = (snapshot.data?.notifications?.draft ?? 0) > 0 || (snapshot.data?.notifications?.approved_draft ?? 0) > 0;
      const targetView = hasDrafts ? "drafts" : "today";
      const targetUrl = buildViewUrl(base, targetView) ?? base;
      openWebuiView(targetUrl);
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
            if ((typeof document === "undefined" || !document.hidden) && stateInflight === null) {
              try { await fetchState({ signal: controller.signal }); } catch { /* handled inside fetchState */ }
            }
            schedule();
          }, 4_000);
        };
        Promise.resolve(
          (typeof document === "undefined" || !document.hidden)
            ? fetchState({ signal: controller.signal })
            : null,
        ).catch(() => {}).finally(schedule);
        const onVisibility = () => { if (typeof document === "undefined" || !document.hidden) fetchState({ fresh: true }); };
        const onFocus = () => { if (typeof document !== "undefined" && !document.hidden) fetchState({ fresh: true }); };
        document?.addEventListener?.("visibilitychange", onVisibility);
        if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
          window.addEventListener("focus", onFocus);
        }
        return () => {
          disposed = true;
          if (timer !== null) clearTimeout(timer);
          controller.abort();
          document?.removeEventListener?.("visibilitychange", onVisibility);
          if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
            window.removeEventListener("focus", onFocus);
          }
        };
      }, []);

      const openState = snapshot.data?.webui?.state === "running" && isLoopbackUrl(snapshot.data?.webui?.url);
      const actionCode = snapshot.data?.next_action?.code;
      const guide = snapshot.data?.guide_url;
      const opensGuide = actionCode === "RETRY" && snapshot.data?.runtime?.code !== "VERSION_MISMATCH"
        && typeof guide === "string" && isGuideUrl(guide);
      const opensWeb = actionCode === "OPEN" && openState;
      const opensPanel = !opensGuide && !opensWeb;
      const notifications = notificationItems(snapshot.data);
      // In the compact composer capsule, if both priority_mail and mail are present
      // with the exact same count, avoid showing two identical mail numbers side by side.
      const hasPriorityBadge = notifications.some((n) => n.kind === "priority_mail");
      const priorityCount = notifications.find((n) => n.kind === "priority_mail")?.count ?? 0;
      const capsuleNotifications = notifications.filter((item) => !(item.kind === "mail" && hasPriorityBadge && item.count === priorityCount));

      const notifySummary = notifications
        .map((item) => `${t(item.labelKey)} ${item.count}`)
        .join("；");

      const handleMainClick = (event) => {
        if (snapshot.busy) return;
        if (event?.currentTarget) store.anchorEl = event.currentTarget;
        if (event?.metaKey || event?.ctrlKey) {
          event.preventDefault();
          event.stopPropagation();
          openDirectWebui(snapshot);
          return;
        }
        if (opensGuide) {
          const opened = openExternal(guide);
          if (opened === null) {
            store.set({ open: true, hasNewArrival: false, hasNewPriorityArrival: false, anchorRect: measureAnchorRect(event?.currentTarget ?? floatRef.current) });
          }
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
        event.stopPropagation();
        event.preventDefault();
        openDirectWebui(snapshot);
      };

      const label = t("entry");
      const status = statusText();
      const spokenStatus = status.replace(/[。.!！]+$/u, "");
      const ariaLabel = notifySummary === "" ? `${label}：${spokenStatus}` : `${label}：${spokenStatus}；${notifySummary}`;
      const tooltip = hoverTooltipText(snapshot);
      const isDark = detectIsDarkTheme();
      const dynamicFloatStyle = snapshot.hasNewPriorityArrival
        ? floatContainerPriorityArrivalStyle
        : snapshot.hasNewArrival
          ? floatContainerArrivalStyle
          : floatContainerStyle;
      const dotColor = statusColor(snapshot);

      return h("div", {
        ref: floatRef,
        "data-dsh-mail-float": "true",
        "data-dsh-theme": isDark ? "dark" : "light",
        "data-new-arrival": snapshot.hasNewArrival ? "true" : undefined,
        "data-new-priority": snapshot.hasNewPriorityArrival ? "true" : undefined,
        role: "group",
        "aria-label": ariaLabel,
        title: tooltip,
        onClick: handleMainClick,
        style: dynamicFloatStyle,
      },
        h("button", {
          type: "button",
          "aria-label": `${label} (${t("pinPanel")})`,
          "aria-haspopup": opensPanel ? "dialog" : undefined,
          "aria-controls": opensPanel ? "dsh-mail-panel" : undefined,
          "aria-expanded": opensPanel ? Boolean(snapshot.open) : undefined,
          disabled: Boolean(snapshot.busy),
          style: floatMainButtonStyle,
        },
          mailGlyph(15),
          h("span", { style: floatLabelTextStyle }, label),
          capsuleNotifications.length > 0
            ? h("span", { "aria-hidden": "true", style: floatBadgesStyle },
              capsuleNotifications.map((item) => h("span", {
                key: item.kind,
                title: `${t(item.labelKey)} ${item.count}`,
                style: floatBadgeStyleFor(item.kind),
              },
                item.kind === "priority_mail" ? priorityGlyph(11) :
                item.kind === "mail" ? mailGlyph(11) :
                item.kind === "approved_draft" ? sendGlyph(11) :
                item.kind === "draft" ? draftGlyph(11) :
                actionGlyph(11),
                h("span", { style: floatBadgeCountTextStyle }, notificationCountText(item.count)),
              )),
            )
            : null,
          h("span", {
            "aria-hidden": "true",
            style: {
              ...floatStatusDotBaseStyle,
              background: dotColor,
              boxShadow: snapshot.status === "error"
                ? "0 0 0 3px var(--dsh-badge-error-bg, color-mix(in srgb, var(--dsw-alias-state-error-primary) 22%, transparent))"
                : `0 0 0 2px color-mix(in srgb, ${dotColor} 20%, transparent)`,
            },
          }),
        ),
        openState ? h("div", { style: floatDividerStyle }) : null,
        openState ? h("button", {
          type: "button",
          "data-dsh-mail-external": "true",
          "aria-label": t("externalDirect"),
          title: `${t("externalDirect")} (${localizeShortcut(t("hoverDirectTip"))})`,
          onClick: handleExternalClick,
          style: floatExternalButtonStyle,
        }, externalLinkGlyph(13)) : null,
      );
    }

    function statusColor(snapshot) {
      if (snapshot.busy || snapshot.status === "loading") return "var(--dsh-text-tertiary, var(--dsw-alias-state-idle-primary))";
      if (snapshot.status === "error") return "var(--dsh-text-error, var(--dsw-alias-state-error-primary))";
      const data = snapshot.data;
      const code = data?.next_action?.code;
      if (data?.runtime?.state === "invalid" || code === "RETRY") return "var(--dsh-text-error, var(--dsw-alias-state-error-primary))";
      if (code === "ONBOARD" || code === "LOGIN" || data?.session?.state === "stale" || data?.webui?.state === "degraded") {
        return "var(--dsh-text-warn, var(--dsw-alias-state-warn-primary))";
      }
      if (code === "OPEN") return "var(--dsh-text-success, var(--dsw-alias-state-success-primary))";
      return "var(--dsh-text-tertiary, var(--dsw-alias-state-idle-primary))";
    }

    const floatContainerStyle = {
      display: "inline-flex", alignItems: "center",
      minHeight: 30, maxWidth: "min(360px, 100%)",
      margin: 0,
      border: "1px solid var(--dsh-border-subtle, var(--dsw-alias-border-l2))", borderRadius: 999,
      background: "var(--dsh-bg-capsule, var(--dsw-alias-bg-layer-2))", color: "var(--dsh-text-primary, var(--dsw-alias-label-primary))",
      backdropFilter: "blur(16px) saturate(160%)",
      WebkitBackdropFilter: "blur(16px) saturate(160%)",
      boxShadow: "0 1px 4px var(--dsh-shadow-color, color-mix(in srgb, var(--dsw-alias-bg-base) 16%, transparent)), inset 0 1px 0 0 var(--dsh-rim-highlight, rgba(255, 255, 255, 0.08))",
      font: "inherit", userSelect: "none",
      transition: "border-color .16s cubic-bezier(0.2, 0.8, 0.2, 1), background-color .16s ease, box-shadow .16s ease, transform .12s ease",
      overflow: "hidden", cursor: "pointer",
    };
    const floatContainerArrivalStyle = {
      ...floatContainerStyle,
      borderColor: "var(--dsh-border-focus, var(--dsw-alias-brand-primary))",
      boxShadow: "0 0 0 2.5px var(--dsh-focus-ring, color-mix(in srgb, var(--dsw-alias-brand-primary) 26%, transparent)), 0 2px 8px var(--dsh-shadow-color, color-mix(in srgb, var(--dsw-alias-bg-base) 18%, transparent))",
    };
    const floatContainerPriorityArrivalStyle = {
      ...floatContainerStyle,
      borderColor: "var(--dsh-text-error, var(--dsw-alias-state-error-primary))",
      boxShadow: "0 0 0 2.5px var(--dsh-badge-error-border, color-mix(in srgb, var(--dsw-alias-state-error-primary) 30%, transparent)), 0 2px 8px var(--dsh-shadow-color, color-mix(in srgb, var(--dsw-alias-bg-base) 18%, transparent))",
    };
    const floatMainButtonStyle = {
      display: "inline-flex", alignItems: "center", gap: 6,
      appearance: "none", border: "none", background: "transparent",
      padding: "0 8px 0 10px", minHeight: 30, color: "inherit", font: "inherit", cursor: "pointer",
    };
    const floatLabelTextStyle = { fontSize: 12.5, fontWeight: 600, letterSpacing: "-.01em", whiteSpace: "nowrap" };
    const floatBadgeCountTextStyle = { fontSize: 10.5, fontWeight: 650, fontVariantNumeric: "tabular-nums" };
    const floatStatusDotBaseStyle = { width: 6.5, height: 6.5, borderRadius: "50%", flex: "0 0 auto" };
    const floatDividerStyle = {
      width: 1, height: 15, background: "var(--dsh-border-hairline, var(--dsw-alias-border-l1))", flex: "0 0 auto",
    };
    const floatExternalButtonStyle = {
      display: "inline-flex", alignItems: "center", justifyContent: "center",
      appearance: "none", border: "none", background: "transparent",
      padding: "0 9px", minHeight: 30, color: "var(--dsh-text-secondary, var(--dsw-alias-label-secondary))",
      cursor: "pointer", font: "inherit", transition: "color .14s ease, background-color .14s ease",
    };
    const floatBadgesStyle = { display: "inline-flex", alignItems: "center", gap: 3.5 };
    const floatBadgeStyle = {
      display: "inline-flex", alignItems: "center", gap: 2.5, height: 18, padding: "0 5.5px",
      borderRadius: 999, color: "var(--dsh-text-brand, var(--dsw-alias-brand-primary))",
      background: "var(--dsh-badge-brand-bg, color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, transparent))",
      border: "1px solid var(--dsh-badge-brand-border, color-mix(in srgb, var(--dsw-alias-brand-primary) 24%, transparent))",
    };
    const floatPriorityBadgeStyle = {
      display: "inline-flex", alignItems: "center", gap: 2.5, height: 18, padding: "0 5.5px",
      borderRadius: 999, color: "var(--dsh-text-error, var(--dsw-alias-state-error-primary))",
      background: "var(--dsh-badge-error-bg, color-mix(in srgb, var(--dsw-alias-state-error-primary) 13%, transparent))",
      border: "1px solid var(--dsh-badge-error-border, color-mix(in srgb, var(--dsw-alias-state-error-primary) 28%, transparent))",
    };
    const floatDraftBadgeStyle = {
      display: "inline-flex", alignItems: "center", gap: 2.5, height: 18, padding: "0 5.5px",
      borderRadius: 999, color: "var(--dsh-text-warn, var(--dsw-alias-state-warn-primary))",
      background: "var(--dsh-badge-warn-bg, color-mix(in srgb, var(--dsw-alias-state-warn-primary) 13%, transparent))",
      border: "1px solid var(--dsh-badge-warn-border, color-mix(in srgb, var(--dsw-alias-state-warn-primary) 28%, transparent))",
    };
    const floatApprovedBadgeStyle = {
      display: "inline-flex", alignItems: "center", gap: 2.5, height: 18, padding: "0 5.5px",
      borderRadius: 999, color: "var(--dsh-text-success, var(--dsw-alias-state-success-primary))",
      background: "var(--dsh-badge-success-bg, color-mix(in srgb, var(--dsw-alias-state-success-primary) 15%, transparent))",
      border: "1px solid var(--dsh-badge-success-border, color-mix(in srgb, var(--dsw-alias-state-success-primary) 32%, transparent))",
    };
    function floatBadgeStyleFor(kind) {
      if (kind === "approved_draft") return floatApprovedBadgeStyle;
      if (kind === "priority_mail") return floatPriorityBadgeStyle;
      if (kind === "draft") return floatDraftBadgeStyle;
      return floatBadgeStyle;
    }

    const panelPrimaryButtonStyle = {
      appearance: "none", border: "1px solid transparent",
      borderRadius: 8, padding: "6px 13px", font: "inherit", fontSize: 12.5, fontWeight: 600,
      cursor: "pointer", color: "#ffffff",
      background: "var(--dsh-btn-primary-bg, var(--dsw-alias-brand-primary))",
      boxShadow: "0 1px 3px rgba(0, 0, 0, 0.2), inset 0 1px 0 0 rgba(255, 255, 255, 0.22)",
      transition: "background-color .14s ease, box-shadow .14s ease, transform .1s cubic-bezier(0.2, 0.8, 0.2, 1)",
    };
    const panelSecondaryButtonStyle = {
      appearance: "none", border: "1px solid var(--dsh-border-subtle, var(--dsw-alias-border-l1))",
      borderRadius: 8, padding: "6px 13px", font: "inherit", fontSize: 12.5, fontWeight: 550,
      cursor: "pointer", color: "var(--dsh-text-primary, var(--dsw-alias-label-primary))",
      background: "var(--dsh-bg-subtle, var(--dsw-alias-bg-layer-2))",
      boxShadow: "0 1px 2px var(--dsh-shadow-color, color-mix(in srgb, var(--dsw-alias-bg-base) 10%, transparent))",
      transition: "border-color .14s ease, background-color .14s ease, transform .1s cubic-bezier(0.2, 0.8, 0.2, 1)",
    };
    function panelButtonStyle(variant = "secondary") {
      return variant === "primary" ? panelPrimaryButtonStyle : panelSecondaryButtonStyle;
    }

    function closePanel() {
      if (store.busy) return;
      const keepNotice = store.notice && !TRANSIENT_NOTICE_CODES.has(store.notice.code) ? store.notice : null;
      if (!keepNotice) cancelNoticeTimer();
      store.set({
        open: false,
        notice: keepNotice,
        promptFallbackText: null,
        pickerMode: null,
        pickerQuery: "",
        searchResults: null,
        searchLoading: false,
        searchExecutedQuery: "",
        selectedSearchIndex: -1,
        focusExpanded: false,
        scopeExpanded: false,
        minimalTab: "focus",
      });
    }

    function noticeText(notice) {
      if (notice?.code === "POPUP_BLOCKED") return t("popupBlocked");
      if (notice?.code === "COPIED_PROMPT") return notice?.message ?? t("copied");
      if (notice?.code === "EMAIL_ONBOARD_REQUIRED") return t("nextOnboard");
      if (notice?.code === "EMAIL_LOGIN_REQUIRED") return t("nextLogin");
      if (notice?.code === "EMAIL_IDENTITY_SAVED") return t("identitySaved");
      if (notice?.code === "EMAIL_LOGIN_READY") return t("loginCompleted");
      if (notice?.code === "EMAIL_LOGIN_HANDOFF") return t("loginHandoff");
      if (notice?.code === "NODE_UNAVAILABLE") return t("nodeUnavailable");
      return notice?.message ?? notice?.code ?? "";
    }

    function MailOverlay() {
      const snapshot = useStore();
      const isDark = detectIsDarkTheme();
      const panelRef = React.useRef(null);
      const primaryRef = React.useRef(null);
      const textareaRef = React.useRef(null);
      const isHoveredRef = React.useRef(false);
      const previewLimitRef = React.useRef(2);
      const [copied, setCopied] = React.useState("");
      const [showDetails, setShowDetails] = React.useState(false);
      const [showDiagnostics, setShowDiagnostics] = React.useState(false);
      const [identityName, setIdentityName] = React.useState("");
      const [identityEmail, setIdentityEmail] = React.useState("");
      const [refreshSpin, setRefreshSpin] = React.useState(false);
      const pickerMode = snapshot.pickerMode;
      const pickerQuery = snapshot.pickerQuery ?? "";
      const setPickerMode = (val) => store.set({ pickerMode: val, selectedSearchIndex: -1 });
      const setPickerQuery = (val) => {
        const nextVal = String(val ?? "");
        if (!nextVal.trim()) {
          store.set({ pickerQuery: nextVal, searchResults: null, searchLoading: false, searchExecutedQuery: "", selectedSearchIndex: -1 });
        } else {
          store.set({ pickerQuery: nextVal, selectedSearchIndex: -1 });
        }
      };
      const triggerManualRefresh = () => {
        if (snapshot.busy) return;
        setRefreshSpin(true);
        const timer = setTimeout(() => setRefreshSpin(false), 500);
        timer?.unref?.();
        fetchState({ fresh: true });
        if (pickerQuery.trim()) {
          searchMails(pickerQuery.trim());
        }
      };

      React.useEffect(() => {
        if (!snapshot.open) {
          return undefined;
        }
        let rafId = null;
        const applyAnchor = () => {
          rafId = null;
          const rect = measureAnchorRect();
          const nextWidth = typeof window !== "undefined" && Number.isFinite(window.innerWidth) && window.innerWidth > 0
            ? window.innerWidth
            : 1280;
          const prev = store.anchorRect;
          const rectChanged = Boolean(rect) && (!prev || prev.left !== rect.left || prev.bottom !== rect.bottom || prev.maxHeight !== rect.maxHeight);
          const widthChanged = store.viewportWidth !== nextWidth;
          if (!rectChanged && !widthChanged) {
            return;
          }
          const patch = {};
          if (rectChanged) patch.anchorRect = rect;
          if (widthChanged) patch.viewportWidth = nextWidth;
          store.set(patch);
        };
        const scheduleSync = (event) => {
          // Ignore scroll events originating inside the panel (e.g., focus mail list scrolling)
          if (event?.type === "scroll" && event?.target && panelRef.current?.contains?.(event.target)) {
            return;
          }
          if (rafId !== null) return;
          if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
            rafId = window.requestAnimationFrame(applyAnchor);
          } else {
            applyAnchor();
          }
        };
        applyAnchor();
        const scrollOpts = { capture: true, passive: true };
        const resizeOpts = { passive: true };
        if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
          window.addEventListener("resize", scheduleSync, resizeOpts);
          window.addEventListener("scroll", scheduleSync, scrollOpts);
        }
        return () => {
          if (rafId !== null && typeof window !== "undefined" && typeof window.cancelAnimationFrame === "function") {
            window.cancelAnimationFrame(rafId);
          }
          if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
            window.removeEventListener("resize", scheduleSync, resizeOpts);
            window.removeEventListener("scroll", scheduleSync, scrollOpts);
          }
        };
      }, [snapshot.open]);

      // Initial focus effect: ONLY runs when snapshot.open transitions to true/false.
      // Focuses the dialog container itself (or primary setup button) so opening the
      // panel never draws a stray focus box on the header refresh button while keeping
      // single-key shortcuts (1-5, O, C, D, A, K, R, P, /) active immediately.
      React.useEffect(() => {
        if (!snapshot.open) return undefined;
        const previous = typeof document !== "undefined" ? document.activeElement : null;
        const panel = panelRef.current;
        if (primaryRef.current) {
          primaryRef.current.focus?.();
        } else if (!store.pinned) {
          const first = panel?.querySelector?.("input:not([disabled]), button:not([disabled]), a[href], [tabindex]:not([tabindex='-1'])");
          (panel ?? first)?.focus?.();
        }
        return () => {
          if (!store.pinned) {
            previous?.focus?.();
          }
        };
      }, [snapshot.open]);

      // When transitioning into secondary pickerMode, focus its search input.
      React.useEffect(() => {
        if (!snapshot.open || !pickerMode) return undefined;
        const searchInput = panelRef.current?.querySelector?.('[data-picker-input="true"]');
        searchInput?.focus?.();
        return undefined;
      }, [snapshot.open, pickerMode]);

      // Keep keyboard-selected mail row scrolled into view inside the internal list container.
      React.useEffect(() => {
        if (!snapshot.open || snapshot.selectedSearchIndex < 0) return undefined;
        const selectedEl = panelRef.current?.querySelector?.('[data-focus-mail-selected="true"], [data-mail-picker-selected="true"]');
        if (selectedEl && typeof selectedEl.scrollIntoView === "function") {
          try { selectedEl.scrollIntoView({ block: "nearest" }); } catch { /* ignore */ }
        }
        return undefined;
      }, [snapshot.open, snapshot.selectedSearchIndex, pickerMode]);

      // Debounced backend keyword search whenever pickerQuery is non-empty.
      React.useEffect(() => {
        if (!snapshot.open) return undefined;
        const q = pickerQuery.trim();
        if (!q) return undefined;
        const controller = new AbortController();
        const timer = setTimeout(() => {
          searchMails(q, { signal: controller.signal });
        }, 80);
        timer?.unref?.();
        return () => {
          clearTimeout(timer);
          controller.abort();
        };
      }, [snapshot.open, pickerQuery]);

      React.useEffect(() => {
        if (!snapshot.open) return undefined;
        const panel = panelRef.current;
        let focusTimer = null;

        const onKeyDown = (event) => {
          const activeEl = typeof document !== "undefined" ? document.activeElement : null;
          const focusInsidePanel = Boolean(panel?.contains?.(activeEl));
          const activeIsEditable = isEditableElement(activeEl);

          // Never hijack any keystrokes when the user is typing in the host chat composer
          // or any editable element outside the panel.
          if (!focusInsidePanel && activeIsEditable) {
            return;
          }

          if (event.key === "Escape") {
            if (store.pinned && !focusInsidePanel && !isHoveredRef.current && !pickerMode && pickerQuery.trim() === "" && !store.focusExpanded) {
              return;
            }
            event.preventDefault();
            if (pickerMode) {
              setPickerMode(null);
              setPickerQuery("");
            } else if (pickerQuery.trim() !== "") {
              setPickerQuery("");
            } else if (store.focusExpanded) {
              store.set({ focusExpanded: false });
            } else {
              closePanel();
            }
            return;
          }
          // Scoped single-key shortcuts when panel has focus or is hovered and activeElement is not editable
          const hasPanelFocus = focusInsidePanel || isHoveredRef.current;
          if (hasPanelFocus && !activeIsEditable && !event.altKey) {
            const tryFocusSearchInput = () => {
              const searchInput = panel?.querySelector?.('[data-picker-input="true"]');
              const canRevealSearch = Boolean(searchInput) || (isLocalWebuiReady(store.data) && store.minimalTab !== "focus");
              if (!canRevealSearch) return false;
              event.preventDefault();
              if (store.minimalTab !== "focus") store.set({ minimalTab: "focus" });
              if (searchInput && typeof searchInput.focus === "function") {
                searchInput.focus();
              } else {
                if (focusTimer !== null) clearTimeout(focusTimer);
                focusTimer = setTimeout(() => {
                  focusTimer = null;
                  panel?.querySelector?.('[data-picker-input="true"]')?.focus?.();
                }, 0);
                focusTimer?.unref?.();
              }
              return true;
            };
            if ((event.metaKey || event.ctrlKey) && (event.key === "f" || event.key === "F")) {
              if (tryFocusSearchInput()) return;
            }
            if (!event.metaKey && !event.ctrlKey) {
              if (pickerMode) {
                const num = Number(event.key);
                if (num >= 1 && num <= 8) {
                  const candidates = filteredRecentMails();
                  if (candidates[num - 1]) {
                    event.preventDefault();
                    selectMailForPrompt(candidates[num - 1], pickerMode);
                  }
                  return;
                }
              } else {
                if (event.key === "1") { event.preventDefault(); runPromptCard(1); return; }
                if (event.key === "2") { event.preventDefault(); runPromptCard(2); return; }
                if (event.key === "3") { event.preventDefault(); runPromptCard(3); return; }
                if (event.key === "4") { event.preventDefault(); runPromptCard(4); return; }
                if (event.key === "5") { event.preventDefault(); runPromptCard(5); return; }
              }
              if (event.key === "o" || event.key === "O") {
                event.preventDefault();
                const url = buildViewUrl(store.data?.webui?.url, "today");
                if (url) openWebuiView(url);
                return;
              }
              if (event.key === "c" || event.key === "C") {
                event.preventDefault();
                const url = buildViewUrl(store.data?.webui?.url, "compose");
                if (url) openWebuiView(url);
                return;
              }
              if (event.key === "d" || event.key === "D") {
                event.preventDefault();
                const url = buildViewUrl(store.data?.webui?.url, "drafts");
                if (url) openWebuiView(url);
                return;
              }
              if (event.key === "a" || event.key === "A") {
                event.preventDefault();
                const url = buildViewUrl(store.data?.webui?.url, "actions");
                if (url) openWebuiView(url);
                return;
              }
              if (event.key === "k" || event.key === "K") {
                event.preventDefault();
                const url = buildViewUrl(store.data?.webui?.url, "knowledge");
                if (url) openWebuiView(url);
                return;
              }
              if (event.key === "p" || event.key === "P") {
                event.preventDefault();
                const nextPinned = !store.pinned;
                store.set({ pinned: nextPinned });
                if (nextPinned) focusHostComposer();
                return;
              }
              if (event.key === "r" || event.key === "R") {
                event.preventDefault();
                triggerManualRefresh();
                return;
              }
              if (event.key === "/") {
                if (tryFocusSearchInput()) return;
              }
              if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                const searchInput = panel?.querySelector?.('[data-picker-input="true"]');
                if (!searchInput) return;
                const liveRecentMails = Array.isArray(store.data?.recent_mails) ? store.data.recent_mails : [];
                const visibleMails = pickerMode
                  ? filteredRecentMails()
                  : (pickerQuery.trim()
                    ? filteredRecentMails()
                    : (store.focusExpanded
                      ? liveRecentMails.slice(0, 8)
                      : liveRecentMails.slice(0, previewLimitRef.current)));
                if (visibleMails.length > 0) {
                  event.preventDefault();
                  const currIdx = Number.isInteger(store.selectedSearchIndex) ? store.selectedSearchIndex : -1;
                  const nextIdx = event.key === "ArrowDown"
                    ? Math.min(visibleMails.length - 1, currIdx + 1)
                    : Math.max(-1, currIdx - 1);
                  store.set({ selectedSearchIndex: nextIdx });
                  searchInput.focus?.();
                  return;
                }
              }
            }
          }
          if (event.key !== "Tab" || !panel?.querySelectorAll) return;
          if (store.pinned && !focusInsidePanel) return;
          const focusable = [...panel.querySelectorAll("input:not([disabled]), button:not([disabled]), a[href], textarea, [tabindex]:not([tabindex='-1'])")];
          if (focusable.length === 0) return;
          const current = document.activeElement;
          const index = focusable.indexOf(current);
          if (index === -1) {
            event.preventDefault();
            focusable[event.shiftKey ? focusable.length - 1 : 0].focus();
          } else if (event.shiftKey && (index <= 0 || current === panel)) {
            event.preventDefault();
            focusable[focusable.length - 1].focus();
          } else if (!event.shiftKey && index === focusable.length - 1) {
            event.preventDefault();
            focusable[0].focus();
          }
        };
        document?.addEventListener?.("keydown", onKeyDown, true);
        return () => {
          if (focusTimer !== null) clearTimeout(focusTimer);
          document?.removeEventListener?.("keydown", onKeyDown, true);
        };
      }, [snapshot.open, pickerMode, pickerQuery]);

      React.useEffect(() => {
        if (!snapshot.open) return undefined;
        const controller = new AbortController();
        let disposed = false;
        let timer = null;
        const load = async (isInitial = false) => {
          if (store.busy) return;
          if (typeof document !== "undefined" && document.hidden) return;
          if (!isInitial && stateInflight !== null) return;
          await fetchState({ signal: controller.signal, fresh: isInitial });
        };
        const schedule = () => {
          if (disposed) return;
          timer = setTimeout(async () => {
            if (disposed) return;
            try { await load(false); } catch { /* handled inside fetchState */ }
            schedule();
          }, 2_000);
        };
        Promise.resolve(load(true)).catch(() => {}).finally(schedule);
        return () => {
          disposed = true;
          if (timer !== null) clearTimeout(timer);
          controller.abort();
        };
      }, [snapshot.open]);

      React.useEffect(() => {
        if (snapshot.promptFallbackText && textareaRef.current) {
          try { textareaRef.current.select(); } catch { /* ignore */ }
        }
      }, [snapshot.promptFallbackText]);

      if (!snapshot.open) return null;
      const data = snapshot.data;
      const action = data?.next_action ?? { code: "UNKNOWN" };
      const command = commandText();
      const guide = typeof data?.guide_url === "string" && isGuideUrl(data.guide_url) ? data.guide_url : null;
      const notifications = notificationItems(data);
      const busy = Boolean(snapshot.busy);
      const isPinned = Boolean(snapshot.pinned);
      const primaryLabel = busy
        ? (action.code === "LOGIN" ? t("browserLoginRunning") : t("setupRunning"))
        : primaryText(action.code);

      const approvedDrafts = data?.notifications?.approved_draft ?? 0;
      const pendingDrafts = data?.notifications?.draft ?? 0;
      const isSessionStale = data?.runtime?.state === "ready" && data?.webui?.state === "running" && (data?.session?.state === "stale" || data?.session?.state === "login_required");
      const hasLocalWebui = isLocalWebuiReady(data);
      const dshShellAvailable = data?.agent?.cli?.dsh_shell === "available";
      const recentMails = Array.isArray(data?.recent_mails) ? data.recent_mails : [];
      // A locked-version failure names the loaded plugin and the on-disk
      // product; a host that sends only the code still gets the full guidance.
      const migration = data?.pending_install?.migration_handoff ?? snapshot.notice?.migration_handoff;
      const migrationUnverified = action.code === "MIGRATION_UNVERIFIED";
      const runtimeMismatch = !migration && !migrationUnverified && data?.runtime?.code === "VERSION_MISMATCH"
        ? {
          running: typeof data.runtime.running_version === "string" && data.runtime.running_version !== "" ? data.runtime.running_version : null,
          disk: typeof data.runtime.disk_version === "string" && data.runtime.disk_version !== "" ? data.runtime.disk_version : null,
        }
        : null;

      const isRefreshing = Boolean(snapshot.refreshing || refreshSpin);
      const anchor = snapshot.anchorRect ?? measureAnchorRect();
      const trimmedGlobalQuery = pickerQuery.trim();
      const isGlobalSearching = trimmedGlobalQuery.length > 0;
      const hasUnsupportedConfigBanner = Boolean(data?.agent?.config_issues?.includes("CONFIG_UNSUPPORTED_FIELDS"));
      let activeDiag = null;
      if (isSessionStale) {
        activeDiag = {
          key: "session_stale",
          text: t("sessionStaleWarning"),
          actionLabel: busy ? t("browserLoginOpening") : t("browserLogin"),
          actionDisabled: busy,
          onAction: () => postAction({ action: "login" }),
        };
      } else if (hasLocalWebui && data?.agent?.skill_effective === false) {
        activeDiag = {
          key: "skill_conflict",
          text: t("skillConflictWarning"),
          actionLabel: t("btnVerifyCli"),
          onAction: () => sendPromptToComposer(t("promptVerifyCli")),
        };
      } else if (hasLocalWebui && !dshShellAvailable && (data?.agent?.cli?.host_path === "missing" || data?.agent?.cli?.host_path === "different_runtime")) {
        activeDiag = {
          key: `cli_${data.agent.cli.host_path}`,
          text: t(data.agent.cli.host_path === "missing" ? "agentCliMissing" : "agentCliDifferent"),
          actionLabel: t("btnVerifyCli"),
          onAction: () => sendPromptToComposer(t("promptVerifyCli")),
        };
      } else if (hasLocalWebui && data?.agent?.skill_effective === true && data?.agent?.skill_in_sync === false) {
        activeDiag = {
          key: "skill_outdated",
          text: t("skillOutdatedWarning"),
        };
      }
      const visibleDiag = activeDiag && snapshot.dismissedDiagKey !== activeDiag.key ? activeDiag : null;
      const bannerCount = (runtimeMismatch !== null ? 2 : 0)
        + (hasUnsupportedConfigBanner ? 1 : 0)
        + (visibleDiag ? 1 : 0)
        + (approvedDrafts > 0 || pendingDrafts > 0 ? 1 : 0)
        + (snapshot.notice || migration || migrationUnverified ? 1 : 0)
        + (snapshot.lastError ? 1 : 0);
      const viewportWidth = typeof window !== "undefined" && Number.isFinite(window.innerWidth) && window.innerWidth > 0
        ? window.innerWidth
        : 1280;
      const layout = resolvePanelLayout({
        maxHeight: anchor ? anchor.maxHeight : PANEL_MAX_HEIGHT,
        viewportWidth,
        bannerCount,
        isSearching: isGlobalSearching,
        pickerMode,
        focusExpanded: Boolean(snapshot.focusExpanded),
        scopeExpanded: Boolean(snapshot.scopeExpanded),
        hasFallbackBox: Boolean(snapshot.promptFallbackText),
        hasExpandedSetupDetails: !hasLocalWebui && (showDetails || showDiagnostics),
      });
      previewLimitRef.current = layout.maxFocusPreviewItems;
      const activeMinimalTab = isGlobalSearching
        ? "focus"
        : (snapshot.minimalTab === "shortcuts" ? "shortcuts" : "focus");
      // When pinned, the full-viewport overlay must be pointerEvents: "none" so users
      // can freely click and type in the underlying DSH chat composer input box!
      const dynamicOverlayStyle = {
        ...(anchor ? { ...overlayStyle, padding: `0 0 ${anchor.bottom}px ${anchor.left}px` } : overlayStyle),
        pointerEvents: isPinned ? "none" : "auto",
      };
      const dynamicPanelStyle = {
        ...(anchor ? { ...panelStyle, maxHeight: `${anchor.maxHeight}px` } : panelStyle),
        overflowY: layout.allowOuterScroll ? "auto" : "hidden",
        scrollbarWidth: layout.allowOuterScroll ? "thin" : "none",
        pointerEvents: "auto",
      };

      const primary = () => {
        if (busy) return;
        if (action.code === "OPEN" && isLoopbackUrl(data?.webui?.url)) {
          openWebuiView(data.webui.url);
          if (!isPinned) store.set({ open: false });
          return;
        }
        if (action.code === "SETUP") {
          postSetup();
          return;
        }
        if (action.code === "ONBOARD") {
          postAction({ action: "identity", name: identityName, email: identityEmail });
          return;
        }
        if (action.code === "LOGIN") {
          postAction({ action: "login" });
          return;
        }
        if (action.code === "INSTALL_APP") {
          const target = data?.next_action?.download_url ?? data?.download_url ?? data?.guide_url;
          if (typeof target === "string" && /^https?:\/\//u.test(target)) openExternal(target);
          return;
        }
        fetchState({ fresh: true });
      };

      async function copyCommand() {
        const text = command;
        if (text === "") return;
        try {
          await navigator.clipboard.writeText(text);
          setCopied(t("copied"));
          const timer = setTimeout(() => setCopied(""), 2_000);
          timer?.unref?.();
        } catch {
          setCopied(t("copyFailed"));
        }
      }

      function filteredRecentMails() {
        const liveRecentMails = Array.isArray(store.data?.recent_mails) ? store.data.recent_mails : [];
        const q = pickerQuery.trim().toLowerCase();
        if (!q) return liveRecentMails.slice(0, 8);
        const tokens = q.split(/\s+/u).filter(Boolean);
        const matchesQuery = (m) => {
          const haystack = `${m?.subject ?? ""} ${m?.sender ?? ""} #${m?.id ?? ""} ${m?.id ?? ""} ${m?.level ?? ""}`.toLowerCase();
          return tokens.every((tok) => haystack.includes(tok));
        };
        const localMatches = liveRecentMails.filter(matchesQuery);
        if (Array.isArray(snapshot.searchResults)) {
          const exactMatch = String(snapshot.searchExecutedQuery ?? "").toLowerCase() === q;
          const candidateRemote = exactMatch ? snapshot.searchResults : snapshot.searchResults.filter(matchesQuery);
          if (exactMatch || candidateRemote.length > 0) {
            const seen = new Set();
            const merged = [];
            for (const item of [...candidateRemote, ...localMatches]) {
              if (item && !seen.has(String(item.id))) {
                seen.add(String(item.id));
                merged.push(item);
              }
            }
            return merged.slice(0, 8);
          }
        }
        return localMatches.slice(0, 8);
      }

      function insertPickerPrompt(mode, target) {
        const key = PICKER_PROMPT_KEYS[mode] ?? PICKER_PROMPT_KEYS.draft;
        setPickerMode(null);
        setPickerQuery("");
        return sendPromptToComposer(t(key, { target }));
      }

      function selectMailForPrompt(mail, mode) {
        const isSavedReply = mode === "draft" || mode === "draft_only";
        const target = [
          mail?.id && `#${mail.id}`,
          mail?.subject && JSON.stringify(mail.subject),
          mail?.sender && t("promptMailSender", { sender: JSON.stringify(mail.sender) }),
          isSavedReply && mail?.api_mid && `api_mid: ${JSON.stringify(mail.api_mid)}`,
        ].filter(Boolean).join(" ");
        return insertPickerPrompt(mode, target);
      }

      function submitCustomPickerQuery(queryText, mode) {
        const q = String(queryText ?? "").trim();
        if (!q) return;
        return insertPickerPrompt(mode, JSON.stringify(q));
      }

      function insertGenericTemplate(mode) {
        const targetKey = mode === "analyze" || mode === "knowledge" ? "promptAnalysisKeyword" : "promptMailKeyword";
        return insertPickerPrompt(mode, t(targetKey));
      }

      function activeScopeLabels() {
        const timeMap = {
          today: t("scopeToday"),
          "3days": t("scope3Days"),
          week: t("scopeWeek"),
          unread: t("scopeUnread"),
        };
        const filterMap = {
          p0p1: t("filterP0P1"),
          p0: t("filterP0Only"),
          attachment: t("filterAttachments"),
        };
        return {
          timeText: timeMap[snapshot.activeScopeTime] ?? t("scopeToday"),
          filterText: filterMap[snapshot.activeScopeFilter] ?? t("filterP0P1"),
        };
      }

      function runPromptCard(cardNumber) {
        if (cardNumber === 1) {
          return sendPromptToComposer(t("promptBriefRequest", activeScopeLabels()));
        }
        if (cardNumber === 3) {
          return sendPromptToComposer(t("promptAuditTodosRequest"));
        }
        const mode = { 2: "analyze", 4: "knowledge", 5: "draft" }[cardNumber];
        if (!mode) return;
        if (mode !== "knowledge" && recentMails.length === 0) return insertGenericTemplate(mode);
        setPickerMode(mode);
        setPickerQuery("");
      }

      function renderSteptrail() {
        const steps = [
          { key: "runtime", label: t("stepRuntime"), ready: data?.runtime?.state === "ready" },
          { key: "onboard", label: t("stepOnboard"), ready: data?.configuration?.state === "ready" },
          { key: "login", label: t("stepLogin"), ready: data?.session?.state === "ready" },
          { key: "webui", label: t("stepWebui"), ready: data?.webui?.state === "running" },
        ];
        return h("div", { style: steptrailContainerStyle },
          steps.map((step, index) => {
            const isCompleted = step.ready;
            const isCurrent = !isCompleted && steps.slice(0, index).every((s) => s.ready);
            let pillBg = "var(--dsh-bg-subtle, var(--dsw-alias-bg-layer-2))";
            let pillBorder = "1px solid var(--dsh-border-subtle, var(--dsw-alias-border-l1))";
            let pillColor = "var(--dsh-text-tertiary, var(--dsw-alias-label-tertiary))";
            let iconText = String(index + 1);
            if (isCompleted) {
              pillBg = "var(--dsh-badge-success-bg, color-mix(in srgb, var(--dsw-alias-state-success-primary) 14%, transparent))";
              pillBorder = "1px solid var(--dsh-badge-success-border, color-mix(in srgb, var(--dsw-alias-state-success-primary) 28%, transparent))";
              pillColor = "var(--dsh-text-success, var(--dsw-alias-state-success-primary))";
              iconText = "✓";
            } else if (isCurrent) {
              pillBg = "var(--dsh-badge-brand-bg, color-mix(in srgb, var(--dsw-alias-brand-primary) 15%, transparent))";
              pillBorder = "1px solid var(--dsh-badge-brand-border, color-mix(in srgb, var(--dsw-alias-brand-primary) 32%, transparent))";
              pillColor = "var(--dsh-text-brand, var(--dsw-alias-brand-primary))";
            }
            return React.Fragment ? h(React.Fragment, { key: step.key },
              index > 0 ? h("div", {
                style: {
                  flex: "1 1 0%", height: 1.5, margin: "0 7px", borderRadius: 999,
                  background: isCompleted ? "var(--dsh-text-success, var(--dsw-alias-state-success-primary))" : "var(--dsh-border-strong, var(--dsw-alias-border-l2))",
                  opacity: isCompleted ? 0.65 : 0.45,
                },
              }) : null,
              h("div", {
                style: {
                  display: "inline-flex", alignItems: "center", gap: 5,
                  color: (isCompleted || isCurrent)
                    ? "var(--dsh-text-primary, var(--dsw-alias-label-primary))"
                    : "var(--dsh-text-tertiary, var(--dsw-alias-label-tertiary))",
                  fontSize: 11.5, fontWeight: isCurrent ? 600 : 500,
                },
              },
                h("span", {
                  style: {
                    width: 18, height: 18, borderRadius: "50%", display: "inline-flex",
                    alignItems: "center", justifyContent: "center", fontSize: 10.5,
                    background: pillBg, border: pillBorder, color: pillColor, fontWeight: 650,
                    fontVariantNumeric: "tabular-nums",
                  },
                }, iconText),
                h("span", null, step.label),
              ),
            ) : h("div", { key: step.key, style: { display: "inline-flex", alignItems: "center", gap: 4 } }, step.label);
          }),
        );
      }

      // Zone 3 (Bottom): Clearly labeled external 原生 App navigation dock so users
      // never confuse external browser links with in-panel tabs.
      function renderQuickLaunchBar() {
        if (!data?.webui?.url) return null;
        const dockItems = [
          { key: "today", label: t("dockToday"), shortcut: "O", icon: sunGlyph(12) },
          { key: "compose", label: t("dockCompose"), shortcut: "C", icon: composeGlyph(12) },
          { key: "drafts", label: t("dockDrafts"), shortcut: "D", icon: folderGlyph(12) },
          { key: "actions", label: t("dockActions"), shortcut: "A", icon: actionGlyph(12) },
          { key: "knowledge", label: t("dockKnowledge"), shortcut: "K", icon: bookGlyph(12) },
        ];

        const effectiveDockWrapperStyle = layout.hideDockTitle
          ? { ...dockSectionWrapperStyle, marginTop: 6, paddingTop: 5 }
          : dockSectionWrapperStyle;
        const effectiveDockButtonStyle = layout.isNarrow
          ? { ...dockButtonStyle, padding: "4px 4px", gap: 3.5 }
          : layout.density === "minimal"
            ? { ...dockButtonStyle, padding: "4px 5px", fontSize: 11.5 }
            : dockButtonStyle;
        return h("div", { "data-dock-section": "true", style: effectiveDockWrapperStyle },
          !layout.hideDockTitle ? h("div", { style: dockHeaderRowStyle },
            h("div", { style: dockTitleWrapStyle },
              externalLinkGlyph(11),
              h("span", null, t("dockTitle")),
            ),
          ) : null,
          h("div", { style: quickLaunchGridStyle },
            dockItems.map((item) => h("button", {
              key: item.key,
              type: "button",
              "data-dock-view": item.key,
              title: `${item.label} (${item.shortcut})`,
              "aria-label": item.label,
              onClick: () => {
                const url = buildViewUrl(data.webui.url, item.key);
                if (url) {
                  openWebuiView(url);
                  if (!isPinned) closePanel();
                }
              },
              style: effectiveDockButtonStyle,
            },
              h("span", { "data-dock-icon": "true", style: dockIconStyle }, item.icon),
              !layout.hideDockLabels ? h("span", { style: dockLabelStyle }, item.label) : null,
            )),
          ),
        );
      }

      // Zone 1 (Top): Always-visible live mail search + Focus Mail quick-peek list.
      function renderFocusMails() {
        if (!hasLocalWebui || pickerMode) return null;
        const trimmedQuery = pickerQuery.trim();
        const isSearching = trimmedQuery.length > 0;
        const focusExpanded = Boolean(snapshot.focusExpanded);
        const previewLimit = layout.maxFocusPreviewItems;
        const displayedMails = isSearching
          ? filteredRecentMails()
          : (focusExpanded ? recentMails.slice(0, 8) : recentMails.slice(0, previewLimit));
        const selectedIdx = Number.isInteger(snapshot.selectedSearchIndex) ? snapshot.selectedSearchIndex : -1;
        const canOpenWeb = isLoopbackUrl(data?.webui?.url);
        const expandZone1 = isSearching || layout.hideShortcutsForFocusExpand || (layout.useMinimalTabs && focusExpanded);
        const effectiveFocusWrapperStyle = layout.allowOuterScroll
          ? { ...focusSectionWrapperStyle, flex: expandZone1 ? "1 0 auto" : "0 0 auto", overflow: "visible" }
          : expandZone1
            ? { ...focusSectionWrapperStyle, flex: "1 1 auto" }
            : focusSectionWrapperStyle;
        const dynamicListMaxHeight = isSearching
          ? `${Math.max(160, (anchor ? anchor.maxHeight : PANEL_MAX_HEIGHT) - 160)}px`
          : (layout.hideShortcutsForFocusExpand || (layout.useMinimalTabs && focusExpanded))
            ? `${Math.max(160, (anchor ? anchor.maxHeight : PANEL_MAX_HEIGHT) - 140)}px`
            : focusListContainerStyle.maxHeight;
        const effectiveFocusListStyle = expandZone1
          ? {
            ...focusListContainerStyle,
            flex: layout.allowOuterScroll ? "0 0 auto" : "1 1 auto",
            minHeight: layout.allowOuterScroll && displayedMails.length > 0 ? 72 : 0,
            maxHeight: dynamicListMaxHeight,
          }
          : focusListContainerStyle;
        const effectiveSenderStyle = layout.isUltraNarrow
          ? { ...focusRowSenderStyle, maxWidth: 48 }
          : layout.isNarrow
            ? { ...focusRowSenderStyle, maxWidth: 56 }
            : focusRowSenderStyle;

        return h("div", {
          "data-focus-mails": "true",
          id: layout.useMinimalTabs ? "dsh-mail-tabpanel-focus" : undefined,
          role: layout.useMinimalTabs ? "tabpanel" : undefined,
          "aria-labelledby": layout.useMinimalTabs ? "dsh-mail-tab-focus" : undefined,
          style: effectiveFocusWrapperStyle,
        },
          // Always-visible Spotlight-style live search box
          h("div", {
            style: (isSearching || recentMails.length > 0) ? searchWrapperWithMarginStyle : searchWrapperNoMarginStyle,
          },
            h("span", {
              style: snapshot.searchLoading ? searchLeadingIconActiveStyle : searchLeadingIconIdleStyle,
            }, searchGlyph(13)),
            h("input", {
              type: "text",
              "data-picker-input": "true",
              value: pickerQuery,
              placeholder: t("pickerFilterPlaceholder"),
              onChange: (e) => setPickerQuery(e?.target?.value ?? ""),
              onKeyDown: (e) => {
                if (e?.key !== "Escape") {
                  e?.stopPropagation?.();
                }
                if (e?.key === "ArrowDown" && displayedMails.length > 0) {
                  e?.preventDefault?.();
                  store.set({ selectedSearchIndex: Math.min(displayedMails.length - 1, selectedIdx + 1) });
                  return;
                }
                if (e?.key === "ArrowUp") {
                  e?.preventDefault?.();
                  store.set({ selectedSearchIndex: Math.max(-1, selectedIdx - 1) });
                  return;
                }
                if (e?.key === "Enter" && !e?.isComposing && !e?.nativeEvent?.isComposing && e?.keyCode !== 229) {
                  if (selectedIdx >= 0 && displayedMails[selectedIdx]) {
                    e?.preventDefault?.();
                    const targetMail = displayedMails[selectedIdx];
                    if ((e?.metaKey || e?.ctrlKey) && canOpenWeb) {
                      const url = buildMailUrl(data.webui.url, targetMail.id);
                      if (url) {
                        openWebuiView(url);
                        if (!isPinned) closePanel();
                      }
                    } else if (e?.shiftKey) {
                      selectMailForPrompt(targetMail, "draft");
                    } else {
                      selectMailForPrompt(targetMail, "analyze");
                    }
                  } else if (trimmedQuery) {
                    e?.preventDefault?.();
                    submitCustomPickerQuery(trimmedQuery, "analyze");
                  }
                }
              },
              style: mainSearchInputStyle,
            }),
            isSearching
              ? h("button", {
                type: "button",
                "data-search-clear": "true",
                "aria-label": t("close"),
                onClick: () => setPickerQuery(""),
                style: searchClearButtonStyle,
              }, closeGlyph(12))
              : h("span", { "aria-hidden": "true", style: searchKbdHintGroupStyle },
                h("span", { style: searchKbdKeyStyle }, "/"),
                h("span", { style: searchKbdKeyStyle }, "↵"),
              ),
          ),
          // When user types a query, offer 1-click Agent full-text analysis + live matching emails
          isSearching ? h("button", {
            type: "button",
            "data-picker-custom-submit": "true",
            title: t("pickerCustomAnalyze", { query: trimmedQuery }),
            onClick: () => submitCustomPickerQuery(trimmedQuery, "analyze"),
            style: selectedIdx === -1 ? customSubmitRowActiveStyle : customSubmitRowStyle,
          },
            h("span", { style: customSubmitTextWrapStyle },
              h("span", { style: { display: "inline-flex", flex: "0 0 auto" } }, searchGlyph(13)),
              h("span", { style: customSubmitTextStyle }, t("pickerCustomAnalyze", { query: trimmedQuery })),
            ),
            h("span", { style: { display: "inline-flex", flex: "0 0 auto" } }, chevronRightGlyph(12)),
          ) : null,
          !isSearching && recentMails.length > 0 ? h("div", { style: focusSectionHeaderStyle },
            h("div", { style: focusSectionTitleWrapStyle },
              inboxGlyph(13),
              h("span", { style: sectionLabelInlineStyle }, t("focusMailsTitle")),
            ),
            recentMails.length > previewLimit
              ? h("button", {
                type: "button",
                "data-focus-mails-more": "true",
                "aria-expanded": focusExpanded,
                onClick: () => store.set({ focusExpanded: !focusExpanded }),
                style: focusMoreLinkStyle,
              },
                h("span", null, focusExpanded ? t("focusMailsCollapse") : t("focusMailsAll")),
                h("span", {
                  style: {
                    display: "inline-flex",
                    transform: focusExpanded ? "rotate(90deg)" : "none",
                    transition: "transform .16s cubic-bezier(0.2, 0.8, 0.2, 1)",
                  },
                }, chevronRightGlyph(12)),
              )
              : null,
          ) : null,
          isSearching && displayedMails.length === 0
            ? h("div", { style: emptySearchBoxStyle }, t("pickerEmpty"))
            : null,
          displayedMails.length > 0 ? h("div", {
            "data-focus-mails-list": "true",
            style: effectiveFocusListStyle,
          },
            displayedMails.map((mail, idx) => {
              const isRowSelected = selectedIdx === idx;
              const isNewRow = Array.isArray(snapshot.newArrivalMailIds) && snapshot.newArrivalMailIds.includes(String(mail.id));
              const rowBg = isRowSelected
                ? "var(--dsh-badge-brand-bg, color-mix(in srgb, var(--dsw-alias-brand-primary) 13%, transparent))"
                : isNewRow
                  ? "var(--dsh-bg-new-arrival-tint, color-mix(in srgb, var(--dsw-alias-brand-primary) 9%, transparent))"
                  : mail.unread
                    ? "var(--dsh-bg-unread-tint, color-mix(in srgb, var(--dsw-alias-brand-primary) 4%, transparent))"
                    : "transparent";
              return h("div", {
                key: mail.id,
                "data-focus-mail-row": String(mail.id),
                "data-focus-mail-selected": isRowSelected ? "true" : undefined,
                "data-new-arrival-row": isNewRow ? "true" : undefined,
                style: {
                  display: "flex", alignItems: "center", justifyContent: "space-between",
                  gap: layout.isNarrow ? 5 : 8,
                  padding: layout.isNarrow ? "5px 8px" : "5.5px 10px",
                  borderTop: idx > 0 ? "1px solid var(--dsh-border-hairline, var(--dsw-alias-border-l1))" : "none",
                  background: rowBg,
                  boxShadow: isRowSelected ? "inset 2.5px 0 0 0 var(--dsh-border-focus, var(--dsw-alias-brand-primary))" : "none",
                  transition: "background-color .14s ease, box-shadow .14s ease",
                },
              },
                h("button", {
                  type: "button",
                  "data-focus-mail-select": String(mail.id),
                  title: `${mail.sender}: ${mail.subject}${mail.date ? ` (${mail.date})` : ""}`,
                  onClick: (event) => {
                    if ((event?.metaKey || event?.ctrlKey) && canOpenWeb) {
                      const url = buildMailUrl(data.webui.url, mail.id);
                      if (url) {
                        openWebuiView(url);
                        if (!isPinned) closePanel();
                        return;
                      }
                    }
                    selectMailForPrompt(mail, "analyze");
                  },
                  style: focusRowMailBtnStyle,
                },
                  mail.unread ? h("span", {
                    "data-focus-mail-unread": "true",
                    style: unreadDotStyle,
                  }) : null,
                  mail.level ? h("span", {
                    style: mail.level === "P0" ? levelP0BadgeStyle : levelOtherBadgeStyle,
                  }, mail.level) : null,
                  mail.has_attachment ? h("span", {
                    "data-focus-mail-attachment": "true",
                    style: attachmentIconStyle,
                  }, paperclipGlyph(11)) : null,
                  mail.pending_actions > 0 ? h("span", {
                    "data-focus-mail-actions": String(mail.pending_actions),
                    title: `${t("notifyAction")} ${mail.pending_actions}`,
                    style: mailPendingActionsBadgeStyle,
                  }, actionGlyph(10), h("span", null, String(mail.pending_actions))) : null,
                  h("span", { style: effectiveSenderStyle }, mail.sender),
                  h("span", {
                    style: mail.unread ? focusRowSubjectUnreadStyle : focusRowSubjectReadStyle,
                  }, mail.subject),
                  !layout.isNarrow && mail.date ? h("span", {
                    "data-focus-mail-time": "true",
                    style: focusRowTimeStyle,
                  }, formatMailTime(mail.date)) : null,
                ),
                h("div", { style: focusRowActionsStyle },
                  h("button", {
                    type: "button",
                    "data-focus-mail-analyze": String(mail.id),
                    title: t("focusActionAnalyze"),
                    "aria-label": t("focusActionAnalyze"),
                    onClick: () => selectMailForPrompt(mail, "analyze"),
                    style: layout.isUltraNarrow ? { ...compactAnalyzeButtonStyle, padding: "2px 5px" } : compactAnalyzeButtonStyle,
                  }, layout.isUltraNarrow ? searchGlyph(11) : t("focusActionAnalyze")),
                  h("button", {
                    type: "button",
                    "data-focus-mail-draft": String(mail.id),
                    title: t("focusActionDraft"),
                    "aria-label": t("focusActionDraft"),
                    onClick: () => selectMailForPrompt(mail, "draft"),
                    style: layout.isUltraNarrow ? { ...compactActionButtonStyle, padding: "2px 5px" } : compactActionButtonStyle,
                  }, layout.isUltraNarrow ? draftGlyph(11) : t("focusActionDraft")),
                  canOpenWeb ? h("button", {
                    type: "button",
                    "data-focus-mail-open": String(mail.id),
                    title: t("openMailInWebui"),
                    "aria-label": t("openMailInWebui"),
                    onClick: () => {
                      const url = buildMailUrl(data.webui.url, mail.id);
                      if (url) {
                        openWebuiView(url);
                        if (!isPinned) closePanel();
                      }
                    },
                    style: compactOpenButtonStyle,
                  }, externalLinkGlyph(11)) : null,
                ),
              );
            }),
          ) : null,
          (layout.hideShortcutsForSearch && !layout.useMinimalTabs) ? h("div", {
            "data-search-return-shortcuts": "true",
            style: searchReturnBarStyle,
          },
            h("button", {
              type: "button",
              onClick: () => setPickerQuery(""),
              style: searchReturnButtonStyle,
            }, chevronLeftGlyph(11), h("span", null, t("searchReturnShortcuts"))),
            !layout.isNarrow ? h("span", { style: searchReturnHintStyle }, t("searchReturnShortcutsHint")) : null,
          ) : null,
        );
      }

      function renderScopeBar() {
        const timeOptions = [
          { key: "today", label: t("scopeToday") },
          { key: "3days", label: t("scope3Days") },
          { key: "week", label: t("scopeWeek") },
          { key: "unread", label: t("scopeUnread") },
        ];
        const filterOptions = [
          { key: "p0p1", label: t("filterP0P1") },
          { key: "p0", label: t("filterP0Only") },
          { key: "attachment", label: t("filterAttachments") },
        ];
        const effectiveScopeBarStyle = (layout.isNarrow || activeLocale() === "en")
          ? { ...scopeBarWrapperStyle, flexWrap: "wrap", rowGap: 4 }
          : scopeBarWrapperStyle;
        return h("div", { "data-scope-bar": "true", style: effectiveScopeBarStyle },
          h("div", { role: "group", "aria-label": t("scopePillsLabel"), style: scopeContainerStyle },
            timeOptions.map((opt) => {
              const active = snapshot.activeScopeTime === opt.key;
              return h("button", {
                key: opt.key,
                type: "button",
                "data-scope-time": opt.key,
                "aria-pressed": active,
                onClick: () => store.set({ activeScopeTime: opt.key }),
                style: pillButtonStyle(active),
              }, opt.label);
            }),
          ),
          h("div", { role: "group", style: scopeContainerStyle },
            filterOptions.map((opt) => {
              const active = snapshot.activeScopeFilter === opt.key;
              return h("button", {
                key: opt.key,
                type: "button",
                "data-scope-filter": opt.key,
                "aria-pressed": active,
                onClick: () => store.set({ activeScopeFilter: opt.key }),
                style: pillButtonStyle(active),
              }, opt.label);
            }),
          ),
        );
      }

      function renderRelayBanner() {
        const effectiveRelayRowStyle = layout.isNarrow
          ? { ...flexBetweenGap8Style, flexWrap: "wrap", rowGap: 5 }
          : flexBetweenGap8Style;
        const effectiveRelayTitleStyle = (color) => (layout.isNarrow
          ? { ...relayBannerTitleStyle, minWidth: 140, color }
          : { ...relayBannerTitleStyle, color });
        if (approvedDrafts > 0) {
          return h("div", { style: approvedRelayCardStyle },
            h("div", { style: effectiveRelayRowStyle },
              h("div", { style: effectiveRelayTitleStyle("var(--dsh-text-success, var(--dsw-alias-state-success-primary))") },
                sendGlyph(13),
                h("span", { style: relayBannerTitleTextStyle, title: `${approvedDrafts} ${t("approvedRelayTitle")}` }, `${approvedDrafts} ${t("approvedRelayTitle")}`),
              ),
              h("div", { style: relayBannerActionsStyle },
                h("button", {
                  type: "button",
                  onClick: () => {
                    const url = buildViewUrl(data?.webui?.url, "drafts");
                    if (url) openWebuiView(url);
                  },
                  "data-dsh-btn": "primary",
                  style: relayPrimaryButtonStyle,
                }, h("span", null, t("btnViewDrafts")), externalLinkGlyph(11)),
              ),
            ),
            h("div", { style: { marginTop: 4, fontSize: 12 } }, t("approvedRelayGuide")),
          );
        }
        if (pendingDrafts > 0) {
          return h("div", { style: pendingRelayCardStyle },
            h("div", { style: effectiveRelayRowStyle },
              h("div", { style: effectiveRelayTitleStyle("var(--dsh-text-warn, var(--dsw-alias-state-warn-primary))") },
                draftGlyph(13),
                h("span", { style: relayBannerTitleTextStyle, title: `${pendingDrafts} ${t("awaitingApprovalTitle")}` }, `${pendingDrafts} ${t("awaitingApprovalTitle")}`),
              ),
              h("div", { style: relayBannerActionsStyle },
                h("button", {
                  type: "button",
                  onClick: () => sendPromptToComposer(t("promptExplainDiff")),
                  style: linkButtonStyle,
                }, t("btnExplainDiff")),
                h("button", {
                  type: "button",
                  "data-dsh-btn": "primary",
                  onClick: () => {
                    const url = buildViewUrl(data?.webui?.url, "drafts");
                    if (url) openWebuiView(url);
                  },
                  style: relayPrimaryButtonStyle,
                }, h("span", null, t("btnGoDrafts")), externalLinkGlyph(11)),
              ),
            ),
          );
        }
        return null;
      }

      function renderMailPicker() {
        const items = filteredRecentMails();
        const title = pickerMode === "analyze"
          ? t("pickerTitleAnalyze")
          : pickerMode === "knowledge"
            ? t("pickerTitleKnowledge")
            : t("pickerTitleDraft");
        const titleIcon = pickerMode === "analyze"
          ? searchGlyph(13)
          : pickerMode === "knowledge"
            ? bookGlyph(13)
            : mailGlyph(13);
        const placeholder = pickerMode === "knowledge"
          ? t("pickerKnowledgePlaceholder")
          : t("pickerFilterPlaceholder");
        const trimmedQuery = pickerQuery.trim();
        const customActionText = trimmedQuery
          ? (pickerMode === "analyze"
            ? t("pickerCustomAnalyze", { query: trimmedQuery })
            : pickerMode === "knowledge"
              ? t("pickerCustomKnowledge", { query: trimmedQuery })
              : t("pickerCustomDraft", { query: trimmedQuery }))
          : "";
        const selectedIdx = Number.isInteger(snapshot.selectedSearchIndex) ? snapshot.selectedSearchIndex : -1;
        const canOpenWeb = isLoopbackUrl(data?.webui?.url);
        const effectivePickerWrapperStyle = layout.allowOuterScroll
          ? { ...pickerSectionWrapperStyle, flex: "1 0 auto", overflow: "visible" }
          : pickerSectionWrapperStyle;
        const dynamicPickerMaxHeight = `${Math.max(120, (anchor ? anchor.maxHeight : PANEL_MAX_HEIGHT) - 180)}px`;
        const effectivePickerListStyle = layout.allowOuterScroll
          ? { ...pickerListContainerStyle, flex: "0 0 auto", minHeight: items.length > 0 ? 72 : 0, maxHeight: "none", overflowY: "visible" }
          : { ...pickerListContainerStyle, flex: "1 1 auto", maxHeight: dynamicPickerMaxHeight };
        const effectivePickerSenderStyle = layout.isNarrow
          ? { ...pickerSenderStyle, maxWidth: 56 }
          : pickerSenderStyle;
        const effectivePickerDraftBtnStyle = layout.isNarrow
          ? { ...pickerDraftSecondaryBtnStyle, padding: "0 6px", fontSize: 11 }
          : pickerDraftSecondaryBtnStyle;

        return h("div", { style: effectivePickerWrapperStyle },
          h("div", { style: { display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: layout.isNarrow ? "wrap" : "nowrap", gap: 6, marginBottom: 6, flex: "0 0 auto", minWidth: 0 } },
            h("div", { style: { display: "flex", alignItems: "center", gap: 7, minWidth: 0 } },
              h("button", {
                type: "button",
                onClick: () => { setPickerMode(null); setPickerQuery(""); },
                style: pickerBackButtonStyle,
              }, chevronLeftGlyph(12), h("span", null, t("pickerBack"))),
              h("span", { style: { color: "var(--dsh-text-secondary, var(--dsw-alias-label-secondary))", display: "inline-flex", alignItems: "center", flex: "0 0 auto" } }, titleIcon),
              h("span", { style: { fontSize: 12.5, fontWeight: 600, color: "var(--dsh-text-primary, var(--dsw-alias-label-primary))", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, title),
            ),
            h("button", {
              type: "button",
              onClick: () => insertGenericTemplate(pickerMode),
              style: { ...linkWithIconStyle, whiteSpace: "nowrap", flex: "0 0 auto" },
            }, h("span", null, t("pickerUseTemplate")), chevronRightGlyph(11)),
          ),
          h("div", { style: searchWrapperWithMarginStyle },
            h("span", { style: searchLeadingIconIdleStyle }, searchGlyph(13)),
            h("input", {
              type: "text",
              "data-picker-input": "true",
              value: pickerQuery,
              placeholder,
              onChange: (e) => setPickerQuery(e?.target?.value ?? ""),
              onKeyDown: (e) => {
                if (e?.key !== "Escape") {
                  e?.stopPropagation?.();
                }
                if (e?.key === "ArrowDown" && items.length > 0) {
                  e?.preventDefault?.();
                  store.set({ selectedSearchIndex: Math.min(items.length - 1, selectedIdx + 1) });
                  return;
                }
                if (e?.key === "ArrowUp") {
                  e?.preventDefault?.();
                  store.set({ selectedSearchIndex: Math.max(-1, selectedIdx - 1) });
                  return;
                }
                if (e?.key === "Enter" && !e?.isComposing && !e?.nativeEvent?.isComposing && e?.keyCode !== 229) {
                  if (selectedIdx >= 0 && items[selectedIdx]) {
                    e?.preventDefault?.();
                    selectMailForPrompt(items[selectedIdx], pickerMode);
                  } else if (trimmedQuery) {
                    e?.preventDefault?.();
                    submitCustomPickerQuery(trimmedQuery, pickerMode);
                  }
                }
              },
              style: pickerSearchInputStyle,
            }),
            trimmedQuery
              ? h("button", {
                type: "button",
                "data-search-clear": "true",
                "aria-label": t("close"),
                onClick: () => setPickerQuery(""),
                style: searchClearButtonStyle,
              }, closeGlyph(12))
              : h("span", { "aria-hidden": "true", style: pickerSearchEnterHintStyle }, "↵"),
          ),
          trimmedQuery ? h("button", {
            type: "button",
            "data-picker-custom-submit": "true",
            title: customActionText,
            onClick: () => submitCustomPickerQuery(trimmedQuery, pickerMode),
            style: selectedIdx === -1 ? customSubmitRowActiveStyle : customSubmitRowStyle,
          },
            h("span", { style: customSubmitTextWrapStyle },
              h("span", { style: { display: "inline-flex", flex: "0 0 auto" } }, titleIcon),
              h("span", { style: customSubmitTextStyle }, customActionText),
            ),
            h("span", { style: { display: "inline-flex", flex: "0 0 auto" } }, chevronRightGlyph(12)),
          ) : null,
          items.length === 0
            ? h("div", { style: emptyPickerBoxStyle }, t("pickerEmpty"))
            : h("div", {
              "data-mail-picker-list": "true",
              style: effectivePickerListStyle,
            },
              items.map((mail, idx) => {
                const isRowSelected = selectedIdx === idx;
                return h("div", {
                  key: mail.id,
                  style: { display: "flex", alignItems: "stretch", gap: 5, minWidth: 0 },
                },
                  h("button", {
                    type: "button",
                    "data-mail-picker-item": String(mail.id),
                    "data-mail-picker-selected": isRowSelected ? "true" : undefined,
                    title: `${mail.sender}: ${mail.subject} (#${mail.id}${mail.date ? `, ${mail.date}` : ""})`,
                    onClick: () => selectMailForPrompt(mail, pickerMode),
                    style: isRowSelected ? pickerRowButtonSelectedStyle : pickerRowButtonStyle,
                  },
                    h("div", { style: { display: "flex", alignItems: "center", gap: 6, minWidth: 0, flex: "1 1 auto" } },
                      mail.unread ? h("span", {
                        "data-mail-unread": "true",
                        style: unreadDotStyle,
                      }) : null,
                      mail.level ? h("span", {
                        style: mail.level === "P0" ? levelP0BadgeStyle : levelOtherBadgeStyle,
                      }, mail.level) : null,
                      mail.has_attachment ? h("span", { style: attachmentIconStyle }, paperclipGlyph(11)) : null,
                      h("span", { style: effectivePickerSenderStyle }, mail.sender),
                      h("span", {
                        style: mail.unread ? pickerSubjectUnreadStyle : pickerSubjectReadStyle,
                      }, mail.subject),
                    ),
                    h("div", { style: { display: "flex", alignItems: "center", gap: 5, flex: "0 0 auto" } },
                      mail.pending_actions > 0 ? h("span", {
                        style: mailPendingActionsBadgeStyle,
                      }, actionGlyph(10), h("span", null, String(mail.pending_actions))) : null,
                      !layout.isNarrow && mail.date ? h("span", { style: focusRowTimeStyle }, formatMailTime(mail.date)) : null,
                      !layout.isNarrow ? h("span", { style: pickerMailIdStyle }, `#${mail.id}`) : null,
                      h("span", { "data-kbd": "true", style: cardShortcutKeyStyle }, String(idx + 1)),
                    ),
                  ),
                  pickerMode === "draft" ? h("button", {
                    type: "button",
                    "data-mail-picker-draft-only": String(mail.id),
                    title: t("pickerDraftOnlyTip"),
                    onClick: () => selectMailForPrompt(mail, "draft_only"),
                    style: effectivePickerDraftBtnStyle,
                  }, t("pickerDraftOnly")) : null,
                  pickerMode === "draft" ? h("button", {
                    type: "button",
                    "data-mail-picker-draft-inline": String(mail.id),
                    title: t("pickerDraftInlineTip"),
                    onClick: () => selectMailForPrompt(mail, "draft_inline"),
                    style: effectivePickerDraftBtnStyle,
                  }, t("pickerDraftInline")) : null,
                  canOpenWeb ? h("button", {
                    type: "button",
                    "data-mail-picker-open": String(mail.id),
                    title: t("openMailInWebui"),
                    "aria-label": t("openMailInWebui"),
                    onClick: () => {
                      const url = buildMailUrl(data.webui.url, mail.id);
                      if (url) {
                        openWebuiView(url);
                        if (!isPinned) closePanel();
                      }
                    },
                    style: pickerOpenBtnStyle,
                  }, externalLinkGlyph(12)) : null,
                );
              }),
            ),
        );
      }

      // Zone 2 (Middle): Agent Quick Actions
      // Card 1 spans full width and houses its own Scope Filter Bar directly inside
      // its card container so users immediately see that the scope pills configure Card 1.
      // Cards 2, 3, 4, 5 sit in a clean 2x2 grid below Card 1.
      function renderPromptCards() {
        const { timeText, filterText } = activeScopeLabels();
        const gridCards = [
          { num: 2, title: t("promptDeepAnalysis"), desc: t("promptDeepAnalysisDesc"), icon: searchGlyph(13) },
          { num: 3, title: t("promptAuditTodos"), desc: t("promptAuditTodosDesc"), icon: actionGlyph(13) },
          { num: 4, title: t("promptKnowledgeSearch"), desc: t("promptKnowledgeSearchDesc"), icon: bookGlyph(13) },
          { num: 5, title: t("promptDraftReply"), desc: t("promptDraftReplyDesc"), icon: mailGlyph(13) },
        ];
        const scopeBarVisible = !layout.collapseScopeBarByDefault || Boolean(snapshot.scopeExpanded);
        const effectivePromptCardsGridStyle = layout.isUltraNarrow
          ? { ...promptCardsGridStyle, gridTemplateColumns: "minmax(0, 1fr)", gap: 5 }
          : promptCardsGridStyle;
        const effectiveCardButtonStyle = layout.hideCardDescriptions
          ? { ...promptCardButtonStyle, padding: layout.isNarrow && !layout.isUltraNarrow ? "6px 8px" : "6px 10px" }
          : (layout.isNarrow && !layout.isUltraNarrow ? { ...promptCardButtonStyle, padding: "7px 8px" } : promptCardButtonStyle);
        const effectiveGridTopRowStyle = layout.isNarrow && !layout.isUltraNarrow
          ? { ...gridCardTopRowStyle, gap: 5 }
          : gridCardTopRowStyle;
        const effectiveGridLeftGroupStyle = layout.isNarrow && !layout.isUltraNarrow
          ? { ...gridCardLeftGroupStyle, gap: 6 }
          : gridCardLeftGroupStyle;
        return h("div", { style: effectivePromptCardsGridStyle },
          // Card 1 + embedded Apple Segmented Scope Bar (collapsible in compact/minimal tiers)
          h("div", {
            "data-card-1-box": "true",
            "data-card-1-compact": layout.collapseScopeBarByDefault ? "true" : undefined,
            style: card1ContainerStyle,
          },
            layout.collapseScopeBarByDefault
              ? h("div", { style: card1CompactHeaderRowStyle },
                h("button", {
                  type: "button",
                  "data-prompt-card": "1",
                  onClick: () => runPromptCard(1),
                  style: card1CompactMainButtonStyle,
                },
                  h("span", { style: cardIconBadgeStyle }, briefGlyph(14)),
                  h("span", { style: card1TitleTextStyle }, t("promptFocusBrief")),
                ),
                h("button", {
                  type: "button",
                  "data-scope-toggle": "true",
                  "data-card-scope-badge": "true",
                  "aria-expanded": scopeBarVisible,
                  "aria-label": t("toggleScopeFilters"),
                  title: t("toggleScopeFilters"),
                  onClick: () => store.set({ scopeExpanded: !snapshot.scopeExpanded }),
                  style: { ...scopeToggleBadgeButtonStyle, margin: "3px 0" },
                }, h("span", null, `${timeText} · ${filterText}`), h("span", {
                  style: {
                    display: "inline-flex",
                    transform: scopeBarVisible ? "rotate(90deg)" : "none",
                    transition: "transform .14s ease",
                  },
                }, chevronRightGlyph(10))),
                h("span", { "data-kbd": "true", style: cardShortcutKeyStyle }, "1"),
              )
              : h("button", {
                type: "button",
                "data-prompt-card": "1",
                onClick: () => runPromptCard(1),
                style: card1TopButtonStyle,
              },
                h("div", { style: card1TitleRowStyle },
                  h("div", { style: card1LeftGroupStyle },
                    h("span", { style: cardIconBadgeStyle }, briefGlyph(14)),
                    h("span", { style: card1TitleTextStyle }, t("promptFocusBrief")),
                    h("span", { "data-card-scope-badge": "true", style: tagBadgeStyle }, `${timeText} · ${filterText}`),
                    !layout.isNarrow ? h("span", { style: card1DescTextStyle }, t("promptFocusBriefDesc")) : null,
                  ),
                  h("span", { "data-kbd": "true", style: cardShortcutKeyStyle }, "1"),
                ),
              ),
            scopeBarVisible ? renderScopeBar() : null,
          ),
          // Cards 2..5 in balanced 2x2 Bento grid (1-col in ultra-narrow)
          gridCards.map((c) => h("button", {
            key: c.num,
            type: "button",
            "data-prompt-card": String(c.num),
            onClick: () => runPromptCard(c.num),
            style: effectiveCardButtonStyle,
          },
            h("div", { style: effectiveGridTopRowStyle },
              h("div", { style: effectiveGridLeftGroupStyle },
                h("span", { style: cardIconBadgeStyle }, c.icon),
                h("div", { style: gridCardTextColStyle },
                  h("span", { style: gridCardTitleStyle }, c.title),
                  !layout.hideCardDescriptions ? h("span", { style: gridCardDescStyle }, c.desc) : null,
                ),
              ),
              (!layout.isNarrow || layout.isUltraNarrow) ? h("span", { "data-kbd": "true", style: cardShortcutKeyStyle }, String(c.num)) : null,
            ),
          )),
        );
      }

      const showSetupFooter = !hasLocalWebui || Boolean(snapshot.lastError);

      return h("div", {
        style: dynamicOverlayStyle,
        onMouseDown: (event) => {
          if (!isPinned && event.target === event.currentTarget) closePanel();
        },
      },
        h("div", {
          ref: panelRef,
          id: "dsh-mail-panel",
          role: "dialog",
          tabIndex: -1,
          "data-dsh-theme": isDark ? "dark" : "light",
          "data-panel-density": layout.density,
          "data-panel-narrow": layout.isNarrow ? "true" : undefined,
          "data-outer-scroll": layout.allowOuterScroll ? "true" : undefined,
          "aria-modal": isPinned ? "false" : "true",
          "aria-labelledby": "dsh-mail-title",
          "aria-busy": busy,
          "aria-describedby": "dsh-mail-status",
          style: dynamicPanelStyle,
          onMouseEnter: () => { isHoveredRef.current = true; },
          onMouseLeave: () => { isHoveredRef.current = false; },
          onMouseDown: (event) => event.stopPropagation(),
        },
          // Header: Brand Icon + Title + Inline Notification Overview Badges + macOS Toolbar Buttons
          h("div", { style: headerRowStyle },
            h("div", { style: headerTitleGroupStyle },
              h("span", { style: headerIconBadgeStyle }, mailGlyph(13)),
              h("h2", { id: "dsh-mail-title", style: panelTitleStyle }, t("panelTitle")),
              notifications.length > 0
                ? h("div", { "aria-label": t("overview"), style: headerOverviewGroupStyle },
                  notifications
                    .filter((item) => !(hasLocalWebui && (
                      (item.kind === "approved_draft" && approvedDrafts > 0)
                      || (item.kind === "draft" && pendingDrafts > 0 && approvedDrafts <= 0)
                    )))
                    .map((item) => {
                      const viewTarget = item.kind === "action" ? "actions"
                        : (item.kind === "draft" || item.kind === "approved_draft") ? "drafts"
                          : item.kind === "mail" ? "mail"
                            : "today";
                      const canNavigate = Boolean(data?.webui?.url);
                      const countColor = item.kind === "priority_mail"
                        ? "var(--dsh-text-error, var(--dsw-alias-state-error-primary))"
                        : item.kind === "approved_draft"
                          ? "var(--dsh-text-success, var(--dsw-alias-state-success-primary))"
                          : item.kind === "draft"
                            ? "var(--dsh-text-warn, var(--dsw-alias-state-warn-primary))"
                            : "var(--dsh-text-brand, var(--dsw-alias-brand-primary))";
                      const countBg = item.kind === "priority_mail"
                        ? "var(--dsh-badge-error-bg, color-mix(in srgb, var(--dsw-alias-state-error-primary) 7%, var(--dsw-alias-bg-layer-1)))"
                        : item.kind === "approved_draft"
                          ? "var(--dsh-badge-success-bg, color-mix(in srgb, var(--dsw-alias-state-success-primary) 7%, var(--dsw-alias-bg-layer-1)))"
                          : item.kind === "draft"
                            ? "var(--dsh-badge-warn-bg, color-mix(in srgb, var(--dsw-alias-state-warn-primary) 7%, var(--dsw-alias-bg-layer-1)))"
                            : "var(--dsh-badge-brand-bg, color-mix(in srgb, var(--dsw-alias-brand-primary) 7%, var(--dsw-alias-bg-layer-1)))";
                      const countBorder = item.kind === "priority_mail"
                        ? "var(--dsh-badge-error-border, color-mix(in srgb, var(--dsw-alias-state-error-primary) 26%, var(--dsw-alias-border-l1)))"
                        : item.kind === "approved_draft"
                          ? "var(--dsh-badge-success-border, color-mix(in srgb, var(--dsw-alias-state-success-primary) 26%, var(--dsw-alias-border-l1)))"
                          : item.kind === "draft"
                            ? "var(--dsh-badge-warn-border, color-mix(in srgb, var(--dsw-alias-state-warn-primary) 26%, var(--dsw-alias-border-l1)))"
                            : "var(--dsh-badge-brand-border, color-mix(in srgb, var(--dsw-alias-brand-primary) 26%, var(--dsw-alias-border-l1)))";
                      const countPillBg = item.kind === "priority_mail"
                        ? "var(--dsh-badge-error-pill-bg, rgba(255, 69, 58, 0.25))"
                        : item.kind === "approved_draft"
                          ? "var(--dsh-badge-success-pill-bg, rgba(48, 209, 88, 0.25))"
                          : item.kind === "draft"
                            ? "var(--dsh-badge-warn-pill-bg, rgba(255, 159, 10, 0.25))"
                            : "var(--dsh-badge-brand-pill-bg, rgba(10, 132, 255, 0.25))";
                      const pillSemanticStyle = item.count > 0
                        ? { borderColor: countBorder, background: countBg }
                        : {};
                      return h("button", {
                        key: item.kind,
                        type: "button",
                        "data-overview-pill": item.kind,
                        title: `${t(item.labelKey)} ${item.count}`,
                        disabled: !canNavigate,
                        onClick: () => {
                          if (!canNavigate) return;
                          const url = buildViewUrl(data.webui.url, viewTarget);
                          if (url) {
                            openWebuiView(url);
                            if (!isPinned) closePanel();
                          }
                        },
                        style: {
                          ...compactOverviewBadgeStyle,
                          ...pillSemanticStyle,
                          cursor: canNavigate ? "pointer" : "default",
                        },
                      },
                        h("span", { style: { color: countColor, display: "inline-flex", alignItems: "center" } },
                          item.kind === "mail" ? mailGlyph(12) :
                          item.kind === "priority_mail" ? priorityGlyph(12) :
                          item.kind === "approved_draft" ? sendGlyph(12) :
                          item.kind === "draft" ? draftGlyph(12) :
                          actionGlyph(12),
                        ),
                        !layout.isNarrow ? h("span", { style: headerOverviewPillLabelStyle }, t(item.labelKey)) : null,
                        h("span", {
                          style: {
                            ...headerOverviewPillCountBaseStyle,
                            background: item.count > 0 ? countPillBg : "transparent",
                            color: item.count > 0 ? countColor : "var(--dsh-text-tertiary, var(--dsw-alias-label-tertiary))",
                          },
                        }, notificationCountText(item.count)),
                      );
                    }),
                )
                : null,
            ),
            h("div", { style: headerRightActionsStyle },
              h("button", {
                type: "button",
                "data-panel-refresh": "true",
                "data-refreshing": isRefreshing ? "true" : undefined,
                "aria-label": t("refresh"),
                title: data?.observed_at ? `${t("refresh")} (R) · ${formatSyncTime(data.observed_at)}` : `${t("refresh")} (R)`,
                disabled: busy,
                onClick: triggerManualRefresh,
                style: isRefreshing ? iconButtonActiveStyle : iconButtonStyle,
              },
                h("span", {
                  style: {
                    display: "inline-flex",
                    transform: isRefreshing ? "rotate(360deg)" : "rotate(0deg)",
                    transition: isRefreshing ? "transform .45s cubic-bezier(0.22, 1, 0.36, 1)" : "none",
                  },
                }, refreshGlyph(13)),
              ),
              h("button", {
                type: "button",
                "data-panel-pin": "true",
                "data-pinned": isPinned ? "true" : "false",
                "aria-pressed": isPinned,
                "aria-label": isPinned ? t("unpinPanel") : t("pinPanel"),
                title: `${isPinned ? t("unpinPanel") : t("pinPanel")} (P)`,
                onClick: (event) => {
                  const nextPinned = !isPinned;
                  store.set({ pinned: nextPinned });
                  if (nextPinned) {
                    event?.currentTarget?.blur?.();
                    focusHostComposer();
                  }
                },
                style: isPinned ? iconButtonActiveStyle : iconButtonStyle,
              }, pinGlyph(13, isPinned)),
              h("button", {
                type: "button",
                "data-panel-close": "true",
                "aria-label": t("close"),
                title: `${t("close")} (Esc)`,
                disabled: busy,
                onClick: closePanel,
                style: iconButtonStyle,
              }, closeGlyph(14)),
            ),
          ),
          // Unconfigured state: Steptrail onboarding progress.
          !hasLocalWebui && data?.runtime?.code !== "VERSION_MISMATCH" ? renderSteptrail() : null,
          runtimeMismatch !== null
            ? h("div", { role: "alert", "data-mail-version-mismatch": "true", style: versionMismatchBannerStyle },
              h("div", { style: versionMismatchBodyStyle },
                h("span", {
                  style: { color: "var(--dsh-text-warn, var(--dsw-alias-state-warn-primary))", display: "inline-flex", marginTop: 1 },
                }, warningGlyph(13)),
                h("div", { style: { display: "grid", minWidth: 0, flex: "1 1 auto" } },
                  h("span", { style: versionMismatchTitleStyle }, t("versionMismatch")),
                  runtimeMismatch.running !== null && runtimeMismatch.disk !== null
                    ? h("span", { style: versionMismatchMetaStyle }, t("versionMismatchVersions", {
                      running: runtimeMismatch.running,
                      disk: runtimeMismatch.disk,
                    }))
                    : null,
                  action.code === "SETUP"
                    ? h("span", { style: versionMismatchHintStyle }, t("versionMismatchUpgrade"))
                    : h("span", { style: versionMismatchHintStyle }, t("versionMismatchDetail")),
                  action.code !== "SETUP" ? h("span", { style: versionMismatchHintStyle }, t("versionMismatchReload")) : null,
                ),
              ),
            )
            : null,
          hasUnsupportedConfigBanner
            ? h("div", { role: "alert", style: staleBannerStyle },
              h("span", { style: diagBannerTextStyle, title: t("hostConfigUnsupported") }, t("hostConfigUnsupported")),
            )
            : null,
          visibleDiag
            ? h("div", { role: "status", "data-diagnostic-banner": visibleDiag.key, style: staleBannerStyle },
              h("div", { style: diagBannerTextWrapStyle },
                warningGlyph(13),
                h("span", { style: diagBannerTextStyle, title: visibleDiag.text }, visibleDiag.text),
              ),
              h("div", { style: { display: "inline-flex", alignItems: "center", gap: 6, flex: "0 0 auto" } },
                visibleDiag.actionLabel ? h("button", {
                  type: "button",
                  "data-dsh-login-action": visibleDiag.key === "session_stale" ? "browser" : undefined,
                  disabled: visibleDiag.actionDisabled === true,
                  onClick: visibleDiag.onAction,
                  style: diagActionButtonStyle,
                }, visibleDiag.actionLabel) : null,
                h("button", {
                  type: "button",
                  "aria-label": t("close"),
                  title: t("close"),
                  onClick: () => store.set({ dismissedDiagKey: visibleDiag.key }),
                  style: diagDismissButtonStyle,
                }, closeGlyph(12)),
              ),
            )
            : null,
          // Draft approval relay banner (shown only when pending/approved drafts > 0)
          renderRelayBanner(),
          // Minimal-viewport segmented tab switcher so Zone 1 and Zone 2 never crush each other
          hasLocalWebui && layout.useMinimalTabs
            ? h("div", {
              role: "tablist",
              "data-minimal-tabs": "true",
              onKeyDown: (event) => {
                if (event.key !== "ArrowLeft" && event.key !== "ArrowRight" && event.key !== "Home" && event.key !== "End") return;
                event.preventDefault();
                event.stopPropagation();
                const nextTab = event.key === "Home"
                  ? "focus"
                  : event.key === "End"
                    ? "shortcuts"
                    : (activeMinimalTab === "focus" ? "shortcuts" : "focus");
                if (nextTab === "shortcuts" && pickerQuery.trim()) {
                  setPickerQuery("");
                }
                store.set({ minimalTab: nextTab });
                panelRef.current?.querySelector?.(`[data-minimal-tab="${nextTab}"]`)?.focus?.();
              },
              style: minimalTabListStyle,
            },
              h("button", {
                type: "button",
                role: "tab",
                id: "dsh-mail-tab-focus",
                "aria-controls": "dsh-mail-tabpanel-focus",
                tabIndex: activeMinimalTab === "focus" ? 0 : -1,
                "data-minimal-tab": "focus",
                "aria-selected": activeMinimalTab === "focus",
                onClick: () => store.set({ minimalTab: "focus" }),
                style: minimalTabButtonStyle(activeMinimalTab === "focus"),
              }, searchGlyph(11), h("span", null, t("tabSearchAndFocus"))),
              h("button", {
                type: "button",
                role: "tab",
                id: "dsh-mail-tab-shortcuts",
                "aria-controls": "dsh-mail-tabpanel-shortcuts",
                tabIndex: activeMinimalTab === "shortcuts" ? 0 : -1,
                "data-minimal-tab": "shortcuts",
                "aria-selected": activeMinimalTab === "shortcuts",
                onClick: () => {
                  if (pickerQuery.trim()) setPickerQuery("");
                  store.set({ minimalTab: "shortcuts" });
                },
                style: minimalTabButtonStyle(activeMinimalTab === "shortcuts"),
              }, sparkGlyph(11), h("span", null, t("tabQuickActions"))),
            )
            : null,
          // Zone 1: Live Search + Focus Mail Quick-Peek Strip
          (!layout.useMinimalTabs || activeMinimalTab === "focus") ? renderFocusMails() : null,
          // Zone 2: Agent Quick Actions (Card 1 with embedded Scope Bar + 2x2 grid for Cards 2..5)
          hasLocalWebui
            ? (pickerMode
              ? renderMailPicker()
              : (!layout.hideShortcutsForSearch && !layout.hideShortcutsForFocusExpand && (!layout.useMinimalTabs || activeMinimalTab === "shortcuts"))
                ? h("div", {
                  "data-shortcuts-section": "true",
                  id: layout.useMinimalTabs ? "dsh-mail-tabpanel-shortcuts" : undefined,
                  role: layout.useMinimalTabs ? "tabpanel" : undefined,
                  "aria-labelledby": layout.useMinimalTabs ? "dsh-mail-tab-shortcuts" : undefined,
                  style: shortcutsSectionWrapperStyle,
                },
                  h("div", { style: sectionHeaderRowStyle },
                    h("div", { style: sectionHeaderTitleWrapStyle },
                      sparkGlyph(13),
                      h("span", { style: sectionLabelInlineStyle }, t("shortcutsHint")),
                    ),
                    !dshShellAvailable && data?.agent?.cli?.state === "unverified" && data?.agent?.cli?.host_path !== "missing" && data?.agent?.cli?.host_path !== "different_runtime"
                      ? h("button", {
                        type: "button",
                        title: t("agentCliUnverified"),
                        onClick: () => sendPromptToComposer(t("promptVerifyCli")),
                        style: verifyCliButtonStyle,
                      }, searchGlyph(11), h("span", null, t("btnVerifyCli")))
                      : null,
                  ),
                  renderPromptCards(),
                )
                : null)
            : null,
          // Zone 3: Clearly labeled External 原生 App Quick Launch Dock at the bottom
          hasLocalWebui ? renderQuickLaunchBar() : null,
          // Fallback Manual Copy Textbox
          snapshot.promptFallbackText ? h("div", { style: fallbackCopyBoxStyle },
            h("div", { style: { fontSize: 12, fontWeight: 600, color: "var(--dsh-text-brand, var(--dsw-alias-brand-primary))", marginBottom: 6 } }, localizeShortcut(t("copiedManual"))),
            h("textarea", {
              ref: textareaRef,
              readOnly: true,
              value: snapshot.promptFallbackText,
              style: fallbackTextareaStyle,
            }),
            h("button", {
              type: "button",
              onClick: () => store.set({ promptFallbackText: null }),
              style: fallbackCloseBtnStyle,
            }, t("close")),
          ) : null,
          // Panel-first onboarding: two non-secret fields, saved through the
          // plugin's fixed identity action. No clipboard and no terminal step.
          action.code === "ONBOARD"
            ? h("div", { style: { display: "flex", gap: 6, marginTop: 10 } },
              h("label", { style: identityFieldStyle },
                h("span", { style: sectionLabelInlineStyle }, t("identityName")),
                h("input", {
                  type: "text", "data-dsh-field": "name", value: identityName, disabled: busy,
                  onChange: (event) => setIdentityName(event?.target?.value ?? ""),
                  style: identityInputStyle,
                }),
              ),
              h("label", { style: identityFieldStyle },
                h("span", { style: sectionLabelInlineStyle }, t("identityEmail")),
                h("input", {
                  type: "text", "data-dsh-field": "email", value: identityEmail, disabled: busy,
                  onChange: (event) => setIdentityEmail(event?.target?.value ?? ""),
                  style: identityInputStyle,
                }),
              ),
            )
            : null,
          !hasLocalWebui && action.code === "LOGIN"
            ? h("p", { style: { ...terminalTipStyle, marginTop: 10 } }, t("browserLoginHint"))
            : null,
          action.code === "NODE_UNAVAILABLE"
            ? h("p", { style: { ...terminalTipStyle, marginTop: 10 } }, t("nodeUnavailable"))
            : null,
          // Diagnostics fold-out: terminal commands are no longer a primary path.
          !hasLocalWebui && command !== "" && (action.code === "ONBOARD" || action.code === "LOGIN")
            ? h("div", { style: { marginTop: 8 } },
              h("button", {
                type: "button", onClick: () => setShowDiagnostics(!showDiagnostics),
                style: showDetailsBtnStyle,
              }, t("diagnosticsLabel")),
              showDiagnostics
                ? h("div", { style: { marginTop: 6 } },
                  h("div", { style: { display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 4 } },
                    h("div", { style: sectionLabelInlineStyle }, t("commandLabel")),
                    copied !== ""
                      ? h("span", { role: "status", style: { fontSize: 11.5, color: "var(--dsh-text-success, var(--dsw-alias-state-success-primary))", fontWeight: 550 } }, copied)
                      : h("button", {
                        type: "button", disabled: busy, onClick: copyCommand,
                        style: copyCmdBtnStyle,
                      }, t("copy")),
                  ),
                  h("code", { style: codeStyle }, command),
                  h("p", { style: terminalTipStyle }, t("terminalTip")),
                )
                : null,
            )
            : null,
          migration || migrationUnverified ? h("div", { role: "status", style: noticeStyle },
            h("div", { style: { minWidth: 0, overflowWrap: "anywhere" } },
              h("div", null, migration ? t("nextMigration") : t("nextMigrationUnverified")),
              migration ? h("code", { style: { display: "block", userSelect: "text" } }, migration.handoff_path) : null,
            ),
          ) : null,
          // Notices & Errors
          snapshot.notice && !snapshot.notice.migration_handoff ? h("div", {
            role: "status",
            "data-dsh-notice-code": snapshot.notice.code ?? "",
            style: snapshot.notice.tone === "success" ? noticeSuccessStyle : noticeStyle,
          },
            h("div", { style: { minWidth: 0, flex: "1 1 auto" } },
              h("div", null, noticeText(snapshot.notice)),
              snapshot.notice.url ? h("a", { href: snapshot.notice.url, target: "_blank", rel: "noopener noreferrer", style: linkStyle }, snapshot.notice.url) : null,
            ),
            h("button", {
              type: "button",
              "data-dsh-notice-dismiss": "true",
              "aria-label": t("close"),
              title: t("close"),
              onClick: clearNotice,
              style: diagDismissButtonStyle,
            }, closeGlyph(12)),
          ) : null,
          snapshot.lastError ? h("div", { role: "alert", style: errorStyle }, `${t("errorPrefix")}：${errorText(snapshot.lastError)}`) : null,
          // Setup / Recovery Footer Bar (hidden once setup is complete and healthy!)
          showSetupFooter ? h("div", { style: setupFooterStyle },
            h("div", { style: { display: "inline-flex", alignItems: "center", gap: 10 } },
              h("button", {
                type: "button",
                onClick: () => setShowDetails(!showDetails),
                style: showDetailsBtnStyle,
              },
                h("span", null, showDetails ? "▼" : "▶"),
                h("span", null, t("statusSection")),
              ),
              guide ? h("a", {
                href: guide,
                target: "_blank",
                rel: "noopener noreferrer",
                onClick: (event) => {
                  event.preventDefault();
                  openExternal(guide);
                },
                style: linkStyle,
              }, t("guide")) : null,
            ),
            h("div", { style: { display: "inline-flex", alignItems: "center", gap: 8 } },
              h("button", { type: "button", disabled: busy, onClick: () => fetchState({ fresh: true }), style: panelButtonStyle() }, t("refresh")),
              migration || migrationUnverified ? null
                : h("button", { ref: primaryRef, type: "button", "data-dsh-btn": "primary", disabled: busy, onClick: primary, style: panelButtonStyle("primary") }, primaryLabel),
            ),
          ) : null,
          showSetupFooter && showDetails
            ? h("div", { style: statusGridStyle },
              statusCell(t("runtime"), data?.runtime?.state),
              statusCell(t("configuration"), data?.configuration?.state),
              statusCell(t("session"), data?.session?.state),
              statusCell(t("webui"), data?.webui?.state),
            )
            : null,
          action.code === "SETUP" ? h("p", { style: confirmHintStyle }, t("confirmHint")) : null,
        ),
      );
    }

    function primaryText(code) {
      if (code === "OPEN") return t("open");
      if (code === "SETUP") return t("setup");
      if (code === "ONBOARD") return t("identitySave");
      if (code === "LOGIN") return t("browserLogin");
      if (code === "INSTALL_APP") return t("downloadApp");
      if (code === "NODE_UNAVAILABLE") return t("refresh");
      return t("retry");
    }

    function statusCell(label, value) {
      return h("div", { style: statusCellRowStyle },
        h("span", { style: statusCellLabelStyle }, label),
        h("span", { style: statusCellValueStyle }, value ?? "unknown"),
      );
    }

    const overlayStyle = {
      position: "fixed", inset: 0, zIndex: 80,
      display: "flex", flexDirection: "column", justifyContent: "flex-end", alignItems: "flex-start",
      pointerEvents: "auto",
      padding: "0 0 88px 24px",
      background: "transparent",
      backdropFilter: "none",
    };
    const panelStyle = {
      boxSizing: "border-box", width: "min(524px, calc(100vw - 24px))", maxHeight: "min(600px, 84vh)",
      display: "flex", flexDirection: "column", overflowY: "hidden", overflowX: "hidden", scrollbarWidth: "none",
      outline: "none",
      background: "var(--dsh-bg-panel, color-mix(in srgb, var(--dsw-alias-bg-overlay) 95%, transparent))",
      backdropFilter: "blur(24px) saturate(180%)",
      WebkitBackdropFilter: "blur(24px) saturate(180%)",
      color: "var(--dsh-text-primary, var(--dsw-alias-label-primary))",
      border: "1px solid var(--dsh-border-subtle, var(--dsw-alias-border-l1))", borderRadius: 16, padding: "10px 14px",
      boxShadow: "var(--dsh-shadow-panel, 0 18px 48px color-mix(in srgb, var(--dsw-alias-bg-base) 48%, transparent))",
      contain: "layout style",
      isolation: "isolate",
      transform: "translateZ(0)",
      overscrollBehavior: "contain",
    };
    const panelTitleStyle = { margin: 0, fontSize: 14.5, fontWeight: 600, letterSpacing: "-.02em", color: "var(--dsh-text-primary, var(--dsw-alias-label-primary))", whiteSpace: "nowrap", flex: "0 0 auto" };
    // macOS Toolbar-style borderless icon buttons: reveal pill backing only on hover or active state
    const iconButtonStyle = {
      appearance: "none", outline: "none", border: "1px solid transparent",
      background: "transparent", color: "var(--dsh-text-secondary, var(--dsw-alias-label-secondary))",
      width: 26, height: 26, borderRadius: 7, cursor: "pointer", fontSize: 13, lineHeight: 1,
      display: "inline-flex", alignItems: "center", justifyContent: "center",
      transition: "background-color .14s ease, color .14s ease, border-color .14s ease, transform .1s cubic-bezier(0.2, 0.8, 0.2, 1)",
    };
    const iconButtonActiveStyle = {
      ...iconButtonStyle,
      color: "var(--dsh-text-brand, var(--dsw-alias-brand-primary))",
      borderColor: "var(--dsh-badge-brand-border, var(--dsw-alias-brand-primary))",
      background: "var(--dsh-badge-brand-bg, color-mix(in srgb, var(--dsw-alias-brand-primary) 16%, transparent))",
    };
    const statusGridStyle = { flex: "0 0 auto", display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: "4px 14px", marginTop: 8, padding: "8px 10px", border: "1px solid var(--dsh-border-subtle, var(--dsw-alias-border-l1))", borderRadius: 9, background: "var(--dsh-bg-card, var(--dsw-alias-bg-layer-1))" };
    const statusCellRowStyle = { display: "flex", justifyContent: "space-between", gap: 12, fontSize: 11.5 };
    const statusCellLabelStyle = { color: "var(--dsh-text-secondary, var(--dsw-alias-label-secondary))" };
    const statusCellValueStyle = { color: "var(--dsh-text-primary, var(--dsw-alias-label-primary))", fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace' };
    const labelStyle = { fontSize: 11.5, fontWeight: 600, color: "var(--dsh-text-secondary, var(--dsw-alias-label-secondary))", marginBottom: 4, letterSpacing: "-.005em" };
    const sectionLabelInlineStyle = { ...labelStyle, marginBottom: 0 };
    const codeStyle = { display: "block", padding: "7px 9px", borderRadius: 8, background: "var(--dsh-bg-input, var(--dsw-alias-bg-layer-1))", border: "1px solid var(--dsh-border-subtle, var(--dsw-alias-border-l2))", color: "var(--dsh-text-primary, var(--dsw-alias-label-primary))", fontSize: 11.5, overflowX: "auto", whiteSpace: "pre-wrap", wordBreak: "break-all" };
    const noticeBaseStyle = {
      flex: "0 0 auto",
      display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8,
      marginTop: 8, padding: "7px 11px", borderRadius: 10, fontSize: 12, lineHeight: 1.4,
    };
    const noticeStyle = {
      ...noticeBaseStyle,
      border: "1px solid var(--dsh-badge-warn-border, var(--dsw-alias-state-warn-primary))",
      background: "var(--dsh-badge-warn-bg, color-mix(in srgb, var(--dsw-alias-state-warn-primary) 9%, transparent))",
      color: "var(--dsh-text-warn, var(--dsw-alias-state-warn-primary))",
    };
    const noticeSuccessStyle = {
      ...noticeBaseStyle,
      border: "1px solid var(--dsh-badge-success-border, color-mix(in srgb, var(--dsw-alias-state-success-primary) 30%, transparent))",
      background: "var(--dsh-badge-success-bg, color-mix(in srgb, var(--dsw-alias-state-success-primary) 13%, transparent))",
      color: "var(--dsh-text-success, var(--dsw-alias-state-success-primary))",
    };
    const errorStyle = { flex: "0 0 auto", marginTop: 8, padding: "7px 11px", borderRadius: 10, border: "1px solid var(--dsh-badge-error-border, var(--dsw-alias-state-error-primary))", background: "var(--dsh-badge-error-bg, color-mix(in srgb, var(--dsw-alias-state-error-primary) 9%, transparent))", color: "var(--dsh-text-error, var(--dsw-alias-state-error-primary))", fontSize: 12, lineHeight: 1.4 };
    const linkStyle = { color: "var(--dsh-text-brand, var(--dsw-alias-brand-primary))", fontSize: 12, textUnderlineOffset: 3 };
    const linkButtonStyle = { appearance: "none", border: "none", background: "transparent", color: "var(--dsh-text-brand, var(--dsw-alias-brand-primary))", cursor: "pointer", fontSize: 12, fontWeight: 550, padding: 0, transition: "opacity .14s ease" };
    const linkWithIconStyle = { ...linkButtonStyle, display: "inline-flex", alignItems: "center", gap: 3 };
    const compactOverviewBadgeStyle = {
      display: "inline-flex", alignItems: "center", gap: 3.5,
      padding: "2px 6.5px", borderRadius: 999,
      background: "var(--dsh-bg-subtle, var(--dsw-alias-bg-layer-1))", border: "1px solid var(--dsh-border-subtle, var(--dsw-alias-border-l1))",
      font: "inherit", whiteSpace: "nowrap", flex: "0 1 auto", minWidth: 0,
      transition: "border-color .14s ease, background-color .14s ease, color .14s ease, transform .1s ease",
    };
    const headerRowStyle = { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6, flex: "0 0 auto" };
    const headerTitleGroupStyle = { display: "flex", alignItems: "center", gap: 6, flexWrap: "nowrap", minWidth: 0, flex: "1 1 auto", overflow: "hidden" };
    const headerRightActionsStyle = { display: "flex", alignItems: "center", gap: 2, flex: "0 0 auto" };
    const headerOverviewGroupStyle = { display: "inline-flex", alignItems: "center", gap: 4, flexWrap: "nowrap", minWidth: 0, overflow: "hidden" };
    const headerOverviewPillLabelStyle = { fontSize: 11, fontWeight: 500, color: "var(--dsh-text-secondary, var(--dsw-alias-label-secondary))", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" };
    const headerOverviewPillCountBaseStyle = {
      fontSize: 10.5, fontWeight: 650, fontVariantNumeric: "tabular-nums",
      padding: "0 4.5px", borderRadius: 999, lineHeight: 1.4, flex: "0 0 auto",
    };
    const steptrailContainerStyle = {
      flex: "0 0 auto",
      display: "flex", alignItems: "center", justifyContent: "space-between",
      margin: "10px 0 6px", padding: "8px 12px", borderRadius: 11,
      background: "var(--dsh-bg-card, var(--dsw-alias-bg-layer-1))",
      border: "1px solid var(--dsh-border-subtle, var(--dsw-alias-border-l1))",
      boxShadow: "inset 0 1px 0 0 var(--dsh-rim-highlight, rgba(255, 255, 255, 0.06))",
    };
    const staleBannerStyle = {
      flex: "0 0 auto",
      display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8,
      marginTop: 8, marginBottom: 2, padding: "6.5px 10px", borderRadius: 10,
      background: "var(--dsh-badge-warn-bg, color-mix(in srgb, var(--dsw-alias-state-warn-primary) 12%, transparent))",
      border: "1px solid var(--dsh-badge-warn-border, color-mix(in srgb, var(--dsw-alias-state-warn-primary) 26%, transparent))",
    };
    // The locked-version banner is the one diagnostic Refresh cannot clear, so
    // it wraps: two versions and two ways out, instead of a truncated sentence
    // that sends the user back to the same button.
    const versionMismatchBannerStyle = { ...staleBannerStyle, display: "block", padding: "8px 10px" };
    const versionMismatchBodyStyle = { display: "flex", alignItems: "flex-start", gap: 7, minWidth: 0 };
    const versionMismatchTitleStyle = {
      fontSize: 12, lineHeight: 1.35, fontWeight: 600,
      color: "var(--dsh-text-warn, var(--dsw-alias-state-warn-primary))",
    };
    const versionMismatchMetaStyle = {
      marginTop: 2, fontSize: 11, lineHeight: 1.35, fontVariantNumeric: "tabular-nums",
      color: "var(--dsh-text-secondary, var(--dsw-alias-label-secondary))",
    };
    const versionMismatchHintStyle = {
      marginTop: 3, fontSize: 11.5, lineHeight: 1.4, whiteSpace: "normal",
      color: "var(--dsh-text-secondary, var(--dsw-alias-label-secondary))",
    };
    const quickLaunchGridStyle = {
      display: "grid", gridTemplateColumns: "repeat(5, minmax(0, 1fr))", gap: 6,
    };
    // One row, never two: a long title truncates instead of wrapping, so a pending
    // draft adds a single line to the panel instead of pushing it into a scrollbar.
    const relayBannerTitleStyle = {
      display: "flex", alignItems: "center", gap: 6, minWidth: 0, flex: "1 1 auto", overflow: "hidden",
    };
    const relayBannerTitleTextStyle = {
      fontSize: 12.5, fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap",
    };
    const relayBannerActionsStyle = {
      display: "flex", alignItems: "center", gap: 8, flex: "0 0 auto", whiteSpace: "nowrap",
    };
    const approvedRelayCardStyle = {
      flex: "0 0 auto",
      marginTop: 8, padding: "6px 10px", borderRadius: 11,
      background: "var(--dsh-badge-success-bg, color-mix(in srgb, var(--dsw-alias-state-success-primary) 13%, transparent))",
      border: "1px solid var(--dsh-badge-success-border, color-mix(in srgb, var(--dsw-alias-state-success-primary) 30%, transparent))",
    };
    const pendingRelayCardStyle = {
      flex: "0 0 auto",
      marginTop: 8, padding: "6px 10px", borderRadius: 11,
      background: "var(--dsh-badge-warn-bg, color-mix(in srgb, var(--dsw-alias-state-warn-primary) 13%, transparent))",
      border: "1px solid var(--dsh-badge-warn-border, color-mix(in srgb, var(--dsw-alias-state-warn-primary) 30%, transparent))",
    };
    const dockSectionWrapperStyle = {
      flex: "0 0 auto",
      marginTop: 8,
      paddingTop: 6,
      borderTop: "1px solid var(--dsh-border-hairline, var(--dsw-alias-border-l1))",
    };
    const dockHeaderRowStyle = { display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 3.5 };
    const dockTitleWrapStyle = {
      display: "inline-flex", alignItems: "center", gap: 4.5,
      color: "var(--dsh-text-tertiary, var(--dsw-alias-label-tertiary))",
      fontSize: 11, fontWeight: 550, letterSpacing: ".005em",
    };
    const dockIconStyle = {
      color: "var(--dsh-text-secondary, var(--dsw-alias-label-secondary))",
      display: "inline-flex", alignItems: "center", transition: "color .14s ease",
    };
    const dockLabelStyle = { letterSpacing: "-.01em", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis" };
    const dockButtonStyle = {
      appearance: "none", border: "1px solid transparent",
      background: "var(--dsh-bg-subtle, var(--dsw-alias-bg-layer-1))", borderRadius: 9,
      padding: "5px 6px", fontSize: 12, fontWeight: 550, minWidth: 0, overflow: "hidden",
      color: "var(--dsh-text-primary, var(--dsw-alias-label-primary))", cursor: "pointer",
      display: "inline-flex", alignItems: "center", justifyContent: "center", gap: 5,
      textAlign: "center", whiteSpace: "nowrap",
      transition: "border-color .14s ease, background-color .14s ease, color .14s ease, transform .1s cubic-bezier(0.2, 0.8, 0.2, 1)",
    };
    const compactActionButtonStyle = {
      appearance: "none", border: "1px solid var(--dsh-border-subtle, var(--dsw-alias-border-l1))",
      background: "var(--dsh-bg-subtle, var(--dsw-alias-bg-layer-2))", borderRadius: 6,
      padding: "2px 7px", fontSize: 11, fontWeight: 550,
      color: "var(--dsh-text-primary, var(--dsw-alias-label-primary))", cursor: "pointer",
      display: "inline-flex", alignItems: "center", justifyContent: "center", gap: 3.5,
      whiteSpace: "nowrap",
      transition: "border-color .14s ease, background-color .14s ease, color .14s ease, transform .1s ease",
    };
    const compactAnalyzeButtonStyle = {
      ...compactActionButtonStyle,
      color: "var(--dsh-text-brand, var(--dsw-alias-brand-primary))",
      borderColor: "transparent",
      background: "var(--dsh-badge-brand-bg, color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, transparent))",
    };
    const compactOpenButtonStyle = {
      ...compactActionButtonStyle,
      padding: "2px 5px",
      borderColor: "transparent",
      background: "transparent",
      color: "var(--dsh-text-tertiary, var(--dsw-alias-label-secondary))",
    };
    // Apple Segmented Picker track & thumb
    const scopeBarWrapperStyle = {
      display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6,
      flexWrap: "nowrap", padding: "4px 8px",
      overflowX: "auto", scrollbarWidth: "none",
      borderTop: "1px solid var(--dsh-border-hairline, var(--dsw-alias-border-l1))",
      background: "transparent",
    };
    const scopeContainerStyle = {
      display: "inline-flex", alignItems: "center", gap: 1, flexWrap: "nowrap", flex: "0 0 auto",
      padding: 2, borderRadius: 8,
      background: "var(--dsh-bg-segmented, var(--dsw-alias-bg-layer-1))",
      border: "1px solid transparent",
    };
    const pillButtonBaseStyle = {
      appearance: "none",
      borderRadius: 6, padding: "2px 6.5px", fontSize: 11,
      cursor: "pointer", whiteSpace: "nowrap", flex: "0 0 auto",
    };
    const pillButtonActiveStyle = {
      ...pillButtonBaseStyle,
      border: "1px solid var(--dsh-border-segmented-active, transparent)",
      fontWeight: 600,
      background: "var(--dsh-bg-segmented-active, var(--dsw-alias-bg-layer-2))",
      color: "var(--dsh-text-primary, var(--dsw-alias-label-primary))",
      boxShadow: "var(--dsh-shadow-segmented, 0 1px 2px rgba(0, 0, 0, 0.14))",
      transition: "background-color .14s ease, color .14s ease, box-shadow .14s ease",
    };
    const pillButtonInactiveStyle = {
      ...pillButtonBaseStyle,
      border: "1px solid transparent",
      fontWeight: 500,
      background: "transparent",
      color: "var(--dsh-text-secondary, var(--dsw-alias-label-secondary))",
      boxShadow: "none",
      transition: "color .14s ease, background-color .14s ease",
    };
    const pillButtonStyle = (active) => (active ? pillButtonActiveStyle : pillButtonInactiveStyle);

    const promptCardsGridStyle = { display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: 6 };
    const card1ContainerStyle = {
      gridColumn: "1 / -1",
      borderRadius: 11,
      border: "1px solid var(--dsh-border-subtle, var(--dsw-alias-border-l1))",
      background: "var(--dsh-bg-card, var(--dsw-alias-bg-layer-1))",
      boxShadow: "inset 0 1px 0 0 var(--dsh-rim-highlight, rgba(255, 255, 255, 0.06))",
      overflow: "hidden",
      transition: "border-color .14s ease, background-color .14s ease, transform .12s cubic-bezier(0.2, 0.8, 0.2, 1)",
    };
    const promptCardButtonStyle = {
      appearance: "none", border: "1px solid var(--dsh-border-subtle, var(--dsw-alias-border-l1))", borderRadius: 11,
      padding: "7.5px 11px", background: "var(--dsh-bg-card, var(--dsw-alias-bg-layer-1))", cursor: "pointer",
      display: "flex", flexDirection: "column", textAlign: "left",
      boxShadow: "inset 0 1px 0 0 var(--dsh-rim-highlight, rgba(255, 255, 255, 0.06))",
      transition: "border-color .14s ease, background-color .14s ease, transform .12s cubic-bezier(0.2, 0.8, 0.2, 1)",
    };
    const card1TopButtonStyle = {
      ...promptCardButtonStyle,
      border: "none",
      borderRadius: 0,
      boxShadow: "none",
      width: "100%",
      padding: "7px 11px 6px",
    };
    const card1TitleRowStyle = { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, width: "100%" };
    const card1LeftGroupStyle = { display: "flex", alignItems: "center", gap: 8, minWidth: 0, flexWrap: "nowrap" };
    const card1TitleTextStyle = { fontSize: 13, fontWeight: 600, letterSpacing: "-.015em", color: "var(--dsh-text-primary, var(--dsw-alias-label-primary))", whiteSpace: "nowrap", flex: "0 1 auto", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis" };
    const card1DescTextStyle = { fontSize: 11.5, color: "var(--dsh-text-secondary, var(--dsw-alias-label-secondary))", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0 };
    const gridCardTopRowStyle = { display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 8, width: "100%" };
    const gridCardLeftGroupStyle = { display: "flex", alignItems: "center", gap: 9, minWidth: 0 };
    const gridCardTextColStyle = { display: "flex", flexDirection: "column", gap: 1.5, minWidth: 0 };
    const gridCardTitleStyle = { fontSize: 12.5, fontWeight: 600, letterSpacing: "-.01em", color: "var(--dsh-text-primary, var(--dsw-alias-label-primary))", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" };
    const gridCardDescStyle = { fontSize: 11, color: "var(--dsh-text-secondary, var(--dsw-alias-label-secondary))", lineHeight: 1.3, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" };

    const cardIconBadgeStyle = {
      width: 25, height: 25, borderRadius: 7.5, flex: "0 0 auto",
      display: "inline-flex", alignItems: "center", justifyContent: "center",
      color: "var(--dsh-text-brand, var(--dsw-alias-brand-primary))",
      background: "var(--dsh-badge-brand-bg, color-mix(in srgb, var(--dsw-alias-brand-primary) 14%, transparent))",
      border: "1px solid var(--dsh-badge-brand-border, color-mix(in srgb, var(--dsw-alias-brand-primary) 22%, transparent))",
    };
    const headerIconBadgeStyle = {
      ...cardIconBadgeStyle,
      width: 24, height: 24, borderRadius: 7,
    };
    const cardShortcutKeyStyle = {
      minWidth: 18, height: 18, boxSizing: "border-box",
      display: "inline-flex", alignItems: "center", justifyContent: "center",
      fontSize: 10.5, fontWeight: 550, fontVariantNumeric: "tabular-nums",
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace',
      color: "var(--dsh-text-tertiary, var(--dsw-alias-label-tertiary))",
      background: "var(--dsh-bg-kbd, color-mix(in srgb, var(--dsw-alias-bg-layer-2) 80%, transparent))",
      border: "1px solid var(--dsh-border-subtle, var(--dsw-alias-border-l1))",
      borderRadius: 5, padding: "0 5px", flex: "0 0 auto",
      transition: "border-color .14s ease, color .14s ease, background-color .14s ease",
    };
    const tagBadgeStyle = {
      fontSize: 10.5, color: "var(--dsh-text-brand, var(--dsw-alias-brand-primary))",
      background: "var(--dsh-badge-brand-bg, color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, transparent))",
      border: "1px solid var(--dsh-badge-brand-border, color-mix(in srgb, var(--dsw-alias-brand-primary) 22%, transparent))",
      borderRadius: 5, padding: "1px 6px", fontWeight: 600, whiteSpace: "nowrap", flex: "0 0 auto",
    };
    const focusSectionWrapperStyle = { marginTop: 7, display: "flex", flexDirection: "column", flex: "0 1 auto", minHeight: 0, overflow: "hidden" };
    const shortcutsSectionWrapperStyle = { marginTop: 8, flex: "0 0 auto" };
    const pickerSectionWrapperStyle = { marginTop: 8, display: "flex", flexDirection: "column", flex: "0 1 auto", minHeight: 0, overflow: "hidden" };
    const fallbackCopyBoxStyle = { flex: "0 0 auto", marginTop: 8, padding: "9px 11px", borderRadius: 11, background: "var(--dsh-bg-card, var(--dsw-alias-bg-layer-1))", border: "1px solid var(--dsh-border-focus, var(--dsw-alias-brand-primary))" };
    const fallbackTextareaStyle = { width: "100%", height: 38, boxSizing: "border-box", borderRadius: 8, border: "1px solid var(--dsh-border-strong, var(--dsw-alias-border-l2))", background: "var(--dsh-bg-input, var(--dsw-alias-bg-base))", color: "var(--dsh-text-primary, var(--dsw-alias-label-primary))", fontSize: 12, padding: 6, resize: "none" };
    const pickerFilterInputStyle = {
      width: "100%", boxSizing: "border-box", marginBottom: 6, padding: "6px 10px",
      borderRadius: 10, border: "1px solid var(--dsh-border-subtle, var(--dsw-alias-border-l1))",
      background: "var(--dsh-bg-input, var(--dsw-alias-bg-layer-1))", color: "var(--dsh-text-primary, var(--dsw-alias-label-primary))",
      fontSize: 12.5, outline: "none", transition: "border-color .14s ease, background-color .14s ease, box-shadow .14s ease",
    };
    const mainSearchInputStyle = { ...pickerFilterInputStyle, marginBottom: 0, padding: "6.5px 46px 6.5px 31px" };
    const pickerSearchInputStyle = { ...pickerFilterInputStyle, marginBottom: 0, padding: "6.5px 32px 6.5px 31px" };
    const pickerRowButtonStyle = {
      appearance: "none", border: "1px solid var(--dsh-border-subtle, var(--dsw-alias-border-l1))", borderRadius: 10,
      padding: "7px 10px", background: "var(--dsh-bg-card, var(--dsw-alias-bg-layer-1))", cursor: "pointer",
      display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8,
      flex: "1 1 auto", minWidth: 0, textAlign: "left",
      transition: "border-color .14s ease, background-color .14s ease",
    };
    const pickerRowButtonSelectedStyle = {
      ...pickerRowButtonStyle,
      borderColor: "var(--dsh-border-focus, var(--dsw-alias-brand-primary))",
      background: "var(--dsh-bg-hover, color-mix(in srgb, var(--dsw-alias-brand-primary) 10%, var(--dsw-alias-bg-layer-1)))",
    };
    const customSubmitRowStyle = {
      ...pickerRowButtonStyle,
      flex: "0 0 auto",
      width: "100%",
      marginBottom: 6, padding: "6px 10px",
      borderColor: "var(--dsh-badge-brand-border, var(--dsw-alias-brand-primary))",
      background: "var(--dsh-badge-brand-bg, color-mix(in srgb, var(--dsw-alias-brand-primary) 8%, transparent))",
      color: "var(--dsh-text-brand, var(--dsw-alias-brand-primary))",
      fontWeight: 600, fontSize: 12,
    };
    const customSubmitTextWrapStyle = {
      display: "inline-flex", alignItems: "center", gap: 6,
      minWidth: 0, flex: "1 1 auto", overflow: "hidden",
    };
    const customSubmitTextStyle = {
      overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0,
    };
    const customSubmitRowActiveStyle = {
      ...customSubmitRowStyle,
      borderColor: "var(--dsh-border-focus, var(--dsw-alias-brand-primary))",
    };
    const searchWrapperWithMarginStyle = { position: "relative", display: "flex", alignItems: "center", marginBottom: 6, flex: "0 0 auto" };
    const searchWrapperNoMarginStyle = { position: "relative", display: "flex", alignItems: "center", marginBottom: 0, flex: "0 0 auto" };
    const searchLeadingIconBase = { position: "absolute", left: 10.5, pointerEvents: "none", display: "inline-flex", alignItems: "center", transition: "color .14s ease" };
    const searchLeadingIconIdleStyle = { ...searchLeadingIconBase, color: "var(--dsh-text-tertiary, var(--dsw-alias-label-tertiary))" };
    const searchLeadingIconActiveStyle = { ...searchLeadingIconBase, color: "var(--dsh-text-brand, var(--dsw-alias-brand-primary))" };
    const searchClearButtonStyle = {
      position: "absolute", right: 7, appearance: "none", border: "none", borderRadius: 999,
      background: "var(--dsh-bg-subtle, transparent)", color: "var(--dsh-text-secondary, var(--dsw-alias-label-tertiary))",
      cursor: "pointer", padding: 3, display: "inline-flex", alignItems: "center", transition: "background-color .14s ease, color .14s ease",
    };
    const searchKbdHintGroupStyle = { position: "absolute", right: 8, pointerEvents: "none", display: "inline-flex", alignItems: "center", gap: 3 };
    const searchKbdKeyStyle = {
      fontSize: 10, fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace',
      color: "var(--dsh-text-tertiary, var(--dsw-alias-label-tertiary))",
      background: "var(--dsh-bg-kbd, color-mix(in srgb, var(--dsw-alias-bg-layer-2) 85%, transparent))",
      border: "1px solid var(--dsh-border-subtle, var(--dsw-alias-border-l1))",
      borderRadius: 4.5, padding: "0 4.5px", lineHeight: 1.5,
    };
    const pickerSearchEnterHintStyle = { ...searchKbdKeyStyle, position: "absolute", right: 8, pointerEvents: "none" };
    const focusSectionHeaderStyle = { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, marginBottom: 3.5, flex: "0 0 auto" };
    const focusSectionTitleWrapStyle = { display: "inline-flex", alignItems: "center", gap: 5, color: "var(--dsh-text-secondary, var(--dsw-alias-label-secondary))" };
    const focusMoreLinkStyle = { ...linkButtonStyle, fontSize: 11.5, display: "inline-flex", alignItems: "center", gap: 2 };
    const emptySearchBoxStyle = {
      padding: "9px 10px", fontSize: 11.5, color: "var(--dsh-text-tertiary, var(--dsw-alias-label-tertiary))",
      textAlign: "center", borderRadius: 10, border: "1px dashed var(--dsh-border-subtle, var(--dsw-alias-border-l1))",
    };
    const emptyPickerBoxStyle = { ...emptySearchBoxStyle, padding: "12px 10px", fontSize: 12 };
    const focusListContainerStyle = {
      display: "flex", flexDirection: "column", flex: "0 1 auto", minHeight: 0,
      borderRadius: 11, border: "1px solid var(--dsh-border-subtle, var(--dsw-alias-border-l1))",
      background: "var(--dsh-bg-card, var(--dsw-alias-bg-layer-1))",
      maxHeight: "144px", overflowY: "auto", scrollbarWidth: "thin",
      contain: "layout paint", overscrollBehavior: "contain",
      boxShadow: "inset 0 1px 0 0 var(--dsh-rim-highlight, rgba(255, 255, 255, 0.04))",
    };
    const pickerListContainerStyle = {
      display: "flex", flexDirection: "column", gap: 5, flex: "0 1 auto", minHeight: 0,
      maxHeight: "200px", overflowY: "auto", scrollbarWidth: "thin",
      contain: "layout paint", overscrollBehavior: "contain",
    };
    const focusRowMailBtnStyle = {
      appearance: "none", border: "none", background: "transparent",
      padding: 0, font: "inherit", color: "inherit", textAlign: "left",
      display: "flex", alignItems: "center", gap: 6, minWidth: 0, flex: "1 1 auto", cursor: "pointer",
    };
    const unreadDotStyle = {
      width: 6.5, height: 6.5, borderRadius: "50%",
      background: "var(--dsh-border-focus, var(--dsw-alias-brand-primary))", flex: "0 0 auto",
    };
    const levelP0BadgeStyle = {
      fontSize: 10, fontWeight: 700, letterSpacing: ".02em", padding: "1px 5px", borderRadius: 4.5, flex: "0 0 auto",
      fontVariantNumeric: "tabular-nums",
      color: "var(--dsh-text-error, var(--dsw-alias-state-error-primary))",
      background: "var(--dsh-badge-error-bg, color-mix(in srgb, var(--dsw-alias-state-error-primary) 12%, transparent))",
      border: "1px solid var(--dsh-badge-error-border, color-mix(in srgb, var(--dsw-alias-state-error-primary) 24%, transparent))",
    };
    const levelOtherBadgeStyle = {
      ...levelP0BadgeStyle,
      color: "var(--dsh-text-brand, var(--dsw-alias-brand-primary))",
      background: "var(--dsh-badge-brand-bg, color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, transparent))",
      border: "1px solid var(--dsh-badge-brand-border, color-mix(in srgb, var(--dsw-alias-brand-primary) 22%, transparent))",
    };
    const attachmentIconStyle = { color: "var(--dsh-text-tertiary, var(--dsw-alias-label-tertiary))", display: "inline-flex", alignItems: "center", flex: "0 0 auto" };
    const mailPendingActionsBadgeStyle = {
      display: "inline-flex", alignItems: "center", gap: 2, padding: "0 4.5px", borderRadius: 4.5, flex: "0 0 auto",
      fontSize: 10, fontWeight: 600, fontVariantNumeric: "tabular-nums",
      color: "var(--dsh-text-brand, var(--dsw-alias-brand-primary))",
      background: "var(--dsh-badge-brand-bg, color-mix(in srgb, var(--dsw-alias-brand-primary) 10%, transparent))",
    };
    const focusRowSenderStyle = {
      fontSize: 11.5, fontWeight: 600, letterSpacing: "-.01em",
      color: "var(--dsh-text-primary, var(--dsw-alias-label-primary))",
      flex: "0 0 auto", maxWidth: 82, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap",
    };
    const focusRowSubjectBase = { fontSize: 11.5, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", flex: "1 1 auto", textAlign: "left" };
    const focusRowSubjectUnreadStyle = { ...focusRowSubjectBase, fontWeight: 550, color: "var(--dsh-text-primary, var(--dsw-alias-label-primary))" };
    const focusRowSubjectReadStyle = { ...focusRowSubjectBase, fontWeight: 400, color: "var(--dsh-text-secondary, var(--dsw-alias-label-secondary))" };
    const focusRowTimeStyle = { fontSize: 10.5, fontVariantNumeric: "tabular-nums", color: "var(--dsh-text-tertiary, var(--dsw-alias-label-tertiary))", flex: "0 0 auto", marginLeft: 2 };
    const focusRowActionsStyle = { display: "inline-flex", alignItems: "center", gap: 3, flex: "0 0 auto" };
    const pickerSenderStyle = { ...focusRowSenderStyle, fontSize: 12, maxWidth: 96 };
    const pickerSubjectUnreadStyle = { ...focusRowSubjectUnreadStyle, fontSize: 12 };
    const pickerSubjectReadStyle = { ...focusRowSubjectReadStyle, fontSize: 12 };
    const pickerMailIdStyle = { fontSize: 10.5, fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace', fontVariantNumeric: "tabular-nums", color: "var(--dsh-text-tertiary, var(--dsw-alias-label-tertiary))" };
    const pickerBackButtonStyle = { ...compactActionButtonStyle, padding: "3px 8px", fontSize: 11.5 };
    const pickerDraftSecondaryBtnStyle = { ...compactActionButtonStyle, padding: "0 8px", fontSize: 11.5, flex: "0 0 auto" };
    const pickerOpenBtnStyle = { ...compactOpenButtonStyle, padding: "0 7px", fontSize: 11.5, flex: "0 0 auto" };
    const inlineGap6Style = { display: "inline-flex", alignItems: "center", gap: 6 };
    const flexBetweenGap8Style = { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 };
    const relayPrimaryButtonStyle = { ...panelPrimaryButtonStyle, padding: "5px 10.5px", fontSize: 12, display: "inline-flex", alignItems: "center", gap: 4.5 };
    const diagBannerTextWrapStyle = { display: "flex", alignItems: "center", gap: 6, minWidth: 0, flex: "1 1 auto", overflow: "hidden", color: "var(--dsh-text-warn, var(--dsw-alias-state-warn-primary))" };
    const diagBannerTextStyle = { fontSize: 12, lineHeight: 1.35, fontWeight: 550, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" };
    const diagActionButtonStyle = { ...compactActionButtonStyle, padding: "3px 9px", fontSize: 11.5, color: "var(--dsh-text-warn, var(--dsw-alias-state-warn-primary))" };
    const diagDismissButtonStyle = { appearance: "none", border: "none", background: "transparent", color: "var(--dsh-text-tertiary, var(--dsw-alias-label-tertiary))", cursor: "pointer", padding: "3px", display: "inline-flex", alignItems: "center" };
    const sectionHeaderRowStyle = { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, marginBottom: 5 };
    const sectionHeaderTitleWrapStyle = { display: "inline-flex", alignItems: "center", gap: 5, color: "var(--dsh-text-secondary, var(--dsw-alias-label-secondary))" };
    const verifyCliButtonStyle = { ...linkButtonStyle, fontSize: 11.5, fontWeight: 500, color: "var(--dsh-text-tertiary, var(--dsw-alias-label-tertiary))", display: "inline-flex", alignItems: "center", gap: 4 };
    const fallbackCloseBtnStyle = { ...panelSecondaryButtonStyle, fontSize: 11.5, padding: "4px 10px", marginTop: 6 };
    const copyCmdBtnStyle = { appearance: "none", border: "none", background: "transparent", color: "var(--dsh-text-brand, var(--dsw-alias-brand-primary))", cursor: "pointer", fontSize: 11.5, fontWeight: 600, padding: 0 };
    const identityFieldStyle = { display: "flex", flex: "1 1 0", flexDirection: "column", justifyContent: "space-between", gap: 4, minWidth: 0 };
    const identityInputStyle = { minWidth: 0, padding: "6px 8px", fontSize: 12, borderRadius: 6, border: "1px solid var(--dsh-border-hairline, var(--dsw-alias-border-l1))", background: "transparent", color: "inherit" };
    const terminalTipStyle = { margin: "4px 0 0", fontSize: 11.5, color: "var(--dsh-text-secondary, var(--dsw-alias-label-secondary))", lineHeight: 1.4 };
    const setupFooterStyle = { flex: "0 0 auto", display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, marginTop: 10, paddingTop: 8, borderTop: "1px solid var(--dsh-border-hairline, var(--dsw-alias-border-l1))" };
    const showDetailsBtnStyle = { appearance: "none", border: "none", background: "transparent", color: "var(--dsh-text-tertiary, var(--dsw-alias-label-tertiary))", cursor: "pointer", fontSize: 11.5, padding: "2px 0", display: "inline-flex", alignItems: "center", gap: 4 };
    const confirmHintStyle = { flex: "0 0 auto", margin: "6px 0 0", fontSize: 11, lineHeight: 1.4, color: "var(--dsh-text-tertiary, var(--dsw-alias-label-tertiary))" };
    const searchReturnBarStyle = {
      flex: "0 0 auto",
      display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8,
      marginTop: 6, paddingTop: 4,
    };
    const searchReturnButtonStyle = {
      ...linkWithIconStyle,
      fontSize: 11.5,
      whiteSpace: "nowrap",
      flex: "0 0 auto",
    };
    const searchReturnHintStyle = {
      fontSize: 11, color: "var(--dsh-text-tertiary, var(--dsw-alias-label-tertiary))",
      whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis",
    };
    const card1CompactHeaderRowStyle = {
      display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6,
      padding: "0 9px 0 0",
    };
    const card1CompactMainButtonStyle = {
      appearance: "none", border: "none", background: "transparent", padding: "5.5px 6px 5.5px 9px",
      display: "inline-flex", alignItems: "center", gap: 7, minWidth: 0, flex: "1 1 auto",
      cursor: "pointer", textAlign: "left", font: "inherit",
    };
    const scopeToggleBadgeButtonStyle = {
      ...tagBadgeStyle,
      appearance: "none", cursor: "pointer",
      display: "inline-flex", alignItems: "center", gap: 3,
      transition: "border-color .14s ease, background-color .14s ease",
    };
    const minimalTabListStyle = {
      flex: "0 0 auto",
      display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: 3,
      marginTop: 7, padding: 2.5, borderRadius: 9,
      background: "var(--dsh-bg-segmented, var(--dsw-alias-bg-layer-1))",
      border: "1px solid var(--dsh-border-hairline, var(--dsw-alias-border-l1))",
    };
    const minimalTabButtonBaseStyle = {
      appearance: "none", borderRadius: 7, padding: "4px 8px", fontSize: 11.5,
      cursor: "pointer", display: "inline-flex", alignItems: "center", justifyContent: "center", gap: 5,
      whiteSpace: "nowrap",
      transition: "color .14s ease, background-color .14s ease",
    };
    const minimalTabButtonActiveStyle = {
      ...minimalTabButtonBaseStyle,
      border: "1px solid var(--dsh-border-segmented-active, transparent)",
      fontWeight: 600,
      background: "var(--dsh-bg-segmented-active, var(--dsw-alias-bg-layer-2))",
      color: "var(--dsh-text-primary, var(--dsw-alias-label-primary))",
      boxShadow: "var(--dsh-shadow-segmented, 0 1px 2px rgba(0, 0, 0, 0.14))",
    };
    const minimalTabButtonInactiveStyle = {
      ...minimalTabButtonBaseStyle,
      border: "1px solid transparent",
      fontWeight: 500,
      background: "transparent",
      color: "var(--dsh-text-secondary, var(--dsw-alias-label-secondary))",
    };
    const minimalTabButtonStyle = (active) => (active ? minimalTabButtonActiveStyle : minimalTabButtonInactiveStyle);

    const client = {
      name: "dsh-mail",
      inject: ["slots", "locale"],
      apply(ctx) {
        localeService = ctx.locale ?? null;
        // DSH renders this row's identical id and module name separately.
        // Scope the compatibility style and interactive hover/focus states to this bundle and dispose with the plugin.
        if (typeof document !== "undefined" && document.head && typeof ctx.effect === "function") {
          ctx.effect(() => {
            const style = document.createElement("style");
            style.textContent = `
              @keyframes dshMailPanelEnter {
                from { opacity: 0; transform: translate3d(0, 5px, 0) scale(0.985); }
                to { opacity: 1; transform: translate3d(0, 0, 0) scale(1); }
              }

              /* 默认暗色模式（Apple Neutral Smoked Vibrancy） */
              #dsh-mail-panel,
              [data-dsh-mail-float="true"],
              #dsh-mail-panel[data-dsh-theme="dark"],
              [data-dsh-mail-float="true"][data-dsh-theme="dark"] {
                --dsh-text-primary: #F5F5F7;
                --dsh-text-secondary: rgba(235, 235, 245, 0.72);
                --dsh-text-tertiary: rgba(235, 235, 245, 0.56);
                --dsh-text-brand: #64AEFF;
                --dsh-text-error: #FF7A70;
                --dsh-text-warn: #FFC247;
                --dsh-text-success: #5CE082;

                --dsh-bg-panel: linear-gradient(180deg, rgba(40, 42, 48, 0.88) 0%, rgba(28, 29, 34, 0.92) 100%);
                --dsh-bg-panel-solid: linear-gradient(180deg, #282A30 0%, #1C1D22 100%);
                --dsh-bg-capsule-solid: #26282E;
                --dsh-bg-card: rgba(255, 255, 255, 0.042);
                --dsh-bg-subtle: rgba(255, 255, 255, 0.065);
                --dsh-bg-hover: rgba(255, 255, 255, 0.105);
                --dsh-bg-toolbar-hover: rgba(255, 255, 255, 0.09);
                --dsh-bg-kbd: rgba(255, 255, 255, 0.085);
                --dsh-bg-capsule: rgba(38, 40, 46, 0.86);
                --dsh-bg-input: rgba(0, 0, 0, 0.24);
                --dsh-bg-input-focus: rgba(0, 0, 0, 0.34);
                --dsh-bg-segmented: rgba(0, 0, 0, 0.26);
                --dsh-bg-segmented-active: rgba(255, 255, 255, 0.14);
                --dsh-bg-unread-tint: rgba(100, 174, 255, 0.055);
                --dsh-bg-new-arrival-tint: rgba(100, 174, 255, 0.11);

                --dsh-btn-primary-bg: #0A6CD8;
                --dsh-btn-primary-hover: #1478E6;

                --dsh-badge-error-bg: rgba(255, 69, 58, 0.14);
                --dsh-badge-error-border: rgba(255, 105, 97, 0.28);
                --dsh-badge-error-pill-bg: rgba(255, 69, 58, 0.24);

                --dsh-badge-warn-bg: rgba(255, 159, 10, 0.14);
                --dsh-badge-warn-border: rgba(255, 179, 64, 0.28);
                --dsh-badge-warn-pill-bg: rgba(255, 159, 10, 0.24);

                --dsh-badge-brand-bg: rgba(10, 132, 255, 0.15);
                --dsh-badge-brand-border: rgba(100, 174, 255, 0.30);
                --dsh-badge-brand-pill-bg: rgba(10, 132, 255, 0.25);

                --dsh-badge-success-bg: rgba(48, 209, 88, 0.14);
                --dsh-badge-success-border: rgba(92, 224, 130, 0.28);
                --dsh-badge-success-pill-bg: rgba(48, 209, 88, 0.24);

                --dsh-border-subtle: rgba(255, 255, 255, 0.085);
                --dsh-border-strong: rgba(255, 255, 255, 0.16);
                --dsh-border-hairline: rgba(255, 255, 255, 0.065);
                --dsh-border-focus: #4DA2FF;
                --dsh-border-segmented-active: rgba(255, 255, 255, 0.11);
                --dsh-focus-ring: rgba(10, 132, 255, 0.32);
                --dsh-rim-highlight: rgba(255, 255, 255, 0.08);
                --dsh-shadow-panel: 0 24px 56px rgba(0, 0, 0, 0.56), 0 6px 18px rgba(0, 0, 0, 0.32), inset 0 1px 0 0 rgba(255, 255, 255, 0.10);
                --dsh-shadow-segmented: 0 1px 3px rgba(0, 0, 0, 0.36), inset 0 1px 0 0 rgba(255, 255, 255, 0.10);
                --dsh-shadow-color: rgba(0, 0, 0, 0.30);
              }

              /* 亮色模式（Apple Snow Mica Vibrancy） */
              @media (prefers-color-scheme: light) {
                #dsh-mail-panel,
                [data-dsh-mail-float="true"] {
                  --dsh-text-primary: #1D1D1F;
                  --dsh-text-secondary: rgba(29, 29, 31, 0.72);
                  --dsh-text-tertiary: #6E6E73;
                  --dsh-text-brand: #0066CC;
                  --dsh-text-error: #C91810;
                  --dsh-text-warn: #9E4B00;
                  --dsh-text-success: #00762E;

                  --dsh-bg-panel: linear-gradient(180deg, rgba(255, 255, 255, 0.90) 0%, rgba(246, 247, 250, 0.94) 100%);
                  --dsh-bg-panel-solid: linear-gradient(180deg, #FFFFFF 0%, #F6F7FA 100%);
                  --dsh-bg-capsule-solid: #FFFFFF;
                  --dsh-bg-card: rgba(255, 255, 255, 0.72);
                  --dsh-bg-subtle: rgba(0, 0, 0, 0.042);
                  --dsh-bg-hover: rgba(0, 0, 0, 0.068);
                  --dsh-bg-toolbar-hover: rgba(0, 0, 0, 0.058);
                  --dsh-bg-kbd: rgba(255, 255, 255, 0.92);
                  --dsh-bg-capsule: rgba(255, 255, 255, 0.88);
                  --dsh-bg-input: rgba(0, 0, 0, 0.038);
                  --dsh-bg-input-focus: rgba(255, 255, 255, 0.96);
                  --dsh-bg-segmented: rgba(0, 0, 0, 0.055);
                  --dsh-bg-segmented-active: #FFFFFF;
                  --dsh-bg-unread-tint: rgba(0, 122, 255, 0.045);
                  --dsh-bg-new-arrival-tint: rgba(0, 122, 255, 0.09);

                  --dsh-btn-primary-bg: #0066CC;
                  --dsh-btn-primary-hover: #0055B3;

                  --dsh-badge-error-bg: rgba(255, 59, 48, 0.10);
                  --dsh-badge-error-border: rgba(215, 0, 21, 0.22);
                  --dsh-badge-error-pill-bg: rgba(255, 59, 48, 0.16);

                  --dsh-badge-warn-bg: rgba(255, 149, 0, 0.11);
                  --dsh-badge-warn-border: rgba(178, 80, 0, 0.22);
                  --dsh-badge-warn-pill-bg: rgba(255, 149, 0, 0.18);

                  --dsh-badge-brand-bg: rgba(0, 122, 255, 0.10);
                  --dsh-badge-brand-border: rgba(0, 102, 204, 0.22);
                  --dsh-badge-brand-pill-bg: rgba(0, 122, 255, 0.16);

                  --dsh-badge-success-bg: rgba(40, 205, 65, 0.11);
                  --dsh-badge-success-border: rgba(0, 118, 46, 0.22);
                  --dsh-badge-success-pill-bg: rgba(40, 205, 65, 0.18);

                  --dsh-border-subtle: rgba(0, 0, 0, 0.075);
                  --dsh-border-strong: rgba(0, 0, 0, 0.14);
                  --dsh-border-hairline: rgba(0, 0, 0, 0.055);
                  --dsh-border-focus: #007AFF;
                  --dsh-border-segmented-active: rgba(0, 0, 0, 0.06);
                  --dsh-focus-ring: rgba(0, 122, 255, 0.26);
                  --dsh-rim-highlight: rgba(255, 255, 255, 0.85);
                  --dsh-shadow-panel: 0 22px 54px rgba(0, 0, 0, 0.11), 0 4px 16px rgba(0, 0, 0, 0.06), inset 0 1px 0 0 rgba(255, 255, 255, 0.95);
                  --dsh-shadow-segmented: 0 1px 3px rgba(0, 0, 0, 0.09), 0 1px 2px rgba(0, 0, 0, 0.05);
                  --dsh-shadow-color: rgba(0, 0, 0, 0.08);
                }
              }

              /* 显式亮色选择器 */
              #dsh-mail-panel[data-dsh-theme="light"],
              [data-dsh-mail-float="true"][data-dsh-theme="light"],
              :root[data-theme="light"] #dsh-mail-panel,
              html[data-theme="light"] #dsh-mail-panel,
              body[data-theme="light"] #dsh-mail-panel,
              body.light #dsh-mail-panel,
              :root.light #dsh-mail-panel,
              [data-mode="light"] #dsh-mail-panel,
              :root[data-theme="light"] [data-dsh-mail-float="true"],
              html[data-theme="light"] [data-dsh-mail-float="true"],
              body[data-theme="light"] [data-dsh-mail-float="true"],
              body.light [data-dsh-mail-float="true"],
              :root.light [data-dsh-mail-float="true"],
              [data-mode="light"] [data-dsh-mail-float="true"] {
                --dsh-text-primary: #1D1D1F;
                --dsh-text-secondary: rgba(29, 29, 31, 0.72);
                --dsh-text-tertiary: #6E6E73;
                --dsh-text-brand: #0066CC;
                --dsh-text-error: #C91810;
                --dsh-text-warn: #9E4B00;
                --dsh-text-success: #00762E;

                --dsh-bg-panel: linear-gradient(180deg, rgba(255, 255, 255, 0.90) 0%, rgba(246, 247, 250, 0.94) 100%);
                --dsh-bg-panel-solid: linear-gradient(180deg, #FFFFFF 0%, #F6F7FA 100%);
                --dsh-bg-capsule-solid: #FFFFFF;
                --dsh-bg-card: rgba(255, 255, 255, 0.72);
                --dsh-bg-subtle: rgba(0, 0, 0, 0.042);
                --dsh-bg-hover: rgba(0, 0, 0, 0.068);
                --dsh-bg-toolbar-hover: rgba(0, 0, 0, 0.058);
                --dsh-bg-kbd: rgba(255, 255, 255, 0.92);
                --dsh-bg-capsule: rgba(255, 255, 255, 0.88);
                --dsh-bg-input: rgba(0, 0, 0, 0.038);
                --dsh-bg-input-focus: rgba(255, 255, 255, 0.96);
                --dsh-bg-segmented: rgba(0, 0, 0, 0.055);
                --dsh-bg-segmented-active: #FFFFFF;
                --dsh-bg-unread-tint: rgba(0, 122, 255, 0.045);
                --dsh-bg-new-arrival-tint: rgba(0, 122, 255, 0.09);

                --dsh-btn-primary-bg: #0066CC;
                --dsh-btn-primary-hover: #0055B3;

                --dsh-badge-error-bg: rgba(255, 59, 48, 0.10);
                --dsh-badge-error-border: rgba(215, 0, 21, 0.22);
                --dsh-badge-error-pill-bg: rgba(255, 59, 48, 0.16);

                --dsh-badge-warn-bg: rgba(255, 149, 0, 0.11);
                --dsh-badge-warn-border: rgba(178, 80, 0, 0.22);
                --dsh-badge-warn-pill-bg: rgba(255, 149, 0, 0.18);

                --dsh-badge-brand-bg: rgba(0, 122, 255, 0.10);
                --dsh-badge-brand-border: rgba(0, 102, 204, 0.22);
                --dsh-badge-brand-pill-bg: rgba(0, 122, 255, 0.16);

                --dsh-badge-success-bg: rgba(40, 205, 65, 0.11);
                --dsh-badge-success-border: rgba(0, 118, 46, 0.22);
                --dsh-badge-success-pill-bg: rgba(40, 205, 65, 0.18);

                --dsh-border-subtle: rgba(0, 0, 0, 0.075);
                --dsh-border-strong: rgba(0, 0, 0, 0.14);
                --dsh-border-hairline: rgba(0, 0, 0, 0.055);
                --dsh-border-focus: #007AFF;
                --dsh-border-segmented-active: rgba(0, 0, 0, 0.06);
                --dsh-focus-ring: rgba(0, 122, 255, 0.26);
                --dsh-rim-highlight: rgba(255, 255, 255, 0.85);
                --dsh-shadow-panel: 0 22px 54px rgba(0, 0, 0, 0.11), 0 4px 16px rgba(0, 0, 0, 0.06), inset 0 1px 0 0 rgba(255, 255, 255, 0.95);
                --dsh-shadow-segmented: 0 1px 3px rgba(0, 0, 0, 0.09), 0 1px 2px rgba(0, 0, 0, 0.05);
                --dsh-shadow-color: rgba(0, 0, 0, 0.08);
              }

              /* 显式暗色选择器 */
              #dsh-mail-panel[data-dsh-theme="dark"],
              [data-dsh-mail-float="true"][data-dsh-theme="dark"],
              :root[data-theme="dark"] #dsh-mail-panel,
              html[data-theme="dark"] #dsh-mail-panel,
              body[data-theme="dark"] #dsh-mail-panel,
              body.dark #dsh-mail-panel,
              :root.dark #dsh-mail-panel,
              [data-mode="dark"] #dsh-mail-panel,
              :root[data-theme="dark"] [data-dsh-mail-float="true"],
              html[data-theme="dark"] [data-dsh-mail-float="true"],
              body[data-theme="dark"] [data-dsh-mail-float="true"],
              body.dark [data-dsh-mail-float="true"],
              :root.dark [data-dsh-mail-float="true"],
              [data-mode="dark"] [data-dsh-mail-float="true"] {
                --dsh-text-primary: #F5F5F7;
                --dsh-text-secondary: rgba(235, 235, 245, 0.72);
                --dsh-text-tertiary: rgba(235, 235, 245, 0.56);
                --dsh-text-brand: #64AEFF;
                --dsh-text-error: #FF7A70;
                --dsh-text-warn: #FFC247;
                --dsh-text-success: #5CE082;

                --dsh-bg-panel: linear-gradient(180deg, rgba(40, 42, 48, 0.88) 0%, rgba(28, 29, 34, 0.92) 100%);
                --dsh-bg-panel-solid: linear-gradient(180deg, #282A30 0%, #1C1D22 100%);
                --dsh-bg-capsule-solid: #26282E;
                --dsh-bg-card: rgba(255, 255, 255, 0.042);
                --dsh-bg-subtle: rgba(255, 255, 255, 0.065);
                --dsh-bg-hover: rgba(255, 255, 255, 0.105);
                --dsh-bg-toolbar-hover: rgba(255, 255, 255, 0.09);
                --dsh-bg-kbd: rgba(255, 255, 255, 0.085);
                --dsh-bg-capsule: rgba(38, 40, 46, 0.86);
                --dsh-bg-input: rgba(0, 0, 0, 0.24);
                --dsh-bg-input-focus: rgba(0, 0, 0, 0.34);
                --dsh-bg-segmented: rgba(0, 0, 0, 0.26);
                --dsh-bg-segmented-active: rgba(255, 255, 255, 0.14);
                --dsh-bg-unread-tint: rgba(100, 174, 255, 0.055);
                --dsh-bg-new-arrival-tint: rgba(100, 174, 255, 0.11);

                --dsh-btn-primary-bg: #0A6CD8;
                --dsh-btn-primary-hover: #1478E6;

                --dsh-badge-error-bg: rgba(255, 69, 58, 0.14);
                --dsh-badge-error-border: rgba(255, 105, 97, 0.28);
                --dsh-badge-error-pill-bg: rgba(255, 69, 58, 0.24);

                --dsh-badge-warn-bg: rgba(255, 159, 10, 0.14);
                --dsh-badge-warn-border: rgba(255, 179, 64, 0.28);
                --dsh-badge-warn-pill-bg: rgba(255, 159, 10, 0.24);

                --dsh-badge-brand-bg: rgba(10, 132, 255, 0.15);
                --dsh-badge-brand-border: rgba(100, 174, 255, 0.30);
                --dsh-badge-brand-pill-bg: rgba(10, 132, 255, 0.25);

                --dsh-badge-success-bg: rgba(48, 209, 88, 0.14);
                --dsh-badge-success-border: rgba(92, 224, 130, 0.28);
                --dsh-badge-success-pill-bg: rgba(48, 209, 88, 0.24);

                --dsh-border-subtle: rgba(255, 255, 255, 0.085);
                --dsh-border-strong: rgba(255, 255, 255, 0.16);
                --dsh-border-hairline: rgba(255, 255, 255, 0.065);
                --dsh-border-focus: #4DA2FF;
                --dsh-border-segmented-active: rgba(255, 255, 255, 0.11);
                --dsh-focus-ring: rgba(10, 132, 255, 0.32);
                --dsh-rim-highlight: rgba(255, 255, 255, 0.08);
                --dsh-shadow-panel: 0 24px 56px rgba(0, 0, 0, 0.56), 0 6px 18px rgba(0, 0, 0, 0.32), inset 0 1px 0 0 rgba(255, 255, 255, 0.10);
                --dsh-shadow-segmented: 0 1px 3px rgba(0, 0, 0, 0.36), inset 0 1px 0 0 rgba(255, 255, 255, 0.10);
                --dsh-shadow-color: rgba(0, 0, 0, 0.30);
              }

              [data-plugin-detail="dsh-mail"] [data-plugin-row="include:dsh-mail"] code ~ code,
              [data-plugin-detail="dsh-mail"] [data-plugin-row="dsh-mail"] code ~ code,
              [data-plugin-detail="dsh-coremail"] [data-plugin-row="include:dsh-mail"] code ~ code,
              [data-plugin-detail="dsh-coremail"] [data-plugin-row="dsh-mail"] code ~ code { display: none; }
              [data-dsh-mail-float="true"]:not([data-new-arrival="true"]):not([data-new-priority="true"]):hover { border-color: var(--dsh-border-strong) !important; background: var(--dsh-bg-hover) !important; }
              [data-dsh-mail-external="true"]:hover { color: var(--dsh-text-brand) !important; background: var(--dsh-bg-toolbar-hover) !important; }
              #dsh-mail-panel {
                font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "SF Pro Display", "PingFang SC", "Hiragino Sans GB", "Segoe UI", "Microsoft YaHei UI", "Microsoft YaHei", "Noto Sans CJK SC", "Helvetica Neue", system-ui, sans-serif;
                -webkit-font-smoothing: antialiased;
                -moz-osx-font-smoothing: grayscale;
                text-rendering: optimizeLegibility;
                scrollbar-width: thin;
                scrollbar-color: var(--dsh-border-strong, rgba(128, 128, 128, 0.35)) transparent;
                animation: dshMailPanelEnter .14s cubic-bezier(0.2, 0.8, 0.2, 1);
                transform-origin: bottom left;
              }
              #dsh-mail-panel button,
              #dsh-mail-panel input,
              #dsh-mail-panel textarea { font-family: inherit; }
              #dsh-mail-panel:focus,
              #dsh-mail-panel button:focus,
              #dsh-mail-panel a:focus,
              [data-dsh-mail-float="true"] button:focus { outline: none; }
              #dsh-mail-panel button:focus:not(:focus-visible),
              [data-dsh-mail-float="true"] button:focus:not(:focus-visible) { box-shadow: none; }
              #dsh-mail-panel button:focus-visible,
              #dsh-mail-panel a:focus-visible,
              [data-dsh-mail-float="true"] button:focus-visible { outline: none; box-shadow: 0 0 0 2.5px var(--dsh-focus-ring); }
              #dsh-mail-panel:not([data-outer-scroll="true"])::-webkit-scrollbar { display: none; width: 0; height: 0; }
              #dsh-mail-panel:not([data-outer-scroll="true"])::-webkit-scrollbar-thumb { display: none; }
              #dsh-mail-panel[data-outer-scroll="true"]::-webkit-scrollbar { width: 4px; }
              #dsh-mail-panel[data-outer-scroll="true"]::-webkit-scrollbar-thumb { background: var(--dsh-border-strong, var(--dsw-alias-border-l2)); border-radius: 999px; }
              #dsh-mail-panel [data-focus-mails-list],
              #dsh-mail-panel [data-mail-picker-list] { scrollbar-width: thin; scrollbar-color: var(--dsh-border-strong, rgba(128, 128, 128, 0.35)) transparent; }
              #dsh-mail-panel [data-focus-mails-list]::-webkit-scrollbar,
              #dsh-mail-panel [data-mail-picker-list]::-webkit-scrollbar { width: 4px; }
              #dsh-mail-panel [data-scope-bar="true"]::-webkit-scrollbar { display: none; }
              #dsh-mail-panel [data-focus-mails-list]::-webkit-scrollbar-thumb,
              #dsh-mail-panel [data-mail-picker-list]::-webkit-scrollbar-thumb { background: var(--dsh-border-strong, var(--dsw-alias-border-l2)); border-radius: 999px; }
              #dsh-mail-panel [data-picker-input="true"]:focus { border-color: var(--dsh-border-focus, var(--dsw-alias-brand-primary)) !important; background: var(--dsh-bg-input-focus, var(--dsw-alias-bg-base)) !important; box-shadow: 0 0 0 3px var(--dsh-focus-ring, color-mix(in srgb, var(--dsw-alias-brand-primary) 20%, transparent)) !important; }
              #dsh-mail-panel [data-dsh-btn="primary"]:hover { background: var(--dsh-btn-primary-hover, var(--dsw-alias-brand-primary)) !important; }
              #dsh-mail-panel [data-card-1-box="true"]:not([data-card-1-compact="true"]):hover,
              #dsh-mail-panel [data-card-1-box="true"][data-card-1-compact="true"]:has([data-prompt-card="1"]:hover),
              #dsh-mail-panel [data-prompt-card="2"]:hover,
              #dsh-mail-panel [data-prompt-card="3"]:hover,
              #dsh-mail-panel [data-prompt-card="4"]:hover,
              #dsh-mail-panel [data-prompt-card="5"]:hover { border-color: var(--dsh-badge-brand-border, var(--dsw-alias-brand-primary)) !important; background: var(--dsh-bg-hover, var(--dsw-alias-bg-layer-2)) !important; }
              #dsh-mail-panel [data-scope-toggle="true"]:hover { border-color: var(--dsh-border-focus, var(--dsw-alias-brand-primary)) !important; background: var(--dsh-badge-brand-pill-bg, color-mix(in srgb, var(--dsw-alias-brand-primary) 22%, transparent)) !important; }
              #dsh-mail-panel [data-minimal-tab][aria-selected="false"]:hover { color: var(--dsh-text-primary, var(--dsw-alias-label-primary)) !important; }
              #dsh-mail-panel [data-card-1-box="true"][data-card-1-compact="true"]:has([data-prompt-card="1"]:hover) [data-kbd="true"],
              #dsh-mail-panel [data-prompt-card]:hover [data-kbd="true"],
              #dsh-mail-panel [data-mail-picker-item]:hover [data-kbd="true"] { border-color: var(--dsh-badge-brand-border, color-mix(in srgb, var(--dsw-alias-brand-primary) 40%, transparent)) !important; color: var(--dsh-text-brand, var(--dsw-alias-brand-primary)) !important; background: var(--dsh-badge-brand-bg, color-mix(in srgb, var(--dsw-alias-brand-primary) 10%, transparent)) !important; }
              #dsh-mail-panel [data-focus-mail-row]:hover { background: var(--dsh-bg-hover, var(--dsw-alias-bg-layer-2)) !important; }
              #dsh-mail-panel [data-mail-picker-item]:hover,
              #dsh-mail-panel [data-dock-view]:hover,
              #dsh-mail-panel [data-focus-mail-analyze]:hover,
              #dsh-mail-panel [data-focus-mail-draft]:hover,
              #dsh-mail-panel [data-overview-pill]:hover { border-color: var(--dsh-badge-brand-border, var(--dsw-alias-brand-primary)) !important; color: var(--dsh-text-brand, var(--dsw-alias-brand-primary)) !important; background: var(--dsh-bg-hover, var(--dsw-alias-bg-layer-2)) !important; }
              #dsh-mail-panel [data-focus-mail-open]:hover { color: var(--dsh-text-brand, var(--dsw-alias-brand-primary)) !important; background: var(--dsh-bg-toolbar-hover, var(--dsw-alias-bg-layer-2)) !important; }
              #dsh-mail-panel [data-dock-view]:hover [data-dock-icon="true"] { color: var(--dsh-text-brand, var(--dsw-alias-brand-primary)) !important; }
              #dsh-mail-panel [data-panel-refresh="true"]:hover,
              #dsh-mail-panel [data-panel-pin="true"]:hover { color: var(--dsh-text-primary, var(--dsw-alias-label-primary)) !important; background: var(--dsh-bg-toolbar-hover, var(--dsw-alias-bg-layer-2)) !important; }
              #dsh-mail-panel [data-panel-close="true"]:hover { color: var(--dsh-text-error, var(--dsw-alias-state-error-primary)) !important; background: var(--dsh-badge-error-bg, color-mix(in srgb, var(--dsw-alias-state-error-primary) 14%, var(--dsw-alias-bg-layer-2))) !important; }
              #dsh-mail-panel [data-panel-refresh="true"]:active,
              #dsh-mail-panel [data-panel-pin="true"]:active,
              #dsh-mail-panel [data-panel-close="true"]:active { transform: scale(0.92); }
              #dsh-mail-panel [data-scope-time][aria-pressed="false"]:hover,
              #dsh-mail-panel [data-scope-filter][aria-pressed="false"]:hover { color: var(--dsh-text-primary, var(--dsw-alias-label-primary)) !important; }
              #dsh-mail-panel [data-search-clear="true"]:hover { color: var(--dsh-text-primary, var(--dsw-alias-label-primary)) !important; background: var(--dsh-bg-hover) !important; }
              #dsh-mail-panel [data-dsh-btn="primary"]:active,
              #dsh-mail-panel [data-dock-view]:active,
              #dsh-mail-panel [data-prompt-card="2"]:active,
              #dsh-mail-panel [data-prompt-card="3"]:active,
              #dsh-mail-panel [data-prompt-card="4"]:active,
              #dsh-mail-panel [data-prompt-card="5"]:active { transform: scale(0.985); }
              @media (prefers-reduced-motion: reduce) {
                #dsh-mail-panel { animation: none !important; }
                #dsh-mail-panel *, [data-dsh-mail-float="true"], [data-dsh-mail-float="true"] * { transition: none !important; }
              }
              @media (prefers-reduced-transparency: reduce) {
                #dsh-mail-panel,
                [data-dsh-mail-float="true"] {
                  backdrop-filter: none !important;
                  -webkit-backdrop-filter: none !important;
                }
                #dsh-mail-panel { background: var(--dsh-bg-panel-solid) !important; }
                [data-dsh-mail-float="true"] { background: var(--dsh-bg-capsule-solid) !important; }
              }
              @supports not ((backdrop-filter: blur(1px)) or (-webkit-backdrop-filter: blur(1px))) {
                #dsh-mail-panel { background: var(--dsh-bg-panel-solid) !important; }
                [data-dsh-mail-float="true"] { background: var(--dsh-bg-capsule-solid) !important; }
              }
            `;
            document.head.appendChild(style);
            return () => style.remove();
          });
        }
        if (typeof ctx.effect === "function" && typeof MutationObserver === "function" && typeof document !== "undefined") {
          ctx.effect(() => {
            let lastDark = detectIsDarkTheme();
            const syncTheme = () => {
              invalidateThemeCache();
              const nextDark = detectIsDarkTheme(true);
              if (nextDark !== lastDark) {
                lastDark = nextDark;
                store.set({});
              }
            };
            const observer = new MutationObserver(syncTheme);
            const obsOpts = { attributes: true, attributeFilter: ["data-theme", "data-mode", "class"] };
            if (document.documentElement) observer.observe(document.documentElement, obsOpts);
            if (document.body) observer.observe(document.body, obsOpts);
            const mq = (typeof window !== "undefined" && typeof window.matchMedia === "function")
              ? window.matchMedia("(prefers-color-scheme: light)")
              : null;
            mq?.addEventListener?.("change", syncTheme);
            return () => {
              observer.disconnect();
              mq?.removeEventListener?.("change", syncTheme);
            };
          });
        }
        if (typeof ctx.effect === "function" && typeof ctx.locale?.subscribe === "function") {
          ctx.effect(() => ctx.locale.subscribe(() => store.set({})));
        }
        // The capsule mounts in conversation.input.left (inside the composer tool row,
        // right beside the permission control), while the modal setup panel registers
        // in shell.overlay so its dialog and backdrop cover the full window.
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
        fetchState,
        searchMails,
        postSetup,
        postAction,
        MailFloat,
        MailOverlay,
        notificationItems,
        t,
        isLoopbackUrl,
        isGuideUrl,
        isViewUrl,
        buildViewUrl,
        isMailUrl,
        buildMailUrl,
        sendPromptToComposer,
        closePanel,
        clearNotice,
        reconcileNotice,
        noticeText,
        errorText,
        MESSAGES,
        hoverTooltipText,
        measureAnchorRect,
        resolvePanelLayout,
        isEditableElement,
        focusHostComposer,
        detectIsDarkTheme,
        invalidateThemeCache,
        localizeShortcut,
      },
    };
    return client;
  },
});
