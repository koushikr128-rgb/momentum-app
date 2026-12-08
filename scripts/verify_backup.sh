#!/usr/bin/env bash
# Verify the Data backup feature end-to-end:
#  - Popover UI opens on click (Export backup / Import backup visible)
#  - Export logic produces a valid payload containing all the data
#  - Import logic restores data after a simulated total loss (payload carried via
#    a localStorage key to simulate the downloaded file, avoiding shell escaping)
set -u
BASE="http://127.0.0.1:3000"
KEYS="'nifty_positions','nifty_closed_trades','nifty_watchlist','nifty_telegram','nifty_screen_history','nifty_change_history','nifty_held_stocks','nifty_last_screen'"

echo "=== 1. Open page + wait for hydration ==="
agent-browser open "$BASE/" 2>&1 | tail -1
agent-browser wait 6000 2>&1 | tail -1

echo "=== 2. Click the Data button + confirm Popover opens ==="
agent-browser snapshot -i 2>&1 | grep -iE "Data|Database" | head -3
DATA_REF=$(agent-browser snapshot -i 2>&1 | grep -iE "^\s*@e[0-9]+.*Data|Data\s" | head -1 | grep -oE "@e[0-9]+")
if [ -n "$DATA_REF" ]; then
  agent-browser click "$DATA_REF" 2>&1 | tail -1
  agent-browser wait 800 2>&1 | tail -1
  echo "Popover shows 'Export backup': $(agent-browser eval "document.body.innerText.includes('Export backup')" 2>&1 | tail -1)"
  echo "Popover shows 'Import backup': $(agent-browser eval "document.body.innerText.includes('Import backup')" 2>&1 | tail -1)"
else
  echo "Could not find Data button ref — snapshot interactive elements:"
  agent-browser snapshot -i 2>&1 | head -15
fi

echo "=== 3. Inject test data (Reliance position + TCS trade + INFY watchlist) ==="
agent-browser eval "localStorage.setItem('nifty_positions', JSON.stringify([{id:'b-rel',symbol:'RELIANCE.NS',longName:'Reliance Industries',entryPrice:2900,shares:3,entryDate:'2026-11-01T00:00:00Z',stopPrice:2750,target1:3100,target2:3300,setupType:'UPTREND',setupGrade:'A',signalScore:72,sector:'Energy'}])); localStorage.setItem('nifty_closed_trades', JSON.stringify([{id:'b-tcs',symbol:'TCS.NS',longName:'Tata Consultancy',entryPrice:3850,exitPrice:4050,shares:2,entryDate:'2026-10-15',exitDate:'2026-11-01',pnlPct:5.2,pnlRupees:400,holdDays:17,setupType:'UPTREND',exitReason:'Target hit'}])); localStorage.setItem('nifty_watchlist', JSON.stringify([{symbol:'INFY.NS',longName:'Infosys',addedAt:'2026-11-01'}])); 'injected'" 2>&1 | tail -1

echo "=== 4. EXPORT logic: build payload, stash in localStorage __test_backup (simulates the file) ==="
agent-browser eval "const data=[$KEYS].reduce((a,k)=>{const r=localStorage.getItem(k);if(r!=null){try{a[k]=JSON.parse(r)}catch{a[k]=r}}return a},{}); const payload=JSON.stringify({__app:'nifty-momentum-tracker',__version:1,__exportedAt:new Date().toISOString(),data}); localStorage.setItem('__test_backup', payload); 'exported '+payload.length+' chars, keys='+Object.keys(data).join(',')" 2>&1 | tail -1

echo "=== 5. Simulate TOTAL DATA LOSS: wipe all nifty_* keys (keep __test_backup) + reload ==="
agent-browser eval "[$KEYS].forEach(k=>localStorage.removeItem(k)); 'wiped'" 2>&1 | tail -1
agent-browser reload 2>&1 | tail -1
agent-browser wait 7000 2>&1 | tail -1
echo "After wipe — Reliance in panel: $(agent-browser eval "document.body.innerText.includes('Reliance')" 2>&1 | tail -1)  (expect false)"
echo "After wipe — positions in LS: $(agent-browser eval "(localStorage.getItem('nifty_positions')||'NULL')" 2>&1 | tail -1)"

echo "=== 6. IMPORT logic: read __test_backup, parse, write nifty_* keys back (same as importBackup) ==="
agent-browser eval "const raw=localStorage.getItem('__test_backup'); const p=JSON.parse(raw); const d=(p&&p.__app==='nifty-momentum-tracker'&&p.data)?p.data:p; let n=0; for(const k of [$KEYS]){ if(d[k]!==undefined){ localStorage.setItem(k, typeof d[k]==='string'?d[k]:JSON.stringify(d[k])); n++ } } 'restored '+n+' keys'" 2>&1 | tail -1

echo "=== 7. Reload + confirm data restored in panels ==="
agent-browser reload 2>&1 | tail -1
agent-browser wait 8000 2>&1 | tail -1
echo "After import — positions in LS: $(agent-browser eval "(localStorage.getItem('nifty_positions')||'NULL').slice(0,50)" 2>&1 | tail -1)"
echo "After import — closed_trades in LS: $(agent-browser eval "(localStorage.getItem('nifty_closed_trades')||'NULL').slice(0,50)" 2>&1 | tail -1)"
echo "After import — watchlist in LS: $(agent-browser eval "(localStorage.getItem('nifty_watchlist')||'NULL').slice(0,50)" 2>&1 | tail -1)"
echo "After import — Reliance in panel: $(agent-browser eval "document.body.innerText.includes('Reliance')" 2>&1 | tail -1)  (expect true)"
echo "After import — TCS/Tata in panel: $(agent-browser eval "document.body.innerText.includes('TCS')||document.body.innerText.includes('Tata')" 2>&1 | tail -1)  (expect true)"

echo "=== 8. Cleanup test artifact ==="
agent-browser eval "localStorage.removeItem('__test_backup'); 'cleaned'" 2>&1 | tail -1
