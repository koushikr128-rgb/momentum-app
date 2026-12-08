"use client";
// Reusable error boundary. Wrap any subtree that might throw during render
// (e.g. a panel fed by API data with an unexpected shape). Without this, a
// single throw unmounts the entire app and loses all in-flight state —
// including newly-added positions whose save effect never ran. With it, the
// throw isolates to this subtree and the parent's state (positions, trades,
// watchlist) survives, so persistence still fires.
import React from "react";

type Props = { children: React.ReactNode; label?: string };
type State = { hasError: boolean; message?: string; count: number };

export class ErrorBoundary extends React.Component<Props, State> {
  state: State = { hasError: false, count: 0 };

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { hasError: true, message: error?.message || String(error) };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    // eslint-disable-next-line no-console
    console.error("[ErrorBoundary]", this.props.label || "section", error, info?.componentStack);
  }

  reset = () => this.setState((s) => ({ hasError: false, message: undefined, count: s.count + 1 }));

  render() {
    if (this.state.hasError) {
      return (
        <div className="rounded-lg border border-red-300 bg-red-50 p-4 text-sm text-red-800 dark:border-red-800 dark:bg-red-950/40 dark:text-red-300 my-2">
          <p className="font-semibold mb-1">⚠️ {this.props.label || "This section"} hit a render error.</p>
          <p className="text-xs mb-2 opacity-80 break-words">{this.state.message || "Unknown error"}</p>
          <p className="text-[10px] mb-2 opacity-70">Your positions, trades and watchlist are safe — only this panel failed. Use Data → Export backup to be sure.</p>
          <button onClick={this.reset} className="text-xs px-2 py-1 rounded border border-red-400 hover:bg-red-100 dark:hover:bg-red-900/40">Try again</button>
        </div>
      );
    }
    return this.props.children;
  }
}
