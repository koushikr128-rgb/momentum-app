#!/usr/bin/env python3
"""Build a Word document containing the 6 Colab cells for the NSE momentum
screen (Zerodha Kite). Reads the cells from the validated .ipynb so the docx
is always in sync with the notebook. Code blocks are monospace + shaded + left
barred."""
import json, os
from docx import Document
from docx.shared import Pt, Cm, RGBColor
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.oxml.ns import qn
from docx.oxml import OxmlElement

NB_PATH = "/home/z/my-project/download/momentum_screen_colab.ipynb"
OUT = "/home/z/my-project/download/NSE_Momentum_Screen_Colab_Code.docx"

# ---- extract the 6 code cells from the notebook ----
nb = json.load(open(NB_PATH, encoding="utf-8"))
code_cells = []
for c in nb["cells"]:
    if c["cell_type"] == "code":
        src = "".join(c["source"]) if isinstance(c["source"], list) else c["source"]
        code_cells.append(src.rstrip("\n"))
assert len(code_cells) == 6, f"expected 6 code cells, got {len(code_cells)}"

# ---- cell titles + one-line descriptions ----
CELL_META = [
    ("Cell 1 — Install dependencies",
     "Installs kiteconnect and tqdm. Colab already ships pandas, numpy and plotly, so these are the only two packages needed."),
    ("Cell 2 — Verify your Kite session",
     "You authenticate the kite client your own way (a prior cell or a separate auth notebook). This cell only checks that a kite object exists in the namespace and confirms the session is live via profile() before any fetch runs. No API key, secret or token is entered in this notebook."),
    ("Cell 3 — Indicator engine (compute_metrics)",
     "A verbatim port of the app's yfinance_backend.compute_metrics. Defines RSI14, DMA20/50/200, returns, momentumScore, signalScore, setupType, setupGrade and the per-setup trade plan (entry/add/stop/target1/target2/reward:risk). Kite-sourced data yields identical numbers to the Yahoo-backed screen."),
    ("Cell 4 — Universe and fetch 1-year daily OHLCV",
     "Fetches NSE instruments, then 1-year daily candles per symbol (throttled to stay under Kite's ~3 req/s limit) and computes metrics for each. Set UNIVERSE_MODE to curated (~200 names, ~2 min), all_nse (~2000 equities, ~8 min) or csv (upload nifty750.csv for the full 750 + market-cap filter)."),
    ("Cell 5 — Screen and summary table",
     "Applies the technical and volume filter (price above DMA200 and DMA50, DMA50 above DMA200, RSI above min, 30-day avg volume above min, 6M return present), ranks qualifiers by signalScore and renders the top-N summary table."),
    ("Cell 6 — Interactive dashboard",
     "A dropdown stock selector wired to a plotly candlestick chart with DMA20 (gold), DMA50 (blue) and DMA200 (red) overlays, a volume pane, an RSI(14) pane with 30/70 reference lines, a setup/grade/signal/momentum badge and the trade-plan table."),
]

# ---- helpers ----
def shade_paragraph(p, fill="F4F4F4"):
    pPr = p._p.get_or_add_pPr()
    shd = OxmlElement("w:shd")
    shd.set(qn("w:val"), "clear")
    shd.set(qn("w:color"), "auto")
    shd.set(qn("w:fill"), fill)
    pPr.append(shd)

def left_bar(p, color="3B82F6", sz=18):
    pPr = p._p.get_or_add_pPr()
    pBdr = pXml = OxmlElement("w:pBdr")
    left = OxmlElement("w:left")
    left.set(qn("w:val"), "single")
    left.set(qn("w:sz"), str(sz))
    left.set(qn("w:space"), "6")
    left.set(qn("w:color"), color)
    pBdr.append(left)
    pPr.append(pBdr)

def mono_run(p, text, size=9, color="1F2937"):
    run = p.add_run(text if text else " ")
    run.font.size = Pt(size)
    run.font.color.rgb = RGBColor.from_string(color)
    rPr = run._element.get_or_add_rPr()
    rFonts = rPr.find(qn("w:rFonts"))
    if rFonts is None:
        rFonts = OxmlElement("w:rFonts")
        rPr.append(rFonts)
    for attr in ("w:ascii", "w:hAnsi", "w:cs", "w:eastAsia"):
        rFonts.set(qn(attr), "Consolas")
    return run

def add_code_block(doc, code):
    for line in code.split("\n"):
        p = doc.add_paragraph()
        pf = p.paragraph_format
        pf.space_before = Pt(0)
        pf.space_after = Pt(0)
        pf.line_spacing = 1.0
        pf.first_line_indent = Pt(0)
        pf.left_indent = Pt(8)
        pf.right_indent = Pt(4)
        shade_paragraph(p, "F4F4F4")
        left_bar(p)
        mono_run(p, line)

