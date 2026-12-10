// generate_momentum_doc.js
// Builds a complete-data Word report for the momentum screen snapshot.
// Cover: R1 (Pure Paragraph Left) + IG-1 Ink Gold palette (finance/investment).
// Body: Profile A formal (Times New Roman, pure black, 1.3x spacing), horizontal-only tables.

const {
  Document, Packer, Paragraph, TextRun, Table, TableRow, TableCell,
  Header, Footer, PageNumber, AlignmentType, HeadingLevel, WidthType,
  BorderStyle, ShadingType, TableLayoutType, SectionType,
} = require("docx");
const fs = require("fs");
const path = require("path");

// ─────────────────────────────────────────────────────────────────────────────
// Palette — IG-1 Ink Gold (finance / investment), flattened for R1
// ─────────────────────────────────────────────────────────────────────────────
const P = {
  bg: "1A1A1A", accent: "C9A84C",
  titleColor: "FFFFFF", subtitleColor: "B0B8C0",
  metaColor: "90989F", footerColor: "687078",
};
const TABLE = { headerBg: "C9A84C", headerText: "1A1A1A", innerLine: "DDD5C0", surface: "F5F2E8" };
const BODY_BLACK = "000000";

// ─────────────────────────────────────────────────────────────────────────────
// Borders / shading constants
// ─────────────────────────────────────────────────────────────────────────────
const NB = { style: BorderStyle.NONE, size: 0, color: "FFFFFF" };
const noBorders = { top: NB, bottom: NB, left: NB, right: NB };
const allNoBorders = { top: NB, bottom: NB, left: NB, right: NB, insideHorizontal: NB, insideVertical: NB };

// ─────────────────────────────────────────────────────────────────────────────
// safeText — guard against undefined/null/NaN in visible text
// ─────────────────────────────────────────────────────────────────────────────
function safeText(v, ph) {
  if (v === undefined || v === null || v === "" || String(v) === "NaN" || String(v) === "undefined") return ph || "—";
  return String(v);
}

// ─────────────────────────────────────────────────────────────────────────────
// Number formatters
// ─────────────────────────────────────────────────────────────────────────────
const fmtPrice = (v) => (typeof v === "number" && isFinite(v)) ? v.toFixed(2) : "—";
const fmtNum = (v, d = 2) => (typeof v === "number" && isFinite(v)) ? v.toFixed(d) : "—";
const fmtPct = (v) => {
  if (typeof v !== "number" || !isFinite(v)) return "—";
  return (v >= 0 ? "+" : "") + v.toFixed(2) + "%";
};
const fmtCr = (v) => {
  if (typeof v !== "number" || !isFinite(v)) return "—";
  return "\u20B9" + v.toLocaleString("en-IN", { maximumFractionDigits: 2 }) + " Cr";
};
const fmtInt = (v) => (typeof v === "number" && isFinite(v)) ? Math.round(v).toLocaleString("en-IN") : safeText(v);

