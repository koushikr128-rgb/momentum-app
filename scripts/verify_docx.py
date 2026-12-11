#!/usr/bin/env python3
"""Verify the generated momentum Word doc: structure + no stale narrative/placeholders."""
import sys
from docx import Document

p = "/home/z/my-project/download/Momentum_Screen_Complete_Data.docx"
d = Document(p)

# Headings
heads = [par.text for par in d.paragraphs if par.style.name.startswith("Heading")]
print("HEADINGS (%d):" % len(heads))
for h in heads:
    print("  -", h)

# Tables
print("\nTABLES: %d" % len(d.tables))
for i, t in enumerate(d.tables):
    nrows, ncols = len(t.rows), len(t.columns)
    hdr = [c.text.strip() for c in t.rows[0].cells] if nrows else []
    print("  Table %d: %d rows x %d cols | header: %s" % (i, nrows, ncols, hdr[:6]))

# Inline images
import zipfile
z = zipfile.ZipFile(p)
imgs = [n for n in z.namelist() if n.startswith("word/media/")]
print("\nINLINE IMAGES: %d" % len(imgs))

# Full text scan for stale narrative + placeholders
full = "\n".join(par.text for par in d.paragraphs)
for t in d.tables:
    for r in t.rows:
        for c in r.cells:
            full += "\n" + c.text
bad = []
for needle in ["2 December", "10 Dec", "10 December", "latest_prices", "_latestPrice",
               "_changePct", "Nifty 750", "rate-limit", "rate limiting", "Yahoo",
               "XXX", "TODO", "NaN", "undefined", "【", "____", "**", "|---|",
               "snapshot remains", "frozen snapshot"]:
    if needle.lower() in full.lower():
        bad.append(needle)
print("\nSTALE/PLACEHOLDER FINDINGS:", bad if bad else "NONE")
# show the cover meta lines + overview snippet to confirm fresh dates
import re
for line in full.split("\n"):
    if any(k in line for k in ["Screen date", "Report generated", "Universe:", "Data as of", "This screen was run"]):
        print("  META:", line.strip()[:110])
