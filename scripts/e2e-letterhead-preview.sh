#!/bin/bash
# E2E: NOC letterhead artwork placement in the LIVE PREVIEW (JS-event driving)
cd /home/z/my-project

# ---------- JS helpers through eval ----------
# click a <button> by visible text (handles plain onClick toggles + Radix)
js_click_btn() { # $1=text to match
  agent-browser eval "(() => {
    const el = [...document.querySelectorAll('button')].find(b => b.textContent.includes('$1'));
    if (!el) return 'NOT FOUND';
    el.dispatchEvent(new PointerEvent('pointerdown', {bubbles: true, pointerId: 1, isPrimary: true}));
    el.dispatchEvent(new PointerEvent('pointerup', {bubbles: true, pointerId: 1, isPrimary: true}));
    el.click();
    return 'clicked';
  })()"
}
# open a Radix Select by its trigger aria-label
js_open_select() { # $1=aria-label
  agent-browser eval "(() => {
    const el = document.querySelector('[role=combobox][aria-label=\"$1\"]');
    if (!el) return 'NOT FOUND';
    el.dispatchEvent(new PointerEvent('pointerdown', {bubbles: true, pointerId: 1, isPrimary: true}));
    el.dispatchEvent(new PointerEvent('pointerup', {bubbles: true, pointerId: 1, isPrimary: true}));
    el.click();
    return 'opened';
  })()"
}
# pick a Radix Select option by text
js_pick_option() { # $1=text to match
  agent-browser eval "(() => {
    const el = [...document.querySelectorAll('[role=option]')].find(o => o.textContent.includes('$1'));
    if (!el) return 'NOT FOUND';
    el.dispatchEvent(new PointerEvent('pointerup', {bubbles: true, pointerId: 1, isPrimary: true}));
    el.click();
    return 'picked';
  })()"
}
snapshot_has() { agent-browser snapshot -c 2>/dev/null | grep -qF "$1"; }

# ---------- 1) dev server ----------
if ! curl -s --max-time 3 -o /dev/null http://localhost:3000/; then
  setsid nohup bun run dev > /tmp/devserver.log 2>&1 < /dev/null &
  for i in $(seq 1 45); do curl -s --max-time 5 -o /dev/null http://localhost:3000/ && break; sleep 2; done
fi
curl -s --max-time 90 -o /dev/null -w "SERVER %{http_code}\n" http://localhost:3000/

# ---------- 2) app + login ----------
agent-browser open http://localhost:3000/ >/dev/null 2>&1 || agent-browser reload >/dev/null 2>&1
sleep 7
if snapshot_has "Sign In"; then
  agent-browser find role textbox fill --name "Email" "super@pulse.app" >/dev/null 2>&1
  agent-browser find role textbox fill --name "Password" "demo1234" >/dev/null 2>&1
  agent-browser find role button click --name "Sign In" >/dev/null 2>&1
  sleep 5
fi
snapshot_has "Remind me tomorrow" && js_click_btn "Close" >/dev/null
sleep 1
snapshot_has "Dashboard" && echo "LOGIN OK" || { echo "!! NO DASHBOARD"; exit 1; }

# ---------- 3) Branding: upload the full-page sheet ----------
js_click_btn "Legal/Documentation" >/dev/null; sleep 1
js_click_btn "NOC" >/dev/null; sleep 1
js_click_btn "Company Branding & Assets" >/dev/null; sleep 3
snapshot_has "Upload Letterhead" && echo "ON BRANDING PAGE" || { echo "!! not on branding"; exit 1; }

if snapshot_has "Arabian Shield — Full Page Sheet"; then
  echo "fullpage asset already stored"
else
  js_click_btn "Upload Letterhead" >/dev/null; sleep 0.6
  agent-browser upload "input[type=file]" /tmp/lh_fullpage.png >/dev/null 2>&1
  sleep 1.6
  agent-browser snapshot -c 2>/dev/null | grep -o "Full A4 page detected[^<]*" | head -1
  agent-browser eval "(() => {
    const input = document.getElementById('asset-name');
    if (!input) return 'NO INPUT';
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(input, 'Arabian Shield — Full Page Sheet');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return 'named';
  })()" >/dev/null
  js_click_btn "Save Letterhead" >/dev/null
  sleep 2
  snapshot_has "Arabian Shield — Full Page Sheet" && echo "UPLOAD OK" || echo "!! upload failed"
fi

# ---------- 4) Create NOC page ----------
js_click_btn "Legal/Documentation" >/dev/null; sleep 1
js_click_btn "NOC" >/dev/null; sleep 1
js_click_btn "Create NOC" >/dev/null; sleep 3
snapshot_has "Finalise NOC" && echo "ON CREATE PAGE" || { echo "!! not on create page"; exit 1; }

js_open_select "Issuing company" >/dev/null; sleep 1
js_pick_option "Arabian Shield Manpower" >/dev/null; sleep 2

# letterhead -> BAND asset
js_open_select "Letterhead" >/dev/null; sleep 1
js_pick_option "Letterhead Band" ; sleep 2.5

echo "===== BAND GEOMETRY ====="
agent-browser eval "(() => {
  const sheet = document.querySelector('[aria-label^=\"NOC document preview\"]');
  if (!sheet) return 'NO SHEET';
  const s = sheet.getBoundingClientRect();
  const imgs = [...sheet.querySelectorAll('img')].map(i => {
    const r = i.getBoundingClientRect();
    return { cls: i.className.slice(0, 42),
      pct: { w: +(r.width/s.width*100).toFixed(1), h: +(r.height/s.height*100).toFixed(1),
             top: +((r.top-s.top)/s.height*100).toFixed(1), left: +((r.left-s.left)/s.width*100).toFixed(1) },
      aspect: +(r.width/r.height).toFixed(3) };
  });
  const content = [...sheet.children].find(c => c.tagName === 'DIV' && c.className.includes('flex h-full flex-col'));
  return JSON.stringify({ imgs, paddingTop: content ? content.style.paddingTop : null });
})()"
agent-browser screenshot /tmp/e2e_band_preview.png >/dev/null 2>&1 && echo "shot band"

# letterhead -> FULL PAGE asset
js_open_select "Letterhead" >/dev/null; sleep 1
js_pick_option "Full Page Sheet"; sleep 2.5

echo "===== FULLPAGE GEOMETRY ====="
agent-browser eval "(() => {
  const sheet = document.querySelector('[aria-label^=\"NOC document preview\"]');
  if (!sheet) return 'NO SHEET';
  const s = sheet.getBoundingClientRect();
  const imgs = [...sheet.querySelectorAll('img')].map(i => {
    const r = i.getBoundingClientRect();
    return { cls: i.className.slice(0, 42),
      pct: { w: +(r.width/s.width*100).toFixed(1), h: +(r.height/s.height*100).toFixed(1),
             top: +((r.top-s.top)/s.height*100).toFixed(1), left: +((r.left-s.left)/s.width*100).toFixed(1) },
      aspect: +(r.width/r.height).toFixed(3) };
  });
  const content = [...sheet.children].find(c => c.tagName === 'DIV' && c.className.includes('flex h-full flex-col'));
  return JSON.stringify({ imgs, paddingTop: content ? content.style.paddingTop : null });
})()"
agent-browser screenshot /tmp/e2e_full_preview.png >/dev/null 2>&1 && echo "shot full"
echo "DONE"
