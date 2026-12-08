#!/usr/bin/env bash
# Reproduce the user's real condition: pre-existing localStorage with positions +
# closed trades, including LEGACY entries missing fields added in later versions
# (schema drift). Reload, capture console, check whether the app blanks.
set -u
BASE="http://127.0.0.1:3000"

echo "=== 1. Fresh open, wipe all localStorage ==="
agent-browser open "$BASE/" 2>&1 | tail -1
agent-browser wait 5000 2>&1 | tail -1
agent-browser eval "localStorage.clear(); 'cleared'" 2>&1 | tail -1

echo "=== 2. Inject REALISTIC + LEGACY data (schema drift) ==="
# Complete position + a legacy position missing target1/target2/stopPrice/signalScore/setupGrade/rrMultiplier
agent-browser eval "localStorage.setItem('nifty_positions', JSON.stringify([
  {id:'p1',symbol:'RELIANCE.NS',longName:'Reliance Industries',entryPrice:2900,shares:3,entryDate:'2026-11-01T00:00:00Z',stopPrice:2750,target1:3100,target2:3300,setupType:'UPTREND',setupGrade:'A',signalScore:72,rrMultiplier:{t1:2,t2:3},sector:'Energy'},
  {id:'p2-legacy',symbol:'HDFCBANK.NS',longName:'HDFC Bank',entryPrice:1650,shares:5,entryDate:'2026-10-15'}
])); localStorage.setItem('nifty_closed_trades', JSON.stringify([
  {id:'t1',symbol:'TCS.NS',longName:'Tata Consultancy',entryPrice:3850,exitPrice:4050,shares:2,entryDate:'2026-10-15',exitDate:'2026-11-01',pnlRupees:400,pnlPct:5.2,holdDays:17,setupType:'UPTREND',exitReason:'Target hit'},
  {id:'t2-legacy',symbol:'INFY.NS',longName:'Infosys',entryPrice:1500,exitPrice:1600,shares:4,entryDate:'2026-09-01',exitDate:'2026-09-20'}
])); localStorage.setItem('nifty_watchlist', JSON.stringify([{symbol:'SBIN.NS',longName:'State Bank',addedAt:'2026-11-01'}])); 'injected'" 2>&1 | tail -1

echo "=== 3. Reload + wait ==="
agent-browser reload 2>&1 | tail -1
agent-browser wait 7000 2>&1 | tail -1

echo "=== 4. Capture console (errors / warnings) ==="
agent-browser console 2>&1 | tail -40

echo ""
echo "=== 5. Did the app blank? (check key UI text present) ==="
echo "Header 'Nifty Momentum Tracker': $(agent-browser eval "document.body.innerText.includes('Nifty Momentum Tracker')" 2>&1 | tail -1)"
echo "Reliance in panel: $(agent-browser eval "document.body.innerText.includes('Reliance')" 2>&1 | tail -1)"
echo "HDFC (legacy pos) in panel: $(agent-browser eval "document.body.innerText.includes('HDFC')" 2>&1 | tail -1)"
echo "TCS in panel: $(agent-browser eval "document.body.innerText.includes('TCS')||document.body.innerText.includes('Tata')" 2>&1 | tail -1)"
echo "Open Positions count badge: $(agent-browser eval "document.body.innerText.match(/Open Positions[\\s\\S]{0,40}/)?.[0]?.slice(0,40)" 2>&1 | tail -1)"

echo ""
echo "=== 6. Did localStorage survive the reload? ==="
echo "positions in LS: $(agent-browser eval "(localStorage.getItem('nifty_positions')||'NULL').slice(0,60)" 2>&1 | tail -1)"
echo "closed_trades in LS: $(agent-browser eval "(localStorage.getItem('nifty_closed_trades')||'NULL').slice(0,60)" 2>&1 | tail -1)"
echo "watchlist in LS: $(agent-browser eval "(localStorage.getItem('nifty_watchlist')||'NULL').slice(0,60)" 2>&1 | tail -1)"
