"""Visual check for the Intraday ORB tab.

Loads the dashboard, clicks the Intraday tab, waits for real scan data (the
API runs for real — Yahoo 5m bars, ~2-15 s), asserts the panel sections render,
screenshots at desktop / tablet / phone widths, and reports horizontal
overflow (page-level scroll at 375px is a fail).

Run: /home/z/.venv/bin/python3 scripts/visual_check_intraday.py
"""
import os
import re
import sys

from playwright.sync_api import sync_playwright

URL = "http://localhost:3000/"
OUT = "/tmp/render"
VIEWPORTS = [("desktop", 1440, 900), ("tablet", 820, 1180), ("phone", 390, 844)]


def main():
    os.makedirs(OUT, exist_ok=True)
    failures = 0
    with sync_playwright() as pw:
        browser = pw.chromium.launch()
        context = browser.new_context(viewport={"width": 1440, "height": 900})
        page = context.new_page()
        page_errors = []
        page.on("pageerror", lambda e: page_errors.append(str(e)))
        page.goto(URL, wait_until="domcontentloaded", timeout=60000)

        # Open the Intraday tab (auto-loads + syncs the real scan)
        page.get_by_role("tab", name=re.compile("Intraday")).click()
        page.get_by_text("Intraday ORB", exact=False).first.wait_for(timeout=20000)
        # Wait for the scan to land; a dev-server recompile can 500 the first
        # fetch — reload once if the empty state is all we got.
        for attempt in range(2):
            page.wait_for_timeout(2500)
            has_counts = page.locator("text=/\\d+\\/\\d+ F&O symbols/").count() > 0
            if has_counts:
                break
            page.reload(wait_until="domcontentloaded", timeout=60000)
            page.get_by_role("tab", name=re.compile("Intraday")).click()
            page.wait_for_selector("text=/\\d+\\/\\d+ F&O symbols|No intraday scan/", timeout=150000)
        page.wait_for_timeout(800)

        got = page.evaluate(
            """() => {
                const body = document.body;
                const txt = body.innerText;
                return {
                    overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
                    hasLongSignals: txt.includes('Long signals'),
                    hasShortSignals: txt.includes('Short signals'),
                    hasArmed: txt.includes('Armed'),
                    hasChop: txt.includes('chop'),
                    hasNifty: txt.includes('NIFTY 50'),
                    hasRules: txt.includes('OR 9:15–9:30 IST') && txt.includes('Stop = OR midpoint'),
                    counts: (txt.match(/\\d+\\/\\d+ F&O symbols[^\\n]*/) || [''])[0],
                    sessionLine: (txt.match(/Market closed[^\\n]*/) || txt.match(/Market open[^\\n]*/) || [''])[0].slice(0, 90),
                };
            }"""
        )
        print(f"overflowX: {got['overflowX']}px")
        print(f"counts: {got['counts']}")
        print(f"session: {got['sessionLine']}")
        for key in ("hasNifty", "hasRules", "hasArmed"):
            ok = got[key]
            print(f"{'ok   ' if ok else 'FAIL '} {key}: {ok}")
            failures += 0 if ok else 1
        # long/short sections are data-dependent (a flat day may have none) — report only
        print(f"info  longSignals: {got['hasLongSignals']} shortSignals: {got['hasShortSignals']} chop: {got['hasChop']}")
        if got["overflowX"] > 1:
            print("FAIL  page-level horizontal overflow")
            failures += 1

        for name, w, h in VIEWPORTS:
            page.set_viewport_size({"width": w, "height": h})
            page.wait_for_timeout(700)
            ovf = page.evaluate("() => document.documentElement.scrollWidth - document.documentElement.clientWidth")
            page.screenshot(path=f"{OUT}/intraday_{name}.png", full_page=False)
            print(f"{'ok   ' if ovf <= 1 else 'FAIL '} {name} {w}px overflow {ovf}px -> {OUT}/intraday_{name}.png")
            if ovf > 1:
                failures += 1

        if page_errors:
            print(f"FAIL  page errors: {page_errors[:3]}")
            failures += 1
        browser.close()

    print(f"\n{'visual_check_intraday OK' if failures == 0 else f'{failures} FAILURES'}")
    sys.exit(1 if failures else 0)


if __name__ == "__main__":
    main()