// ─────────────────────────────────────────────────────────────────────────────
// Cover title layout helpers (from design-system.md)
// ─────────────────────────────────────────────────────────────────────────────
function splitTitleLines(title, charsPerLine) {
  if (title.length <= charsPerLine) return [title];
  const breakAfter = new Set([...'，。、；：！？', ...'的与和及之在于为', ...'-_—–·/', ...' \t']);
  const lines = [];
  let remaining = title;
  while (remaining.length > charsPerLine) {
    let breakAt = -1;
    for (let i = charsPerLine; i >= Math.floor(charsPerLine * 0.6); i--) {
      if (i < remaining.length && breakAfter.has(remaining[i - 1])) { breakAt = i; break; }
    }
    if (breakAt === -1) {
      const limit = Math.min(remaining.length, Math.ceil(charsPerLine * 1.3));
      for (let i = charsPerLine + 1; i < limit; i++) {
        if (breakAfter.has(remaining[i - 1])) { breakAt = i; break; }
      }
    }
    if (breakAt === -1) breakAt = charsPerLine;
    lines.push(remaining.slice(0, breakAt).trim());
    remaining = remaining.slice(breakAt).trim();
  }
  if (remaining) lines.push(remaining);
  if (lines.length > 1 && lines[lines.length - 1].length <= 2) {
    const last = lines.pop();
    lines[lines.length - 1] += last;
  }
  return lines;
}
function calcTitleLayout(title, maxWidthTwips, preferredPt = 40, minPt = 24) {
  const charWidth = (pt) => pt * 20;
  const charsPerLine = (pt) => Math.floor(maxWidthTwips / charWidth(pt));
  let titlePt = preferredPt, lines;
  while (titlePt >= minPt) {
    const cpl = charsPerLine(titlePt);
    if (cpl < 2) { titlePt -= 2; continue; }
    lines = splitTitleLines(title, cpl);
    if (lines.length <= 3) break;
    titlePt -= 2;
  }
  if (!lines || lines.length > 3) {
    lines = splitTitleLines(title, charsPerLine(minPt));
    titlePt = minPt;
  }
  return { titlePt, titleLines: lines };
}
function calcCoverSpacing(params) {
  const { titleLineCount = 1, titlePt = 36, hasSubtitle = false, hasEnglishLabel = false,
    metaLineCount = 0, fixedHeight = 800, pageHeight = 16838, marginTop = 0, marginBottom = 0 } = params;
  const SAFETY = 1200;
  const usableHeight = pageHeight - marginTop - marginBottom - SAFETY;
  const titleHeight = titleLineCount * (titlePt * 23 + 200);
  const subtitleHeight = hasSubtitle ? (12 * 23 + 600) : 0;
  const englishLabelHeight = hasEnglishLabel ? (9 * 23 + 600) : 0;
  const metaHeight = metaLineCount * (10 * 23 + 100);
  const implicitParaHeight = 3 * 300;
  const contentHeight = titleHeight + subtitleHeight + englishLabelHeight + metaHeight + fixedHeight + implicitParaHeight;
  const remainingSpace = usableHeight - contentHeight;
  const safeRemaining = Math.max(remainingSpace, 400);
  const FOOTER_MIN = 800;
  const rawTop = Math.floor(safeRemaining * 0.45);
  const rawBottom = Math.floor(safeRemaining * 0.45);
  const bottomSpacing = Math.max(rawBottom, FOOTER_MIN);
  const topSpacing = Math.max(rawTop - Math.max(0, FOOTER_MIN - rawBottom), 400);
  return { topSpacing, bottomSpacing };
}

// ─────────────────────────────────────────────────────────────────────────────
// Cover R1 (Pure Paragraph Left)
// ─────────────────────────────────────────────────────────────────────────────
function buildCoverR1(config) {
  const padL = 1200, padR = 800;
  const availableWidth = 11906 - padL - padR - 300;
  const { titlePt, titleLines } = calcTitleLayout(config.title, availableWidth, 40, 24);
  const titleSize = titlePt * 2;
  const spacing = calcCoverSpacing({
    titleLineCount: titleLines.length, titlePt,
    hasSubtitle: !!config.subtitle, hasEnglishLabel: !!config.englishLabel,
    metaLineCount: (config.metaLines || []).length, fixedHeight: 400,
  });
  const accentLeft = { style: BorderStyle.SINGLE, size: 8, color: P.accent, space: 12 };
  const children = [];
  children.push(new Paragraph({ spacing: { before: spacing.topSpacing } }));
  if (config.englishLabel) {
    children.push(new Paragraph({
      indent: { left: padL, right: padR }, spacing: { after: 500 },
      border: { bottom: { style: BorderStyle.SINGLE, size: 6, color: P.accent, space: 8 } },
      children: [new TextRun({ text: config.englishLabel.split("").join("  "), size: 18, color: P.accent,
        font: { ascii: "Calibri" }, characterSpacing: 40 })],
    }));
  }
  for (let i = 0; i < titleLines.length; i++) {
    children.push(new Paragraph({
      indent: { left: padL },
      spacing: { after: i < titleLines.length - 1 ? 100 : 300, line: Math.ceil(titlePt * 23), lineRule: "atLeast" },
      children: [new TextRun({ text: titleLines[i], size: titleSize, bold: true, color: P.titleColor,
        font: { ascii: "Arial" } })],
    }));
  }
  if (config.subtitle) {
    children.push(new Paragraph({
      indent: { left: padL }, spacing: { after: 800 },
      children: [new TextRun({ text: config.subtitle, size: 24, color: P.subtitleColor, font: { ascii: "Arial" } })],
    }));
  }
  for (const line of (config.metaLines || [])) {
    children.push(new Paragraph({
      indent: { left: padL + 200 }, spacing: { after: 80 }, border: { left: accentLeft },
      children: [new TextRun({ text: line, size: 22, color: P.metaColor, font: { ascii: "Arial" } })],
    }));
  }
  children.push(new Paragraph({ spacing: { before: spacing.bottomSpacing } }));
  children.push(new Paragraph({
    indent: { left: padL, right: padR },
    border: { top: { style: BorderStyle.SINGLE, size: 2, color: P.accent, space: 8 } },
    spacing: { before: 200 },
    children: [
      new TextRun({ text: config.footerLeft || "", size: 16, color: P.footerColor, font: { ascii: "Arial" } }),
      new TextRun({ text: "                                        " }),
      new TextRun({ text: config.footerRight || "", size: 16, color: P.footerColor, font: { ascii: "Arial" } }),
    ],
  }));
  return [new Table({
    width: { size: 100, type: WidthType.PERCENTAGE }, layout: TableLayoutType.FIXED, borders: allNoBorders,
    rows: [new TableRow({
      height: { value: 16838, rule: "exact" },
      children: [new TableCell({ shading: { type: ShadingType.CLEAR, fill: P.bg }, borders: noBorders, children })],
    })],
  })];
}

