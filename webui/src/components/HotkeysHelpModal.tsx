import React, { useEffect, useRef } from "react";
import { restoreFocusSafely, trapFocusInContainer } from "../utils/focusTrap";

interface HotkeysHelpModalProps {
  isOpen: boolean;
  onClose: () => void;
}

export const HOTKEY_SECTIONS: ReadonlyArray<{
  title: string;
  items: ReadonlyArray<{
    keys: readonly string[];
    description: string;
  }>;
}> = [
  {
    title: "应用与视图切换",
    items: [
      { keys: ["⌘N"], description: "新建邮件（Windows/Linux 支持 Ctrl+N）" },
      { keys: ["⌘,"], description: "打开偏好设置（Windows/Linux 支持 Ctrl+,）" },
      { keys: ["⌘\\"], description: "折叠 / 展开左侧导航栏（Windows/Linux 支持 Ctrl+\\）" },
      { keys: ["⌘⇧L"], description: "在今日视图切换分栏预览（桌面端菜单）" },
      { keys: ["⌘R"], description: "桌面端立即同步收件箱（浏览器保持原生刷新）" },
      { keys: ["⌘P"], description: "打印当前邮件或视图（桌面端菜单）" },
      { keys: ["⌘1", "⌘6"], description: "依次切换主视图（今日 / 收件箱 / 发件箱 / 草稿箱 / 行动项 / 知识）" },
      { keys: ["⌘7"], description: "直达垃圾邮件" },
    ],
  },
  {
    title: "今日工作台分诊",
    items: [
      { keys: ["j", "k"], description: "移动到下一封 / 上一封邮件（或今日卡片）" },
      { keys: ["Enter"], description: "在今日视图打开选中邮件的原文阅读" },
      { keys: ["e"], description: "在今日视图完成待办或标记已处理并前进；在邮件列表切换已处理" },
      { keys: ["h"], description: "在今日视图打开选中卡片的推迟提醒菜单" },
      { keys: ["1", "2", "3"], description: "在推迟提醒菜单打开时快选今天稍后 / 明天上午 / 下周一" },
      { keys: ["t"], description: "在今日视图将选中待办加入或移出今天" },
      { keys: ["z", "⌘Z"], description: "在今日视图撤销最近一次本地操作（Windows/Linux 支持 Ctrl+Z）" },
    ],
  },
  {
    title: "列表浏览与批量操作",
    items: [
      { keys: ["Shift+J", "Shift+K"], description: "连续向下 / 向上扩展勾选邮件" },
      { keys: ["x"], description: "勾选 / 取消勾选当前邮件（支持 ⌘/Ctrl+点击 或 Shift+点击 邮件行）" },
      { keys: ["⌘A"], description: "全选 / 取消全选本页邮件（Windows/Linux 支持 Ctrl+A）" },
      { keys: ["u"], description: "切换当前邮件为已读 / 未读" },
      { keys: ["Esc"], description: "关闭浮层/详情，或清空当前批量选择的邮件" },
    ],
  },
  {
    title: "回复与全局导航",
    items: [
      { keys: ["r"], description: "回复发件人（今日视图与邮件列表通用）" },
      { keys: ["a"], description: "回复全部收件人" },
      { keys: ["f"], description: "转发当前邮件" },
      { keys: ["⌘↵"], description: "发送邮件，或在会话底部快捷回复栏提交回复（Windows/Linux 支持 Ctrl+↵）" },
      { keys: ["右键"], description: "在今日、会话与邮件列表打开行级快捷菜单（Shift+右键 保留浏览器原生菜单）" },
      { keys: ["Space"], description: "在邮件正文图片上打开或关闭大图预览" },
      { keys: ["⌘K"], description: "打开全局命令面板（搜邮件 / 切视图 / 调操作）" },
      { keys: ["/", "⌘/"], description: "聚焦全局邮件搜索（Windows/Linux 支持 Ctrl+/）" },
      { keys: ["?"], description: "打开或关闭快捷键说明" },
    ],
  },
];

export function HotkeysHelpModal({ isOpen, onClose }: HotkeysHelpModalProps) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeButtonRef.current?.focus({ preventScroll: true });
    return () => {
      restoreFocusSafely(previous);
    };
  }, [isOpen]);

  if (!isOpen) return null;

  return (
    <div
      className="modal-backdrop hotkeys-modal-backdrop"
      style={{
        position: "fixed",
        inset: 0,
        backgroundColor: "var(--native-dialog-scrim)",
        WebkitBackdropFilter: "blur(6px)",
        backdropFilter: "blur(var(--native-dialog-blur))",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        zIndex: "var(--layer-modal)",
        padding: 16,
      }}
      onClick={onClose}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (event.key === "Escape" || event.key === "?") {
          event.preventDefault();
          event.stopPropagation();
          event.nativeEvent.stopImmediatePropagation();
          onClose();
          return;
        }
        if (event.key === "Tab") {
          trapFocusInContainer(dialogRef.current, event);
        }
      }}
    >
      <div
        ref={dialogRef}
        className="hotkeys-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="hotkeys-modal-title"
        style={{
          background: "var(--native-dialog-bg)",
          borderRadius: "var(--radius-xl)",
          width: "100%",
          maxHeight: "84vh",
          display: "flex",
          flexDirection: "column",
          boxShadow: "var(--shadow-native-dialog)",
          border: "var(--border-width) solid var(--native-dialog-border)",
          overflow: "hidden",
        }}
        onClick={(event) => event.stopPropagation()}
      >
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            padding: "16px 20px",
            borderBottom: "1px solid var(--border-subtle)",
          }}
        >
          <div>
            <h2 id="hotkeys-modal-title" className="status-modal__title">
              键盘快捷键
            </h2>
            <p className="status-modal__subtitle">
              在今日工作台、邮件列表或搜索结果页无需离开键盘即可浏览、分诊与快速回复
            </p>
          </div>
          <button
            ref={closeButtonRef}
            type="button"
            onClick={onClose}
            className="btn btn-icon btn-secondary"
            aria-label="关闭快捷键说明"
            title="关闭快捷键说明"
          >
            ✕
          </button>
        </div>

        <div className="hotkeys-modal__body" style={{ padding: "16px 20px", overflowY: "auto" }}>
          {HOTKEY_SECTIONS.map((section) => (
            <section className="hotkeys-modal__section" key={section.title}>
              <h3 className="hotkeys-modal__section-title">{section.title}</h3>
              <dl className="hotkeys-modal__list">
                {section.items.map((item) => (
                  <div className="hotkeys-modal__row" key={item.keys.join("+")}>
                    <dt className="hotkeys-modal__keys">
                      {item.keys.map((key) => (
                        <kbd className="hotkeys-modal__kbd" key={key}>
                          {key}
                        </kbd>
                      ))}
                    </dt>
                    <dd className="hotkeys-modal__desc">{item.description}</dd>
                  </div>
                ))}
              </dl>
            </section>
          ))}
        </div>
      </div>
    </div>
  );
}
