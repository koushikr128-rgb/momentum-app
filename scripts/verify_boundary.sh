#!/usr/bin/env bash
# Rigorous proof the ErrorBoundary works: inject a positions array containing a
# null entry. positions.map((p) => p.symbol) throws "Cannot read properties of
# null" during render. WITHOUT a boundary this blanks the whole app + loses
# in-flight state. WITH the boundary, the Screen panel shows a recoverable error
# card, the header/other UI stays alive, and localStorage survives.
set -u
BASE="http://127.0.0.1:3000"

echo "=== 1. Fresh open, clear LS ==="
agent-browser open "$BASE/" 2>&1 | tail -1
agent-browser wait 5000 2>&1 | tail -1
agent-browser eval "localStorage.clear(); 'cleared'" 2>&1 | tail -1

echo "=== 2. Inject positions=[null, {valid}] (null entry forces a render throw) ==="
agent-browser eval "localStorage.setItem('nifty_positions', JSON.stringify([null, {id:'p1',symbol:'RELIANCE.NS',longName:'Reliance',entryPrice:2900,shares:3,entryDate:'2026-11-01T00:00:00Z',stopPrice:2750,target1:3100,target2:3300,setupType:'UPTREND',setupGrade:'A',signalScore:72,rrMultiplier:{t1:2,t2:3}}])); localStorage.setItem('nifty_closed_trades', JSON.stringify([{id:'t1',symbol:'TCS.NS',longName:'Tata',entryPrice:3850,exitPrice:4050,shares:2,entryDate:'2026-10-15',exitDate:'2026-11-01',pnlRupees:400,pnlPct:5.2,holdDays:17,setupType:'UPTREND',exitReason:'Target hit'}])); 'injected'" 2>&1 | tail -1

echo "=== 3. Reload (triggers the throw on load) ==="
agent-browser reload 2>&1 | tail -1
agent-browser wait 7000 2>&1 | tail -1

echo "=== 4. Did the app blank? (header should STILL be present — boundary caught the throw) ==="
echo "Header 'Nifty Momentum Tracker': $(agent-browser eval "document.body.innerText.includes('Nifty Momentum Tracker')" 2>&1 | tail -1)  (expect true = did NOT blank)"
echo "ErrorBoundary fallback 'hit a render error': $(agent-browser eval "document.body.innerText.includes('render error')" 2>&1 | tail -1)  (expect true = throw was caught)"
echo "'positions ... are safe' reassurance: $(agent-browser eval "document.body.innerText.includes('safe')" 2>&1 | tail -1)  (expect true)"

echo ""
echo "=== 5. Console errors (the throw should be logged by the boundary) ==="
agent-browser console 2>&1 | grep -iE "error|null|boundary|cannot read" | head -8

echo ""
echo "=== 6. Did localStorage SURVIVE the throw? (data not wiped) ==="
echo "positions in LS: $(agent-browser eval "(localStorage.getItem('nifty_positions')||'NULL').slice(0,70)" 2>&1 | tail -1)  (expect [null,{...}] — survived)"
echo "closed_trades in LS: $(agent-browser eval "(localStorage.getItem('nifty_closed_trades')||'NULL').slice(0,50)" 2>&1 | tail -1)  (expect survived)"

echo ""
echo "=== 7. 'Try again' button present (recoverable)? ==="
echo "Try again button: $(agent-browser eval "document.body.innerText.includes('Try again')" 2>&1 | tail -1)  (expect true)"