// ─────────────────────────────────────────────────────────────────────────────
// Body element helpers
// ─────────────────────────────────────────────────────────────────────────────
const EN = "Times New Roman";
function h1(text) {
  return new Paragraph({
    heading: HeadingLevel.HEADING_1, spacing: { before: 360, after: 160, line: 312 },
    children: [new TextRun({ text, bold: true, size: 32, color: BODY_BLACK, font: { ascii: EN } })],
  });
}
function h2(text) {
  return new Paragraph({
    heading: HeadingLevel.HEADING_2, spacing: { before: 240, after: 120, line: 312 },
    children: [new TextRun({ text, bold: true, size: 28, color: BODY_BLACK, font: { ascii: EN } })],
  });
}
function body(text) {
  return new Paragraph({
    alignment: AlignmentType.JUSTIFIED, indent: { firstLine: 480 }, spacing: { line: 312, after: 120 },
    children: [new TextRun({ text, size: 24, color: BODY_BLACK, font: { ascii: EN } })],
  });
}
function tableCaption(text) {
  return new Paragraph({
    keepNext: true, spacing: { before: 160, after: 80, line: 312 },
    children: [new TextRun({ text, bold: true, size: 22, color: BODY_BLACK, font: { ascii: EN } })],
  });
}
function cell(text, opts = {}) {
  const { bold = false, fill, align = AlignmentType.LEFT, size = 20, color = BODY_BLACK, widthPct } = {};
  const props = { bold, fill, align, size, color };
  const cellOpts = {
    children: [new Paragraph({
      alignment: opts.align || AlignmentType.LEFT, spacing: { line: 276 },
      children: [new TextRun({ text: safeText(text), bold: opts.bold || false, size: opts.size || 20,
        color: opts.color || BODY_BLACK, font: { ascii: EN } })],
    })],
    margins: { top: 60, bottom: 60, left: 120, right: 120 },
  };
  if (opts.fill) cellOpts.shading = { type: ShadingType.CLEAR, fill: opts.fill };
  if (opts.widthPct) cellOpts.width = { size: opts.widthPct, type: WidthType.PERCENTAGE };
  return new TableCell(cellOpts);
}
function headerRow(labels, widths) {
  return new TableRow({
    tableHeader: true, cantSplit: true,
    children: labels.map((t, i) => cell(t, {
      bold: true, fill: TABLE.headerBg, color: TABLE.headerText, size: 20,
      align: AlignmentType.LEFT, widthPct: widths ? widths[i] : undefined,
    })),
  });
}
function dataRow(values, index, widths, aligns) {
  return new TableRow({
    cantSplit: true,
    children: values.map((v, i) => cell(v, {
      fill: index % 2 === 0 ? TABLE.surface : "FFFFFF", size: 20,
      align: aligns ? aligns[i] : AlignmentType.LEFT, widthPct: widths ? widths[i] : undefined,
    })),
  });
}
function groupDividerRow(label, widthPcts) {
  // Full-width shaded row (columnSpan: 2) acting as a group section header.
  return new TableRow({
    cantSplit: true,
    children: [new TableCell({
      columnSpan: 2,
      shading: { type: ShadingType.CLEAR, fill: TABLE.surface },
      margins: { top: 60, bottom: 60, left: 120, right: 120 },
      children: [new Paragraph({
        spacing: { line: 276 },
        children: [new TextRun({ text: safeText(label), bold: true, size: 20, color: BODY_BLACK, font: { ascii: EN } })],
      })],
    })],
  });
}
function horizontalTable(rows) {
  return new Table({
    width: { size: 100, type: WidthType.PERCENTAGE }, layout: TableLayoutType.FIXED,
    borders: {
      top: { style: BorderStyle.SINGLE, size: 4, color: P.accent },
      bottom: { style: BorderStyle.SINGLE, size: 4, color: P.accent },
      left: NB, right: NB,
      insideHorizontal: { style: BorderStyle.SINGLE, size: 1, color: TABLE.innerLine },
      insideVertical: NB,
    },
    rows,
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Field groups for per-stock detail tables
// ─────────────────────────────────────────────────────────────────────────────
const FIELD_GROUPS = [
  { name: "Identification", fields: [
    ["rank", "Rank", (v) => fmtInt(v)],
    ["symbol", "Symbol", (v) => safeText(v)],
    ["longName", "Company name", (v) => safeText(v)],
    ["sector", "Sector", (v) => safeText(v)],
    ["industry", "Industry", (v) => safeText(v)],
    ["marketCapCr", "Market capitalisation", (v) => fmtCr(v)],
  ]},
  { name: "Price & Snapshot", fields: [
    ["lastDate", "Snapshot date", (v) => safeText(v)],
    ["currentPrice", "Closing price (snapshot)", (v) => fmtPrice(v)],
    ["_latestPrice", "Latest price (10 Dec 2026)", (v) => fmtPrice(v)],
    ["_changePct", "Change since snapshot", (v) => fmtPct(v)],
  ]},
  { name: "Trade Plan (strategy output)", fields: [
    ["entryPrice", "Entry price", (v) => fmtPrice(v)],
    ["addPrice", "Add-on price (20-DMA)", (v) => fmtPrice(v)],
    ["stopPrice", "Stop-loss price", (v) => fmtPrice(v)],
    ["target1", "Target 1", (v) => fmtPrice(v)],
    ["target2", "Target 2", (v) => fmtPrice(v)],
    ["riskReward", "Reward : risk ratio", (v) => fmtNum(v, 1)],
  ]},
  { name: "Moving Averages", fields: [
    ["dma20", "20-day MA", (v) => fmtPrice(v)],
    ["dma50", "50-day MA", (v) => fmtPrice(v)],
    ["dma200", "200-day MA", (v) => fmtPrice(v)],
    ["pctAbove20dma", "% above 20-DMA", (v) => fmtPct(v)],
    ["pctAbove200dma", "% above 200-DMA", (v) => fmtPct(v)],
  ]},
  { name: "Momentum & Returns", fields: [
    ["ret1wPct", "1-week return", (v) => fmtPct(v)],
    ["ret1mPct", "1-month return", (v) => fmtPct(v)],
    ["ret3mPct", "3-month return", (v) => fmtPct(v)],
    ["ret6mPct", "6-month return", (v) => fmtPct(v)],
    ["momentumScore", "Momentum score (0-100)", (v) => fmtNum(v, 2)],
    ["signalScore", "Signal score (0-100)", (v) => fmtNum(v, 0)],
  ]},
  { name: "Oscillators & Breadth", fields: [
    ["rsi14", "RSI (14-period)", (v) => fmtNum(v, 1)],
    ["vsaTag", "Volume Spread Analysis tag", (v) => safeText(v)],
    ["volMult", "Volume multiplier vs avg", (v) => fmtNum(v, 2)],
  ]},
  { name: "Volatility & Risk", fields: [
    ["annVolPct", "Annualised volatility", (v) => fmtPct(v)],
    ["sharpe", "Annualised Sharpe ratio", (v) => fmtNum(v, 2)],
    ["bollingerWidth", "Bollinger band width", (v) => fmtNum(v, 2)],
    ["bbWidth6mPct", "BB width (% of 6-mo range)", (v) => fmtNum(v, 2)],
  ]},
  { name: "Range & Volume", fields: [
    ["high52w", "52-week high", (v) => fmtPrice(v)],
    ["low52w", "52-week low", (v) => fmtPrice(v)],
    ["pctBelowHigh", "% below 52-week high", (v) => fmtNum(v, 1) + "%"],
    ["pctAboveLow", "% above 52-week low", (v) => fmtNum(v, 1) + "%"],
    ["avgVolume30d", "30-day average volume", (v) => fmtInt(v)],
  ]},
  { name: "Setup Classification", fields: [
    ["setupType", "Setup type", (v) => safeText(v)],
    ["setupGrade", "Setup grade", (v) => safeText(v)],
  ]},
];

// Field definitions (Field | Definition) for the glossary section
const FIELD_DEFS = [
  ["rank", "Position by momentum score within the screened universe (1 = highest)."],
  ["symbol", "NSE ticker symbol (excluding the .NS suffix)."],
  ["longName", "Full registered company name."],
  ["sector", "Broad GICS-style sector classification."],
  ["industry", "Industry sub-classification within the sector."],
  ["marketCapCr", "Market capitalisation in ₹ crore (1 cr = 10 million)."],
  ["lastDate", "Last trading date in the snapshot OHLCV series."],
  ["currentPrice", "Closing price on the snapshot date."],
  ["_latestPrice", "Most recent available price, from the live price refresh (10 Dec 2026)."],
  ["_changePct", "Percentage change from the snapshot close to the latest price."],
  ["entryPrice", "Suggested entry price generated by the strategy rules."],
  ["addPrice", "Suggested add-on price on a dip (typically the 20-day MA)."],
  ["stopPrice", "Suggested stop-loss price for risk management."],
  ["target1", "First projected price target."],
  ["target2", "Second projected price target."],
  ["riskReward", "Reward-to-risk ratio of the trade plan (target distance : stop distance)."],
  ["dma20 / dma50 / dma200", "20-day, 50-day and 200-day simple moving averages of the close."],
  ["pctAbove20dma / pctAbove200dma", "Percentage the current price sits above the 20- / 200-day MA."],
  ["ret1wPct / ret1mPct / ret3mPct / ret6mPct", "Realised return over 1 week, 1 month, 3 months and 6 months."],
  ["momentumScore", "Composite momentum score on a 0-100 scale (higher = stronger momentum)."],
  ["signalScore", "Composite signal score on a 0-100 scale blending momentum, setup and risk."],
  ["rsi14", "14-period Relative Strength Index (0-100; >70 overbought, <30 oversold)."],
  ["vsaTag", "Volume Spread Analysis tag, e.g. ACCUM (accumulation) or DIST (distribution)."],
  ["volMult", "Recent volume as a multiple of the 30-day average volume."],
  ["annVolPct", "Annualised daily-return volatility in percent."],
  ["sharpe", "Annualised Sharpe ratio (risk-adjusted return)."],
  ["bollingerWidth", "Absolute width of the Bollinger band (2-stddev envelope)."],
  ["bbWidth6mPct", "Bollinger band width expressed as a percentage of the 6-month price range."],
  ["high52w / low52w", "52-week high and low prices."],
  ["pctBelowHigh", "Percentage the current price is below the 52-week high."],
  ["pctAboveLow", "Percentage the current price is above the 52-week low."],
  ["avgVolume30d", "30-day average daily traded volume (number of shares)."],
  ["setupType", "Detected setup pattern, e.g. BREAKOUT, PULLBACK."],
  ["setupGrade", "Quality grade of the setup (A+ being the strongest)."],
];

// ─────────────────────────────────────────────────────────────────────────────
// Load data
// ─────────────────────────────────────────────────────────────────────────────
const screen = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "data", "latest_screen.json"), "utf-8"));
const prices = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "data", "latest_prices.json"), "utf-8")).prices || {};
const stocks = (screen.top10 || []).map((s) => {
  const p10 = prices[s.symbol] ? prices[s.symbol].price : null;
  const c2 = typeof s.currentPrice === "number" ? s.currentPrice : null;
  const chg = (p10 && c2) ? ((p10 - c2) / c2) * 100 : null;
  return { ...s, _latestPrice: p10, _changePct: chg };
});

