import { Component, StrictMode, type ErrorInfo, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { StandaloneDesktopStatusBanner } from "./components/StandaloneDesktopStatusBanner";
import { initEmbedMode } from "./embed-mode";
import { installLocalSessionRecovery } from "./local-session";
import { isTauriBootstrapOrigin } from "./utils/hostSurface";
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
      <svg width="42" height="42" viewBox="0 0 64 64" fill="none">
        <defs>
          <linearGradient id="zm-env" x1="8" y1="16" x2="54" y2="52" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#3B82F6" />
            <stop offset="55%" stopColor="#2563EB" />
            <stop offset="100%" stopColor="#1D4ED8" />
          </linearGradient>
          <linearGradient id="zm-spark-ring" x1="41" y1="7" x2="59" y2="25" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#A855F7" />
            <stop offset="50%" stopColor="#6366F1" />
            <stop offset="100%" stopColor="#22D3EE" />
          </linearGradient>
        </defs>
        <rect x="7" y="16" width="48" height="35" rx="8" fill="url(#zm-env)" />
        <path
          d="M10.5 20.5L29.6 35.2C30.4 35.8 31.6 35.8 32.4 35.2L51.5 20.5"
          stroke="#FFFFFF"
          strokeWidth="3"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <path
          d="M11.5 46.5L23.5 34.5M50.5 46.5L38.5 34.5"
          stroke="#FFFFFF"
          strokeOpacity="0.3"
          strokeWidth="2"
          strokeLinecap="round"
        />
        <circle cx="50" cy="15.5" r="8.5" fill="#0F172A" stroke="url(#zm-spark-ring)" strokeWidth="1.9" />
        <path
          d="M50 10.6L51.2 14.3L54.9 15.5L51.2 16.7L50 20.4L48.8 16.7L45.1 15.5L48.8 14.3L50 10.6Z"
          fill="#E0F2FE"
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
    console.error(`[${__ZYMAIL_BRAND_DISPLAY_NAME__}] Uncaught render error:`, error, info.componentStack);
  }

  render() {
    if (this.state.error) {
      return (
        <main className="zm-desktop-shell" role="alert" data-testid="app-error-boundary">
          <div className="zm-desktop-brand">
            <ZyMailBrandMark />
            <div className="zm-desktop-brand-text">
              <div className="zm-desktop-brand-row">
                <h1 className="zm-desktop-brand-title">{__ZYMAIL_BRAND_DISPLAY_NAME__}</h1>
                <span className="zm-desktop-brand-badge">AI-Native</span>
              </div>
              <span className="zm-desktop-brand-subtitle">本地优先智能邮件客户端</span>
            </div>
          </div>
          <div className="zm-desktop-container">
            <div className="onboarding-callout zm-desktop-card zm-desktop-card--error">
              <div className="zm-desktop-card-body">
                <h2 className="onboarding-callout-title zm-desktop-card-title">{__ZYMAIL_BRAND_DISPLAY_NAME__} 页面渲染异常</h2>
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
            <h1 className="zm-desktop-brand-title">{__ZYMAIL_BRAND_DISPLAY_NAME__}</h1>
            <span className="zm-desktop-brand-badge">AI-Native</span>
          </div>
          <span className="zm-desktop-brand-subtitle">本地优先 · 邮件工作台</span>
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

const tauriBootstrapOrigin = isTauriBootstrapOrigin();

// Keeps every request inside the LocalSession lifecycle: the first one waits for the startup
// nonce exchange, and a request rejected because the resident service restarted is retried once
// with a fresh session instead of failing until the user reloads the page.
initEmbedMode();
installLocalSessionRecovery();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <AppErrorBoundary>
      {tauriBootstrapOrigin ? <DesktopBootstrapShell /> : <App />}
    </AppErrorBoundary>
  </StrictMode>,
);
