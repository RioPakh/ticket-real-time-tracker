(function () {
  'use strict';
  var KEYS = ['ga', 'ch'];
  var MAX_TICKETS = 2000;
  var PDF_URL = 'https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js';
  var $ = function (id) { return document.getElementById(id); };

  /* ---------- state helpers (same rules as the server) ---------- */
  function defaults() {
    return {
      event: 'Winter Show',
      currency: '£',
      cats: {
        ga: { label: 'General Admission', price: 12, cap: 120, prefix: 'GA-', start: 1, perRow: 10 },
        ch: { label: 'Children Admission', price: 6, cap: 60, prefix: 'CH-', start: 1, perRow: 10 }
      },
      sold: { ga: {}, ch: {} }
    };
  }
  function num(v, d) { var n = parseFloat(v); return isFinite(n) ? n : d; }
  function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }
  function normalize(raw) {
    var d = defaults();
    if (!raw || typeof raw !== 'object') return d;
    if (typeof raw.event === 'string') d.event = raw.event;
    if (typeof raw.currency === 'string') d.currency = raw.currency;
    KEYS.forEach(function (k) {
      var c = (raw.cats && raw.cats[k]) || {}, t = d.cats[k];
      t.price = Math.max(0, num(c.price, t.price));
      t.cap = clamp(Math.floor(num(c.cap, t.cap)), 1, MAX_TICKETS);
      if (typeof c.prefix === 'string') t.prefix = c.prefix;
      t.start = Math.max(0, Math.floor(num(c.start, t.start)));
      t.perRow = clamp(Math.floor(num(c.perRow, t.perRow)), 1, 30);
      var s = (raw.sold && raw.sold[k]) || {};
      Object.keys(s).forEach(function (n) {
        var ni = parseInt(n, 10), p = Number(s[n]);
        if (isFinite(ni) && isFinite(p) && p >= 0) d.sold[k][ni] = p;
      });
    });
    return d;
  }
  function isObj(v) { return v && typeof v === 'object' && !Array.isArray(v); }
  function deepMerge(a, b) {
    Object.keys(b).forEach(function (key) {
      if (isObj(b[key])) { a[key] = isObj(a[key]) ? a[key] : {}; deepMerge(a[key], b[key]); }
      else a[key] = b[key];
    });
    return a;
  }
  function clone(o) { return JSON.parse(JSON.stringify(o)); }
  /* A patch is a small change. A negative sold value means "mark unsold". */
  function applyPatch(st, p) {
    if (!p) return;
    if (typeof p.event === 'string') st.event = p.event;
    if (typeof p.currency === 'string') st.currency = p.currency;
    if (p.cats) KEYS.forEach(function (k) { if (p.cats[k]) Object.keys(p.cats[k]).forEach(function (f) { st.cats[k][f] = p.cats[k][f]; }); });
    if (p.sold) KEYS.forEach(function (k) {
      if (p.sold[k]) Object.keys(p.sold[k]).forEach(function (n) {
        var v = p.sold[k][n];
        if (v >= 0) st.sold[k][n] = v; else delete st.sold[k][n];
      });
    });
  }

  var state = defaults();
  var me = null, readOnly = false, rev = '';
  var pending = null, inflight = null, logQueue = [], saving = false, saveTimer = null;
  var historyList = [];
  var built = false;

  function last(k) { return state.cats[k].start + state.cats[k].cap - 1; }
  function pad(k) { return Math.max(4, String(last(k)).length); }
  function ticket(k, n) { return state.cats[k].prefix + String(n).padStart(pad(k), '0'); }
  function soldNums(k) {
    var c = state.cats[k], lo = c.start, hi = last(k);
    return Object.keys(state.sold[k]).map(Number).filter(function (n) { return n >= lo && n <= hi; }).sort(function (a, b) { return a - b; });
  }
  function soldCount(k) { return soldNums(k).length; }
  function revenue(k) { return soldNums(k).reduce(function (a, n) { return a + state.sold[k][n]; }, 0); }
  function money(n) {
    return state.currency + n.toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }
  function ranges(k, wantSold) {
    var lo = state.cats[k].start, hi = last(k), out = [], a = null, prev = null, n;
    for (n = lo; n <= hi + 1; n++) {
      var match = n <= hi && (state.sold[k][n] !== undefined) === wantSold;
      if (match) { if (a === null) a = n; prev = n; }
      else if (a !== null) { out.push(a === prev ? ticket(k, a) : ticket(k, a) + ' - ' + ticket(k, prev)); a = null; }
    }
    return out;
  }
  function setStatus(text, warn) {
    var el = $('status');
    el.textContent = text || '';
    el.className = 'status' + (warn ? ' warn' : '');
  }

  /* ---------- talking to the server ---------- */
  function api(method, url, body) {
    var opts = { method: method, headers: { 'X-Requested-With': 'ticketdesk' }, credentials: 'same-origin' };
    if (body !== undefined) { opts.headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(body); }
    return fetch(url, opts).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (!r.ok) { var e = new Error(j.error || ('Server error ' + r.status)); e.status = r.status; throw e; }
        return j;
      });
    });
  }
  function signedOut() {
    stopPolling();
    me = null;
    $('app').hidden = true;
    showAuth(false, 'You were signed out. Sign in again to continue.');
  }
  function handleErr(err) {
    if (err && err.status === 401) { signedOut(); return; }
    if (err && err.status === 403) { setStatus(err.message, true); return; }
    setStatus(navigator.onLine === false ? 'You are offline. Changes will save when you reconnect.' : 'Could not reach the server. Retrying…', true);
  }

  /* ---------- sign in ---------- */
  var authMode = 'login';
  function showAuth(needsSetup, note) {
    authMode = needsSetup ? 'setup' : 'login';
    $('auth').hidden = false;
    $('auth-title').textContent = needsSetup ? 'Create the first account' : 'Sign in';
    $('auth-sub').textContent = needsSetup ? 'This account will be the admin. You can add editors and viewers afterwards.' : 'Use the account your admin gave you.';
    $('auth-pass2-wrap').hidden = !needsSetup;
    $('auth-pass2').required = needsSetup;
    $('auth-pass').autocomplete = needsSetup ? 'new-password' : 'current-password';
    $('auth-go').textContent = needsSetup ? 'Create account' : 'Sign in';
    $('auth-msg').textContent = note || '';
    $('auth-pass').value = '';
    $('auth-pass2').value = '';
  }
  $('auth-form').addEventListener('submit', function (e) {
    e.preventDefault();
    var u = $('auth-user').value.trim(), p = $('auth-pass').value, msg = $('auth-msg');
    msg.textContent = '';
    if (authMode === 'setup' && p !== $('auth-pass2').value) { msg.textContent = 'The two passwords do not match.'; return; }
    $('auth-go').disabled = true;
    api('POST', authMode === 'setup' ? '/api/setup' : '/api/login', { username: u, password: p }).then(function (r) {
      $('auth').hidden = true;
      startApp(r.user);
    }, function (err) {
      msg.textContent = err.status ? err.message : 'Could not reach the server. Check your connection.';
    }).then(function () { $('auth-go').disabled = false; });
  });

  /* ---------- build the ticket panels once ---------- */
  function buildStub(k) {
    var s = document.createElement('article');
    s.className = 'stub ' + k;
    s.innerHTML =
      '<div class="stub-head"><h2 id="' + k + '-label"></h2><span class="price-tag num" id="' + k + '-pricetag"></span></div>' +
      '<div class="count"><span class="big num" id="' + k + '-sold">0</span><span class="of num" id="' + k + '-of"></span></div>' +
      '<div class="bar" role="progressbar" aria-label="Share sold" aria-valuemin="0" aria-valuemax="100" id="' + k + '-bar"><i id="' + k + '-fill"></i></div>' +
      '<div class="rev num" id="' + k + '-rev"></div>' +
      '<div class="gridhead"><span id="' + k + '-range"></span><span class="legend"><span><i></i>Available</span><span><i class="s"></i>Sold</span></span></div>' +
      '<div class="gridscroll"><div class="tgrid" id="' + k + '-grid" role="group" aria-label="Ticket numbers"></div></div>' +
      '<p class="tip">Press a number to mark that ticket sold. Press it again to undo.</p>' +
      '<form class="rangeform" id="' + k + '-rform" autocomplete="off">' +
        '<label class="field" for="' + k + '-from">From number<input id="' + k + '-from" type="number" min="0" step="1" inputmode="numeric"></label>' +
        '<label class="field" for="' + k + '-to">To number<input id="' + k + '-to" type="number" min="0" step="1" inputmode="numeric"></label>' +
        '<button class="btn small" type="submit" data-do="sell">Mark sold</button>' +
        '<button class="btn small" type="submit" data-do="free">Mark unsold</button>' +
      '</form>' +
      '<p class="msg" id="' + k + '-msg" role="status" aria-live="polite"></p>' +
      '<div class="perf" aria-hidden="true"></div>' +
      '<div class="settings">' +
        '<label class="field" for="' + k + '-price">Ticket price<input id="' + k + '-price" type="number" min="0" step="0.01" inputmode="decimal"></label>' +
        '<label class="field" for="' + k + '-cap">Number of tickets<input id="' + k + '-cap" type="number" min="1" max="' + MAX_TICKETS + '" step="1" inputmode="numeric"></label>' +
        '<label class="field" for="' + k + '-start">First ticket number<input id="' + k + '-start" type="number" min="0" step="1" inputmode="numeric"></label>' +
        '<label class="field" for="' + k + '-prefix">Number prefix<input id="' + k + '-prefix" type="text" maxlength="8"></label>' +
        '<label class="field" for="' + k + '-perRow">Tickets per row<input id="' + k + '-perRow" type="number" min="1" max="30" step="1" inputmode="numeric"></label>' +
      '</div>';
    return s;
  }

  var gridSig = {};
  function buildGrid(k) {
    var c = state.cats[k], sig = [c.start, c.cap, c.perRow, c.prefix, readOnly].join('|');
    var grid = $(k + '-grid');
    if (gridSig[k] === sig) return;
    gridSig[k] = sig;
    grid.textContent = '';
    grid.style.gridTemplateColumns = 'repeat(' + c.perRow + ', minmax(0, 1fr))';
    grid.style.minWidth = (c.perRow * 32 + (c.perRow - 1) * 4) + 'px';
    var frag = document.createDocumentFragment();
    for (var n = c.start; n <= last(k); n++) {
      var b = document.createElement('button');
      b.type = 'button'; b.className = 'cell'; b.setAttribute('data-n', String(n)); b.disabled = readOnly;
      b.textContent = String(n).padStart(pad(k), '0');
      frag.appendChild(b);
    }
    grid.appendChild(frag);
  }
  function paintCells(k) {
    var cells = $(k + '-grid').children, i, b, n, on;
    for (i = 0; i < cells.length; i++) {
      b = cells[i]; n = parseInt(b.getAttribute('data-n'), 10);
      on = state.sold[k][n] !== undefined;
      if (b.classList.contains('sold') !== on) b.classList.toggle('sold', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
      b.setAttribute('aria-label', ticket(k, n) + (on ? ', sold' : ', available'));
    }
  }

  /* ---------- render ---------- */
  function setVal(el, v) { if (document.activeElement !== el) el.value = v; }
  function renderCat(k) {
    var c = state.cats[k], n = soldCount(k);
    $(k + '-label').textContent = c.label;
    $(k + '-pricetag').textContent = money(c.price) + ' each';
    $(k + '-sold').textContent = n.toLocaleString('en-GB');
    $(k + '-of').textContent = 'of ' + c.cap.toLocaleString('en-GB') + ' sold';
    var pct = Math.min(100, Math.round(n / c.cap * 100));
    $(k + '-fill').style.width = pct + '%';
    $(k + '-bar').setAttribute('aria-valuenow', String(pct));
    var rev = $(k + '-rev'); rev.textContent = '';
    var b = document.createElement('b'); b.textContent = money(revenue(k));
    rev.appendChild(b);
    rev.appendChild(document.createTextNode(' taken · ' + (c.cap - n) + ' left'));
    $(k + '-range').textContent = 'Tickets ' + ticket(k, c.start) + ' to ' + ticket(k, last(k));
    setVal($(k + '-price'), c.price);
    setVal($(k + '-cap'), c.cap);
    setVal($(k + '-start'), c.start);
    setVal($(k + '-prefix'), c.prefix);
    setVal($(k + '-perRow'), c.perRow);
    $(k + '-from').min = $(k + '-to').min = c.start;
    $(k + '-from').max = $(k + '-to').max = last(k);
    buildGrid(k); paintCells(k);
  }
  function renderTotals() {
    var tot = 0, rev = 0, left = 0;
    KEYS.forEach(function (k) { tot += soldCount(k); rev += revenue(k); left += state.cats[k].cap - soldCount(k); });
    $('t-rev').textContent = money(rev);
    $('t-rev-sub').textContent = money(revenue('ga')) + ' general · ' + money(revenue('ch')) + ' children';
    $('t-sold').textContent = tot.toLocaleString('en-GB');
    $('t-sold-sub').textContent = soldCount('ga') + ' general · ' + soldCount('ch') + ' children';
    $('t-left').textContent = left.toLocaleString('en-GB');
    $('t-left-sub').textContent = (state.cats.ga.cap - soldCount('ga')) + ' general · ' + (state.cats.ch.cap - soldCount('ch')) + ' children';
    $('clear').disabled = readOnly || tot === 0;
    $('copy').disabled = tot === 0;
  }
  function titleText() { return (state.event ? state.event + ' – ' : '') + 'Ticket Desk'; }
  function render() {
    setVal($('event'), state.event);
    setVal($('currency'), state.currency);
    document.title = titleText();
    KEYS.forEach(renderCat);
    renderTotals();
  }
  function drawHistory() {
    var ul = $('hist'); ul.textContent = '';
    if (!historyList.length) {
      ul.className = '';
      var p = document.createElement('p'); p.className = 'empty';
      p.textContent = 'No changes yet. Marking a ticket sold, changing a price or editing a setting is recorded here with who did it and when.';
      ul.appendChild(p); return;
    }
    ul.className = 'hist';
    historyList.forEach(function (e) {
      var li = document.createElement('li');
      var dot = document.createElement('span'); dot.className = 'dot ' + (e.cat || ''); li.appendChild(dot);
      var what = document.createElement('span'); what.className = 'what'; what.textContent = e.text; li.appendChild(what);
      var meta = document.createElement('span'); meta.className = 'meta num';
      meta.textContent = (me && e.who === me.username ? 'You' : e.who) + ' · ' + new Date(e.at).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
      li.appendChild(meta);
      ul.appendChild(li);
    });
  }

  /* ---------- saving ---------- */
  function change(patch, logs) {
    applyPatch(state, patch);
    pending = deepMerge(pending || {}, clone(patch));
    if (logs) logQueue = logQueue.concat(logs);
    clearTimeout(saveTimer); saveTimer = setTimeout(flush, 300);
  }
  function logOnly(text, cat) {
    logQueue.push({ text: text, cat: cat || '' });
    clearTimeout(saveTimer); saveTimer = setTimeout(flush, 300);
  }
  function flush() {
    if (saving) { saveTimer = setTimeout(flush, 200); return; }
    if (!pending && !logQueue.length) return;
    var patch = pending, logs = logQueue;
    pending = null; logQueue = []; inflight = patch; saving = true;
    api('POST', '/api/change', { patch: patch || {}, log: logs }).then(function (r) {
      inflight = null;
      setStatus('Saved. Changes reach other devices within a few seconds.');
    }, function (err) {
      inflight = null;
      if (err.status === 401 || err.status === 403) { handleErr(err); return; }
      /* put the unsent change back in front of anything newer and try again */
      pending = deepMerge(patch ? clone(patch) : {}, pending || {});
      logQueue = logs.concat(logQueue);
      handleErr(err);
      clearTimeout(saveTimer); saveTimer = setTimeout(flush, 4000);
    }).then(function () { saving = false; if ((pending || logQueue.length) && !saveTimer) flush(); });
  }

  var refreshing = false, again = false;
  function refresh() {
    if (!me) return;
    if (refreshing) { again = true; return; }
    refreshing = true;
    api('GET', '/api/state').then(function (d) {
      rev = d.rev;
      var s = normalize(d.state);
      applyPatch(s, inflight); applyPatch(s, pending);
      state = s;
      historyList = d.history || [];
      render(); drawHistory();
      if (!saving && !pending) setStatus('Up to date. Changes reach other devices within a few seconds.');
    }).catch(handleErr).then(function () { refreshing = false; if (again) { again = false; refresh(); } });
  }
  var pollTimer = null;
  function poll() {
    if (!me || document.hidden) return;
    api('GET', '/api/rev').then(function (d) {
      if (d.rev !== rev) refresh();
    }, function (err) { if (err && err.status === 401) signedOut(); });
  }
  function connect() {
    stopPolling();
    pollTimer = setInterval(poll, 6000);
  }
  function stopPolling() { if (pollTimer) { clearInterval(pollTimer); pollTimer = null; } }
  document.addEventListener('visibilitychange', function () { if (!document.hidden) refresh(); });
  window.addEventListener('online', function () { refresh(); flush(); });

  /* ---------- actions ---------- */
  function blocked() {
    if (readOnly) { setStatus('Your account can view but not change tickets.', true); return true; }
    return false;
  }
  function toggle(k, n) {
    if (blocked()) return;
    var on = state.sold[k][n] === undefined, patch = { sold: {} };
    patch.sold[k] = {}; patch.sold[k][n] = on ? state.cats[k].price : -1;
    $(k + '-msg').textContent = '';
    change(patch, [{ text: 'Marked ' + ticket(k, n) + (on ? ' sold at ' + money(state.cats[k].price) : ' unsold'), cat: k }]);
    renderCat(k); renderTotals();
  }
  function markRange(k, sell) {
    if (blocked()) return;
    var c = state.cats[k], msg = $(k + '-msg');
    var a = Math.floor(num($(k + '-from').value, NaN)), z = Math.floor(num($(k + '-to').value, NaN));
    msg.className = 'msg';
    if (!isFinite(a) || !isFinite(z)) { msg.textContent = 'Enter both a from and a to number.'; return; }
    if (a > z) { var t = a; a = z; z = t; }
    if (a < c.start || z > last(k)) { msg.textContent = 'Use numbers from ' + c.start + ' to ' + last(k) + ' for this ticket type.'; return; }
    var changed = 0, n, patch = { sold: {} };
    patch.sold[k] = {};
    for (n = a; n <= z; n++) {
      if (sell && state.sold[k][n] === undefined) { patch.sold[k][n] = c.price; changed++; }
      if (!sell && state.sold[k][n] !== undefined) { patch.sold[k][n] = -1; changed++; }
    }
    msg.className = 'msg ok';
    msg.textContent = changed + (changed === 1 ? ' ticket' : ' tickets') + (sell ? ' marked sold' : ' marked unsold') + ' (' + ticket(k, a) + ' to ' + ticket(k, z) + ').';
    if (!changed) return;
    change(patch, [{ text: 'Marked ' + ticket(k, a) + ' to ' + ticket(k, z) + (sell ? ' sold' : ' unsold') + ' (' + changed + (changed === 1 ? ' ticket' : ' tickets') + ')', cat: k }]);
    renderCat(k); renderTotals();
  }
  var FIELD_TEXT = { price: 'ticket price', cap: 'number of tickets', start: 'first ticket number', prefix: 'number prefix', perRow: 'tickets per row' };
  function wire() {
    KEYS.forEach(function (k) {
      $(k + '-grid').addEventListener('click', function (e) {
        var b = e.target.closest && e.target.closest('.cell');
        if (b) toggle(k, parseInt(b.getAttribute('data-n'), 10));
      });
      var lastBtn = 'sell';
      $(k + '-rform').addEventListener('click', function (e) {
        var d = e.target.getAttribute && e.target.getAttribute('data-do');
        if (d) lastBtn = d;
      });
      $(k + '-rform').addEventListener('submit', function (e) { e.preventDefault(); markRange(k, lastBtn === 'sell'); });
      var bind = function (field, parse) {
        var el = $(k + '-' + field);
        el.addEventListener('input', function (ev) {
          if (readOnly) return;
          var v = parse(ev.target.value, state.cats[k][field]), patch = { cats: {} };
          patch.cats[k] = {}; patch.cats[k][field] = v;
          change(patch); renderCat(k); renderTotals();
        });
        el.addEventListener('change', function () {
          if (readOnly) return;
          var v = state.cats[k][field];
          logOnly('Set ' + state.cats[k].label + ' ' + FIELD_TEXT[field] + ' to ' + (field === 'price' ? money(v) : v), k);
        });
      };
      bind('price', function (v, o) { return Math.max(0, num(v, o)); });
      bind('cap', function (v, o) { return clamp(Math.floor(num(v, o)), 1, MAX_TICKETS); });
      bind('start', function (v, o) { return Math.max(0, Math.floor(num(v, o))); });
      bind('prefix', function (v) { return v; });
      bind('perRow', function (v, o) { return clamp(Math.floor(num(v, o)), 1, 30); });
    });
    $('event').addEventListener('input', function (e) { if (readOnly) return; change({ event: e.target.value }); document.title = titleText(); });
    $('event').addEventListener('change', function () { if (!readOnly) logOnly('Renamed the event to “' + state.event + '”'); });
    $('currency').addEventListener('input', function (e) { if (readOnly) return; change({ currency: e.target.value }); KEYS.forEach(renderCat); renderTotals(); });
    $('currency').addEventListener('change', function () { if (!readOnly) logOnly('Changed the currency symbol to ' + (state.currency || 'none')); });
  }

  var armTimer = null;
  $('clear').addEventListener('click', function () {
    if (blocked()) return;
    var b = $('clear');
    if (b.classList.contains('armed')) {
      clearTimeout(armTimer); b.classList.remove('armed'); b.textContent = 'Clear all sales';
      var total = soldCount('ga') + soldCount('ch'), patch = { sold: { ga: {}, ch: {} } };
      KEYS.forEach(function (k) { Object.keys(state.sold[k]).forEach(function (n) { patch.sold[k][n] = -1; }); $(k + '-msg').textContent = ''; });
      change(patch, [{ text: 'Cleared all sales (' + total + ' tickets)', cat: '' }]); render();
      return;
    }
    b.classList.add('armed'); b.textContent = 'Press again to clear';
    armTimer = setTimeout(function () { b.classList.remove('armed'); b.textContent = 'Clear all sales'; }, 3500);
  });
  $('copy').addEventListener('click', function () {
    var b = $('copy');
    var tot = soldCount('ga') + soldCount('ch'), rev = revenue('ga') + revenue('ch');
    var text = (state.event || 'Event') + ': ' + tot + ' tickets sold (' + soldCount('ga') + ' general, ' + soldCount('ch') + ' children). Total ' + money(rev) + '.';
    function done(ok) { b.textContent = ok ? 'Copied' : 'Copy failed'; setTimeout(function () { b.textContent = 'Copy summary'; }, 1800); }
    try { navigator.clipboard.writeText(text).then(function () { done(true); }, function () { done(false); }); } catch (e) { done(false); }
  });

  /* ---------- account, accounts panel ---------- */
  $('btn-logout').addEventListener('click', function () {
    api('POST', '/api/logout', {}).catch(function () {}).then(function () {
      stopPolling();
      me = null; $('app').hidden = true; showAuth(false, '');
    });
  });
  $('btn-account').addEventListener('click', function () { $('panel-account').hidden = !$('panel-account').hidden; });
  $('pw-form').addEventListener('submit', function (e) {
    e.preventDefault();
    var msg = $('pw-msg'); msg.className = 'msg'; msg.textContent = '';
    api('POST', '/api/password', { current: $('pw-cur').value, next: $('pw-new').value }).then(function () {
      msg.className = 'msg ok'; msg.textContent = 'Password changed.';
      $('pw-cur').value = ''; $('pw-new').value = '';
    }, function (err) { msg.textContent = err.message; });
  });

  function loadUsers() {
    api('GET', '/api/users').then(function (d) {
      var tb = $('users-table').querySelector('tbody'); tb.textContent = '';
      d.users.forEach(function (u) {
        var tr = document.createElement('tr');
        var td1 = document.createElement('td'); td1.textContent = u.username + (me && u.id === me.id ? ' (you)' : ''); tr.appendChild(td1);
        var td2 = document.createElement('td');
        var sel = document.createElement('select'); sel.id = 'role-' + u.id; sel.setAttribute('aria-label', 'Role for ' + u.username);
        ['admin', 'editor', 'viewer'].forEach(function (r) {
          var o = document.createElement('option'); o.value = r; o.textContent = r.charAt(0).toUpperCase() + r.slice(1); if (r === u.role) o.selected = true; sel.appendChild(o);
        });
        sel.addEventListener('change', function () {
          api('PATCH', '/api/users/' + u.id, { role: sel.value }).then(function () { usersMsg('Role updated.', true); loadUsers(); }, function (err) { usersMsg(err.message); loadUsers(); });
        });
        td2.appendChild(sel); tr.appendChild(td2);
        var td3 = document.createElement('td');
        var pw = document.createElement('input'); pw.type = 'password'; pw.id = 'pw-' + u.id; pw.autocomplete = 'new-password'; pw.placeholder = 'New password'; pw.setAttribute('aria-label', 'New password for ' + u.username);
        td3.appendChild(pw); tr.appendChild(td3);
        var td4 = document.createElement('td'); td4.className = 'act';
        var set = document.createElement('button'); set.type = 'button'; set.className = 'btn small'; set.textContent = 'Set password';
        set.addEventListener('click', function () {
          if (!pw.value) { usersMsg('Type a new password first.'); return; }
          api('PATCH', '/api/users/' + u.id, { password: pw.value }).then(function () { pw.value = ''; usersMsg('Password updated.', true); }, function (err) { usersMsg(err.message); });
        });
        td4.appendChild(set); td4.appendChild(document.createTextNode(' '));
        if (!me || u.id !== me.id) {
          var del = document.createElement('button'); del.type = 'button'; del.className = 'btn small danger'; del.textContent = 'Remove';
          var t;
          del.addEventListener('click', function () {
            if (del.classList.contains('armed')) {
              api('DELETE', '/api/users/' + u.id).then(function () { usersMsg('Account removed.', true); loadUsers(); }, function (err) { usersMsg(err.message); });
              return;
            }
            del.classList.add('armed'); del.textContent = 'Press again';
            t = setTimeout(function () { del.classList.remove('armed'); del.textContent = 'Remove'; }, 3000);
          });
          td4.appendChild(del);
        }
        tr.appendChild(td4); tb.appendChild(tr);
      });
    }, handleErr);
  }
  function usersMsg(text, ok) { var m = $('users-msg'); m.className = 'msg' + (ok ? ' ok' : ''); m.textContent = text; }
  $('btn-users').addEventListener('click', function () {
    var p = $('panel-users'); p.hidden = !p.hidden;
    if (!p.hidden) loadUsers();
  });
  $('user-form').addEventListener('submit', function (e) {
    e.preventDefault();
    api('POST', '/api/users', { username: $('nu-name').value.trim(), password: $('nu-pass').value, role: $('nu-role').value }).then(function () {
      $('nu-name').value = ''; $('nu-pass').value = ''; usersMsg('Account added.', true); loadUsers();
    }, function (err) { usersMsg(err.message); });
  });

  /* ---------- PDF report ---------- */
  var pdfLib = null;
  function loadPdf() {
    if (window.jspdf && window.jspdf.jsPDF) return Promise.resolve();
    if (pdfLib) return pdfLib;
    pdfLib = new Promise(function (res, rej) {
      var s = document.createElement('script');
      s.src = PDF_URL;
      s.onload = res; s.onerror = function () { pdfLib = null; rej(new Error('load')); };
      document.head.appendChild(s);
    });
    return pdfLib;
  }
  function buildPdf() {
    var doc = new window.jspdf.jsPDF({ unit: 'pt', format: 'a4' });
    var PW = 595, PH = 842, M = 48, y = M, RX = PW - M;
    function ensure(h) { if (y + h > PH - M) { doc.addPage(); y = M; } }
    function text(t, x, opts) { doc.text(String(t), x, y, opts); }
    doc.setFont('helvetica', 'bold'); doc.setFontSize(22); doc.setTextColor(20, 28, 40);
    text(state.event || 'Ticket report', M); y += 20;
    doc.setFont('helvetica', 'normal'); doc.setFontSize(10); doc.setTextColor(90, 102, 120);
    text('Ticket sales report  |  ' + new Date().toLocaleString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' }) + (me ? '  |  ' + me.username : ''), M);
    y += 28;
    var cols = [{ h: 'Ticket type', x: M, a: 'left' }, { h: 'Price', x: 270, a: 'right' }, { h: 'Tickets', x: 330, a: 'right' },
      { h: 'Sold', x: 385, a: 'right' }, { h: 'Left', x: 440, a: 'right' }, { h: 'Takings', x: RX, a: 'right' }];
    doc.setFont('helvetica', 'bold'); doc.setFontSize(9); doc.setTextColor(90, 102, 120);
    cols.forEach(function (c) { doc.text(c.h.toUpperCase(), c.x, y, { align: c.a }); });
    y += 6; doc.setDrawColor(180, 188, 200); doc.line(M, y, RX, y); y += 16;
    doc.setFontSize(11); doc.setTextColor(20, 28, 40);
    var tt = 0, ts = 0, tl = 0, tr = 0;
    KEYS.forEach(function (k) {
      var c = state.cats[k], s = soldCount(k), r = revenue(k);
      doc.setFont('helvetica', 'normal');
      var row = [c.label, money(c.price), String(c.cap), String(s), String(c.cap - s), money(r)];
      cols.forEach(function (col, i) { doc.text(row[i], col.x, y, { align: col.a }); });
      tt += c.cap; ts += s; tl += c.cap - s; tr += r; y += 20;
    });
    doc.line(M, y - 12, RX, y - 12);
    doc.setFont('helvetica', 'bold');
    var trow = ['Total', '', String(tt), String(ts), String(tl), money(tr)];
    cols.forEach(function (col, i) { if (trow[i]) doc.text(trow[i], col.x, y + 2, { align: col.a }); });
    y += 34;
    KEYS.forEach(function (k) {
      var c = state.cats[k];
      [['Sold', true], ['Still available', false]].forEach(function (pair) {
        var list = ranges(k, pair[1]);
        var count = pair[1] ? soldCount(k) : c.cap - soldCount(k);
        ensure(44);
        doc.setFont('helvetica', 'bold'); doc.setFontSize(12); doc.setTextColor(20, 28, 40);
        text(c.label + ': ' + pair[0].toLowerCase() + ' ticket numbers (' + count + ')', M); y += 16;
        doc.setFont('helvetica', 'normal'); doc.setFontSize(10); doc.setTextColor(50, 60, 75);
        var body = list.length ? list.join(', ') : 'None';
        doc.splitTextToSize(body, PW - 2 * M).forEach(function (line) { ensure(14); text(line, M); y += 14; });
        y += 14;
      });
    });
    return doc.output('arraybuffer');
  }
  function slug(s) { return (s || 'ticket').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'ticket'; }
  function downloadPdf(btn) {
    var label = btn.textContent;
    btn.disabled = true; btn.textContent = 'Preparing PDF…';
    loadPdf().then(function () {
      var blob = new Blob([buildPdf()], { type: 'application/pdf' });
      var a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = slug(state.event) + '-ticket-report.pdf';
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(function () { URL.revokeObjectURL(a.href); }, 5000);
      setStatus('PDF report created.');
    }, function () {
      setStatus('Could not create the PDF. Check your connection and try again.', true);
    }).then(function () { btn.disabled = false; btn.textContent = label; });
  }
  ['pdf-top', 'pdf-bottom'].forEach(function (id) { $(id).addEventListener('click', function () { downloadPdf($(id)); }); });

  /* ---------- install ---------- */
  var deferred = null;
  window.addEventListener('beforeinstallprompt', function (e) { e.preventDefault(); deferred = e; $('install').hidden = false; });
  window.addEventListener('appinstalled', function () { $('install').hidden = true; deferred = null; });
  $('install').addEventListener('click', function () {
    if (!deferred) return;
    deferred.prompt();
    deferred.userChoice.then(function () { deferred = null; $('install').hidden = true; }, function () {});
  });
  var standalone = (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) || window.navigator.standalone;
  if (/iphone|ipad|ipod/i.test(navigator.userAgent) && !standalone) $('ios-hint').hidden = false;
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(function () {});

  /* ---------- start ---------- */
  function startApp(user) {
    me = user;
    readOnly = user.role === 'viewer';
    $('who').textContent = '';
    var b = document.createElement('b'); b.textContent = user.username;
    $('who').appendChild(document.createTextNode('Signed in as ')); $('who').appendChild(b);
    $('who').appendChild(document.createTextNode(' (' + user.role + ')' + (readOnly ? '. View only.' : '')));
    $('btn-users').hidden = user.role !== 'admin';
    $('panel-users').hidden = true; $('panel-account').hidden = true;
    if (!built) {
      KEYS.forEach(function (k) { $('stubs').appendChild(buildStub(k)); });
      wire(); built = true;
    }
    var els = document.querySelectorAll('.stub input, .stub .btn, #event, #currency');
    for (var i = 0; i < els.length; i++) els[i].disabled = readOnly;
    gridSig = {};
    $('app').hidden = false;
    render(); drawHistory();
    setStatus('Loading…');
    refresh(); connect();
  }

  api('GET', '/api/session').then(function (s) {
    if (s.user) startApp(s.user); else showAuth(s.needsSetup, '');
  }, function () {
    showAuth(false, 'Could not reach the server. Check your connection and reload.');
  });
})();