const L = (n, d = 2) => (typeof n === "number" && isFinite(n) ? n.toFixed(d) : "—");
const fmtISTDate = (iso) => {
  if (!iso) return "—";
  const d = new Date(iso);
  return d.toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Kolkata" });
};

// ─────────────────────────────────────────────────────────────────────────────
// Build body content
// ─────────────────────────────────────────────────────────────────────────────
const body_children = [];

// 1. Overview
body_children.push(h1("1. Screen Overview"));
body_children.push(body(
  "This report contains the complete underlying data for the momentum stock screen run on the NSE Nifty 750 universe. " +
  "The screen ranks equities by a composite momentum score built from multi-horizon returns, relative strength, trend alignment and risk-adjusted performance, " +
  "then applies technical, liquidity and market-cap filters to surface the strongest candidates. " +
  "Every metric captured for the ten qualifying stocks is reproduced below in full, grouped into identification, price, trade plan, moving averages, momentum, oscillators, volatility, range and setup classification."
));
body_children.push(body(
  "The screen snapshot is dated 2 December 2026 and represents the last successful full scan. " +
  "Live refresh of the scan has since been blocked: the data provider (Yahoo Finance) is rate-limiting the server IP, so the snapshot has not advanced past 2 December. " +
  "Where possible, each stock is enriched with its latest available price (10 December 2026) drawn from a separate live price feed, together with the percentage change since the snapshot close, so the reader can see how the 2 December picks have subsequently moved."
));

