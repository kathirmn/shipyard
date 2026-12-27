import { Component, type ErrorInfo, type ReactNode } from "react";

interface Props {
  children: ReactNode;
}
interface State {
  error: Error | null;
  copied: boolean;
}

/** Prevents a runtime render exception in any panel from white-screening the entire workbench. */
export class ErrorBoundary extends Component<Props, State> {
  override state: State = { error: null, copied: false };

  static getDerivedStateFromError(error: Error): State {
    return { error, copied: false };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error("[Shipyard UI ErrorBoundary]", error, info.componentStack);
  }

  private copyError = () => {
    const err = this.state.error;
    if (!err || !navigator.clipboard) return;
    void navigator.clipboard.writeText(`${err.name}: ${err.message}\n${err.stack ?? ""}`).then(() => {
      this.setState({ copied: true });
      setTimeout(() => this.setState({ copied: false }), 2000);
    });
  };

  override render() {
    if (!this.state.error) return this.props.children;
    return (
      <div role="alert" data-testid="error-boundary" className="flex min-h-[100dvh] items-center justify-center bg-canvas p-6 text-ink">
        <div className="psc-card w-full max-w-lg space-y-4 p-6">
          <div className="space-y-1">
            <p className="font-mono text-[12px] font-semibold uppercase tracking-wide text-hazard">Unexpected interface error</p>
            <h1 className="text-[18px] font-semibold text-ink">Something went wrong in the workspace view</h1>
            <p className="text-[13.5px] text-ink-2">
              Your local server, runs, and patches are untouched. Reset this view to continue working.
            </p>
          </div>
          <pre className="psc-well max-h-36 overflow-auto whitespace-pre-wrap break-words p-3 font-mono text-[12px] text-ink-2">
            {this.state.error.message || "Unknown render error"}
          </pre>
          <div className="flex flex-wrap items-center gap-2.5">
            <button type="button" className="psc-btn-primary" onClick={() => this.setState({ error: null, copied: false })}>
              Reload workspace
            </button>
            <button type="button" className="psc-btn-secondary" onClick={this.copyError}>
              {this.state.copied ? "Copied error details" : "Copy error details"}
            </button>
          </div>
        </div>
      </div>
    );
  }
}
