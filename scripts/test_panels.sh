#!/bin/bash
# Inject realistic localStorage data + reload + check for data-driven throws.
set -e
cd /home/z/my-project

echo "=== Inject complete sample data into localStorage ==="
agent-browser eval "localStorage.setItem('nifty_positions', JSON.stringify([{id:'p1',symbol:'TATAMOTORS.NS',longName:'Tata Motors Ltd',entryPrice:950,shares:50,entryDate:'2026-11-01T10:00:00.000Z',stopPrice:900,target1:1050,target2:1150,setupType:'UPTREND',setupGrade:'A',signalScore:85,rrMultiplier:{t1:1.5,t2:3},sector:'Auto'}])); localStorage.setItem('nifty_closed_trades', JSON.stringify([{id:'c1',symbol:'RELIANCE.NS',longName:'Reliance Industries Ltd',setupType:'UPTREND',entryPrice:2400,exitPrice:2500,shares:20,pnlRupees:2000,pnlPct:4.17,exitReason:'Target 1',holdDays:5,entryDate:'2026-11-01T10:00:00.000Z',exitDate:'2026-11-06T10:00:00.000Z'}])); localStorage.setItem('nifty_watchlist', JSON.stringify([{symbol:'HDFCBANK.NS',longName:'HDFC Bank Ltd',currentPrice:1500,signalScore:70}])); localStorage.setItem('nifty_telegram', JSON.stringify({botToken:'123:abc',chatId:'456',enabled:false})); 'injected'" 2>&1 | tail -1

echo "=== Reload ==="
agent-browser reload 2>&1 | tail -1
agent-browser wait 7000 2>&1 | tail -1

echo ""
echo "=== PAGE ERRORS (data-driven throw?) ==="
errout=$(agent-browser errors 2>&1)
if [ -z "$errout" ] || echo "$errout" | grep -qE "^\s*$"; then
  echo ">>> NO ERRORS with complete data"
else
  echo "$errout" | head -12
fi

echo ""
echo "=== Panel presence (which render?) ==="
agent-browser eval "JSON.stringify({positions:document.body.innerText.includes('Tata Motors')||document.body.innerText.includes('Open Positions'),journal:document.body.innerText.includes('Reliance')||document.body.innerText.includes('Trade Journal'),watchlist:document.body.innerText.includes('HDFC')||document.body.innerText.includes('Watchlist'),telegram:document.body.innerText.includes('Telegram')})" 2>&1 | tail -1