body_children.push(tableCaption("Table 1 \u2014 Screen parameters"));
body_children.push(horizontalTable([
  headerRow(["Parameter", "Value"], [55, 45]),
  dataRow(["Universe", "Nifty 750 (NSE)"], 0, [55, 45]),
  dataRow(["Stocks with full OHLCV data", String(screen.universeSize ? screen.passedData : "\u2014") + " of " + String(screen.universeSize || "\u2014")], 1, [55, 45]),
  dataRow(["Passed technical filters", String(screen.passedTech ?? "\u2014")], 0, [55, 45]),
  dataRow(["Passed market-cap filter", String(screen.passedMc ?? "\u2014")], 1, [55, 45]),
  dataRow(["Filters \u2014 RSI minimum", String((screen.filters && screen.filters.rsiMin) ?? "\u2014")], 0, [55, 45]),
  dataRow(["Filters \u2014 Market cap minimum", "\u20B9" + String((screen.filters && screen.filters.mcapMin) ?? "\u2014") + " Cr"], 1, [55, 45]),
  dataRow(["Filters \u2014 Volume minimum", String((screen.filters && screen.filters.volMin) ?? "\u2014") + " shares/day"], 0, [55, 45]),
  dataRow(["Snapshot run time (UTC)", fmtISTDate(screen.runAt)], 1, [55, 45]),
  dataRow(["Published at (IST)", fmtISTDate(screen.publishedAt)], 0, [55, 45]),
  dataRow(["Data backend", safeText(screen.backend)], 1, [55, 45]),
]));

