#!/usr/bin/env python3
"""Text-based proxy for the visual check (model can't see images).
Extracts the laid-out PDF text via pdftotext and checks for the same issues a
visual pass would catch: duplicate paragraphs, broken numbering, Markdown
artifacts, empty table cells, leftover placeholders, and table content integrity.
"""
import subprocess, re, sys
from collections import Counter

PDF = "/home/z/my-project/download/Momentum_Screen_Complete_Data.pdf"
txt = subprocess.run(["pdftotext", "-layout", PDF, "-"], capture_output=True, text=True).stdout

pages = txt.split("\f")
print("PAGES:", len(pages))

# 1. Section numbering — expect 1, 2, 3, 3.1..3.10, 4, 5
heads = re.findall(r"^\s*((?:\d+\.?\d*\.?)\s+[A-Z][^\n]{4,})", txt, re.M)
print("\nSECTION HEADINGS found:", len(heads))
for h in heads[:18]:
    print("  ", h.strip()[:70])

# 2. Duplicate paragraph check (60+ char non-table lines appearing >1 time)
paras = [l.strip() for l in txt.split("\n") if len(l.strip()) >= 60 and not re.match(r"^[#\d|+]", l.strip())]
dupes = [p for p, c in Counter(paras).items() if c > 1]
print("\nDUPLICATE PARAGRAPHS (60+ chars):", len(dupes))
for d in dupes[:4]:
    print("  DUP:", d[:90])

# 3. Markdown artifacts + placeholders
bad = []
for needle in ["**", "|---|", "## ", "XXX", "TODO", "undefined", "【", "____",
               "NaN ", " null", "None", "{{", "}}"]:
    if needle in txt:
        bad.append(needle)
print("\nMARKDOWN/PLACEHOLDER ARTIFACTS:", bad if bad else "NONE")

# 4. Summary table — 10 fresh stocks present + their prices
print("\nSUMMARY TABLE — fresh stocks present?")
for sym in ["LAURUSLABS", "DIVISLAB", "ETERNAL", "BOSCHLTD", "PNB", "DLF",
            "KOTAKBANK", "HCLTECH", "HAL", "ICICIBANK"]:
    print("  ", sym, ":", "YES" if sym in txt else "MISSING")

# 5. Empty cell heuristic — lines that are just a label with no value adjacent
# (look for "Metric" rows where the value column is blank)
empty_val = 0
for m in re.finditer(r"^\s{2,}([A-Z][A-Za-z /()%]{4,40})\s{8,}$", txt, re.M):
    empty_val += 1
print("\nPOSSIBLE EMPTY VALUE CELLS (label-only rows):", empty_val)

# 6. Cover content
print("\nCOVER check:")
for k in ["Screen date: 11 Dec", "Universe: Top 100", "Data as of 11 Dec", "MOMENTUM"]:
    print("  ", k, "->", "YES" if k in txt else "MISSING")

# 7. Stale narrative gone
print("\nSTALE NARRATIVE gone?")
for k in ["2 December", "10 Dec", "Nifty 750", "rate-limit", "latest_prices"]:
    print("  ", k, "->", "STILL PRESENT" if k in txt else "gone")
