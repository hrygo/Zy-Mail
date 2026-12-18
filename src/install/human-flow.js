import { replacePolicyCommand } from "./policy-actions.js";
import { installerResumeCommand } from "./process.js";
import { DAILY_HANDOFF_GUIDE, DAILY_HANDOFF_STATUS, WORKBENCH_GUIDE, safeWebuiUrl } from "./progress.js";

export function humanResumeArgs(result) {
  if (result?.phase === "configuration" || result?.phase === "credentials") {
    return ["onboard", "--if-needed"];
  }
  if (result?.phase === "authentication") return ["login"];
  if (result?.phase === "enhancements") {
    if (result.next_actions?.some((item) => item.code === "CONFIGURE_ENHANCEMENTS")) {
      return ["onboard", "--enhancements"];
    }
    if (result.next_actions?.some((item) => item.code === "HANDOFF_AUTOMATION_TO_AGENT")) return null;
  }
  return null;
}

export function webuiUrlFromResult(result) {
  const healthUrl = result?.service?.health_url;
  return typeof healthUrl === "string" ? safeWebuiUrl(healthUrl.replace(/\/api\/health\/?$/u, "")) : null;
}

function actionText(item) {
  // Machine codes such as REMOVE_OLD_CLI are for --json. A person reading the
  // terminal cannot act on them, so the human path falls back to plain advice.
  return item?.description || item?.command || item?.path || "请按安装提示继续";
}

function persistentServiceReady(service) {
  return service?.ok === true
    && service.registered === true
    && service.enabled === true
    && service.active === true
    && service.healthy === true;
}

function pushUnique(lines, value) {
  if (value && !lines.includes(value)) lines.push(value);
}

/**
 * Two spellings of the same step are the same step. The closure carries the
 * exact flags it will run with (`zy-mail onboard --if-needed`), while the
 * action list states the bare intent (`zy-mail onboard`); comparing the raw
 * strings let both appear and the reader saw two jobs to do.
 */
function commandKey(value) {
  return String(value)
    .replace(/\s+/g, " ")
    .trim()
    .split(" ")
    .filter((token) => !token.startsWith("-"))
    .join(" ");
}

/** Plain-language reason for `policy_error`, because "无法读取" alone sends people to support. */
function policyFailureText(policy) {
  const expiresAt = policy?.policy_expires_at ? String(policy.policy_expires_at).slice(0, 10) : "";
  if (policy?.policy_error === "POLICY_EXPIRED") {
    return `本机的收件人策略已过有效期${expiresAt ? `（有效期到 ${expiresAt}）` : ""}`;
  }
  if (policy?.policy_error === "POLICY_INVALID") {
    return "本机的收件人策略无法解析或校验";
  }
  return "本机还没有可用的收件人策略";
}

function closureCommands(result, platform) {
  const commands = [];
  const installer = installerResumeCommand(platform);
  const webuiUrl = webuiUrlFromResult(result);

  if (result?.phase === "policy") {
    if (result.policy?.policy_error) {
      pushUnique(commands, replacePolicyCommand(platform));
      pushUnique(commands, "zy-mail policy status");
      return commands;
    }
    if (result.policy?.policy_package_available?.version) {
      pushUnique(commands, installer);
      pushUnique(commands, "zy-mail policy status");
      return commands;
    }
    pushUnique(commands, platform === "win32"
      ? "将 zymail-private-policy-<version>.zip 放入发行包的 packages\\ 目录"
      : "将 zymail-private-policy-<version>.zip 放入发行包的 packages/ 目录");
    pushUnique(commands, installer);
    pushUnique(commands, "zy-mail policy status");
    return commands;
  } else if (result?.phase === "configuration" || result?.phase === "credentials") {
    pushUnique(commands, "zy-mail onboard --if-needed");
  } else if (result?.phase === "authentication") {
    pushUnique(commands, "zy-mail login");
  } else if (result?.phase === "enhancements") {
    if (result.next_actions?.some((item) => item.code === "CONFIGURE_ENHANCEMENTS")) {
      pushUnique(commands, "zy-mail onboard --enhancements");
    }
  } else if (result?.phase === "service" && platform === "win32") {
    pushUnique(commands, ".\\setup.ps1 -InstallWebui -NoOpen");
  }

  pushUnique(commands, installer);
  pushUnique(commands, "zy-mail doctor --online");
  // Offering to open an address that nothing is listening on sends the operator
  // to a connection error and makes the checklist look wrong. The URL only
  // belongs here once this machine actually serves it.
  if (webuiUrl && persistentServiceReady(result?.service)) {
    if (platform === "win32") pushUnique(commands, `Start-Process '${webuiUrl}'`);
    else if (platform === "darwin") pushUnique(commands, `open ${webuiUrl}`);
    else pushUnique(commands, `xdg-open ${webuiUrl}`);
  }
  return commands;
}