// 2. Top 10 summary
body_children.push(h1("2. Top 10 Momentum Stocks \u2014 Summary"));
body_children.push(body(
  "The table below lists the ten qualifying stocks ranked by momentum score, with their snapshot close, latest price and change, headline scores, setup classification and market capitalisation. " +
  "The detailed metrics for each stock follow in section 3."
));

body_children.push(tableCaption("Table 2 \u2014 Top 10 summary"));
const sumW = [5, 9, 22, 11, 9, 9, 7, 8, 6, 8, 6];
const sumA = [AlignmentType.LEFT, AlignmentType.LEFT, AlignmentType.LEFT, AlignmentType.LEFT,
  AlignmentType.RIGHT, AlignmentType.RIGHT, AlignmentType.RIGHT, AlignmentType.RIGHT,
  AlignmentType.LEFT, AlignmentType.LEFT, AlignmentType.RIGHT];
const sumRows = [headerRow(["#", "Symbol", "Company", "Sector", "Close 2 Dec", "Latest 10 Dec", "Chg%", "Mom", "Signal", "Setup", "MCap \u20B9Cr"], sumW)];
stocks.forEach((s, i) => {
  sumRows.push(new TableRow({
    cantSplit: true,
    children: [
      cell(String(s.rank || i + 1), { fill: i % 2 === 0 ? TABLE.surface : "FFFFFF", size: 18, align: AlignmentType.LEFT, widthPct: sumW[0] }),
      cell(s.symbol, { fill: i % 2 === 0 ? TABLE.surface : "FFFFFF", size: 18, align: AlignmentType.LEFT, widthPct: sumW[1], bold: true }),
      cell(s.longName, { fill: i % 2 === 0 ? TABLE.surface : "FFFFFF", size: 16, align: AlignmentType.LEFT, widthPct: sumW[2] }),
      cell(s.sector, { fill: i % 2 === 0 ? TABLE.surface : "FFFFFF", size: 16, align: AlignmentType.LEFT, widthPct: sumW[3] }),
      cell(fmtPrice(s.currentPrice), { fill: i % 2 === 0 ? TABLE.surface : "FFFFFF", size: 18, align: AlignmentType.RIGHT, widthPct: sumW[4] }),
      cell(fmtPrice(s._latestPrice), { fill: i % 2 === 0 ? TABLE.surface : "FFFFFF", size: 18, align: AlignmentType.RIGHT, widthPct: sumW[5] }),
      cell(fmtPct(s._changePct), { fill: i % 2 === 0 ? TABLE.surface : "FFFFFF", size: 18, align: AlignmentType.RIGHT, widthPct: sumW[6] }),
      cell(L(s.momentumScore, 1), { fill: i % 2 === 0 ? TABLE.surface : "FFFFFF", size: 18, align: AlignmentType.RIGHT, widthPct: sumW[7] }),
      cell(String(s.signalScore ?? "\u2014"), { fill: i % 2 === 0 ? TABLE.surface : "FFFFFF", size: 18, align: AlignmentType.LEFT, widthPct: sumW[8] }),
      cell(s.setupType, { fill: i % 2 === 0 ? TABLE.surface : "FFFFFF", size: 16, align: AlignmentType.LEFT, widthPct: sumW[9] }),
      cell(s.marketCapCr != null ? L(s.marketCapCr, 0) : "\u2014", { fill: i % 2 === 0 ? TABLE.surface : "FFFFFF", size: 18, align: AlignmentType.RIGHT, widthPct: sumW[10] }),
    ],
  }));
});
body_children.push(horizontalTable(sumRows));

