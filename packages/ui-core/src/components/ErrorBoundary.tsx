import { Component, type ReactNode } from "react";
import { formatErrorBoundaryMessage, generateCorrelationId } from "../lib/error-boundary-policy";
import { KnExclamationCircleIcon } from "./chat-icons";

interface Props {
  children: ReactNode;
}

interface State {
  hasError: boolean;
  error: Error | null;
  correlationId: string | null;
}

export class ErrorBoundary extends Component<Props, State> {
  state: State = { hasError: false, error: null, correlationId: null };

  static getDerivedStateFromError(error: Error): State {
    return { hasError: true, error, correlationId: generateCorrelationId() };
  }

  componentDidCatch(error: Error, info: { componentStack?: string | null }) {
    console.error("[ErrorBoundary]", error, info.componentStack);
    if (navigator.sendBeacon) {
      const payload = JSON.stringify({
        message: error.message,
        stack: error.stack?.slice(0, 1024),
        component: info.componentStack?.slice(0, 512),
        url: window.location.href,
        ts: Date.now(),
        correlationId: this.state.correlationId,
      });
      navigator.sendBeacon("/a2a/telemetry/error", payload);
    }
  }

  handleReset = () => {
    this.setState({ hasError: false, error: null, correlationId: null });
  };

  render() {
    if (this.state.hasError) {
      const isDev = import.meta.env.DEV;
      return (
        <div className="kn-error-boundary">
          <KnExclamationCircleIcon className="kn-error-boundary__icon" />
          <h2>Something went wrong</h2>
          <p>
            {/* correlationId is always set alongside hasError by getDerivedStateFromError */}
            {formatErrorBoundaryMessage(this.state.error, this.state.correlationId as string, isDev)}
          </p>
          <button type="button" className="kn-error-boundary__retry" onClick={this.handleReset}>
            Try Again
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}