function dshPluginSummaryLine(result) {
  const dshPlugin = result?.skill?.dsh_plugin;
  if (!dshPlugin) return null;
  if (dshPlugin.status === "installed" && Array.isArray(dshPlugin.profiles) && dshPlugin.profiles.length > 0) {
    return "DSH 邮件插件已配置完成。如果 DSH 正在运行，请完全退出并重新打开，然后检查邮件入口。";
  }
  if (dshPlugin.status === "deferred") {
    return "检测到本机的 DSH 环境，但还没完成初始化。先打开一次 DSH，再重新运行安装器，插件会自动装好。";
  }
  return null;
}

export function humanResultLines(result, { version = "", platform = process.platform } = {}) {
  const resumeCommand = installerResumeCommand(platform);
  const dshLine = dshPluginSummaryLine(result);
  const webuiUrl = webuiUrlFromResult(result);
  const workbenchLine = webuiUrl ? `  打开工作台  ${webuiUrl}` : "  查看工作台地址  zy-mail webui status";
  const migrationHandoff = result?.migration?.migration_handoff;
  if (result?.phase === "migration_handoff" && migrationHandoff?.status === "pending") {
    return [
      `Zy-Mail v${migrationHandoff.target_version} 已暂存，v${migrationHandoff.source_version} 继续运行。`,
      "将以下提示词交给 AI 助手，先在隔离副本中准备迁移：",
      migrationHandoff.prompt,
      "完成数据迁移和版本切换后，运行 `zy-mail doctor --online` 验收。",
    ];
  }
  if (result?.status === "ready") {
    const versionTag = version ? ` v${version}` : "";
    const lines = [`🎉🎉 Zy-Mail${versionTag} 已安装并可用！`];
    lines.push("");
    lines.push(`  版本      ${version ? `v${version}` : "当前版本"}`);
    lines.push(workbenchLine);
    lines.push("  服务管理  zy-mail webui status / start / stop");
    lines.push("");
    lines.push("下一步：");
    const steps = [
      WORKBENCH_GUIDE,
      "确认安装完整与在线状态：`zy-mail doctor --online`",
    ];
    if (dshLine) steps.push(dshLine);
    // Say where the browser came from only on the run that actually installed
    // it. Repeat installs are quiet; a surprising "offline bundle" line there
    // would read as if something had changed.
    if (result.browser?.status === "installed" && result.browser.source === "offline_bundle") {
      steps.push("Chromium 浏览器组件已由可选离线包安装，本次没有联网下载。");
    }
    const pendingPolicy = result.policy?.policy_package_available;
    if (pendingPolicy?.version) {
      steps.push("已保留你当前的收件人策略。");
    }
    steps.forEach((step, index) => {
      lines.push(`${index + 1}. ${step}`);
    });
    // Resident "what you can add later" surface: a user who skipped the
    // optional features should still meet them on the final screen instead of
    // discovering them only through documentation. completion already carries
    // a human message per disabled feature — reuse it verbatim.
    const disabledEnhancements = (result.completion?.enhancements || [])
      .filter((item) => item.status === "disabled" && item.message);
    if (disabledEnhancements.length) {
      lines.push("");
      lines.push("可选功能还没有开启（不影响收发邮件，随时可补）：");
      for (const item of disabledEnhancements) lines.push(`- ${item.message}`);
      lines.push("想开启：运行 `zy-mail onboard --enhancements`，逐项设置即可。");
    }
    lines.push("");
    lines.push("点击工作台左上角的版本号，可查看和安装新版。");
    return lines;
  }

  if (result?.status === "needs_user_action") {
    const automationPromptSuppressed = result.automation_reminder?.suppressed === true;
    const automationOnly = result.exit_code === 0 && (automationPromptSuppressed ||
      (result.next_actions?.length > 0 && result.next_actions.every((item) => item.code === "HANDOFF_AUTOMATION_TO_AGENT")));
    if (automationOnly) {
      const lines = [
        DAILY_HANDOFF_STATUS,
        workbenchLine,
        "  服务管理  zy-mail webui status / start / stop",
        automationPromptSuppressed ? WORKBENCH_GUIDE : DAILY_HANDOFF_GUIDE,
      ];
      if (dshLine) lines.push(dshLine);
      const disabledEnhancements = (result.completion?.enhancements || [])
        .filter((item) => item.status === "disabled" && item.message);
      if (disabledEnhancements.length) {
        lines.push("可选功能还没有开启（不影响收发邮件，随时可补）：");
        for (const item of disabledEnhancements) lines.push(`- ${item.message}`);
        lines.push("想开启：运行 `zy-mail onboard --enhancements`，逐项设置即可。");
      }
      lines.push("设置后运行 `zy-mail doctor --online` 验收。");
      return lines;
    }
    const lines = [];
    if (dshLine) lines.push(dshLine);
    if (result.completion?.core_ready) {
      lines.push(`Zy-Mail ${version} 核心系统已就绪；以下已选增强项仍需完成：`);
    } else if (result.phase === "authentication") {
      if (persistentServiceReady(result.service)) {
        lines.push(`Zy-Mail ${version} 尚未完成邮箱认证；WebUI 服务已注册并运行，但邮件数据暂不可用。`);
        lines.push(`完成 \`zy-mail login\` 后，请重新运行 \`${resumeCommand}\`，由安装器重新检查邮箱认证并验证 WebUI 服务状态。`);
      } else {
        lines.push(`Zy-Mail ${version} 尚未完成邮箱认证；WebUI 服务尚未注册，因此当前地址暂不可访问。`);
        lines.push(`完成 \`zy-mail login\` 后，请重新运行 \`${resumeCommand}\`，由安装器继续注册并验证 WebUI 服务。`);
      }
    } else if (result.phase === "policy") {
      const preserved = result.policy?.policy_package_available;
      if (result.policy?.policy_error) {
        lines.push(`${policyFailureText(result.policy)}。在策略通过验证前，所有发送都会被拦下。`);
        lines.push("请向软件分发方领取单独下发的策略 ZIP。已安装的 CLI 可运行 `zy-mail policy update <zip>`。");
        if (result.policy?.profile_ready === false) {
          lines.push("组织邮箱配置也需要补齐，请向分发方领取含组织邮箱配置的策略 ZIP。");
        }
      } else if (preserved?.version) {
        lines.push(`已保留本机的收件人策略（现有版本 ${result.policy?.policy_version || "未知"}）。请联系软件分发方补齐组织邮箱配置，再重跑安装器。`);
      } else {
        lines.push(`Zy-Mail ${version} 的程序已准备好，但内部 profile/收件人策略尚未应用。请从包含内部配置的完整制品重新运行安装器；不会重复要求密码或 2FA。`);
      }
    } else if (result.phase === "browser") {
      // Chromium has two equally valid routes now. A network that cannot reach
      // the CDN is not a dead end: the optional bundle is the other half of the
      // choice, and the reader should never have to guess that it exists.
      const browser = result.browser || {};
      const hint = browser.offline_hint || "Chromium 可选离线包";
      const detail = browser.message ? `（${browser.message}）` : "";
      lines.push(`Zy-Mail ${version} 的程序已安装，但浏览器组件还没准备好${detail}；WebUI 靠它渲染邮件，因此邮件界面暂时打不开。`);
      lines.push(`还差这一步，二选一：把 ${hint} 放到安装器旁的 packages/ 目录后重跑安装器（无需联网）；或在网络可用后直接重跑安装器继续下载，已下载的部分会复用，不必重新输入密码或 2FA。若本机只能经代理访问外网，可先把 PLAYWRIGHT_DOWNLOAD_HOST 指向镜像地址再重跑。`);
      const fixed = "想固定用哪一种，重跑时加 `--chromium=offline`（只用离线包）或 `--chromium=download`（只用下载）。";
      lines.push(browser.offline_available
        ? `${fixed}旁边那份离线包这次没能用上，可换一份完整的再试。`
        : fixed);
    } else if (result.phase === "service") {
      // "registered、enabled、active、healthy 全部通过" is the shape of the
      // check, not something a reader can act on. `webui status` names the one
      // that failed, so the sentence points there instead.
      lines.push(`Zy-Mail ${version} 已完成邮箱认证，但 WebUI 后台服务还没起来：可能没注册、没设成开机自启、进程没在跑，或健康检查没通过。先执行 \`zy-mail webui status\` 看是哪一项。`);
    } else if (result.phase === "configuration") {
      lines.push(`Zy-Mail ${version} 的程序已安装，但还没有填姓名与工作邮箱；配置完成后 WebUI 才能显示邮件。`);
    } else if (result.phase === "credentials") {
      // A reader who answers every question and then presses Enter past the
      // password prompt has finished, as far as they can tell. This used to fall
      // through to a bare numbered list, so the run ended without ever saying
      // whether the thing got installed.
      const browserReady = ["ready", "installed", "preserved"].includes(result.browser?.status);
      lines.push(`Zy-Mail ${version} 的程序已安装${browserReady ? "，浏览器组件也已就绪" : ""}；还差邮箱密码与首次 2FA 登录，这两样都完成后 WebUI 才会显示邮件。`);
    } else {
      lines.push(`Zy-Mail ${version} 的程序已安装；还有配置项没有完成，按下列顺序执行即可。`);
    }
    // The numbered plan below is the actionable list. Repeating the same
    // command as a bullet above it reads as two separate things to do.
    const closure = closureCommands(result, platform);
    const covered = new Set(closure.map(commandKey));
    const bullets = [];
    for (const item of result.next_actions || []) {
      const text = actionText(item);
      if (covered.has(commandKey(text))) continue;
      bullets.push(`- ${text}`);
    }
    lines.push(...bullets);
    // The closure is always introduced by a blank line: it is a separate block
    // from the prose above it, and running the two together reads as one
    // sentence with a numbered list stuck to its end.
    if (lines.length > 0) lines.push("");
    lines.push(platform === "win32"
      ? "Windows 完成闭环（按顺序执行）："
      : "完成闭环（按顺序执行）：");
    for (const [index, command] of closure.entries()) {
      lines.push(`${index + 1}. ${command}`);
    }
    // A three-command checklist reads like homework. These are the terminal
    // user's sequence; the graphical path is one action the installer cannot
    // do for you, then double-click again and it chains the rest itself. Keep
    // the list, but say so in words that hold for every phase (a browser
    // failure needs a file placed, not a password typed).
    if (closure.length > 1) {
      lines.push("");
      lines.push("按提示完成需要本人操作的步骤后，重新运行同一个安装入口。安装器会接着做剩下的检查，不必逐条敲命令。");
    }
    return lines;
  }

  // The only English headline left in the human journey, and the one a
  // blocked user reads first. The engine's error.message is written for a
  // developer and stays in --json; a person needs the state, the actions in
  // plain words, and one thing to run next.
  const lines = [`Zy-Mail ${version} 这次没能装完，已经改动的部分会自动保留，不会破坏已有数据。`];
  for (const item of result?.next_actions || []) lines.push(`- ${actionText(item)}`);
  lines.push("");
  lines.push("完成后重新运行同一个安装入口。安装器会从中断处继续，已完成的配置可复用。");
  if (result?.phase === "service") lines.push("如果反复停在同一步，先执行 `zy-mail webui status` 看具体是哪一项没通过。");
  return lines;
}

