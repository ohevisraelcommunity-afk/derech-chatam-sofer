const els = id => document.getElementById(id);
const reportSel = new Set(); // deliveries ticked in the monthly report

/* =========================================================================
   STATE
========================================================================= */
const state = {
  view: 'dashboard',
  currentUser: null,
  deliveryLog: [],
  settings: { prices: { regular: 10, special: 15, books: 15 }, specialWeeks: [] },
  routeKind: 'auto',
  start: null,          // {text, lat, lon}
  end: null,             // {text, lat, lon}
  endSameAsStart: true,
  routePref: 'fastest',
  departureTime: null,
  pendingAddresses: [],  // raw strings queued before geocoding, from textarea/customers
  stops: [],             // active working stops: {id, raw, name, lat, lon, geocodeStatus, candidates, area, windowStart, windowEnd, deliveryStatus, order, legDist, legDur, eta, manual}
  routeGeometry: null,   // [[lat,lon],...] — full loop/trip
  outboundGeometry: null, // [[lat,lon],...] — start through the last stop
  returnGeometry: null,   // [[lat,lon],...] — last stop to the end point
  outboundDistance: null, outboundDuration: null,
  returnDistance: null, returnDuration: null,
  mapMode: 'full', // 'full' | 'outbound' | 'return'
  mapProvider: 'leaflet', // 'leaflet' (default, free) | 'google' (if a key is configured)
  routeIsManual: false,
  liveNav: { active:false, watchId:null, steps:[], currentStepIndex:0, map:null, vehicleMarker:null,
    routeLine:null, targetStop:null, lastPos:null, lastAnnouncedIndex:-1, provider:null },
  customers: [],         // {id, name, addr, area, lat, lon, windowStart, windowEnd}
  savedRoutes: [],        // {id, name, createdAt, snapshot:{...}}
  history: [],
  drivingIndex: 0,
  map: null,
  markersLayer: null,
  routeLine: null,
};

let idCounter = 1;
function newId(){ return 'id' + (idCounter++) + '-' + Date.now().toString(36); }

/* =========================================================================
   API HELPER
========================================================================= */
async function api(path, opts){
  const timeoutMs = opts && opts.timeoutMs;
  const controller = timeoutMs ? new AbortController() : null;
  const timer = timeoutMs ? setTimeout(()=> controller.abort(), timeoutMs) : null;
  let res;
  try {
    res = await fetch(path, {
      method: (opts && opts.method) || 'GET',
      headers: {'Content-Type':'application/json'},
      body: opts && opts.body ? JSON.stringify(opts.body) : undefined,
      credentials: 'same-origin',
      signal: controller ? controller.signal : undefined,
    });
  } catch(e){
    if (e.name === 'AbortError') throw new Error('timeout');
    throw e;
  } finally {
    if (timer) clearTimeout(timer);
  }
  let data = null;
  try { data = await res.json(); } catch(e){ /* empty body */ }
  if (!res.ok){
    const err = new Error((data && data.error) || ('שגיאת שרת ' + res.status));
    err.status = res.status;
    throw err;
  }
  return data;
}

/* =========================================================================
   PERSISTENT DATA — real server-side storage, scoped to the logged-in user
========================================================================= */
/* ---- OFFLINE: a copy of the user's data is kept on this device, so saved
   routes and today's route open even without internet. Changes made while
   offline are kept on the device and sent to the server when it's back. ---- */
const OFFLINE_KEY = 'derech-offline-v1';
function isNetworkError(e){
  return !e || e instanceof TypeError || e.message === 'timeout' || e.message === 'Failed to fetch' || navigator.onLine === false;
}
// A small daily backup on this device (last 5 days): the report and the
// routes' addresses — so a deletion can always be undone from here.
const BACKUP_KEY = 'derech-backups-v1';
function readBackups(){ try { return JSON.parse(localStorage.getItem(BACKUP_KEY) || '[]') || []; } catch(e){ return []; } }
function saveDailyBackup(data){
  try {
    const day = ymd(); const list = readBackups();
    if (list.some(b=> b.day === day && b.user === (data.user && data.user.id))) return;
    const slimStops = st=> (st || []).map(x=> ({ ...x, candidates: undefined, routeGeometry: undefined }));
    list.unshift({ day, user: data.user && data.user.id, savedAt: Date.now(), deliveryLog: data.deliveryLog || [],
      todayRoute: data.todayRoute ? { stops: slimStops(data.todayRoute.stops), routeName: data.todayRoute.routeName || null } : null,
      savedRoutes: (data.savedRoutes || []).map(r=> ({ id: r.id, name: r.name, stops: slimStops(r.snapshot && r.snapshot.stops) })) });
    let keep = list.slice(0, 5);
    while (keep.length){ try { localStorage.setItem(BACKUP_KEY, JSON.stringify(keep)); break; } catch(e){ keep = keep.slice(0, -1); } }
  } catch(e){ /* storage full / unavailable — not critical */ }
}
// Things that are in an older copy on this device but no longer in the data
// (deleted before the recycle bin existed) → put them in the recycle bins.
function recoverFromDeviceCopies(copies){
  const uid = state.currentUser && state.currentUser.id;
  let logs = 0, stops = 0;
  const logIds = new Set((state.deliveryLog || []).map(e=> e.id));
  const logKeys = new Set((state.deliveryLog || []).map(e=> e.key));
  const inLogTrash = new Set((state.settings.logTrash || []).map(t=> t.entry && t.entry.id));
  const inStopTrash = new Set((state.settings.stopTrash || []).map(t=> t.stop && t.stop.id));
  const curStopIds = new Set((state.stops || []).map(x=> x.id));
  const savedNow = new Map((state.savedRoutes || []).map(r=> [r.id, new Set(((r.snapshot && r.snapshot.stops) || []).map(x=> x.id))]));
  const addLog = (e, when)=>{ if (!e || !e.id || logIds.has(e.id) || logKeys.has(e.key) || inLogTrash.has(e.id)) return;
    inLogTrash.add(e.id); state.settings.logTrash = state.settings.logTrash || [];
    state.settings.logTrash.push({ entry: e, trashedAt: when || Date.now(), fromBackup: true }); logs++; };
  const addStop = (st, route, when)=>{ if (!st || !st.id || curStopIds.has(st.id) || inStopTrash.has(st.id)) return;
    inStopTrash.add(st.id); state.settings.stopTrash = state.settings.stopTrash || [];
    state.settings.stopTrash.push({ stop: st, route: route || '', trashedAt: when || Date.now(), fromBackup: true }); stops++; };
  (copies || []).forEach(c=>{
    if (!c) return;
    const cu = c.user && (c.user.id || c.user); if (uid && cu && cu !== uid) return; // another account on this device
    const when = c.savedAt;
    (c.deliveryLog || []).forEach(e=> addLog(e, when));
    const tr = c.todayRoute; const tStops = tr && tr.stops || [];
    // same route as the open one (shares addresses) → missing addresses were removed from it
    if (tStops.length && tStops.filter(x=> curStopIds.has(x.id)).length >= Math.min(3, tStops.length)) tStops.forEach(x=> addStop(x, tr.routeName || 'המסלול הפתוח', when));
    (c.savedRoutes || []).forEach(r=>{
      const now = savedNow.get(r.id); if (!now) return;
      const st = r.stops || (r.snapshot && r.snapshot.stops) || [];
      st.forEach(x=>{ if (!now.has(x.id)) addStop(x, r.name, when); });
    });
  });
  // addresses marked "נמסר" in the open route whose payment line is missing
  (state.stops || []).forEach(st=>{
    if (st.deliveryStatus !== 'נמסר' || !st.statusAt) return;
    const date = ymd(new Date(st.statusAt));
    const parts = partsOf(st), n = Math.max(1, parts.length);
    logKeysOf(st, date).forEach((key, k)=>{
      if (logKeys.has(key)) return;
      addLog({ id:newId(), key, date, time:'', address: st.raw + (n > 1 ? ` (${k+1}/${n})` : ''), route: currentRouteName(), kind: stopKind(st),
        qty: n > 1 ? (parts[k].qty ?? null) : (st.qty ?? null), note:null, price:null }, st.statusAt);
    });
  });
  if (logs || stops) persistKey('settings', state.settings);
  return { logs, stops };
}
function readOfflineCopy(){
  try { return JSON.parse(localStorage.getItem(OFFLINE_KEY) || 'null'); } catch(e){ return null; }
}
function saveOfflineCopy(){
  if (!state.currentUser) return;
  const data = {
    user: state.currentUser, savedAt: Date.now(),
    customers: state.customers, savedRoutes: state.savedRoutes, history: state.history,
    deliveryLog: state.deliveryLog || [], settings: state.settings || null,
    todayRoute: state.stops.length ? snapshotCurrent() : null,
    pending: state.pendingSync || {},
  };
  saveDailyBackup(data);
  try { localStorage.setItem(OFFLINE_KEY, JSON.stringify(data)); }
  catch(e){
    // device storage full — drop the drawn road lines (they're re-fetched online)
    try {
      const slim = JSON.parse(JSON.stringify(data));
      (slim.savedRoutes||[]).forEach(r=>{ if (r.snapshot) r.snapshot.routeGeometry = null; });
      if (slim.todayRoute) slim.todayRoute.routeGeometry = null;
      localStorage.setItem(OFFLINE_KEY, JSON.stringify(slim));
    } catch(e2){ /* nothing more we can do */ }
  }
}
function clearOfflineCopy(){ try { localStorage.removeItem(OFFLINE_KEY); } catch(e){} }

function setOfflineMode(on){
  state.offline = !!on;
  let bar = document.getElementById('offlineBar');
  if (on && !bar){
    bar = document.createElement('div');
    bar.id = 'offlineBar';
    bar.style.cssText = 'position:sticky;top:0;z-index:60;background:#e5a13c;color:#1b1406;font-weight:700;font-size:13.5px;text-align:center;padding:8px 12px;';
    bar.textContent = '📴 אין חיבור לאינטרנט — מוצגים המסלולים השמורים במכשיר. סימוני "נמסר" נשמרים ויישלחו כשיחזור החיבור.';
    const app = document.getElementById('app');
    app.insertBefore(bar, app.firstChild);
  } else if (!on && bar){
    bar.remove();
  }
}

async function loadAll(){
  try {
    const [c, sr, h, t, dl, st] = await Promise.all([
      api('/api/data/customers'), api('/api/data/savedRoutes'),
      api('/api/data/history'), api('/api/data/todayRoute'),
      api('/api/data/deliveryLog'), api('/api/data/settings'),
    ]);
    state.customers = c.value || []; state.savedRoutes = sr.value || []; state.history = h.value || [];
    state.deliveryLog = Array.isArray(dl.value) ? dl.value : [];
    state.settings = normalizeSettings(st.value);
    const local = readOfflineCopy();
    // Changes made offline that never reached the server win over the server copy
    if (local && local.pending && Object.keys(local.pending).length && local.user && state.currentUser && local.user.id === state.currentUser.id){
      if (local.pending.savedRoutes) state.savedRoutes = local.savedRoutes || state.savedRoutes;
      if (local.pending.customers) state.customers = local.customers || state.customers;
      if (local.pending.history) state.history = local.history || state.history;
      if (local.pending.deliveryLog) state.deliveryLog = local.deliveryLog || state.deliveryLog;
      if (local.pending.settings) state.settings = normalizeSettings(local.settings);
      if (local.pending.todayRoute && local.todayRoute) applySnapshot(local.todayRoute, false);
      else if (t.value) applySnapshot(t.value, false);
      state.pendingSync = local.pending;
      syncPending();
    } else if (t.value) {
      applySnapshot(t.value, false);
    }
    setOfflineMode(false);
    saveOfflineCopy();
  } catch(e){
    if (!(isNetworkError(e) && loadFromOfflineCopy())){
      state.customers = state.customers || []; state.savedRoutes = state.savedRoutes || []; state.history = state.history || [];
    }
  }
}
function loadFromOfflineCopy(){
  const local = readOfflineCopy();
  if (!local || !local.user) return false;
  // never show another account's data from this device
  if (state.currentUser && local.user.id !== state.currentUser.id) return false;
  state.customers = local.customers || []; state.savedRoutes = local.savedRoutes || []; state.history = local.history || [];
  state.deliveryLog = local.deliveryLog || []; state.settings = normalizeSettings(local.settings);
  if (local.todayRoute) applySnapshot(local.todayRoute, false);
  state.pendingSync = local.pending || {};
  setOfflineMode(true);
  return true;
}

// Each save goes to the device first, then to the server. If the server
// can't be reached, the change is marked and sent again later.
async function persistKey(key, value, failMsg){
  saveOfflineCopy();
  try {
    await api('/api/data/' + key, {method:'PUT', body:{value}});
    if (state.pendingSync && state.pendingSync[key]){ delete state.pendingSync[key]; saveOfflineCopy(); }
  } catch(e){
    if (isNetworkError(e)){
      state.pendingSync = state.pendingSync || {};
      state.pendingSync[key] = true;
      saveOfflineCopy();
      setOfflineMode(true);
    } else if (failMsg) toast(failMsg);
  }
}
async function persistCustomers(){ await persistKey('customers', state.customers, 'שמירת הלקוחות נכשלה'); }
async function persistSavedRoutes(){
  undoNote();
  // the road line of a saved route is drawn again when it's opened — don't send it each time
  (state.savedRoutes || []).forEach(r=>{ if (r && r.snapshot && r.snapshot.routeGeometry) r.snapshot.routeGeometry = null; });
  await persistKey('savedRoutes', state.savedRoutes, 'שמירת המסלול נכשלה');
}
async function persistHistory(){ await persistKey('history', state.history); }
async function persistTodayRoute(){ undoNote(); await persistKey('todayRoute', state.stops.length ? snapshotCurrent() : null); }

/* ---------- ↶ חזור (undo) ----------
   Every change to the route (order, adding, removing, joining, types,
   splitting, moving to Thursday…) is remembered. "↶ חזור" brings back the
   state before it. Marking נמסר / לא נמסר is NOT undone by it (that's the
   report) — those marks stay as they are now. */
const UNDO_MAX = 30;
const STATUS_KEYS = ['deliveryStatus','statusAt','eta','actionNote','chargedPrice','called'];
let undoStack = [], undoLast = null, undoLastSig = null, undoBusy = false, undoAt = 0;
function undoCapture(){
  const strip = st=>{ const o = { ...st }; STATUS_KEYS.forEach(k=> delete o[k]); delete o.legDist; delete o.legDur; return o; };
  const data = { stops: (state.stops || []).map(strip), routeIsManual: !!state.routeIsManual, routeId: state.currentSavedRouteId || null,
    savedRoutes: state.savedRoutes || [] };
  const json = JSON.stringify(data);
  return { json, sig: json };
}
function undoNote(){
  if (undoBusy) return;
  const cur = undoCapture();
  if (undoLastSig === null){ undoLast = cur.json; undoLastSig = cur.sig; return; }
  if (cur.sig === undoLastSig) return;
  // several saves of one action (route + saved route) → one undo step
  if (Date.now() - undoAt > 1200 || !undoStack.length){ undoStack.push(undoLast); if (undoStack.length > UNDO_MAX) undoStack.shift(); }
  undoAt = Date.now();
  undoLast = cur.json; undoLastSig = cur.sig;
  updateUndoBtn();
}
function updateUndoBtn(){
  const b = document.getElementById('undoBtn'); if (!b) return;
  b.disabled = !undoStack.length;
  b.textContent = undoStack.length ? `↶ חזור (${undoStack.length})` : '↶ חזור';
}
async function doUndo(){
  if (!undoStack.length){ toast('אין מה להחזיר'); return; }
  const prev = JSON.parse(undoStack.pop());
  const now = new Map((state.stops || []).map(st=> [st.id, st]));
  undoBusy = true;
  try {
    // the marks of today (נמסר…) stay as they are now
    state.stops = prev.stops.map(st=>{ const c = now.get(st.id); const o = { ...st };
      STATUS_KEYS.forEach(k=>{ o[k] = c ? c[k] ?? null : (k === 'deliveryStatus' ? 'ממתין' : null); }); return o; });
    state.routeIsManual = prev.routeIsManual;
    state.savedRoutes = prev.savedRoutes;
    if (prev.routeId) state.currentSavedRouteId = prev.routeId;
    try { if (state.stops.length && !state.offline && navigator.onLine !== false) await recomputeRouteGeometry(); } catch(e){}
    await persistKey('todayRoute', state.stops.length ? snapshotCurrent() : null);
    await persistSavedRoutes();
    renderResult(); if (typeof renderSavedRoutes === 'function') renderSavedRoutes();
  } finally {
    const cur = undoCapture(); undoLast = cur.json; undoLastSig = cur.sig; undoAt = 0; undoBusy = false; updateUndoBtn();
  }
  toast('↶ הוחזר למה שהיה לפני ✓');
}

let syncing = false;
async function syncPending(){
  if (syncing || !state.currentUser) return;
  const keys = Object.keys(state.pendingSync || {});
  if (!keys.length) return;
  syncing = true;
  try {
    for (const k of keys){
      const value = k === 'todayRoute' ? (state.stops.length ? snapshotCurrent() : null) : state[k];
      await api('/api/data/' + k, {method:'PUT', body:{value}});
      delete state.pendingSync[k];
    }
    saveOfflineCopy();
    setOfflineMode(false);
    toast('החיבור חזר — השינויים נשמרו בשרת');
  } catch(e){ /* still offline */ }
  syncing = false;
}
window.addEventListener('online', ()=>{ syncPending(); if (!Object.keys(state.pendingSync||{}).length) setOfflineMode(false); });
window.addEventListener('offline', ()=> setOfflineMode(true));

function snapshotCurrent(){
  return {
    start: state.start, end: state.end, endSameAsStart: state.endSameAsStart,
    routePref: state.routePref, departureTime: state.departureTime,
    stops: state.stops, routeGeometry: state.routeGeometry, routeIsManual: state.routeIsManual,
    routeKind: state.routeKind || 'auto', routeName: state.routeName || null,
    routePrice: state.routePrice ?? null, splitPairId: state.splitPairId || null, routeSpecial: state.routeSpecial || 'auto',
  };
}
// A saved route is a template: store it without today's delivery statuses.
function templateSnapshot(){
  const snap = snapshotCurrent();
  snap.stops = (snap.stops || []).map(s=> ({...s, deliveryStatus:'ממתין', statusAt:null, eta:null, actionNote:null, chargedPrice:null, called:null}));
  return snap;
}
function applySnapshot(snap, redraw){
  state.start = snap.start; state.end = snap.end; state.endSameAsStart = snap.endSameAsStart;
  state.routePref = snap.routePref || 'fastest'; state.departureTime = snap.departureTime || null;
  state.stops = snap.stops || []; state.routeGeometry = snap.routeGeometry || null;
  state.stops.forEach(migrateQty);
  state.routeIsManual = !!snap.routeIsManual;
  state.routeKind = snap.routeKind || 'auto'; state.routeName = snap.routeName || null;
  state.routePrice = snap.routePrice ?? null;
  state.splitPairId = snap.splitPairId || null;
  state.routeSpecial = snap.routeSpecial || 'auto';
  if (redraw) renderResult();
}

/* =========================================================================
   UTIL
========================================================================= */
function toast(msg){
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(()=>el.classList.remove('show'), 2600);
}
function sleep(ms){ return new Promise(r=>setTimeout(r, ms)); }
function fmtKm(meters){ return (meters/1000).toFixed(1); }
function fmtDuration(seconds){
  const h = Math.floor(seconds/3600), m = Math.round((seconds%3600)/60);
  if (h > 0) return h + ':' + String(m).padStart(2,'0') + ' שעות';
  return m + ' דק׳';
}
function fmtClock(date){
  return date.getHours().toString().padStart(2,'0') + ':' + date.getMinutes().toString().padStart(2,'0');
}
function escapeHtml(s){
  return (s||'').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

/* =========================================================================
   NAVIGATION
========================================================================= */
function switchView(name){
  state.view = name;
  document.querySelectorAll('.view').forEach(v=>v.classList.remove('active'));
  document.getElementById('view-'+name).classList.add('active');
  document.querySelectorAll('#mainNav button').forEach(b=>{
    b.classList.toggle('active', b.dataset.view === name);
  });
  window.scrollTo({top:0, behavior:'instant'});
  if (name === 'result') setTimeout(initOrRefreshMap, 30);
  if (name === 'dashboard') renderDashboard();
  if (name === 'customers') renderCustomers();
  if (name === 'savedRoutes'){ renderSavedRoutes(); if (typeof showGoogleUsage === 'function' && !state.offline) showGoogleUsage(); }
  if (name === 'report') renderReport();
  if (name === 'builder' && !state.pendingAddresses.length){
    state.pendingAddresses.push({id:newId(), text:''});
    renderAddressRows();
  }
}
document.querySelectorAll('[data-view]').forEach(el=>{
  el.addEventListener('click', ()=>{
    if (el.dataset.view === 'builder') clearBuilderForNewRoute();
    switchView(el.dataset.view);
  });
});

// "מסלול חדש" always opens a clean list. The previous list is kept aside
// so it can be brought back with one tap if the button was pressed by mistake.
let previousAddresses = null;
function clearBuilderForNewRoute(){
  const filled = state.pendingAddresses.filter(p=> (p.text||'').trim());
  if (filled.length){
    previousAddresses = { list: filled, city: els('globalCityInput').value };
  }
  state.pendingAddresses = [];
  els('addrTextarea').value = '';
  els('globalCityInput').value = '';
  const pick = els('pickCustomersCard'); if (pick) pick.style.display = 'none';
  renderAddressRows();
  updateRestoreButton();
}
function updateRestoreButton(){
  const b = els('restorePrevAddrsBtn');
  if (!b) return;
  const hasNew = state.pendingAddresses.some(p=> (p.text||'').trim());
  if (previousAddresses && !hasNew){
    b.textContent = `↩ החזר את הרשימה הקודמת (${previousAddresses.list.length} כתובות)`;
    b.style.display = '';
  } else {
    b.style.display = 'none';
  }
}
els('addressRowsContainer').addEventListener('input', updateRestoreButton);
els('restorePrevAddrsBtn').addEventListener('click', ()=>{
  if (!previousAddresses) return;
  state.pendingAddresses = previousAddresses.list;
  if (!els('globalCityInput').value) els('globalCityInput').value = previousAddresses.city || '';
  previousAddresses = null;
  renderAddressRows();
  updateRestoreButton();
  toast('הרשימה הקודמת הוחזרה');
});

/* =========================================================================
   GEOCODING — proxied through our own server (/api/geocode), which calls
   Nominatim server-side. This avoids the browser network restrictions that
   blocked direct calls, and lets the server send a proper identifying
   User-Agent as Nominatim's usage policy expects.
========================================================================= */
// Locations the driver fixed by hand are remembered forever and always win.
function fixKey(t){ return String(t||'').replace(/["'׳״`,.\-\s]/g,'').replace(/^(?:רחוב|רח)/,''); }
function findPinFix(query, city){
  const f = (state.settings && state.settings.pinFixes) || {};
  return f[fixKey(query + (city ? ' ' + city : ''))] || f[fixKey(query)] || null;
}
function savePinFix(text, city, lat, lon, label){
  if (!text) return;
  state.settings.pinFixes = state.settings.pinFixes || {};
  const v = { lat:+lat, lon:+lon, label: label || text, at: Date.now() };
  state.settings.pinFixes[fixKey(text)] = v;
  if (city) state.settings.pinFixes[fixKey(text + ' ' + city)] = v;
  persistKey('settings', state.settings);
}
async function geocodeOne(query, city, suggest){
  const fx = findPinFix(query, city);
  if (fx) return [{ lat:String(fx.lat), lon:String(fx.lon), display_name: /📍/.test(fx.label||'') ? fx.label : (fx.label || query) + ' 📍', precise:true, fixed:true }];
  try {
    let url = '/api/geocode?q=' + encodeURIComponent(query);
    if (city) url += '&city=' + encodeURIComponent(city);
    if (suggest) url += '&suggest=1';
    return await api(url);
  } catch(e){
    const err = new Error('geocode-failed');
    err.detail = e.message;
    throw err;
  }
}
async function geocodeQueue(items, onProgress, city){
  // items: [{id, query}]. Returns {results, errors} — errors holds a real failure message per id
  // (network/HTTP problems), separate from a legitimate zero-match result.
  const results = {}, errors = {};
  for (let i=0;i<items.length;i++){
    const it = items[i];
    try {
      results[it.id] = await geocodeOne(it.query, city);
    } catch(e){
      results[it.id] = [];
      errors[it.id] = e.detail || e.message || 'שגיאה לא ידועה';
    }
    if (onProgress) onProgress(i+1, items.length);
  }
  return { results, errors };
}

/* =========================================================================
   ADDRESS PARSING
========================================================================= */
function parseAddressLines(text){
  // Each line is an address. Optionally, "כתובת || הערות" adds a note for
  // the courier (floor, apartment, name, phone, special instructions...)
  // that travels with that stop instead of being lost.
  return text.split('\n')
    .map(l=>l.trim())
    .filter(l=>l.length>0)
    .map(l=>l.replace(/^\s*\(?\d{1,3}[\.\)\-]\s*/, '').replace(/^[•\-\*]\s*/, '').trim())
    .filter(l=>l.length>0)
    .map(l=>{
      const parts = l.split('||');
      return { text: parts[0].trim(), notes: parts.length>1 ? parts.slice(1).join('||').trim() : null };
    });
}

/* =========================================================================
   BUILDER VIEW LOGIC
========================================================================= */

els('endSameAsStart').addEventListener('change', (e)=>{
  state.endSameAsStart = e.target.checked;
  els('endInput').disabled = e.target.checked;
  if (e.target.checked) els('endInput').value = '';
});
els('routePref').addEventListener('change', e=> state.routePref = e.target.value);
els('departureTime').addEventListener('change', e=> state.departureTime = e.target.value || null);

/* address autocomplete for the start/end fields — debounced live search */
function attachAddressAutocomplete(inputEl, onSelect){
  const wrap = inputEl.closest('.autocomplete-wrap');
  if (!wrap) return;
  let listEl = null, debounceTimer = null, activeRequestId = 0;

  function closeList(){
    if (listEl){ listEl.remove(); listEl = null; }
  }
  function renderList(suggestions){
    closeList();
    if (!suggestions.length) return;
    listEl = document.createElement('div');
    listEl.className = 'autocomplete-list';
    suggestions.forEach(s=>{
      const item = document.createElement('div');
      item.className = 'autocomplete-item';
      item.textContent = s.display_name;
      item.addEventListener('mousedown', (e)=>{
        e.preventDefault(); // keep focus so the click registers before blur closes the list
        inputEl.value = s.display_name;
        // Mark this as a confirmed selection BEFORE the input event fires, so
        // the listener that syncs state to the field knows not to treat it as
        // free typing (and therefore not to discard the coordinates we
        // already have — no need to search this text again later).
        inputEl.dataset.justSelected = '1';
        if (onSelect) onSelect(s);
        inputEl.dispatchEvent(new Event('input', {bubbles:true}));
        closeList();
      });
      listEl.appendChild(item);
    });
    wrap.appendChild(listEl);
  }

  inputEl.addEventListener('input', ()=>{
    const q = inputEl.value.trim();
    clearTimeout(debounceTimer);
    if (q.length < 5 || !/\d/.test(q)){ closeList(); return; } // ask only once a house number is typed (saves Google requests)
    debounceTimer = setTimeout(async ()=>{
      const requestId = ++activeRequestId;
      try {
        const city = els('globalCityInput') ? els('globalCityInput').value.trim() : '';
        const r = await geocodeOne(q, city || null, true);
        if (requestId !== activeRequestId) return; // a newer keystroke superseded this request
        renderList((r||[]).slice(0,6));
      } catch(e){ /* silently ignore — this is just a convenience suggestion list */ }
    }, 900);
  });
  inputEl.addEventListener('blur', ()=> setTimeout(closeList, 150));
}
// start/end fields: same "selection sticks" behavior as the address rows above
state.startResolved = null; // {text, lat, lon, label} once a suggestion is picked
state.endResolved = null;
function wireResolvableInput(inputEl, stateKey){
  inputEl.addEventListener('input', ()=>{
    if (inputEl.dataset.justSelected){ delete inputEl.dataset.justSelected; return; }
    state[stateKey] = null; // free typing invalidates the previous confirmed match
  });
  attachAddressAutocomplete(inputEl, (s)=>{
    state[stateKey] = { text: s.display_name, lat: parseFloat(s.lat), lon: parseFloat(s.lon), label: s.display_name };
  });
}
wireResolvableInput(els('startInput'), 'startResolved');
wireResolvableInput(els('endInput'), 'endResolved');

function dropEmptyPendingRows(){
  state.pendingAddresses = state.pendingAddresses.filter(p=> (p.text||'').trim().length > 0);
}

els('addFromTextBtn').addEventListener('click', ()=>{
  const lines = parseAddressLines(els('addrTextarea').value);
  if (!lines.length){ toast('לא נמצאו כתובות בטקסט'); return; }
  dropEmptyPendingRows();
  lines.forEach(l=> state.pendingAddresses.push({id:newId(), text:l.text, notes:l.notes}));
  els('addrTextarea').value = '';
  renderAddressRows();
  toast(lines.length + ' כתובות נוספו לרשימה');
});

els('uploadAddrFileBtn').addEventListener('click', ()=>{
  openKindDialog({ title:'📂 איזה משלוח זה הקובץ?', hint:'כל הכתובות בקובץ יירשמו כסוג הזה (אפשר לשנות כתובת אחת אחר כך ב-🏷).',
    okText:'📂 בחר קובץ', onSave: ({kind})=>{ state.importKind = kind; els('addrFileInput').click(); } });
});
els('addrFileInput').addEventListener('change', async (e)=>{
  const file = e.target.files[0];
  if (!file) return;
  const btn = els('uploadAddrFileBtn');
  const originalLabel = btn.textContent;
  btn.disabled = true; btn.innerHTML = '<span class="spinner"></span> קורא קובץ...';
  try {
    const dataBase64 = await new Promise((resolve, reject)=>{
      const reader = new FileReader();
      reader.onload = ()=> resolve(reader.result.split(',')[1] || '');
      reader.onerror = ()=> reject(new Error('קריאת הקובץ נכשלה'));
      reader.readAsDataURL(file);
    });
    const r = await api('/api/parse-addresses', {method:'POST', body:{filename:file.name, dataBase64}});
    const addresses = r.addresses || [];
    if (!addresses.length){ toast('לא נמצאו כתובות בקובץ'); }
    else {
      dropEmptyPendingRows();
      // The file names one city for (almost) everyone — put it in the common
      // city field, unless the person already filled that in.
      const cityInput = els('globalCityInput');
      const currentCity = cityInput ? cityInput.value.trim() : '';
      if (r.commonCity && cityInput && !currentCity) cityInput.value = r.commonCity;
      const commonCity = (cityInput && cityInput.value.trim()) || r.commonCity || '';
      let lowConfCount = 0;
      const ik = state.importKind || 'regular';
      addresses.forEach(a=>{
        // A row in a different city than the common one keeps its city in the text.
        const text = a.city && a.city !== commonCity ? `${a.text}, ${a.city}` : a.text;
        // the type chosen for the file: every address (and every delivery in it) gets it
        const base = ik === 'tehilim' ? 'regular' : ik, unit = unitOfKind(base);
        const parts = a.parts ? a.parts.map(pp=> ({ ...pp, kind: base, qtyLabel: unit })) : null;
        const entry = {id:newId(), text, notes:a.notes||null, qty: a.qty ?? null, qtyLabel: unit, kind: base, tehilim: ik === 'tehilim' || undefined, parts, zone: a.area || null};
        if (a.lowConfidence){ entry.lowConfidence = true; lowConfCount++; }
        state.pendingAddresses.push(entry);
      });
      renderAddressRows();
      let msg = addresses.length + ' כתובות נוספו מהקובץ';
      if (lowConfCount) msg += ` (⚠ ${lowConfCount} מהן מסומנות לבדיקה — לא זוהו בביטחון מלא)`;
      toast(msg);
      if (r.warning) toast(r.warning);
    }
  } catch(err){
    toast(err.message || 'שגיאה בקריאת הקובץ');
  }
  btn.disabled = false; btn.textContent = originalLabel;
  e.target.value = ''; // allow re-selecting the same file later
});

els('pickCustomersBtn').addEventListener('click', ()=>{
  const card = els('pickCustomersCard');
  card.style.display = card.style.display === 'none' ? 'block' : 'none';
  if (card.style.display === 'block') renderCustomerPickList();
});

function renderAddressRows(focusLastEmpty){
  setTimeout(updateRestoreButton, 0);
  if (!state.pendingAddresses.length){
    state.pendingAddresses.push({id:newId(), text:''});
  }
  const wrap = els('addressRowsContainer');
  wrap.innerHTML = '';
  state.pendingAddresses.forEach(p=>{
    const row = document.createElement('div');
    row.className = 'address-row';
    if (p.lowConfidence) row.classList.add('low-confidence');

    const mainCol = document.createElement('div');
    mainCol.style.flex = '1';
    mainCol.style.minWidth = '0';

    if (p.lowConfidence){
      const warn = document.createElement('div');
      warn.className = 'low-confidence-badge';
      warn.textContent = '⚠ לא זוהתה בביטחון מלא מתוך הקובץ — בדוק מול המקור';
      mainCol.appendChild(warn);
    }

    const acWrap = document.createElement('div');
    acWrap.className = 'autocomplete-wrap';
    const input = document.createElement('input');
    input.type = 'text';
    input.autocomplete = 'off';
    input.placeholder = p.name ? `${p.name} — כתובת` : 'כתובת משלוח';
    input.value = p.text || '';
    input.addEventListener('input', ()=>{
      p.text = input.value;
      p.lowConfidence = false; // editing it means it's been reviewed
      if (input.dataset.justSelected){
        delete input.dataset.justSelected; // confirmed selection — keep the coordinates onSelect just set
      } else {
        // free typing invalidates any previously confirmed match, so it gets re-searched properly
        p.lat = null; p.lon = null; p.resolvedLabel = null; p.geocodeStatus = null; p.candidates = null;
      }
    });
    acWrap.appendChild(input);
    mainCol.appendChild(acWrap);

    const notesInput = document.createElement('input');
    notesInput.type = 'text';
    notesInput.className = 'address-notes-input';
    notesInput.placeholder = 'הערה לשליח (קומה, דירה, שם, טלפון, הוראות מסירה...) — לא חובה';
    notesInput.value = p.notes || '';
    notesInput.addEventListener('input', ()=>{ p.notes = notesInput.value; });
    mainCol.appendChild(notesInput);

    row.appendChild(mainCol);

    if (p.qty != null){
      const q = document.createElement('div');
      q.className = 'qty-big qty-row';
      q.innerHTML = `<div class="n">${p.qty}</div><div class="l">${escapeHtml(qtyUnit(p))}</div>`;
      row.appendChild(q);
    }

    const removeBtn = document.createElement('button');
    removeBtn.className = 'icon-btn';
    removeBtn.title = 'הסר';
    removeBtn.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>`;
    removeBtn.addEventListener('click', ()=>{
      state.pendingAddresses = state.pendingAddresses.filter(x=>x.id!==p.id);
      renderAddressRows();
    });
    row.appendChild(removeBtn);

    wrap.appendChild(row);
    attachAddressAutocomplete(input, (s)=>{
      // The person picked a suggestion Nominatim already matched — trust it
      // directly instead of searching the same text again at calculation time.
      p.lat = parseFloat(s.lat); p.lon = parseFloat(s.lon);
      p.resolvedLabel = s.display_name; p.geocodeStatus = 'ok'; p.candidates = [];
    });
    if (focusLastEmpty && !p.text) input.focus();
  });
  // how many bags of each amount to prepare — shown as soon as the file is loaded
  let pc = document.getElementById('pendingQtySummary');
  const pend = state.pendingAddresses.filter(x=> x.text && x.text.trim());
  pend.forEach(migrateQty);
  const html = qtySummaryHtml(pend, false);
  if (html){
    if (!pc){ pc = document.createElement('div'); pc.id = 'pendingQtySummary'; pc.className = 'qty-card qty-card-inline'; wrap.before(pc); }
    pc.innerHTML = html;
  } else if (pc){ pc.remove(); }
}
els('addEmptyRowBtn').addEventListener('click', ()=>{
  state.pendingAddresses.push({id:newId(), text:''});
  renderAddressRows(true);
});

function areaOptionsHtml(areas){
  return areas.map(a=>`<option value="${escapeHtml(a)}">${escapeHtml(a)}</option>`).join('');
}
function refreshAreaFilters(){
  const areas = [...new Set(state.customers.map(c=>c.area).filter(Boolean))];
  ['areaFilterBuilder','areaFilterCustomers'].forEach(id=>{
    const sel = els(id);
    const cur = sel.value;
    const firstOpt = sel.options[0];
    sel.innerHTML = '';
    sel.appendChild(firstOpt);
    sel.insertAdjacentHTML('beforeend', areaOptionsHtml(areas));
    sel.value = areas.includes(cur) ? cur : '';
  });
}

function renderCustomerPickList(){
  refreshAreaFilters();
  const filterArea = els('areaFilterBuilder').value;
  const list = els('customerPickList');
  const hint = els('noCustomersHintBuilder');
  const filtered = state.customers.filter(c=> !filterArea || c.area === filterArea);
  hint.style.display = state.customers.length ? 'none' : 'block';
  list.innerHTML = '';
  filtered.forEach(c=>{
    const row = document.createElement('div');
    row.className = 'cust-row';
    const alreadyIn = state.pendingAddresses.some(p=>p.customerId === c.id);
    row.innerHTML = `
      <input type="checkbox" ${alreadyIn?'checked':''} id="pick-${c.id}">
      <div class="cust-info">
        <div class="cust-name">${escapeHtml(c.name)}</div>
        <div class="cust-addr">${escapeHtml(c.addr)}</div>
        ${c.area ? `<span class="badge badge-muted cust-area">${escapeHtml(c.area)}</span>`:''}
      </div>`;
    row.querySelector('input').addEventListener('change', (e)=>{
      if (e.target.checked){
        if (!state.pendingAddresses.some(p=>p.customerId===c.id)){
          dropEmptyPendingRows();
          state.pendingAddresses.push({id:newId(), text:c.addr, customerId:c.id, name:c.name, area:c.area,
            windowStart:c.windowStart, windowEnd:c.windowEnd, lat:c.lat, lon:c.lon, geocodeStatus: (c.lat!=null?'ok':undefined)});
        }
      } else {
        state.pendingAddresses = state.pendingAddresses.filter(p=>p.customerId!==c.id);
      }
      renderAddressRows();
    });
    list.appendChild(row);
  });
}
els('areaFilterBuilder').addEventListener('change', renderCustomerPickList);

/* =========================================================================
   CALCULATE ROUTE — main pipeline
========================================================================= */
els('calcRouteBtn').addEventListener('click', startRouteCalculation);

async function startRouteCalculation(){
  state.currentSavedRouteId = null;
  const startText = els('startInput').value.trim();
  if (!startText){ toast('הכנס נקודת התחלה'); return; }
  if (!state.endSameAsStart && !els('endInput').value.trim()){ toast('הכנס נקודת סיום או סמן חזרה להתחלה'); return; }

  // drop empty/placeholder rows before checking — the builder always shows
  // at least one blank row ready for typing, which shouldn't count as an address
  state.pendingAddresses = state.pendingAddresses.filter(p=> (p.text||'').trim().length > 0);
  if (!state.pendingAddresses.length){ toast('הוסף לפחות כתובת משלוח אחת'); return; }

  state.endSameAsStart = els('endSameAsStart').checked;
  const globalCity = els('globalCityInput').value.trim() || null;
  const endText = els('endInput').value.trim();

  // If the person picked start/end from the autocomplete dropdown and hasn't
  // edited it since, trust that match directly instead of searching the same
  // text again (which is exactly what was failing before).
  const startAlreadyResolved = state.startResolved && state.startResolved.text === startText;
  const endAlreadyResolved = !state.endSameAsStart && state.endResolved && state.endResolved.text === endText;

  // Build the geocode queue: start, end(if needed), each pending address without lat/lon yet
  const queue = [];
  if (!startAlreadyResolved) queue.push({id:'__start__', query: startText});
  if (!state.endSameAsStart && !endAlreadyResolved) queue.push({id:'__end__', query: endText});
  state.pendingAddresses.forEach(p=>{
    if (p.lat == null) queue.push({id:p.id, query:p.text});
  });

  // Dedupe identical address text before geocoding — this is both faster
  // (fewer lookups) and correct for delivery lists that legitimately need
  // to visit the exact same address twice (e.g. two packages, same building).
  const normKey = (t)=> (t||'').trim().toLowerCase();
  const uniqueMap = new Map(); // normalized text -> {query, ids:[]}
  queue.forEach(it=>{
    const key = normKey(it.query);
    if (!uniqueMap.has(key)) uniqueMap.set(key, {query: it.query, ids: []});
    uniqueMap.get(key).ids.push(it.id);
  });
  const uniqueEntries = Array.from(uniqueMap.values());
  const uniqueItems = uniqueEntries.map((v,i)=>({id:'u'+i, query:v.query}));

  const btn = els('calcRouteBtn');
  const originalLabel = btn.textContent;
  btn.disabled = true;

  const geo = await geocodeQueue(uniqueItems, (done,total)=>{
    btn.innerHTML = `<span class="spinner"></span> מאמת כתובות (${done}/${total})`;
  }, globalCity);
  btn.disabled = false; btn.textContent = originalLabel;

  // map unique results back onto every original id that shared that text
  const results = {}, geoErrors = {};
  uniqueEntries.forEach((v, i)=>{
    const uid = 'u'+i;
    v.ids.forEach(origId=>{
      results[origId] = geo.results[uid];
      if (geo.errors[uid]) geoErrors[origId] = geo.errors[uid];
    });
  });

  // apply start/end
  if (startAlreadyResolved){
    state.start = { id:'__start__', text:startText, lat:state.startResolved.lat, lon:state.startResolved.lon,
      resolvedLabel:state.startResolved.label, geocodeStatus:'ok', candidates:[] };
  } else {
    applyGeocodeResult('__start__', results['__start__'], startText, 'start', geoErrors['__start__']);
  }
  if (!state.endSameAsStart){
    if (endAlreadyResolved){
      state.end = { id:'__end__', text:endText, lat:state.endResolved.lat, lon:state.endResolved.lon,
        resolvedLabel:state.endResolved.label, geocodeStatus:'ok', candidates:[] };
    } else {
      applyGeocodeResult('__end__', results['__end__'], endText, 'end', geoErrors['__end__']);
    }
  }

  // build working stop list
  state.stops = state.pendingAddresses.map(p=>{
    if (p.lat != null){
      return { id:p.id, raw:p.text, name:p.name||null, area:p.area||null, notes:p.notes||null, qty:p.qty ?? null, qtyLabel:p.qtyLabel||null, kind:p.kind||null, tehilim:!!p.tehilim, parts:p.parts||null, zone:p.zone||null, lat:p.lat, lon:p.lon,
        geocodeStatus:'ok', candidates:[], windowStart:p.windowStart||null, windowEnd:p.windowEnd||null,
        deliveryStatus:'ממתין' };
    }
    const r = results[p.id] || [];
    const errMsg = geoErrors[p.id];
    const base = { id:p.id, raw:p.text, name:p.name||null, area:p.area||null, notes:p.notes||null, qty:p.qty ?? null, qtyLabel:p.qtyLabel||null, kind:p.kind||null, tehilim:!!p.tehilim, parts:p.parts||null, zone:p.zone||null, windowStart:p.windowStart||null,
      windowEnd:p.windowEnd||null, deliveryStatus:'ממתין', candidates:r, errorMsg: errMsg||null };
    if (errMsg){
      return {...base, geocodeStatus:'error'};
    } else if (r.length === 1 && r[0].precise !== false){
      return {...base, lat:parseFloat(r[0].lat), lon:parseFloat(r[0].lon), geocodeStatus:'ok', resolvedLabel:r[0].display_name, zone: p.zone || r[0].area || null};
    } else if (r.length >= 1 && r[0].precise === false){
      // Google isn't sure — show its options and let the driver choose / pin it
      return {...base, lat:parseFloat(r[0].lat), lon:parseFloat(r[0].lon), geocodeStatus:'ambiguous', unsure:true};
    } else if (r.length > 1){
      return {...base, geocodeStatus:'ambiguous'};
    } else {
      return {...base, geocodeStatus:'notfound'};
    }
  });

  renderGeoReview();
  switchView('georeview');
}

function applyGeocodeResult(tag, result, originalText, which, errMsg){
  const list = result || [];
  let lat, lon, label, status;
  if (errMsg){ status = 'error'; }
  else if (list.length === 1){ lat=parseFloat(list[0].lat); lon=parseFloat(list[0].lon); label=list[0].display_name; status='ok'; }
  else if (list.length > 1){ lat=parseFloat(list[0].lat); lon=parseFloat(list[0].lon); label=list[0].display_name; status='ambiguous'; }
  else { status='notfound'; }
  const point = { id:tag, text:originalText, lat, lon, resolvedLabel:label, geocodeStatus:status, candidates:list, errorMsg: errMsg||null };
  if (which === 'start') state.start = point; else state.end = point;
}

/* ---- geocode review screen ---- */
function renderGeoReview(){
  const container = els('geoRowsContainer');
  container.innerHTML = '';

  const rows = [];
  rows.push({label:'נקודת התחלה', point: state.start, kind:'start'});
  if (!state.endSameAsStart) rows.push({label:'נקודת סיום', point: state.end, kind:'end'});
  state.stops.forEach(s=> rows.push({label:null, point: s, kind:'stop'}));

  let badCount = rows.filter(r=> r.point.geocodeStatus !== 'ok').length;
  els('geoStatusLine').textContent = badCount === 0
    ? `כל ${rows.length} הכתובות אומתו בהצלחה.`
    : `${badCount} כתובות דורשות את תשומת ליבך מתוך ${rows.length}.`;

  rows.forEach(r=>{
    const p = r.point;
    const row = document.createElement('div');
    row.className = 'geo-row';
    const dotClass = p.geocodeStatus === 'ok' ? 'ok' : (p.geocodeStatus === 'ambiguous' ? 'warn' : 'bad');
    let inner = `<div class="geo-status-dot ${dotClass}"></div><div class="geo-main">`;
    inner += `<div class="geo-input-text">${r.label ? escapeHtml(r.label)+': ' : ''}${escapeHtml(p.text || p.raw)}</div>`;
    if (p.geocodeStatus === 'ok'){
      inner += `<div class="geo-resolved">${escapeHtml(p.resolvedLabel || 'מיקום מאומת')}</div>`;
    } else if (p.geocodeStatus === 'ambiguous'){
      inner += p.unsure
        ? `<div class="geo-error">⚠ Google לא מצא את הבניין המדויק. בחר מההצעות רק אם היא נכונה בדיוק — אחרת סמן על המפה (פעם אחת, והאפליקציה תזכור לתמיד):</div>`
        : `<div class="geo-error">נמצאו כמה מיקומים אפשריים — בחר את הנכון, או תקן את הכתובת אם אף אחת לא מתאימה:</div>`;
      inner += `<div class="geo-suggestions">`;
      (p.candidates||[]).forEach((c,i)=>{
        inner += `<button class="geo-suggestion-btn" data-pid="${p.id}" data-idx="${i}">${escapeHtml(c.display_name)}</button>`;
      });
      inner += `</div>`;
      inner += `<div class="geo-manual-fix">
        <input type="text" placeholder="אף אחת לא נכונה? נסח מחדש כאן" data-retry="${p.id}">
        <button class="btn btn-secondary" data-retrybtn="${p.id}">חפש שוב</button>
      </div>`;
      inner += `<button class="btn btn-ghost" data-pickmap="${p.id}" style="margin-top:6px">או בחר את המיקום המדויק ידנית על המפה</button>`;
    } else if (p.geocodeStatus === 'error'){
      inner += `<div class="geo-error">שגיאה בפנייה לשירות המיקומים (${escapeHtml(p.errorMsg||'')}) — זו לא בעיה בכתובת עצמה. נסה שוב:</div>`;
      inner += `<div class="geo-manual-fix">
        <button class="btn btn-secondary" data-retrybtn="${p.id}" style="flex:1">נסה שוב</button>
      </div>`;
    } else {
      inner += `<div class="geo-error">הכתובת לא נמצאה. נסה לתקן את הטקסט, או בחר את המיקום ידנית על המפה (שימושי כשמספר הבית חסר במאגר המפות).</div>`;
      inner += `<div class="geo-manual-fix">
        <input type="text" placeholder="נסח מחדש את הכתובת" data-retry="${p.id}">
        <button class="btn btn-secondary" data-retrybtn="${p.id}">נסה שוב</button>
      </div>`;
      inner += `<button class="btn btn-ghost" data-pickmap="${p.id}" style="margin-top:6px">בחר מיקום ידנית על המפה</button>`;
    }
    inner += `</div>`;
    row.innerHTML = inner;
    container.appendChild(row);
  });

  const unsureN = state.stops.filter(x=> x.geocodeStatus==='ambiguous' && x.unsure && x.lat != null).length;
  if (unsureN){
    const b = document.createElement('button');
    b.className = 'btn btn-secondary btn-block'; b.style.marginTop = '12px';
    b.textContent = `המשך בינתיים עם המיקום המשוער של ${unsureN} הכתובות הלא בטוחות (יסומנו ⚠ במסלול, ואפשר לתקן אחר כך)`;
    b.addEventListener('click', ()=>{
      state.stops.forEach(x=>{ if (x.geocodeStatus==='ambiguous' && x.unsure && x.lat != null){ x.geocodeStatus = 'ok'; x.approx = true; x.resolvedLabel = (x.candidates && x.candidates[0] && x.candidates[0].display_name) || x.raw; } });
      renderGeoReview();
    });
    container.appendChild(b);
  }
  container.querySelectorAll('[data-pickmap]').forEach(btn=>{
    btn.addEventListener('click', ()=> openManualPinPicker(btn.dataset.pickmap));
  });
  container.querySelectorAll('.geo-suggestion-btn').forEach(btn=>{
    btn.addEventListener('click', ()=>{
      const pid = btn.dataset.pid, idx = parseInt(btn.dataset.idx);
      applyCandidateChoice(pid, idx);
      renderGeoReview();
    });
  });
  container.querySelectorAll('[data-retrybtn]').forEach(btn=>{
    btn.addEventListener('click', async ()=>{
      const pid = btn.dataset.retrybtn;
      const input = container.querySelector(`[data-retry="${pid}"]`);
      const p = findPointById(pid);
      const q = input ? input.value.trim() : (p.text || p.raw);
      if (input && !q){ toast('הכנס נוסח כתובת חדש'); return; }
      btn.disabled = true; btn.innerHTML = '<span class="spinner"></span>';
      try {
        const r = await geocodeOne(q, els('globalCityInput').value.trim() || null);
        applyRetryResult(pid, q, r, null);
      } catch(e){
        applyRetryResult(pid, q, [], e.detail || e.message || 'שגיאה לא ידועה');
      }
      renderGeoReview();
    });
  });
}

function findPointById(id){
  if (id === '__start__') return state.start;
  if (id === '__end__') return state.end;
  return state.stops.find(s=>s.id===id);
}
function applyCandidateChoice(id, idx){
  const p = findPointById(id);
  const c = p.candidates[idx];
  p.lat = parseFloat(c.lat); p.lon = parseFloat(c.lon); p.resolvedLabel = c.display_name; p.geocodeStatus = 'ok'; p.unsure = false; p.approx = false;
  if (c.area) p.zone = c.area;
  savePinFix(p.raw || p.text, els('globalCityInput') ? els('globalCityInput').value.trim() : '', p.lat, p.lon, c.display_name);
}
// "בחר על המפה" in the address review screen
function openManualPinPicker(id){
  const p = findPointById(id); if (!p) return;
  openPinFixer({ title: p.raw || p.text, lat: p.lat, lon: p.lon, candidates: p.candidates || [],
    onSave: (lat, lon)=>{
      p.lat = lat; p.lon = lon; p.geocodeStatus = 'ok'; p.unsure = false; p.approx = false;
      p.resolvedLabel = (p.raw || p.text) + ' 📍 (סומן ידנית)';
      savePinFix(p.raw || p.text, els('globalCityInput') ? els('globalCityInput').value.trim() : '', lat, lon, p.resolvedLabel);
      renderGeoReview();
    } });
}
// Map dialog: drag the pin / tap the map / "I'm standing here" → exact spot
function openPinFixer({ title, lat, lon, candidates, onSave }){
  const old = document.getElementById('pinFixOverlay'); if (old) old.remove();
  const ov = document.createElement('div');
  ov.id = 'pinFixOverlay';
  ov.style.cssText = 'position:fixed;top:0;right:0;bottom:0;left:0;z-index:400;background:rgba(0,0,0,.6);display:flex;align-items:center;justify-content:center;padding:10px;';
  const cands = (candidates || []).filter(c=> c && c.lat != null).slice(0,5);
  ov.innerHTML = `
    <div class="card pinfix-card">
      <h2>📍 סימון המיקום המדויק</h2>
      <p class="pinfix-title">${escapeHtml(title || '')}</p>
      <p class="hint">גרור את הסיכה או לחץ על המפה בדיוק על הבניין. האפליקציה תזכור את המיקום הזה לכל המסלולים הבאים.</p>
      <div id="pinFixMap" class="pinfix-map"></div>
      ${cands.length ? `<div class="pinfix-cands">${cands.map((c,i)=>`<button class="btn btn-secondary" data-cand="${i}">${escapeHtml(c.display_name)}</button>`).join('')}</div>` : ''}
      <div class="row" style="gap:8px;margin-top:10px;flex-wrap:wrap">
        <button class="btn btn-secondary" id="pinFixHere" style="flex:1 1 100%">🧍 אני עומד ליד הבניין — קח את המיקום שלי</button>
        <button class="btn btn-primary" id="pinFixSave" style="flex:2">שמור מיקום</button>
        <button class="btn btn-ghost" id="pinFixCancel" style="flex:1">ביטול</button>
      </div>
    </div>`;
  document.body.appendChild(ov);
  let cur = { lat: lat != null && !isNaN(lat) ? +lat : 31.75, lon: lon != null && !isNaN(lon) ? +lon : 35.0 };
  let map = null, marker = null;
  try {
    map = L.map('pinFixMap', { zoomControl:true }).setView([cur.lat, cur.lon], lat != null ? 18 : 13);
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {maxZoom:19}).addTo(map);
    marker = L.marker([cur.lat, cur.lon], { draggable:true }).addTo(map);
    marker.on('dragend', ()=>{ const ll = marker.getLatLng(); cur = { lat: ll.lat, lon: ll.lng }; });
    map.on('click', (e)=>{ cur = { lat: e.latlng.lat, lon: e.latlng.lng }; marker.setLatLng(e.latlng); });
    setTimeout(()=> map.invalidateSize(), 200);
  } catch(e){ els('pinFixMap').innerHTML = '<p class="hint" style="padding:20px">המפה לא נטענה — אפשר להשתמש בכפתור "אני עומד ליד הבניין"</p>'; }
  const move = (la, lo)=>{ cur = { lat: la, lon: lo }; if (marker){ marker.setLatLng([la, lo]); map.setView([la, lo], 18); } };
  ov.querySelectorAll('[data-cand]').forEach(b=> b.addEventListener('click', ()=>{ const c = cands[+b.dataset.cand]; move(parseFloat(c.lat), parseFloat(c.lon)); }));
  ov.querySelector('#pinFixHere').addEventListener('click', ()=>{
    if (!('geolocation' in navigator)){ toast('אין מיקום במכשיר הזה'); return; }
    toast('מאתר מיקום…');
    navigator.geolocation.getCurrentPosition(pos=> move(pos.coords.latitude, pos.coords.longitude),
      err=> toast('לא הצלחתי לקבל מיקום (קוד ' + (err && err.code) + ')'), { enableHighAccuracy:true, timeout:15000, maximumAge:0 });
  });
  const close = ()=>{ try { if (map) map.remove(); } catch(e){} ov.remove(); };
  ov.querySelector('#pinFixCancel').addEventListener('click', close);
  ov.querySelector('#pinFixSave').addEventListener('click', ()=>{ const c = cur; close(); onSave(c.lat, c.lon); });
}
// Fix the pin of a stop that's already in the route
function fixStopPin(idx){
  const s = state.stops[idx]; if (!s) return;
  openPinFixer({ title: `${idx+1}. ${s.raw}`, lat: s.lat, lon: s.lon, candidates: s.candidates || [],
    onSave: async (lat, lon)=>{
      s.lat = lat; s.lon = lon; s.approx = false; s.unsure = false; s.pinSuspect = false; s.geocodeStatus = 'ok';
      s.resolvedLabel = s.raw + ' 📍 (סומן ידנית)';
      savePinFix(s.raw, els('globalCityInput') ? els('globalCityInput').value.trim() : '', lat, lon, s.resolvedLabel);
      try { if (!state.offline && navigator.onLine !== false) await recomputeRouteGeometry(); } catch(e){}
      await persistTodayRoute(); await syncOpenSavedRoute(); renderResult();
      if (document.getElementById('drivingOverlay')) renderDrivingScreen();
      toast('המיקום נשמר ✓ — ייזכר גם בפעם הבאה');
    } });
}
function applyRetryResult(id, newText, result, errMsg){
  const p = findPointById(id);
  if (id==='__start__'||id==='__end__') p.text = newText; else p.raw = newText;
  p.candidates = result || [];
  p.errorMsg = errMsg || null;
  if (errMsg){
    p.geocodeStatus = 'error';
  } else if (result && result.length === 1 && result[0].precise !== false){
    p.lat = parseFloat(result[0].lat); p.lon = parseFloat(result[0].lon);
    p.resolvedLabel = result[0].display_name; p.geocodeStatus = 'ok'; if (result[0].area) p.zone = result[0].area;
  } else if (result && result.length && result[0].precise === false){
    p.lat = parseFloat(result[0].lat); p.lon = parseFloat(result[0].lon); p.unsure = true; p.geocodeStatus = 'ambiguous';
  } else if (result && result.length > 1){
    p.geocodeStatus = 'ambiguous';
  } else {
    p.geocodeStatus = 'notfound';
  }
}

els('proceedToRouteBtn').addEventListener('click', async ()=>{
  const unresolved = [state.start, ...(state.endSameAsStart?[]:[state.end]), ...state.stops].filter(p=>p.geocodeStatus!=='ok');
  if (unresolved.length){ toast(`יש עוד ${unresolved.length} כתובות לא מאומתות`); return; }
  await computeOptimalRoute();
});

/* =========================================================================
   ROUTE OPTIMIZATION — OSRM table (matrix, via our server proxy) + local
   nearest-neighbor + 2-opt. Avoids brute-force permutations; scales to
   dozens/hundreds of stops.
========================================================================= */
async function fetchDurationMatrix(points){
  // points: array of {lat, lon}. Returns {durations:[[..]], distances:[[..]]}
  // Capped at 25s: with very large address lists the free routing service can
  // sit there "thinking" instead of failing outright — a timeout makes that
  // look the same as a failure so the straight-line fallback still kicks in
  // instead of leaving the person staring at a spinner indefinitely.
  const data = await api('/api/table', {method:'POST', body:{points}, timeoutMs: 25000});
  if (data.code !== 'Ok') throw new Error('table-error:'+data.code);
  return data;
}

function buildCostMatrix(matrix, pref){
  // Turns the raw OSRM table (durations + distances) into the single 2D cost
  // matrix the optimizer should minimize, based on the chosen preference.
  if (pref === 'shortest') return matrix.distances;
  if (pref === 'balanced'){
    const n = matrix.durations.length;
    let maxDur = 0, maxDist = 0;
    for (let i=0;i<n;i++) for (let j=0;j<n;j++){
      if (matrix.durations[i][j] > maxDur) maxDur = matrix.durations[i][j];
      if (matrix.distances[i][j] > maxDist) maxDist = matrix.distances[i][j];
    }
    maxDur = maxDur || 1; maxDist = maxDist || 1;
    const blended = [];
    for (let i=0;i<n;i++){
      blended.push([]);
      for (let j=0;j<n;j++){
        const d = matrix.durations[i][j], s = matrix.distances[i][j];
        blended[i][j] = (d==null || s==null) ? null : (d/maxDur*0.5 + s/maxDist*0.5);
      }
    }
    return blended;
  }
  return matrix.durations; // 'fastest' (also the default)
}

function buildInitialOrder(n, costMatrix, startIdx, endIdx){
  // Nearest-neighbor construction from startIdx, visiting all "stop" indices,
  // finishing at endIdx.
  const stopIndices = [];
  for (let i=0;i<n;i++) if (i!==startIdx && i!==endIdx) stopIndices.push(i);
  const order = [];
  let current = startIdx;
  const remaining = new Set(stopIndices);
  while (remaining.size){
    let best=null, bestCost=Infinity;
    for (const idx of remaining){
      const c = costMatrix[current][idx];
      if (c!=null && c < bestCost){ bestCost=c; best=idx; }
    }
    if (best==null) { best = remaining.values().next().value; }
    order.push(best);
    remaining.delete(best);
    current = best;
  }
  return order; // does not include start/end
}

function pathCost(costMatrix, startIdx, order, endIdx){
  let total = 0;
  let prev = startIdx;
  for (const idx of order){ total += costMatrix[prev][idx]; prev = idx; }
  total += costMatrix[prev][endIdx];
  return total;
}

function twoOptImprove(costMatrix, startIdx, order, endIdx, maxIterations){
  let improved = true;
  let iterations = 0;
  let best = order.slice();
  let bestCost = pathCost(costMatrix, startIdx, best, endIdx);
  while (improved && iterations < maxIterations){
    improved = false;
    for (let i=0;i<best.length-1 && !improved;i++){
      for (let j=i+1;j<best.length;j++){
        const candidate = best.slice(0,i).concat(best.slice(i,j+1).reverse(), best.slice(j+1));
        const cost = pathCost(costMatrix, startIdx, candidate, endIdx);
        iterations++;
        if (cost < bestCost - 0.01){
          best = candidate; bestCost = cost; improved = true; break;
        }
        if (iterations >= maxIterations) break;
      }
    }
  }
  return best;
}

function buildHaversineMatrix(points){
  // Straight-line distance matrix, computed entirely in the browser — no
  // network call, works for any number of points. Used only as a fallback
  // when the real road-network service (OSRM) fails or times out, which
  // tends to happen with very large stop lists. Distance-only (no duration),
  // so the resulting order is an estimate, not as good as the real thing,
  // but far better than showing nothing.
  const n = points.length;
  const distances = Array.from({length:n}, ()=> new Array(n).fill(0));
  for (let i=0;i<n;i++){
    for (let j=0;j<n;j++){
      if (i===j) continue;
      distances[i][j] = haversineMeters(points[i].lat, points[i].lon, points[j].lat, points[j].lon);
    }
  }
  return { code:'Ok', distances, durations: distances }; // no real duration data — treat distance as the cost either way
}

/* ---------- street & side ordering ----------
   The optimizer works on drive times, and crossing a street costs it almost
   nothing — so it can zig-zag (14 → 9 → 8). Drivers work a street the way it
   is numbered: one side in order (8 → 14), then the other side (9 …), and
   don't come back to the same street later. This pass keeps every street
   cluster together and orders it side by side, picking the side and the
   direction that fit best between the stop before and the stop after. */
// Streets with a divider (can't cross from side to side) — the driver marks
// them once; הרצוג is there from the start.
function streetNameKey(t){ return String(t||'').replace(/["'׳״`]/g,'').replace(/^(?:שדרות|שד|רחוב|רח)\s+/,'').replace(/\s+/g,' ').trim(); }
function dividedList(){ const l = state.settings && state.settings.dividedStreets; return Array.isArray(l) ? l : ['הרצוג']; }
function isDividedStreet(raw){ const k = streetNameKey(addrParts(raw).street); return !!k && dividedList().some(d=> streetNameKey(d) === k); }
function toggleDividedStreet(name){
  const k = streetNameKey(name); if (!k) return;
  let l = dividedList().slice();
  if (l.some(d=> streetNameKey(d) === k)) l = l.filter(d=> streetNameKey(d) !== k); else l.push(k);
  state.settings.dividedStreets = l; persistKey('settings', state.settings);
}
// nearest-neighbour + 2-opt on straight-line distance, fixed entry/exit
function solvePathGeo(pts, entry, exit){
  if (pts.length <= 2) return pts.slice();
  const n = pts.length, all = [entry, ...pts, exit];
  const S = all.map(a=> all.map(b=> (a && b && a.lat!=null && b.lat!=null) ? haversineMeters(a.lat, a.lon, b.lat, b.lon) : 0));
  const idx = solvePath(S, [...Array(n).keys()].map(i=> i+1), 0, n+1);
  return idx.map(i=> all[i]);
}
// "גרוסמן" / "הרב ישראל גרוסמן", "בן קיסמא" / "רבי יוסי בן קיסמא" → one name
function streetCanon(raws){
  const words = t=> String(t||'').replace(/["'׳״`]/g,'').replace(/^(?:שדרות|שד|רחוב|רח)\s+/,'').split(/\s+/).filter(w=> w.length > 1);
  const all = [...new Set(raws.map(r=> addrParts(r).street).filter(Boolean))];
  return new Map(all.map(n=>{
    const w = words(n);
    const longer = all.filter(m=> m !== n && words(m).length > w.length && w.length && w.every(x=> words(m).includes(x)))
      .sort((a,b)=> words(b).length - words(a).length)[0];
    return [n, longer || n];
  }));
}
// Merge the two sides of a street (each already in number order) into one
// walk: switching sides costs an extra 80 m, so it only happens where the
// building across is really near (8 → 9 only if 9 is right there).
function mergeSides(E, O, entry, exit){
  if (!E.length) return O.slice(); if (!O.length) return E.slice();
  const CROSS = 80;
  const d = (a,b)=> (a && b && a.lat!=null && b.lat!=null) ? haversineMeters(a.lat, a.lon, b.lat, b.lon) : 0;
  const nE = E.length, nO = O.length;
  // dp[i][j][s]: took i evens and j odds, last from side s (0 even / 1 odd)
  const dp = [...Array(nE+1)].map(()=> [...Array(nO+1)].map(()=> [Infinity, Infinity]));
  const from = [...Array(nE+1)].map(()=> [...Array(nO+1)].map(()=> [null, null]));
  dp[1][0][0] = d(entry, E[0]); dp[0][1][1] = d(entry, O[0]);
  for (let i=0;i<=nE;i++) for (let j=0;j<=nO;j++) for (let sd=0; sd<2; sd++){
    const v = dp[i][j][sd]; if (v === Infinity) continue;
    const last = sd === 0 ? E[i-1] : O[j-1];
    if (i < nE){ const c = v + d(last, E[i]) + (sd === 1 ? CROSS : 0); if (c < dp[i+1][j][0]){ dp[i+1][j][0] = c; from[i+1][j][0] = sd; } }
    if (j < nO){ const c = v + d(last, O[j]) + (sd === 0 ? CROSS : 0); if (c < dp[i][j+1][1]){ dp[i][j+1][1] = c; from[i][j+1][1] = sd; } }
  }
  let sd = (dp[nE][nO][0] + d(E[nE-1], exit) <= dp[nE][nO][1] + d(O[nO-1], exit)) ? 0 : 1;
  const out = []; let i = nE, j = nO;
  while (i > 0 || j > 0){
    const prev = from[i][j][sd];
    if (sd === 0){ out.push(E[i-1]); i--; } else { out.push(O[j-1]); j--; }
    if (prev == null) break; sd = prev;
  }
  return out.reverse();
}
function arrangeByStreetSides(stops, startPt, endPt, costFn){
  if (!stops || stops.length < 2) return stops;
  // "גרוסמן" and "הרב ישראל גרוסמן" are the same street
  // (also typos: "אדלשטין" = "אדלשטיין") — one name per street
  const allStreets = [...new Set(stops.map(s=> addrParts(s.raw).street).filter(Boolean))].sort((a,b)=> b.length - a.length);
  const sw = n=> streetWords(n + ' 1');
  const sameName = (a,b)=>{ const A = sw(a), B = sw(b); if (!A.length || !B.length) return false;
    const la = A[A.length-1], lb = B[B.length-1];
    return (la === lb || (la.length >= 4 && lb.length >= 4 && wordLev(la, lb) <= 1)) && (wordsInside(A, B) || wordsInside(B, A)); };
  const canon = new Map();
  allStreets.forEach(n=>{ const rep = [...new Set(canon.values())].find(m=> sameName(n, m)); canon.set(n, rep || n); });
  const info = stops.map(s=>{ const a0 = addrParts(s.raw); const a = { ...a0, street: a0.street ? canon.get(a0.street) || a0.street : a0.street }; const n = a.house ? parseInt(a.house, 10) : NaN;
    return { s, key: a.street ? a.street.replace(/\s/g,'') : null, num: n }; });
  // clusters: same street and close together (a long street in two neighborhoods stays apart)
  const clusterOf = new Map(); let cid = 0; const suspectCl = new Set();
  const byStreet = new Map();
  info.forEach((x,i)=>{ if (x.key && !isNaN(x.num) && x.s.lat != null){ if (!byStreet.has(x.key)) byStreet.set(x.key, []); byStreet.get(x.key).push(i); } });
  byStreet.forEach(list=>{
    if (list.length < 2) return;
    const seen = new Set();
    list.forEach(i=>{
      if (seen.has(i)) return;
      const comp = [i]; seen.add(i);
      for (let k=0;k<comp.length;k++){
        list.forEach(j=>{ if (seen.has(j)) return;
          const d = haversineMeters(stops[comp[k]].lat, stops[comp[k]].lon, stops[j].lat, stops[j].lon);
          // near on the map — or the same street with close building numbers (11 / 13 / 19):
          // then they ARE neighbours even if one map pin is off
          if (d < 450 || (d < 3000 && Math.abs(info[comp[k]].num - info[j].num) <= 12)){ seen.add(j); comp.push(j); } });
      }
      if (comp.length > 1){
        cid++; comp.forEach(j=> clusterOf.set(j, cid));
        // a pin far from the rest of its street is probably wrong — flag it
        if (comp.length >= 2){
          const med = k=> comp.map(j=> stops[j][k]).sort((a,b)=> a-b)[comp.length >> 1];
          const c = { lat: med('lat'), lon: med('lon') };
          comp.forEach(j=>{ const far = haversineMeters(stops[j].lat, stops[j].lon, c.lat, c.lon) > 350 && comp.length >= 3;
            if (far){ stops[j].pinSuspect = true; suspectCl.add(cid); } else if (stops[j].pinSuspect) delete stops[j].pinSuspect; });
        }
      }
    });
  });
  if (!clusterOf.size) return stops;
  const hav = (a,b)=> (a && b && a.lat!=null && b.lat!=null) ? haversineMeters(a.lat, a.lon, b.lat, b.lon) : 0;
  const dist = costFn || hav;   // real driving cost when we have it
  const pathCost = (seq, entry, exit)=>{ let c = dist(entry, seq[0]); for (let k=1;k<seq.length;k++) c += dist(seq[k-1], seq[k]); return c + dist(seq[seq.length-1], exit); };
  const infoOf = new Map(info.map(x=> [x.s, x]));
  const cl = new Map(); clusterOf.forEach((c,i)=> cl.set(stops[i], c));
  // Group one street cluster at its first appearance, arranged the best way.
  const arrange = (cur, c)=>{
    const out = []; let placed = false;
    for (let i=0;i<cur.length;i++){
      const st = cur[i];
      if (cl.get(st) !== c){ out.push(st); continue; }
      if (placed) continue;
      placed = true;
      const members = cur.filter(x=> cl.get(x) === c);
      const entry = out.length ? out[out.length-1] : startPt;
      let exit = endPt;
      for (let j=i+1;j<cur.length;j++){ if (cl.get(cur[j]) !== c){ exit = cur[j]; break; } }
      const num = x=> infoOf.get(x).num;
      const sorted = (arr, asc)=> arr.slice().sort((a,b)=> asc ? num(a) - num(b) : num(b) - num(a));
      let best = null;
      // about equal? → end the street close to where you leave it: drive to the far
      // end first (19) and deliver on the way back (13, 11)
      const tryOrder = (seq)=>{ const cost = pathCost(seq, entry, exit);
        if (!best || cost < best.cost * 0.97 - 1e-6) { best = { seq, cost }; return; }
        if (cost <= best.cost * 1.03 && hav(seq[seq.length-1], exit) < hav(best.seq[best.seq.length-1], exit) - 5) best = { seq, cost }; };
      if (isDividedStreet(members[0].raw)){
        // a road with a divider: you can't cross — do one side all the way,
        // turn around, and come back along the other side (opposite direction)
        const even = members.filter(x=> num(x) % 2 === 0), odd = members.filter(x=> num(x) % 2 === 1);
        const sides = [even, odd].filter(a=> a.length);
        if (sides.length === 1) [true,false].forEach(d=> tryOrder(sorted(sides[0], d)));
        else [[even,odd],[odd,even]].forEach(([s1,s2])=> [true,false].forEach(d=> tryOrder(sorted(s1,d).concat(sorted(s2,!d)))));
      } else {
        // a regular street: each SIDE in building-number order (evens 8,10,12…
        // odds 7,9,11…). Crossing to the other side only where the building
        // across is really close — otherwise one side, then the other.
        const even = members.filter(x=> num(x) % 2 === 0), odd = members.filter(x=> num(x) % 2 === 1);
        [true,false].forEach(dE=> [true,false].forEach(dO=>{
          const seq = mergeSides(sorted(even, dE), sorted(odd, dO), entry, exit);
          tryOrder(seq);
        }));
      }
      best.seq.forEach(x=> out.push(x));
    }
    return out;
  };
  // Keep a street together unless popping into a nearby street in the
  // middle saves a real amount. A street with a divider is always done side
  // by side.
  let cur = stops.slice();
  const total = seq=> pathCost(seq, startPt, endPt);
  const ids = [...new Set(cur.map(x=> cl.get(x)).filter(Boolean))];
  for (const c of ids){
    const cand = arrange(cur, c);
    const divided = isDividedStreet(cur.find(x=> cl.get(x) === c).raw);
    // another street in the middle only when it saves a real amount (5%+ of the whole route)
    if (divided || suspectCl.has(c) || total(cand) <= total(cur) * 1.05 + 1e-6){ cur = cand; continue; }
    // the street stays split — but its own buildings still go in number order
    // (7, 8, 9 … in whatever slots the street has), in the better direction
    // (each side keeps its own number order, in its own slots)
    const num = x=> infoOf.get(x).num;
    let bestSeq = null, bestCost = Infinity;
    [true,false].forEach(dE=> [true,false].forEach(dO=>{
      const seq = cur.slice();
      [[0,dE],[1,dO]].forEach(([par, asc])=>{
        const slots = cur.map((x,i)=> cl.get(x) === c && num(x) % 2 === par ? i : -1).filter(i=> i >= 0);
        const ord = slots.map(i=> cur[i]).sort((a,b)=> asc ? num(a) - num(b) : num(b) - num(a));
        slots.forEach((pos,k)=> seq[pos] = ord[k]);
      });
      const t = total(seq); if (t < bestCost){ bestCost = t; bestSeq = seq; }
    }));
    cur = bestSeq;
  }
  return cur;
}

/* ---------- route optimizer: neighborhoods first ----------
   1. Split the stops into areas — the neighborhood name Google gives
      (e.g. רמה ד), or, when there is none, tight groups of nearby stops.
   2. Choose the order of the areas: from the start point, through every
      area once, ending as close as possible to the return point.
   3. Inside each area: the best path from where you come in to the next
      area (or home), improved with 2-opt + Or-opt until nothing gets better.
   So a neighborhood is finished before moving on, and the last stops are
   the ones nearest home. */
function symCost(C){
  const n = C.length, S = Array.from({length:n}, ()=> new Array(n).fill(0));
  let big = 0;
  for (let i=0;i<n;i++) for (let j=0;j<n;j++){ const v = C[i][j]; if (v != null && v > big) big = v; }
  big = big * 3 + 1;
  for (let i=0;i<n;i++) for (let j=0;j<n;j++){
    const a = C[i][j], b = C[j][i];
    S[i][j] = i===j ? 0 : ((a==null ? big : a) + (b==null ? big : b)) / 2;
  }
  return S;
}
// best path from `from` through all `nodes` to `to` (from/to fixed, may be null)
function solvePath(S, nodes, from, to){
  if (nodes.length <= 1) return nodes.slice();
  // nearest neighbour start
  const left = new Set(nodes); const seq = []; let cur = from;
  while (left.size){
    let best = null, bc = Infinity;
    left.forEach(x=>{ const c = cur == null ? 0 : S[cur][x]; if (c < bc){ bc = c; best = x; } });
    seq.push(best); left.delete(best); cur = best;
  }
  const P = [from, ...seq, to];
  const d = (a,b)=> (a == null || b == null) ? 0 : S[a][b];
  let improved = true, guard = 0;
  while (improved && guard++ < 200){
    improved = false;
    // 2-opt: reverse P[i..j]
    for (let i=1;i<P.length-2;i++){
      for (let j=i+1;j<P.length-1;j++){
        const delta = d(P[i-1],P[j]) + d(P[i],P[j+1]) - d(P[i-1],P[i]) - d(P[j],P[j+1]);
        if (delta < -1e-6){ const rev = P.slice(i, j+1).reverse(); P.splice(i, rev.length, ...rev); improved = true; }
      }
    }
    // Or-opt: move a run of 1–3 stops elsewhere (also reversed)
    for (let k=1;k<=3;k++){
      for (let i=1;i+k-1<P.length-1;i++){
        const a = P[i-1], b = P[i], c = P[i+k-1], e = P[i+k];
        const removeGain = d(a,b) + d(c,e) - d(a,e);
        for (let p=0;p<P.length-1;p++){
          if (p >= i-1 && p <= i+k-1) continue;
          const x = P[p], y = P[p+1];
          const add1 = d(x,b) + d(c,y) - d(x,y), add2 = d(x,c) + d(b,y) - d(x,y);
          if (add1 - removeGain < -1e-6 || add2 - removeGain < -1e-6){
            const seg = P.splice(i, k);
            if (add2 < add1) seg.reverse();
            const at = p < i ? p+1 : p+1-k;
            P.splice(at, 0, ...seg);
            improved = true; break;
          }
        }
      }
    }
  }
  return P.slice(1, -1);
}
// main neighborhood: "רמה ד' 2" / "רמה ד 4" / "רמה ג1" → "רמה ד" / "רמה ג"
function mainZoneName(z){ return String(z||'').replace(/["'׳״]/g,'').replace(/(רמה\s*[א-ת])\s*\d+.*$/,'$1').replace(/\s+\d+$/,'').replace(/\s+/g,' ').trim(); }
function optimizeByZones(C, startIdx, endIdx, points){
  const S = symCost(C);
  const stopIdx = []; for (let i=0;i<points.length;i++) if (i !== startIdx && i !== endIdx) stopIdx.push(i);
  const st = i=> state.stops[i-1];
  // 1) areas
  const zoneOf = new Map();
  const mainZone = mainZoneName;
  stopIdx.forEach(i=>{ const z = st(i) && st(i).zone; if (z) zoneOf.set(i, 'n:' + mainZone(z)); });
  // tidy the names from the file: "יפה נןף"≈"יפה נוף", "רמה ב בעלזא"≈"רמה ב", "קריה החרדית"≈"קריה"
  {
    const P = i=> points[i];
    const centerOf = ids=>{ const la = ids.map(i=> P(i).lat).sort((a,b)=>a-b), lo = ids.map(i=> P(i).lon).sort((a,b)=>a-b); return { lat: la[la.length>>1], lon: lo[lo.length>>1] }; };
    const groupsBy = ()=>{ const g = new Map(); zoneOf.forEach((z,i)=>{ if (!g.has(z)) g.set(z, []); g.get(z).push(i); }); return g; };
    const lev = (a,b)=>{ const d = Array.from({length:a.length+1}, (_,i)=> [i, ...Array(b.length).fill(0)]); for (let j=1;j<=b.length;j++) d[0][j]=j;
      for (let i=1;i<=a.length;i++) for (let j=1;j<=b.length;j++) d[i][j] = Math.min(d[i-1][j]+1, d[i][j-1]+1, d[i-1][j-1]+(a[i-1]===b[j-1]?0:1)); return d[a.length][b.length]; };
    let g = groupsBy(); const names = [...g.keys()];
    for (let a=0;a<names.length;a++) for (let b=a+1;b<names.length;b++){
      const A = names[a].slice(2), B = names[b].slice(2); if (!g.has(names[a]) || !g.has(names[b])) continue;
      // a typo inside a longer word ("נןף"/"נוף") — never a one-letter name ("רמה ג" ≠ "רמה ד")
      const wa = A.split(' '), wb = B.split(' ');
      const diff = wa.length === wb.length ? wa.map((w,k)=> w !== wb[k] ? k : -1).filter(k=> k >= 0) : null;
      const typo = diff && diff.length === 1 && wa[diff[0]].length >= 3 && wb[diff[0]].length >= 3 && lev(wa[diff[0]], wb[diff[0]]) <= 1;
      const similar = typo || A.startsWith(B + ' ') || B.startsWith(A + ' ');
      if (!similar) continue;
      const ca = centerOf(g.get(names[a])), cb = centerOf(g.get(names[b]));
      if (haversineMeters(ca.lat, ca.lon, cb.lat, cb.lon) > 1500) continue;
      const keep = g.get(names[a]).length >= g.get(names[b]).length ? names[a] : names[b], drop = keep === names[a] ? names[b] : names[a];
      g.get(drop).forEach(i=> zoneOf.set(i, keep)); g = groupsBy();
    }
    // an address far from the rest of its neighborhood is probably labelled wrong — use the map instead
    groupsBy().forEach(ids=>{ if (ids.length < 3) return; const c = centerOf(ids);
      ids.forEach(i=>{ if (haversineMeters(P(i).lat, P(i).lon, c.lat, c.lon) > 1200) zoneOf.delete(i); }); });
  }
  // the same street a few buildings apart belongs together even if the file
  // gives two neighborhoods (e.g. בן קיסמא 27 "רמה ב" / רבי יוסי בן קיסמא 9 "יפה נוף")
  {
    const canon = streetCanon(stopIdx.map(i=> st(i).raw));
    const keyOf = i=>{ const a = addrParts(st(i).raw).street; return a ? (canon.get(a) || a).replace(/\s/g,'') : null; };
    const size = z=> [...zoneOf.values()].filter(v=> v === z).length;
    for (const i of stopIdx) for (const j of stopIdx){
      if (i >= j || !zoneOf.has(i) || !zoneOf.has(j) || zoneOf.get(i) === zoneOf.get(j)) continue;
      if (!keyOf(i) || keyOf(i) !== keyOf(j)) continue;
      if (haversineMeters(points[i].lat, points[i].lon, points[j].lat, points[j].lon) > 450) continue;
      const zi = zoneOf.get(i), zj = zoneOf.get(j);
      if (size(zi) >= size(zj)) zoneOf.set(j, zi); else zoneOf.set(i, zj);
    }
  }
  const named = stopIdx.filter(i=> zoneOf.has(i));
  stopIdx.filter(i=> !zoneOf.has(i)).forEach(i=>{ // join the named area of a very close neighbour
    let best = null, bd = 250;
    named.forEach(j=>{ const dd = haversineMeters(points[i].lat, points[i].lon, points[j].lat, points[j].lon); if (dd < bd){ bd = dd; best = j; } });
    if (best != null) zoneOf.set(i, zoneOf.get(best));
  });
  const rest = stopIdx.filter(i=> !zoneOf.has(i));
  // complete-linkage groups, at most ~900 m across
  let groups = rest.map(i=> [i]);
  const diam = (A,B)=>{ let m = 0; for (const a of A) for (const b of B){ const dd = haversineMeters(points[a].lat, points[a].lon, points[b].lat, points[b].lon); if (dd > m) m = dd; } return m; };
  while (groups.length > 1){
    let bi = -1, bj = -1, bd = Infinity;
    for (let i=0;i<groups.length;i++) for (let j=i+1;j<groups.length;j++){ const dd = diam(groups[i], groups[j]); if (dd < bd){ bd = dd; bi = i; bj = j; } }
    if (bd > 900) break;
    groups[bi] = groups[bi].concat(groups[bj]); groups.splice(bj, 1);
  }
  groups.forEach((g,k)=> g.forEach(i=> zoneOf.set(i, 'g:' + k)));
  let zones = new Map(); stopIdx.forEach(i=>{ const z = zoneOf.get(i); if (!zones.has(z)) zones.set(z, []); zones.get(z).push(i); });
  // a neighborhood with only 1–2 addresses joins the nearest bigger one (≤ 700 m),
  // so it isn't left hanging for the end of the day
  if (zones.size > 1){
    for (const [z, ids] of [...zones.entries()]){
      if (ids.length > 2 || zones.size <= 1) continue;
      let best = null, bd = 700;
      zones.forEach((ids2, z2)=>{ if (z2 === z || ids2.length <= 2) return;
        for (const a of ids) for (const b of ids2){ const d = haversineMeters(points[a].lat, points[a].lon, points[b].lat, points[b].lon); if (d < bd){ bd = d; best = z2; } } });
      if (best != null){ ids.forEach(i=> zoneOf.set(i, best)); zones.get(best).push(...ids); zones.delete(z); }
    }
  }
  stopIdx.forEach(i=>{ if (st(i)) st(i)._zk = zoneOf.get(i); });
  const Z = [...zones.values()];
  if (Z.length <= 1) return finishNearHome(S, solvePath(S, stopIdx, startIdx, endIdx), startIdx, endIdx);
  // 2) order of the areas (closest pair of stops between areas)
  const zd = (A,B)=>{ let m = Infinity; for (const a of A) for (const b of B) if (S[a][b] < m) m = S[a][b]; return m; };
  const fromStart = Z.map(A=> zd([startIdx], A)), toEnd = Z.map(A=> zd(A, [endIdx]));
  const ZZ = Z.map(A=> Z.map(B=> A===B ? 0 : zd(A,B)));
  let zoneOrder;
  const m = Z.length;
  if (m <= 16){ // exact (Held–Karp)
    const FULL = 1<<m, dp = Array.from({length:FULL}, ()=> new Array(m).fill(Infinity)), par = Array.from({length:FULL}, ()=> new Array(m).fill(-1));
    for (let j=0;j<m;j++) dp[1<<j][j] = fromStart[j];
    for (let mask=1; mask<FULL; mask++) for (let j=0;j<m;j++){
      const v = dp[mask][j]; if (!(mask & (1<<j)) || v === Infinity) continue;
      for (let k=0;k<m;k++){ if (mask & (1<<k)) continue; const nm = mask | (1<<k), c = v + ZZ[j][k]; if (c < dp[nm][k]){ dp[nm][k] = c; par[nm][k] = j; } }
    }
    let last = 0, bc = Infinity;
    for (let j=0;j<m;j++){ const c = dp[FULL-1][j] + toEnd[j]; if (c < bc){ bc = c; last = j; } }
    zoneOrder = []; let mask = FULL-1, j = last;
    while (j !== -1){ zoneOrder.unshift(j); const pj = par[mask][j]; mask &= ~(1<<j); j = pj; }
  } else { // many areas: nearest neighbour + 2-opt on the areas
    const Szz = ZZ.map((r,i)=> r.slice()); // reuse solvePath on a small virtual matrix
    const n = m + 2, V = Array.from({length:n}, ()=> new Array(n).fill(0));
    for (let i=0;i<m;i++){ for (let j=0;j<m;j++) V[i][j] = Szz[i][j]; V[m][i] = V[i][m] = fromStart[i]; V[m+1][i] = V[i][m+1] = toEnd[i]; }
    zoneOrder = solvePath(V, [...Array(m).keys()], m, m+1);
  }
  // 3) inside every area
  const out = []; let prev = startIdx;
  zoneOrder.forEach((zi, k)=>{
    const A = Z[zi];
    let exit = endIdx;
    if (k < zoneOrder.length - 1){ const B = Z[zoneOrder[k+1]]; let bc = Infinity; for (const a of A) for (const b of B) if (S[a][b] < bc){ bc = S[a][b]; exit = b; } }
    const path = solvePath(S, A, prev, exit);
    path.forEach(x=> out.push(x)); prev = path[path.length-1];
  });
  return finishNearHome(S, out, startIdx, endIdx);
}
// A round trip costs about the same in both directions — pick the one whose
// LAST stop is the closest to home, so the day ends near the return point.
function finishNearHome(S, order, startIdx, endIdx){
  if (order.length > 1 && S[order[0]][endIdx] < S[order[order.length-1]][endIdx] - 1e-6){
    const fwd = pathCost(S, startIdx, order, endIdx), rev = pathCost(S, startIdx, order.slice().reverse(), endIdx);
    if (rev <= fwd * 1.05) return order.slice().reverse();
  }
  return order;
}

/* ---------- the driver's own order is remembered ----------
   Every time addresses are moved by hand (⇅ / drag), the whole order is
   saved. Next time a route with (mostly) the same addresses is calculated,
   the app offers to use YOUR order again; new addresses are slotted in where
   they fit best. "חשב מחדש" on a hand-ordered route asks before replacing it. */
function stopKeyOf(s){ return fixKey(s.raw || s.text || ''); }
let orderMemTimer = null;
function rememberManualOrder(){
  clearTimeout(orderMemTimer);
  orderMemTimer = setTimeout(()=>{
    const keys = state.stops.map(stopKeyOf).filter(Boolean);
    if (keys.length < 3) return;
    const mem = state.settings.orderMemory = state.settings.orderMemory || [];
    const set = new Set(keys);
    // replace an older memory of (mostly) the same route
    let at = mem.findIndex(m=>{ const hit = m.keys.filter(k=> set.has(k)).length; return hit >= Math.min(m.keys.length, keys.length) * 0.5; });
    const entry = { name: currentRouteName(), keys, at: Date.now() };
    if (at >= 0) mem[at] = entry; else mem.unshift(entry);
    state.settings.orderMemory = mem.slice(0, 30);
    persistKey('settings', state.settings);
  }, 1500);
}
function findOrderMemory(stops){
  const keys = stops.map(stopKeyOf);
  let best = null;
  (state.settings.orderMemory || []).forEach(m=>{
    const pos = new Map(m.keys.map((k,i)=> [k,i]));
    const hit = keys.filter(k=> pos.has(k)).length;
    if (hit >= 3 && hit >= keys.length * 0.5 && (!best || hit > best.hit)) best = { m, pos, hit };
  });
  return best;
}
function applyOrderMemory(mem){
  const known = state.stops.filter(s=> mem.pos.has(stopKeyOf(s))).sort((a,b)=> mem.pos.get(stopKeyOf(a)) - mem.pos.get(stopKeyOf(b)));
  const fresh = state.stops.filter(s=> !mem.pos.has(stopKeyOf(s)));
  state.stops = known;
  fresh.forEach(s=>{ const at = bestInsertIndex(s); state.stops.splice(at, 0, s); });
  state.routeIsManual = true;
}

// Fastest order through all stops: nearest-neighbour start, then 2-opt / Or-opt,
// then many "shake and improve again" rounds; every candidate is judged by the
// REAL driving time (one-way streets included) and the quickest one wins.
function fastestOrder(C, nodes, from, to){
  if (nodes.length <= 1) return nodes.slice();
  let mx = 0; C.forEach(r=> r.forEach(v=>{ if (v != null && v > mx) mx = v; }));
  C = C.map((r,i)=> r.map((v,j)=> v != null ? v : (C[j] && C[j][i] != null ? C[j][i] : mx * 3 + 1)));
  const S = symCost(C);
  const real = o=> pathCost(C, from, o, to);
  let best = solvePath(S, nodes, from, to), bestCost = real(best);
  const tryOrder = o=>{ const c = real(o); if (c < bestCost - 1e-6){ best = o.slice(); bestCost = c; } };
  tryOrder(best.slice().reverse());
  // different first stops
  const firsts = nodes.slice().sort((a,b)=> S[from][a] - S[from][b]).slice(0, Math.min(6, nodes.length));
  firsts.forEach(f=>{ const rest = nodes.filter(x=> x !== f); tryOrder([f, ...solvePath(S, rest, f, to)]); });
  // shake (double bridge) + improve again
  const n = best.length;
  if (n >= 8){
    const rounds = n > 120 ? 25 : 60;
    let cur = best.slice(), curCost = bestCost;
    const improveFrom = o=>{ // local search starting from a given order
      const P = [from, ...o, to]; const d = (a,b)=> (a == null || b == null) ? 0 : S[a][b];
      let improved = true, g = 0;
      while (improved && g++ < 100){ improved = false;
        for (let i=1;i<P.length-2;i++) for (let j=i+1;j<P.length-1;j++){
          const delta = d(P[i-1],P[j]) + d(P[i],P[j+1]) - d(P[i-1],P[i]) - d(P[j],P[j+1]);
          if (delta < -1e-6){ const rev = P.slice(i, j+1).reverse(); P.splice(i, rev.length, ...rev); improved = true; } }
        for (let k=1;k<=3;k++) for (let i=1;i+k-1<P.length-1;i++){
          const a = P[i-1], b = P[i], c = P[i+k-1], e = P[i+k];
          const gain = d(a,b) + d(c,e) - d(a,e);
          for (let p=0;p<P.length-1;p++){ if (p >= i-1 && p <= i+k-1) continue;
            const x = P[p], y = P[p+1], a1 = d(x,b) + d(c,y) - d(x,y), a2 = d(x,c) + d(b,y) - d(x,y);
            if (a1 - gain < -1e-6 || a2 - gain < -1e-6){ const seg = P.splice(i, k); if (a2 < a1) seg.reverse(); P.splice(p < i ? p+1 : p+1-k, 0, ...seg); improved = true; break; } } }
      }
      return P.slice(1, -1);
    };
    let seed = 12345; const rnd = m=>{ seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % m; };
    for (let r=0;r<rounds;r++){
      const cut = [rnd(n), rnd(n), rnd(n)].sort((a,b)=>a-b); if (cut[0] === cut[1] || cut[1] === cut[2]) continue;
      const [p1,p2,p3] = cut;
      const shaken = [...cur.slice(0,p1), ...cur.slice(p2,p3), ...cur.slice(p1,p2), ...cur.slice(p3)];
      const o = improveFrom(shaken), c = real(o);
      if (c < curCost - 1e-6){ cur = o; curCost = c; }
      tryOrder(o);
    }
  }
  return best;
}

// Best visiting order for `stops` from startPt to endPt (endPt may be the
// same object as startPt = round trip). Used for a full calculation and for
// "start from here" (the rest of the route from a chosen point).
async function orderStops(stops, startPt, endPt){
  if (!stops || stops.length <= 1) return { ordered: (stops || []).slice(), usedFallback: false };
  const saved = state.stops;
  state.stops = stops.slice();
  try {
  const stopPts = state.stops.map(s=>({lat:s.lat, lon:s.lon}));

  // point order in matrix: [start, ...stops, end(if distinct)]
  const points = [startPt, ...stopPts];
  let endIdxInMatrix;
  if (endPt === startPt){
    endIdxInMatrix = 0; // return to start
  } else {
    points.push(endPt);
    endIdxInMatrix = points.length - 1;
  }

  let matrix, usedFallbackMatrix = false;
  try {
    matrix = await fetchDurationMatrix(points);
  } catch(e){
    toast('שירות המסלולים לא הגיב — בודק שוב עם פחות עומס...');
    try { matrix = await fetchDurationMatrix(points); }
    catch(e2){
      // Road-based optimization is unavailable (this tends to happen with
      // very large address lists) — fall back to straight-line distance so
      // the person still gets a usable, ordered route instead of nothing.
      matrix = buildHaversineMatrix(points);
      usedFallbackMatrix = true;
    }
  }

  const startIdx = 0;
  // Pure "fastest": address after address, by real driving time only —
  // no neighborhoods, no street sides, no special rules.
  const costMatrix = (matrix.durations && !usedFallbackMatrix) ? matrix.durations : buildCostMatrix(matrix, 'fastest');
  const allIdx = []; for (let i=0;i<points.length;i++) if (i !== startIdx && i !== endIdxInMatrix) allIdx.push(i);
  const order = fastestOrder(costMatrix, allIdx, startIdx, endIdxInMatrix);
  state.stops = order.map(idx => state.stops[idx-1]);
    return { ordered: state.stops, usedFallback: usedFallbackMatrix };
  } finally {
    const out = state.stops; state.stops = saved; out.forEach(x=>{ delete x._zk; });
  }
}

async function computeOptimalRoute(opts){
  opts = opts || {};
  if (!opts.ignoreMemory){
    const mem = findOrderMemory(state.stops);
    if (mem && confirm(`נמצא סדר שסידרת בעצמך בעבר ("${mem.m.name}") ל-${mem.hit} מתוך ${state.stops.length} הכתובות.\n\nלהשתמש בסדר שלך? (כתובות חדשות ייכנסו במקום המתאים)\n\nביטול = חישוב אוטומטי חדש`)){
      switchView('result');
      applyOrderMemory(mem);
      try { await recomputeRouteGeometry(); } catch(e){}
      await persistTodayRoute(); await syncOpenSavedRoute();
      renderResult();
      toast('המסלול סודר לפי הסדר ששמרת ✓');
      return;
    }
  }
  switchView('result');
  state.mapMode = 'full';
  document.querySelectorAll('#mapTabs [data-mapmode]').forEach(b=>b.classList.toggle('active', b.dataset.mapmode==='full'));
  toast('מחשב מסלול אופטימלי...');

  const startPt = {lat: state.start.lat, lon: state.start.lon};
  const endPt = state.endSameAsStart ? startPt : {lat: state.end.lat, lon: state.end.lon};
  const res = await orderStops(state.stops, startPt, endPt);
  const usedFallbackMatrix = res.usedFallback;
  state.stops = res.ordered;
  state.routeIsManual = false;

  if (usedFallbackMatrix){
    // Still try to get real road distances/geometry for the final display —
    // this is a single request (not the full matrix), so it's far less
    // likely to hit the same limit that just failed.
    await recomputeRouteGeometry();
    toast('שירות המסלולים המלא היה עמוס, אז הסדר חושב לפי מרחק ישיר במקום לפי כבישים בפועל. אפשר ללחוץ "חשב מחדש" לנסות שוב.');
  } else {
    await recomputeRouteGeometry();
  }
  await persistTodayRoute();
  renderResult();
  toast('המסלול חושב בהצלחה');
}

function stepsToLatLngs(steps){
  const coords = [];
  (steps||[]).forEach(step=>{
    if (step.geometry && step.geometry.coordinates){
      step.geometry.coordinates.forEach(c=> coords.push([c[1], c[0]]));
    }
  });
  return coords;
}

async function recomputeRouteGeometry(){
  const startPt = {lat: state.start.lat, lon: state.start.lon};
  const endPt = state.endSameAsStart ? startPt : {lat: state.end.lat, lon: state.end.lon};
  const orderedPts = [startPt, ...state.stops.map(s=>({lat:s.lat, lon:s.lon})), endPt];
  state.legGeometries = null;
  try {
    const data = await api('/api/directions', {method:'POST', body:{points: orderedPts}, timeoutMs: 20000});
    if (data.code !== 'Ok') throw new Error('route-error');
    const route = data.routes[0];
    state.routeGeometry = route.geometry.coordinates.map(c=>[c[1], c[0]]);
    // per-leg road-following geometry, so each leg of the trip can be drawn
    // in its own color — this is what makes it clear which visit is which
    // when the route happens to pass the same area more than once.
    state.legGeometries = route.legs.map(leg => stepsToLatLngs(leg.steps));
    // distribute per-leg stats across stops
    let cumSeconds = 0;
    const departure = getDepartureDate();
    route.legs.forEach((leg, i)=>{
      cumSeconds += leg.duration;
      if (i < state.stops.length){
        state.stops[i].legDist = leg.distance;
        state.stops[i].legDur = leg.duration;
        state.stops[i].eta = departure ? new Date(departure.getTime() + cumSeconds*1000) : null;
      }
    });
    state.totalDistance = route.distance;
    state.totalDuration = route.duration;
  } catch(e){
    toast('לא הצלחתי לחשב מרחקים מדויקים למסלול הזה');
  }

  // Outbound leg (start → last stop) and return leg (last stop → end),
  // fetched separately so the "הלוך" / "חזור" map tabs have their own
  // accurate road-following geometry rather than a guess split from the
  // combined route.
  state.outboundGeometry = null; state.returnGeometry = null;
  state.outboundLegGeometries = null;
  state.outboundDistance = null; state.outboundDuration = null;
  state.returnDistance = null; state.returnDuration = null;
  if (state.stops.length){
    const lastStop = {lat: state.stops[state.stops.length-1].lat, lon: state.stops[state.stops.length-1].lon};
    const outboundPts = [startPt, ...state.stops.map(s=>({lat:s.lat, lon:s.lon}))];
    try {
      const outData = await api('/api/directions', {method:'POST', body:{points: outboundPts}, timeoutMs: 20000});
      if (outData.code === 'Ok'){
        const r = outData.routes[0];
        state.outboundGeometry = r.geometry.coordinates.map(c=>[c[1], c[0]]);
        state.outboundLegGeometries = r.legs.map(leg => stepsToLatLngs(leg.steps));
        state.outboundDistance = r.distance; state.outboundDuration = r.duration;
      }
    } catch(e){ /* non-critical — full map still works */ }
    try {
      const retData = await api('/api/directions', {method:'POST', body:{points: [lastStop, endPt]}, timeoutMs: 20000});
      if (retData.code === 'Ok'){
        const r = retData.routes[0];
        state.returnGeometry = r.geometry.coordinates.map(c=>[c[1], c[0]]);
        state.returnDistance = r.distance; state.returnDuration = r.duration;
      }
    } catch(e){ /* non-critical */ }
  }
}

function getDepartureDate(){
  if (!state.departureTime) return null;
  const [h,m] = state.departureTime.split(':').map(Number);
  const d = new Date();
  d.setHours(h, m, 0, 0);
  return d;
}

/* =========================================================================
   RESULT VIEW RENDERING
========================================================================= */
function renderResult(){
  if (undoLastSig === null && !undoBusy){ const c = undoCapture(); undoLast = c.json; undoLastSig = c.sig; }
  setTimeout(()=>{ updateUndoBtn(); updateSpecialBtn(); }, 0);
  if (els('autoReorderBtn')) els('autoReorderBtn').style.display = state.routeIsManual ? '' : 'none';
  if (els('manualOrderHint')) els('manualOrderHint').style.display = state.routeIsManual ? '' : 'none';
  if (els('routeKindSelect')) els('routeKindSelect').value = state.routeKind || 'auto';
  if (els('routePriceInput')){
    els('routePriceInput').value = state.routePrice ?? '';
    const sample = state.stops[0];
    const auto = sample && isBooksStop(sample) ? state.settings.prices.books : (inSpecialWeek(ymd()) ? state.settings.prices.special : state.settings.prices.regular);
    els('routePriceInput').placeholder = 'אוטומטי: ₪' + auto;
  }
  els('routeModeBadge').textContent = state.routeIsManual ? 'מסלול שהמשתמש שינה ידנית' : 'מסלול אופטימלי אוטומטי';
  els('sumStops').textContent = state.stops.length;
  let stLine = document.getElementById('sumStatusLine');
  if (!stLine){
    stLine = document.createElement('div');
    stLine.id = 'sumStatusLine';
    stLine.style.cssText = 'margin-top:10px;font-weight:700;font-size:14px;display:flex;gap:14px;flex-wrap:wrap';
    els('sumStops').closest('.summary-figs').after(stLine);
  }
  const sc = statusCounts();
  const tehN = state.stops.filter(s=> s.tehilim).length;
  stLine.innerHTML = `${tehN ? `<span>📖 תהילים + מתנה: ${tehN}</span>` : ''}<span style="color:var(--success)">✓ נמסרו: ${sc.done}</span><span style="color:var(--danger)">✗ לא נמסרו: ${sc.failed}</span><span>⏳ נשארו: ${sc.left}</span>`;
  state.stops.forEach(migrateQty);
  const withQty = state.stops.filter(s=> s.qty != null);
  const oldLine = document.getElementById('sumQtyLine'); if (oldLine) oldLine.remove();
  let qtyCard = document.getElementById('qtySummaryCard');
  if (withQty.length){
    if (!qtyCard){
      qtyCard = document.createElement('div');
      qtyCard.id = 'qtySummaryCard';
      qtyCard.className = 'card qty-card';
      document.querySelector('.summary-banner').after(qtyCard);
    }
    qtyCard.innerHTML = qtySummaryHtml(state.stops, true);
  } else if (qtyCard){ qtyCard.remove(); }
  renderFollowCard();
  els('sumDist').textContent = state.totalDistance!=null ? fmtKm(state.totalDistance) : '—';
  els('sumTime').textContent = state.totalDuration!=null ? fmtDuration(state.totalDuration) : '—';
  document.querySelectorAll('#routePrefTabs [data-pref]').forEach(b=>b.classList.toggle('active', b.dataset.pref===(state.routePref||'fastest')));

  // time-window violations
  const violated = state.stops.filter(s=> s.windowStart && s.eta && !inWindow(s));
  if (violated.length){
    els('windowWarning').style.display = 'block';
    els('windowWarning').textContent = `לא ניתן לעמוד בחלון הזמן של ${violated.length} משלוחים: ` +
      violated.map(s=> s.name || s.raw).slice(0,4).join(', ') + (violated.length>4 ? '...' : '');
  } else {
    els('windowWarning').style.display = 'none';
  }

  renderStopList();
  renderNavChunks();
  renderEndpointsCard();
  initOrRefreshMap();
}

function renderNavChunks(){
  const wrap = els('navChunkButtons');
  if (!wrap) return;
  wrap.innerHTML = '';
  if (!state.stops.length) return;
  // Main button: from my current location through the next undelivered stops.
  const nxt = googleMapsNextUrl(0);
  if (nxt){
    const main = document.createElement('a');
    main.className = 'btn btn-primary btn-block';
    main.href = nxt.url; main.target = '_blank'; main.rel = 'noopener';
    main.textContent = `🗺️ פתח ב-Google Maps מהמיקום שלי · ${nxt.count} העצירות הבאות (${nxt.first}–${nxt.last})`;
    main.style.marginBottom = '10px';
    wrap.appendChild(main);
  }
  const chunks = buildGoogleMapsChunks();
  if (chunks.length > 1){
    const lbl = document.createElement('div');
    lbl.className = 'hint'; lbl.style.width = '100%'; lbl.style.margin = '6px 0';
    lbl.textContent = 'או לפי חלקים קבועים (כל חלק מתחיל איפה שהקודם נגמר):';
    wrap.appendChild(lbl);
  }
  chunks.forEach((c)=>{
    const a = document.createElement('a');
    a.className = 'btn btn-secondary';
    a.href = c.url; a.target = '_blank'; a.rel = 'noopener';
    a.textContent = c.back ? '↩ חזרה לנקודת הסיום'
      : (c.done ? '✓ ' : '') + `עצירות ${c.from}–${c.to}`;
    if (c.done) a.style.opacity = '0.55';
    wrap.appendChild(a);
  });
}

// ---- Delivery status, marked by hand at every address ----
document.addEventListener('click', (e)=>{
  const t = e.target && e.target.closest && e.target.closest('#tehAllBtn, #tehNoneBtn');
  if (!t) return;
  const all = state.stops.map((_, i)=> i);
  setTehilim(all, t.id === 'tehAllBtn');
  toast(t.id === 'tehAllBtn' ? 'כל הכתובות סומנו "תהילים + מתנה"' : 'סימון התהילים בוטל בכל הכתובות');
});
document.addEventListener('change', (e)=>{
  if (e.target && e.target.id === 'hideDoneToggle') renderStopList();
  if (e.target && e.target.id === 'routePriceInput'){
    const v = e.target.value.trim();
    state.routePrice = v === '' ? null : Math.max(0, parseFloat(v) || 0);
    persistTodayRoute(); syncOpenSavedRoute();
    toast(state.routePrice == null ? 'המחיר חזר לאוטומטי' : `מחיר לכתובת במסלול הזה: ₪${state.routePrice} — חל על הסימונים מעכשיו`);
  }
  if (e.target && e.target.id === 'routeKindSelect'){ state.routeKind = e.target.value; persistTodayRoute(); syncOpenSavedRoute(); toast('סוג המשלוח עודכן — חל על הסימונים מעכשיו'); }
});
function setStopStatus(idx, status){
  const st = state.stops[idx];
  if (!st) return;
  st.deliveryStatus = status;
  st.statusAt = status === 'ממתין' ? null : Date.now();
  logDelivery(st, status);
  persistTodayRoute();
  renderResult();
  if (status === 'נמסר') toast(`✓ עצירה ${idx+1} סומנה כנמסרה`);
  else if (status === 'לא נמסר') toast(`✗ עצירה ${idx+1} סומנה כלא נמסרה`);
}
// The "what happened here" note + amount — always visible, with one edit button.
/* ---------- same street / same building ---------- */
// "בן איש חי 11, בית שמש" → { street:'בן איש חי', house:'11' }
// Google writes addresses number-first: "11, הרב יעקב אדלשטיין, רמת אברהם, בית שמש…"
// → turn that into "הרב יעקב אדלשטיין 11" before reading it.
// what the driver sees: "הרב יעקב אדלשטיין 11" instead of Google's long label
function displayAddr(raw){ const t = String(raw||''); return /,\s*(ישראל|מחוז|נפת)/.test(t) ? normalizeAddr(t) : t; }
function normalizeAddr(raw){
  const parts = String(raw||'').split(',').map(x=> x.trim());
  if (parts.length >= 2 && /^\d{1,4}\s*[א-ת]?$/.test(parts[0]) && /[א-ת]/.test(parts[1])) return parts[1] + ' ' + parts[0];
  return parts[0] || '';
}
function addrParts(raw){
  let t = normalizeAddr(raw).replace(/[״"”“'׳`]/g,'').replace(/\s+/g,' ').trim();
  t = t.replace(/^(?:רחוב|רח)\s+/, '');
  const m = t.match(/^(.*?\D)\s*(\d{1,4})/);
  if (!m) return { street: t, house: null };
  return { street: m[1].replace(/[\s\-]+$/,'').trim(), house: m[2] };
}
// The individual deliveries inside one stop (two families at the same address).
function partsOf(s){
  if (s.parts && s.parts.length) return s.parts;
  if (s.notes && s.notes.includes(' | ')){
    const segs = s.notes.split(' | ').filter(x=> !/^סה"כ/.test(x.trim()));
    if (segs.length > 1) return segs.map(n=>{ const o = {notes:n, qty:null}; migrateQty(o); return {notes:o.notes, qty:o.qty}; });
  }
  return [{ notes: s.notes, qty: s.qty }];
}
function streetGroups(stops){
  const st = new Map(), bl = new Map();
  stops.forEach((s,i)=>{
    const a = addrParts(s.raw); if (!a.street) return;
    const sk = a.street.replace(/\s/g,'');
    if (!st.has(sk)) st.set(sk, { name:a.street, idx:[] });
    st.get(sk).idx.push(i);
    if (a.house){ const bk = sk+'|'+a.house; if (!bl.has(bk)) bl.set(bk, []); bl.get(bk).push(i); }
  });
  return { st, bl };
}
function groupBoxesHtml(s, idx, groups, big){
  const a = addrParts(s.raw); if (!a.street) return '';
  const sk = a.street.replace(/\s/g,'');
  let out = '';
  // street: only on the first stop of that street in the route
  const g = groups.st.get(sk);
  if (g && g.idx.length > 1 && g.idx[0] === idx){
    const list = g.idx.map(i=>{ const x = state.stops[i]; const h = addrParts(x.raw).house || '?';
      return `<span class="sg-chip ${x.deliveryStatus==='נמסר'?'done':''}">#${i+1} · ${escapeHtml(h)}${x.qty!=null?` <b>(${x.qty})</b>`:''}</span>`; }).join('');
    const dv = isDividedStreet(s.raw);
    out += `<div class="street-box${big?' big':''}">🛣 ברחוב <b>${escapeHtml(g.name)}</b> יש <b>${g.idx.length}</b> משלוחים: ${list}
      ${big ? '' : `<button type="button" class="divider-toggle ${dv?'on':''}" data-divider="${escapeHtml(g.name)}">${dv ? '⛔ יש קו הפרדה — צד אחד ואז השני' : '↔ אפשר לחצות (לחץ אם יש קו הפרדה)'}</button>`}</div>`;
  }
  // building: every delivery in this building, with its own details
  if (a.house){
    const bIdx = groups.bl.get(sk+'|'+a.house) || [idx];
    const all = [];
    bIdx.forEach(i=> partsOf(state.stops[i]).forEach(p=> all.push({ i, p })));
    if (all.length > 1){
      if (bIdx[0] === idx){
        out += `<div class="building-box${big?' big':''}"><div class="bb-title">🏢 בבניין הזה <b>${all.length}</b> משלוחים:</div>
          ${all.map(({i,p}, k)=>{ const ph = phonesOf(p.notes); const n = notesWithoutPhone(p.notes);
            return `<div class="bb-item"><span class="bb-num">${k+1}</span><div class="bb-body">
              ${n ? `<div class="bb-notes">${escapeHtml(n)}</div>` : ''}
              ${ph.map(d=>`<a class="phone-big small" href="tel:${d}">📞 ${fmtPhone(d)}</a>`).join('')}
              ${bIdx.length > 1 && i !== idx ? `<span class="hint"> (עצירה ${i+1})</span>` : ''}
              </div>${p.qty!=null ? `<div class="bb-qty">${p.qty}<small>${escapeHtml(qtyUnit({ qtyLabel: p.qtyLabel || state.stops[i].qtyLabel }))}</small></div>` : ''}</div>`; }).join('')}
        </div>`;
      } else {
        out += `<div class="building-box small">🏢 עוד משלוח באותו בניין — פרטים בעצירה ${bIdx[0]+1}</div>`;
      }
    }
  }
  return out;
}

/* ---------- phone numbers & the driver's own follow-up notes ---------- */
// Israeli phone numbers inside free text: 052-7177919, 0527177919, 058-320-7440, 02-9999999
const PHONE_RE = /(?:\+?972[-\s]?|0)(?:5\d|[23489]|7\d)[-\s]?\d{3}[-\s]?\d{3,4}/g;
function phonesOf(text){
  const out = [];
  String(text||'').replace(PHONE_RE, m=>{ const d = m.replace(/\D/g,'').replace(/^972/,'0'); if (d.length>=9 && d.length<=10 && !out.includes(d)) out.push(d); return m; });
  return out;
}
function fmtPhone(d){ return d.length===10 ? d.slice(0,3)+'-'+d.slice(3) : d.slice(0,2)+'-'+d.slice(2); }
function phonesHtml(s, big){
  const ph = phonesOf((s.notes||'') + ' ' + (s.actionNote||''));
  if (!ph.length) return '';
  return `<div class="phone-line${big?' big':''}">${ph.map(d=>`<a class="phone-big" href="tel:${d}">📞 ${fmtPhone(d)}</a>`).join('')}</div>`;
}
// Courier notes without the phone (it's shown big separately) — "טל: 05…" removed.
function notesWithoutPhone(notes){
  return String(notes||'').replace(/(?:טל(?:פון)?[^:·]{0,25}:\s*)?(?:\+?972[-\s]?|0)(?:5\d|[23489]|7\d)[-\s]?\d{3}[-\s]?\d{3,4}/g,'')
    .replace(/\s*·\s*(·\s*)+/g,' · ').replace(/^\s*·\s*|\s*·\s*$/g,'').trim();
}
// What kind of follow-up the driver's own note asks for.
const FOLLOW = {
  call: { label:'📞 להתקשר', re:/להתקשר|התקשר|לא נמצא|לא מצאתי|ליד התיבה|ליד תיבת/, say:'להודיע שהחבילה הונחה ליד תיבת הדואר, כי הדירה לא נמצאה' },
  high: { label:'⬆ גבוה',   re:/גבוה/,  say:'לבקש אם אפשר בפעם הבאה לשים בתיבת הדואר' },
};
function followKind(note){
  if (!note) return null;
  if (FOLLOW.high.re.test(note)) return 'high';
  if (FOLLOW.call.re.test(note)) return 'call';
  return 'other';
}
function actionBox(s, idx, big){
  const has = s.actionNote || s.chargedPrice != null;
  const pk = s.chargedPrice != null && isBooksStop(s) ? packageLabel(s.chargedPrice) : '';
  const body = has
    ? `${s.actionNote ? escapeHtml(s.actionNote) : ''}${s.chargedPrice != null ? `${s.actionNote ? ' · ' : ''}<b>₪${s.chargedPrice}</b>${pk ? ' (' + pk + ')' : ''}` : ''}`
    : '<span style="opacity:.6">אין עדיין — כמה פריטים, סכום שנגבה…</span>';
  return `<div class="action-box${big ? ' big' : ''}">
      <div class="action-text"><span class="action-label">📝 הערת פעולה:</span> ${(()=>{ const k = followKind(s.actionNote); return k && k!=='other' ? `<span class="follow-tag ${k}${s.called?' done':''}">${FOLLOW[k].label}${s.called?' ✓':''}</span> ` : ''; })()}${body}</div>
      <button class="action-edit" data-action-idx="${idx}" type="button">✏️ ${has ? 'ערוך' : 'הוסף'}</button>
    </div>`;
}
/* ---------- type & amount of an address ("defined" / "not defined") ----------
   An address that came without a type or amount is "not defined". The driver
   can list only those, and set עלונים / חוברות / … + amount + details; it is
   kept in the route (and the saved route) until he changes it, and shows in
   the same boxes as every other address. */
function isUndefinedStop(s){
  if (!s || s.kind || s.tehilim || state.routeKind === 'books') return false;
  if (partsOf(s).some(p=> p.kind || p.qtyLabel || p.qty != null)) return false;
  return qtyByUnitBase(s).length === 0;
}
function fillKindSelect(id, cur){
  const el = els(id); if (!el) return;
  const v = cur || el.value || 'regular';
  el.innerHTML = kindChoices().map(c=> `<option value="${c.k}">${escapeHtml(c.l)}</option>`).join('');
  el.value = [...el.options].some(o=> o.value === v) ? v : 'regular';
}
// generic "which type?" dialog. parts: [{label, qty}] → an amount box for each
function openKindDialog({ title, hint, kind, parts, details, okText, onSave }){
  const old = document.getElementById('kindOverlay'); if (old) old.remove();
  const ov = document.createElement('div'); ov.id = 'kindOverlay';
  ov.style.cssText = 'position:fixed;top:0;right:0;bottom:0;left:0;z-index:340;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;padding:12px;';
  let k = kind || 'regular';
  ov.innerHTML = `<div class="card move-dialog" style="max-height:92vh;overflow:auto">
      <h2>${title}</h2>
      ${hint ? `<p class="hint">${hint}</p>` : ''}
      <label class="field-label">סוג המשלוח</label>
      <div class="kind-pick">${kindChoices().map(c=> `<button type="button" class="btn ${c.k===k?'btn-primary':'btn-secondary'}" data-kk="${c.k}">${escapeHtml(c.l)}</button>`).join('')}
        <button type="button" class="btn btn-ghost" id="kdNewCat">+ קטגוריה חדשה</button></div>
      ${parts ? parts.map((p,i)=> `<div class="field"><label class="field-label">כמות${parts.length > 1 ? ' — ' + escapeHtml(p.label || ('משלוח ' + (i+1))) : ''}</label>
          <input type="number" class="kd-qty" data-i="${i}" min="0" inputmode="numeric" value="${p.qty != null ? p.qty : ''}" placeholder="לא חובה"></div>`).join('') : ''}
      ${details != null ? `<div class="field"><label class="field-label">פרטים (קומה, דירה, שם, טלפון…) — לא חובה</label><textarea id="kdDetails" style="min-height:56px">${escapeHtml(details)}</textarea></div>` : ''}
      <div class="row" style="gap:8px;margin-top:10px">
        <button class="btn btn-primary" id="kdOk" style="flex:2">${okText || '✓ שמור'}</button>
        <button class="btn btn-ghost" id="kdCancel" style="flex:1">ביטול</button>
      </div></div>`;
  document.body.appendChild(ov);
  const wireKinds = ()=> ov.querySelectorAll('[data-kk]').forEach(b=> b.addEventListener('click', ()=>{
    k = b.dataset.kk; ov.querySelectorAll('[data-kk]').forEach(x=>{ x.classList.toggle('btn-primary', x===b); x.classList.toggle('btn-secondary', x!==b); }); }));
  wireKinds();
  ov.querySelector('#kdNewCat').addEventListener('click', ()=>{
    const label = (prompt('שם הקטגוריה החדשה (למשל: לוחות שנה):') || '').trim(); if (!label) return;
    const price = parseFloat(prompt(`מחיר למשלוח של "${label}" (₪):`, '10')); 
    const c = addCategory(label, isNaN(price) ? 0 : price); if (!c) return;
    const nb = document.createElement('button'); nb.type = 'button'; nb.className = 'btn btn-secondary'; nb.dataset.kk = 'x_' + c.id; nb.textContent = '🏷 ' + c.label;
    ov.querySelector('#kdNewCat').before(nb); wireKinds(); nb.click();
  });
  const close = ()=> ov.remove();
  ov.addEventListener('click', e=>{ if (e.target === ov) close(); });
  ov.querySelector('#kdCancel').addEventListener('click', close);
  ov.querySelector('#kdOk').addEventListener('click', ()=>{
    const qtys = [...ov.querySelectorAll('.kd-qty')].map(x=> x.value.trim() === '' ? null : Math.max(0, parseInt(x.value, 10) || 0));
    const det = ov.querySelector('#kdDetails');
    close(); onSave({ kind: k, qtys, details: det ? det.value.trim() : null });
  });
}
function addCategory(label, price){
  label = String(label || '').trim(); if (!label) return null;
  const cats = state.settings.categories = state.settings.categories || [];
  const ex = cats.find(c=> c.label === label); if (ex){ toast('יש כבר קטגוריה בשם הזה'); return ex; }
  const c = { id: newId().slice(0, 8), label, price: Math.max(0, +price || 0) };
  cats.push(c); persistKey('settings', state.settings);
  toast(`נוספה קטגוריה "${label}" · ₪${c.price} למשלוח`);
  return c;
}
function renderCategories(){
  const box = els('categoriesList'); if (!box) return;
  const cats = customCats();
  box.innerHTML = cats.length ? cats.map(c=> `<div class="row" style="gap:6px;align-items:center;margin-bottom:6px">
      <input type="text" value="${escapeHtml(c.label)}" data-catlabel="${c.id}" style="flex:2">
      <input type="number" value="${c.price}" min="0" step="0.5" data-catprice="${c.id}" style="flex:1;max-width:110px">
      <span class="hint" style="margin:0;flex:none;min-width:auto">₪</span>
      <button class="btn btn-ghost" data-catdel="${c.id}" type="button" style="flex:none;min-width:auto;color:var(--danger)">🗑</button></div>`).join('')
    : '<p class="hint" style="margin:0">אין עדיין קטגוריות נוספות.</p>';
  const save = ()=>{ persistKey('settings', state.settings); };
  box.querySelectorAll('[data-catlabel]').forEach(i=> i.addEventListener('change', ()=>{ const c = cats.find(x=> x.id === i.dataset.catlabel); if (c && i.value.trim()){ c.label = i.value.trim(); save(); renderReport(); toast('נשמר'); } }));
  box.querySelectorAll('[data-catprice]').forEach(i=> i.addEventListener('change', ()=>{ const c = cats.find(x=> x.id === i.dataset.catprice); if (c){ c.price = Math.max(0, +i.value || 0); save(); renderReport(); toast(`המחיר של "${c.label}" עודכן ל-₪${c.price}`); } }));
  box.querySelectorAll('[data-catdel]').forEach(b=> b.addEventListener('click', ()=>{
    const c = cats.find(x=> x.id === b.dataset.catdel); if (!c) return;
    const used = (state.deliveryLog || []).some(e=> e.kind === 'x_' + c.id);
    if (used){ toast(`יש משלוחים בדוח מסוג "${c.label}" — שנה אותם קודם לסוג אחר`); return; }
    if (!confirm(`למחוק את הקטגוריה "${c.label}"?`)) return;
    state.settings.categories = cats.filter(x=> x !== c); save(); renderReport();
  }));
}
// set the type / amount / details of stops (one, or many at once)
function applyStopKind(st, kind, qtys, details){
  const base = kind === 'tehilim' ? 'regular' : kind, unit = unitOfKind(base);
  st.kind = base; st.tehilim = kind === 'tehilim'; st.qtyLabel = unit;
  const ps = st.parts && st.parts.length ? st.parts : null;
  if (ps){
    ps.forEach((p,i)=>{ p.kind = base; p.qtyLabel = unit; if (qtys && i < qtys.length) p.qty = qtys[i]; });
    st.qty = ps.every(p=> p.qty != null) ? ps.reduce((a,p)=> a + (+p.qty || 0), 0) : null;
  } else if (qtys && qtys.length) st.qty = qtys[0];
  if (details){ const cur = st.notes || ''; if (!cur.includes(details)) st.notes = cur ? cur + ' · ' + details : details; }
  // today's report lines of this address follow
  const today = ymd(), lk = kind === 'tehilim' ? 'tehilim' : base;
  (state.deliveryLog || []).forEach(x=>{ if (isKeyOfStop(x.key, st.id, today)){ if (kindGroup(x.kind) !== kindGroup(lk)) x.price = null; x.kind = lk; } });
}
function openDefineStops(indices){
  const sts = indices.map(i=> state.stops[i]).filter(Boolean); if (!sts.length) return;
  const one = sts.length === 1 ? sts[0] : null;
  const cur = one ? (one.tehilim ? 'tehilim' : (one.kind || (isUndefinedStop(one) ? 'regular' : stopKind(one)))) : 'regular';
  openKindDialog({
    title: one ? `🏷 ${escapeHtml(displayAddr(one.raw))}` : `🏷 הגדרת ${sts.length} כתובות`,
    hint: one ? 'נשמר בכתובת (וגם במסלול השמור) עד שתשנה.' : 'כל הכתובות המסומנות יקבלו את הסוג הזה. כמות לכל כתובת — אחר כך ב-🏷 של כל אחת.',
    kind: cur,
    parts: one ? (partsOf(one).length > 1 ? partsOf(one).map(p=> ({ label: partLabel(p), qty: p.qty })) : [{ qty: one.qty }]) : null,
    details: one ? '' : null,
    onSave: ({kind, qtys, details})=>{
      sts.forEach(st=> applyStopKind(st, kind, one ? qtys : null, one ? details : null));
      persistKey('deliveryLog', state.deliveryLog || []);
      persistTodayRoute(); syncOpenSavedRoute(); renderResult();
      toast(one ? `נשמר: ${kindChoiceLabel(kind)}${qtys[0] != null ? ' · ' + qtys.filter(q=> q != null).reduce((a,b)=> a+b, 0) : ''} ✓` : `${sts.length} כתובות הוגדרו "${kindChoiceLabel(kind)}" ✓`);
    } });
}
document.addEventListener('change', (e)=>{ if (e.target && e.target.id === 'onlyUndefToggle') renderStopList(); });
document.addEventListener('click', (e)=>{
  const b = e.target && e.target.closest && e.target.closest('#undefBulkBtn'); if (!b) return;
  const idx = state.stops.map((s,i)=> isUndefinedStop(s) ? i : -1).filter(i=> i >= 0);
  if (!idx.length){ toast('אין כתובות לא מוגדרות'); return; }
  openDefineStops(idx);
});
document.addEventListener('click', (e)=>{
  const b = e.target && e.target.closest && e.target.closest('#addCatBtn'); if (!b) return;
  const c = addCategory(els('newCatLabel').value, els('newCatPrice').value);
  if (c){ els('newCatLabel').value = ''; els('newCatPrice').value = ''; renderReport(); }
});

/* ---------- joining addresses of the same building ----------
   Two (or more) stops that are really the same building become ONE stop
   ("one box") holding every delivery. Each delivery stays its own line in
   the monthly report — paid separately. "✂ הפרד" undoes it. */
function stopAsParts(st){
  if (st.parts && st.parts.length) return st.parts.map(p=> ({ ...p, srcRaw: p.srcRaw || st.raw }));
  const notes = [st.name, st.notes].filter(Boolean).join(' · ') || null;
  return [{ notes, qty: st.qty ?? null, qtyLabel: st.qtyLabel || null, kind: st.tehilim ? 'tehilim' : (st.kind || null),
    price: st.chargedPrice != null ? st.chargedPrice : (st.basePrice ?? null), srcRaw: st.raw, srcId: st.id, actionNote: st.actionNote || null }];
}
function canJoin(sts){
  const marked = sts.filter(s=> s.deliveryStatus && s.deliveryStatus !== 'ממתין');
  if (marked.length){ toast(`"${displayAddr(marked[0].raw)}" כבר מסומנת ${marked[0].deliveryStatus} — בטל קודם את הסימון ואז אחד`); return false; }
  return true;
}
function joinStopsInRoute(ids){
  const sts = state.stops.filter(s=> ids.includes(s.id));
  if (sts.length < 2 || !canJoin(sts)) return false;
  const A = sts[0];
  const parts = sts.flatMap(stopAsParts);
  A.parts = parts;
  const units = new Set(parts.map(p=> qtyUnit({ qtyLabel: p.qtyLabel || (p.kind ? partUnit(p.kind) : '') })));
  A.qty = units.size === 1 && parts.every(p=> p.qty != null) ? parts.reduce((x,p)=> x + (+p.qty||0), 0) : null;
  A.qtyLabel = units.size === 1 ? (parts[0].qtyLabel || null) : null;
  A.kind = null; A.tehilim = false; A.name = null; A.chargedPrice = null; A.basePrice = null;
  A.notes = parts.map(p=> p.notes).filter(Boolean).join(' | ') || null;
  A.actionNote = parts.map(p=> p.actionNote).filter(Boolean).join(' · ') || null;
  A.mergedFrom = sts.flatMap(s=> s.mergedFrom || [{ raw: s.raw, route: '' }]);
  const rest = new Set(sts.slice(1).map(s=> s.id));
  state.stops = state.stops.filter(s=> !rest.has(s.id));
  return true;
}
function splitStopInRoute(st){
  if (!st || !st.parts || !canJoin([st])) return 0;
  const groups = new Map(); st.parts.forEach(p=>{ const k = p.srcRaw || st.raw; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(p); });
  if (groups.size < 2) return 0;
  const pieces = [...groups.entries()].map(([raw, ps], k)=>{
    const ns = { ...st, id: k === 0 ? st.id : (ps[0].srcId || newId()), raw, parts: ps.length > 1 ? ps : null, mergedFrom: (st.mergedFrom || []).filter(m=> m.raw === raw) };
    if (ps.length === 1){ const p = ps[0];
      ns.kind = p.kind === 'tehilim' ? 'regular' : (p.kind || null); ns.tehilim = p.kind === 'tehilim';
      ns.qty = p.qty ?? null; ns.qtyLabel = p.qtyLabel || null; ns.notes = p.notes || null; ns.basePrice = p.price ?? null; ns.actionNote = p.actionNote || null; }
    else { const u = new Set(ps.map(p=> qtyUnit({ qtyLabel: p.qtyLabel }))); ns.qty = u.size === 1 && ps.every(p=> p.qty != null) ? ps.reduce((x,p)=> x + (+p.qty||0), 0) : null;
      ns.qtyLabel = u.size === 1 ? ps[0].qtyLabel : null; ns.kind = null; ns.notes = ps.map(p=> p.notes).filter(Boolean).join(' | '); }
    return ns;
  });
  const i = state.stops.indexOf(st);
  state.stops.splice(i, 1, ...pieces);
  return pieces.length;
}
// groups of not-yet-marked stops that are the same building
function findDuplicateStops(){
  const free = state.stops.filter(s=> !s.deliveryStatus || s.deliveryStatus === 'ממתין');
  const used = new Set(), groups = [];
  free.forEach((a, i)=>{
    if (used.has(a.id)) return;
    const g = [a];
    free.slice(i+1).forEach(b=>{ if (!used.has(b.id) && sameAddress({ raw: a.raw }, { raw: b.raw })) g.push(b); });
    if (g.length > 1){ g.forEach(x=> used.add(x.id)); groups.push(g); }
  });
  return groups;
}
async function afterJoinChange(msg){
  state.routeIsManual = true;
  renderResult();
  try { if (!state.offline && navigator.onLine !== false) await recomputeRouteGeometry(); } catch(e){}
  await persistTodayRoute(); await syncOpenSavedRoute(); renderResult(); rememberManualOrder();
  toast(msg);
}
function openJoinStop(idx){
  const st = state.stops[idx]; if (!st) return;
  const old = document.getElementById('joinOverlay'); if (old) old.remove();
  const ov = document.createElement('div'); ov.id = 'joinOverlay';
  ov.style.cssText = 'position:fixed;top:0;right:0;bottom:0;left:0;z-index:340;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;padding:12px;';
  const srcs = new Set((st.parts || []).map(p=> p.srcRaw || st.raw));
  const dist = s=> (st.lat != null && s.lat != null) ? haversineMeters(st.lat, st.lon, s.lat, s.lon) : Infinity;
  const others = state.stops.map((s,i)=> ({ s, i })).filter(x=> x.s !== st)
    .map(x=> ({ ...x, same: sameAddress({ raw: st.raw }, { raw: x.s.raw }), d: dist(x.s) }))
    .sort((a,b)=> (b.same - a.same) || (a.d - b.d)).slice(0, 25);
  const fmtD = d=> d === Infinity ? '' : d < 1000 ? Math.round(d) + ' מ\'' : (d/1000).toFixed(1) + ' ק"מ';
  ov.innerHTML = `<div class="card move-dialog" style="max-height:92vh;overflow:auto">
      <h2>🔗 ${idx+1}. ${escapeHtml(displayAddr(st.raw))}</h2>
      <p class="hint">סמן את הכתובות שהן <b>אותו בנין</b> — הן יהפכו לקוביה אחת עם כל המשלוחים. <b>כל משלוח נספר לתשלום בנפרד</b> בדוח החודשי.</p>
      ${srcs.size > 1 ? `<button class="btn btn-secondary btn-block" id="jnSplit" type="button" style="margin-bottom:10px">✂ הפרד בחזרה ל-${srcs.size} כתובות (${[...srcs].map(r=> escapeHtml(displayAddr(r))).join(' / ')})</button>` : ''}
      <div class="join-list">${others.map(x=> `<label class="check-row join-row${x.same ? ' same' : ''}"><input type="checkbox" value="${x.s.id}" ${x.same ? 'checked' : ''}>
          <span><b>${x.i+1}.</b> ${escapeHtml(displayAddr(x.s.raw))} ${x.same ? '<span class="badge badge-amber">אותה כתובת</span>' : ''} <small class="hint" style="margin:0">${fmtD(x.d)}${x.s.deliveryStatus && x.s.deliveryStatus !== 'ממתין' ? ' · ' + x.s.deliveryStatus : ''}</small></span></label>`).join('')}</div>
      <div class="row" style="gap:8px;margin-top:10px">
        <button class="btn btn-primary" id="jnDo" style="flex:2">🔗 אחד לקוביה אחת</button>
        <button class="btn btn-ghost" id="jnCancel" style="flex:1">ביטול</button>
      </div></div>`;
  document.body.appendChild(ov);
  const close = ()=> ov.remove();
  ov.addEventListener('click', e=>{ if (e.target === ov) close(); });
  ov.querySelector('#jnCancel').addEventListener('click', close);
  const sp = ov.querySelector('#jnSplit');
  if (sp) sp.addEventListener('click', async ()=>{ const n = splitStopInRoute(st); if (!n) return; close(); await afterJoinChange(`הופרד ל-${n} כתובות ✓`); });
  ov.querySelector('#jnDo').addEventListener('click', async ()=>{
    const ids = [...ov.querySelectorAll('.join-list input:checked')].map(x=> x.value);
    if (!ids.length){ toast('סמן לפחות כתובת אחת לאיחוד'); return; }
    if (!joinStopsInRoute([st.id, ...ids])) return;
    close();
    await afterJoinChange(`אוחדו ${ids.length + 1} כתובות לקוביה אחת — ${deliveryCount(st)} משלוחים, כל אחד נספר לתשלום ✓`);
  });
}
document.addEventListener('click', async (e)=>{
  const b = e.target && e.target.closest && e.target.closest('#joinDupsBtn'); if (!b) return;
  const groups = findDuplicateStops();
  if (!groups.length){ toast('אין כתובות זהות לאיחוד'); return; }
  const list = groups.map(g=> '• ' + g.map(s=> displayAddr(s.raw)).join(' + ')).join('\n');
  if (!confirm(`לאחד לקוביה אחת:\n\n${list}\n\nכל משלוח ימשיך להיספר לתשלום בנפרד. (אפשר להפריד בחזרה ב-🔗)`)) return;
  let n = 0; groups.forEach(g=>{ if (joinStopsInRoute(g.map(s=> s.id))) n++; });
  await afterJoinChange(`אוחדו ${n} בנינים ✓ — כל משלוח נספר בנפרד`);
});

function setTehilim(indices, on){
  const today = ymd();
  indices.forEach(i=>{
    const st = state.stops[i]; if (!st || kindGroup(stopKind(st)) !== 'leaflets') return;
    st.tehilim = !!on;
    (state.deliveryLog || []).forEach(x=>{ if (isKeyOfStop(x.key, st.id, today)) x.kind = on ? 'tehilim' : 'regular'; });
  });
  persistKey('deliveryLog', state.deliveryLog || []);
  persistTodayRoute(); syncOpenSavedRoute(); renderResult();
}
function statusLine(s){
  const t = s.statusAt ? ' · ' + new Date(s.statusAt).toLocaleTimeString('he-IL', {hour:'2-digit', minute:'2-digit'}) : '';
  if (s.deliveryStatus === 'נמסר') return `<div class="status-line ok">✓ נמסר${t}</div>`;
  if (s.deliveryStatus === 'לא נמסר') return `<div class="status-line bad">✗ לא נמסר${t}</div>`;
  return '';
}
function statusCounts(){
  const done = state.stops.filter(s=> s.deliveryStatus==='נמסר').length;
  const failed = state.stops.filter(s=> s.deliveryStatus==='לא נמסר').length;
  return { done, failed, left: state.stops.length - done - failed };
}

/* =========================================================================
   MONTHLY TRIP REPORT — every address marked "נמסר" is written to a log
   (date, address, type). The report prices each one:
     • books deliveries — always the books rate (default ₪15)
     • regular deliveries — ₪10, or the special-week rate (₪15) on days that
       fall inside a "special week" the person sets for that month.
   Prices are worked out when the report is shown, so changing the special
   week or the rates later updates the report.
========================================================================= */
const DEFAULT_SETTINGS = { prices: { regular: 10, special: 15, books: 15, tehilim: 15, booklets: 10 }, specialWeeks: [] };
function normalizeSettings(v){
  const s = (v && !Array.isArray(v) && typeof v === 'object') ? v : {};
  return {
    prices: { ...DEFAULT_SETTINGS.prices, ...(s.prices || {}) },
    specialWeeks: Array.isArray(s.specialWeeks) ? s.specialWeeks : [],
    pinFixes: (s.pinFixes && typeof s.pinFixes === 'object' && !Array.isArray(s.pinFixes)) ? s.pinFixes : {},
    orderMemory: Array.isArray(s.orderMemory) ? s.orderMemory : [],
    dividedStreets: Array.isArray(s.dividedStreets) ? s.dividedStreets : ['הרצוג'],
    logTrash: Array.isArray(s.logTrash) ? s.logTrash : [],
    stopTrash: Array.isArray(s.stopTrash) ? s.stopTrash : [],
    // extra delivery types the driver adds himself: [{id, label, price}]
    categories: Array.isArray(s.categories) ? s.categories.filter(c=> c && c.id && c.label) : [],
    // extra payments / refunds of the month: [{id, date, desc, amount, type:'refund'|'bonus'}]
    extras: Array.isArray(s.extras) ? s.extras.filter(x=> x && x.id && x.date) : [],
  };
}
function ymd(d){ d = d || new Date(); return d.getFullYear() + '-' + String(d.getMonth()+1).padStart(2,'0') + '-' + String(d.getDate()).padStart(2,'0'); }
function isBookletsUnit(u){ return /חוברות|חוברת|גליונות/.test(String(u||'')); }
function isBooksStop(stop){
  if (stop && stop.kind) return stop.kind === 'books';
  if (state.routeKind === 'books') return true;
  if (state.routeKind === 'regular') return false;
  return !!(stop.qtyLabel && isBooksUnit(qtyUnit(stop)));
}
function inSpecialWeek(dateStr){
  return (state.settings.specialWeeks || []).some(w=> w.from && w.to && dateStr >= w.from && dateStr <= w.to);
}
// extra categories → kind key "x_<id>"
function customCats(){ return (state.settings && state.settings.categories) || []; }
function customCat(k){ return /^x_/.test(String(k||'')) ? customCats().find(c=> 'x_' + c.id === k) || null : null; }
function isCustomKind(k){ return !!customCat(k); }
function entryKind(e){
  if (isCustomKind(e.kind)) return e.kind;
  if (e.kind === 'books') return 'books';
  if (e.kind === 'booklets') return 'booklets';
  if (e.kind === 'tehilim') return 'tehilim';
  return inSpecialWeek(e.date) ? 'special' : 'regular';
}
// What kind a stop counts as in the report
function stopKind(stop){
  if (stop.kind === 'books' || stop.kind === 'booklets' || isCustomKind(stop.kind)) return stop.kind;
  if (isBooksStop(stop)) return 'books';
  if (!stop.kind && isBookletsUnit(qtyUnit(stop))) return 'booklets';
  return stop.tehilim ? 'tehilim' : 'regular';
}
// kind of ONE delivery inside a stop (a merged stop can hold booklets + leaflets)
function partKind(stop, part){
  let k = part && part.kind;
  if (!k && part && part.qtyLabel) k = isBooksUnit(qtyUnit(part)) ? 'books' : isBookletsUnit(qtyUnit(part)) ? 'booklets' : 'regular';
  if (!k) return stopKind(stop);
  return (k === 'regular' && stop.tehilim) ? 'tehilim' : k;
}
// books / booklets / leaflets are separate groups; switching group resets a hand-typed price
function kindGroup(k){ return isCustomKind(k) ? k : k === 'books' ? 'books' : k === 'booklets' ? 'booklets' : 'leaflets'; }
// A price typed by hand (for the route, or for one delivery) always wins.
function kindPrice(k){ const c = customCat(k); return c ? (+c.price || 0) : (+state.settings.prices[k] || 0); }
function entryPrice(e){ return (e.price != null && e.price !== '') ? (+e.price || 0) : kindPrice(entryKind(e)); }
const KIND_LABEL = { regular: 'רגיל', special: 'שבוע מיוחד', books: 'ספרים', tehilim: 'תהילים + מתנה', booklets: 'חוברות' };
function kindLabel(k){ const c = customCat(k); return c ? c.label : (KIND_LABEL[k] || 'רגיל'); }
function kindText(e){ return e.kind === 'books' ? (packageLabel(entryPrice(e)) || 'ספרים') : kindLabel(entryKind(e)); }
// what the driver picks: the type of a file / an address / a delivery
function kindChoices(){ return [ { k:'regular', l:'📦 עלונים' }, { k:'tehilim', l:'📖 תהילים + מתנה' }, { k:'booklets', l:'📘 חוברות' }, { k:'books', l:'📚 ספרים' },
  ...customCats().map(c=> ({ k:'x_' + c.id, l:'🏷 ' + c.label })) ]; }
function kindChoiceLabel(k){ const c = kindChoices().find(x=> x.k === k); return c ? c.l : kindLabel(k); }
function unitOfKind(k){ const c = customCat(k); return c ? c.label : k === 'booklets' ? 'חוברות' : k === 'books' ? 'ספרים' : 'עלונים'; }

function currentRouteName(){
  if (state.routeName) return state.routeName;
  const sr = state.currentSavedRouteId && state.savedRoutes.find(x=> x.id === state.currentSavedRouteId);
  return sr ? sr.name : 'מסלול ' + new Date().toLocaleDateString('he-IL');
}
/* One payment line per PERSON: an address with 2 families / 2 synagogues
   is 2 deliveries in the report (keys "<stop>|<date>", "<stop>|<date>|p1", …). */
function deliveryCount(stop){ return Math.max(1, partsOf(stop).length); }
function partLabel(p){ const n = notesWithoutPhone(p && p.notes || '').split(' · ').filter(x=> x && !/^(קומה|דירה|יש מעלית|אין מעלית|מתפללים)/.test(x)).slice(0,2).join(' · '); return n; }
function logKeysOf(stop, date){ const base = stop.id + '|' + date; return [...Array(deliveryCount(stop)).keys()].map(k=> k === 0 ? base : base + '|p' + k); }
function isKeyOfStop(key, stopId, date){ const base = stopId + '|' + date; return key === base || String(key).startsWith(base + '|p'); }
function logDelivery(stop, status){
  state.deliveryLog = state.deliveryLog || [];
  const date = ymd();
  if (status === 'נמסר'){
    const parts = partsOf(stop), n = deliveryCount(stop);
    const price = stop.chargedPrice != null ? +stop.chargedPrice : ((state.routePrice != null && state.routePrice !== '') ? +state.routePrice : null);
    logKeysOf(stop, date).forEach((key, k)=>{
      if (state.deliveryLog.some(e=> e.key === key)) return;
      const who = n > 1 ? partLabel(parts[k]) : '';
      const part = parts[k] || {};
      state.deliveryLog.push({ id:newId(), key, date, time: new Date().toTimeString().slice(0,5),
        address: stop.raw + (n > 1 ? ` (${k+1}/${n}${who ? ' · ' + who : ''})` : ''), route: part.route || currentRouteName(), kind: n > 1 ? partKind(stop, part) : stopKind(stop),
        qty: n > 1 ? (part.qty ?? null) : (stop.qty ?? null), note: k === 0 ? (stop.actionNote || null) : null,
        price: stop.chargedPrice != null ? price : (part.price != null ? +part.price : (stop.basePrice != null ? +stop.basePrice : price)) });
    });
  } else {
    // un-marked or "not delivered" → no charge (all the deliveries of this address)
    state.deliveryLog = state.deliveryLog.filter(e=> !isKeyOfStop(e.key, stop.id, date));
  }
  persistKey('deliveryLog', state.deliveryLog);
}
// Fix deliveries already logged as ONE line for an address that had several
// people (before this change): add the missing lines.
function fixMergedDeliveries(){
  const partsById = new Map();
  const add = s=>{ if (s && s.id){ const n = deliveryCount(s); if (n > 1) partsById.set(s.id, s); } };
  (state.stops || []).forEach(add);
  (state.savedRoutes || []).forEach(r=> ((r.snapshot && r.snapshot.stops) || []).forEach(add));
  let added = 0;
  const log = state.deliveryLog || [];
  log.slice().forEach(e=>{
    if (!e.key || e.manual || String(e.key).includes('|p')) return;
    const [id, date] = String(e.key).split('|');
    const st = partsById.get(id); if (!st) return;
    const parts = partsOf(st), n = parts.length;
    if (!e.fixedLater && !/\(1\//.test(e.address || '')){ const w0 = partLabel(parts[0]); e.address = st.raw + ` (1/${n}${w0 ? ' · ' + w0 : ''})`; if (parts[0].qty != null) e.qty = parts[0].qty; }
    for (let k=1;k<n;k++){
      const key = id + '|' + date + '|p' + k;
      if (log.some(x=> x.key === key)) continue;
      const who = partLabel(parts[k]);
      log.push({ ...e, id:newId(), key, address: st.raw + ` (${k+1}/${n}${who ? ' · ' + who : ''})`, qty: parts[k].qty ?? null, note: null, fixedLater: true });
      added++;
    }
  });
  if (added){ state.deliveryLog = log; persistKey('deliveryLog', log); }
  return added;
}

// Books deliveries are packed by size; the amount tells which: ₪15 שקית,
// ₪25 ארגז, ₪30 שתי שקיות, ₪35 שני ארגזים.
const PACKAGE_BY_PRICE = { 15: 'שקית', 25: 'ארגז', 30: 'שתי שקיות', 35: 'שני ארגזים' };
const PACKAGES = [ { label:'שקית', price:15 }, { label:'ארגז', price:25 }, { label:'שתי שקיות', price:30 }, { label:'שני ארגזים', price:35 } ];
function packageLabel(price){ return PACKAGE_BY_PRICE[+price] || ''; }

function reportSection(title, entries, kindCols){
  const byDay = new Map();
  entries.forEach(e=>{
    if (!byDay.has(e.date)) byDay.set(e.date, { n:0, sum:0, cols:{}, routes:new Set() });
    const d = byDay.get(e.date); const k = kindCols.key(e);
    d.n++; d.sum += entryPrice(e); d.cols[k] = (d.cols[k]||0) + 1; if (e.route) d.routes.add(e.route);
  });
  const tot = { n:0, sum:0, cols:{} };
  byDay.forEach(d=>{ tot.n += d.n; tot.sum += d.sum; Object.entries(d.cols).forEach(([k,v])=> tot.cols[k] = (tot.cols[k]||0) + v); });
  const cols = kindCols.list.filter(c=> tot.cols[c.key]); // only columns that have data
  return { title, entries, byDay, tot, cols };
}
function sectionHtml(sec){
  const ex = sec.extras || [], exSum = ex.reduce((a,x)=> a + (+x.amount || 0), 0);
  if (!sec.entries.length) return `<div class="card"><h2>${sec.title}</h2><div class="empty-state"><p>אין משלוחים בחודש הזה.</p></div>${extrasHtml(ex)}</div>`;
  return `<div class="card">
    <h2>${sec.title} — ${sec.tot.n} כתובות · ₪${sec.tot.sum.toLocaleString('he-IL')}${ex.length ? ` · <span style="color:var(--accent,#3fa89f)">סה"כ כולל תוספות ₪${(sec.tot.sum + exSum).toLocaleString('he-IL')}</span>` : ''}</h2>
    <div class="stat-grid">${sec.cols.map(c=>`<div class="stat-box"><div class="num">${sec.tot.cols[c.key]}</div><div class="lbl">${c.label}</div></div>`).join('')}
      <div class="stat-box"><div class="num">₪${sec.tot.sum.toLocaleString('he-IL')}</div><div class="lbl">סה"כ</div></div></div>
    <div style="overflow-x:auto;margin-top:12px"><table class="report-table">
      <thead><tr><th>תאריך</th><th>מסלול</th>${sec.cols.map(c=>`<th>${c.label}</th>`).join('')}<th>סכום</th></tr></thead>
      <tbody>${[...sec.byDay.entries()].map(([day,d])=>`<tr><td>${fmtDay(day)}</td><td>${escapeHtml([...d.routes].join(', '))}</td>${sec.cols.map(c=>`<td>${d.cols[c.key]||''}</td>`).join('')}<td><b>₪${d.sum}</b></td></tr>`).join('')}</tbody>
      <tfoot><tr><td colspan="2">סה"כ</td>${sec.cols.map(c=>`<td>${sec.tot.cols[c.key]}</td>`).join('')}<td><b>₪${sec.tot.sum.toLocaleString('he-IL')}</b></td></tr></tfoot>
    </table></div>${extrasHtml(ex)}${ex.length ? `<div style="margin-top:8px;font-weight:800">סה"כ כולל תוספות: ₪${(sec.tot.sum + exSum).toLocaleString('he-IL')}</div>` : ''}</div>`;
}
const REGULAR_COLS = { key: (e)=> entryKind(e),
  list: [ { key:'regular', label:'רגיל' }, { key:'special', label:'שבוע מיוחד' }, { key:'tehilim', label:'תהילים + מתנה' } ] };
const CUSTOM_COLS = { key: (e)=> e.kind, get list(){ return customCats().map(c=> ({ key:'x_' + c.id, label: `${c.label} (₪${c.price})` })); } };
const BOOKLETS_COLS = { key: ()=> 'booklets', list: [ { key:'booklets', label:'חוברות' } ] };
const BOOKS_COLS = { key: (e)=> packageLabel(entryPrice(e)) || ('₪' + entryPrice(e)),
  get list(){ return [ ...PACKAGES.map(p=>({ key:p.label, label:`${p.label} (₪${p.price})` })),
    ...[...new Set((state.lastBooksEntries||[]).map(e=> entryPrice(e)).filter(p=> !PACKAGE_BY_PRICE[p]))].map(p=>({ key:'₪'+p, label:'₪'+p })) ]; } };

function renderReport(){
  const monthEl = els('reportMonth');
  if (!monthEl.value) monthEl.value = ymd().slice(0,7);
  const month = monthEl.value;
  const P = state.settings.prices;
  els('priceRegular').value = P.regular; els('priceSpecial').value = P.special; els('priceBooks').value = P.books;
  if (els('priceTehilim')) els('priceTehilim').value = P.tehilim;
  if (els('priceBooklets')) els('priceBooklets').value = P.booklets;

  const weeks = (state.settings.specialWeeks || []).map((w,i)=>({...w, i})).filter(w=> (w.from||'').slice(0,7) === month || (w.to||'').slice(0,7) === month);
  els('specialWeeksList').innerHTML = weeks.length
    ? weeks.map(w=> `<span class="chip">${fmtDay(w.from)} – ${fmtDay(w.to)} <button data-delweek="${w.i}" title="מחק">×</button></span>`).join('')
    : '<span class="hint" style="margin:0">לא הוגדר שבוע מיוחד בחודש הזה</span>';
  els('specialWeeksList').querySelectorAll('[data-delweek]').forEach(b=> b.addEventListener('click', ()=>{
    state.settings.specialWeeks.splice(+b.dataset.delweek, 1);
    persistKey('settings', state.settings); renderReport();
  }));

  const all = (state.deliveryLog || []).filter(e=> (e.date||'').slice(0,7) === month)
    .sort((a,b)=> (a.date+(a.time||'')).localeCompare(b.date+(b.time||'')));
  const regular = all.filter(e=> e.kind !== 'books' && e.kind !== 'booklets' && !isCustomKind(e.kind));
  const books = all.filter(e=> e.kind === 'books');
  const booklets = all.filter(e=> e.kind === 'booklets');
  const customs = all.filter(e=> isCustomKind(e.kind));
  state.lastBooksEntries = books;
  const secR = reportSection('📦 משלוחים רגילים (עלונים)', regular, REGULAR_COLS);
  const secB = reportSection('📚 משלוחי ספרים', books, BOOKS_COLS);
  const secK = reportSection('📘 משלוחי חוברות', booklets, BOOKLETS_COLS);
  const secX = reportSection('🏷 קטגוריות נוספות', customs, CUSTOM_COLS);
  const extras = (state.settings.extras || []).filter(x=> (x.date || '').slice(0,7) === month).sort((a,b)=> a.date.localeCompare(b.date));
  const extrasSum = extras.reduce((a,x)=> a + (+x.amount || 0), 0);
  const grand = secR.tot.sum + secB.tot.sum + secK.tot.sum + secX.tot.sum + extrasSum;
  renderExtras(extras, extrasSum);
  const exFor = k=> extras.filter(x=> (x.report || 'general') === k);
  secR.extras = exFor('regular'); secB.extras = exFor('books'); secK.extras = exFor('booklets'); secX.extras = exFor('custom');
  const extrasGeneral = exFor('general');

  if (els('reportGrand')) els('reportGrand').innerHTML = `💰 סה"כ לחודש: <b>₪${grand.toLocaleString('he-IL')}</b>`
    + (extras.length ? ` <span class="rg-sub">(משלוחים ₪${(grand - extrasSum).toLocaleString('he-IL')} + תוספות והחזרים ₪${extrasSum.toLocaleString('he-IL')})</span>` : '');
  els('reportTotals').innerHTML = `
    <div class="stat-box"><div class="num">${all.length}</div><div class="lbl">כתובות שנמסרו</div></div>
    <div class="stat-box"><div class="num">₪${secR.tot.sum.toLocaleString('he-IL')}</div><div class="lbl">רגילים (${secR.tot.n})</div></div>
    <div class="stat-box"><div class="num">₪${secB.tot.sum.toLocaleString('he-IL')}</div><div class="lbl">ספרים (${secB.tot.n})</div></div>
    ${secK.tot.n ? `<div class="stat-box"><div class="num">₪${secK.tot.sum.toLocaleString('he-IL')}</div><div class="lbl">חוברות (${secK.tot.n})</div></div>` : ''}
    ${secX.cols.map(c=> { const es = customs.filter(e=> e.kind === c.key), sum = es.reduce((a,e)=> a + entryPrice(e), 0);
      return `<div class="stat-box"><div class="num">₪${sum.toLocaleString('he-IL')}</div><div class="lbl">${escapeHtml(customCat(c.key).label)} (${es.length})</div></div>`; }).join('')}
    ${extras.length ? `<div class="stat-box"><div class="num">₪${extrasSum.toLocaleString('he-IL')}</div><div class="lbl">💰 תוספות והחזרים (${extras.length})</div></div>` : ''}
    <div class="stat-box"><div class="num">₪${grand.toLocaleString('he-IL')}</div><div class="lbl">סה"כ לחודש</div></div>`;
  const show = els('reportShow') ? els('reportShow').value : 'all';
  els('reportTable').innerHTML = (show === 'all' || show === 'regular' ? sectionHtml(secR) : '') + (show === 'all' || show === 'books' ? sectionHtml(secB) : '')
    + ((show === 'all' && (secK.tot.n || secK.extras.length)) || show === 'booklets' ? sectionHtml(secK) : '')
    + ((show === 'all' && (secX.tot.n || secX.extras.length)) || show === 'custom' ? sectionHtml(secX) : '')
    + (show === 'all' && extrasGeneral.length ? `<div class="card">${extrasHtml(extrasGeneral, 'תוספות והחזרים כלליים')}</div>` : '');

  let detailEntries = show === 'books' ? books : show === 'regular' ? regular : show === 'booklets' ? booklets : show === 'custom' ? customs : all;
  // the type lists (filter, manual add, bulk change) include the extra categories
  if (els('rfKind')){ const el = els('rfKind'), cur = el.value;
    el.innerHTML = '<option value="">הכל</option><option value="regular">📦 עלונים רגיל</option><option value="special">⭐ שבוע מיוחד</option><option value="tehilim">📖 תהילים + מתנה</option><option value="booklets">📘 חוברות</option><option value="books">📚 ספרים</option>'
      + customCats().map(c=> `<option value="x_${c.id}">🏷 ${escapeHtml(c.label)}</option>`).join('');
    el.value = [...el.options].some(o=> o.value === cur) ? cur : ''; }
  if (els('manualKind')){ const el = els('manualKind'), cur = el.value || 'regular';
    el.innerHTML = kindChoices().map(c=> `<option value="${c.k}">${escapeHtml(c.l)}</option>`).join(''); el.value = [...el.options].some(o=> o.value === cur) ? cur : 'regular'; }
  if (els('bulkKindBtns')) els('bulkKindBtns').innerHTML = kindChoices().map(c=> `<button class="btn btn-secondary" data-bulkkind="${c.k}" type="button">${escapeHtml(c.l)}</button>`).join('');
  renderCategories();
  // filters — pick a group (kind / route / day / text) to change it all at once
  const fillSel = (id, values, fmt)=>{ const el = els(id); if (!el) return; const cur = el.value;
    el.innerHTML = '<option value="">הכל</option>' + values.map(v=>`<option value="${escapeHtml(v)}">${escapeHtml(fmt ? fmt(v) : v)}</option>`).join('');
    el.value = values.includes(cur) ? cur : ''; };
  fillSel('rfRoute', [...new Set(all.map(e=> e.route || ''))].filter(Boolean).sort());
  fillSel('rfDay', [...new Set(all.map(e=> e.date))].sort(), fmtDay);
  const fK = els('rfKind') ? els('rfKind').value : '', fR = els('rfRoute') ? els('rfRoute').value : '',
        fD = els('rfDay') ? els('rfDay').value : '', fT = els('rfText') ? els('rfText').value.trim() : '';
  detailEntries = detailEntries.filter(e=> (!fK || ((fK === 'books' || fK === 'booklets' || isCustomKind(fK)) ? e.kind === fK : e.kind !== 'books' && e.kind !== 'booklets' && entryKind(e) === fK))
    && (!fR || e.route === fR) && (!fD || e.date === fD)
    && (!fT || (e.address||'').includes(fT) || (e.note||'').includes(fT)));
  if (els('reportSelAllLbl')) els('reportSelAllLbl').textContent = `סמן את כל ${detailEntries.length} המוצגים`;
  els('reportDetails').innerHTML = detailEntries.map(e=> {
    const pk = e.kind === 'books' ? packageLabel(entryPrice(e)) : '';
    return `
    <div class="saved-route-row report-row ${reportSel.has(e.id)?'sel':''}">
      <input type="checkbox" class="report-sel" data-sel="${e.id}" ${reportSel.has(e.id)?'checked':''}>
      <div style="flex:1;min-width:0"><div class="saved-route-name">${escapeHtml(e.address)}${pk?` <span class="badge badge-accent">${pk}</span>`:''}${e.qty!=null?` <span class="badge">${e.qty}</span>`:''}</div>
        <div class="saved-route-sub">${fmtDay(e.date)} ${e.time||''} · ${escapeHtml(e.route||'')} · ${e.kind==='books'?'ספרים':escapeHtml(kindLabel(entryKind(e)))}${e.qty!=null ? ' · '+e.qty+' '+escapeHtml(unitOfKind(e.kind)) : ''} · <b>₪${entryPrice(e)}</b>${e.price!=null?' (ידני)':''}${e.manual?' · נוסף ידנית':''}</div>
        ${e.note?`<div class="stop-notes">📝 ${escapeHtml(e.note)}</div>`:''}</div>
      <div style="display:flex;gap:6px">
      <button class="btn btn-secondary report-edit" data-editlog="${e.id}" title="ערוך">✏️ ערוך</button>
      <button class="btn btn-secondary report-edit" data-duplog="${e.id}" title="הוסף עוד משלוח לאותה כתובת">➕ שכפל</button>
      <button class="icon-btn" data-dellog="${e.id}" title="מחק מהדוח"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg></button></div>
    </div>`; }).join('') || '<div class="empty-state"><p>אין משלוחים להצגה.</p></div>';
  els('reportDetails').querySelectorAll('[data-editlog]').forEach(b=> b.addEventListener('click', ()=>{
    const e = state.deliveryLog.find(x=> x.id === b.dataset.editlog); if (e) openLogEdit(e);
  }));
  // selection for bulk changes
  const visibleIds = detailEntries.map(e=> e.id);
  [...reportSel].forEach(id=>{ if (!visibleIds.includes(id)) reportSel.delete(id); });
  const updSel = ()=>{
    els('reportSelCount').textContent = reportSel.size ? `${reportSel.size} מסומנים` : '';
    els('reportBulkBar').classList.toggle('active', reportSel.size > 0);
    els('reportSelAll').checked = visibleIds.length > 0 && reportSel.size === visibleIds.length;
  };
  els('reportDetails').querySelectorAll('.report-row').forEach(row=> row.addEventListener('click', (ev)=>{
    if (ev.target.closest('button, input, a')) return;
    const c = row.querySelector('[data-sel]'); if (!c) return;
    c.checked = !c.checked; c.dispatchEvent(new Event('change'));
  }));
  els('reportDetails').querySelectorAll('[data-sel]').forEach(c=> c.addEventListener('change', ()=>{
    if (c.checked) reportSel.add(c.dataset.sel); else reportSel.delete(c.dataset.sel);
    c.closest('.report-row').classList.toggle('sel', c.checked); updSel();
  }));
  els('reportSelAll').onchange = ()=>{ if (els('reportSelAll').checked) visibleIds.forEach(id=> reportSel.add(id)); else reportSel.clear(); renderReport(); };
  updSel();
  els('reportDetails').querySelectorAll('[data-dellog]').forEach(b=> b.addEventListener('click', ()=>{
    if (!confirm('למחוק את המשלוח הזה מהדוח? (אפשר לשחזר אחר כך)')) return;
    trashLogEntries([b.dataset.dellog]); renderReport(); toast('נמחק · אפשר לשחזר למטה ב"משלוחים שנמחקו"');
  }));
  els('reportDetails').querySelectorAll('[data-duplog]').forEach(b=> b.addEventListener('click', ()=>{
    const e = state.deliveryLog.find(x=> x.id === b.dataset.duplog); if (!e) return;
    const copy = { ...e, id:newId(), key:'manual|'+newId(), manual:true, note:null, edited:true };
    state.deliveryLog.push(copy); persistKey('deliveryLog', state.deliveryLog);
    renderReport(); toast('נוסף עוד משלוח לאותה כתובת ✓ — אפשר לערוך אותו ב-✏️');
  }));
  renderLogTrash();
  state.lastReport = { month, secR, secB, secK, secX, grand, extras, extrasSum, extrasGeneral };
}

/* ---------- recycle bins: nothing deleted is lost ---------- */
const TRASH_DAYS = 90, TRASH_MAX = 300;
function pushTrash(kind, items){
  const now = Date.now();
  const list = (state.settings[kind] || []).filter(x=> now - (x.trashedAt||0) < TRASH_DAYS*864e5);
  items.forEach(it=> list.unshift({ ...it, trashedAt: now }));
  state.settings[kind] = list.slice(0, TRASH_MAX);
  persistKey('settings', state.settings);
}
function trashLogEntries(ids){
  const set = new Set(ids);
  const gone = (state.deliveryLog || []).filter(e=> set.has(e.id));
  state.deliveryLog = (state.deliveryLog || []).filter(e=> !set.has(e.id));
  pushTrash('logTrash', gone.map(e=> ({ entry: e })));
  persistKey('deliveryLog', state.deliveryLog);
  return gone.length;
}
function renderLogTrash(){
  const box = els('reportTrash'); if (!box) return;
  const list = state.settings.logTrash || [];
  if (!list.length){ box.innerHTML = ''; return; }
  box.innerHTML = `<details class="trash-box"><summary>🗑 משלוחים שנמחקו מהדוח (${list.length}) — אפשר לשחזר</summary>
    ${list.slice(0, 120).map((t,i)=>`<div class="saved-route-row"><div><div class="saved-route-name">${escapeHtml(t.entry.address||'')}</div>
      <div class="saved-route-sub">${fmtDay(t.entry.date)} · ${escapeHtml(t.entry.route||'')} · ${t.fromBackup ? 'נמצא בגיבוי מ-' : 'נמחק '}${new Date(t.trashedAt).toLocaleDateString('he-IL')}</div></div>
      <button class="btn btn-secondary" data-restorelog="${i}">↩ שחזר</button></div>`).join('')}</details>`;
  box.querySelectorAll('[data-restorelog]').forEach(b=> b.addEventListener('click', ()=>{
    const i = +b.dataset.restorelog; const t = state.settings.logTrash[i]; if (!t) return;
    state.deliveryLog.push(t.entry); state.settings.logTrash.splice(i, 1);
    persistKey('deliveryLog', state.deliveryLog); persistKey('settings', state.settings);
    els('reportMonth').value = (t.entry.date||'').slice(0,7) || els('reportMonth').value;
    renderReport(); toast('המשלוח הוחזר לדוח ✓');
    const tb = els('reportTrash').querySelector('details'); if (tb) tb.open = true;
  }));
}
function renderStopTrash(){
  const box = els('stopTrash'); if (!box) return;
  const list = state.settings.stopTrash || [];
  if (!list.length){ box.innerHTML = ''; return; }
  box.innerHTML = `<details class="trash-box"><summary>🗑 כתובות שהוסרו מהמסלול (${list.length}) — אפשר להחזיר</summary>
    ${list.slice(0, 80).map((t,i)=>`<div class="saved-route-row"><div><div class="saved-route-name">${escapeHtml(t.stop.raw||'')}</div>
      <div class="saved-route-sub">${escapeHtml(t.route||'')} · ${t.fromBackup ? 'נמצא בגיבוי מ-' : 'הוסר '}${new Date(t.trashedAt).toLocaleDateString('he-IL')}</div></div>
      <button class="btn btn-secondary" data-restorestop="${i}">↩ החזר למסלול</button></div>`).join('')}</details>`;
  box.querySelectorAll('[data-restorestop]').forEach(b=> b.addEventListener('click', async ()=>{
    const i = +b.dataset.restorestop; const t = state.settings.stopTrash[i]; if (!t) return;
    const st = { ...t.stop };
    if (state.stops.some(x=> x.id === st.id)) st.id = newId();
    const at = (st.lat != null && state.start) ? bestInsertIndex(st) : state.stops.length;
    state.stops.splice(at, 0, st);
    state.settings.stopTrash.splice(i, 1); persistKey('settings', state.settings);
    try { if (!state.offline && navigator.onLine !== false) await recomputeRouteGeometry(); } catch(e){}
    await persistTodayRoute(); syncOpenSavedRoute(); renderResult();
    toast(`הכתובת הוחזרה למסלול (מקום ${at+1}) ✓`);
  }));
}

/* ---------- editing deliveries in the monthly report ---------- */

function openLogEdit(e){
  const old = document.getElementById('logEditOverlay'); if (old) old.remove();
  const ov = document.createElement('div');
  ov.id = 'logEditOverlay';
  ov.style.cssText = 'position:fixed;top:0;right:0;bottom:0;left:0;z-index:330;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;padding:12px;';
  const curKind = (['books','tehilim','booklets'].includes(e.kind) || isCustomKind(e.kind)) ? e.kind : 'regular';
  ov.innerHTML = `
    <div class="card log-edit-card">
      <h2>✏️ עריכת משלוח בדוח</h2>
      ${(()=>{ const others = [...reportSel].filter(id=> id !== e.id).length;
        return others ? `<label class="check-row multi-edit-note"><input type="checkbox" id="leAll" checked> להחיל את השינויים על כל <b>${others + 1}</b> המשלוחים המסומנים (סוג, סכום, מסלול, תאריך, כמות, הערה — רק מה ששינית כאן)</label>` : ''; })()}
      <label class="field-label">סוג המשלוח</label>
      <div class="kind-pick">${kindChoices().map(c=>`<button type="button" class="btn ${c.k===curKind?'btn-primary':'btn-secondary'}" data-k="${c.k}">${c.l}</button>`).join('')}</div>
      <div id="lePkgs" class="row" style="gap:6px;margin:8px 0;${curKind==='books'?'':'display:none'}">${PACKAGES.map(p=>`<button type="button" class="btn btn-secondary le-pkg" data-p="${p.price}" style="min-width:0;padding:8px 6px">${p.label}<br><small>₪${p.price}</small></button>`).join('')}</div>
      <div class="field"><label class="field-label">כתובת</label><input type="text" id="leAddr"></div>
      <div class="row" style="gap:8px">
        <div class="field" style="flex:1"><label class="field-label">תאריך</label><input type="date" id="leDate"></div>
        <div class="field" style="flex:1"><label class="field-label">שעה</label><input type="time" id="leTime"></div>
      </div>
      <div class="field"><label class="field-label">מסלול</label><input type="text" id="leRoute"></div>
      <div class="row" style="gap:8px">
        <div class="field" style="flex:1"><label class="field-label">סכום (₪) — ריק = לפי המחיר הקבוע</label><input type="number" id="lePrice" min="0" step="0.5" inputmode="decimal"></div>
        <div class="field" style="flex:1"><label class="field-label">כמות</label><input type="number" id="leQty" min="0" inputmode="numeric"></div>
      </div>
      <div class="field"><label class="field-label">הערה</label><textarea id="leNote" style="min-height:60px"></textarea></div>
      <div class="row">
        <button class="btn btn-primary" id="leSave">שמור</button>
        <button class="btn btn-secondary" id="leCancel">ביטול</button>
      </div>
    </div>`;
  document.body.appendChild(ov);
  let kind = curKind;
  const $ = id=> document.getElementById(id);
  $('leAddr').value = e.address || ''; $('leDate').value = e.date || ''; $('leTime').value = e.time || '';
  $('leRoute').value = e.route || ''; $('lePrice').value = e.price != null ? e.price : '';
  $('leQty').value = e.qty != null ? e.qty : ''; $('leNote').value = e.note || '';
  const autoHint = ()=>{ $('lePrice').placeholder = 'אוטומטי: ₪' + entryPrice({ ...e, kind, price:null }); };
  autoHint();
  ov.querySelectorAll('[data-k]').forEach(b=> b.addEventListener('click', ()=>{
    const was = kind; kind = b.dataset.k;
    ov.querySelectorAll('[data-k]').forEach(x=>{ x.classList.toggle('btn-primary', x===b); x.classList.toggle('btn-secondary', x!==b); });
    $('lePkgs').style.display = kind === 'books' ? '' : 'none';
    // switching between books and leaflets: the old amount belonged to the old kind
    if (kindGroup(was) !== kindGroup(kind)) $('lePrice').value = '';
    autoHint();
  }));
  ov.querySelectorAll('.le-pkg').forEach(b=> b.addEventListener('click', ()=>{ $('lePrice').value = b.dataset.p; }));
  const close = ()=> ov.remove();
  $('leCancel').addEventListener('click', close);
  ov.addEventListener('click', ev=>{ if (ev.target === ov) close(); });
  $('leSave').addEventListener('click', ()=>{
    const addr = $('leAddr').value.trim(); const date = $('leDate').value;
    if (!addr || !date){ toast('צריך כתובת ותאריך'); return; }
    const pv = $('lePrice').value.trim(), qv = $('leQty').value.trim();
    const nv = {
      date, time: $('leTime').value || '', route: $('leRoute').value.trim(), kind,
      price: pv === '' ? null : Math.max(0, parseFloat(pv) || 0),
      qty: qv === '' ? null : Math.max(0, parseInt(qv, 10) || 0),
      note: $('leNote').value.trim() || null,
    };
    // what actually changed in this dialog
    const before = { date:e.date, time:e.time||'', route:e.route||'', kind:curKind, price:e.price ?? null, qty:e.qty ?? null, note:e.note || null };
    const changed = Object.keys(nv).filter(k=> String(nv[k] ?? '') !== String(before[k] ?? ''));
    // switching books <-> leaflets: the old amount belonged to the old kind
    if (changed.includes('kind') && kindGroup(curKind) !== kindGroup(kind) && !changed.includes('price')) changed.push('price');
    e.address = addr;
    Object.assign(e, nv); e.edited = true;
    let n = 1;
    const allEl = $('leAll');
    if (allEl && allEl.checked && changed.length){
      state.deliveryLog.forEach(x=>{
        if (x === e || !reportSel.has(x.id)) return;
        changed.forEach(k=>{ if (k !== 'time') x[k] = nv[k]; });
        x.edited = true; n++;
      });
      reportSel.clear();
    }
    persistKey('deliveryLog', state.deliveryLog);
    close(); renderReport(); toast(n > 1 ? `${n} משלוחים עודכנו ✓` : 'המשלוח עודכן בדוח ✓');
  });
}
(function wireReportBulk(){
  if (!els('reportBulkBar')) return;
  ['rfKind','rfRoute','rfDay'].forEach(id=> els(id).addEventListener('change', ()=>{ reportSel.clear(); renderReport(); }));
  let tt = null; els('rfText').addEventListener('input', ()=>{ clearTimeout(tt); tt = setTimeout(()=>{ reportSel.clear(); renderReport(); }, 300); });
  const applyBulk = (desc, fn)=>{
    if (!reportSel.size){ toast('סמן קודם משלוחים ברשימה'); return; }
    if (!confirm(`${desc} — ל-${reportSel.size} המשלוחים המסומנים?`)) return;
    state.deliveryLog.forEach(e=>{ if (reportSel.has(e.id)){ fn(e); e.edited = true; } });
    persistKey('deliveryLog', state.deliveryLog);
    const n = reportSel.size; reportSel.clear(); renderReport(); toast(`${n} משלוחים עודכנו ✓`);
  };
  els('bulkPriceBtn').addEventListener('click', ()=>{
    const v = els('bulkPrice').value.trim();
    applyBulk(v === '' ? 'להחזיר את הסכום למחיר הקבוע' : `לקבוע סכום ₪${v}`, e=>{ e.price = v === '' ? null : Math.max(0, parseFloat(v) || 0); });
  });
  els('bulkRouteBtn').addEventListener('click', ()=>{
    const v = els('bulkRoute').value.trim(); if (!v){ toast('כתוב שם מסלול'); return; }
    applyBulk(`לשנות את שם המסלול ל"${v}"`, e=>{ e.route = v; });
  });
  els('bulkDateBtn').addEventListener('click', ()=>{
    const v = els('bulkDate').value; if (!v){ toast('בחר תאריך'); return; }
    applyBulk(`להעביר לתאריך ${fmtDay(v)}`, e=>{ e.date = v; });
  });
  document.addEventListener('click', ev=>{ const b = ev.target.closest && ev.target.closest('[data-bulkkind]'); if (!b) return;
    if (!reportSel.size){ toast('סמן קודם כתובות ברשימה'); return; }
    const k = b.dataset.bulkkind, label = kindChoiceLabel(k);
    if (!confirm(`לשנות ${reportSel.size} משלוחים ל"${label}"?\nהסכום שלהם יחושב לפי המחיר הקבוע של הסוג החדש (אפשר לשנות אחר כך ב-✏️).`)) return;
    state.deliveryLog.forEach(e=>{ if (reportSel.has(e.id)){
      if (kindGroup(e.kind) !== kindGroup(k)) e.price = null;
      e.kind = k; e.edited = true; } });
    persistKey('deliveryLog', state.deliveryLog);
    const n = reportSel.size; reportSel.clear(); renderReport(); toast(`${n} משלוחים עודכנו ✓`);
  });
  els('reportBulkDel').addEventListener('click', ()=>{
    if (!reportSel.size){ toast('סמן קודם כתובות ברשימה'); return; }
    if (!confirm(`למחוק ${reportSel.size} משלוחים מהדוח? (אפשר לשחזר אחר כך)`)) return;
    trashLogEntries([...reportSel]);
    reportSel.clear(); renderReport(); toast('נמחקו · אפשר לשחזר למטה ב"משלוחים שנמחקו"');
  });
})();

// One dialog for "what happened at this address": free note + amount.
// For books deliveries there are one-tap package buttons (שקית ₪15 …).
function openActionDialog({ title, isBooks, note, price, autoPrice, allowKind, onSave }){
  const old = document.getElementById('actionOverlay'); if (old) old.remove();
  const ov = document.createElement('div');
  ov.id = 'actionOverlay';
  ov.style.cssText = 'position:fixed;top:0;right:0;bottom:0;left:0;z-index:320;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;padding:16px;';
  ov.innerHTML = `
    <div class="card" style="width:100%;max-width:440px">
      <h2>📝 פעולה בכתובת</h2>
      <p class="hint">${escapeHtml(title || '')}</p>
      ${isBooks ? `<label class="field-label">אריזה</label>
        <div class="row" style="gap:6px;margin-bottom:12px">${PACKAGES.map(p=>`<button class="btn btn-secondary pkg-btn" data-p="${p.price}" data-l="${p.label}" style="min-width:0;padding:10px 8px">${p.label}<br><small>₪${p.price}</small></button>`).join('')}</div>` : ''}
      <div class="field">
        <label class="field-label">מה היה שם (חופשי) — למשל כמה פריטים</label>
        <div class="quick-tags">
          <button type="button" class="btn btn-secondary qt" data-t="להתקשר — הונח ליד תיבת הדואר, לא נמצאה הדירה">📞 להתקשר (לא נמצאה הדירה)</button>
          <button type="button" class="btn btn-secondary qt" data-t="גבוה — להתקשר לבקש תיבת דואר בפעם הבאה">⬆ גבוה</button>
        </div>
        <textarea id="actNote" style="min-height:80px" placeholder="לדוגמה: 3 ספרים + 2 חוברות"></textarea>
      </div>
      <div class="field">
        <label class="field-label">סכום שנגבה / לתשלום (₪)</label>
        <input type="number" id="actPrice" min="0" step="0.5" inputmode="decimal" placeholder="אוטומטי: ₪${autoPrice ?? ''}">
      </div>
      ${allowKind ? `<label class="check-row" style="margin-bottom:10px"><input type="checkbox" id="actBooks" ${isBooks?'checked':''}> משלוח ספרים</label>` : ''}
      <div class="row">
        <button class="btn btn-primary" id="actSave">שמור</button>
        <button class="btn btn-secondary" id="actCancel">ביטול</button>
      </div>
    </div>`;
  document.body.appendChild(ov);
  const noteEl = document.getElementById('actNote'), priceEl = document.getElementById('actPrice');
  noteEl.value = note || ''; priceEl.value = price != null ? price : '';
  ov.querySelectorAll('.qt').forEach(b=> b.addEventListener('click', ()=>{
    const t = b.dataset.t;
    if (!noteEl.value.includes(t)) noteEl.value = noteEl.value.trim() ? noteEl.value.trim() + ' · ' + t : t;
  }));
  ov.querySelectorAll('.pkg-btn').forEach(b=> b.addEventListener('click', ()=>{
    priceEl.value = b.dataset.p;
    ov.querySelectorAll('.pkg-btn').forEach(x=> x.classList.toggle('btn-primary', x === b));
  }));
  const close = ()=> ov.remove();
  document.getElementById('actCancel').addEventListener('click', close);
  ov.addEventListener('click', (e)=>{ if (e.target === ov) close(); });
  document.getElementById('actSave').addEventListener('click', ()=>{
    const v = priceEl.value.trim();
    const kindEl = document.getElementById('actBooks');
    onSave({ note: noteEl.value.trim() || null, price: v === '' ? null : Math.max(0, parseFloat(v) || 0),
      kind: kindEl ? (kindEl.checked ? 'books' : 'regular') : null });
    close();
  });
}

// Action note on a stop of the open route (also updates today's report line)
function openStopAction(idx){
  const st = state.stops[idx]; if (!st) return;
  const books = isBooksStop(st);
  const sk = stopKind(st);
  const auto = books ? state.settings.prices.books : sk === 'regular' ? (inSpecialWeek(ymd()) ? state.settings.prices.special : state.settings.prices.regular) : kindPrice(sk);
  openActionDialog({ title: `${idx+1}. ${st.raw}`, isBooks: books, note: st.actionNote || '', price: st.chargedPrice ?? null,
    autoPrice: (state.routePrice != null && state.routePrice !== '') ? state.routePrice : auto,
    onSave: ({note, price})=>{
      st.actionNote = note; st.chargedPrice = price;
      const all = (state.deliveryLog || []).filter(x=> isKeyOfStop(x.key, st.id, ymd()));
      const e = all.find(x=> x.key === st.id + '|' + ymd()) || all[0];
      if (e){ e.note = note; if (price != null) all.forEach(x=> x.price = price); persistKey('deliveryLog', state.deliveryLog); }
      persistTodayRoute(); renderResult();
      toast('הפעולה נשמרה' + (e ? ' · עודכנה גם בדוח' : ' · תירשם בדוח כשתסמן "נמסר"'));
    } });
}

function fmtDay(d){ if (!d) return ''; const [y,m,dd] = d.split('-'); return `${dd}/${m}/${y}`; }

/* ---------- 🔍 "is the report right?" ----------
   For one week: takes the routes that were delivered that week (by the route
   names in the report — or the ones the driver picks) and lists every
   delivery of those routes that is NOT in the report that week. */
function weekRange(dateStr){ const d = new Date(dateStr + 'T12:00:00'); const s = new Date(d); s.setDate(d.getDate() - d.getDay()); const e = new Date(s); e.setDate(s.getDate() + 6); return [ymd(s), ymd(e)]; }
function logAddrBase(a){ return String(a || '').replace(/\s*\(\d+\/\d+[^)]*\)\s*$/, '').trim(); }
function routeSourcesForCheck(){
  const out = (state.savedRoutes || []).map(r=> ({ id: r.id, name: r.name, stops: (r.snapshot && r.snapshot.stops) || [] }));
  if (state.stops && state.stops.length) out.unshift({ id: '__open__', name: '🗺 המסלול הפתוח עכשיו (' + currentRouteName() + ')', stops: state.stops });
  return out;
}
function runReportCheck(from, to, routeIds){
  const log = (state.deliveryLog || []).filter(e=> e.date >= from && e.date <= to);
  const used = new Set();
  const take = (st, k)=>{ // a log line for this delivery of this stop
    const ids = new Set([st.id + '|']);
    let hit = log.find(e=> !used.has(e) && String(e.key || '').split('|')[0] === st.id && (k === 0 ? !/\|p\d+$/.test(e.key) : String(e.key).endsWith('|p' + k)));
    if (!hit) hit = log.find(e=> !used.has(e) && refSame(logAddrBase(e.address), st.raw || ''));
    if (hit) used.add(hit);
    return hit;
  };
  const res = [];
  routeSourcesForCheck().filter(r=> routeIds.includes(r.id)).forEach(r=>{
    const missing = []; let expected = 0;
    r.stops.forEach(st=>{
      const ps = partsOf(st), n = Math.max(1, ps.length);
      for (let k = 0; k < n; k++){
        expected++;
        if (!take(st, k)) missing.push({ st, k, n, who: n > 1 ? partLabel(ps[k]) : '', kind: n > 1 ? partKind(st, ps[k] || {}) : stopKind(st) });
      }
    });
    res.push({ r, expected, missing });
  });
  return { res, logCount: log.length, extra: log.filter(e=> !used.has(e)) };
}
// the same route name without the changing count: "… — חמישי (127)" = "… — חמישי (82)"
function routeBase(n){ return String(n || '').replace(/\s*\(\d+\)\s*$/, '').trim(); }
// which saved route a name in the report belongs to
function savedRouteForName(name){
  const b = routeBase(name); if (!b || b === 'הוספה ידנית') return null;
  const rs = state.savedRoutes || [];
  return rs.find(r=> r.name === name) || rs.find(r=> routeBase(r.name) === b) || null;
}
// compare one run (a route on its days in one week) with everything recorded that week
function checkRun(stops, weekLog){
  const used = new Set(), missing = []; let expected = 0;
  stops.forEach(st=>{
    const ps = partsOf(st), n = Math.max(1, ps.length);
    for (let k = 0; k < n; k++){
      expected++;
      let hit = weekLog.find(e=> !used.has(e) && String(e.key || '').split('|')[0] === st.id && (k === 0 ? !/\|p\d+$/.test(e.key) : String(e.key).endsWith('|p' + k)));
      if (!hit) hit = weekLog.find(e=> !used.has(e) && refSame(logAddrBase(e.address), st.raw || ''));
      if (hit) used.add(hit);
      else missing.push({ st, k, n, who: n > 1 ? partLabel(ps[k]) : '', kind: n > 1 ? partKind(st, ps[k] || {}) : stopKind(st) });
    }
  });
  return { expected, missing };
}
// all the runs of the month: route × week, with its dates
function monthRuns(month){
  const log = (state.deliveryLog || []).filter(e=> (e.date || '').slice(0,7) === month);
  const runs = new Map();
  log.forEach(e=>{
    const b = routeBase(e.route); if (!b || b === 'הוספה ידנית') return;
    const [w0, w1] = weekRange(e.date), key = b + '|' + w0;
    if (!runs.has(key)) runs.set(key, { name: e.route, base: b, w0, w1, dates: new Set(), n: 0 });
    const r = runs.get(key); r.dates.add(e.date); r.n++; if (String(e.route).length > String(r.name).length) r.name = e.route;
  });
  return [...runs.values()].sort((a,b)=> ([...a.dates].sort()[0]).localeCompare([...b.dates].sort()[0]));
}
function openReportCheck(){
  const month = els('reportMonth').value || ymd().slice(0,7);
  const old = document.getElementById('rcOverlay'); if (old) old.remove();
  const ov = document.createElement('div'); ov.id = 'rcOverlay';
  ov.style.cssText = 'position:fixed;top:0;right:0;bottom:0;left:0;z-index:330;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;padding:12px;';
  document.body.appendChild(ov);
  const draw = ()=>{
    const runs = monthRuns(month);
    const results = runs.map(r=>{
      const pk = monthRunsPick(r);
      const sr = pk ? (state.savedRoutes || []).find(x=> x.id === pk) : savedRouteForName(r.name);
      const weekLog = (state.deliveryLog || []).filter(e=> e.date >= r.w0 && e.date <= r.w1);
      const lastDate = [...r.dates].sort().pop();
      return { r, sr, lastDate, res: sr ? checkRun((sr.snapshot && sr.snapshot.stops) || [], weekLog) : null };
    });
    // the same delivery missing in two routes of one week (e.g. שלישי + חמישי) counts once
    const uniq = new Set(); results.forEach(x=> x.res && x.res.missing.forEach(m=> uniq.add(x.r.w0 + '|' + fixKey(m.st.raw || '') + '|' + m.k)));
    const total = uniq.size;
    const [yy, mm] = month.split('-');
    ov.innerHTML = `<div class="card move-dialog" style="max-height:92vh;overflow:auto;max-width:880px;width:100%">
      <h2>🔍 בדיקת הדוח — ${mm}/${yy}</h2>
      <p class="hint">לכל מסלול שמופיע בדוח (לפי תאריכים, כמו בטבלה) — כמה משלוחים היו במסלול השמור, כמה רשומים בדוח באותו שבוע, ומה חסר.</p>
      <div class="join-row" style="padding:10px;font-weight:700;margin-bottom:8px">${total ? `⚠ חסרים בדוח ${total} משלוחים בסה"כ` : '✓ לא נמצאו משלוחים חסרים'}</div>
      <div style="overflow-x:auto"><table class="report-table"><thead><tr><th>תאריך</th><th>מסלול</th><th>במסלול</th><th>רשומים</th><th>חסרים</th><th></th></tr></thead><tbody>
      ${results.map((x, i)=> `<tr>
        <td>${[...x.r.dates].sort().map(fmtDay).join('<br>')}</td>
        <td>${escapeHtml(x.r.name)}${x.sr ? '' : `<br><select data-rcpick="${i}" class="status-select"><option value="">— לא נמצא מסלול שמור בשם הזה, בחר להשוואה —</option>${(state.savedRoutes || []).map(s=> `<option value="${s.id}">${escapeHtml(s.name)}</option>`).join('')}</select>`}</td>
        <td>${x.res ? x.res.expected : '—'}</td>
        <td>${x.res ? x.res.expected - x.res.missing.length : x.r.n}</td>
        <td>${x.res ? (x.res.missing.length ? `<b style="color:var(--danger)">${x.res.missing.length}</b>` : '<span style="color:var(--success)">✓</span>') : '—'}</td>
        <td>${x.res && x.res.missing.length ? `<button class="btn btn-ghost" type="button" data-rcshow="${i}" style="padding:4px 8px;min-width:auto">הצג</button>` : ''}</td></tr>
        ${x.res && x.res.missing.length ? `<tr data-rcrow="${i}" style="display:none"><td colspan="6"><div class="join-list" style="max-height:none">${x.res.missing.map((m, mi)=> `<div class="join-row" style="display:flex;align-items:center;gap:8px;justify-content:space-between">
            <span>${escapeHtml(displayAddr(m.st.raw))}${m.n > 1 ? ` <small>(${m.k + 1}/${m.n}${m.who ? ' · ' + escapeHtml(m.who) : ''})</small>` : ''} <small class="hint" style="margin:0">· ${escapeHtml(kindLabel(m.kind))}</small></span>
            <button class="btn btn-secondary" type="button" data-rcadd="${i}|${mi}" style="flex:none;min-width:auto;padding:5px 10px;font-size:13px">➕ הוסף לדוח (${fmtDay(x.lastDate)})</button></div>`).join('')}</div>
          <button class="btn btn-ghost" type="button" data-rcaddall="${i}" style="margin-top:4px">➕ הוסף את כל ${x.res.missing.length} החסרים</button></td></tr>` : ''}`).join('')}
      </tbody></table></div>
      <p class="hint" style="margin-top:8px">💡 משלוח שנרשם תחת מסלול אחר באותו שבוע (למשל שלישי/חמישי או הוספה ידנית) נחשב כרשום. ההשוואה היא מול המסלול השמור כמו שהוא היום.</p>
      <button class="btn btn-ghost btn-block" id="rcClose" type="button" style="margin-top:8px">סגור</button></div>`;
    ov.querySelector('#rcClose').addEventListener('click', ()=> ov.remove());
    ov.querySelectorAll('[data-rcshow]').forEach(b=> b.addEventListener('click', ()=>{ const row = ov.querySelector(`[data-rcrow="${b.dataset.rcshow}"]`); const on = row.style.display === 'none'; row.style.display = on ? '' : 'none'; b.textContent = on ? 'הסתר' : 'הצג'; }));
    ov.querySelectorAll('[data-rcpick]').forEach(sel=> sel.addEventListener('change', ()=>{ picks[results[+sel.dataset.rcpick].r.base + '|' + results[+sel.dataset.rcpick].r.w0] = sel.value; draw(); }));
    const addOne = (m, x)=>{
      state.deliveryLog.push({ id: newId(), key: 'manual|' + newId(), date: x.lastDate, time: '', manual: true,
        address: m.st.raw + (m.n > 1 ? ` (${m.k + 1}/${m.n}${m.who ? ' · ' + m.who : ''})` : ''), route: x.r.name,
        kind: m.kind, qty: m.n > 1 ? ((partsOf(m.st)[m.k] || {}).qty ?? null) : (m.st.qty ?? null), price: null });
    };
    ov.querySelectorAll('[data-rcadd]').forEach(b=> b.addEventListener('click', ()=>{
      const [i, mi] = b.dataset.rcadd.split('|').map(Number);
      addOne(results[i].res.missing[mi], results[i]); persistKey('deliveryLog', state.deliveryLog); renderReport(); draw(); toast('נוסף לדוח ✓');
    }));
    ov.querySelectorAll('[data-rcaddall]').forEach(b=> b.addEventListener('click', ()=>{
      const x = results[+b.dataset.rcaddall];
      if (!confirm(`להוסיף לדוח ${x.res.missing.length} משלוחים בתאריך ${fmtDay(x.lastDate)} (מסלול "${x.r.name}")?`)) return;
      x.res.missing.forEach(m=> addOne(m, x)); persistKey('deliveryLog', state.deliveryLog); renderReport(); draw(); toast(`נוספו ${x.res.missing.length} משלוחים לדוח ✓`);
    }));
  };
  const picks = {};
  // apply the driver's own choice of saved route for a name that wasn't found
  monthRunsPick = (r)=> picks[r.base + '|' + r.w0];
  draw();
  ov.addEventListener('click', e=>{ if (e.target === ov) ov.remove(); });
}
let monthRunsPick = ()=> null;
document.addEventListener('click', e=>{ const b = e.target && e.target.closest && e.target.closest('#reportCheckBtn'); if (b) openReportCheck(); });

/* ---------- 💰 extra payments & refunds (bags bought, parking…) ----------
   Each one can belong to one report (עלונים / חוברות / ספרים / קטגוריה) and
   then shows in that report and its PDF; "כללי" shows in the full report. */
const EXTRA_REPORTS = ()=> [ { k:'general', l:'כללי (כל הדוח)' }, { k:'regular', l:'📦 דוח עלונים' }, { k:'booklets', l:'📘 דוח חוברות' }, { k:'books', l:'📚 דוח ספרים' }, { k:'custom', l:'🏷 קטגוריות נוספות' } ];
function extraReportLabel(k){ const r = EXTRA_REPORTS().find(x=> x.k === (k || 'general')); return r ? r.l : 'כללי'; }
function extrasHtml(list, title){
  if (!list || !list.length) return '';
  const sum = list.reduce((a,x)=> a + (+x.amount || 0), 0);
  return `<div style="overflow-x:auto;margin-top:10px"><div class="hint" style="margin:0 0 4px;font-weight:700">💰 ${title || 'תוספות והחזרים'}</div><table class="report-table">
    <tbody>${list.map(x=> `<tr><td>${fmtDay(x.date)}</td><td>${escapeHtml(x.desc || '')}</td><td>${x.type === 'refund' ? '🧾 החזר הוצאה' : '➕ תוספת'}</td><td><b>₪${(+x.amount||0).toLocaleString('he-IL')}</b></td></tr>`).join('')}</tbody>
    <tfoot><tr><td colspan="3">סה"כ תוספות</td><td><b>₪${sum.toLocaleString('he-IL')}</b></td></tr></tfoot></table></div>`;
}
function renderExtras(list, sum){
  const box = els('extrasList'); if (!box) return;
  if (els('extraDate') && !els('extraDate').value) els('extraDate').value = ymd();
  box.innerHTML = list.length ? `<table class="report-table"><thead><tr><th>תאריך</th><th>תיאור</th><th>סוג</th><th>שייך לדוח</th><th>סכום</th><th></th></tr></thead><tbody>
      ${list.map(x=> `<tr><td>${fmtDay(x.date)}</td><td>${escapeHtml(x.desc || '')}</td><td>${x.type === 'refund' ? '🧾 החזר הוצאה' : '➕ תוספת תשלום'}</td>
        <td><select data-extrarep="${x.id}" class="status-select">${EXTRA_REPORTS().map(r=> `<option value="${r.k}" ${(x.report || 'general') === r.k ? 'selected' : ''}>${r.l}</option>`).join('')}</select></td><td><b>₪${(+x.amount||0).toLocaleString('he-IL')}</b></td>
        <td><button class="icon-btn" data-delextra="${x.id}" title="מחק" type="button">✕</button></td></tr>`).join('')}</tbody>
      <tfoot><tr><td colspan="4">סה"כ החודש</td><td><b>₪${sum.toLocaleString('he-IL')}</b></td><td></td></tr></tfoot></table>`
    : '<p class="hint" style="margin:0">אין תוספות או החזרים בחודש הזה.</p>';
  box.querySelectorAll('[data-extrarep]').forEach(sel=> sel.addEventListener('change', ()=>{
    const x = (state.settings.extras || []).find(e=> e.id === sel.dataset.extrarep); if (!x) return;
    x.report = sel.value; persistKey('settings', state.settings); renderReport(); toast(`שויך ל${extraReportLabel(x.report)} ✓`);
  }));
  box.querySelectorAll('[data-delextra]').forEach(b=> b.addEventListener('click', ()=>{
    const x = (state.settings.extras || []).find(e=> e.id === b.dataset.delextra); if (!x) return;
    if (!confirm(`למחוק "${x.desc || 'תוספת'}" ₪${x.amount}?`)) return;
    state.settings.extras = state.settings.extras.filter(e=> e !== x);
    persistKey('settings', state.settings); renderReport(); toast('נמחק');
  }));
}
document.addEventListener('click', e=>{
  const b = e.target && e.target.closest && e.target.closest('#addExtraBtn'); if (!b) return;
  const date = els('extraDate').value || ymd(), desc = els('extraDesc').value.trim(), amount = parseFloat(els('extraAmount').value);
  if (!desc){ toast('כתוב מה זה (למשל: קניית שקיות)'); return; }
  if (isNaN(amount) || amount <= 0){ toast('כתוב סכום'); return; }
  state.settings.extras = state.settings.extras || [];
  state.settings.extras.push({ id: newId(), date, desc, amount: Math.round(amount * 100) / 100, type: els('extraType').value || 'refund', report: (els('extraReport') && els('extraReport').value) || 'general' });
  persistKey('settings', state.settings);
  els('extraDesc').value = ''; els('extraAmount').value = '';
  if (els('reportMonth').value !== date.slice(0,7)) els('reportMonth').value = date.slice(0,7);
  renderReport(); toast(`נוסף: ${desc} ₪${amount} ✓`);
});

(function wireReport(){
  if (!els('view-report')) return;
  els('reportMonth').addEventListener('change', renderReport);
  els('savePricesBtn').addEventListener('click', ()=>{
    state.settings.prices = { regular: +els('priceRegular').value || 0, special: +els('priceSpecial').value || 0, books: +els('priceBooks').value || 0, tehilim: +els('priceTehilim').value || 0, booklets: +els('priceBooklets').value || 0 };
    persistKey('settings', state.settings); renderReport(); toast('המחירים נשמרו');
  });
  els('addWeekBtn').addEventListener('click', ()=>{
    const from = els('weekFrom').value, to = els('weekTo').value || '';
    if (!from){ toast('בחר תאריך התחלה של השבוע'); return; }
    let end = to;
    if (!end){ const d = new Date(from); d.setDate(d.getDate()+6); end = ymd(d); }
    if (end < from){ toast('תאריך הסיום לפני ההתחלה'); return; }
    state.settings.specialWeeks.push({ from, to: end });
    persistKey('settings', state.settings);
    els('weekFrom').value = ''; els('weekTo').value = '';
    renderReport(); toast('השבוע המיוחד נשמר — המשלוחים בו מחושבים לפי ₪' + state.settings.prices.special);
  });
  els('goManualAdd').addEventListener('click', ()=>{
    const h = els('manualAddCard'); if (h) h.scrollIntoView({ behavior:'smooth', block:'center' });
    if (!els('manualDate').value) els('manualDate').value = ymd();
    setTimeout(()=> els('manualAddr').focus(), 400);
  });
  els('addManualBtn').addEventListener('click', ()=>{
    const date = els('manualDate').value, address = els('manualAddr').value.trim();
    const count = Math.max(1, parseInt(els('manualCount').value, 10) || 1);
    if (!date || !address){ toast('מלא תאריך וכתובת'); return; }
    for (let i = 0; i < count; i++){
      state.deliveryLog.push({ id:newId(), key:'manual|'+newId(), date, time:'', address, route:'הוספה ידנית',
        kind: (['books','tehilim','booklets'].includes(els('manualKind').value) || isCustomKind(els('manualKind').value)) ? els('manualKind').value : 'regular', manual:true,
        price: els('manualPrice').value.trim() === '' ? null : Math.max(0, parseFloat(els('manualPrice').value) || 0) });
    }
    persistKey('deliveryLog', state.deliveryLog);
    els('manualAddr').value = ''; els('manualCount').value = '1'; els('manualPrice').value = '';
    els('reportMonth').value = date.slice(0,7);
    renderReport(); toast(count > 1 ? `נוספו ${count} משלוחים לדוח` : 'נוסף לדוח');
  });
  const exportSection = (sec, fname)=>{
    const r = state.lastReport;
    if (!r || (!sec.entries.length && !(sec.extras && sec.extras.length))){ toast('אין נתונים לייצוא'); return; }
    const q = (v)=> '"' + String(v ?? '').replace(/"/g,'""') + '"';
    const L = [];
    L.push([sec.title.replace(/^[^\u0590-\u05FF]+/, ''), r.month].map(q).join(','));
    L.push('');
    L.push(['תאריך','מסלול', ...sec.cols.map(c=> c.label), 'סכום ₪'].map(q).join(','));
    sec.byDay.forEach((d,day)=> L.push([fmtDay(day), [...d.routes].join(' / '), ...sec.cols.map(c=> d.cols[c.key]||''), d.sum].map(q).join(',')));
    L.push(['סה"כ','', ...sec.cols.map(c=> sec.tot.cols[c.key]), sec.tot.sum].map(q).join(','));
    L.push('');
    L.push(['תאריך','שעה','כתובת','מסלול','סוג / אריזה','סכום ₪','הערת פעולה'].map(q).join(','));
    sec.entries.forEach(e=> L.push([fmtDay(e.date), e.time||'', e.address, e.route||'',
      kindText(e), entryPrice(e), e.note||''].map(q).join(',')));
    if (sec.extras && sec.extras.length){
      L.push(''); L.push(['תוספות והחזרים'].map(q).join(','));
      L.push(['תאריך','תיאור','סוג','סכום ₪'].map(q).join(','));
      sec.extras.forEach(x=> L.push([fmtDay(x.date), x.desc || '', x.type === 'refund' ? 'החזר הוצאה' : 'תוספת תשלום', x.amount].map(q).join(',')));
      const es = sec.extras.reduce((a,x)=> a + (+x.amount || 0), 0);
      L.push(['סה"כ כולל תוספות', '', '', sec.tot.sum + es].map(q).join(','));
    }
    const blob = new Blob(['\uFEFF' + L.join('\r\n')], {type:'text/csv;charset=utf-8'});
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = `${fname}-${r.month}.csv`;
    document.body.appendChild(a); a.click(); a.remove();
  };
  // PDF: a clean printable page for one section, printed from a hidden frame.
  // In the print window choose "Save as PDF" / "שמירה כ-PDF".
  const pdfSection = (secs, fname)=>{
    const r = state.lastReport;
    secs = secs.filter(x=> x && (x.entries.length || (x.extras && x.extras.length)));
    const withExtras = fname === 'דוח-נסיעות' && r && r.extrasGeneral && r.extrasGeneral.length;
    if (!r || (!secs.length && !withExtras)){ toast('אין נתונים לדוח'); return; }
    const exTable = (list, title)=>{ const sum = list.reduce((a,x)=> a + (+x.amount || 0), 0); return `<h3>${title}</h3>
      <table class="det"><thead><tr><th>#</th><th>תאריך</th><th>תיאור</th><th>סוג</th><th>סכום</th></tr></thead>
      <tbody>${list.map((x,i)=>`<tr><td>${i+1}</td><td>${fmtDay(x.date)}</td><td>${escapeHtml(x.desc||'')}</td><td>${x.type === 'refund' ? 'החזר הוצאה' : 'תוספת תשלום'}</td><td>₪${(+x.amount||0).toLocaleString('he-IL')}</td></tr>`).join('')}</tbody>
      <tfoot><tr><td colspan="4">סה"כ תוספות והחזרים</td><td>₪${sum.toLocaleString('he-IL')}</td></tr></tfoot></table>`; };
    const exSum = list=> (list || []).reduce((a,x)=> a + (+x.amount || 0), 0);
    const user = (state.currentUser && state.currentUser.name) || '';
    const [yy, mm] = r.month.split('-');
    const body = secs.map(sec=> `
      <h2>${escapeHtml(sec.title.replace(/^[^\u0590-\u05FF]+/, ''))}</h2>
      <div class="sum">${sec.tot.n} כתובות · משלוחים <b>₪${sec.tot.sum.toLocaleString('he-IL')}</b>
        ${sec.cols.map(c=>` · ${escapeHtml(c.label)}: ${sec.tot.cols[c.key]}`).join('')}</div>
      ${sec.extras && sec.extras.length ? `<div class="topgrand">סה"כ לתשלום: ₪${(sec.tot.sum + exSum(sec.extras)).toLocaleString('he-IL')}
        <span>(משלוחים ₪${sec.tot.sum.toLocaleString('he-IL')} + תוספות והחזרים ₪${exSum(sec.extras).toLocaleString('he-IL')})</span></div>
        ${exTable(sec.extras, 'תוספות והחזרים')}` : ''}
      <table><thead><tr><th>תאריך</th><th>מסלול</th>${sec.cols.map(c=>`<th>${escapeHtml(c.label)}</th>`).join('')}<th>סכום</th></tr></thead>
      <tbody>${[...sec.byDay.entries()].map(([day,d])=>`<tr><td>${fmtDay(day)}</td><td>${escapeHtml([...d.routes].join(', '))}</td>${sec.cols.map(c=>`<td>${d.cols[c.key]||''}</td>`).join('')}<td>₪${d.sum}</td></tr>`).join('')}</tbody>
      <tfoot><tr><td colspan="2">סה"כ</td>${sec.cols.map(c=>`<td>${sec.tot.cols[c.key]}</td>`).join('')}<td>₪${sec.tot.sum.toLocaleString('he-IL')}</td></tr></tfoot></table>
      <h3>פירוט משלוחים</h3>
      <table class="det"><thead><tr><th>#</th><th>תאריך</th><th>כתובת</th><th>סוג / אריזה</th><th>סכום</th><th>הערת פעולה</th></tr></thead>
      <tbody>${sec.entries.map((e,i)=>`<tr><td>${i+1}</td><td>${fmtDay(e.date)} ${e.time||''}</td><td>${escapeHtml(e.address)}</td><td>${kindText(e)}</td><td>₪${entryPrice(e)}</td><td>${escapeHtml(e.note||'')}</td></tr>`).join('')}</tbody></table>
      `).join('<div class="pb"></div>');
    const exHtml = withExtras ? exTable(r.extrasGeneral, 'תוספות והחזרים כלליים') : '';
    const grand = secs.reduce((a,x)=> a + x.tot.sum + exSum(x.extras), 0) + (withExtras ? exSum(r.extrasGeneral) : 0);
    const html = `<!doctype html><html lang="he" dir="rtl"><head><meta charset="utf-8"><title>${fname}-${r.month}</title>
      <style>
        @page{size:A4;margin:14mm}
        body{font-family:Arial,'Heebo',sans-serif;color:#111;font-size:12px;margin:0}
        .head{display:flex;align-items:center;gap:12px;border-bottom:3px solid #3fa89f;padding-bottom:10px;margin-bottom:14px}
        .head img{width:54px;height:54px;border-radius:50%}
        .head h1{margin:0;font-size:20px} .head .sub{color:#555;font-size:12.5px;margin-top:2px}
        h2{font-size:16px;margin:16px 0 4px;color:#1f6f68} h3{font-size:13px;margin:14px 0 6px}
        .sum{margin-bottom:8px;font-size:12.5px}
        table{width:100%;border-collapse:collapse;margin-bottom:6px}
        th,td{border:1px solid #bbb;padding:5px 6px;text-align:right;vertical-align:top}
        th{background:#eef6f5} tfoot td{font-weight:bold;background:#f6f6f6}
        table.det td:nth-child(6){max-width:180px}
        .grand{margin-top:16px;font-size:15px;font-weight:bold;border-top:2px solid #111;padding-top:8px}
        .topgrand{margin:8px 0 10px;padding:8px 10px;border:2px solid #3fa89f;border-radius:6px;font-size:16px;font-weight:bold;background:#eef6f5}
        .topgrand span{font-size:12px;font-weight:normal;color:#444}
        .pb{page-break-after:always}
        .foot{margin-top:18px;color:#777;font-size:10.5px}
      </style></head><body>
      <div class="head"><img src="${location.origin}/icons/logo.png"><div>
        <h1>דוח נסיעות — ${mm}/${yy}</h1>
        <div class="sub">דרך חתם סופר${user ? ' · ' + escapeHtml(user) : ''} · הופק ${new Date().toLocaleDateString('he-IL')}</div></div></div>
      ${secs.length > 1 || withExtras ? `<div class="topgrand">סה"כ לחודש: ₪${grand.toLocaleString('he-IL')}</div>` : ''}
      ${exHtml}
      ${body}
      </body></html>`;
    const old = document.getElementById('pdfFrame'); if (old) old.remove();
    const f = document.createElement('iframe');
    f.id = 'pdfFrame';
    f.style.cssText = 'position:fixed;width:0;height:0;border:0;left:-9999px';
    document.body.appendChild(f);
    f.contentDocument.open(); f.contentDocument.write(html); f.contentDocument.close();
    const go = ()=>{ try { f.contentWindow.focus(); f.contentWindow.print(); } catch(e){ toast('לא הצלחתי לפתוח הדפסה — נסה מהמחשב'); } };
    const img = f.contentDocument.querySelector('img');
    if (img && !img.complete){ img.onload = img.onerror = ()=> setTimeout(go, 100); } else setTimeout(go, 150);
    toast('בחלון ההדפסה בחר "שמירה כ-PDF"');
  };
  els('pdfRegularBtn').addEventListener('click', ()=> pdfSection([state.lastReport && state.lastReport.secR], 'דוח-משלוחים-רגילים'));
  els('pdfBooksBtn').addEventListener('click', ()=> pdfSection([state.lastReport && state.lastReport.secB], 'דוח-משלוחי-ספרים'));
  els('pdfAllBtn').addEventListener('click', ()=> pdfSection([state.lastReport && state.lastReport.secR, state.lastReport && state.lastReport.secB, state.lastReport && state.lastReport.secK, state.lastReport && state.lastReport.secX], 'דוח-נסיעות'));
  if (els('pdfBookletsBtn')) els('pdfBookletsBtn').addEventListener('click', ()=> pdfSection([state.lastReport && state.lastReport.secK], 'דוח-משלוחי-חוברות'));
  if (els('exportBookletsBtn')) els('exportBookletsBtn').addEventListener('click', ()=> exportSection(state.lastReport.secK, 'דוח-משלוחי-חוברות'));
  els('exportReportBtn').addEventListener('click', ()=> exportSection(state.lastReport.secR, 'דוח-משלוחים-רגילים'));
  els('exportBooksBtn').addEventListener('click', ()=> exportSection(state.lastReport.secB, 'דוח-משלוחי-ספרים'));
  els('reportShow').addEventListener('change', renderReport);
})();

// "📚 3 ספרים" — the exact amount to hand over at this stop (from the file)
// "how many of each" — e.g. 20 עלונים × 35 כתובות = 700 → 35 bags of 20 to prepare.
function qtySummaryHtml(list, withStatus){
  // a stop with 2 deliveries (2 families / 2 synagogues) = 2 bags — each with its own type
  list = list.flatMap(s=>{ const ps = (s.parts && s.parts.length > 1) ? s.parts : null;
    return ps ? ps.map(p=> ({ ...s, qty: p.qty ?? null, qtyLabel: p.qtyLabel || (p.kind ? partUnit(p.kind) : s.qtyLabel), kind: partKind(s, p), tehilim: false, parts: null })) : [s]; });
  // the unit of each delivery: an old file's "כמות" on a leaflets address = עלונים
  const unitOf = s=>{ const u = qtyUnit(s); if (u !== 'יחידות') return u;
    const k = stopKind(s); return kindGroup(k) === 'leaflets' ? 'עלונים' : unitOfKind(k); };
  list = list.map(s=> ({ ...s, _u: unitOf(s) }));
  // special week: "היכולות" (25% of each leaflets delivery) gets its own summary
  if (specialToday()) list = list.concat(list.filter(s=> s.qty != null && leafAmount(stopKind(s), s._u)).map(s=> ({ ...s, qty: specialExtraQty(s.qty), qtyLabel: EXTRA_SPECIAL.label, _u: EXTRA_SPECIAL.label, kind: 'x_hy' })));
  // booklets and leaflets in one route → a separate summary for each (with the addresses that have no amount)
  const units = [...new Set(list.map(s=> s._u))];
  if (units.length > 1) return units.map(u=> qtySummaryOne(list.filter(s=> s._u === u), withStatus, u)).filter(Boolean).join('<hr class="qty-sep">');
  return qtySummaryOne(list, withStatus);
}
function qtySummaryOne(list, withStatus, unitTitle){
  const withQty = list.filter(s=> s.qty != null);
  const noQtyN = list.length - withQty.length;
  if (!withQty.length) return noQtyN && unitTitle ? `<h2>${unitIcon(unitTitle)} ${escapeHtml(unitTitle)}</h2><div class="hint" style="margin:4px 0 0">${noQtyN} משלוחים בלי כמות — אפשר להגדיר כמות ב-🏷 של כל כתובת</div>` : '';
  const total = withQty.reduce((a,s)=> a + (+s.qty||0), 0);
  const left = withQty.filter(s=> s.deliveryStatus !== 'נמסר').reduce((a,s)=> a + (+s.qty||0), 0);
  const label = withQty[0]._u || qtyUnit(withQty[0]);
  const icon = unitIcon(label);
  const groups = new Map();
  withQty.forEach(s=>{
    const g = groups.get(+s.qty) || { n:0, done:0 };
    g.n++; if (s.deliveryStatus === 'נמסר') g.done++;
    groups.set(+s.qty, g);
  });
  const rows = [...groups.entries()].sort((a,b)=> b[0]-a[0]).map(([q,g])=>
    `<tr><td class="q">${q}</td><td>${escapeHtml(label)}</td><td class="x">×</td><td class="n">${g.n}</td><td>${g.n===1?'כתובת':'כתובות'}</td>
      <td class="sub">= ${q*g.n}${withStatus && g.done ? `<br><span class="ok">✓ ${g.done} נמסרו</span>` : ''}</td></tr>`).join('');
  const noQty = list.length - withQty.length;
  return `
    <h2>${icon} סיכום כמויות${unitTitle ? " — " + escapeHtml(unitTitle) : " — כמה שקיות להכין"}</h2>
    <div class="qty-totals">
      <div><div class="big">${total}</div><div class="lbl">סה"כ ${escapeHtml(label)}</div></div>
      ${withStatus ? `<div><div class="big" style="color:var(--amber)">${left}</div><div class="lbl">נשארו לחלק</div></div>` : ''}
      <div><div class="big">${withQty.length}</div><div class="lbl">משלוחים</div></div>
    </div>
    <table class="qty-table"><tbody>${rows}</tbody></table>
    ${noQty ? `<div class="hint" style="margin:8px 0 0">⚠ עוד ${noQty} משלוחים בלי כמות — לא נספרו כאן (אפשר להגדיר ב-🏷)</div>` : ''}`;
}
function qtyUnit(s){ return ((s && s.qtyLabel) || 'יחידות').replace(/[:]/g,'').replace(/^(מספר|מס['׳]?)\s*/, '').replace(/^כמות\s*/, '').trim() || 'יחידות'; }
// "ספרים" = a books delivery; "מספר חוברות" is NOT (the word מספר contains ספר)
function isBooksUnit(u){ return /(^|\s)ספר(ים)?(\s|$)/.test(String(u||'').replace(/^(מספר|מס['׳]?)\s*/, '')); }
// Routes made before quantities were read separately have the amount only
// inside the notes ("כמות עלונים: 50") — pull it out once.
function migrateQty(s){
  if (!s || s.qty != null || !s.notes) return;
  const tot = s.notes.match(/סה"כ\s*([^:|]+?)\s*:\s*(\d{1,4})/); // merged addresses: use the total
  if (tot){ s.qty = parseInt(tot[2], 10); s.qtyLabel = tot[1].trim(); return; }
  const m = s.notes.match(/(?:^|·\s*)([^:·|]{0,25}?(?:כמות|עלונים|ספרים|חבילות|שקיות|יחידות)[^:·|]{0,15}?)\s*:\s*(\d{1,4})(?=\s*(?:·|\||$))/);
  if (!m) return;
  s.qty = parseInt(m[2], 10);
  s.qtyLabel = m[1].trim();
  s.notes = s.notes.replace(m[0], '').replace(/\s+·/g, ' ·').replace(/^\s*·\s*|\s*·\s*$/g, '').replace(/·\s*·/g, '·').trim() || null;
}
// quantities of a stop grouped by unit: [{unit, n}] — "17 חוברות" + "50 עלונים"
const KIND_UNIT = { regular:'עלונים', tehilim:'עלונים', booklets:'חוברות', books:'ספרים' };
function partUnit(k){ return KIND_UNIT[k] || (customCat(k) ? customCat(k).label : null); }
/* Special week: every leaflets delivery also gets "היכולות" — 25% of the
   leaflets amount (rounded up), shown next to it in the same box. */
const EXTRA_SPECIAL = { label: 'היכולות', pct: 0.25 };
function isLeafletUnit(u){ return /עלונ/.test(String(u || '')); }
function specialExtraQty(n){ return Math.ceil((+n || 0) * EXTRA_SPECIAL.pct); }
// on: the route's own switch (⭐ button) — or, on "auto", when today is in a special week
function specialToday(){
  if (state.routeSpecial === 'on') return true;
  if (state.routeSpecial === 'off') return false;
  try { return inSpecialWeek(ymd()); } catch(e){ return false; }
}
// is this delivery leaflets? (by its type — also old files whose amount is just "כמות")
function leafAmount(kind, unit){ return kindGroup(kind || 'regular') === 'leaflets' && !isBookletsUnit(unit) && !isBooksUnit(unit) && !customCats().some(c=> c.label === unit); }
function extraFor(s){
  const ps = partsOf(s);
  if (ps.length > 1) return ps.reduce((a,p)=> a + (p.qty != null && leafAmount(partKind(s, p), qtyUnit({ qtyLabel: p.qtyLabel || (p.kind ? '' : s.qtyLabel) })) ? specialExtraQty(p.qty) : 0), 0);
  return s.qty != null && leafAmount(stopKind(s), qtyUnit(s)) ? specialExtraQty(s.qty) : 0;
}
function qtyByUnit(s){
  const q = qtyByUnitBase(s);
  if (!specialToday()) return q;
  const n = extraFor(s);
  if (!n) return q;
  // "כמות" from an old file → show it as עלונים, next to היכולות
  return q.map(x=> x.unit === 'יחידות' && kindGroup(stopKind(s)) === 'leaflets' ? { ...x, unit: 'עלונים' } : x)
    .concat([{ unit: EXTRA_SPECIAL.label, n, extra: true }]);
}
function qtyByUnitBase(s){
  const ps = partsOf(s);
  if (ps.length > 1 && ps.some(p=> p.qtyLabel || p.kind)){
    // every delivery gets a box — one without a quantity still shows its type ("✓ עלונים")
    const m = new Map();
    ps.forEach(p=>{
      const u = (p.qtyLabel || (!p.kind && s.qtyLabel)) ? qtyUnit({ qtyLabel: p.qtyLabel || s.qtyLabel }) : (partUnit(p.kind) || 'יחידות');
      const cur = m.get(u) || { n: 0, has: false };
      if (p.qty != null){ cur.n += (+p.qty || 0); cur.has = true; }
      m.set(u, cur);
    });
    return [...m.entries()].map(([unit, v])=> ({ unit, n: v.has ? v.n : '✓' }));
  }
  if (s.qty != null) return [{ unit: qtyUnit(s), n: s.qty }];
  // a defined address without an amount still shows its type, in the same box
  if (s.kind) return [{ unit: s.qtyLabel ? qtyUnit(s) : unitOfKind(stopKind(s)), n: '✓' }];
  return [];
}
function unitIcon(u){ return u === EXTRA_SPECIAL.label ? '⭐' : isBooksUnit(u) ? '📚' : isBookletsUnit(u) ? '📘' : '📦'; }
function qtyBadge(s, big){
  const q = qtyByUnit(s);
  if (q.length > 1 && big) return `<div class="qty-multi">${q.map(x=> `<div class="qty-drive"><span class="n">${x.n}</span><span class="l">${unitIcon(x.unit)} ${escapeHtml(x.unit)}</span></div>`).join('')}</div>`;
  if (s.qty == null) return '';
  const label = qtyUnit(s);
  const icon = isBooksUnit(label) ? '📚' : '📦';
  return big
    ? `<div class="qty-drive"><span class="n">${s.qty}</span><span class="l">${icon} ${escapeHtml(label)}</span></div>`
    : `<span class="badge badge-accent" style="margin-inline-start:6px">${icon} ${s.qty} ${escapeHtml(label)}</span>`;
}
function inWindow(s){
  if (!s.windowStart || !s.eta) return true;
  const [sh,sm] = s.windowStart.split(':').map(Number);
  const [eh,em] = (s.windowEnd||'23:59').split(':').map(Number);
  const winStart = new Date(s.eta); winStart.setHours(sh,sm,0,0);
  const winEnd = new Date(s.eta); winEnd.setHours(eh,em,0,0);
  return s.eta >= winStart && s.eta <= winEnd;
}

function renderStopList(){
  const wrap = els('stopList');
  wrap.innerHTML = '';
  if (!state.stops.length){
    wrap.innerHTML = `<div class="empty-state"><p>אין עצירות במסלול.</p></div>`;
    return;
  }
  // count identical addresses so repeat visits (e.g. two packages, same
  // building) get a visible "כפול" badge instead of looking like a mistake
  const sGroups = streetGroups(state.stops);
  const addrCounts = new Map();
  state.stops.forEach(s=>{
    const key = (s.raw||'').trim().toLowerCase();
    addrCounts.set(key, (addrCounts.get(key)||0) + 1);
  });

  const dupGroups = findDuplicateStops();
  if (els('dupBar')){ els('dupBar').style.display = dupGroups.length ? '' : 'none';
    els('joinDupsBtn').textContent = `🔗 אחד כתובות זהות (${dupGroups.reduce((a,g)=> a + g.length, 0)} כתובות ← ${dupGroups.length} קוביות)`; }
  const undefN = state.stops.filter(isUndefinedStop).length;
  if (els('undefBar')){ els('undefBar').style.display = undefN ? '' : 'none'; els('undefLbl').textContent = `❓ הצג רק כתובות לא מוגדרות (${undefN})`; }
  if (!undefN && els('onlyUndefToggle')) els('onlyUndefToggle').checked = false;
  const onlyUndef = els('onlyUndefToggle') && els('onlyUndefToggle').checked;
  fillKindSelect('addStopKind');
  state.stops.forEach((s, idx)=>{
    if (onlyUndef && !isUndefinedStop(s)) return;
    const item = document.createElement('div');
    item.className = 'stop-item' + (s.deliveryStatus==='נמסר' ? ' delivered' : s.deliveryStatus==='לא נמסר' ? ' notdelivered' : '');
    if (els('hideDoneToggle') && els('hideDoneToggle').checked && (s.deliveryStatus==='נמסר' || s.deliveryStatus==='לא נמסר')) return;
    item.draggable = true;
    item.dataset.idx = idx;

    let metaBits = [];
    if (s.legDist!=null) metaBits.push(fmtKm(s.legDist)+' ק"מ מהעצירה הקודמת');
    if (s.legDur!=null) metaBits.push(fmtDuration(s.legDur));
    if (s.eta) metaBits.push('הגעה משוערת ' + fmtClock(s.eta));

    const dupCount = addrCounts.get((s.raw||'').trim().toLowerCase()) || 1;
    const dupBadge = dupCount > 1 ? `<span class="badge badge-amber" style="margin-inline-start:6px">כפול · ${dupCount} משלוחים</span>` : '';

    let windowHtml = '';
    if (s.windowStart){
      const bad = s.eta && !inWindow(s);
      windowHtml = `<div class="stop-window ${bad?'violated':''}">חלון זמן: ${s.windowStart}–${s.windowEnd||''} ${bad?'⚠ לא עומד בזמן':''}</div>`;
    }
    const multi = partsOf(s).length > 1;
    const nTxt = multi ? '' : notesWithoutPhone(s.notes);
    const notesHtml = groupBoxesHtml(s, idx, sGroups) + (multi ? '' : phonesHtml(s)) + (nTxt ? `<div class="stop-notes strong">📋 ${escapeHtml(nTxt)}</div>` : '');

    item.innerHTML = `
      <span class="grip"><svg viewBox="0 0 24 24" fill="currentColor"><circle cx="9" cy="6" r="1.6"/><circle cx="15" cy="6" r="1.6"/><circle cx="9" cy="12" r="1.6"/><circle cx="15" cy="12" r="1.6"/><circle cx="9" cy="18" r="1.6"/><circle cx="15" cy="18" r="1.6"/></svg></span>
      <div class="stop-num">${idx+1}</div>
      <div class="stop-body">
        <div class="stop-addr">${escapeHtml(s.name ? s.name+' — '+displayAddr(s.raw) : displayAddr(s.raw))}${dupBadge}</div>
        ${s.approx || s.unsure ? `<button class="approx-badge" data-fix-idx="${idx}" type="button">⚠ מיקום לא בטוח — 📍 לחץ לתיקון</button>`
          : s.pinSuspect ? `<button class="approx-badge" data-fix-idx="${idx}" type="button">⚠ הסיכה רחוקה משאר הבניינים ברחוב — 📍 בדוק</button>` : ''}
        <div class="stop-meta">${metaBits.map(m=>`<span>${m}</span>`).join('')}</div>
        ${(()=>{ const src = [...new Set((s.parts || []).map(p=> p.srcRaw || s.raw))]; return src.length > 1
          ? `<div class="joined-line">🔗 מאוחד: <b>${src.map(r=> escapeHtml(displayAddr(r))).join(' + ')}</b> <button type="button" class="btn btn-ghost" data-split-idx="${idx}">✂ הפרד</button></div>` : ''; })()}
        ${isUndefinedStop(s) ? `<button class="approx-badge undef-badge" data-def-idx="${idx}" type="button">❓ לא מוגדר (עלונים / חוברות / כמות) — 🏷 לחץ להגדרה</button>` : ''}
        ${statusLine(s)}
        ${actionBox(s, idx)}
        ${windowHtml}
        ${notesHtml}
      </div>
      ${(()=>{ const q = qtyByUnit(s); return q.length ? `<div class="qty-col">${q.map(x=> `<div class="qty-big" title="כמות למסירה"><div class="n">${x.n}</div><div class="l">${escapeHtml(x.unit)}</div></div>`).join('')}</div>` : ''; })()}
      <div class="stop-actions">
        <button class="mark-btn ok ${s.deliveryStatus==='נמסר'?'on':''}" data-mark-idx="${idx}" data-mark-val="נמסר" title="סמן שנמסר">✓ נמסר</button>
        <button class="mark-btn bad ${s.deliveryStatus==='לא נמסר'?'on':''}" data-mark-idx="${idx}" data-mark-val="לא נמסר" title="סמן שלא נמסר">✗ לא נמסר</button>
        <span class="spacer"></span>
        ${kindGroup(stopKind(s)) !== 'leaflets' ? '' : `<button class="tehilim-btn ${s.tehilim?'on':''}" data-teh-idx="${idx}" type="button" title="תהילים + מתנה">📖 ${s.tehilim ? 'תהילים + מתנה ✓' : 'תהילים + מתנה'}</button>`}
        <button class="icon-btn" data-def-idx="${idx}" title="סוג המשלוח וכמות" type="button">🏷</button>
        <button class="icon-btn" data-join-idx="${idx}" title="איחוד עם כתובת אחרת באותו בנין (או הפרדה)" type="button">🔗</button>
        <a class="icon-btn" title="נווט ב-Waze (מהמיקום הנוכחי)" href="${wazeLink(s)}" target="_blank" rel="noopener">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M3 11l18-8-8 18-2-8-8-2z"/></svg>
        </a>
        <a class="icon-btn" title="Google Maps — מהכתובת הקודמת" href="${googleMapsFromPrev(idx)}" target="_blank" rel="noopener" style="font-weight:800;font-size:13px">G</a>
        <button class="icon-btn move-btn" data-move-idx="${idx}" title="שנה מיקום בסדר" type="button">⇅</button>
        <button class="icon-btn" data-from-idx="${idx}" title="התחל מכאן — ממשיכים לפי הסדר" type="button">📍</button>
        <button class="icon-btn" data-edit-idx="${idx}" title="ערוך כתובת / הערה">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20h4L19 9l-4-4L4 16v4z"/><path d="M13.5 6.5l4 4"/></svg>
        </button>
        <button class="icon-btn" data-remove-idx="${idx}" title="הסר">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>
        </button>
      </div>`;
    const mz = s.zone ? mainZoneName(s.zone) : '';
    if (mz && (idx === 0 || !state.stops[idx-1] || mainZoneName(state.stops[idx-1].zone) !== mz)){
      let n = 0; for (let k=idx; k<state.stops.length && mainZoneName(state.stops[k].zone) === mz; k++) n++;
      const h = document.createElement('div'); h.className = 'zone-head';
      h.innerHTML = `<span>🏘 ${escapeHtml(mz)} · ${n} כתובות</span>
        <span class="zone-move"><button type="button" data-zmove="-1" data-zidx="${idx}" title="השכונה מוקדם יותר">▲</button><button type="button" data-zmove="1" data-zidx="${idx}" title="השכונה מאוחר יותר">▼</button><button type="button" data-zrev="${idx}" data-zlen="${n}" title="הפוך את סדר השכונה — להתחיל מהקצה השני">🔃</button></span>`;
      wrap.appendChild(h);
    }
    wrap.appendChild(item);
  });

  wrap.querySelectorAll('[data-split-idx]').forEach(btn=>{
    btn.addEventListener('click', async (e)=>{ e.stopPropagation(); const st = state.stops[parseInt(btn.dataset.splitIdx)];
      if (!confirm(`להפריד את "${displayAddr(st.raw)}" בחזרה לכתובות נפרדות?`)) return;
      const n = splitStopInRoute(st); if (n) await afterJoinChange(`הופרד ל-${n} כתובות ✓`); });
  });
  wrap.querySelectorAll('[data-join-idx]').forEach(btn=>{
    btn.addEventListener('click', (e)=>{ e.stopPropagation(); openJoinStop(parseInt(btn.dataset.joinIdx)); });
  });
  wrap.querySelectorAll('[data-def-idx]').forEach(btn=>{
    btn.addEventListener('click', (e)=>{ e.stopPropagation(); openDefineStops([parseInt(btn.dataset.defIdx)]); });
  });
  wrap.querySelectorAll('[data-mark-idx]').forEach(btn=>{
    btn.addEventListener('click', (e)=>{
      e.stopPropagation();
      const idx = parseInt(btn.dataset.markIdx);
      const val = btn.dataset.markVal;
      // tapping the status that's already set clears it (back to "waiting")
      setStopStatus(idx, state.stops[idx].deliveryStatus === val ? 'ממתין' : val);
    });
  });
  wrap.querySelectorAll('[data-teh-idx]').forEach(btn=>{
    btn.addEventListener('click', (e)=>{ e.stopPropagation(); const i = parseInt(btn.dataset.tehIdx); setTehilim([i], !state.stops[i].tehilim); });
  });
  wrap.querySelectorAll('[data-action-idx]').forEach(btn=>{
    btn.addEventListener('click', (e)=>{ e.stopPropagation(); openStopAction(parseInt(btn.dataset.actionIdx)); });
  });
  wrap.querySelectorAll('[data-zrev]').forEach(btn=>{
    btn.addEventListener('click', (e)=>{ e.stopPropagation(); const a = parseInt(btn.dataset.zrev); reverseRange(a, a + parseInt(btn.dataset.zlen) - 1); });
  });
  wrap.querySelectorAll('[data-zmove]').forEach(btn=>{
    btn.addEventListener('click', (e)=>{ e.stopPropagation(); moveZoneBlock(parseInt(btn.dataset.zidx), parseInt(btn.dataset.zmove)); });
  });
  wrap.querySelectorAll('[data-divider]').forEach(btn=>{
    btn.addEventListener('click', (e)=>{
      e.stopPropagation();
      toggleDividedStreet(btn.dataset.divider);
      const on = dividedList().some(d=> streetNameKey(d) === streetNameKey(btn.dataset.divider));
      renderResult();
      toast(on ? `סומן: ב"${btn.dataset.divider}" יש קו הפרדה. לחץ "חשב מחדש" כדי לסדר מחדש` : `בוטל קו ההפרדה ב"${btn.dataset.divider}"`);
    });
  });
  wrap.querySelectorAll('[data-fix-idx]').forEach(btn=>{
    btn.addEventListener('click', (e)=>{ e.stopPropagation(); fixStopPin(parseInt(btn.dataset.fixIdx)); });
  });
  wrap.querySelectorAll('[data-from-idx]').forEach(btn=>{
    btn.addEventListener('click', (e)=>{ e.stopPropagation();
      const i = parseInt(btn.dataset.fromIdx);
      if (confirm(`להתחיל מ"${state.stops[i].raw}"?\nהסדר לא משתנה — ממשיכים ממנה לפי הסדר.`)) reorderFrom({ stopIdx: i }); });
  });
  wrap.querySelectorAll('[data-move-idx]').forEach(btn=>{
    btn.addEventListener('click', (e)=>{ e.stopPropagation(); openMoveStop(parseInt(btn.dataset.moveIdx)); });
  });
  wrap.querySelectorAll('.stop-num').forEach((n,i)=>{
    n.style.cursor = 'pointer'; n.title = 'לחץ כדי לשנות מיקום בסדר';
    n.addEventListener('click', (e)=>{ e.stopPropagation(); const it = n.closest('.stop-item'); openMoveStop(parseInt(it.dataset.idx)); });
  });
  wrap.querySelectorAll('[data-edit-idx]').forEach(btn=>{
    btn.addEventListener('click', ()=> openEditStop(parseInt(btn.dataset.editIdx)));
  });
  wrap.querySelectorAll('[data-remove-idx]').forEach(btn=>{
    btn.addEventListener('click', async ()=>{
      const idx = parseInt(btn.dataset.removeIdx);
      const gone = state.stops.splice(idx,1)[0];
      if (gone) pushTrash('stopTrash', [{ stop: gone, route: currentRouteName() }]);
      toast('העצירה הוסרה · אפשר להחזיר אותה למטה ב"כתובות שהוסרו"');
      renderStopList();
      persistTodayRoute();
      syncOpenSavedRoute();
    });
  });

  attachDragAndDrop(wrap);
  renderStopTrash();
}

function wazeLink(s){
  // No starting point on purpose: Waze always starts from where the car is now.
  return `https://waze.com/ul?ll=${s.lat},${s.lon}&navigate=yes`;
}
// On Android (phone or car screen) open the installed Waze app directly,
// instead of a browser page. If Waze isn't installed, the web link opens.
const IS_ANDROID = /Android/i.test(navigator.userAgent || '');
function wazeAppUrl(httpsUrl){
  const q = httpsUrl.split('?')[1] || '';
  return `intent://?${q}#Intent;scheme=waze;package=com.waze;S.browser_fallback_url=${encodeURIComponent(httpsUrl)};end`;
}
/* ---------- back from Waze → straight to the delivery screen ----------
   Waze can't be closed by another app and doesn't report "arrived". So we
   remember which stop Waze was opened for; the moment the driver comes back
   to the app (Android "back" from Waze, or tapping the app), the big delivery
   screen of that stop opens by itself — and if the GPS shows we're there,
   it says "הגעת". */
const NAV_KEY = 'derech-nav-target';
function rememberNavTarget(href){
  try {
    const ll = (String(href).match(/ll=([-\d.]+),([-\d.]+)/) || []);
    if (!ll[1]) return;
    const la = parseFloat(ll[1]), lo = parseFloat(ll[2]);
    const idx = state.stops.findIndex(s=> s.lat != null && Math.abs(s.lat - la) < 1e-6 && Math.abs(s.lon - lo) < 1e-6);
    if (idx === -1) return;
    localStorage.setItem(NAV_KEY, JSON.stringify({ id: state.stops[idx].id, at: Date.now() }));
  } catch(e){ /* storage unavailable — feature just stays off */ }
}
function onBackFromNavigation(){
  let t = null;
  try { t = JSON.parse(localStorage.getItem(NAV_KEY) || 'null'); } catch(e){}
  if (!t || Date.now() - t.at > 4*3600*1000) return;
  if (Date.now() - t.at < 2500) return; // still switching over to Waze
  try { localStorage.removeItem(NAV_KEY); } catch(e){}
  const idx = state.stops.findIndex(s=> s.id === t.id);
  if (idx === -1 || state.stops[idx].deliveryStatus === 'נמסר') return;
  state.drivingIndex = idx;
  renderDrivingScreen();
  window.scrollTo(0, 0);
  const s = state.stops[idx];
  if ('geolocation' in navigator && s.lat != null){
    navigator.geolocation.getCurrentPosition(pos=>{
      const d = haversineMeters(pos.coords.latitude, pos.coords.longitude, s.lat, s.lon);
      const ov = document.getElementById('drivingOverlay'); if (!ov || state.drivingIndex !== idx) return;
      const b = document.createElement('div');
      b.className = 'arrived-banner' + (d <= 150 ? '' : ' far');
      b.textContent = d <= 150 ? '📍 הגעת ליעד — סמן נמסר' : `עוד ${d >= 1000 ? (d/1000).toFixed(1)+' ק"מ' : Math.round(d)+' מ\''} ליעד`;
      const body = ov.querySelector('.driving-body'); if (body) body.prepend(b);
    }, ()=>{}, { enableHighAccuracy:true, timeout:8000, maximumAge:30000 });
  }
}
document.addEventListener('visibilitychange', ()=>{ if (document.visibilityState === 'visible') onBackFromNavigation(); });
window.addEventListener('focus', onBackFromNavigation);
// after "✓ נמסר", optionally open Waze for the next stop right away
const AUTO_WAZE_KEY = 'derech-auto-waze';
function autoWazeOn(){ try { return localStorage.getItem(AUTO_WAZE_KEY) !== '0'; } catch(e){ return true; } } // on unless turned off
// Open Waze for a stop — must run directly inside the tap (Android blocks
// opening another app from a delayed call).
function openWazeFor(stop){
  if (!stop || stop.lat == null) return;
  const href = wazeLink(stop);
  rememberNavTarget(href);
  if (IS_ANDROID) window.location.href = wazeAppUrl(href);
  else window.open(href, '_blank', 'noopener');
}

document.addEventListener('click', (e)=>{
  const a = e.target && e.target.closest && e.target.closest('a[href^="https://waze.com/ul"]');
  if (a) rememberNavTarget(a.getAttribute('href'));
  if (!a || !IS_ANDROID) return;
  e.preventDefault();
  window.location.href = wazeAppUrl(a.getAttribute('href'));
}, true);
// Starting point for stop #idx = the previous delivery address (or the route's
// start point for the first stop). Waze links can't take a starting point —
// Waze always navigates from where the phone is now — so this is used for the
// Google Maps link, which does support an explicit origin.
function prevPointFor(idx){
  if (idx > 0 && state.stops[idx-1]) return state.stops[idx-1];
  return state.start || null;
}
function googleMapsFromPrev(idx){
  const s = state.stops[idx];
  const o = prevPointFor(idx);
  let url = `https://www.google.com/maps/dir/?api=1&destination=${s.lat},${s.lon}&travelmode=driving`;
  if (o && o.lat != null) url += `&origin=${o.lat},${o.lon}`;
  return url;
}
function googleMapsSingle(s){
  return `https://www.google.com/maps/dir/?api=1&destination=${s.lat},${s.lon}&travelmode=driving`;
}

/* drag & drop reorder */
function attachDragAndDrop(container){
  let dragSrcIdx = null;
  container.querySelectorAll('.stop-item').forEach(item=>{
    item.addEventListener('dragstart', ()=>{
      dragSrcIdx = parseInt(item.dataset.idx);
      item.classList.add('dragging');
    });
    item.addEventListener('dragend', ()=> item.classList.remove('dragging'));
    item.addEventListener('dragover', (e)=>{ e.preventDefault(); item.classList.add('drag-over'); });
    item.addEventListener('dragleave', ()=> item.classList.remove('drag-over'));
    item.addEventListener('drop', async (e)=>{
      e.preventDefault();
      item.classList.remove('drag-over');
      const destIdx = parseInt(item.dataset.idx);
      if (dragSrcIdx===null || dragSrcIdx===destIdx) return;
      await moveStop(dragSrcIdx, destIdx);
    });
  });
}

/* move a whole neighborhood earlier / later (the driver decides: ה, then ג, then ד) */
async function moveZoneBlock(startIdx, dir){
  const key = i=> state.stops[i] && state.stops[i].zone ? mainZoneName(state.stops[i].zone) : '\u0000' + i;
  const blockAt = i=>{ const k = key(i); let a = i, b = i; while (a > 0 && key(a-1) === k) a--; while (b < state.stops.length-1 && key(b+1) === k) b++; return [a, b]; };
  const [a, b] = blockAt(startIdx);
  if (dir < 0 && a === 0) return; if (dir > 0 && b === state.stops.length-1) return;
  const [c, d] = dir < 0 ? blockAt(a-1) : blockAt(b+1);
  const s = state.stops;
  const first = dir < 0 ? s.slice(a, b+1) : s.slice(c, d+1), second = dir < 0 ? s.slice(c, d+1) : s.slice(a, b+1);
  const lo = Math.min(a, c), hi = Math.max(b, d);
  state.stops = s.slice(0, lo).concat(first, second, s.slice(hi+1));
  state.routeIsManual = true;
  renderResult();
  try { if (!state.offline && navigator.onLine !== false) await recomputeRouteGeometry(); } catch(e){}
  renderResult();
  await persistTodayRoute(); syncOpenSavedRoute(); rememberManualOrder();
  toast('סדר השכונות עודכן · נשמר לפעם הבאה');
}

/* move one address to any place in the order (touch friendly — car screen) */
/* ---------- "my notes" filter: who to call after the route ---------- */
let followFilter = 'all';
function renderFollowCard(){
  let card = document.getElementById('followCard');
  const items = state.stops.map((s,i)=>({s,i,k:followKind(s.actionNote)})).filter(x=> x.k);
  if (!items.length){ if (card) card.remove(); return; }
  if (!card){
    card = document.createElement('div'); card.id = 'followCard'; card.className = 'card follow-card';
    const anchor = document.getElementById('qtySummaryCard') || document.querySelector('.summary-banner');
    anchor.after(card);
  }
  const cnt = k=> items.filter(x=> k==='all' || x.k===k).length;
  const chips = [['all','הכול'],['call','📞 להתקשר'],['high','⬆ גבוה'],['other','📝 הערות אחרות']]
    .filter(([k])=> k==='all' || cnt(k))
    .map(([k,l])=>`<button class="chip ${followFilter===k?'on':''}" data-ff="${k}">${l} (${cnt(k)})</button>`).join('');
  const shown = items.filter(x=> followFilter==='all' || x.k===followFilter);
  card.innerHTML = `
    <h2>🗂 סינון ההערות שלי</h2>
    <div class="chips">${chips}</div>
    ${shown.map(({s,i,k})=>`
      <div class="follow-item ${s.called?'done':''}">
        <div class="follow-head"><b>${i+1}. ${escapeHtml(s.raw)}</b> ${k!=='other' ? `<span class="follow-tag ${k}">${FOLLOW[k].label}</span>` : ''}</div>
        ${phonesHtml(s, true) || '<div class="hint">אין מספר טלפון בהערות</div>'}
        <div class="follow-note">📝 ${escapeHtml(s.actionNote)}</div>
        ${k!=='other' ? `<div class="follow-say">מה לומר: ${FOLLOW[k].say}</div>` : ''}
        <label class="check-row"><input type="checkbox" data-called="${i}" ${s.called?'checked':''}> התקשרתי ✓</label>
      </div>`).join('')}`;
  card.querySelectorAll('[data-ff]').forEach(b=> b.addEventListener('click', ()=>{ followFilter = b.dataset.ff; renderFollowCard(); }));
  card.querySelectorAll('[data-called]').forEach(c=> c.addEventListener('change', ()=>{
    const st = state.stops[+c.dataset.called]; if (!st) return;
    st.called = c.checked; persistTodayRoute(); renderResult();
  }));
}
async function moveStop(from, to){
  const n = state.stops.length;
  to = Math.max(0, Math.min(n-1, to));
  if (from === to || from < 0 || from >= n) return;
  const moved = state.stops.splice(from,1)[0];
  state.stops.splice(to,0,moved);
  state.routeIsManual = true; // keep the order the driver chose
  renderResult();
  try { if (!state.offline && navigator.onLine !== false) await recomputeRouteGeometry(); } catch(e){ /* map line updates later */ }
  renderResult();
  await persistTodayRoute();
  if (typeof syncOpenSavedRoute === 'function') syncOpenSavedRoute();
  rememberManualOrder();
  toast(`הכתובת הועברה למקום ${to+1} · הסדר שלך נשמר`);
}
function openMoveStop(idx){
  const s = state.stops[idx]; if (!s) return;
  const n = state.stops.length;
  const old = document.getElementById('moveOverlay'); if (old) old.remove();
  const ov = document.createElement('div');
  ov.id = 'moveOverlay';
  ov.style.cssText = 'position:fixed;top:0;right:0;bottom:0;left:0;z-index:330;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;padding:16px;';
  ov.innerHTML = `
    <div class="card move-dialog">
      <h2>⇅ שינוי מקום בסדר</h2>
      <p class="move-addr">${escapeHtml(s.raw || '')}<br><span class="hint">עכשיו במקום ${idx+1} מתוך ${n}</span></p>
      <div class="move-grid">
        <button class="btn btn-secondary" data-to="0" ${idx===0?'disabled':''}>⏫ ראשון</button>
        <button class="btn btn-secondary" data-to="${n-1}" ${idx===n-1?'disabled':''}>⏬ אחרון</button>
        <button class="btn btn-secondary" data-to="${idx-1}" ${idx===0?'disabled':''}>▲ מקום אחד למעלה</button>
        <button class="btn btn-secondary" data-to="${idx+1}" ${idx===n-1?'disabled':''}>▼ מקום אחד למטה</button>
      </div>
      <label class="move-label">או למקום מספר:
        <input type="number" id="moveToNum" min="1" max="${n}" inputmode="numeric" placeholder="1–${n}">
      </label>
      <div class="row" style="gap:8px;margin-top:12px">
        <button class="btn btn-primary" id="moveGo" style="flex:2">העבר</button>
        <button class="btn btn-ghost" id="moveCancel" style="flex:1">ביטול</button>
      </div>
      <div class="reverse-box">
        <label class="move-label">🔃 להפוך את הסדר מכאן (${idx+1}) עד עצירה מספר:
          <input type="number" id="revToNum" min="1" max="${n}" inputmode="numeric" placeholder="1–${n}">
        </label>
        <button class="btn btn-secondary btn-block" id="revGo" type="button">🔃 הפוך את הקטע</button>
      </div>
    </div>`;
  document.body.appendChild(ov);
  const close = ()=> ov.remove();
  ov.addEventListener('click', e=>{ if (e.target === ov) close(); });
  ov.querySelector('#moveCancel').addEventListener('click', close);
  ov.querySelectorAll('[data-to]').forEach(b=> b.addEventListener('click', ()=>{ close(); moveStop(idx, parseInt(b.dataset.to)); }));
  ov.querySelector('#moveGo').addEventListener('click', ()=>{
    const v = parseInt(ov.querySelector('#moveToNum').value);
    if (!v || v < 1 || v > n){ toast(`הכנס מספר בין 1 ל-${n}`); return; }
    close(); moveStop(idx, v-1);
  });
  ov.querySelector('#revGo').addEventListener('click', ()=>{
    const v = parseInt(ov.querySelector('#revToNum').value);
    if (!v || v < 1 || v > n || v-1 === idx){ toast(`הכנס מספר עצירה אחרת בין 1 ל-${n}`); return; }
    close(); reverseRange(idx, v-1);
  });
}

/* reverse a stretch of the route: you arrive near #A but want to drive to the
   far end of that area first and finish back near where you came in */
async function reverseRange(a, b){
  if (a > b) [a, b] = [b, a];
  a = Math.max(0, a); b = Math.min(state.stops.length - 1, b);
  if (b <= a) return;
  const seg = state.stops.slice(a, b+1).reverse();
  state.stops.splice(a, seg.length, ...seg);
  state.routeIsManual = true;
  renderResult();
  try { if (!state.offline && navigator.onLine !== false) await recomputeRouteGeometry(); } catch(e){}
  renderResult();
  await persistTodayRoute(); syncOpenSavedRoute(); rememberManualOrder();
  toast(`הסדר של עצירות ${a+1}–${b+1} התהפך ✓ · עכשיו מתחילים ב"${displayAddr(state.stops[a].raw)}"`);
}
function openReverseDialog(){
  const n = state.stops.length; if (n < 2) return;
  const old = document.getElementById('revOverlay'); if (old) old.remove();
  const ov = document.createElement('div'); ov.id = 'revOverlay';
  ov.style.cssText = 'position:fixed;top:0;right:0;bottom:0;left:0;z-index:330;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;padding:16px;';
  const opts = state.stops.map((s,i)=> `<option value="${i}">${i+1}. ${escapeHtml(displayAddr(s.raw))}</option>`).join('');
  ov.innerHTML = `<div class="card move-dialog">
      <h2>🔃 הפוך סדר של קטע</h2>
      <p class="hint">בחר מאיזו עצירה עד איזו — הקטע יתהפך: מה שהיה אחרון בקטע יהיה ראשון.</p>
      <label class="move-label">מעצירה:<select id="revFrom">${opts}</select></label>
      <label class="move-label">עד עצירה:<select id="revTo">${opts}</select></label>
      <p class="hint" id="revPreview"></p>
      <div class="row" style="gap:8px;margin-top:10px">
        <button class="btn btn-primary" id="revDo" style="flex:2">🔃 הפוך</button>
        <button class="btn btn-ghost" id="revCancel" style="flex:1">ביטול</button>
      </div></div>`;
  document.body.appendChild(ov);
  const f = ov.querySelector('#revFrom'), t = ov.querySelector('#revTo');
  t.value = String(Math.min(n-1, 4));
  const prev = ()=>{ const a = +f.value, b = +t.value; const lo = Math.min(a,b), hi = Math.max(a,b);
    ov.querySelector('#revPreview').innerHTML = hi > lo ? `אחרי ההיפוך: מתחילים ב<b>${escapeHtml(displayAddr(state.stops[hi].raw))}</b> ומסיימים ב<b>${escapeHtml(displayAddr(state.stops[lo].raw))}</b> (${hi-lo+1} עצירות)` : 'בחר שתי עצירות שונות'; };
  f.addEventListener('change', prev); t.addEventListener('change', prev); prev();
  const close = ()=> ov.remove();
  ov.addEventListener('click', e=>{ if (e.target === ov) close(); });
  ov.querySelector('#revCancel').addEventListener('click', close);
  ov.querySelector('#revDo').addEventListener('click', ()=>{ const a = +f.value, b = +t.value; if (a === b){ toast('בחר שתי עצירות שונות'); return; } close(); reverseRange(a, b); });
}

els('recalcBtn').addEventListener('click', async ()=>{
  if (!state.stops.length){ toast('אין עצירות לחישוב'); return; }
  if (state.routeIsManual){
    // the driver's own order stays exactly as he set it — only the map / distances refresh
    try { await recomputeRouteGeometry(); } catch(e){}
    await persistTodayRoute(); renderResult();
    toast('הסדר שקבעת נשמר ✓ — עודכנו רק המפה והמרחקים');
    return;
  }
  toast('מחשב מחדש...');
  await computeOptimalRoute({ ignoreMemory: true });
});
els('autoReorderBtn').addEventListener('click', async ()=>{
  if (!confirm('לבטל את הסדר שקבעת ולסדר את כל המסלול אוטומטית מחדש?')) return;
  await computeOptimalRoute({ ignoreMemory: true });
});
/* "start from here": the order YOU set stays exactly the same — the route
   just starts at the chosen address and goes on 16, 17, 18 … ; the addresses
   that were before it (and aren't delivered yet) come after the last one.
   Delivered ones stay on top. From GPS: starts at the nearest address. */
async function reorderFrom({ stopIdx, gps }){
  const isDone = s=> s.deliveryStatus === 'נמסר' || s.deliveryStatus === 'לא נמסר';
  let i0 = stopIdx;
  if (i0 == null){
    if (!gps || gps.lat == null){ toast('אין מיקום לנקודת ההתחלה'); return; }
    let bd = Infinity;
    state.stops.forEach((s,i)=>{ if (isDone(s) || s.lat == null) return; const d = haversineMeters(gps.lat, gps.lon, s.lat, s.lon); if (d < bd){ bd = d; i0 = i; } });
    if (i0 == null){ toast('לא נשארו כתובות'); return; }
  }
  const chosen = state.stops[i0];
  if (!chosen) return;
  const done = state.stops.filter(s=> isDone(s) && s !== chosen);
  const after = state.stops.slice(i0 + 1).filter(s=> !isDone(s));
  const before = state.stops.slice(0, i0).filter(s=> !isDone(s));
  state.stops = [...done, chosen, ...after, ...before];
  state.routeIsManual = true; // keep this order from now on
  renderResult();
  try { if (!state.offline && navigator.onLine !== false) await recomputeRouteGeometry(); } catch(e){}
  await persistTodayRoute(); await syncOpenSavedRoute(); renderResult();
  if (document.getElementById('drivingOverlay')){ state.drivingIndex = state.stops.indexOf(chosen); renderDrivingScreen(); }
  toast(`מתחילים מ"${displayAddr(chosen.raw)}" וממשיכים לפי הסדר שלך ✓` + (before.length ? ` · ${before.length} הכתובות שהיו לפניה עברו לסוף` : ''));
}
els('reverseRangeBtn').addEventListener('click', ()=> openReverseDialog());
/* ---------- "order like the day I delivered" ----------
   Takes the monthly report of one day (the order the deliveries were marked
   "נמסר", by time) and puts the route in that same order. Addresses that
   weren't delivered that day are slotted in where they fit best. */
const DAY_ORDER_FIXES = {
  // the driver's own corrections to 19/11 (each: move X right after Y)
  '2026-11-19': [ ['רב חנן 2','רב חנן 12'], ['רב חנן 4','רב חנן 2'], ['הלל 19','הלל 17'], ['ריבל 3','ריב"ל 25'] ]
};
function compactStreet(raw){
  const st = (addrParts(raw).street || '').replace(/["'׳״`.\-]/g,'').split(/\s+/).filter(Boolean);
  while (st.length > 1 && ADDR_STOP.has(st[0])) st.shift();
  return st.join('');
}
function refSame(a, b){
  if (sameAddress({raw:a}, {raw:b})) return true;
  const na = addrNum(a), nb = addrNum(b);
  if (!na || !nb || na.n !== nb.n || (na.l && nb.l && na.l !== nb.l)) return false;
  const ca = compactStreet(a), cb = compactStreet(b);
  return !!ca && !!cb && (ca === cb || (ca.length >= 4 && cb.length >= 4 && wordLev(ca, cb) <= 1));
}
function dayRefOrder(date, withFixes){
  const rows = (state.deliveryLog || []).map((e,i)=> ({ e, i })).filter(x=> x.e.date === date);
  rows.sort((a,b)=> ((a.e.time || '99:99').localeCompare(b.e.time || '99:99')) || (a.i - b.i));
  const ref = [];
  rows.forEach(({e})=>{ const a = String(e.address || '').replace(/\s*\(\d+\/\d+[^)]*\)\s*$/,'').trim();
    if (a && !ref.some(r=> refSame(r, a))) ref.push(a); });
  if (withFixes && DAY_ORDER_FIXES[date]){
    DAY_ORDER_FIXES[date].forEach(([mv, after])=>{
      const i = ref.findIndex(r=> refSame(r, mv)); if (i < 0) return;
      const [x] = ref.splice(i, 1);
      const j = ref.findIndex(r=> refSame(r, after));
      if (j < 0) ref.splice(i, 0, x); else ref.splice(j+1, 0, x);
    });
  }
  return ref;
}
async function applyDayOrder(date, withFixes){
  const ref = dayRefOrder(date, withFixes);
  if (ref.length < 2){ toast('אין מספיק משלוחים ביום הזה'); return; }
  const rank = s=>{ const i = ref.findIndex(r=> refSame(r, s.raw || s.text || '')); return i; };
  const ranked = state.stops.map((s,k)=> ({ s, r: rank(s), k }));
  const known = ranked.filter(x=> x.r >= 0).sort((a,b)=> (a.r - b.r) || (a.k - b.k)).map(x=> x.s);
  const fresh = ranked.filter(x=> x.r < 0).map(x=> x.s);
  state.stops = known;
  fresh.forEach(s=>{ const at = bestInsertIndex(s); state.stops.splice(at, 0, s); });
  state.routeIsManual = true;
  renderResult();
  try { if (!state.offline && navigator.onLine !== false) await recomputeRouteGeometry(); } catch(e){}
  renderResult();
  await persistTodayRoute(); await syncOpenSavedRoute(); rememberManualOrder();
  const [y,m,d] = date.split('-');
  toast(`המסלול סודר לפי ${+d}/${+m} ✓ · ${known.length} כתובות לפי הסדר שלך` + (fresh.length ? ` · ${fresh.length} חדשות נכנסו במקום המתאים` : ''));
}
function openDayOrderDialog(){
  if (state.stops.length < 2){ toast('אין מסלול לסדר'); return; }
  const counts = new Map();
  (state.deliveryLog || []).forEach(e=>{ if (e.date) counts.set(e.date, (counts.get(e.date) || 0) + 1); });
  const days = [...counts.entries()].filter(([,n])=> n >= 3).sort((a,b)=> b[0].localeCompare(a[0])).slice(0, 40);
  if (!days.length){ toast('אין עדיין ימי חלוקה בדוח'); return; }
  const dayName = ['ראשון','שני','שלישי','רביעי','חמישי','שישי','שבת'];
  const label = dt=>{ const [y,m,d] = dt.split('-').map(Number); const w = new Date(y, m-1, d).getDay(); return `יום ${dayName[w]} ${d}/${m}`; };
  const opts = [];
  days.forEach(([dt,n])=>{
    if (DAY_ORDER_FIXES[dt]) opts.push(`<option value="${dt}|1">${label(dt)} · ${n} משלוחים — עם התיקונים שביקשת ✓</option>`);
    opts.push(`<option value="${dt}|0">${label(dt)} · ${n} משלוחים</option>`);
  });
  const old = document.getElementById('dayOrderOverlay'); if (old) old.remove();
  const ov = document.createElement('div'); ov.id = 'dayOrderOverlay';
  ov.style.cssText = 'position:fixed;top:0;right:0;bottom:0;left:0;z-index:330;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;padding:16px;';
  ov.innerHTML = `<div class="card move-dialog">
      <h2>📅 סדר לפי יום שחילקתי</h2>
      <p class="hint">המסלול יסודר באותו סדר שבו חילקת ביום שתבחר (לפי השעות בדוח החודשי). כתובות שלא היו באותו יום ייכנסו במקום הכי מתאים.</p>
      <label class="move-label">יום:<select id="dayOrderSel">${opts.join('')}</select></label>
      <p class="hint" id="dayOrderPreview"></p>
      <div class="row" style="gap:8px;margin-top:10px">
        <button class="btn btn-primary" id="dayOrderDo" style="flex:2">📅 סדר</button>
        <button class="btn btn-ghost" id="dayOrderCancel" style="flex:1">ביטול</button>
      </div></div>`;
  document.body.appendChild(ov);
  const sel = ov.querySelector('#dayOrderSel');
  const prev = ()=>{ const [dt, fx] = sel.value.split('|'); const ref = dayRefOrder(dt, fx === '1');
    const hit = state.stops.filter(s=> ref.some(r=> refSame(r, s.raw || ''))).length;
    ov.querySelector('#dayOrderPreview').innerHTML = `<b>${hit}</b> מתוך ${state.stops.length} הכתובות במסלול נמצאו ביום הזה` + (ref.length ? ` · מתחילים ב<b>${escapeHtml(displayAddr(ref[0]))}</b>` : ''); };
  sel.addEventListener('change', prev); prev();
  const close = ()=> ov.remove();
  ov.addEventListener('click', e=>{ if (e.target === ov) close(); });
  ov.querySelector('#dayOrderCancel').addEventListener('click', close);
  ov.querySelector('#dayOrderDo').addEventListener('click', ()=>{ const [dt, fx] = sel.value.split('|'); close(); applyDayOrder(dt, fx === '1'); });
}
els('dayOrderBtn').addEventListener('click', ()=> openDayOrderDialog());
/* ---------- Tuesday / Thursday split (Beit Shemesh) ----------
   The leaflets arrive on Tuesday, the booklets only on Thursday. Leaflets in
   buildings & streets with NO booklets can be delivered on Tuesday. Two lists
   chosen with the driver: 37 deliveries (basic) or 63 (with what's on the way).
   Makes TWO new saved routes from the open one — the original stays as is. */
const SPLIT_BASIC = [
  'הנביא עמוס 7א','יונה בן אמיתי 49','יונה בן אמיתי 22','אהבת שלום 3','יחזקאל הנביא 27','ירמיהו הנביא 42','נריה הנביא 17','חגי הנביא 4','חגי הנביא 6',
  'רב עמרם 6','רב עמרם 16','רבי חנינא 6','רבי חנינא 24','רבי חנינא 25','אילפא 4','אילפא 14','רב ייבא סבא 14','רבי ברכיה 4','רב עולא 12',
  'ריבל 45','ריבל 25','ריבל 3','מחזיקי הדת 1','האדמו"ר מבעלזא 9','האדמו"ר מבעלזא 11',
  'נחל אוריה 12','נחל שורק 30','נחל לכיש 22','פאבל פרנקל 9','פאבל פרנקל 4',
  'לב שמחה 6','אור החיים 2','קהילות יעקב 2','קהילות יעקב 12','סיני 28','מהרי"ל דיסקין 9' ];
const SPLIT_MORE = [
  'מרים הנביאה 10','הנביא עובדיה 1','עובדיה הנביא 5','יוכבד 2',
  'אביי 19','אביי 32','ריש לקיש 32','רב חנן 2','רב חנן 12','שדרות האמוראים 19','שדרות האמוראים 28','רבינא 13',
  'רבי יוחנן בן זכאי 29','הלל 10','הלל 19','רשב"ג 6','רבי יהושע 4','תכלת מרדכי 10','תכלת מרדכי 12','רבי אלעזר 7','רבי טרפון 8',
  'חזון איש 24','שפת אמת 11','שפת אמת 15','אור שמח 34','רועי קליין 7' ];
// the leaflet deliveries of a stop (booklets / books / other types stay for Thursday)
function leafletOnlyCopy(st){
  const isLeaf = k=> !k || kindGroup(k) === 'leaflets';
  if (st.parts && st.parts.length > 1){
    const lp = st.parts.filter(p=> isLeaf(p.kind) && !/🏛/.test(p.notes || ''));
    if (!lp.length) return null;
    if (lp.length === st.parts.length) return JSON.parse(JSON.stringify(st));
    return null; // a building with booklets too → all of it on Thursday (one stop)
  }
  if (!isLeaf(st.kind) || /🏛/.test(st.notes || '')) return null;
  return JSON.parse(JSON.stringify(st));
}
function splitPlan(list){
  const tue = [], thu = [], found = new Set();
  state.stops.forEach(st=>{
    const hit = list.find(a=> refSame(a, st.raw || ''));
    const c = hit ? leafletOnlyCopy(st) : null;
    if (c){ tue.push(c); found.add(hit); } else thu.push(JSON.parse(JSON.stringify(st)));
  });
  return { tue, thu, missing: list.filter(a=> !found.has(a)) };
}
/* Split by TYPE: every leaflets delivery goes to Tuesday — also the leaflets
   of a building that has booklets too (that building is then in both days:
   leaflets on Tuesday, booklets on Thursday). Thursday = the booklets (and
   books / other types). */
function isLeafPart(st, p){
  const unit = p.qtyLabel ? qtyUnit({ qtyLabel: p.qtyLabel }) : '';
  return kindGroup(partKind(st, p)) === 'leaflets' && !/🏛|חוברות/.test(p.notes || '') && !isBookletsUnit(unit) && !isBooksUnit(unit);
}
function isLeafStop(st){
  const u = qtyUnit(st);
  return kindGroup(stopKind(st)) === 'leaflets' && !/🏛|חוברות/.test(st.notes || '') && !isBookletsUnit(u) && !isBooksUnit(u);
}
// a copy of a stop holding only some of its deliveries
function stopWithParts(st, ps, id){
  const ns = JSON.parse(JSON.stringify(st)); ns.id = id || st.id;
  if (ps.length === 1){ const p = ps[0];
    ns.parts = null; ns.kind = p.kind === 'tehilim' ? 'regular' : (p.kind || ns.kind || null); ns.tehilim = p.kind === 'tehilim' || (!p.kind && !!st.tehilim);
    ns.qty = p.qty ?? null; ns.qtyLabel = p.qtyLabel || (p.kind ? unitOfKind(p.kind === 'tehilim' ? 'regular' : p.kind) : st.qtyLabel) || null;
    ns.notes = p.notes || null; if (p.price != null) ns.basePrice = p.price;
  } else {
    ns.parts = JSON.parse(JSON.stringify(ps));
    const u = new Set(ps.map(p=> qtyUnit({ qtyLabel: p.qtyLabel })));
    ns.qty = u.size === 1 && ps.every(p=> p.qty != null) ? ps.reduce((a,p)=> a + (+p.qty || 0), 0) : null;
    ns.qtyLabel = u.size === 1 ? ps[0].qtyLabel || null : null; ns.kind = null;
    ns.notes = ps.map(p=> p.notes).filter(Boolean).join(' | ') || null;
  }
  return ns;
}
function splitByType(){
  const tue = [], thu = [];
  let mixed = 0, unknown = 0;
  state.stops.forEach(st=>{
    const ps = st.parts && st.parts.length > 1 ? st.parts : null;
    if (ps){
      const lp = ps.filter(p=> isLeafPart(st, p)), bp = ps.filter(p=> !isLeafPart(st, p));
      if (lp.length && bp.length){ mixed++; tue.push(stopWithParts(st, lp, newId())); thu.push(stopWithParts(st, bp)); }
      else if (lp.length) tue.push(JSON.parse(JSON.stringify(st)));
      else thu.push(JSON.parse(JSON.stringify(st)));
    } else if (isLeafStop(st)){ if (!st.kind && st.qty == null) unknown++; tue.push(JSON.parse(JSON.stringify(st))); }
    else thu.push(JSON.parse(JSON.stringify(st)));
  });
  return { tue, thu, mixed, unknown };
}
function openSplitWeekDialog(){
  if (!state.stops.length){ toast('פתח קודם את מסלול בית שמש'); return; }
  const plans = { type: splitByType() };
  const cnt = sts=> sts.reduce((a,s)=> a + deliveryCount(s), 0);
  const old = document.getElementById('splitOverlay'); if (old) old.remove();
  const ov = document.createElement('div'); ov.id = 'splitOverlay';
  ov.style.cssText = 'position:fixed;top:0;right:0;bottom:0;left:0;z-index:330;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;padding:12px;';
  const P0 = plans.type;
  ov.innerHTML = `<div class="card move-dialog" style="max-height:92vh;overflow:auto">
      <h2>✂ פיצול לשלישי ולחמישי</h2>
      <p class="hint"><b>כל העלונים</b> יוצאים ליום שלישי — גם מבנינים שיש בהם חוברות. <b>החוברות</b> נשארות ליום חמישי. נוצרים <b>שני מסלולים שמורים חדשים</b>, באותו סדר כמו עכשיו. המסלול הנוכחי לא משתנה.</p>
      <div class="join-row" style="padding:10px">📦 שלישי — עלונים: <b>${cnt(P0.tue)}</b> משלוחים (${P0.tue.length} כתובות)<br>📘 חמישי — חוברות: <b>${cnt(P0.thu)}</b> משלוחים (${P0.thu.length} כתובות)
        ${P0.mixed ? `<br><small class="hint" style="margin:0">🏢 ${P0.mixed} בנינים עם עלונים וגם חוברות — העלונים בשלישי, החוברות בחמישי</small>` : ''}
        ${P0.unknown ? `<br><small class="hint" style="margin:0">⚠ ${P0.unknown} כתובות בלי סוג וכמות נחשבו עלונים — אם חלק מהן חוברות, הגדר אותן ב-🏷 לפני הפיצול</small>` : ''}</div>
      <p class="hint" style="margin-top:8px">🏁 מה שלא תספיק ביום שלישי — "עד כאן הספקתי" מחזיר אותו לחמישי, וכל כתובת מתאחדת עם החוברות של אותו בנין.</p>
      <div class="row" style="gap:8px;margin-top:10px">
        <button class="btn btn-primary" id="splitDo" style="flex:2">✂ צור את שני המסלולים</button>
        <button class="btn btn-ghost" id="splitCancel" style="flex:1">ביטול</button>
      </div></div>`;
  document.body.appendChild(ov);
  const close = ()=> ov.remove();
  ov.addEventListener('click', e=>{ if (e.target === ov) close(); });
  ov.querySelector('#splitCancel').addEventListener('click', close);
  ov.querySelector('#splitDo').addEventListener('click', async ()=>{
    const P = plans.type;
    if (!P.tue.length){ toast('לא נמצאו כתובות של יום שלישי במסלול הזה'); return; }
    close();
    const base = currentRouteName().replace(/\s*—\s*(שלישי|חמישי).*$/, '');
    const mk = (stops, label)=>{ const snap = templateSnapshot(); snap.stops = stops.map(s=> ({ ...s, deliveryStatus:'ממתין', statusAt:null, eta:null, actionNote:null, chargedPrice:null, called:null }));
      snap.routeIsManual = true; snap.routeGeometry = null; snap.routeName = `${base} — ${label}`;
      const r = { id: newId(), name: snap.routeName, createdAt: Date.now(), snapshot: snap }; state.savedRoutes.push(r); return r; };
    const rTue = mk(P.tue, `שלישי · עלונים (${cnt(P.tue)})`);
    const rThu = mk(P.thu, `חמישי (${cnt(P.thu)})`);
    rTue.snapshot.splitPairId = rThu.id; rThu.snapshot.splitPairId = rTue.id;
    await persistSavedRoutes(); renderSavedRoutes();
    if (confirm(`נוצרו 2 מסלולים שמורים:\n• ${rTue.name}\n• ${base} — חמישי (${cnt(P.thu)})\n\nלפתוח עכשיו את מסלול יום שלישי?`)){
      applySnapshot(rTue.snapshot, false); state.currentSavedRouteId = rTue.id;
      try { if (!state.offline && navigator.onLine !== false) await recomputeRouteGeometry(); } catch(e){}
      await persistTodayRoute(); renderResult(); switchView('result');
    }
    toast('המסלולים של שלישי וחמישי נשמרו ב"מסלולים שמורים" ✓');
  });
}
els('splitWeekBtn').addEventListener('click', openSplitWeekDialog);
els('undoBtn').addEventListener('click', doUndo);
function updateSpecialBtn(){
  const b = document.getElementById('specialToggleBtn'); if (!b) return;
  const m = state.routeSpecial || 'auto', on = specialToday();
  b.textContent = `⭐ היכולות: ${m === 'on' ? 'פועל' : m === 'off' ? 'כבוי' : 'אוטומטי'} (${on ? 'מוצג' : 'לא מוצג'})`;
  b.classList.toggle('btn-primary', on); b.classList.toggle('btn-secondary', !on);
}
els('specialToggleBtn').addEventListener('click', async ()=>{
  const order = ['auto','on','off']; const m = state.routeSpecial || 'auto';
  state.routeSpecial = order[(order.indexOf(m) + 1) % 3];
  renderResult(); await persistTodayRoute(); await syncOpenSavedRoute();
  toast(state.routeSpecial === 'on' ? '⭐ היכולות מוצגות בכל משלוח עלונים (25%)' : state.routeSpecial === 'off' ? 'היכולות כבויות במסלול הזה' : 'אוטומטי — היכולות מוצגות רק בשבוע שסימנת כמיוחד');
});
document.addEventListener('keydown', e=>{ if ((e.ctrlKey || e.metaKey) && !e.shiftKey && (e.key === 'z' || e.key === 'ז') && !/INPUT|TEXTAREA|SELECT/.test((document.activeElement || {}).tagName || '')){ e.preventDefault(); doUndo(); } });
/* ---------- "עד כאן הספקתי": what's left of Tuesday goes back to Thursday ----------
   Every address not marked "נמסר" moves into the Thursday route — each into
   its best place there (or into the box of the same building) — and leaves
   today's route. What was delivered stays (it's in the report). */
function openFinishHereDialog(){
  const left = state.stops.filter(s=> s.deliveryStatus !== 'נמסר');
  if (!left.length){ toast('הכל נמסר — אין מה להעביר 🎉'); return; }
  const others = state.savedRoutes.filter(r=> r.id !== state.currentSavedRouteId);
  if (!others.length){ toast('אין מסלול שמור אחר להעביר אליו (למשל מסלול יום חמישי)'); return; }
  const pair = state.splitPairId && others.find(r=> r.id === state.splitPairId);
  const guess = pair || others.find(r=> /חמישי/.test(r.name)) || others[0];
  const n = left.reduce((a,s)=> a + deliveryCount(s), 0);
  const old = document.getElementById('finishOverlay'); if (old) old.remove();
  const ov = document.createElement('div'); ov.id = 'finishOverlay';
  ov.style.cssText = 'position:fixed;top:0;right:0;bottom:0;left:0;z-index:420;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;padding:12px;';
  ov.innerHTML = `<div class="card move-dialog" style="max-height:92vh;overflow:auto">
      <h2>🏁 עד כאן הספקתי</h2>
      <p class="hint">${state.stops.length - left.length} נמסרו ונשארים כאן (וגם בדוח). <b>${left.length} כתובות (${n} משלוחים)</b> שלא סומנו "נמסר" יעברו למסלול שתבחר — כל אחת במקום הכי נוח שם, וכתובת שכבר יש שם (אותו בנין) תצטרף לקוביה שלה.</p>
      <label class="move-label">להעביר אל:<select id="finishTo">${others.map(r=> `<option value="${r.id}" ${r === guess ? 'selected' : ''}>${escapeHtml(r.name)}</option>`).join('')}</select></label>
      <details style="margin-top:6px"><summary class="hint" style="cursor:pointer">מה יעבור (${left.length})</summary><div class="hint" style="margin:4px 0 0">${left.map(s=> escapeHtml(displayAddr(s.raw))).join(' · ')}</div></details>
      <div class="row" style="gap:8px;margin-top:10px">
        <button class="btn btn-primary" id="finishDo" style="flex:2">🏁 העבר את מה שנשאר</button>
        <button class="btn btn-ghost" id="finishCancel" style="flex:1">ביטול</button>
      </div></div>`;
  document.body.appendChild(ov);
  const close = ()=> ov.remove();
  ov.addEventListener('click', e=>{ if (e.target === ov) close(); });
  ov.querySelector('#finishCancel').addEventListener('click', close);
  ov.querySelector('#finishDo').addEventListener('click', async ()=>{
    const target = state.savedRoutes.find(r=> r.id === ov.querySelector('#finishTo').value); if (!target) return;
    close();
    const moved = moveStopsToSavedRoute(left, target);
    const ids = new Set(left.map(s=> s.id));
    state.stops = state.stops.filter(s=> !ids.has(s.id));
    if (document.getElementById('drivingOverlay')){ document.getElementById('drivingOverlay').remove(); try { stopLiveNav(); } catch(e){} }
    try { if (state.stops.length && !state.offline && navigator.onLine !== false) await recomputeRouteGeometry(); } catch(e){}
    await persistSavedRoutes(); await persistTodayRoute(); await syncOpenSavedRoute(); renderResult();
    toast(`${moved.added + moved.joined} כתובות הועברו ל"${target.name}" ✓${moved.joined ? ` (${moved.joined} הצטרפו לבנין שכבר שם)` : ''}`);
  });
}
// put stops (of the open route) into a saved route: same building → its box, otherwise the best spot
function moveStopsToSavedRoute(stops, target){
  const snap = target.snapshot = target.snapshot || {};
  const saved = { stops: state.stops, start: state.start, end: state.end, same: state.endSameAsStart };
  let added = 0, joined = 0;
  try {
    state.stops = snap.stops = snap.stops || [];
    if (snap.start && snap.start.lat != null){ state.start = snap.start; state.end = snap.end; state.endSameAsStart = snap.endSameAsStart; }
    stops.forEach(src=>{
      const st = JSON.parse(JSON.stringify(src));
      Object.assign(st, { deliveryStatus:'ממתין', statusAt:null, eta:null, actionNote: src.deliveryStatus === 'לא נמסר' ? src.actionNote || null : null, chargedPrice:null, called:null });
      const ex = state.stops.find(x=> x.id !== st.id && sameAddress({ raw: x.raw }, { raw: st.raw }));
      if (ex){ st.id = newId(); state.stops.push(st); if (joinStopsInRoute([ex.id, st.id])){ joined++; return; } state.stops.pop(); }
      if (state.stops.some(x=> x.id === st.id)) st.id = newId();
      if (st.lat != null && state.start && state.start.lat != null) state.stops.splice(bestInsertIndex(st), 0, st); else state.stops.push(st);
      added++;
    });
    snap.stops = state.stops; snap.routeIsManual = true; snap.routeGeometry = null;
    const tot = snap.stops.reduce((a,s)=> a + deliveryCount(s), 0);
    if (/\(\d+\)\s*$/.test(target.name)) target.name = target.name.replace(/\(\d+\)\s*$/, `(${tot})`);
  } finally {
    state.stops = saved.stops; state.start = saved.start; state.end = saved.end; state.endSameAsStart = saved.same;
  }
  return { added, joined };
}
els('finishHereBtn').addEventListener('click', openFinishHereDialog);
document.addEventListener('click', e=>{ const b = e.target && e.target.closest && e.target.closest('#drivingFinishHere'); if (b) openFinishHereDialog(); });



els('fromHereGpsBtn').addEventListener('click', ()=>{
  if (!('geolocation' in navigator)){ toast('אין מיקום במכשיר הזה'); return; }
  toast('מאתר את המיקום שלך…');
  navigator.geolocation.getCurrentPosition(pos=> reorderFrom({ gps: { lat: pos.coords.latitude, lon: pos.coords.longitude } }),
    err=> toast('לא הצלחתי לקבל מיקום (קוד ' + (err && err.code) + ')'), { enableHighAccuracy:true, timeout:15000, maximumAge:30000 });
});

document.querySelectorAll('#routePrefTabs [data-pref]').forEach(btn=>{
  btn.addEventListener('click', async ()=>{
    if (!state.stops.length){ toast('חשב מסלול קודם'); return; }
    state.routePref = btn.dataset.pref;
    document.querySelectorAll('#routePrefTabs [data-pref]').forEach(b=>b.classList.toggle('active', b===btn));
    if (state.routeIsManual){
      // keep the driver's order — only the drawn route changes
      try { await recomputeRouteGeometry(); } catch(e){}
      await persistTodayRoute(); renderResult();
      toast('הסדר שקבעת נשמר — רק קו המסלול עודכן');
      return;
    }
    toast('מחשב מסלול לפי ההעדפה החדשה...');
    await computeOptimalRoute({ ignoreMemory: true });
  });
});

/* =========================================================================
   MAP (Leaflet) — one map, three modes: full route / outbound leg / return leg
========================================================================= */
document.querySelectorAll('#mapTabs [data-mapmode]').forEach(btn=>{
  btn.addEventListener('click', ()=>{
    state.mapMode = btn.dataset.mapmode;
    document.querySelectorAll('#mapTabs [data-mapmode]').forEach(b=>b.classList.toggle('active', b===btn));
    initOrRefreshMap();
  });
});

function startPinIcon(){
  return L.divIcon({html:`<div class="start-pin"><svg viewBox="0 0 24 24" fill="none" stroke="#3fa89f" stroke-width="2.4"><circle cx="12" cy="12" r="3"/></svg></div>`, className:'', iconSize:[30,30], iconAnchor:[15,15]});
}
function endPinIcon(){
  return L.divIcon({html:`<div class="end-pin"><svg viewBox="0 0 24 24" fill="none" stroke="#e15c46" stroke-width="2.4"><path d="M6 3v18M6 4h11l-3 4 3 4H6"/></svg></div>`, className:'', iconSize:[30,30], iconAnchor:[15,15]});
}
function stopPinIcon(idx, s){
  return L.divIcon({html:`<div class="stop-pin ${s.deliveryStatus==='נמסר'?'delivered':s.deliveryStatus==='לא נמסר'?'failed':''}"><span>${idx+1}</span></div>`, className:'', iconSize:[30,30], iconAnchor:[15,28]});
}

function legColor(i, total){
  // Early legs render teal, later legs shift toward orange — so when a route
  // happens to pass the same street twice, the two passes are visibly
  // different (by when in the trip they happen), not just by pin number.
  if (total <= 1) return '#3fa89f';
  const hueStart = 168, hueEnd = 28;
  const t = i/(total-1);
  const hue = hueStart + (hueEnd-hueStart)*t;
  return `hsl(${hue}, 68%, 56%)`;
}
function drawLegGeometries(legGeoms, fallbackGeometry, fallbackColor){
  const lines = [];
  if (legGeoms && legGeoms.length && legGeoms.some(g=>g && g.length)){
    legGeoms.forEach((coords, i)=>{
      if (coords && coords.length){
        lines.push(L.polyline(coords, {color: legColor(i, legGeoms.length), weight:5, opacity:0.88}).addTo(state.map));
      }
    });
  } else if (fallbackGeometry && fallbackGeometry.length){
    lines.push(L.polyline(fallbackGeometry, {color: fallbackColor, weight:4, opacity:0.85}).addTo(state.map));
  }
  return lines;
}

function initOrRefreshMap(){
  if (state.mapProvider === 'google' && window.google && window.google.maps){
    initOrRefreshMapGoogle();
  } else {
    initOrRefreshMapLeaflet();
  }
}

function initOrRefreshMapLeaflet(){
  if (!els('map')) return;
  if (!state.map){
    state.map = L.map('map', { zoomControl:true });
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19, attribution: '© OpenStreetMap contributors'
    }).addTo(state.map);
    state.markersLayer = L.layerGroup().addTo(state.map);
  }
  state.markersLayer.clearLayers();
  (state.routeLines||[]).forEach(line=> state.map.removeLayer(line));
  state.routeLines = [];

  const bounds = [];
  const mode = state.mapMode || 'full';
  const legInfo = els('mapLegInfo');

  if (mode === 'outbound'){
    if (state.start){
      L.marker([state.start.lat, state.start.lon], {icon:startPinIcon()}).addTo(state.markersLayer).bindPopup('התחלה: '+ (state.start.resolvedLabel||state.start.text));
      bounds.push([state.start.lat, state.start.lon]);
    }
    state.stops.forEach((s, idx)=>{
      L.marker([s.lat, s.lon], {icon:stopPinIcon(idx, s)}).addTo(state.markersLayer).bindPopup(`${idx+1}. ${escapeHtml(s.name?s.name+' — '+s.raw:s.raw)}`);
      bounds.push([s.lat, s.lon]);
    });
    state.routeLines = drawLegGeometries(state.outboundLegGeometries, state.outboundGeometry, '#3fa89f');
    if (legInfo) legInfo.textContent = state.outboundDistance!=null
      ? `הלוך: ${fmtKm(state.outboundDistance)} ק"מ · ${fmtDuration(state.outboundDuration)} · צבע הקו מציין את סדר הנסיעה` : '';
  } else if (mode === 'return'){
    if (state.stops.length){
      const last = state.stops[state.stops.length-1];
      const lastIcon = L.divIcon({html:`<div class="stop-pin"><span>${state.stops.length}</span></div>`, className:'', iconSize:[30,30], iconAnchor:[15,28]});
      L.marker([last.lat, last.lon], {icon:lastIcon}).addTo(state.markersLayer).bindPopup('עצירה אחרונה: '+escapeHtml(last.name?last.name+' — '+last.raw:last.raw));
      bounds.push([last.lat, last.lon]);
    }
    const endPoint = state.endSameAsStart ? state.start : state.end;
    if (endPoint){
      L.marker([endPoint.lat, endPoint.lon], {icon:endPinIcon()}).addTo(state.markersLayer).bindPopup('סיום: '+(endPoint.resolvedLabel||endPoint.text));
      bounds.push([endPoint.lat, endPoint.lon]);
    }
    if (state.returnGeometry && state.returnGeometry.length){
      state.routeLines = [L.polyline(state.returnGeometry, {color:'#e5a13c', weight:5, opacity:0.88}).addTo(state.map)];
    }
    if (legInfo) legInfo.textContent = state.returnDistance!=null
      ? `חזור: ${fmtKm(state.returnDistance)} ק"מ · ${fmtDuration(state.returnDuration)}` : '';
  } else {
    if (state.start){
      L.marker([state.start.lat, state.start.lon], {icon:startPinIcon()}).addTo(state.markersLayer).bindPopup('התחלה: '+ (state.start.resolvedLabel||state.start.text));
      bounds.push([state.start.lat, state.start.lon]);
    }
    state.stops.forEach((s, idx)=>{
      L.marker([s.lat, s.lon], {icon:stopPinIcon(idx, s)}).addTo(state.markersLayer).bindPopup(`${idx+1}. ${escapeHtml(s.name?s.name+' — '+s.raw:s.raw)}`);
      bounds.push([s.lat, s.lon]);
    });
    if (!state.endSameAsStart && state.end){
      L.marker([state.end.lat, state.end.lon], {icon:endPinIcon()}).addTo(state.markersLayer).bindPopup('סיום: '+(state.end.resolvedLabel||state.end.text));
      bounds.push([state.end.lat, state.end.lon]);
    }
    state.routeLines = drawLegGeometries(state.legGeometries, state.routeGeometry, '#3fa89f');
    if (legInfo) legInfo.textContent = state.totalDistance!=null
      ? `מסלול מלא: ${fmtKm(state.totalDistance)} ק"מ · ${fmtDuration(state.totalDuration)} · צבע הקו = סדר הנסיעה (טורקיז בהתחלה, כתום לקראת הסוף)` : '';
  }

  setTimeout(()=>{
    state.map.invalidateSize();
    if (bounds.length) state.map.fitBounds(bounds, {padding:[36,36]});
  }, 60);
}

/* ---------- Google Maps variant (used only when a key is configured) ---------- */
function gSvgIcon(svgInner, size){
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 30 30" width="${size}" height="${size}">${svgInner}</svg>`;
  return { url: 'data:image/svg+xml;charset=UTF-8,' + encodeURIComponent(svg),
    scaledSize: new google.maps.Size(size,size), anchor: new google.maps.Point(size/2, size/2) };
}
function gStartIcon(){
  return gSvgIcon(`<circle cx="15" cy="15" r="12" fill="#1c222b" stroke="#3fa89f" stroke-width="3"/><circle cx="15" cy="15" r="4" fill="none" stroke="#3fa89f" stroke-width="2.4"/>`, 30);
}
function gEndIcon(){
  return gSvgIcon(`<circle cx="15" cy="15" r="12" fill="#1c222b" stroke="#e15c46" stroke-width="3"/><path d="M10 6v18M10 7h13l-4 5 4 5H10" stroke="#e15c46" stroke-width="2" fill="none"/>`, 30);
}
function gStopIcon(num, delivered){
  const bg = delivered === 'failed' ? '#e15c46' : delivered ? '#4bab72' : '#3fa89f';
  return gSvgIcon(`<circle cx="15" cy="15" r="13" fill="${bg}" stroke="#0d1613" stroke-width="2"/><text x="15" y="19.5" font-size="13" font-weight="800" text-anchor="middle" fill="#0d1613" font-family="Arial">${num}</text>`, 30);
}
function initOrRefreshMapGoogle(){
  if (!els('map')) return;
  if (!state.gmap){
    state.gmap = new google.maps.Map(els('map'), {
      center: {lat:31.5, lng:35.0}, zoom:8,
      streetViewControl:false, mapTypeControl:false, fullscreenControl:false,
    });
  }
  (state.gMarkers||[]).forEach(m=> m.setMap(null));
  (state.gLines||[]).forEach(l=> l.setMap(null));
  state.gMarkers = []; state.gLines = [];

  const bounds = new google.maps.LatLngBounds();
  const mode = state.mapMode || 'full';
  const legInfo = els('mapLegInfo');

  const addMarker = (lat, lon, icon, title)=>{
    const m = new google.maps.Marker({ position:{lat, lng:lon}, map: state.gmap, icon, title });
    state.gMarkers.push(m); bounds.extend({lat, lng:lon});
  };
  const drawLines = (legGeoms, fallback, fallbackColor)=>{
    if (legGeoms && legGeoms.length && legGeoms.some(g=>g && g.length)){
      legGeoms.forEach((coords,i)=>{
        if (coords && coords.length){
          const path = coords.map(c=>({lat:c[0], lng:c[1]}));
          state.gLines.push(new google.maps.Polyline({ path, strokeColor: legColor(i, legGeoms.length), strokeWeight:5, strokeOpacity:0.88, map: state.gmap }));
        }
      });
    } else if (fallback && fallback.length){
      const path = fallback.map(c=>({lat:c[0], lng:c[1]}));
      state.gLines.push(new google.maps.Polyline({ path, strokeColor: fallbackColor, strokeWeight:4, strokeOpacity:0.85, map: state.gmap }));
    }
  };

  if (mode === 'outbound'){
    if (state.start) addMarker(state.start.lat, state.start.lon, gStartIcon(), 'התחלה');
    state.stops.forEach((s, idx)=> addMarker(s.lat, s.lon, gStopIcon(idx+1, s.deliveryStatus==='נמסר' ? true : s.deliveryStatus==='לא נמסר' ? 'failed' : false), String(idx+1)));
    drawLines(state.outboundLegGeometries, state.outboundGeometry, '#3fa89f');
    if (legInfo) legInfo.textContent = state.outboundDistance!=null
      ? `הלוך: ${fmtKm(state.outboundDistance)} ק"מ · ${fmtDuration(state.outboundDuration)} · צבע הקו מציין את סדר הנסיעה` : '';
  } else if (mode === 'return'){
    if (state.stops.length){
      const last = state.stops[state.stops.length-1];
      addMarker(last.lat, last.lon, gStopIcon(state.stops.length, false), 'עצירה אחרונה');
    }
    const endPoint = state.endSameAsStart ? state.start : state.end;
    if (endPoint) addMarker(endPoint.lat, endPoint.lon, gEndIcon(), 'סיום');
    if (state.returnGeometry && state.returnGeometry.length){
      const path = state.returnGeometry.map(c=>({lat:c[0], lng:c[1]}));
      state.gLines.push(new google.maps.Polyline({ path, strokeColor:'#e5a13c', strokeWeight:5, strokeOpacity:0.88, map: state.gmap }));
    }
    if (legInfo) legInfo.textContent = state.returnDistance!=null
      ? `חזור: ${fmtKm(state.returnDistance)} ק"מ · ${fmtDuration(state.returnDuration)}` : '';
  } else {
    if (state.start) addMarker(state.start.lat, state.start.lon, gStartIcon(), 'התחלה');
    state.stops.forEach((s, idx)=> addMarker(s.lat, s.lon, gStopIcon(idx+1, s.deliveryStatus==='נמסר' ? true : s.deliveryStatus==='לא נמסר' ? 'failed' : false), String(idx+1)));
    if (!state.endSameAsStart && state.end) addMarker(state.end.lat, state.end.lon, gEndIcon(), 'סיום');
    drawLines(state.legGeometries, state.routeGeometry, '#3fa89f');
    if (legInfo) legInfo.textContent = state.totalDistance!=null
      ? `מסלול מלא: ${fmtKm(state.totalDistance)} ק"מ · ${fmtDuration(state.totalDuration)} · צבע הקו = סדר הנסיעה (טורקיז בהתחלה, כתום לקראת הסוף)` : '';
  }

  setTimeout(()=>{
    google.maps.event.trigger(state.gmap, 'resize');
    if (!bounds.isEmpty()) state.gmap.fitBounds(bounds, 60);
  }, 60);
}

/* =========================================================================
   ADD AN ADDRESS TO AN EXISTING ROUTE — inserted at the cheapest place
   (smallest detour), never before stops already delivered.
========================================================================= */
let addStopPicked = null; // set when the person picks a suggestion from the list
(function wireAddStop(){
  const input = els('addStopInput');
  if (!input) return;
  attachAddressAutocomplete(input, (s)=>{ addStopPicked = {text: s.display_name, lat: parseFloat(s.lat), lon: parseFloat(s.lon)}; });
  input.addEventListener('input', ()=>{
    if (input.dataset.justSelected){ delete input.dataset.justSelected; return; }
    addStopPicked = null;
  });
  input.addEventListener('keydown', (e)=>{ if (e.key === 'Enter') els('addStopBtn').click(); });
  els('addStopBtn').addEventListener('click', addStopToRoute);
})();

function bestInsertIndex(pt){
  // positions run from after the last delivered stop to the end of the route
  const start = {lat: state.start.lat, lon: state.start.lon};
  const end = state.endSameAsStart ? start : {lat: state.end.lat, lon: state.end.lon};
  let firstFree = 0;
  state.stops.forEach((s, i)=>{ if (s.deliveryStatus === 'נמסר') firstFree = i + 1; });
  const seq = [start, ...state.stops, end]; // stop i is seq[i+1]
  const d = (a, b)=> haversineMeters(a.lat, a.lon, b.lat, b.lon);
  let best = state.stops.length, bestCost = Infinity;
  for (let i = firstFree; i <= state.stops.length; i++){
    const a = seq[i], b = seq[i+1];
    const cost = d(a, pt) + d(pt, b) - d(a, b);
    if (cost < bestCost - 1){ bestCost = cost; best = i; } // ties → the earlier position
  }
  return best; // insert so the new stop becomes state.stops[best]
}

async function addStopToRoute(){
  if (state.offline || navigator.onLine === false){ toast('אין חיבור — הוספת כתובת צריכה אינטרנט (כדי למצוא אותה במפה)'); return; }
  const input = els('addStopInput');
  const text = input.value.trim();
  if (!text){ toast('הכנס כתובת'); return; }
  if (!state.start || state.start.lat == null){ toast('אין מסלול פתוח — חשב או פתח מסלול קודם'); return; }
  const btn = els('addStopBtn');
  btn.disabled = true; btn.innerHTML = '<span class="spinner"></span> מחפש את הכתובת...';
  try {
    let lat, lon, label, addApprox = false, addCands = [];
    if (addStopPicked && addStopPicked.text === text){
      ({lat, lon} = addStopPicked); label = addStopPicked.text;
    } else {
      const city = els('globalCityInput') ? els('globalCityInput').value.trim() : '';
      const r = await geocodeOne(text, city || null);
      if (!r || !r.length){ toast('הכתובת לא נמצאה — נסה לכתוב אותה אחרת או לבחור מההצעות'); return; }
      lat = parseFloat(r[0].lat); lon = parseFloat(r[0].lon); label = r[0].display_name;
      addApprox = r[0].precise === false; addCands = r;
    }
    const ak = els('addStopKind') ? els('addStopKind').value : 'regular';
    const akBase = ak === 'tehilim' ? 'regular' : ak, aq = els('addStopQty') ? els('addStopQty').value.trim() : '';
    const stop = { approx: addApprox, candidates: addCands, id:newId(), raw:text, name:null, area:null, notes: els('addStopNotes').value.trim() || null,
      kind: akBase, tehilim: ak === 'tehilim', qtyLabel: unitOfKind(akBase), qty: aq === '' ? null : Math.max(0, parseInt(aq, 10) || 0),
      lat, lon, geocodeStatus:'ok', resolvedLabel:label, windowStart:null, windowEnd:null,
      deliveryStatus:'ממתין' };
    const at = bestInsertIndex(stop);
    state.stops.splice(at, 0, stop);
    btn.innerHTML = '<span class="spinner"></span> מעדכן את המסלול...';
    await recomputeRouteGeometry();
    await persistTodayRoute();
    // keep the saved route (if this one came from there) in sync
    const savedMsg = (await syncOpenSavedRoute()) ? ' · המסלול השמור עודכן' : '';
    renderResult();
    input.value = ''; els('addStopNotes').value = ''; if (els('addStopQty')) els('addStopQty').value = ''; addStopPicked = null;
    toast(`נוסף כעצירה ${at+1}: ${label}${savedMsg}`);
  } catch(e){
    toast('לא הצלחתי להוסיף: ' + (e.message || 'שגיאה'));
  } finally {
    btn.disabled = false; btn.textContent = '+ הוסף למסלול';
  }
}

/* ---------- add a whole file to the OPEN route, keeping the driver's order ----------
   New addresses are slotted in where they fit best (nothing else moves); an
   address that is already in the route (same building) joins its box. */
els('addFileToRouteBtn').addEventListener('click', ()=>{
  if (!state.stops.length || !state.start || state.start.lat == null){ toast('אין מסלול פתוח — פתח קודם מסלול'); return; }
  if (state.offline || navigator.onLine === false){ toast('צריך אינטרנט כדי למצוא את הכתובות החדשות'); return; }
  openKindDialog({ title:'📂 איזה משלוח זה הקובץ?', hint:'הכתובות יתווספו למסלול הפתוח בלי לשנות את הסדר הקיים.', okText:'📂 בחר קובץ',
    onSave: ({kind})=>{ state.importKind = kind; els('addFileToRouteInput').click(); } });
});
els('addFileToRouteInput').addEventListener('change', async (e)=>{
  const file = e.target.files[0]; e.target.value = '';
  if (!file) return;
  const btn = els('addFileToRouteBtn'), prog = els('addFileProgress');
  const label = btn.textContent; btn.disabled = true;
  const say = t=>{ prog.textContent = t; };
  try {
    say('קורא את הקובץ…');
    const dataBase64 = await new Promise((res, rej)=>{ const r = new FileReader(); r.onload = ()=> res(r.result.split(',')[1] || ''); r.onerror = ()=> rej(new Error('קריאת הקובץ נכשלה')); r.readAsDataURL(file); });
    const r = await api('/api/parse-addresses', {method:'POST', body:{filename:file.name, dataBase64}});
    const addresses = r.addresses || [];
    if (!addresses.length){ say(''); toast('לא נמצאו כתובות בקובץ'); return; }
    const ik = state.importKind || 'regular', base = ik === 'tehilim' ? 'regular' : ik, unit = unitOfKind(base);
    const city = (els('globalCityInput') && els('globalCityInput').value.trim()) || r.commonCity || '';
    let added = 0, joined = 0, unsure = 0, failed = [];
    for (let k = 0; k < addresses.length; k++){
      const a = addresses[k];
      say(`מוסיף ${k+1} מתוך ${addresses.length}: ${a.text}`);
      const text = a.city && a.city !== city ? `${a.text}, ${a.city}` : a.text;
      const parts = a.parts ? a.parts.map(pp=> ({ ...pp, kind: ik === 'tehilim' ? 'tehilim' : base, qtyLabel: unit })) : null;
      const ns = { id:newId(), raw:text, name:null, area:null, notes:a.notes||null, qty:a.qty ?? null, qtyLabel:unit, kind:base, tehilim: ik === 'tehilim',
        parts, zone:a.area||null, windowStart:null, windowEnd:null, deliveryStatus:'ממתין', geocodeStatus:'ok', candidates:[] };
      // already in the route? → one box, each delivery paid separately
      const ex = state.stops.find(s=> (!s.deliveryStatus || s.deliveryStatus === 'ממתין') && sameAddress({ raw: s.raw }, { raw: text }));
      if (ex){
        ns.lat = ex.lat; ns.lon = ex.lon; state.stops.push(ns);
        if (joinStopsInRoute([ex.id, ns.id])){ joined++; continue; }
        state.stops.pop();
      }
      let res = null;
      try { res = await geocodeOne(text, city || null); } catch(err){ res = null; }
      if (!res || !res.length){ failed.push(text); continue; }
      ns.lat = parseFloat(res[0].lat); ns.lon = parseFloat(res[0].lon); ns.resolvedLabel = res[0].display_name;
      if (res[0].precise === false){ ns.approx = true; ns.candidates = res; unsure++; }
      if (!ns.zone && res[0].area) ns.zone = res[0].area;
      const at = bestInsertIndex(ns);
      state.stops.splice(at, 0, ns); added++;
    }
    say('מעדכן את המפה…');
    state.routeIsManual = true; // the order stays the driver's
    try { await recomputeRouteGeometry(); } catch(err){}
    await persistTodayRoute(); await syncOpenSavedRoute(); rememberManualOrder(); renderResult();
    say(`✓ נוספו ${added} כתובות חדשות${joined ? ` · ${joined} הצטרפו לכתובת שכבר במסלול` : ''}${unsure ? ` · ⚠ ${unsure} עם מיקום לא בטוח (לבדוק)` : ''}${failed.length ? ` · ✗ לא נמצאו: ${failed.join(', ')}` : ''}`);
    toast(`הקובץ נוסף למסלול ✓ — הסדר שלך לא השתנה`);
  } catch(err){
    say(''); toast('לא הצלחתי להוסיף: ' + (err.message || 'שגיאה'));
  } finally {
    btn.disabled = false; btn.textContent = label;
  }
});

// If the open route came from "מסלולים שמורים", keep that saved copy in sync.
async function syncOpenSavedRoute(){
  if (!state.currentSavedRouteId) return false;
  const sr = state.savedRoutes.find(x=> x.id === state.currentSavedRouteId);
  if (!sr) return false;
  sr.snapshot = templateSnapshot();
  await persistSavedRoutes();
  return true;
}

/* =========================================================================
   CHANGE START / RETURN POINT OF AN EXISTING (OR SAVED) ROUTE
========================================================================= */
const epPicked = { start: null, end: null };
function renderEndpointsCard(){
  if (!els('endpointsCard') || !state.start) return;
  const startTxt = state.start.text || state.start.resolvedLabel || '';
  const endTxt = state.endSameAsStart ? '' : ((state.end && (state.end.text || state.end.resolvedLabel)) || '');
  els('epStartInput').value = startTxt;
  els('epEndInput').value = endTxt;
  els('epReturnToStart').checked = !!state.endSameAsStart;
  if (els('epReorder')) els('epReorder').checked = !state.routeIsManual; // your own order isn't touched
  els('epEndWrap').style.display = state.endSameAsStart ? 'none' : '';
  els('endpointsSummary').textContent = 'כרגע: יציאה מ"' + startTxt + '" · ' +
    (state.endSameAsStart ? 'חזרה לנקודת ההתחלה' : 'סיום ב"' + endTxt + '"');
  epPicked.start = null; epPicked.end = null;
}
(function wireEndpoints(){
  if (!els('endpointsCard')) return;
  ['start','end'].forEach(which=>{
    const el = els(which === 'start' ? 'epStartInput' : 'epEndInput');
    attachAddressAutocomplete(el, (r)=>{ epPicked[which] = {text:r.display_name, lat:parseFloat(r.lat), lon:parseFloat(r.lon)}; });
    el.addEventListener('input', ()=>{ if (el.dataset.justSelected){ delete el.dataset.justSelected; return; } epPicked[which] = null; });
  });
  els('epReturnToStart').addEventListener('change', ()=>{
    els('epEndWrap').style.display = els('epReturnToStart').checked ? 'none' : '';
  });
  els('epSaveBtn').addEventListener('click', saveEndpoints);
})();

async function resolvePoint(text, picked, id){
  if (picked && picked.text === text) return { id, text, lat: picked.lat, lon: picked.lon, resolvedLabel: picked.text, geocodeStatus:'ok', candidates:[] };
  const city = els('globalCityInput') ? els('globalCityInput').value.trim() : '';
  const r = await geocodeOne(text, city || null);
  if (!r || !r.length) return null;
  return { id, text, lat: parseFloat(r[0].lat), lon: parseFloat(r[0].lon), resolvedLabel: r[0].display_name, geocodeStatus:'ok', candidates:[] };
}

async function saveEndpoints(){
  if (!state.stops.length){ toast('אין מסלול פתוח'); return; }
  if (state.offline || navigator.onLine === false){ toast('אין חיבור — שינוי נקודות צריך אינטרנט'); return; }
  const startText = els('epStartInput').value.trim();
  const returnToStart = els('epReturnToStart').checked;
  const endText = els('epEndInput').value.trim();
  if (!startText){ toast('הכנס נקודת התחלה'); return; }
  if (!returnToStart && !endText){ toast('הכנס נקודת חזור, או סמן "לחזור לנקודת ההתחלה"'); return; }
  const btn = els('epSaveBtn');
  btn.disabled = true; btn.innerHTML = '<span class="spinner"></span> מחפש את הנקודות...';
  try {
    const curStart = state.start.text || state.start.resolvedLabel || '';
    if (startText !== curStart){
      const p = await resolvePoint(startText, epPicked.start, '__start__');
      if (!p){ toast('נקודת ההתחלה לא נמצאה — נסה לבחור מההצעות'); return; }
      state.start = p;
    }
    if (returnToStart){
      state.endSameAsStart = true;
    } else {
      const curEnd = (!state.endSameAsStart && state.end) ? (state.end.text || state.end.resolvedLabel || '') : '';
      if (endText !== curEnd || state.endSameAsStart){
        const p = await resolvePoint(endText, epPicked.end, '__end__');
        if (!p){ toast('נקודת החזור לא נמצאה — נסה לבחור מההצעות'); return; }
        state.end = p;
      }
      state.endSameAsStart = false;
    }
    btn.innerHTML = '<span class="spinner"></span> מעדכן מסלול...';
    if (els('epReorder').checked && (!state.routeIsManual || confirm('את הסדר קבעת בעצמך — לסדר מחדש אוטומטית?'))){
      await computeOptimalRoute({ ignoreMemory: true }); // also saves today's route
    } else {
      await recomputeRouteGeometry();
      await persistTodayRoute();
      renderResult();
    }
    const synced = await syncOpenSavedRoute();
    toast('הנקודות עודכנו' + (synced ? ' · המסלול השמור עודכן' : ''));
  } catch(e){
    toast('לא הצלחתי לעדכן: ' + (e.message || 'שגיאה'));
  } finally {
    btn.disabled = false; btn.textContent = 'עדכן נקודות';
    renderEndpointsCard();
  }
}

/* =========================================================================
   EDIT A STOP IN AN EXISTING ROUTE — fix the address and/or the courier note.
   A changed address is looked up again and keeps its place in the order.
========================================================================= */
function openEditStop(idx){
  const s = state.stops[idx];
  if (!s) return;
  const old = document.getElementById('editStopOverlay'); if (old) old.remove();
  const ov = document.createElement('div');
  ov.id = 'editStopOverlay';
  ov.style.cssText = 'position:fixed;top:0;right:0;bottom:0;left:0;z-index:300;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;padding:16px;';
  ov.innerHTML = `
    <div class="card" style="width:100%;max-width:440px">
      <h2>עריכת עצירה ${idx+1}</h2>
      <div class="field autocomplete-wrap">
        <label class="field-label">כתובת</label>
        <input type="text" id="editStopAddr" autocomplete="off">
      </div>
      <div class="field">
        <label class="field-label">כמות למסירה (ספרים / יחידות)</label>
        <input type="number" id="editStopQty" min="0" inputmode="numeric" placeholder="לא חובה">
      </div>
      <div class="field">
        <label class="field-label">הערה לשליח</label>
        <textarea id="editStopNotes" style="min-height:80px"></textarea>
      </div>
      <button class="btn btn-secondary btn-block" id="editStopPin" type="button" style="margin-bottom:10px">📍 תקן מיקום על המפה</button>
      <div class="row">
        <button class="btn btn-primary" id="editStopSave">שמור</button>
        <button class="btn btn-secondary" id="editStopCancel">ביטול</button>
      </div>
    </div>`;
  document.body.appendChild(ov);
  const addrEl = document.getElementById('editStopAddr');
  const notesEl = document.getElementById('editStopNotes');
  addrEl.value = s.raw || '';
  notesEl.value = s.notes || '';
  const qtyEl = document.getElementById('editStopQty');
  qtyEl.value = s.qty != null ? s.qty : '';
  let picked = null;
  attachAddressAutocomplete(addrEl, (r)=>{ picked = {text:r.display_name, lat:parseFloat(r.lat), lon:parseFloat(r.lon)}; });
  addrEl.addEventListener('input', ()=>{ if (addrEl.dataset.justSelected){ delete addrEl.dataset.justSelected; return; } picked = null; });
  const close = ()=> ov.remove();
  document.getElementById('editStopCancel').addEventListener('click', close);
  document.getElementById('editStopPin').addEventListener('click', ()=>{ close(); fixStopPin(idx); });
  ov.addEventListener('click', (e)=>{ if (e.target === ov) close(); });
  document.getElementById('editStopSave').addEventListener('click', async ()=>{
    const newText = addrEl.value.trim();
    const newNotes = notesEl.value.trim() || null;
    const qv = qtyEl.value.trim();
    s.qty = qv === '' ? null : Math.max(0, parseInt(qv, 10) || 0);
    if (s.qty != null && !s.qtyLabel) s.qtyLabel = 'ספרים';
    if (!newText){ toast('הכתובת ריקה'); return; }
    const btn = document.getElementById('editStopSave');
    const addrChanged = newText !== (s.raw || '');
    if (addrChanged){
      if (state.offline || navigator.onLine === false){ toast('אין חיבור — שינוי כתובת צריך אינטרנט. אפשר לשנות כרגע רק את ההערה'); return; }
      btn.disabled = true; btn.innerHTML = '<span class="spinner"></span> מחפש...';
      try {
        let lat, lon, label;
        if (picked && picked.text === newText){ ({lat, lon} = picked); label = picked.text; }
        else {
          const city = els('globalCityInput') ? els('globalCityInput').value.trim() : '';
          const r = await geocodeOne(newText, city || null);
          if (!r || !r.length){ toast('הכתובת החדשה לא נמצאה — נסה לכתוב אחרת או לבחור מההצעות'); btn.disabled=false; btn.textContent='שמור'; return; }
          lat = parseFloat(r[0].lat); lon = parseFloat(r[0].lon); label = r[0].display_name;
          s.approx = r[0].precise === false; s.candidates = r;
        }
        s.raw = newText; s.lat = lat; s.lon = lon; s.resolvedLabel = label; s.geocodeStatus = 'ok';
        s.notes = newNotes;
        btn.innerHTML = '<span class="spinner"></span> מעדכן מסלול...';
        await recomputeRouteGeometry();
      } catch(e){
        toast('לא הצלחתי לעדכן: ' + (e.message || 'שגיאה')); btn.disabled=false; btn.textContent='שמור'; return;
      }
    } else {
      s.notes = newNotes;
    }
    await persistTodayRoute();
    const synced = await syncOpenSavedRoute();
    close();
    renderResult();
    toast((addrChanged ? 'הכתובת עודכנה' : 'ההערה עודכנה') + (synced ? ' · המסלול השמור עודכן' : '') +
      (addrChanged ? ' — אפשר ללחוץ "חשב מחדש" לסדר אופטימלי' : ''));
  });
  setTimeout(()=> addrEl.focus(), 50);
}

/* =========================================================================
   SAVE ROUTE / SAVE CUSTOMER FROM RESULT
========================================================================= */
els('saveRouteBtn').addEventListener('click', async ()=>{
  const name = prompt('תן שם למסלול (למשל: מסלול יום ראשון)');
  if (!name) return;
  const id = newId();
  state.savedRoutes.push({ id, name, createdAt: Date.now(), snapshot: templateSnapshot() });
  state.currentSavedRouteId = id;
  await persistSavedRoutes();
  toast('המסלול נשמר');
});

els('exportExcelBtn').addEventListener('click', async ()=>{
  if (!state.stops.length){ toast('אין מסלול לייצוא'); return; }
  const btn = els('exportExcelBtn');
  const originalLabel = btn.textContent;
  btn.disabled = true; btn.innerHTML = '<span class="spinner"></span> מכין קובץ...';
  try {
    const res = await fetch('/api/export-route', {
      method:'POST',
      headers:{'Content-Type':'application/json'},
      credentials:'same-origin',
      body: JSON.stringify({ stops: state.stops, totalDistance: state.totalDistance, totalDuration: state.totalDuration }),
    });
    if (!res.ok){ toast('שגיאה בהפקת הקובץ'); btn.disabled=false; btn.textContent=originalLabel; return; }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = 'מסלול.xlsx';
    document.body.appendChild(a); a.click(); a.remove();
    URL.revokeObjectURL(url);
  } catch(e){
    toast('שגיאה בייצוא הקובץ');
  }
  btn.disabled = false; btn.textContent = originalLabel;
});

/* =========================================================================
   NAVIGATION LAUNCH (multi-stop, chunked for URL limits)
========================================================================= */
els('startDrivingBtn').addEventListener('click', ()=>{
  if (!state.stops.length){ toast('אין עצירות במסלול'); return; }
  // Open the big one-address screen FIRST — it must work even when the car
  // screen has no GPS / no location permission.
  try {
    openDrivingMode();
    window.scrollTo(0, 0);
  } catch(e){
    const ov = document.getElementById('drivingOverlay');
    if (!ov || !ov.innerHTML) alert('שגיאה בפתיחת מסך הנסיעה: ' + (e && e.message));
    console.error(e);
  }
  // Then ask for location, so the permission prompt shows now — not mid-drive.
  if ('geolocation' in navigator){
    try {
      navigator.geolocation.getCurrentPosition(()=>{}, (err)=>{
        if (err && err.code === 1) toast('⚠ אין הרשאת מיקום — הניווט בתוך האפליקציה לא יעבוד. אשרו מיקום בהגדרות, או נווטו עם Waze');
      }, {enableHighAccuracy:true, timeout:15000, maximumAge:60000});
    } catch(e){ /* ignore */ }
  }
});

// Google Maps takes at most 9 stops in between + 1 destination per link,
// so a long route is split into consecutive parts of up to 10 stops. Each
// part starts where the previous one ended.
const GMAPS_STOPS_PER_LINK = 10;
function gmapsDirUrl(origin, stops){
  const dest = stops[stops.length-1];
  const via = stops.slice(0, -1).map(p=> p.lat+','+p.lon).join('|');
  let url = `https://www.google.com/maps/dir/?api=1&destination=${dest.lat},${dest.lon}&travelmode=driving`;
  if (origin) url += `&origin=${origin.lat},${origin.lon}`; // no origin = from where the phone is now
  if (via) url += `&waypoints=${encodeURIComponent(via)}`;
  return url;
}
function buildGoogleMapsChunks(){
  const chunks = [];
  const pts = state.stops;
  let origin = state.start;
  for (let i = 0; i < pts.length; i += GMAPS_STOPS_PER_LINK){
    const slice = pts.slice(i, i + GMAPS_STOPS_PER_LINK);
    const done = slice.every(p=> p.deliveryStatus === 'נמסר');
    chunks.push({url: gmapsDirUrl(origin, slice), from: i+1, to: i + slice.length, done});
    origin = slice[slice.length-1];
  }
  const back = state.endSameAsStart ? state.start : state.end;
  if (back && back.lat != null && pts.length){
    chunks.push({url: gmapsDirUrl(origin, [back]), back: true});
  }
  return chunks;
}
// From where the driver is right now, through the next undelivered stops.
function nextStopsForGoogle(fromIdx){
  const out = [];
  for (let i = Math.max(0, fromIdx||0); i < state.stops.length && out.length < GMAPS_STOPS_PER_LINK; i++){
    if (state.stops[i].deliveryStatus !== 'נמסר') out.push({s: state.stops[i], idx: i});
  }
  return out;
}
function googleMapsNextUrl(fromIdx){
  const next = nextStopsForGoogle(fromIdx);
  if (!next.length) return null;
  return { url: gmapsDirUrl(null, next.map(n=> n.s)), first: next[0].idx+1, last: next[next.length-1].idx+1, count: next.length };
}

/* =========================================================================
   DRIVING MODE — minimal single-stop screen
========================================================================= */
function openDrivingMode(){
  state.drivingIndex = state.stops.findIndex(s=> s.deliveryStatus !== 'נמסר' && s.deliveryStatus !== 'לא נמסר');
  if (state.drivingIndex === -1) state.drivingIndex = state.stops.length; // all done
  renderDrivingScreen();
}
function renderDrivingScreen(){
  let overlay = document.getElementById('drivingOverlay');
  if (overlay) overlay.remove();
  overlay = document.createElement('div');
  overlay.className = 'driving-screen';
  overlay.id = 'drivingOverlay';

  const total = state.stops.length;
  const done = state.stops.filter(s=>s.deliveryStatus==='נמסר').length;

  if (state.drivingIndex >= total){
    overlay.innerHTML = `
      <div class="driving-top"><div class="driving-progress">${done}/${total} נמסרו</div>
        <button class="icon-btn" id="exitDriving"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg></button></div>
      <div class="driving-done">
        <div class="driving-addr">${statusCounts().failed ? 'עברת על כל הכתובות' : 'כל העצירות הושלמו 🎉'}</div>
        <p class="hint">✓ נמסרו ${done} מתוך ${total} · ${fmtKm(state.totalDistance||0)} ק"מ</p>
        ${statusCounts().failed ? `<div class="card" style="text-align:right;margin-top:14px">
          <h2 style="color:var(--danger)">✗ לא נמסרו (${statusCounts().failed})</h2>
          ${state.stops.map((x,i)=> x.deliveryStatus==='לא נמסר' ? `<div class="saved-route-row"><div><div class="saved-route-name">${i+1}. ${escapeHtml(x.raw)}</div>${x.notes?`<div class="saved-route-sub">${escapeHtml(x.notes)}</div>`:''}</div><a class="btn btn-secondary" href="${wazeLink(x)}" target="_blank" rel="noopener">נווט</a></div>` : '').join('')}
          <p class="hint" style="margin-top:10px">כשמוסרים אחת מהן — מסמנים "נמסר" ברשימת העצירות.</p>
        </div>` : ''}
      </div>`;
    document.body.appendChild(overlay);
    overlay.querySelector('#exitDriving').addEventListener('click', ()=>{ stopLiveNav(); overlay.remove(); });
    return;
  }

  const s = state.stops[state.drivingIndex];
  overlay.innerHTML = `
    <div class="driving-top">
      <div class="driving-progress">עצירה ${state.drivingIndex+1} מתוך ${total} · ✓ ${done} נמסרו · ✗ ${statusCounts().failed} לא · ⏳ ${statusCounts().left} נשארו</div>
      <button class="icon-btn" id="exitDriving"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg></button>
    </div>
    <div class="driving-body">
      <div class="driving-stopnum">${state.drivingIndex+1}</div>
      <div class="driving-addr">${escapeHtml(s.name ? s.name+' — '+displayAddr(s.raw) : displayAddr(s.raw))}</div>
      ${s.approx || s.unsure ? `<button class="approx-badge" type="button" onclick="fixStopPin(${state.drivingIndex})">⚠ מיקום לא בטוח — 📍 לחץ לתיקון</button>` : ''}
      ${qtyBadge(s, true)}
      ${s.legDist!=null ? `<div class="driving-meta">${fmtKm(s.legDist)} ק"מ מהעצירה הקודמת · ${fmtDuration(s.legDur)}</div>`:''}
      ${s.windowStart ? `<div class="driving-window">חלון זמן: ${s.windowStart}–${s.windowEnd||''}</div>`:''}
      ${(()=>{ const multi = partsOf(s).length > 1; const g = groupBoxesHtml(s, state.drivingIndex, streetGroups(state.stops), true);
        const n = multi ? '' : notesWithoutPhone(s.notes);
        return `<div style="width:100%;max-width:460px">${g}</div>` + (multi ? '' : phonesHtml(s, true)) +
          (n ? `<div class="stop-notes strong big" style="max-width:460px;text-align:right">📋 ${escapeHtml(n)}</div>` : ''); })()}
      <div style="width:100%;max-width:420px">${actionBox(s, state.drivingIndex, true)}</div>
    </div>
    <div class="driving-actions">
      <button class="btn btn-primary btn-block btn-lg" id="startLiveNavBtn">נווט (עם הכוונה קולית)</button>
      <a class="btn btn-secondary btn-block" id="drvWaze" href="${wazeLink(s)}" target="_blank" rel="noopener">פתח ב-Waze (מהמיקום הנוכחי)</a>
      ${(()=>{ const n = googleMapsNextUrl(state.drivingIndex); return n && n.count > 1
        ? `<a class="btn btn-secondary btn-block" id="drvGNext" href="${n.url}" target="_blank" rel="noopener">Google Maps · ${n.count} העצירות הבאות ברצף</a>` : ''; })()}
      <a class="btn btn-secondary btn-block" id="drvGOne" href="${googleMapsFromPrev(state.drivingIndex)}" target="_blank" rel="noopener">Google Maps לעצירה הזו (מהכתובת הקודמת)</a>
      <div class="row" style="gap:10px">
        <button class="btn btn-lg" id="markDeliveredBtn" style="background:var(--success);color:#0d1613;flex:2">✓ נמסר</button>
        <button class="btn btn-lg btn-danger" id="markFailedBtn" style="flex:1">✗ לא נמסר</button>
      </div>
      <button class="btn btn-ghost btn-block" id="skipStopBtn">דלג בינתיים (בלי לסמן)</button>
      <button class="btn btn-secondary btn-block" id="drivingFixPin" type="button">📍 המיקום לא נכון? תקן על המפה</button>
      <button class="btn btn-secondary btn-block" id="drivingFromHere" type="button">🧭 התחל מכאן — ממשיכים לפי הסדר</button>
      <button class="btn btn-ghost btn-block" id="drivingFinishHere" type="button">🏁 עד כאן הספקתי — השאר ליום חמישי</button>
    </div>`;
  document.body.appendChild(overlay);
  overlay.querySelector('#exitDriving').addEventListener('click', ()=>{ stopLiveNav(); overlay.remove(); });
  overlay.querySelector('#startLiveNavBtn').addEventListener('click', ()=> startLiveNav(s));
  const markAndGo = (status)=>{
    setStopStatus(state.drivingIndex, status);
    advanceDriving();
  };
  overlay.querySelector('#markDeliveredBtn').addEventListener('click', ()=> markAndGo('נמסר'));
  overlay.querySelector('#markFailedBtn').addEventListener('click', ()=> markAndGo('לא נמסר'));
  const fhBtn = overlay.querySelector('#drivingFromHere');
  if (fhBtn) fhBtn.addEventListener('click', ()=> reorderFrom({ stopIdx: state.drivingIndex }));
  const fixBtn = overlay.querySelector('#drivingFixPin');
  if (fixBtn) fixBtn.addEventListener('click', ()=> fixStopPin(state.drivingIndex));
  overlay.querySelector('#skipStopBtn').addEventListener('click', advanceDriving);
  const editBtn = overlay.querySelector('.action-edit');
  if (editBtn) editBtn.addEventListener('click', ()=>{
    const idx = state.drivingIndex;
    openStopAction(idx);
    // refresh the driving screen after saving so the ✓ shows
    const obs = setInterval(()=>{ if (!document.getElementById('actionOverlay')){ clearInterval(obs); if (document.getElementById('drivingOverlay')) renderDrivingScreen(); } }, 300);
  });
}
function advanceDriving(){
  let next = state.drivingIndex + 1;
  while (next < state.stops.length && (state.stops[next].deliveryStatus === 'נמסר' || state.stops[next].deliveryStatus === 'לא נמסר')) next++;
  state.drivingIndex = next;
  renderDrivingScreen();
  renderResult();
}

/* =========================================================================
   LIVE TURN-BY-TURN NAVIGATION — GPS position, moving vehicle marker, and
   spoken directions, using the phone's own GPS and the browser's built-in
   text-to-speech. Waze/Google remain available as a fallback button.
========================================================================= */
function haversineMeters(lat1, lon1, lat2, lon2){
  const R = 6371000;
  const toRad = d => d*Math.PI/180;
  const dLat = toRad(lat2-lat1), dLon = toRad(lon2-lon1);
  const a = Math.sin(dLat/2)**2 + Math.cos(toRad(lat1))*Math.cos(toRad(lat2))*Math.sin(dLon/2)**2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a));
}
function bearingDegrees(lat1, lon1, lat2, lon2){
  const toRad = d => d*Math.PI/180, toDeg = r => r*180/Math.PI;
  const y = Math.sin(toRad(lon2-lon1)) * Math.cos(toRad(lat2));
  const x = Math.cos(toRad(lat1))*Math.sin(toRad(lat2)) - Math.sin(toRad(lat1))*Math.cos(toRad(lat2))*Math.cos(toRad(lon2-lon1));
  return (toDeg(Math.atan2(y, x)) + 360) % 360;
}
function maneuverRotation(modifier){
  const map = {'left':-90,'slight left':-45,'sharp left':-135,'right':90,'slight right':45,'sharp right':135,'straight':0,'uturn':180};
  return map[modifier] ?? 0;
}
function maneuverText(step){
  if (!step) return '';
  const type = step.maneuver.type, modifier = step.maneuver.modifier;
  const name = step.name || '';
  const streetPart = name ? ' אל ' + name : '';
  const dir = {
    left:'שמאלה', right:'ימינה', straight:'ישר',
    'slight left':'שמאלה בעדינות', 'slight right':'ימינה בעדינות',
    'sharp left':'שמאלה בחדות', 'sharp right':'ימינה בחדות', uturn:'פרסה'
  };
  switch(type){
    case 'depart': return 'התחל בנסיעה' + streetPart;
    case 'arrive': return 'הגעת ליעד';
    case 'roundabout': case 'rotary':
      return `בכיכר, צא ביציאה ${step.maneuver.exit||''}` + streetPart;
    case 'turn': return `פנה ${dir[modifier]||'ישר'}` + streetPart;
    case 'continue': return `המשך ${dir[modifier]||'ישר'}` + streetPart;
    case 'merge': return 'התמזג לכביש' + streetPart;
    case 'on ramp': return 'עלה לכביש' + streetPart;
    case 'off ramp': return 'רד מהכביש' + streetPart;
    case 'fork': return `בפיצול, המשך ${dir[modifier]||''}` + streetPart;
    case 'end of road': return `בסוף הכביש, פנה ${dir[modifier]||''}` + streetPart;
    case 'new name': return 'המשך בדרך' + streetPart;
    default: return 'המשך בנסיעה' + streetPart;
  }
}
// The browser's voice list often loads asynchronously — on first call it can
// be empty even though Hebrew voices exist, so we wait for it once and cache
// whichever Hebrew voice (if any) is actually installed on this device.
let _hebrewVoicePromise = null;
function findHebrewVoice(){
  if (_hebrewVoicePromise) return _hebrewVoicePromise;
  _hebrewVoicePromise = new Promise((resolve)=>{
    const pick = ()=> {
      const voices = window.speechSynthesis.getVoices() || [];
      const he = voices.find(v=> v.lang && v.lang.toLowerCase().startsWith('he'));
      resolve(he || null);
    };
    const existing = window.speechSynthesis.getVoices();
    if (existing && existing.length){ pick(); return; }
    window.speechSynthesis.onvoiceschanged = pick;
    setTimeout(pick, 1200); // safety net for browsers that never fire the event
  });
  return _hebrewVoicePromise;
}
async function speak(text){
  if (!('speechSynthesis' in window) || !text) return;
  try {
    window.speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.lang = 'he-IL';
    const voice = await findHebrewVoice();
    if (voice) u.voice = voice;
    else console.warn('No Hebrew voice found on this device — using the browser default, which may mispronounce Hebrew.');
    u.rate = 1.0;
    window.speechSynthesis.speak(u);
  } catch(e){ /* speech not available — silently ignore */ }
}

async function startLiveNav(stop){
  if (!('geolocation' in navigator)){ toast('הדפדפן הזה לא תומך באיתור מיקום'); return; }
  state.liveNav.pendingStop = stop;
  renderLiveNavShell(stop);
  // If permission was already refused, asking again does nothing on most
  // phones — explain how to turn it back on instead of failing silently.
  try {
    if (navigator.permissions && navigator.permissions.query){
      const st = await navigator.permissions.query({name:'geolocation'});
      if (st.state === 'denied'){ showLiveNavPermissionError({code:1}); return; }
      if (st.state === 'prompt'){ showLocationAsk(stop); return; }
    }
  } catch(e){ /* permissions API not available — just ask directly */ }
  requestPositionForNav(stop);
}

// Explicit "allow location" screen: the system prompt then appears right
// after the person taps, which phones and the Android app wrapper handle best.
function showLocationAsk(stop){
  const el = document.getElementById('liveNavPermission');
  if (!el) return;
  el.innerHTML = `<div style="max-width:340px">
    <div style="font-size:40px;margin-bottom:8px">📍</div>
    <p style="font-weight:700;font-size:17px;margin:0 0 6px">צריך את המיקום שלך לניווט</p>
    <p class="hint">בלחיצה על הכפתור הטלפון ישאל אם לאשר גישה למיקום — בחרו "אפשר" (או "בזמן השימוש באפליקציה").</p>
    <button class="btn btn-primary btn-block btn-lg" id="allowLocationBtn">אפשר מיקום והתחל ניווט</button>
    <button class="btn btn-ghost btn-block" id="cancelLocationBtn">ביטול</button>
  </div>`;
  document.getElementById('allowLocationBtn').addEventListener('click', ()=>{
    el.innerHTML = `<div><div class="spinner" style="width:26px;height:26px;margin:0 auto 14px"></div><p class="hint">מאתר את המיקום שלך...</p></div>`;
    requestPositionForNav(stop);
  });
  document.getElementById('cancelLocationBtn').addEventListener('click', stopLiveNav);
}

function requestPositionForNav(stop){
  navigator.geolocation.getCurrentPosition(
    (pos)=> beginLiveNavWithPosition(stop, pos),
    (err)=>{
      // Precise GPS often times out indoors / right after starting — fall
      // back to a quicker, less precise fix before giving up.
      if (err && err.code !== 1){
        navigator.geolocation.getCurrentPosition(
          (pos)=> beginLiveNavWithPosition(stop, pos),
          (err2)=> showLiveNavPermissionError(err2),
          {enableHighAccuracy:false, timeout:20000, maximumAge:60000}
        );
      } else {
        showLiveNavPermissionError(err);
      }
    },
    {enableHighAccuracy:true, timeout:12000, maximumAge:10000}
  );
}

function renderLiveNavShell(stop){
  let overlay = document.getElementById('liveNavOverlay');
  if (overlay) overlay.remove();
  overlay = document.createElement('div');
  overlay.className = 'livenav-screen';
  overlay.id = 'liveNavOverlay';
  overlay.innerHTML = `
    <div class="livenav-exit"><button id="exitLiveNav">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>
    </button></div>
    <div class="livenav-map" id="liveNavMapWrap">
      <div class="livenav-permission" id="liveNavPermission">
        <div>
          <div class="spinner" style="width:26px;height:26px;margin:0 auto 14px"></div>
          <p class="hint">מבקש הרשאת מיקום כדי להתחיל ניווט...</p>
        </div>
      </div>
      <div id="liveNavMap" style="width:100%;height:100%"></div>
    </div>
    <div class="livenav-bottom">
      <div class="lv-target"><b>יעד:</b> ${escapeHtml(stop.name ? stop.name+' — '+stop.raw : stop.raw)}</div>
      <button class="btn" id="lnDeliveredBtn" style="background:var(--success);color:#0d1613">✓ נמסר</button>
      <button class="btn btn-danger" id="lnFailedBtn">✗ לא</button>
      <button class="btn btn-secondary" id="stopLiveNavBtn">עצור</button>
    </div>`;
  document.body.appendChild(overlay);
  overlay.querySelector('#exitLiveNav').addEventListener('click', stopLiveNav);
  overlay.querySelector('#stopLiveNavBtn').addEventListener('click', stopLiveNav);
  const markFromNav = (val)=>{
    const idx = state.stops.indexOf(stop);
    stopLiveNav();
    if (idx === -1) return;
    setStopStatus(idx, val);
    if (document.getElementById('drivingOverlay')){ state.drivingIndex = idx; advanceDriving(); }
  };
  overlay.querySelector('#lnDeliveredBtn').addEventListener('click', ()=> markFromNav('נמסר'));
  overlay.querySelector('#lnFailedBtn').addEventListener('click', ()=> markFromNav('לא נמסר'));
}

function showLiveNavPermissionError(err){
  const el = document.getElementById('liveNavPermission');
  if (!el) return;
  const denied = err && err.code === 1;
  const s = (state.liveNav && state.liveNav.pendingStop) || null;
  const msg = denied
    ? `הגישה למיקום חסומה כרגע.<br><br><b>איך מאשרים:</b><br>
       • <b>באפליקציה:</b> הגדרות הטלפון ← אפליקציות ← דרך חתם סופר ← הרשאות ← מיקום ← "אפשר בזמן השימוש". אם אין שם — אותו דבר עבור <b>Chrome</b>.<br>
       • <b>בדפדפן:</b> לחצו על סמל המנעול/ההגדרות ליד הכתובת ← הרשאות ← מיקום ← אפשר.<br>
       • ודאו גם ש<b>המיקום (GPS) של הטלפון דלוק</b>.<br><br>אחר כך חזרו ולחצו שוב על "נווט".`
    : `לא הצלחנו לקבל מיקום (${escapeHtml((err && err.message) || 'אין אות GPS')}).<br>ודאו שה-GPS דלוק ונסו שוב, רצוי ליד חלון או בחוץ.<br><br><b>במסך מולטימדיה ברכב:</b> ודאו שמותקן ומעודכן <b>Google Chrome</b> ושיש לו הרשאת מיקום (הגדרות ← אפליקציות ← Chrome ← הרשאות ← מיקום), ושהמסך מקבל GPS (למשל ש-Waze מראה את הרכב זז).`;
  el.style.display = '';
  el.innerHTML = `<div style="max-width:380px;text-align:right">
    <p class="hint" style="line-height:1.7">${msg}</p>
    <p class="hint" style="font-size:11.5px;opacity:.7">קוד שגיאה: ${err && err.code != null ? err.code : '—'} · ${('geolocation' in navigator) ? 'יש תמיכה במיקום' : 'אין תמיכה במיקום במכשיר הזה'}</p>
    ${s ? `<a class="btn btn-secondary btn-block" href="${wazeLink(s)}" target="_blank" rel="noopener" style="margin-bottom:8px">נווט ב-Waze במקום</a>` : ''}
    <button class="btn btn-secondary btn-block" id="closeLiveNavErr">סגור</button>
  </div>`;
  document.getElementById('closeLiveNavErr').addEventListener('click', stopLiveNav);
}

async function beginLiveNavWithPosition(stop, pos){
  const lat = pos.coords.latitude, lon = pos.coords.longitude;
  let data;
  try {
    data = await api('/api/directions', {method:'POST', body:{points:[{lat,lon},{lat:stop.lat, lon:stop.lon}]}});
  } catch(e){
    toast(state.offline || navigator.onLine === false ? 'אין חיבור — הניווט הקולי צריך אינטרנט. אפשר לנווט עם Waze (עובד גם עם חיבור חלש)' : 'לא הצלחתי לחשב מסלול ניווט');
    stopLiveNav();
    return;
  }
  if (data.code !== 'Ok' || !data.routes || !data.routes[0]){
    toast('לא נמצא מסלול ליעד הזה');
    stopLiveNav();
    return;
  }
  const route = data.routes[0];
  const steps = (route.legs[0] && route.legs[0].steps) || [];

  const permEl = document.getElementById('liveNavPermission');
  if (permEl) permEl.style.display = 'none';

  state.liveNav.active = true;
  state.liveNav.steps = steps;
  state.liveNav.currentStepIndex = 0;
  state.liveNav.lastAnnouncedIndex = -1;
  state.liveNav.targetStop = stop;
  state.liveNav.lastPos = {lat, lon};

  const geom = route.geometry.coordinates.map(c=>[c[1], c[0]]);

  if (state.mapProvider === 'google' && window.google && window.google.maps){
    const gmap = new google.maps.Map(document.getElementById('liveNavMap'), {
      center: {lat, lng:lon}, zoom:16, disableDefaultUI:true,
    });
    const path = geom.map(c=>({lat:c[0], lng:c[1]}));
    new google.maps.Polyline({ path, strokeColor:'#3fa89f', strokeWeight:5, strokeOpacity:0.9, map: gmap });
    const gBounds = new google.maps.LatLngBounds();
    path.forEach(p=> gBounds.extend(p));
    gmap.fitBounds(gBounds, 40);
    const vehicleMarker = new google.maps.Marker({
      position:{lat, lng:lon}, map: gmap,
      icon: { path:'M 0,-8 8,8 0,4 -8,8 z', fillColor:'#3fa89f', fillOpacity:1, strokeColor:'#0d1613', strokeWeight:1, scale:1.3, rotation:0 },
    });
    new google.maps.Marker({ position:{lat:stop.lat, lng:stop.lon}, map: gmap, title:'יעד' });
    state.liveNav.map = gmap;
    state.liveNav.vehicleMarker = vehicleMarker;
    state.liveNav.provider = 'google';
  } else {
    const lvMap = L.map('liveNavMap', {zoomControl:false, attributionControl:false});
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {maxZoom:19}).addTo(lvMap);
    const line = L.polyline(geom, {color:'#3fa89f', weight:5, opacity:0.9}).addTo(lvMap);
    lvMap.fitBounds(line.getBounds(), {padding:[40,40]});
    const vehicleIcon = L.divIcon({
      html:`<div class="vehicle-marker" id="vehicleMarkerInner"><svg viewBox="0 0 24 24" fill="#3fa89f" stroke="#0d1613" stroke-width="1"><path d="M12 2 L20 20 L12 15 L4 20 Z"/></svg></div>`,
      className:'', iconSize:[26,26], iconAnchor:[13,13]
    });
    const vehicleMarker = L.marker([lat, lon], {icon:vehicleIcon}).addTo(lvMap);
    L.marker([stop.lat, stop.lon]).addTo(lvMap).bindPopup('יעד');
    state.liveNav.map = lvMap;
    state.liveNav.routeLine = line;
    state.liveNav.vehicleMarker = vehicleMarker;
    state.liveNav.provider = 'leaflet';
  }

  renderLiveNavBanner();
  speak(maneuverText(steps[0]));

  state.liveNav.watchId = navigator.geolocation.watchPosition(
    onLiveNavPosition,
    ()=>{ /* transient GPS errors — ignore and keep the last known position */ },
    {enableHighAccuracy:true, maximumAge:1000, timeout:20000}
  );
}

function renderLiveNavBanner(){
  const wrap = document.getElementById('liveNavMapWrap');
  if (!wrap) return;
  let banner = document.getElementById('liveNavBanner');
  const steps = state.liveNav.steps;
  const idx = state.liveNav.currentStepIndex;
  const step = steps[idx];
  if (!banner){
    banner = document.createElement('div');
    banner.className = 'livenav-banner';
    banner.id = 'liveNavBanner';
    wrap.appendChild(banner);
  }
  if (!step){ banner.style.display='none'; return; }
  const rot = maneuverRotation(step.maneuver.modifier);
  banner.innerHTML = `
    <div class="maneuver-icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" style="transform:rotate(${rot}deg)"><path d="M12 19V5M12 5l-6 6M12 5l6 6"/></svg></div>
    <div class="maneuver-text">
      <div class="maneuver-dist" id="lvManeuverDist">—</div>
      <div class="maneuver-instr">${escapeHtml(maneuverText(step))}</div>
    </div>`;
}

function onLiveNavPosition(pos){
  if (!state.liveNav.active) return;
  const lat = pos.coords.latitude, lon = pos.coords.longitude;

  let heading = pos.coords.heading;
  if (heading == null && state.liveNav.lastPos){
    heading = bearingDegrees(state.liveNav.lastPos.lat, state.liveNav.lastPos.lon, lat, lon);
  }
  state.liveNav.lastPos = {lat, lon};

  if (state.liveNav.vehicleMarker){
    if (state.liveNav.provider === 'google'){
      state.liveNav.vehicleMarker.setPosition({lat, lng:lon});
      if (heading != null){
        const icon = state.liveNav.vehicleMarker.getIcon();
        icon.rotation = heading;
        state.liveNav.vehicleMarker.setIcon(icon);
      }
      if (state.liveNav.map) state.liveNav.map.panTo({lat, lng:lon});
    } else {
      state.liveNav.vehicleMarker.setLatLng([lat, lon]);
      const el = document.getElementById('vehicleMarkerInner');
      if (el && heading != null) el.style.transform = `rotate(${heading}deg)`;
      if (state.liveNav.map) state.liveNav.map.panTo([lat, lon], {animate:true});
    }
  }

  const steps = state.liveNav.steps;
  const idx = state.liveNav.currentStepIndex;
  if (idx >= steps.length) return;
  const step = steps[idx];
  const [mLon, mLat] = step.maneuver.location;
  const dist = haversineMeters(lat, lon, mLat, mLon);

  const distEl = document.getElementById('lvManeuverDist');
  if (distEl) distEl.textContent = dist >= 1000 ? (dist/1000).toFixed(1)+' ק"מ' : Math.round(dist)+' מ׳';

  if (dist < 150 && state.liveNav.lastAnnouncedIndex < idx){
    speak(maneuverText(step));
    state.liveNav.lastAnnouncedIndex = idx;
  }

  if (dist < 25){
    if (step.maneuver.type === 'arrive'){
      speak('הגעת ליעד');
      toast('הגעת ליעד');
      stopLiveNav();
      return;
    }
    state.liveNav.currentStepIndex = idx + 1;
    renderLiveNavBanner();
    const nextStep = steps[state.liveNav.currentStepIndex];
    if (nextStep){ speak(maneuverText(nextStep)); state.liveNav.lastAnnouncedIndex = state.liveNav.currentStepIndex; }
  }
}

function stopLiveNav(){
  if (state.liveNav.watchId != null){
    navigator.geolocation.clearWatch(state.liveNav.watchId);
  }
  if (window.speechSynthesis) window.speechSynthesis.cancel();
  if (state.liveNav.map && state.liveNav.provider === 'leaflet'){ state.liveNav.map.remove(); }
  // Google Maps instances have no explicit destroy — removing the overlay's
  // DOM node below is enough to release them.
  state.liveNav = { active:false, watchId:null, steps:[], currentStepIndex:0, map:null, vehicleMarker:null,
    routeLine:null, targetStop:null, lastPos:null, lastAnnouncedIndex:-1, provider:null };
  const overlay = document.getElementById('liveNavOverlay');
  if (overlay) overlay.remove();
}

/* =========================================================================
   CUSTOMERS VIEW
========================================================================= */
els('saveCustomerBtn').addEventListener('click', async ()=>{
  const name = els('newCustName').value.trim();
  const addr = els('newCustAddr').value.trim();
  const area = els('newCustArea').value.trim();
  const ws = els('newCustWinStart').value || null;
  const we = els('newCustWinEnd').value || null;
  if (!name || !addr){ toast('הכנס שם וכתובת'); return; }

  const btn = els('saveCustomerBtn');
  btn.disabled = true; btn.innerHTML = '<span class="spinner"></span> שומר...';
  let lat=null, lon=null;
  try {
    const r = await geocodeOne(addr);
    if (r && r.length){ lat = parseFloat(r[0].lat); lon = parseFloat(r[0].lon); }
  } catch(e){ /* keep null, still save address text */ }
  btn.disabled = false; btn.textContent = 'שמור כתובת';

  state.customers.push({ id:newId(), name, addr, area: area||null, lat, lon, windowStart:ws, windowEnd:we });
  await persistCustomers();
  els('newCustName').value=''; els('newCustAddr').value=''; els('newCustArea').value='';
  els('newCustWinStart').value=''; els('newCustWinEnd').value='';
  renderCustomers();
  toast(lat!=null ? 'הלקוח נשמר ואומת' : 'הלקוח נשמר, אך הכתובת תאומת שוב בעת בניית מסלול');
});

function renderCustomers(){
  refreshAreaFilters();
  const filterArea = els('areaFilterCustomers').value;
  const list = els('customersList');
  const filtered = state.customers.filter(c=> !filterArea || c.area === filterArea);
  els('customersEmpty').style.display = state.customers.length ? 'none' : 'block';
  list.innerHTML = '';
  filtered.forEach(c=>{
    const row = document.createElement('div');
    row.className = 'cust-row';
    row.innerHTML = `
      <div class="cust-info">
        <div class="cust-name">${escapeHtml(c.name)}</div>
        <div class="cust-addr">${escapeHtml(c.addr)}</div>
        <div style="margin-top:4px;display:flex;gap:6px;flex-wrap:wrap">
          ${c.area ? `<span class="badge badge-muted">${escapeHtml(c.area)}</span>` : ''}
          ${c.windowStart ? `<span class="badge badge-accent">${c.windowStart}–${c.windowEnd||''}</span>` : ''}
        </div>
      </div>
      <button class="icon-btn" data-delcust="${c.id}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg></button>`;
    list.appendChild(row);
  });
  list.querySelectorAll('[data-delcust]').forEach(btn=>{
    btn.addEventListener('click', async ()=>{
      if (!confirm('למחוק את הלקוח הזה?')) return;
      state.customers = state.customers.filter(c=>c.id!==btn.dataset.delcust);
      await persistCustomers();
      renderCustomers();
    });
  });
}
els('areaFilterCustomers').addEventListener('change', renderCustomers);

/* =========================================================================
   SAVED ROUTES VIEW
========================================================================= */
function renderSavedRoutes(){
  renderMergeList();
  const list = els('savedRoutesList');
  els('savedRoutesEmpty').style.display = state.savedRoutes.length ? 'none' : 'block';
  list.innerHTML = '';
  state.savedRoutes.slice().reverse().forEach(r=>{
    const row = document.createElement('div');
    row.className = 'saved-route-row';
    const stopsCount = r.snapshot.stops ? r.snapshot.stops.length : 0;
    row.innerHTML = `
      <div>
        <div class="saved-route-name">${escapeHtml(r.name)}</div>
        <div class="saved-route-sub">${stopsCount} עצירות · נשמר ${new Date(r.createdAt).toLocaleDateString('he-IL')}</div>
        ${(()=>{ const st = (r.snapshot.stops||[]); st.forEach(migrateQty); const g = new Map(); st.forEach(x=>{ if (x.qty!=null) g.set(+x.qty, (g.get(+x.qty)||0)+1); });
          if (!g.size) return '';
          const tot = [...g.entries()].reduce((a,[q,n])=> a+q*n, 0);
          return `<div class="saved-qty">📦 ${[...g.entries()].sort((a,b)=>b[0]-a[0]).map(([q,n])=>`<b>${q}</b>×${n}`).join(' · ')} <span class="hint">(סה"כ ${tot})</span></div>`; })()}
      </div>
      <div class="row" style="min-width:auto;gap:6px">
        ${r.mergeCheck ? `<button class="btn btn-ghost" data-mergecheck="${r.id}" title="בדיקת חיבור">🔍</button>` : ''}
        <button class="btn btn-secondary" data-openroute="${r.id}">פתח</button>
        <button class="icon-btn" data-delroute="${r.id}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg></button>
      </div>`;
    list.appendChild(row);
  });
  list.querySelectorAll('[data-mergecheck]').forEach(btn=> btn.addEventListener('click', ()=>{
    renderMergeCheck(btn.dataset.mergecheck);
    const box = els('mergeResult'); if (box) box.scrollIntoView({ behavior:'smooth', block:'center' });
  }));
  list.querySelectorAll('[data-openroute]').forEach(btn=>{
    btn.addEventListener('click', async ()=>{
      const r = state.savedRoutes.find(x=>x.id===btn.dataset.openroute);
      applySnapshot(r.snapshot, false);
      state.currentSavedRouteId = r.id;
      undoStack = []; undoLastSig = null; // a different route — its own undo history
      state.mapMode = 'full';
      document.querySelectorAll('#mapTabs [data-mapmode]').forEach(b=>b.classList.toggle('active', b.dataset.mapmode==='full'));
      if (!state.offline && navigator.onLine !== false) await recomputeRouteGeometry();
      renderResult();
      switchView('result');
      toast('המסלול נטען');
    });
  });
  list.querySelectorAll('[data-delroute]').forEach(btn=>{
    btn.addEventListener('click', async ()=>{
      if (!confirm('למחוק את המסלול השמור הזה?')) return;
      state.savedRoutes = state.savedRoutes.filter(r=>r.id!==btn.dataset.delroute);
      await persistSavedRoutes();
      renderSavedRoutes();
    });
  });
}

/* =========================================================================
   MERGE SAVED ROUTES → a NEW saved route (the originals stay as they are).
   The same address in both becomes one stop holding every delivery, each
   with its own type (booklets / leaflets / books), amount and price.
========================================================================= */
function sourceKind(stop, part, snap){
  const label = (part && part.qtyLabel) || stop.qtyLabel || '';
  if (part && part.kind) return part.kind;
  if (stop.kind) return stop.kind;
  if (snap.routeKind === 'books' || isBooksUnit(qtyUnit({ qtyLabel: label }))) return 'books';
  if (isBookletsUnit(qtyUnit({ qtyLabel: label }))) return 'booklets';
  return stop.tehilim ? 'tehilim' : 'regular';
}
// Is this the same building written differently? "יעקב אדלשטין 13" =
// "הרב יעקב אדלשטיין 13" = "אדלשטיין 13": same number, and the street words of
// one are inside the other (a missing "הרב"/"רבי", or a one-letter typo).
const ADDR_STOP = new Set(['הרב','רבי','ר','רב','הר','שדרות','שד','רחוב','רח','סמטת','משעול','דרך']);
function addrNum(raw){ const m = normalizeAddr(raw).match(/(\d{1,4})\s*([א-ת](?![א-ת]))?/); return m ? { n: m[1], l: m[2] || '' } : null; }
function streetWords(raw){
  const st = addrParts(raw).street || '';
  const w = st.replace(/["'׳״`.\-]/g,' ').split(/\s+/).filter(Boolean);
  const core = w.filter(x=> !ADDR_STOP.has(x));
  return core.length ? core : w;
}
function wordLev(a,b){ if (a === b) return 0; if (Math.abs(a.length-b.length) > 1) return 2;
  const d = Array.from({length:a.length+1}, (_,i)=> [i, ...Array(b.length).fill(0)]); for (let j=1;j<=b.length;j++) d[0][j]=j;
  for (let i=1;i<=a.length;i++) for (let j=1;j<=b.length;j++) d[i][j] = Math.min(d[i-1][j]+1, d[i][j-1]+1, d[i-1][j-1]+(a[i-1]===b[j-1]?0:1)); return d[a.length][b.length]; }
function wordsInside(A, B){ return A.every(a=> B.some(b=> a === b || (a.length >= 4 && b.length >= 4 && wordLev(a,b) <= 1))); }
function sameAddress(a, b){
  const na = addrNum(a.raw), nb = addrNum(b.raw);
  if (!na || !nb || na.n !== nb.n) return false;
  if (na.l && nb.l && na.l !== nb.l) return false;
  const wa = streetWords(a.raw), wb = streetWords(b.raw);
  // the street name must match — two pins close together on different streets
  // (a corner: הרצוג 5 / הרצל 5) are only offered to the driver as "looks similar".
  // The MAIN word (the last one: אדלשטיין, גרוסמן, קיסמא, הירדן) has to be the
  // same — so "רבי יעקב 11" is never joined to "יעקב אדלשטיין 11".
  if (!wa.length || !wb.length) return false;
  const la = wa[wa.length-1], lb = wb[wb.length-1];
  const lastSame = la === lb || (la.length >= 4 && lb.length >= 4 && wordLev(la, lb) <= 1);
  return lastSame && (wordsInside(wa, wb) || wordsInside(wb, wa));
}
function mergeSavedRoutes(routes, name){
  const out = [];
  routes.forEach(r=>{
    const snap = r.snapshot || {};
    const rPrice = (snap.routePrice != null && snap.routePrice !== '') ? +snap.routePrice : null;
    (snap.stops || []).forEach(st=>{
      const parts = partsOf(st).map(p=> ({ notes: p.notes, qty: p.qty ?? null, qtyLabel: p.qtyLabel || st.qtyLabel || null,
        kind: sourceKind(st, p, snap), price: p.price != null ? p.price : rPrice, route: r.name }));
      const ex = out.find(o=> sameAddress(o, st));
      if (!ex){
        const ns = { ...st, id: newId(), deliveryStatus:'ממתין', statusAt:null, eta:null, actionNote:null, chargedPrice:null, called:null, parts, mergedFrom: [{ raw: st.raw, route: r.name, n: parts.length }] };
        parts.forEach(p=> p.srcRaw = st.raw);
        out.push(ns);
      } else {
        // keep the fuller street name ("הרב יעקב אדלשטיין 13" over "אדלשטיין 13"),
        // written the normal way — not Google's long "11, …, ישראל" label
        const nice = x=> normalizeAddr(x);
        if (nice(st.raw).length > nice(ex.raw).length) ex.raw = nice(st.raw);
        else if (nice(ex.raw) !== String(ex.raw).split(',')[0].trim() || /,/.test(ex.raw)) ex.raw = nice(ex.raw);
        (ex.mergedFrom = ex.mergedFrom || []).push({ raw: st.raw, route: r.name, n: parts.length });
        parts.forEach(p=> p.srcRaw = st.raw);
        ex.parts = ex.parts.concat(parts);
        if ((ex.approx || ex.unsure) && !(st.approx || st.unsure) && st.lat != null){ ex.lat = st.lat; ex.lon = st.lon; ex.approx = false; ex.unsure = false; ex.resolvedLabel = st.resolvedLabel; }
        if (!ex.zone && st.zone) ex.zone = st.zone;
      }
    });
  });
  out.forEach(st=>{
    if (st.parts.length === 1){
      const p = st.parts[0]; st.kind = p.kind; st.qty = p.qty; st.qtyLabel = p.qtyLabel; st.notes = p.notes;
      st.basePrice = p.price; st.parts = null;
    } else {
      const units = new Set(st.parts.map(p=> qtyUnit({ qtyLabel: p.qtyLabel })));
      st.qty = units.size === 1 && st.parts.every(p=> p.qty != null) ? st.parts.reduce((a,p)=> a + (+p.qty||0), 0) : null;
      st.qtyLabel = units.size === 1 ? st.parts[0].qtyLabel : null;
      st.kind = null;
      st.notes = st.parts.map(p=> p.notes).filter(Boolean).join(' | ');
    }
  });
  const first = routes[0].snapshot || {};
  const snapshot = { start: first.start, end: first.end, endSameAsStart: first.endSameAsStart, routePref: first.routePref || 'fastest',
    departureTime: null, stops: out, routeGeometry: null, routeIsManual: false, routeKind: 'auto', routeName: name, routePrice: null };
  const r = { id: newId(), name, createdAt: Date.now(), snapshot };
  state.savedRoutes.push(r);
  // check: nothing lost, and which addresses look alike but were NOT joined
  const srcDeliveries = routes.reduce((a,rt)=> a + ((rt.snapshot && rt.snapshot.stops) || []).reduce((b,st)=> b + deliveryCount(st), 0), 0);
  const joined = out.filter(st=> (st.mergedFrom || []).length > 1).map(st=> st.id);
  const suspects = [];
  for (let i=0;i<out.length;i++) for (let j=i+1;j<out.length;j++){
    const a = out[i], b = out[j]; const na = addrNum(a.raw), nb = addrNum(b.raw);
    const near = a.lat != null && b.lat != null && haversineMeters(a.lat, a.lon, b.lat, b.lon) < 60;
    const sameNum = na && nb && na.n === nb.n;
    const wa = streetWords(a.raw), wb = streetWords(b.raw);
    const shareWord = wa.some(x=> wb.some(y=> x === y || (x.length >= 4 && y.length >= 4 && wordLev(x,y) <= 1)));
    if ((sameNum && (shareWord || near)) || (near && shareWord && haversineMeters(a.lat, a.lon, b.lat, b.lon) < 25)) suspects.push([a.id, b.id]);
  }
  const srcStops = routes.reduce((a,rt)=> a + ((rt.snapshot && rt.snapshot.stops) || []).length, 0);
  r.mergeCheck = { srcDeliveries, srcStops, joined, suspects };
  return { route: r, stops: out.length, deliveries: out.reduce((a,st)=> a + deliveryCount(st), 0), srcDeliveries, joined, suspects };
}
function renderMergeList(){
  const box = els('mergeList'); if (!box) return;
  box.innerHTML = state.savedRoutes.length < 2 ? '<p class="hint">צריך לפחות שני מסלולים שמורים.</p>'
    : state.savedRoutes.map(r=> `<label class="check-row merge-row"><input type="checkbox" data-merge="${r.id}"> ${escapeHtml(r.name)} <span class="hint" style="margin:0">(${(r.snapshot.stops||[]).length} כתובות)</span></label>`).join('');
}
els('mergeBtn').addEventListener('click', async ()=>{
  const ids = [...document.querySelectorAll('[data-merge]:checked')].map(c=> c.dataset.merge);
  if (ids.length < 2){ toast('סמן לפחות שני מסלולים'); return; }
  const routes = ids.map(id=> state.savedRoutes.find(r=> r.id === id)).filter(Boolean);
  const name = els('mergeName').value.trim() || routes.map(r=> r.name).join(' + ');
  const res = mergeSavedRoutes(routes, name);
  await persistSavedRoutes();
  els('mergeName').value = '';
  renderSavedRoutes();
  renderMergeCheck(res.route.id);
  toast(`נוצר מסלול חדש "${name}": ${res.stops} עצירות, ${res.deliveries} משלוחים`);
});
// After a merge: show that nothing was lost, what was joined, and offer to
// join look-alike addresses by hand.
function renderMergeCheck(routeId){
  const box = els('mergeResult'); if (!box) return;
  const r = state.savedRoutes.find(x=> x.id === routeId); if (!r || !r.mergeCheck){ box.innerHTML = ''; return; }
  const stops = r.snapshot.stops, byId = new Map(stops.map(s=> [s.id, s]));
  const mc = r.mergeCheck;
  const total = stops.reduce((a,st)=> a + deliveryCount(st), 0);
  mc.suspects = (mc.suspects || []).filter(([a,b])=> byId.has(a) && byId.has(b));
  const ok = total === mc.srcDeliveries;
  box.innerHTML = `
    <div class="merge-check ${ok ? 'ok' : 'bad'}">
      <div class="mc-line">${ok ? '✓' : '⚠'} במסלולים המקוריים: <b>${mc.srcDeliveries}</b> משלוחים · במסלול החדש: <b>${total}</b> משלוחים ב-<b>${stops.length}</b> עצירות ${ok ? '— שום משלוח לא חסר' : '— יש הפרש! כדאי לבדוק'}</div>
      ${(()=>{ const J = stops.filter(st=> (st.mergedFrom || []).length > 1);
        return J.length ? `<details open><summary>🔗 ${J.length} עצירות שחוברו — בדוק שכל חיבור נכון:</summary><div class="mc-list">${J.map(st=> `<div class="mc-pair"><span>${st.mergedFrom.map(m=> `${escapeHtml(m.raw)} <small>(${escapeHtml(m.route)})</small>`).join(' &nbsp;⇄&nbsp; ')}</span>
          <button class="btn btn-ghost" data-splitstop="${st.id}">✂ הפרד — אלה כתובות שונות</button></div>`).join('')}</div></details>` : ''; })()}
      ${(()=>{ const rows = []; stops.forEach((st,k)=> (st.mergedFrom || [{ raw: st.raw, route: '' }]).forEach(m=> rows.push({ m, st, k })));
        rows.sort((a,b)=> String(a.m.raw).localeCompare(String(b.m.raw), 'he'));
        const srcCount = (mc.srcStops != null) ? mc.srcStops : rows.length;
        return `<details><summary>📋 כל ${rows.length} הכתובות מהמסלולים המקוריים${rows.length === srcCount ? ' — כולן נמצאות ✓' : ' — ⚠ חסרות ' + (srcCount - rows.length)} (לחץ לרשימה)</summary>
          <div class="mc-list">${rows.map(x=> `<div>• ${escapeHtml(x.m.raw)} <small>(${escapeHtml(x.m.route || '')})</small>${x.m.raw !== x.st.raw ? ` ← בעצירה <b>${escapeHtml(x.st.raw)}</b>` : ''}</div>`).join('')}</div></details>`; })()}
      ${mc.suspects.length ? `<div class="mc-sus"><b>❓ כתובות שנראות דומות ולא חוברו — בדוק:</b>
        ${mc.suspects.map(([a,b],k)=> `<div class="mc-pair"><span>${escapeHtml(byId.get(a).raw)} &nbsp;⇄&nbsp; ${escapeHtml(byId.get(b).raw)}</span>
          <button class="btn btn-secondary" data-joinpair="${k}">🔗 חבר — זה אותו בנין</button><button class="btn btn-ghost" data-keeppair="${k}">לא, אלה שונות</button></div>`).join('')}</div>` : '<div class="mc-line">✓ לא נמצאו כתובות דומות שלא חוברו</div>'}
    </div>`;
  box.querySelectorAll('[data-joinpair]').forEach(btn=> btn.addEventListener('click', async ()=>{
    const [a,b] = mc.suspects[+btn.dataset.joinpair]; const A = byId.get(a), B = byId.get(b); if (!A || !B) return;
    const toParts = st=> (st.parts ? st.parts : [{ notes: st.notes, qty: st.qty ?? null, qtyLabel: st.qtyLabel || null, kind: st.kind || stopKind(st), price: st.basePrice ?? null, route: '' }]).map(p=> ({ ...p, srcRaw: p.srcRaw || st.raw }));
    A.parts = toParts(A).concat(toParts(B));
    const units = new Set(A.parts.map(p=> qtyUnit({ qtyLabel: p.qtyLabel })));
    A.qty = units.size === 1 && A.parts.every(p=> p.qty != null) ? A.parts.reduce((x,p)=> x + (+p.qty||0), 0) : null;
    A.qtyLabel = units.size === 1 ? A.parts[0].qtyLabel : null; A.kind = null;
    A.notes = A.parts.map(p=> p.notes).filter(Boolean).join(' | ');
    (A.parts || []).forEach(p=>{ if (!p.srcRaw) p.srcRaw = A.raw; });
    A.mergedFrom = (A.mergedFrom || [{ raw: A.raw, route: '' }]).concat(B.mergedFrom || [{ raw: B.raw, route: '' }]);
    if (String(B.raw).length > String(A.raw).length) A.raw = B.raw;
    r.snapshot.stops = r.snapshot.stops.filter(x=> x.id !== b);
    mc.suspects.splice(+btn.dataset.joinpair, 1); mc.joined.push(A.id);
    await persistSavedRoutes(); renderSavedRoutes(); renderMergeCheck(routeId); toast('חוברו לעצירה אחת ✓');
  }));
  box.querySelectorAll('[data-splitstop]').forEach(btn=> btn.addEventListener('click', async ()=>{
    const st = byId.get(btn.dataset.splitstop); if (!st || !st.parts) return;
    // one stop per original address, each with its own deliveries
    const groups = new Map(); st.parts.forEach(p=>{ const k = p.srcRaw || st.raw; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(p); });
    const pieces = [...groups.entries()].map(([raw, ps], k)=>{
      const ns = { ...st, id: k === 0 ? st.id : newId(), raw, parts: ps.length > 1 ? ps : null, mergedFrom: (st.mergedFrom || []).filter(m=> m.raw === raw) };
      if (ps.length === 1){ const p = ps[0]; ns.kind = p.kind; ns.qty = p.qty; ns.qtyLabel = p.qtyLabel; ns.notes = p.notes; ns.basePrice = p.price; }
      else { const u = new Set(ps.map(p=> qtyUnit({ qtyLabel: p.qtyLabel }))); ns.qty = u.size === 1 && ps.every(p=> p.qty != null) ? ps.reduce((x,p)=> x + (+p.qty||0), 0) : null; ns.qtyLabel = u.size === 1 ? ps[0].qtyLabel : null; ns.kind = null; ns.notes = ps.map(p=> p.notes).filter(Boolean).join(' | '); }
      return ns;
    });
    const i = r.snapshot.stops.findIndex(x=> x.id === st.id);
    r.snapshot.stops.splice(i, 1, ...pieces);
    await persistSavedRoutes(); renderSavedRoutes(); renderMergeCheck(routeId); toast(`הופרד ל-${pieces.length} עצירות ✓`);
  }));
  box.querySelectorAll('[data-keeppair]').forEach(btn=> btn.addEventListener('click', async ()=>{
    mc.suspects.splice(+btn.dataset.keeppair, 1); await persistSavedRoutes(); renderMergeCheck(routeId);
  }));
}

/* =========================================================================
   RE-CHECK SAVED ROUTES AGAINST GOOGLE — read-only comparison. Nothing is
   saved unless the person presses "עדכן" on a specific saved route, and even
   then only that saved route's pins change (never today's route in progress
   and never the monthly delivery log).
========================================================================= */
const RECHECK_CITIES = ['ביתר עילית','מודיעין עילית','בית שמש','בני ברק','ירושלים','אלעד','קרית ספר','קריית ספר','רכסים','צפת','אשדוד','טבריה','חיפה','נתניה','פתח תקווה','רמת גן','עמנואל','חריש','קרית גת','קריית גת','תל אביב','רחובות','אופקים','נתיבות','קרית יערים','קריית יערים','גבעת זאב','ערד','אשקלון','חולון','בת ים','כרמיאל','קרית אתא','עפולה','טלזסטון','מגדל העמק'];
function cityOfLabel(label){
  const t = String(label||'').replace(/["'׳״-]/g,'');
  return RECHECK_CITIES.find(c=> t.includes(c.replace(/["'׳״-]/g,''))) || null;
}
function routeMainCity(stops){
  const count = {};
  stops.forEach(s=>{ const c = cityOfLabel(s.resolvedLabel) || cityOfLabel(s.raw); if (c) count[c] = (count[c]||0)+1; });
  const best = Object.keys(count).sort((a,b)=> count[b]-count[a])[0];
  return best || null;
}
const recheckState = {}; // routeId -> [{idx, raw, oldLat, oldLon, oldLabel, newLat, newLon, newLabel, dist, status}]
async function recheckRoute(r, onStep){
  const stops = (r.snapshot && r.snapshot.stops) || [];
  const city = routeMainCity(stops);
  const out = [];
  for (let i=0;i<stops.length;i++){
    const s = stops[i];
    const q = s.raw || s.text || '';
    const row = { idx:i, raw:q, oldLat:s.lat, oldLon:s.lon, oldLabel:s.resolvedLabel||'' };
    try {
      const ownCity = cityOfLabel(q);
      const res = await geocodeOne(q, ownCity ? null : city);
      if (!res || !res.length){ row.status = 'notfound'; }
      else if (res[0].precise === false){ row.status = 'unsure'; row.cands = res; row.newLabel = res[0].display_name; }
      else {
        row.newLat = parseFloat(res[0].lat); row.newLon = parseFloat(res[0].lon); row.newLabel = res[0].display_name;
        if (s.lat == null || s.lon == null){ row.status = 'new'; row.dist = null; }
        else {
          row.dist = Math.round(haversineMeters(s.lat, s.lon, row.newLat, row.newLon));
          row.status = row.dist <= 120 ? 'same' : 'moved';
        }
      }
    } catch(e){ row.status = 'error'; row.err = e.detail || e.message; }
    out.push(row);
    if (onStep) onStep(i+1, stops.length);
  }
  recheckState[r.id] = out;
  return out;
}
function fmtMeters(m){ return m >= 1000 ? (m/1000).toFixed(1)+' ק"מ' : m+' מ\''; }
function renderRecheck(){
  const box = els('recheckResults');
  box.innerHTML = '';
  state.savedRoutes.forEach(r=>{
    const rows = recheckState[r.id];
    if (!rows) return;
    const moved = rows.filter(x=> x.status==='moved' || x.status==='new');
    const same = rows.filter(x=> x.status==='same').length;
    const nf = rows.filter(x=> x.status==='notfound' || x.status==='error' || x.status==='unsure');
    const div = document.createElement('div');
    div.className = 'recheck-route';
    div.innerHTML = `
      <div class="recheck-head"><b>${escapeHtml(r.name)}</b> · ${rows.length} כתובות</div>
      <div class="recheck-sum">
        <span class="ok">✓ ${same} בלי שינוי</span>
        <span class="warn">⚠ ${moved.length} זזו</span>
        <span class="bad">✗ ${nf.length} לא נמצאו ב-Google</span>
      </div>
      ${moved.length ? `<div class="recheck-list">${moved.sort((a,b)=>(b.dist||0)-(a.dist||0)).map(x=>`
        <label class="recheck-item"><input type="checkbox" data-rid="${r.id}" data-idx="${x.idx}" checked>
          <div><div class="addr">${x.idx+1}. ${escapeHtml(x.raw)} ${x.dist!=null?`<span class="dist">זז ${fmtMeters(x.dist)}</span>`:'<span class="dist">חדש</span>'}</div>
          <div class="was">היה: ${escapeHtml(x.oldLabel||'—')}</div>
          <div class="now">Google: ${escapeHtml(x.newLabel||'')}</div></div></label>`).join('')}</div>` : ''}
      ${nf.length ? `<div class="recheck-list">${nf.map(x=>`<div class="recheck-item nf"><div><div class="addr">${x.idx+1}. ${escapeHtml(x.raw)}</div><div class="was">${x.status==='error' ? 'שגיאה: '+escapeHtml(x.err||'') : x.status==='unsure' ? '⚠ Google לא מצא את הבניין המדויק (הכי קרוב: ' + escapeHtml(x.newLabel||'') + ')' : 'Google לא מצא — נשאר המיקום הקודם'}</div>
          <button class="btn btn-secondary" style="margin-top:6px" data-fixrid="${r.id}" data-fixidx="${x.idx}">📍 סמן על המפה</button></div></div>`).join('')}</div>` : ''}
      ${moved.length ? `<button class="btn btn-secondary" data-applyrecheck="${r.id}">עדכן את ${moved.length} המיקומים המסומנים במסלול השמור הזה</button>` : ''}`;
    box.appendChild(div);
  });
  box.querySelectorAll('[data-fixrid]').forEach(btn=>{
    btn.addEventListener('click', ()=>{
      const r = state.savedRoutes.find(x=> x.id===btn.dataset.fixrid); if (!r) return;
      const idx = +btn.dataset.fixidx; const st = r.snapshot.stops[idx]; if (!st) return;
      const row = (recheckState[r.id]||[]).find(y=> y.idx===idx) || {};
      openPinFixer({ title: st.raw, lat: st.lat, lon: st.lon, candidates: row.cands || [], onSave: async (lat, lon)=>{
        st.lat = lat; st.lon = lon; st.approx = false; st.resolvedLabel = st.raw + ' 📍 (סומן ידנית)';
        savePinFix(st.raw, routeMainCity(r.snapshot.stops) || '', lat, lon, st.resolvedLabel);
        r.snapshot.routeGeometry = null;
        await persistSavedRoutes();
        row.status = 'same'; row.dist = 0;
        renderRecheck(); toast('המיקום נשמר במסלול השמור ✓');
      } });
    });
  });
  box.querySelectorAll('[data-applyrecheck]').forEach(btn=>{
    btn.addEventListener('click', async ()=>{
      const rid = btn.dataset.applyrecheck;
      const r = state.savedRoutes.find(x=> x.id===rid);
      const rows = recheckState[rid] || [];
      const picked = [...box.querySelectorAll(`input[data-rid="${rid}"]:checked`)].map(i=> +i.dataset.idx);
      if (!r || !picked.length){ toast('לא סומנו כתובות'); return; }
      if (!confirm(`לעדכן ${picked.length} מיקומים במסלול השמור "${r.name}"?\nהמסלול שאתה באמצע והדוח החודשי לא ישתנו.`)) return;
      picked.forEach(idx=>{
        const x = rows.find(y=> y.idx===idx); const s = r.snapshot.stops[idx];
        if (!x || !s || x.newLat==null) return;
        s.lat = x.newLat; s.lon = x.newLon; s.resolvedLabel = x.newLabel; s.geocodeStatus = 'ok';
      });
      r.snapshot.routeGeometry = null; // the line on the map is recalculated next time it's opened
      await persistSavedRoutes();
      delete recheckState[rid];
      renderRecheck();
      toast('המסלול השמור עודכן ✓');
    });
  });
}
async function showGoogleUsage(){
  const el = els('googleUsageLine'); if (!el) return;
  try {
    const cfg = await api('/api/config');
    if (!cfg || !cfg.googleUsage){ el.textContent = ''; return; }
    const u = cfg.googleUsage;
    el.innerHTML = `🔒 חיפושי Google החודש: <b>${u.count}</b> מתוך <b>${u.limit}</b> — בתוך המכסה החינמית. כשמגיעים לתקרה האפליקציה מפסיקה לפנות ל-Google עד החודש הבא, כך שאין חיוב. כתובת שכבר נמצאה נשמרת ולא נספרת שוב.`;
  } catch(e){ el.textContent = ''; }
}
els('recheckAllBtn').addEventListener('click', async ()=>{
  const btn = els('recheckAllBtn');
  if (!state.savedRoutes.length){ toast('אין מסלולים שמורים'); return; }
  if (state.offline || navigator.onLine === false){ toast('צריך אינטרנט לבדיקה'); return; }
  try {
    const cfg = await api('/api/config');
    if (!cfg || !cfg.googleSearch){ alert('מפתח Google לא מוגדר בשרת — הבדיקה לא תהיה מול Google.'); return; }
    if (cfg.googleUsage && cfg.googleUsage.count >= cfg.googleUsage.limit){ alert('נוצלה המכסה החינמית של Google לחודש הזה — הבדיקה תהיה אפשרית בחודש הבא.'); return; }
  } catch(e){ /* keep going */ }
  btn.disabled = true;
  const prog = els('recheckProgress');
  for (let k=0;k<state.savedRoutes.length;k++){
    const r = state.savedRoutes[k];
    await recheckRoute(r, (i,n)=>{ prog.textContent = `בודק "${r.name}" (${k+1}/${state.savedRoutes.length}) — כתובת ${i} מתוך ${n}…`; });
    renderRecheck();
  }
  prog.textContent = 'הבדיקה הסתיימה. שום דבר לא שונה — אפשר לעדכן מסלול רק בלחיצה על "עדכן".';
  showGoogleUsage();
  btn.disabled = false;
});

/* =========================================================================
   DASHBOARD
========================================================================= */
function renderDashboard(){
  const hasRoute = state.stops.length > 0;
  els('todayEmptyHint').style.display = hasRoute ? 'none' : 'block';
  els('todayStats').style.display = hasRoute ? 'block' : 'none';
  if (hasRoute){
    const done = state.stops.filter(s=>s.deliveryStatus==='נמסר').length;
    els('dStatTotal').textContent = state.stops.length;
    els('dStatDone').textContent = done;
    els('dStatLeft').textContent = state.stops.length - done;
    els('dStatDist').textContent = state.totalDistance!=null ? fmtKm(state.totalDistance) : '—';
    els('dStatTime').textContent = state.totalDuration!=null ? fmtDuration(state.totalDuration) : '—';
  }
  els('historyCount').textContent = state.history.length ? `${state.history.length} מסלולים שהושלמו` : 'אין עדיין היסטוריה';
}
els('dContinueBtn').addEventListener('click', ()=>{ switchView('result'); });
els('dDrivingBtn').addEventListener('click', ()=>{ openDrivingMode(); });
els('dHistoryBtn').addEventListener('click', ()=>{
  const card = els('historyCard');
  card.style.display = card.style.display==='none' ? 'block':'none';
  if (card.style.display==='block') renderHistory();
});
function renderHistory(){
  const list = els('historyList');
  if (!state.history.length){ list.innerHTML = '<div class="empty-state"><p>אין עדיין היסטוריה.</p></div>'; return; }
  list.innerHTML = state.history.slice().reverse().map(h=>`
    <div class="saved-route-row">
      <div>
        <div class="saved-route-name">${new Date(h.completedAt).toLocaleDateString('he-IL')}</div>
        <div class="saved-route-sub">${h.stopsCount} משלוחים · ${fmtKm(h.distance)} ק"מ</div>
      </div>
    </div>`).join('');
}

/* =========================================================================
   AUTH — register / login / logout / forgot & reset password
========================================================================= */
function showApp(user){
  state.currentUser = user;
  document.getElementById('authGate').style.display = 'none';
  document.getElementById('app').style.display = '';
  const nameEl = document.getElementById('currentUserName');
  if (nameEl) nameEl.textContent = user.name;
}
function showAuthGate(){
  document.getElementById('authGate').style.display = 'flex';
  document.getElementById('app').style.display = 'none';
}

function authError(msg){
  const el = document.getElementById('authErrorMsg');
  if (!el) return;
  el.textContent = msg || '';
  el.style.display = msg ? 'block' : 'none';
}
function authInfo(msg){
  const el = document.getElementById('authInfoMsg');
  if (!el) return;
  el.innerHTML = msg || '';
  el.style.display = msg ? 'block' : 'none';
}

function switchAuthMode(mode){
  ['login','register','forgot','reset'].forEach(m=>{
    document.getElementById('authForm-'+m).style.display = (m===mode) ? 'block' : 'none';
  });
  authError(''); authInfo('');
}

document.querySelectorAll('[data-authmode]').forEach(el=>{
  el.addEventListener('click', (e)=>{ e.preventDefault(); switchAuthMode(el.dataset.authmode); });
});

document.getElementById('loginForm').addEventListener('submit', async (e)=>{
  e.preventDefault();
  authError('');
  const email = document.getElementById('loginEmail').value.trim();
  const password = document.getElementById('loginPassword').value;
  try {
    const r = await api('/api/login', {method:'POST', body:{email, password}});
    await afterAuthSuccess(r.user);
  } catch(err){ authError(err.message); }
});

document.getElementById('registerForm').addEventListener('submit', async (e)=>{
  e.preventDefault();
  authError('');
  const name = document.getElementById('regName').value.trim();
  const email = document.getElementById('regEmail').value.trim();
  const password = document.getElementById('regPassword').value;
  try {
    const r = await api('/api/register', {method:'POST', body:{name, email, password}});
    await afterAuthSuccess(r.user);
  } catch(err){ authError(err.message); }
});

document.getElementById('forgotForm').addEventListener('submit', async (e)=>{
  e.preventDefault();
  authError(''); authInfo('');
  const email = document.getElementById('forgotEmail').value.trim();
  try {
    const r = await api('/api/forgot-password', {method:'POST', body:{email}});
    if (r.resetLink){
      authInfo(`בסביבה הזו אין עדיין שירות מייל מוגדר, אז הנה קישור האיפוס ישירות: <a href="${r.resetLink}">${r.resetLink}</a>`);
    } else {
      authInfo('אם קיים חשבון עם האימייל הזה, נשלח אליו קישור לאיפוס סיסמה.');
    }
  } catch(err){ authError(err.message); }
});

document.getElementById('resetForm').addEventListener('submit', async (e)=>{
  e.preventDefault();
  authError('');
  const token = document.getElementById('resetToken').value;
  const password = document.getElementById('resetPassword').value;
  try {
    await api('/api/reset-password', {method:'POST', body:{token, password}});
    const me = await api('/api/me');
    await afterAuthSuccess(me.user);
  } catch(err){ authError(err.message); }
});

document.getElementById('logoutBtn').addEventListener('click', async ()=>{
  try { await api('/api/logout', {method:'POST'}); } catch(e){}
  clearOfflineCopy();
  state.currentUser = null;
  showAuthGate();
  switchAuthMode('login');
});

function loadGoogleMapsScript(key){
  if (window.google && window.google.maps) return Promise.resolve();
  if (window.__gmapsLoadingPromise) return window.__gmapsLoadingPromise;
  window.__gmapsLoadingPromise = new Promise((resolve, reject)=>{
    window.__gmapsReadyCallback = ()=> resolve();
    const script = document.createElement('script');
    script.src = `https://maps.googleapis.com/maps/api/js?key=${encodeURIComponent(key)}&callback=__gmapsReadyCallback`;
    script.async = true;
    script.onerror = ()=> reject(new Error('טעינת Google Maps נכשלה'));
    document.head.appendChild(script);
  });
  return window.__gmapsLoadingPromise;
}

async function afterAuthSuccess(user, offline){
  showApp(user);
  // keep this device's older copies BEFORE loading overwrites them
  const olderCopies = [readOfflineCopy(), ...readBackups()];
  if (offline) loadFromOfflineCopy(); else await loadAll();
  if (!offline){
    try { const r = recoverFromDeviceCopies(olderCopies);
      if (r.logs || r.stops) setTimeout(()=> toast(`נמצאו בגיבוי של המכשיר: ${r.logs} משלוחים ו-${r.stops} כתובות שנמחקו — אפשר לשחזר אותם בסל המחזור`), 2500);
    } catch(e){ console.error(e); }
  }
  try { const n = fixMergedDeliveries(); if (n) setTimeout(()=> toast(`הדוח תוקן: נוספו ${n} משלוחים לכתובות שהיו בהן כמה אנשים`), 1500); } catch(e){ console.error(e); }
  try {
    if (state.offline) throw new Error('offline');
    const cfg = await api('/api/config');
    if (cfg.googleMapsKey){
      await loadGoogleMapsScript(cfg.googleMapsKey);
      state.mapProvider = 'google';
    } else {
      state.mapProvider = 'leaflet';
    }
  } catch(e){
    state.mapProvider = 'leaflet'; // Google failed to load (bad key, network, etc) — fall back quietly
  }
  renderDashboard();
  switchView('dashboard');
  askLocationOnStart();
}

// Ask for location as soon as the app opens (once permission is still
// "undecided"), so the phone / car screen shows its "allow location?"
// dialog right away instead of in the middle of a route.
async function askLocationOnStart(){
  if (!('geolocation' in navigator)) return;
  try {
    if (navigator.permissions && navigator.permissions.query){
      const st = await navigator.permissions.query({name:'geolocation'});
      if (st.state === 'granted') return;
      if (st.state === 'denied'){ showLocationBanner(true); return; }
    }
  } catch(e){ /* no permissions API — just ask */ }
  navigator.geolocation.getCurrentPosition(
    ()=>{ const b = document.getElementById('locBanner'); if (b) b.remove(); },
    (err)=>{ if (err && err.code === 1) showLocationBanner(true); },
    {enableHighAccuracy:true, timeout:20000, maximumAge:60000}
  );
}
function showLocationBanner(denied){
  if (document.getElementById('locBanner')) return;
  const b = document.createElement('div');
  b.id = 'locBanner';
  b.style.cssText = 'position:sticky;top:0;z-index:59;background:#e15c46;color:#fff;font-weight:700;font-size:13.5px;padding:9px 12px;display:flex;gap:10px;align-items:center;justify-content:center;flex-wrap:wrap;text-align:center';
  b.innerHTML = `<span>📍 אין הרשאת מיקום — הניווט בתוך האפליקציה לא יעבוד.</span>
    <button style="background:#fff;color:#e15c46;border:none;border-radius:6px;padding:5px 10px;font-weight:800;cursor:pointer;font-family:inherit" id="locRetry">נסה שוב</button>
    <button style="background:transparent;color:#fff;border:1px solid #fff;border-radius:6px;padding:5px 10px;cursor:pointer;font-family:inherit" id="locClose">סגור</button>`;
  const app = document.getElementById('app');
  app.insertBefore(b, app.firstChild);
  b.querySelector('#locClose').addEventListener('click', ()=> b.remove());
  b.querySelector('#locRetry').addEventListener('click', ()=>{
    navigator.geolocation.getCurrentPosition(()=>{ b.remove(); toast('✓ המיקום מאושר — הניווט יעבוד'); },
      ()=> toast('המיקום עדיין חסום — יש לאשר בהגדרות המכשיר (הסבר במסך הניווט)'),
      {enableHighAccuracy:true, timeout:20000, maximumAge:60000});
  });
}

/* =========================================================================
   INIT
========================================================================= */
(async function init(){
  // A password-reset link looks like /?resetToken=XXXX — detect it first.
  const params = new URLSearchParams(window.location.search);
  const resetToken = params.get('resetToken');

  try {
    const me = await api('/api/me');
    if (resetToken){
      // already logged in but opened a reset link anyway — just log them in normally
      history.replaceState({}, '', window.location.pathname);
    }
    await afterAuthSuccess(me.user);
    return;
  } catch(e){
    // No internet: open with the copy saved on this device (if there is one)
    const local = readOfflineCopy();
    if (isNetworkError(e) && local && local.user){
      await afterAuthSuccess(local.user, true);
      return;
    }
  }

  showAuthGate();
  if (resetToken){
    document.getElementById('resetToken').value = resetToken;
    switchAuthMode('reset');
  } else {
    switchAuthMode('login');
  }
})();

/* =========================================================================
   GUIDED TOUR — "❓ סיור": goes over the app page by page, lights up each
   button and explains in simple words what it does. Steps whose button
   isn't on the screen right now (e.g. no route open) are skipped.
========================================================================= */
const TOUR = {
  top: { name:'🧭 התפריט העליון', view:null, steps:[
    ['#mainNav', 'התפריט הראשי', 'מעבר בין הדפים של האפליקציה: <b>בית</b>, <b>מסלול חדש</b>, <b>לקוחות קבועים</b>, <b>מסלולים שמורים</b> ו<b>דוח חודשי</b>.'],
    ['.app-ver', 'מספר הגרסה', 'אחרי שמעלים עדכון — לוחצים Ctrl+F5 ובודקים כאן שהמספר התעדכן.'],
    ['#tourBtn', 'סיור', 'הכפתור הזה פותח את הסיור שוב, מתי שרוצים. אפשר לבחור דף אחד בלבד.'],
    ['#logoutBtn', 'יציאה', 'יציאה מהחשבון. הנתונים נשמרים — בכניסה הבאה הכל יחכה לך.'],
  ]},
  dashboard: { name:'🏠 בית', view:'dashboard', steps:[
    ['#todaySummaryCard', 'המסלול שלי היום', 'סיכום של המסלול הפתוח: כמה משלוחים, כמה <b>נמסרו</b>, כמה <b>נשארו</b>, מרחק וזמן נסיעה.'],
    ['#dContinueBtn', 'המשך למסלול', 'פותח את רשימת העצירות והמפה של המסלול הפתוח.'],
    ['#dDrivingBtn', 'מסך נסיעה', 'מסך גדול לרכב: כתובת אחת בכל פעם, כמות גדולה, כפתורי <b>נמסר / לא נמסר</b> וניווט ב-Waze.'],
    ['#dHistoryBtn', 'היסטוריה', 'מסלולים שחישבת בעבר — אפשר לפתוח אחד מהם שוב.'],
  ]},
  builder: { name:'➕ מסלול חדש', view:'builder', steps:[
    ['#startInput', 'נקודת התחלה', 'מאיפה יוצאים (למשל היכל חתם סופר או הבית). תוך כדי הקלדה מופיעות הצעות מגוגל — כדאי לבחור אחת מהן.'],
    ['#endSameAsStart', 'חזרה להתחלה', 'מסומן = בסוף היום חוזרים לנקודת ההתחלה. מורידים את הסימון אם מסיימים במקום אחר.'],
    ['#routePref', 'העדפת מסלול', '<b>הכי מהיר</b> (מומלץ), הכי קצר, או איזון ביניהם.'],
    ['#departureTime', 'שעת יציאה', 'לא חובה. לפיה האפליקציה מחשבת שעת הגעה משוערת לכל כתובת.'],
    ['#globalCityInput', 'עיר משותפת', 'אם כל הכתובות באותה עיר (למשל בית שמש) — כותבים פעם אחת כאן ולא בכל שורה.'],
    ['#addressRowsContainer', 'רשימת הכתובות', 'כל כתובת בשורה משלה. אפשר לערוך, למחוק, ולהוסיף הערה לשליח לכל כתובת.'],
    ['#addEmptyRowBtn', 'הוסף כתובת', 'מוסיף שורה ריקה לכתובת נוספת.'],
    ['#uploadAddrFileBtn', 'העלה קובץ כתובות', 'קורא קובץ PDF / אקסל / וורד. קודם שואלים <b>איזה משלוח זה</b> (עלונים, חוברות, ספרים או קטגוריה שלך) — וכל הכתובות בקובץ נרשמות כך, כולל כמות, טלפון, קומה והערות.'],
    ['#addrTextarea', 'הדבקת רשימה', 'מדביקים רשימה שלמה (כתובת בכל שורה) ולוחצים "הוסף כתובות מהרשימה".'],
    ['#pickCustomersBtn', 'לקוחות קבועים', 'בוחרים כתובות מתוך רשימת הלקוחות הקבועים שלך.'],
    ['#calcRouteBtn', 'חשב מסלול', 'מוצא את כל הכתובות במפה (גוגל) ומסדר אותן <b>כתובת אחרי כתובת לפי הכי מהיר</b>.'],
  ]},
  result: { name:'🗺 המסלול והעצירות', view:'result', steps:[
    ['#routeKindSelect', 'סוג משלוח לדוח', 'אוטומטי לפי הקובץ, או לקבוע שכל המסלול הוא עלונים / ספרים.'],
    ['#routePriceInput', 'מחיר לכתובת', 'מחיר מיוחד למסלול הזה בלבד. <b>ריק</b> = לפי המחירים שבדוח החודשי.'],
    ['.summary-figs', 'סיכום', 'כמה משלוחים, כמה ק"מ וכמה זמן נסיעה.'],
    ['#specialToggleBtn', '⭐ היכולות', 'בשבוע מיוחד מוסיפים לכל משלוח עלונים היכולות — 25% מכמות העלונים (מעוגל למעלה). <b>אוטומטי</b> = רק כשהיום בתוך שבוע שסימנת כמיוחד בדוח · <b>פועל</b> = תמיד במסלול הזה · <b>כבוי</b>.'],
    ['#undoBtn', '↶ חזור', 'מבטל את הפעולה האחרונה במסלול — שינוי סדר, הוספה, מחיקה, איחוד, פיצול, "עד כאן הספקתי" ועוד. אפשר ללחוץ כמה פעמים כדי לחזור כמה צעדים. סימוני נמסר / לא נמסר לא מתבטלים. (גם Ctrl+Z במחשב)'],
    ['#recalcBtn', 'חשב מחדש', 'מחשב שוב. אם סידרת את הסדר בעצמך — <b>הסדר שלך נשמר</b> ומתעדכנים רק המפה והמרחקים.'],
    ['#saveRouteBtn', 'שמור מסלול', 'שומר את המסלול ב"מסלולים שמורים" כדי לפתוח אותו שוב בשבוע הבא.'],
    ['#exportExcelBtn', 'ייצוא לאקסל', 'מוריד את רשימת העצירות לקובץ אקסל.'],
    ['#fromHereGpsBtn', 'התחל מהכתובת הכי קרובה', 'לפי ה-GPS מוצא את הכתובת הכי קרובה אליך ומתחיל ממנה — <b>בלי לשנות את הסדר</b>, רק ממשיך ממנה.'],
    ['#reverseRangeBtn', 'הפוך סדר של קטע', 'בוחרים מעצירה עד עצירה והקטע מתהפך — למשל להתחיל מהקצה הרחוק של אזור ולסיים ליד היציאה.'],
    ['#finishHereBtn', 'עד כאן הספקתי', 'בסוף יום שלישי: כל מה שלא סימנת "נמסר" עובר למסלול של יום חמישי (כל כתובת למקום הכי נוח שם), ונמחק מהמסלול של היום.'],
    ['#splitWeekBtn', 'פיצול שלישי / חמישי', 'יוצר מהמסלול שני מסלולים שמורים: <b>שלישי</b> — כל העלונים (גם מבנינים עם חוברות), ו<b>חמישי</b> — החוברות. המסלול הנוכחי נשאר כמו שהוא.'],
    ['#dayOrderBtn', 'סדר לפי יום שחילקתי', 'מסדר את המסלול באותו סדר שבו חילקת ביום מסוים (לפי השעות בדוח החודשי).'],
    ['#autoReorderBtn', 'בטל את הסדר שלי', 'מופיע כשסידרת בעצמך. מוחק את הסדר הידני ומסדר מחדש אוטומטית לפי הכי מהיר.'],
    ['#startDrivingBtn', 'התחל ניווט', 'פותח את מסך הנסיעה לרכב — כתובת אחר כתובת, עם נמסר / לא נמסר וניווט ב-Waze.'],
    ['#endpointsCard', 'נקודת התחלה וחזור', 'שינוי מאיפה יוצאים ולאן חוזרים במסלול הפתוח. אם סידרת בעצמך — הסדר לא משתנה.'],
    ['#addFileToRouteBtn', 'הוספת קובץ למסלול קיים', 'מעלים קובץ חדש והכתובות נכנסות למסלול הפתוח <b>בלי לשנות את הסדר שלך</b> — כל אחת במקום הכי נוח. כתובת שכבר יש במסלול מצטרפת לקוביה שלה, וכל משלוח נספר בנפרד.'],
    ['#addStopCard', 'הוספת כתובת למסלול', 'מוסיף כתובת חדשה למסלול הפתוח, במקום הכי נוח. בוחרים <b>סוג משלוח</b> וכמות, ואפשר הערה (קומה, טלפון…).'],
    ['#navSegmentsCard', 'ניווט ב-Google Maps', 'פותח את המסלול בגוגל מפות בחלקים של 10 עצירות.'],
    ['#hideDoneToggle', 'רק מה שנשאר', 'מסתיר את הכתובות שכבר סימנת — רואים רק מה שעוד צריך לחלק.'],
    ['#dupBar', 'אחד כתובות זהות', 'מופיע כשיש באותו מסלול כמה כתובות של אותו בנין. בלחיצה אחת הן הופכות לקוביה אחת — וכל משלוח נספר בנפרד.'],
    ['#undefBar', 'כתובות לא מוגדרות', 'כתובות בלי סוג או כמות. מסמנים כדי לראות רק אותן, או "הגדר את כולן" בבת אחת.'],
    ['#tehAllBtn', 'תהילים + מתנה', 'מסמן את כל הכתובות כ"תהילים + מתנה" (מחיר אחר). ברירת המחדל היא עלונים בלבד.'],
    ['#stopList .zone-head', 'כותרת שכונה', '▲▼ מזיזים את כל השכונה מוקדם/מאוחר יותר, ו-🔃 הופך את סדר השכונה.'],
    ['#stopList .joined-line', 'כתובות מאוחדות', 'כאן רואים אילו כתובות אוחדו לקוביה הזו. "✂ הפרד" מחזיר אותן לכתובות נפרדות.'],
    ['#stopList .stop-item .grip', 'גרירה', 'מחזיקים כאן וגוררים את הכתובת למעלה או למטה כדי לשנות את הסדר.'],
    ['#stopList .stop-item', 'כרטיס כתובת', 'מספר העצירה, הכתובת, מרחק מהקודמת, שעת הגעה, טלפונים והערות. בצד — <b>הכמות בגדול</b>.'],
    ['#stopList .stop-item .stop-num', 'מספר העצירה', 'המקום של הכתובת בסדר החלוקה.'],
    ['#stopList .stop-item .stop-meta', 'מרחק וזמן', 'כמה ק"מ ודקות מהעצירה הקודמת, ושעת הגעה משוערת (אם הוגדרה שעת יציאה).'],
    ['#stopList .undef-badge', 'לא מוגדר', 'לכתובת הזו אין סוג או כמות. לוחצים ומגדירים: עלונים / חוברות / … וכמה.'],
    ['#stopList .approx-badge:not(.undef-badge)', 'מיקום לא בטוח', 'גוגל לא בטוח איפה הבניין, או שהסיכה רחוקה משאר הרחוב. לוחצים ומתקנים את הנקודה על המפה — זה נשמר לפעם הבאה.'],
    ['#stopList .status-line', 'סטטוס', 'מתי סימנת נמסר / לא נמסר.'],
    ['#stopList .street-box', 'כמה ברחוב', 'בעצירה הראשונה של רחוב רואים כמה משלוחים יש בכל הרחוב, באיזה מספרים וכמה בכל אחד.'],
    ['#stopList .divider-toggle', 'קו הפרדה', 'אם ברחוב יש גדר/קו הפרדה באמצע (כמו הרצוג) — לוחצים, והאפליקציה תדע לא לחצות.'],
    ['#stopList .building-box', 'כמה בבניין', 'כשיש כמה משלוחים באותו בניין — כל אחד עם השם, הטלפון והכמות שלו.'],
    ['#stopList .phone-big', 'טלפון', 'לחיצה מחייגת ישר ללקוח.'],
    ['#stopList .stop-notes', 'הערות לשליח', 'קומה, דירה, שם, איפה להשאיר — מה שהיה בקובץ או שכתבת.'],
    ['#stopList .follow-tag', 'תזכורת', 'נוצר מהערת הפעולה שלך (למשל "להתקשר") — כדי לא לשכוח לחזור ללקוח.'],
    ['#stopList .stop-item .qty-col', 'כמות', 'כמה להוריד בכתובת הזו ומה (עלונים / חוברות…). כמה משלוחים באותה כתובת = כמה תיבות.'],
    ['#stopList .stop-item .action-edit', 'הערת פעולה', 'רושמים מה קרה (למשל "להתקשר", כמה נמסר) או סכום מיוחד לכתובת. נשמר גם בדוח.'],
    ['#stopList .stop-item [data-mark-val="נמסר"]', 'נמסר', 'לוחצים אחרי שמסרת — נרשם בדוח החודשי לתשלום. לחיצה שוב מבטלת.'],
    ['#stopList .stop-item [data-mark-val="לא נמסר"]', 'לא נמסר', 'מסמן שלא הצלחת למסור (לא נרשם לתשלום).'],
    ['#stopList .stop-item .tehilim-btn', 'תהילים + מתנה', 'מסמן שבכתובת הזו מסרת תהילים + מתנה (מחיר אחר).'],
    ['#stopList .stop-item .stop-actions [data-def-idx]', '🏷 סוג וכמות', 'קובעים לכתובת אם זה עלונים / חוברות / קטגוריה אחרת, כמה, ופרטים. נשמר עד שמשנים.'],
    ['#stopList .stop-item a.icon-btn', 'ניווט', 'Waze מהמיקום הנוכחי, ו-G = גוגל מפות מהכתובת הקודמת.'],
    ['#stopList .stop-item [data-join-idx]', '🔗 איחוד כתובות', 'כמה משלוחים באותו בנין (גם אם נכתבו קצת אחרת) → קוביה אחת. <b>כל משלוח עדיין נספר לתשלום בנפרד.</b> מאותו כפתור גם מפרידים בחזרה.'],
    ['#stopList .stop-item .move-btn', '⇅ שינוי מקום', 'מעביר את הכתובת למקום אחר בסדר, או הופך קטע מכאן ועד עצירה אחרת.'],
    ['#stopList .stop-item [data-from-idx]', '📍 התחל מכאן', 'המסלול מתחיל מהכתובת הזו וממשיך לפי הסדר (מה שהיה לפניה עובר לסוף).'],
    ['#stopList .stop-item [data-edit-idx]', 'עריכה', 'תיקון הכתובת או ההערה. כתובת שתוקנה נשארת באותו מקום בסדר.'],
    ['#stopList .stop-item [data-remove-idx]', 'הסרה', 'מוריד את הכתובת מהמסלול. אפשר להחזיר מ"כתובות שנמחקו" למטה.'],
    ['#map', 'מפה', 'כל העצירות על המפה עם הקו של המסלול. אפשר ללחוץ על נקודה כדי לראות אותה.'],
  ]},
  customers: { name:'👥 לקוחות קבועים', view:'customers', steps:[
    ['#newCustName', 'לקוח חדש', 'שם, כתובת, אזור וחלון זמן (אם צריך להגיע בשעות מסוימות). לוחצים "שמור לקוח".'],
    ['#areaFilterCustomers', 'סינון לפי אזור', 'מציג רק לקוחות מאזור מסוים.'],
    ['#customersList', 'הלקוחות שלי', 'כל הלקוחות הקבועים. אותם אפשר לבחור מהר כשבונים מסלול חדש.'],
  ]},
  savedRoutes: { name:'💾 מסלולים שמורים', view:'savedRoutes', steps:[
    ['#savedRoutesList', 'המסלולים השמורים', 'כל מסלול ששמרת, עם מספר העצירות והכמויות.'],
    ['#savedRoutesList [data-openroute]', 'פתח', 'פותח את המסלול. כל שינוי שעושים בו (סדר, הוספה, סוג) נשמר גם כאן.'],
    ['#savedRoutesList [data-delroute]', 'מחיקה', 'מוחק את המסלול השמור.'],
    ['#mergeCard', 'חיבור מסלולים', 'מסמנים שני מסלולים שמורים ויוצרים מהם מסלול חדש אחד. המקוריים נשארים. אותה כתובת = עצירה אחת עם כל המשלוחים.'],
    ['#recheckCard', 'בדיקת כתובות מול גוגל', 'בודק שוב את כל הכתובות במסלולים השמורים מול Google Maps, בתוך המכסה החינמית.'],
  ]},
  report: { name:'📊 דוח חודשי', view:'report', steps:[
    ['#reportMonth', 'בחירת חודש', 'בוחרים איזה חודש להציג.'],
    ['#exportReportBtn', 'ייצוא', 'הורדת הדוח לאקסל או PDF — עלונים, ספרים וחוברות בנפרד.'],
    ['#reportCheckBtn', 'בדיקת הדוח', 'טבלה של כל המסלולים בחודש לפי תאריכים: כמה משלוחים היו במסלול, כמה רשומים בדוח, ומה חסר — עם כפתור להוסיף את החסרים.'],
    ['#reportTotals', 'סיכום החודש', 'כמה כתובות נמסרו וכמה כסף מגיע — לכל סוג ובסה"כ.'],
    ['#reportShow', 'מה להציג', 'הכל, או רק סוג אחד (עלונים / ספרים / חוברות / קטגוריות נוספות).'],
    ['#weekFrom', 'שבוע מיוחד', 'מסמנים כאן את השבוע המיוחד של החודש — רק בו העלונים מחושבים במחיר של שבוע מיוחד.'],
    ['#priceRegular', 'מחירים', 'מחיר לכל סוג: עלונים בשבוע רגיל, שבוע מיוחד, ספרים, תהילים + מתנה, חוברות. לוחצים "שמור מחירים".'],
    ['#newCatLabel', 'קטגוריה חדשה', 'מוסיפים סוג משלוח משלך עם מחיר (למשל "לוחות שנה ₪20"). הוא מופיע בכל מקום שבוחרים סוג.'],
    ['#extrasCard', 'תוספות והחזרים', 'הוצאות שמגיע עליהן החזר (למשל קניית שקיות) או תוספת תשלום. נכנס לסה"כ של החודש ול-PDF של הדוח המלא.'],
    ['#manualAddCard', 'הוספה ידנית לדוח', 'משלוח שלא סומן באפליקציה — מוסיפים כאן תאריך, כתובת, סוג ומחיר.'],
    ['.report-filters', 'סינון', 'מציג רק סוג / מסלול / יום מסוים, או חיפוש כתובת.'],
    ['#reportBulkBar', 'שינוי קבוצה', 'מסמנים כמה משלוחים (או "סמן את כל המוצגים") ומשנים לכולם סוג, סכום, מסלול או תאריך — או מוחקים.'],
    ['#reportDetails', 'כל המשלוחים', 'רשימת כל משלוח בחודש. ✏️ לעריכה של משלוח אחד.'],
    ['#reportTrash', 'סל מחזור', 'משלוחים שנמחקו מהדוח — אפשר לשחזר אותם.'],
  ]},
};
TOUR.driving = { name:'🚗 מסך נסיעה (התחל ניווט)', view:'result', open:'driving', steps:[
  ['#drivingOverlay .driving-progress', 'איפה אני', 'עצירה מספר כמה מתוך כמה, כמה נמסרו, כמה לא, וכמה נשארו.'],
  ['#drivingOverlay .driving-addr', 'הכתובת הנוכחית', 'הכתובת שנוסעים אליה עכשיו, בגדול, עם המספר שלה בסדר.'],
  ['#drivingOverlay .qty-drive, #drivingOverlay .qty-multi', 'כמות', 'כמה להוריד כאן ומה (עלונים / חוברות…). בכמה משלוחים בבניין — תיבה לכל סוג.'],
  ['#drivingOverlay .approx-badge', 'מיקום לא בטוח', 'לחיצה פותחת את המפה לתיקון הנקודה.'],
  ['#drivingOverlay .driving-meta', 'מרחק', 'כמה ק"מ וזמן מהעצירה הקודמת.'],
  ['#drivingOverlay .street-box', 'כמה ברחוב', 'כמה משלוחים יש ברחוב הזה ובאיזה מספרים — כדי לחלק את כולם ביחד.'],
  ['#drivingOverlay .building-box', 'כמה בבניין', 'כל המשלוחים בבניין הזה: שם, טלפון וכמות לכל אחד.'],
  ['#drivingOverlay .phone-big', 'טלפון', 'לחיצה מחייגת ללקוח.'],
  ['#drivingOverlay .stop-notes', 'הערות', 'קומה, דירה ואיפה להשאיר.'],
  ['#drivingOverlay .action-box', 'הערת פעולה', 'רושמים מה קרה כאן (למשל "להתקשר", "השארתי ליד הדלת") או סכום מיוחד. נשמר גם בדוח.'],
  ['#startLiveNavBtn', 'נווט עם הכוונה קולית', 'ניווט בתוך האפליקציה עם קול, לכתובת הזו.'],
  ['#drvWaze', 'פתח ב-Waze', 'פותח את Waze ישר לכתובת הזו, מהמקום שבו אתה נמצא.'],
  ['#drvGNext', 'Google Maps — כמה עצירות', 'פותח בגוגל מפות את העצירות הבאות ברצף (עד 10).'],
  ['#drvGOne', 'Google Maps — העצירה הזו', 'גוגל מפות מהכתובת הקודמת לכתובת הזו.'],
  ['#markDeliveredBtn', '✓ נמסר', 'אחרי שמסרת — נרשם בדוח לתשלום (כל משלוח בבניין בנפרד), ועוברים לכתובת הבאה.'],
  ['#markFailedBtn', '✗ לא נמסר', 'לא הצלחת למסור — לא נרשם לתשלום, ועוברים לבאה. בסוף היום מופיעה רשימה של מה שלא נמסר.'],
  ['#skipStopBtn', 'דלג בינתיים', 'עוברים לכתובת הבאה בלי לסמן כלום. אפשר לחזור אליה אחר כך.'],
  ['#drivingFixPin', 'תיקון מיקום', 'אם Waze/המפה מביאים למקום לא נכון — מתקנים את הנקודה על המפה. נשמר לפעם הבאה.'],
  ['#drivingFinishHere', 'עד כאן הספקתי', 'כל מה שלא נמסר עובר למסלול של יום חמישי.'],
  ['#drivingFromHere', 'התחל מכאן', 'אם אתה נמצא בכתובת הזו — המסלול ממשיך ממנה לפי הסדר.'],
  ['#exitDriving', 'סגירה', 'יציאה ממסך הנסיעה וחזרה לרשימת העצירות.'],
]};
const TOUR_ORDER = ['top','dashboard','builder','result','driving','savedRoutes','report','customers'];
let tourState = null;
function tourVisible(el){
  if (!el) return false;
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden';
}
function openTourMenu(){
  const old = document.getElementById('tourMenu'); if (old) old.remove();
  const ov = document.createElement('div'); ov.id = 'tourMenu';
  ov.style.cssText = 'position:fixed;top:0;right:0;bottom:0;left:0;z-index:400;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;padding:14px;';
  ov.innerHTML = `<div class="card move-dialog">
      <h2>❓ סיור באפליקציה</h2>
      <p class="hint">הסיור עובר על כל כפתור, מאיר אותו ומסביר מה הוא עושה. אפשר לעבור על הכל או לבחור דף אחד.</p>
      <button class="btn btn-primary btn-block" data-tour="all" style="margin-bottom:8px">▶ סיור מלא על כל האפליקציה</button>
      <div class="kind-pick">${TOUR_ORDER.map(k=> `<button class="btn btn-secondary" data-tour="${k}" type="button">${TOUR[k].name}</button>`).join('')}</div>
      <p class="hint" style="margin:6px 0 0">💡 כדי לראות את ההסבר על הכפתורים של כל כתובת ועל מסך הנסיעה — פתח קודם מסלול (מסלולים שמורים ← פתח).</p>
      <button class="btn btn-ghost btn-block" id="tourMenuClose" style="margin-top:8px">סגור</button>
    </div>`;
  document.body.appendChild(ov);
  ov.addEventListener('click', e=>{ if (e.target === ov) ov.remove(); });
  ov.querySelector('#tourMenuClose').addEventListener('click', ()=> ov.remove());
  ov.querySelectorAll('[data-tour]').forEach(b=> b.addEventListener('click', ()=>{ ov.remove(); startTour(b.dataset.tour === 'all' ? TOUR_ORDER : [b.dataset.tour]); }));
}
function startTour(sections){
  const steps = [];
  sections.forEach(k=> TOUR[k].steps.forEach(([sel, title, text])=> steps.push({ sec:k, view: TOUR[k].view, sel, title, text })));
  tourState = { steps, i: -1, dir: 1 };
  tourGo(1);
}
function tourCloseDriving(){
  if (tourState && tourState.openedDriving){ const ov = document.getElementById('drivingOverlay'); if (ov) ov.remove(); tourState.openedDriving = false; }
}
function endTour(){
  tourCloseDriving();
  tourState = null;
  ['tourShade','tourTip'].forEach(id=>{ const e = document.getElementById(id); if (e) e.remove(); });
  window.removeEventListener('resize', tourPlace); window.removeEventListener('scroll', tourPlace, true);
}
function tourGo(dir){
  const T = tourState; if (!T) return;
  let i = T.i;
  for (;;){
    i += dir;
    if (i < 0) { i = 0; dir = 1; continue; }
    if (i >= T.steps.length){ endTour(); toast('הסיור הסתיים ✓ — אפשר לפתוח אותו שוב מ-❓ סיור'); return; }
    const st = T.steps[i];
    if (st.view && state.view !== st.view){ try { switchView(st.view); } catch(e){} }
    if (st.sec === 'driving'){
      if (!document.getElementById('drivingOverlay') && state.stops.length){ try { openDrivingMode(); T.openedDriving = true; } catch(e){} }
    } else tourCloseDriving();
    let el = document.querySelector(st.sel);
    // buttons inside a closed "details" (e.g. upload file) — open it
    if (el && !tourVisible(el)){ const d = el.closest('details'); if (d && !d.open){ d.open = true; } }
    if (tourVisible(el)){ T.i = i; T.el = el; break; }
  }
  T.el.scrollIntoView({ block:'center', behavior:'instant' });
  tourDraw();
}
function tourDraw(){
  const T = tourState; if (!T) return;
  const st = T.steps[T.i];
  let shade = document.getElementById('tourShade'), tip = document.getElementById('tourTip');
  if (!shade){ shade = document.createElement('div'); shade.id = 'tourShade'; document.body.appendChild(shade);
    shade.addEventListener('click', e=> e.stopPropagation()); }
  if (!tip){ tip = document.createElement('div'); tip.id = 'tourTip'; tip.className = 'card'; document.body.appendChild(tip);
    window.addEventListener('resize', tourPlace); window.addEventListener('scroll', tourPlace, true); }
  const n = T.steps.length;
  tip.innerHTML = `<div class="tour-sec">${TOUR[st.sec].name} · ${T.i + 1}/${n}</div>
    <h3>${st.title}</h3><p>${st.text}</p>
    <div class="row" style="gap:6px;margin-top:10px">
      <button class="btn btn-primary" id="tourNext" style="flex:2">${T.i === n - 1 ? 'סיום ✓' : 'הבא ←'}</button>
      <button class="btn btn-secondary" id="tourPrev" style="flex:1" ${T.i === 0 ? 'disabled' : ''}>→ הקודם</button>
      <button class="btn btn-ghost" id="tourEnd" style="flex:1">יציאה</button>
    </div>`;
  tip.querySelector('#tourNext').addEventListener('click', ()=> tourGo(1));
  tip.querySelector('#tourPrev').addEventListener('click', ()=> tourGo(-1));
  tip.querySelector('#tourEnd').addEventListener('click', endTour);
  tourPlace();
}
function tourPlace(){
  const T = tourState; if (!T || !T.el) return;
  const shade = document.getElementById('tourShade'), tip = document.getElementById('tourTip'); if (!shade || !tip) return;
  const r = T.el.getBoundingClientRect(), pad = 6;
  Object.assign(shade.style, { top: (r.top - pad) + 'px', left: (r.left - pad) + 'px', width: (r.width + pad*2) + 'px', height: (r.height + pad*2) + 'px' });
  const vw = window.innerWidth, vh = window.innerHeight, tw = Math.min(360, vw - 24);
  tip.style.width = tw + 'px';
  const th = tip.offsetHeight;
  let top = r.bottom + 12;
  if (top + th > vh - 8) top = r.top - th - 12;
  if (top < 8) top = Math.max(8, vh - th - 8);
  let left = r.left + r.width / 2 - tw / 2;
  left = Math.max(12, Math.min(vw - tw - 12, left));
  tip.style.top = top + 'px'; tip.style.left = left + 'px';
}
document.addEventListener('keydown', e=>{ if (!tourState) return;
  if (e.key === 'Escape') endTour(); else if (e.key === 'ArrowLeft' || e.key === 'Enter') { e.preventDefault(); tourGo(1); } else if (e.key === 'ArrowRight') tourGo(-1); });
if (els('tourBtn')) els('tourBtn').addEventListener('click', openTourMenu);
