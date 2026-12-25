import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import "./index.css";

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
}

class RootErrorBoundary extends React.Component<
  { children: React.ReactNode },
  ErrorBoundaryState
> {
  constructor(props: { children: React.ReactNode }) {
    super(props);
    this.state = { hasError: false, message: "" };
  }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return {
      hasError: true,
      message: error?.message || "未知渲染异常",
    };
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="min-h-screen bg-[#070E1A] text-slate-100 flex items-center justify-center p-6 font-mono">
          <div className="max-w-lg w-full rounded-2xl border border-amber-500/40 bg-[#0D1729] p-6 space-y-4 shadow-2xl">
            <div className="text-sm font-bold text-amber-300">
              ⚠️ FCOS 界面遇到异常渲染状态（已自动拦截，本地数据安全无损）
            </div>
            <div className="text-xs text-slate-300 bg-black/30 rounded-lg p-3 break-words">
              {this.state.message}
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => this.setState({ hasError: false, message: "" })}
                className="px-3 py-1.5 rounded-lg bg-sky-600 hover:bg-sky-500 text-white text-xs font-bold cursor-pointer"
              >
                尝试恢复界面
              </button>
              <button
                type="button"
                onClick={() => window.location.reload()}
                className="px-3 py-1.5 rounded-lg border border-slate-600 hover:bg-slate-800 text-xs cursor-pointer"
              >
                重新加载工作台
              </button>
            </div>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <RootErrorBoundary>
      <App />
    </RootErrorBoundary>
  </React.StrictMode>
);
