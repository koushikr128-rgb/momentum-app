import Dashboard from "./Dashboard";

// Server component wrapper — route segment config is only respected in server
// components, not in 'use client' pages. force-dynamic prevents Next.js from
// prerendering the HTML shell as static (which serves it with
// Cache-Control: s-maxage=31536000 = 1-year CDN/edge cache). With this, the
// HTML is served no-store, so the preview tunnel never serves stale HTML
// referencing old broken JS chunks after a rebuild.
export const dynamic = "force-dynamic";

export default function Page() {
  return <Dashboard />;
}
