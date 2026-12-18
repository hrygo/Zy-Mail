import { Component, StrictMode, type ErrorInfo, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { StandaloneDesktopStatusBanner } from "./components/StandaloneDesktopStatusBanner";
import { initEmbedMode } from "./embed-mode";
import { installLocalSessionRecovery } from "./local-session";
import { hasTauriBridge } from "./utils/hostSurface";
import "./styles/tokens.css";
import "./index.css";
import "./styles/workbench.css";
import "./styles/compose.css";
import "./styles/mail-workspace.css";
import "./styles/drafts.css";
import "./styles/search.css";
import "./styles/update.css";
import "./styles/ui.css";
import "./styles/desktop-bridge.css";

function ZyMailBrandMark() {
  return (
    <span className="zm-desktop-logo" aria-hidden="true">
      <svg width="32" height="32" viewBox="0 0 32 32" fill="none">
        <defs>
          <linearGradient id="zm-prism" x1="4" y1="6" x2="28" y2="26" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#22D3EE" />
            <stop offset="52%" stopColor="#818CF8" />
            <stop offset="100%" stopColor="#F8FAFC" />
          </linearGradient>
        </defs>
        <rect x="4" y="7" width="24" height="18" rx="3.4" fill="rgba(129,140,248,0.18)" stroke="rgba(165,180,252,0.45)" strokeWidth="0.8" />
        <path
          d="M6.5 9.5H25.5L13.2 19.2L25.5 22.5H6.5L18.8 12.8L6.5 9.5Z"
          fill="url(#zm-prism)"
        />
        <path
          d="M16 12.6L16.75 15.1L19.25 15.85L16.75 16.6L16 19.1L15.25 16.6L12.75 15.85L15.25 15.1L16 12.6Z"
          fill="#FFFFFF"
        />
      </svg>
    </span>
  );
}

class AppErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error): { error: Error } {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error("[Zy-Mail] Uncaught render error:", error, info.componentStack);
  }

  render() {
    if (this.state.error) {
      return (
        <main className="zm-desktop-shell" role="alert" data-testid="app-error-boundary">
          <div className="zm-desktop-brand">
            <ZyMailBrandMark />
            <div className="zm-desktop-brand-text">
              <div className="zm-desktop-brand-row">
                <h1 className="zm-desktop-brand-title">Zy-Mail</h1>
                <span className="zm-desktop-brand-badge">AI-Native</span>
              </div>
              <span className="zm-desktop-brand-subtitle">本地优先智能邮件客户端</span>
            </div>
          </div>
          <div className="zm-desktop-container">
            <div className="onboarding-callout zm-desktop-card zm-desktop-card--error">
              <div className="zm-desktop-card-body">
                <h2 className="onboarding-callout-title zm-desktop-card-title">Zy-Mail 页面渲染异常</h2>
                <p className="onboarding-callout-text zm-desktop-card-text">
                  {this.state.error.message || "发生未知前端错误"}
                </p>
                <details className="zm-desktop-details">
                  <summary>查看技术堆栈信息</summary>
                  <pre>{this.state.error.stack || String(this.state.error)}</pre>
                </details>
                <div className="zm-desktop-actions">
                  <button
                    type="button"
                    className="onboarding-btn-primary zm-desktop-btn-primary"
                    onClick={() => window.location.reload()}
                  >
                    重新加载
                  </button>
                </div>
              </div>
            </div>
          </div>
        </main>
      );
    }
    return this.props.children;
  }
}

function DesktopBootstrapShell() {
  return (
    <main
      className="app-shell-root zm-desktop-shell"
      data-testid="desktop-bootstrap-shell"
      aria-live="polite"
    >
      <div className="zm-desktop-brand">
        <ZyMailBrandMark />
        <div className="zm-desktop-brand-text">
          <div className="zm-desktop-brand-row">
            <h1 className="zm-desktop-brand-title">Zy-Mail</h1>
            <span className="zm-desktop-brand-badge">AI-Native</span>
          </div>
          <span className="zm-desktop-brand-subtitle">本地优先 · 智能原生邮件工作台</span>
        </div>
      </div>
      <div className="zm-desktop-container">
        <StandaloneDesktopStatusBanner />
      </div>
      <span className="zm-desktop-footer">
        数据仅保存在本机 · 零外部浏览器依赖
      </span>
    </main>
  );
}

const isTauriBootstrapOrigin =
  typeof window !== "undefined"
  && window.location?.protocol === "tauri:"
  && hasTauriBridge();

// Keeps every request inside the LocalSession lifecycle: the first one waits for the startup
// nonce exchange, and a request rejected because the resident service restarted is retried once
// with a fresh session instead of failing until the user reloads the page.
initEmbedMode();
installLocalSessionRecovery();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <AppErrorBoundary>
      {isTauriBootstrapOrigin ? <DesktopBootstrapShell /> : <App />}
    </AppErrorBoundary>
  </StrictMode>,
);
