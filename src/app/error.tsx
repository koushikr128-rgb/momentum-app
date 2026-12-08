"use client";
// Route-level error boundary — backstop for anything that escapes the nested
// <ErrorBoundary> wrappers around each tab panel (e.g. a throw in the header or
// main layout). Without this, such a throw blanks the whole route. With it, the
// user gets a recoverable error + a way back instead of a white screen, and is
// told their saved data is untouched in localStorage.
import { useEffect } from "react";

export default function RouteError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    // eslint-disable-next-line no-console
    console.error("[route-error]", error);
  }, [error]);

  return (
    <div className="min-h-screen flex items-center justify-center p-6 bg-background">
      <div className="max-w-md w-full rounded-xl border border-red-300 bg-red-50 p-6 text-sm text-red-900 dark:border-red-800 dark:bg-red-950/40 dark:text-red-200">
        <h2 className="text-base font-bold mb-2">⚠️ Something broke while rendering the dashboard.</h2>
        <p className="text-xs mb-3 opacity-80 break-words">
          {error?.message || "Unknown render error."}
        </p>
        <p className="text-[11px] mb-4 opacity-75">
          Your saved positions, trades and watchlist are still safe in this browser. Use the Data → Import backup button after reloading if needed.
        </p>
        <div className="flex gap-2">
          <button
            onClick={reset}
            className="text-xs px-3 py-1.5 rounded-md border border-red-400 bg-white hover:bg-red-100 dark:bg-transparent dark:hover:bg-red-900/40 font-medium"
          >
            Try again
          </button>
          <button
            onClick={() => window.location.reload()}
            className="text-xs px-3 py-1.5 rounded-md border border-red-400 hover:bg-red-100 dark:hover:bg-red-900/40"
          >
            Reload page
          </button>
        </div>
      </div>
    </div>
  );
}
