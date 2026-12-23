"""Visual check for the Open Positions "Add / Avg" column.

Seeds a throwaway browser profile with one position in every plan state (the
price-refresh API is mocked so each state is deterministic), then checks the
rendered cell text against the expected value, screenshots the positions card
at desktop / tablet / phone widths, and reports horizontal overflow.

Run: /home/z/.venv/bin/python3 scripts/visual_check_add_col.py
"""
import json
import os
import re
import sys

from playwright.sync_api import sync_playwright

URL = "http://localhost:3000/"
OUT = "/tmp/render"
VIEWPORTS = [("desktop", 1440, 900), ("tablet", 820, 1180), ("phone", 390, 844)]
HEADER = "Add / Avg ₹"

# symbol, entry, stop, shares, mocked live price -> expected cell text
POSITIONS = [
    ("WAITCO", 1000, 950, 10, 1010, "₹975.00\non a 3.5% dip"),
    ("ADDCO", 500, 480, 20, 489, "Add now\n+20 sh → avg ₹494.50"),
    ("NOADDCO", 200, 190, 50, 191.5, "No add\ntoo close to stop"),
    ("STOPCO", 300, 285, 30, 283, "Below stop\nexit — don't average"),
    ("NOSTOPCO", 50, 0, 200, 51, "No stop set"),
]


def positions_json():
    return [
        {
            "id": f"{s}-1", "symbol": s, "longName": f"{s} Industries Ltd",
            "entryPrice": e, "shares": q, "entryDate": "2026-12-15T10:00:00.000Z",
            "stopPrice": st, "target1": e + max(e - st, 1) * 2, "target2": e + max(e - st, 1) * 3,
            "setupType": "UPTREND", "setupGrade": "A", "signalScore": 80,
            "rrMultiplier": {"t1": 2, "t2": 3}, "sector": "Test",
        }
        for s, e, st, q, _ltp, _exp in POSITIONS
    ]