// 3. Detailed profiles
body_children.push(h1("3. Detailed Stock Profiles"));
body_children.push(body(
  "Each stock below is documented with the complete set of fields captured by the screen, organised into logical groups. " +
  "Prices are in ₹; returns, volatility and percentage distances are expressed in percent unless stated otherwise."
));

const detailW = [52, 48];
stocks.forEach((s, i) => {
  body_children.push(h2("3." + (i + 1) + "  " + s.symbol + " \u2014 " + safeText(s.longName, s.symbol)));
  const rows = [headerRow(["Metric", "Value"], detailW)];
  FIELD_GROUPS.forEach((g, gi) => {
    rows.push(groupDividerRow(g.name, detailW));
    g.fields.forEach(([key, label, fmt]) => {
      rows.push(dataRow([label, fmt(s[key])], gi, detailW, [AlignmentType.LEFT, AlignmentType.RIGHT]));
    });
  });
  body_children.push(tableCaption("Table " + (3 + i) + " \u2014 Complete data for " + s.symbol));
  body_children.push(horizontalTable(rows));
});

// 4. Field definitions
body_children.push(h1("4. Field Definitions"));
body_children.push(body(
  "The glossary below defines every metric used in this report so the data is self-contained and unambiguous."
));
body_children.push(tableCaption("Table " + (3 + stocks.length) + " \u2014 Field definitions"));
body_children.push(horizontalTable([
  headerRow(["Field", "Definition"], [30, 70]),
  ...FIELD_DEFS.map(([f, d], i) => dataRow([f, d], i, [30, 70])),
]));

