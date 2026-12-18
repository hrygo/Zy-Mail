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
        <main className="onboarding-callout" role="alert" data-testid="app-error-boundary">
          <div>
            <h2 className="onboarding-callout-title">Zy-Mail 页面渲染异常</h2>
            <p className="onboarding-callout-text">
              {this.state.error.message || "发生未知前端错误"}
            </p>
            <pre>{this.state.error.stack || String(this.state.error)}</pre>
            <button
              type="button"
              className="onboarding-btn-primary"
              onClick={() => window.location.reload()}
            >
              重新加载
            </button>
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
      className="app-shell-root"
      data-testid="desktop-bootstrap-shell"
      aria-live="polite"
      style={{
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        minHeight: "100vh",
        padding: 32,
        gap: 20,
        background: "var(--gradient-workspace-app)",
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
        <img
          src="./zymail-mail-icon.png"
          alt="Zy-Mail"
          width={40}
          height={40}
          className="brand-banner-silver__mail-icon"
        />
        <div className="brand-banner-silver__wordmark">
          <h1 className="brand-banner-silver__title">Zy-Mail</h1>
          <span className="brand-banner-silver__subtitle">本地邮件中心</span>
        </div>
      </div>
      <div style={{ width: "100%", maxWidth: 680 }}>
        <StandaloneDesktopStatusBanner />
      </div>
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