/**
 * Run safe human recovery commands across consecutive interactive phases
 * (`configuration` -> `authentication` -> `enhancements`) and re-evaluate
 * readiness after each step. A non-zero child result stops further chaining
 * while still performing a state-aware recheck.
 */
export async function resumeAfterInteractiveAction({
  result,
  wrapperPath,
  childOptions,
  spawnImpl,
  reloadConfigImpl,
  runInstallImpl,
  maxSteps = 3,
}) {
  let currentResult = result;
  let lastResumeArgs = null;
  let lastChildResult = null;
  let rechecked = false;
  const seenCommands = new Set();
  const steps = [];

  for (let step = 0; step < maxSteps; step += 1) {
    const resumeArgs = humanResumeArgs(currentResult);
    if (!resumeArgs) break;
    const commandKey = resumeArgs.join("\0");
    if (seenCommands.has(commandKey)) break;
    seenCommands.add(commandKey);

    const childResult = spawnImpl(wrapperPath, resumeArgs, childOptions);
    reloadConfigImpl();
    currentResult = await runInstallImpl();
    lastResumeArgs = resumeArgs;
    lastChildResult = childResult;
    rechecked = true;
    steps.push({ resumeArgs, childResult });

    if (childResult?.error || childResult?.status !== 0) break;
    if (currentResult?.status !== "needs_user_action") break;
  }

  return {
    result: currentResult,
    resumeArgs: lastResumeArgs,
    childResult: lastChildResult,
    rechecked,
    steps,
  };
}