// 5. Notes & provenance
body_children.push(h1("5. Notes & Data Provenance"));
body_children.push(body(
  "The screen data in this report is drawn from the published snapshot file data/latest_screen.json, last regenerated on 2 December 2026 (runAt " +
  safeText(screen.runAt) + ", publishedAt " + safeText(screen.publishedAt) + "). " +
  "The deployed application reads this same snapshot, so the figures here match what the application displays as of that date."
));
body_children.push(body(
  "The latest-price column (10 December 2026) is sourced from a separate live price feed (data/latest_prices.json, refreshed " +
  fmtISTDate(prices && Object.keys(prices).length ? "2026-12-10" : null) + ") and is overlaid for context only; it does not re-rank the screen. " +
  "Because Yahoo Finance is currently rate-limiting the server IP, the full momentum scan cannot be refreshed live, and the snapshot therefore remains anchored at 2 December. " +
  "This is a data-availability constraint, not a calculation error \u2014 every metric shown is computed from the 1-year OHLCV series available on the snapshot date."
));
body_children.push(body(
  "Trade-plan fields (entry, add, stop, targets, reward:risk) and setup classification (type, grade) are outputs of the screening strategy rules applied to the snapshot data. " +
  "They are analytical signals, not investment advice. Verify current prices, corporate actions and your own risk parameters before acting on any name. " +
  "Past momentum is not a guarantee of future returns."
));

// ─────────────────────────────────────────────────────────────────────────────
// Assemble document
// ─────────────────────────────────────────────────────────────────────────────
const coverConfig = {
  title: "Momentum Stocks Screen",
  subtitle: "Complete Data Report \u2014 Top 10 NSE Momentum Candidates",
  englishLabel: "NSE EQUITY MOMENTUM",
  metaLines: [
    "Universe: Nifty 750 (NSE)",
    "Snapshot date: 2 December 2026",
    "Stocks qualified: 10",
    "Report generated: 10 December 2026",
    "Source: Published screen snapshot + live price refresh",
  ],
  footerLeft: "Momentum App",
  footerRight: "Data as of 2 Dec 2026",
};

const doc = new Document({
  styles: {
    default: {
      document: {
        run: { font: { ascii: EN }, size: 24, color: BODY_BLACK },
        paragraph: { spacing: { line: 312 } },
      },
      heading1: { run: { font: { ascii: EN }, size: 32, bold: true, color: BODY_BLACK }, paragraph: { spacing: { before: 360, after: 160, line: 312 } } },
      heading2: { run: { font: { ascii: EN }, size: 28, bold: true, color: BODY_BLACK }, paragraph: { spacing: { before: 240, after: 120, line: 312 } } },
    },
  },
  sections: [
    {
      properties: { page: { size: { width: 11906, height: 16838 }, margin: { top: 0, bottom: 0, left: 0, right: 0 } } },
      children: buildCoverR1(coverConfig),
    },
    {
      properties: {
        type: SectionType.NEXT_PAGE,
        page: { size: { width: 11906, height: 16838 }, margin: { top: 1440, bottom: 1440, left: 1701, right: 1417 } },
      },
      footers: {
        default: new Footer({
          children: [new Paragraph({
            alignment: AlignmentType.CENTER,
            children: [new TextRun({ children: [PageNumber.CURRENT], size: 18, color: "808080", font: { ascii: EN } })],
          })],
        }),
      },
      children: body_children,
    },
  ],
});

const outDir = path.join(__dirname, "..", "download");
fs.mkdirSync(outDir, { recursive: true });
const outPath = path.join(outDir, "Momentum_Screen_Complete_Data.docx");
Packer.toBuffer(doc).then((buf) => {
  fs.writeFileSync(outPath, buf);
  console.log("WROTE:", outPath, "(" + buf.length + " bytes)");
  console.log("stocks:", stocks.length, "| field defs:", FIELD_DEFS.length);
}).catch((e) => { console.error("FAIL:", e); process.exit(1); });