def add_page_number_footer(doc):
    footer = doc.sections[0].footer
    p = footer.paragraphs[0]
    p.alignment = WD_ALIGN_PARAGRAPH.CENTER
    run = p.add_run()
    fldChar1 = OxmlElement("w:fldChar"); fldChar1.set(qn("w:fldCharType"), "begin")
    instr = OxmlElement("w:instrText"); instr.set(qn("xml:space"), "preserve"); instr.text = "PAGE \\* arabic \\* MERGEFORMAT"
    fldChar2 = OxmlElement("w:fldChar"); fldChar2.set(qn("w:fldCharType"), "end")
    run._element.append(fldChar1); run._element.append(instr); run._element.append(fldChar2)
    run.font.size = Pt(9)
    run.font.color.rgb = RGBColor.from_string("888888")

# ---- build the document ----
doc = Document()
sec = doc.sections[0]
sec.page_width = Cm(21.0); sec.page_height = Cm(29.7)
sec.top_margin = Cm(2.2); sec.bottom_margin = Cm(2.2)
sec.left_margin = Cm(2.4); sec.right_margin = Cm(2.0)

# base style
style = doc.styles["Normal"]
style.font.name = "Calibri"
style.font.size = Pt(11)
style.paragraph_format.line_spacing = 1.3
style.paragraph_format.space_after = Pt(6)

add_page_number_footer(doc)

# title
t = doc.add_paragraph()
t.alignment = WD_ALIGN_PARAGRAPH.CENTER
tr = t.add_run("NSE Momentum Screen — Zerodha Kite (Google Colab)")
tr.bold = True; tr.font.size = Pt(18); tr.font.color.rgb = RGBColor.from_string("0F172A")
t.paragraph_format.space_after = Pt(2)
sub = doc.add_paragraph()
sub.alignment = WD_ALIGN_PARAGRAPH.CENTER
sr = sub.add_run("Code Reference — Six Colab Cells")
sr.font.size = Pt(12); sr.font.color.rgb = RGBColor.from_string("3B82F6"); sr.italic = True
sub.paragraph_format.space_after = Pt(10)

# intro
doc.add_paragraph(
    "This document contains the six Google Colab cells for the NSE momentum screen powered by your "
    "Zerodha Kite API. The compute_metrics function is a verbatim port of the app's yfinance_backend.py, "
    "so the screen produces identical momentumScore, signalScore, setupType, setupGrade and trade-plan "
    "numbers to the deployed application. You handle Kite authentication your own way; these cells only "
    "verify the session, fetch data, compute metrics, screen and render the dashboard."
)

# how to use
h = doc.add_heading("How to use", level=1)
doc.add_paragraph(
    "In Colab, click + Code six times to create six empty cells. Paste each cell below into its own cell, "
    "in order, then run top-to-bottom with Shift+Enter. Your own Kite-authentication cell — however you "
    "build the authenticated kite client — must execute before Cell 2."
)
doc.add_paragraph(
    "Run order: your kite-auth cell first, then Cell 1 (install dependencies), Cell 2 (verify session), "
    "Cell 3 (define compute_metrics), Cell 4 (fetch — the long step, roughly two minutes for the curated "
    "universe), Cell 5 (screen and summary table), and Cell 6 (interactive dashboard)."
)

# the six cells
doc.add_heading("The six cells", level=1)
for i, (title, desc) in enumerate(CELL_META):
    doc.add_heading(title, level=2)
    dp = doc.add_paragraph(desc)
    dp.paragraph_format.space_after = Pt(4)
    add_code_block(doc, code_cells[i])
    doc.add_paragraph().paragraph_format.space_after = Pt(2)  # small spacer after each block

# notes
doc.add_heading("Notes", level=1)
doc.add_paragraph(
    "Universe modes: set UNIVERSE_MODE in Cell 4 to curated (~200 high-quality names, ~2 min), all_nse "
    "(every NSE equity, ~8 min) or csv (upload the app's nifty750.csv to scan all 750 with the market-cap "
    "filter applied). The default is curated."
)
doc.add_paragraph(
    "Rate limits: Kite's free tier allows roughly three historical-data requests per second. The fetch cell "
    "throttles with a sleep every three symbols to stay under that limit. If you see TokenException or "
    "RateLimitException in the error list, re-run the cell — it restarts cleanly and retries the symbols "
    "that errored."
)
doc.add_paragraph(
    "Access token lifetime: a Kite access token is valid for the trading day (until about 6 AM IST the next "
    "day). When it expires, refresh it via your own auth flow; this notebook never touches credentials."
)
doc.add_paragraph(
    "Market cap: Kite instruments do not carry market cap, so the market-cap filter is applied only in csv "
    "mode. In curated and all_nse mode the screen relies on the technical and volume filter alone."
)
doc.add_paragraph(
    "Sorting: like the app's cmd_screen, qualifiers are ranked by signalScore in descending order before "
    "the top N are taken."
)

os.makedirs(os.path.dirname(OUT), exist_ok=True)
doc.save(OUT)
print("WROTE", OUT)
print("cells embedded:", len(code_cells), "| total code lines:", sum(len(c.split(chr(10))) for c in code_cells))