def main():
    os.makedirs(OUT, exist_ok=True)
    failures = 0
    with sync_playwright() as pw:
        browser = pw.chromium.launch()
        context = browser.new_context(viewport={"width": 1440, "height": 900})
        context.add_init_script(
            "localStorage.setItem('nifty_positions', %s);" % json.dumps(json.dumps(positions_json()))
        )
        live = {s: ltp for s, _e, _st, _q, ltp, _x in POSITIONS}
        context.route(
            "**/api/refresh-prices",
            lambda route: route.fulfill(
                status=200, content_type="application/json",
                body=json.dumps({"prices": {s: {"price": p} for s, p in live.items()}, "source": "mock"}),
            ),
        )
        page = context.new_page()
        page_errors = []
        page.on("pageerror", lambda e: page_errors.append(str(e)))
        page.goto(URL, wait_until="domcontentloaded", timeout=60000)
        page.get_by_text("Open Positions").wait_for(timeout=60000)
        card = page.locator("div.card-pastel", has_text="Open Positions").first
        card.get_by_role("button", name=re.compile("Refresh Prices|LTP")).click()
        page.wait_for_selector('span[title="Live (refreshed)"]', timeout=15000)

        got = page.evaluate(
            """(header) => {
                const table = [...document.querySelectorAll('table')].find(t => t.innerText.includes(header));
                const heads = [...table.querySelectorAll('thead th')].map(th => th.innerText.trim());
                const idx = heads.indexOf(header);
                const rows = [...table.querySelectorAll('tbody tr')].filter(tr => tr.children.length > 2);
                return {
                    nCols: heads.length,
                    cells: rows.map(tr => ({
                        symbol: tr.children[0].querySelector('div').innerText.trim(),
                        text: tr.children[idx].innerText.trim(),
                        tip: tr.children[idx].title,
                    })),
                };
            }""",
            HEADER,
        )
        print(f"table columns: {got['nCols']}")
        expected = {s: text for s, _e, _st, _q, _ltp, text in POSITIONS}
        for cell in got["cells"]:
            ok = cell["text"] == expected.get(cell["symbol"])
            failures += 0 if ok else 1
            print(f"{'ok  ' if ok else 'FAIL'} {cell['symbol']:<9} -> {cell['text']!r}")
            print(f"      tooltip: {cell['tip']}")

        for name, w, h in VIEWPORTS:
            page.set_viewport_size({"width": w, "height": h})
            page.wait_for_timeout(400)
            m = page.evaluate(
                """(header) => {
                    // textContent, not innerText: the header is display:none below md and innerText skips it
                    const wrap = [...document.querySelectorAll('.table-scroll-wrapper')]
                        .find(el => el.textContent.includes(header));
                    const col = [...wrap.querySelectorAll('thead th')].find(th => th.textContent.trim() === header);
                    // name whatever sticks out past the right edge of the viewport
                    const offenders = [...document.querySelectorAll('body *')]
                        .filter(el => {
                            const r = el.getBoundingClientRect();
                            return r.width > 0 && r.right > window.innerWidth + 1 && getComputedStyle(el).position !== 'fixed';
                        })
                        .slice(0, 5)
                        .map(el => {
                            const card = el.closest('div.card-pastel');
                            return {
                                tag: el.tagName, cls: String(el.className).slice(0, 50),
                                text: el.textContent.trim().slice(0, 70),
                                right: Math.round(el.getBoundingClientRect().right),
                                inPositionsCard: !!card && card.textContent.includes('Open Positions'),
                            };
                        });
                    return {
                        pageOverflow: document.documentElement.scrollWidth - window.innerWidth,
                        tableOverflow: wrap.scrollWidth - wrap.clientWidth,
                        colVisible: !!col && getComputedStyle(col).display !== 'none',
                        offenders,
                    };
                }""",
                HEADER,
            )
            card.scroll_into_view_if_needed()
            path = f"{OUT}/pos-{name}.png"
            card.screenshot(path=path)
            print(
                f"{name:<8} {w}px: column visible={m['colVisible']}  page horizontal overflow={m['pageOverflow']}px  "
                f"table scrolls inside its wrapper={m['tableOverflow']}px  -> {path}"
            )
            for o in m["offenders"]:
                print(f"      sticks out: <{o['tag']}> right={o['right']} inPositionsCard={o['inPositionsCard']} text={o['text']!r}")
            if not m["colVisible"]:
                continue
            # Layout integrity of the new column (no eyes on the screenshot, so
            # measure): clipped text, unintended wrapping, header height.
            g = page.evaluate(
                """(header) => {
                    const wrap = [...document.querySelectorAll('.table-scroll-wrapper')]
                        .find(el => el.textContent.includes(header));
                    const ths = [...wrap.querySelectorAll('thead th')];
                    const idx = ths.findIndex(th => th.textContent.trim() === header);
                    const lh = el => parseFloat(getComputedStyle(el).lineHeight) || parseFloat(getComputedStyle(el).fontSize) * 1.4;
                    const lines = el => Math.round(el.getBoundingClientRect().height / lh(el));
                    const th = ths[idx];
                    const rows = [...wrap.querySelectorAll('tbody tr')].filter(tr => tr.children.length > 2);
                    return {
                        header: { w: Math.round(th.getBoundingClientRect().width), lines: lines(th),
                                  neighbours: [ths[idx - 1], ths[idx + 1]].filter(Boolean).map(lines) },
                        cells: rows.map(tr => {
                            const td = tr.children[idx];
                            const parts = [...td.querySelectorAll(':scope > div, :scope > span')];
                            return {
                                symbol: tr.children[0].querySelector('div').textContent.trim(),
                                w: Math.round(td.getBoundingClientRect().width),
                                clipped: parts.some(d => d.scrollWidth > d.clientWidth + 1),
                                lines: parts.map(lines),
                            };
                        }),
                    };
                }""",
                HEADER,
            )
            bad = [c for c in g["cells"] if c["clipped"] or any(n != 1 for n in c["lines"])]
            failures += len(bad)
            print(
                f"      layout: column {g['header']['w']}px wide, header lines={g['header']['lines']} "
                f"(neighbours {g['header']['neighbours']}), cells {[(c['w'], c['lines']) for c in g['cells']]}, "
                f"clipped={[c['symbol'] for c in g['cells'] if c['clipped']]}"
            )
            for c in bad:
                print(f"      PROBLEM {c['symbol']}: clipped={c['clipped']} lines={c['lines']}")
        browser.close()

    if page_errors:
        failures += 1
        print("PAGE ERRORS:", page_errors)
    print(f"\n{'PASS' if not failures else 'FAIL'} — {failures} problem(s)")
    sys.exit(1 if failures else 0)


if __name__ == "__main__":
    main()
