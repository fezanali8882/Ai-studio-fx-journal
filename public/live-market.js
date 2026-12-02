(function () {
  var ACTIVE_TAB = 'dash';
  var LQ = {};
  var LQS_META = { ts: 0, err: '' };
  var LIVE_NEWS = [];
  var LIVE_NEWS_TS = 0;
  var LIVE_NEWS_ERR = '';
  var NF_LIVE = { view: 'up', cur: 'ALL', imp: { high: 1, med: 1, low: 0, hol: 1 } };
  var MKT_CAT = 'all';
  var MKT_Q = '';
  var CHART = { sym: 'XAUUSD', tf: '15m', bars: [], embedSym: 'OANDA:XAUUSD', loading: false, err: '', hoverIdx: null, quote: null };
  var QUOTE_TIMER = null;
  var CHART_TIMER = null;
  var NEWS_TIMER = null;
  var ALL_QUOTES_TS = 0;
  var QUOTES_IN_FLIGHT = false;
  var TV_LAST = {};
  var WS_BN = null;
  var WS_KR = null;
  var WS_BN_RETRY = 0;
  var WS_KR_RETRY = 0;
  var WS_BUF = {};
  var WS_FLUSH_TMR = null;
  var HIT_AUDIO_CTX = null;
  var HIT_SOUND_ON = true;
  var HIT_SEEN = {};
  var HIT_QUEUE = [];
  var PRICE_ALERT_KEY = 'fxj_palerts_v1';
  var PRICE_ALERTS = [];
  var PA_COND = 'auto';
  var PA_SEQ = 1;
  try {
    HIT_SOUND_ON = localStorage.getItem('fxj_snd') !== '0';
    var savedHits = JSON.parse(localStorage.getItem('fxj_hits_v1') || '{}');
    if (savedHits && typeof savedHits === 'object') HIT_SEEN = savedHits;
    var savedPa = JSON.parse(localStorage.getItem(PRICE_ALERT_KEY) || '[]');
    if (Array.isArray(savedPa)) PRICE_ALERTS = savedPa.filter(function (a) { return a && isFinite(Number(a.target)) && a.sym; });
  } catch (e) {}

  var API_BASE = (window.FXJ_API_BASE || '').replace(/\/+$/, '');
  var STATIC_MODE = !API_BASE && (typeof location !== 'undefined') && (
    /\.github\.io$/i.test(location.hostname) ||
    location.protocol === 'file:'
  );
  function apiUrl(path) {
    return (API_BASE ? API_BASE : '.') + path;
  }

  function fetchWithTimeout(url, opts, ms) {
    var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { try { ctrl.abort(); } catch (e) {} }, ms || 4500) : null;
    var cfg = Object.assign({ cache: 'no-store' }, opts || {});
    if (ctrl) cfg.signal = ctrl.signal;
    return fetch(url, cfg).finally(function () {
      if (timer) clearTimeout(timer);
    });
  }

  function ensureAudioCtx() {
    try {
      var AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      if (!HIT_AUDIO_CTX) HIT_AUDIO_CTX = new AC();
      if (HIT_AUDIO_CTX.state === 'suspended' && HIT_AUDIO_CTX.resume) {
        HIT_AUDIO_CTX.resume().catch(function () {});
      }
      return HIT_AUDIO_CTX;
    } catch (e) {
      return null;
    }
  }

  function playAlertTone(kind) {
    if (!HIT_SOUND_ON) return;
    var ctx = ensureAudioCtx();
    if (!ctx) return;
    try {
      var now = ctx.currentTime;
      var notes = kind === 'sl'
        ? [[392, 0, 0.14, 'triangle'], [293.66, 0.16, 0.24, 'triangle']]
        : kind === 'price'
          ? [[880, 0, 0.11, 'sine'], [1174.66, 0.13, 0.22, 'sine'], [1318.51, 0.28, 0.22, 'sine']]
          : [[587.33, 0, 0.11, 'sine'], [783.99, 0.12, 0.12, 'sine'], [1046.5, 0.25, 0.22, 'sine']];
      notes.forEach(function (n) {
        var osc = ctx.createOscillator();
        var gain = ctx.createGain();
        osc.type = n[3];
        osc.frequency.setValueAtTime(n[0], now + n[1]);
        gain.gain.setValueAtTime(0.001, now + n[1]);
        gain.gain.exponentialRampToValueAtTime(0.16, now + n[1] + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.001, now + n[1] + n[2]);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(now + n[1]);
        osc.stop(now + n[1] + n[2] + 0.02);
      });
    } catch (e) {}
  }

  function saveHitSeen() {
    try {
      var keys = Object.keys(HIT_SEEN);
      if (keys.length > 80) {
        keys.slice(0, keys.length - 80).forEach(function (k) { delete HIT_SEEN[k]; });
      }
      localStorage.setItem('fxj_hits_v1', JSON.stringify(HIT_SEEN));
    } catch (e) {}
  }

  function sanitizeAlertItem(raw) {
    if (!raw || typeof raw !== 'object') return null;
    var sym = canonPair(raw.sym || '');
    var target = numVal(raw.target);
    if (!sym || !INST_META[sym] || !isFinite(target) || target <= 0) return null;
    var cond = raw.cond === 'below' ? 'below' : 'above';
    return {
      id: raw.id || (Date.now() + (PA_SEQ++)),
      sym: sym,
      cond: cond,
      target: target,
      targetStr: raw.targetStr || fmtPx(sym, target),
      note: String(raw.note || '').slice(0, 60),
      active: raw.active !== false,
      createdAt: Number(raw.createdAt) || Date.now(),
      triggeredAt: raw.triggeredAt ? Number(raw.triggeredAt) : null,
      triggeredPx: raw.triggeredPx ? String(raw.triggeredPx) : ''
    };
  }

  function mergeCloudPriceAlerts() {
    var byId = {};
    var order = [];
    var pushItem = function (raw) {
      var item = sanitizeAlertItem(raw);
      if (!item) return;
      if (!byId[item.id]) {
        byId[item.id] = item;
        order.push(item.id);
      } else if (!item.active && byId[item.id].active) {
        byId[item.id] = item;
      }
    };
    PRICE_ALERTS.forEach(pushItem);
    if (typeof R === 'object' && R && Array.isArray(R.priceAlerts)) {
      R.priceAlerts.forEach(pushItem);
    }
    PRICE_ALERTS = order.map(function (id) { return byId[id]; }).slice(0, 50);
  }

  function getPriceAlerts() {
    if (!PRICE_ALERTS.length && typeof R === 'object' && R && Array.isArray(R.priceAlerts) && R.priceAlerts.length) {
      mergeCloudPriceAlerts();
    }
    return PRICE_ALERTS;
  }

  function savePriceAlerts(list, syncCloud) {
    PRICE_ALERTS = (list || []).map(sanitizeAlertItem).filter(Boolean).slice(0, 50);
    try {
      localStorage.setItem(PRICE_ALERT_KEY, JSON.stringify(PRICE_ALERTS));
    } catch (e) {}
    if (typeof R === 'object' && R) {
      R.priceAlerts = PRICE_ALERTS.slice();
      if (syncCloud && typeof sv === 'function') sv();
    }
  }

  function checkPriceAlerts() {
    var alerts = getPriceAlerts();
    if (!alerts.length) return;
    var changed = false;
    var fired = false;

    alerts.forEach(function (a) {
      if (!a.active) return;
      var q = LQ[a.sym];
      if (!q || !isFinite(q.mid)) return;
      var crossed = a.cond === 'above' ? (q.mid >= a.target) : (q.mid <= a.target);
      if (!crossed) return;

      a.active = false;
      a.triggeredAt = Date.now();
      a.triggeredPx = fmtPx(a.sym, q.mid);
      changed = true;
      fired = true;

      var paKey = 'pa:' + a.id;
      HIT_QUEUE = HIT_QUEUE.filter(function (x) { return x.key !== paKey; });
      HIT_QUEUE.unshift({
        key: paKey,
        id: a.id,
        sym: a.sym,
        pair: a.sym,
        cond: a.cond,
        kind: 'price',
        label: (a.cond === 'above' ? '▲ Above ' : '▼ Below ') + a.targetStr,
        note: a.note || '',
        targetStr: a.targetStr,
        livePxStr: a.triggeredPx
      });

      try {
        if (window.Notification && Notification.permission === 'granted') {
          new Notification('FX Journal · ' + a.sym + ' Price Alert', {
            body: (a.cond === 'above' ? 'Above ' : 'Below ') + a.targetStr + ' · Live ' + a.triggeredPx + (a.note ? ' · ' + a.note : '')
          });
        }
      } catch (e) {}
    });

    if (changed) {
      savePriceAlerts(alerts, true);
      if (ACTIVE_TAB === 'chart' && $('ch-alerts')) updateChartCardInPlace(false);
      if (ACTIVE_TAB === 'dash') oCard();
      if ($('pa_list')) renderPriceAlertModalList();
    }
    if (fired) {
      playAlertTone('price');
      renderHitBar();
    }
  }

  function renderHitBar() {
    var bar = $('fx-hit-bar');
    if (!HIT_QUEUE.length) {
      if (bar) bar.innerHTML = '';
      return;
    }
    if (!bar && document.body && document.body.appendChild) {
      bar = document.createElement('div');
      bar.id = 'fx-hit-bar';
      document.body.appendChild(bar);
    }
    if (!bar) return;
    bar.innerHTML = HIT_QUEUE.slice(0, 3).map(function (h) {
      if (h.kind === 'price') {
        var isAbove = h.cond === 'above';
        return '<div class="hit-card price">' +
          '<div class="hit-top">' +
          '<div class="hit-ttl"><span>🔔 ' + esc(h.sym) + '</span><span class="pill ' + (isAbove ? 'pg' : 'pr') + '">' + esc(h.label) + '</span></div>' +
          '<button type="button" class="hit-x" data-hact="dismiss:' + esc(h.key) + '" aria-label="Dismiss">✕</button>' +
          '</div>' +
          '<div class="hit-msg">Target <b>' + esc(h.targetStr) + '</b> · Live <b>' + esc(h.livePxStr) + '</b>' + (h.note ? ' · <b>' + esc(h.note) + '</b>' : '') + '</div>' +
          '<div class="hit-act">' +
          '<button type="button" data-hact="pa-chart:' + esc(h.sym) + ':' + esc(h.key) + '">View Chart</button>' +
          '<button type="button" class="alt" data-hact="pa-trade:' + esc(h.sym) + ':Buy:' + esc(h.key) + '" style="color:var(--g)">Buy</button>' +
          '<button type="button" class="alt" data-hact="pa-trade:' + esc(h.sym) + ':Sell:' + esc(h.key) + '" style="color:var(--r)">Sell</button>' +
          '<button type="button" class="alt" data-hact="dismiss:' + esc(h.key) + '">OK</button>' +
          '</div></div>';
      }

      var isSl = h.kind === 'sl' || h.kind === 'be';
      var badgeCls = isSl ? 'pr' : 'pg';
      var flStr = h.floatPl == null ? '' : ' · Float <b class="' + cls(h.floatPl) + '">' + sgn(h.floatPl) + '</b>';
      var actions = '';
      if (h.kind === 'tp1') {
        actions = '<button type="button" data-hact="tp1:' + h.id + ':' + esc(h.key) + '">Book TP1</button>' +
          (h.be ? '' : '<button type="button" class="alt" data-hact="be:' + h.id + ':' + esc(h.key) + '">SL → BE</button>') +
          '<button type="button" class="alt" data-hact="close:' + h.id + ':TP1:' + esc(h.livePxStr) + ':' + esc(h.key) + '">Close All</button>';
      } else if (h.kind === 'tp2' || h.kind === 'tp') {
        actions = '<button type="button" data-hact="close:' + h.id + ':' + esc(h.outCode) + ':' + esc(h.livePxStr) + ':' + esc(h.key) + '">Close Trade</button>' +
          (h.be ? '' : '<button type="button" class="alt" data-hact="be:' + h.id + ':' + esc(h.key) + '">SL → BE</button>');
      } else {
        actions = '<button type="button" class="warn" data-hact="close:' + h.id + ':' + esc(h.outCode) + ':' + esc(h.livePxStr) + ':' + esc(h.key) + '">Close @ ' + esc(h.outCode) + '</button>' +
          '<button type="button" class="alt" data-chart="' + esc(h.sym) + '">Chart</button>';
      }
      return '<div class="hit-card' + (isSl ? ' sl' : '') + '">' +
        '<div class="hit-top">' +
        '<div class="hit-ttl"><span>' + esc(h.pair) + ' ' + (h.buy ? '▲' : '▼') + '</span><span class="pill ' + badgeCls + '">' + esc(h.label) + '</span></div>' +
        '<button type="button" class="hit-x" data-hact="dismiss:' + esc(h.key) + '" aria-label="Dismiss">✕</button>' +
        '</div>' +
        '<div class="hit-msg">Target <b>' + esc(h.targetStr) + '</b> · Live <b>' + esc(h.livePxStr) + '</b>' + flStr + '</div>' +
        '<div class="hit-act">' + actions + '</div>' +
        '</div>';
    }).join('');
  }

  function checkTradeTargetAlerts() {
    var open = S.open || [];
    var openIds = {};
    open.forEach(function (t) { openIds[t.id] = t; });

    // Remove alerts for trades that were closed/deleted and refresh live P/L on remaining alerts (preserve price alerts)
    HIT_QUEUE = HIT_QUEUE.filter(function (h) {
      if (h.kind === 'price') {
        var pq = LQ[h.sym];
        if (pq && isFinite(pq.mid)) h.livePxStr = fmtPx(h.sym, pq.mid);
        return true;
      }
      var t = openIds[h.id];
      if (!t) return false;
      var q = liveQuoteOf(t.pair);
      if (q && !t.mkManual) {
        var px = isBuySide(t) ? q.bid : q.ask;
        h.livePxStr = fmtPx(t.pair, px);
        h.floatPl = floatOf(t);
        h.be = !!t.be;
      }
      return true;
    });

    var addedNew = false;
    var soundKind = '';

    open.forEach(function (t) {
      if (t.mkManual) return;
      var q = liveQuoteOf(t.pair);
      if (!q) return;
      var buy = isBuySide(t);
      var mk = buy ? q.bid : q.ask;
      if (!isFinite(mk)) return;

      var entry = numVal(t.entry);
      var sl = numVal(t.sl);
      var tp = numVal(t.tp);
      var tp2 = numVal(t.tp2);
      var tp1 = numVal(t.tp1);
      var cSym = canonPair(t.pair);

      var hit = null;
      if (isFinite(sl) && (buy ? mk <= sl : mk >= sl)) {
        var isBe = !!t.be && isFinite(entry) && Math.abs(sl - entry) <= pipSizeOf(cSym);
        hit = {
          kind: isBe ? 'be' : 'sl',
          label: isBe ? 'BE Hit' : 'SL Hit',
          outCode: isBe ? 'BE' : 'SL',
          targetVal: sl,
          targetRaw: t.sl
        };
      } else if (isFinite(tp) && (buy ? mk >= tp : mk <= tp)) {
        hit = { kind: 'tp', label: 'TP Hit', outCode: 'TP', targetVal: tp, targetRaw: t.tp };
      } else if (isFinite(tp2) && (buy ? mk >= tp2 : mk <= tp2)) {
        hit = { kind: 'tp2', label: 'TP2 Hit', outCode: 'TP2', targetVal: tp2, targetRaw: t.tp2 };
      } else if (isFinite(tp1) && (buy ? mk >= tp1 : mk <= tp1)) {
        hit = { kind: 'tp1', label: 'TP1 Hit', outCode: 'TP1', targetVal: tp1, targetRaw: t.tp1 };
      }

      if (!hit) return;
      var key = t.id + ':' + hit.kind + ':' + hit.targetVal;
      if (HIT_SEEN[key]) return;

      HIT_SEEN[key] = Date.now();
      // If a higher TP was hit directly, suppress lower TP levels for the same trade
      if (hit.kind === 'tp') {
        if (isFinite(tp2)) HIT_SEEN[t.id + ':tp2:' + tp2] = Date.now();
        if (isFinite(tp1)) HIT_SEEN[t.id + ':tp1:' + tp1] = Date.now();
      } else if (hit.kind === 'tp2' && isFinite(tp1)) {
        HIT_SEEN[t.id + ':tp1:' + tp1] = Date.now();
      }
      saveHitSeen();

      var liveStr = fmtPx(t.pair, mk);
      var fl = floatOf(t);
      HIT_QUEUE.unshift({
        key: key,
        id: t.id,
        sym: cSym,
        pair: t.pair,
        buy: buy,
        kind: hit.kind,
        label: hit.label,
        outCode: hit.outCode,
        targetStr: String(hit.targetRaw || fmtPx(t.pair, hit.targetVal)),
        livePxStr: liveStr,
        floatPl: fl,
        be: !!t.be
      });
      addedNew = true;
      soundKind = (hit.kind === 'sl' || hit.kind === 'be') ? 'sl' : 'tp';

      try {
        if (window.Notification && Notification.permission === 'granted') {
          new Notification('FX Journal · ' + t.pair + ' ' + hit.label, {
            body: 'Live ' + liveStr + (fl != null ? ' · Float ' + sgn(fl) : '')
          });
        }
      } catch (e) {}
    });

    if (addedNew && soundKind) {
      playAlertTone(soundKind);
    }
    renderHitBar();
  }

  var INST_META = {
    XAUUSD: { name: 'Gold Spot', cat: 'Metals', dec: 2 },
    XAGUSD: { name: 'Silver Spot', cat: 'Metals', dec: 3 },
    US100: { name: 'Nasdaq 100', cat: 'Indices', dec: 1 },
    US30: { name: 'Dow Jones 30', cat: 'Indices', dec: 1 },
    US500: { name: 'S&P 500', cat: 'Indices', dec: 1 },
    GER40: { name: 'DAX 40', cat: 'Indices', dec: 1 },
    UK100: { name: 'FTSE 100', cat: 'Indices', dec: 1 },
    USOIL: { name: 'WTI Crude Oil', cat: 'Energy', dec: 2 },
    UKOIL: { name: 'Brent Crude Oil', cat: 'Energy', dec: 2 },
    NATGAS: { name: 'Natural Gas', cat: 'Energy', dec: 3 },
    BTCUSD: { name: 'Bitcoin', cat: 'Crypto', dec: 2 },
    ETHUSD: { name: 'Ethereum', cat: 'Crypto', dec: 2 }
  };

  var FX_LIST = (
    'EURUSD GBPUSD USDJPY AUDUSD NZDUSD USDCAD USDCHF ' +
    'EURGBP EURJPY GBPJPY EURAUD EURCAD EURCHF EURNZD ' +
    'GBPAUD GBPCAD GBPCHF GBPNZD AUDJPY AUDCAD AUDCHF ' +
    'AUDNZD CADJPY CADCHF CHFJPY NZDJPY NZDCAD NZDCHF'
  ).split(' ');

  FX_LIST.forEach(function (k) {
    INST_META[k] = {
      name: k.slice(0, 3) + '/' + k.slice(3),
      cat: 'Forex',
      dec: k.slice(3) === 'JPY' ? 3 : 5
    };
  });

  var ALL_SYMBOLS = Object.keys(INST_META);
  var WATCHLIST = ['XAUUSD', 'US100', 'EURUSD', 'GBPUSD', 'USDJPY', 'US30', 'USOIL', 'BTCUSD'];

  var EXTRA_ALIASES = {
    NAS100: 'US100', NAS: 'US100', NDX: 'US100', NDX100: 'US100', NQ100: 'US100', NQ: 'US100', USTEC: 'US100', US100CASH: 'US100',
    WTI: 'USOIL', XTIUSD: 'USOIL', CRUDEOIL: 'USOIL', OIL: 'USOIL', CL: 'USOIL',
    BRENT: 'UKOIL', XBRUSD: 'UKOIL', NG: 'NATGAS',
    GOLD: 'XAUUSD', XAU: 'XAUUSD', SILVER: 'XAGUSD', XAG: 'XAGUSD',
    SPX500: 'US500', SP500: 'US500', SPX: 'US500', ES: 'US500', US500CASH: 'US500',
    DJ30: 'US30', DJI: 'US30', DOW: 'US30', WS30: 'US30', US30CASH: 'US30',
    DE40: 'GER40', DE30: 'GER40', GER30: 'GER40', DAX: 'GER40', DAX40: 'GER40',
    FTSE100: 'UK100', FTSE: 'UK100', UK100CASH: 'UK100',
    BITCOIN: 'BTCUSD', BTC: 'BTCUSD', BTCUSDT: 'BTCUSD',
    ETHEREUM: 'ETHUSD', ETH: 'ETHUSD', ETHUSDT: 'ETHUSD'
  };

  function canonPair(raw) {
    var clean = String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (!clean) return '';
    if (INST_META[clean]) return clean;
    if (EXTRA_ALIASES[clean]) return EXTRA_ALIASES[clean];
    if (typeof AL !== 'undefined' && AL[clean]) return AL[clean];

    var stripped = clean.replace(/(CASH|MICRO|MINI|STD|PRO|RAW|ECN|ZERO|CENT|CFD|VIP)$/, '');
    if (stripped && stripped !== clean) {
      if (INST_META[stripped]) return stripped;
      if (EXTRA_ALIASES[stripped]) return EXTRA_ALIASES[stripped];
      if (typeof AL !== 'undefined' && AL[stripped]) return AL[stripped];
    }
    if (clean.length >= 6) {
      var b1 = clean.slice(0, -1);
      if (INST_META[b1]) return b1;
      if (EXTRA_ALIASES[b1]) return EXTRA_ALIASES[b1];
      if (typeof AL !== 'undefined' && AL[b1]) return AL[b1];
    }
    return clean;
  }

  function numVal(v) {
    if (typeof v === 'number') return isFinite(v) ? v : NaN;
    var s = String(v == null ? '' : v).replace(/,/g, '').trim();
    if (!s) return NaN;
    var n = parseFloat(s);
    return isFinite(n) ? n : NaN;
  }

  function isBuySide(t) {
    var s = String(t && t.side || '').trim().toLowerCase();
    return s === 'buy' || s === 'long' || s === 'b';
  }

  function pxDec(sym) {
    var c = canonPair(sym);
    if (INST_META[c]) return INST_META[c].dec;
    if (/JPY$/.test(c)) return 3;
    return 4;
  }

  function fmtPx(sym, v) {
    var n = numVal(v);
    if (!isFinite(n)) return '-';
    return n.toFixed(pxDec(sym));
  }

  function liveQuoteOf(pair) {
    var c = canonPair(pair);
    return LQ[c] || null;
  }

  function livePxOf(t) {
    if (!t) return NaN;
    if (t.mkManual && t.mk !== '' && t.mk != null) {
      var m = numVal(t.mk);
      if (isFinite(m)) return m;
    }
    var q = liveQuoteOf(t.pair);
    if (q) return isBuySide(t) ? q.bid : q.ask;
    var f = numVal(t.mk);
    return isFinite(f) ? f : NaN;
  }

  function openFloatSum() {
    var sum = null;
    (S.open || []).forEach(function (t) {
      var f = window.floatOf(t);
      if (f !== null) sum = (sum || 0) + f;
    });
    return sum;
  }

  /* ===== Override core pricing/equity/calendar helpers cleanly ===== */
  var origPp = window.pp;
  window.pp = function (p) {
    var c = canonPair(p);
    return origPp(c || p);
  };

  window.riskOf = function (t) {
    var p = pp(t.pair);
    var e = numVal(t.entry);
    var sl = numVal(t.slo || t.sl);
    var l = numVal(t.lot);
    return (isNaN(e) || isNaN(sl) || !(l > 0)) ? 0 : Math.abs(e - sl) / p[0] * l * p[1];
  };

  window.orisk = function () {
    var o = S.open || [], r = 0, d = 0, old = 0, bk = 0;
    o.forEach(function (t) {
      var p = pp(t.pair), e = numVal(t.entry), sl = numVal(t.sl), l = numVal(t.lot), b = pbook(t), dr = daysRun(t);
      d += dr;
      if (dr > old) old = dr;
      bk += b.pl;
      if (!t.be && !isNaN(e) && !isNaN(sl) && l > 0) {
        r += Math.abs(e - sl) / p[0] * l * p[1] * Math.max(0, 1 - b.pc / 100);
      }
    });
    var cb = curBal();
    return { n: o.length, risk: r, pct: cb > 0 ? r / cb * 100 : 0, avgd: o.length ? d / o.length : 0, old: old, bk: bk };
  };

  window.floatOf = function (t) {
    var mk = livePxOf(t);
    var e = numVal(t.entry);
    var l = numVal(t.lot);
    if (isNaN(mk) || isNaN(e) || !(l > 0)) return null;
    var p = pp(t.pair);
    var pv = (t.pv > 0) ? +t.pv : p[1];
    var pips = (isBuySide(t) ? mk - e : e - mk) / p[0];
    return pips * l * pv * Math.max(0, 1 - pbook(t).pc / 100);
  };

  window.monAlerts = function (m) {
    var a = [];
    var rl = R.rules;
    (S.open || []).forEach(function (t) {
      var mk = livePxOf(t);
      var e = numVal(t.entry);
      var sl = numVal(t.sl);
      var tp = numVal(t.tp1 || t.tp);
      var b = isBuySide(t);
      if (isNaN(mk) || isNaN(e)) return;
      if (!isNaN(sl) && e !== sl && !t.be) {
        if (b ? mk <= sl : mk >= sl) a.push(['r', t.pair + ': live price (' + fmtPx(t.pair, mk) + ') is beyond your SL']);
        else if ((b ? mk < e : mk > e) && Math.abs(mk - sl) / Math.abs(e - sl) <= 0.25) a.push(['r', t.pair + ': price is close to SL']);
      }
      if (!isNaN(tp) && tp !== e) {
        if (b ? mk >= tp : mk <= tp) a.push(['g', t.pair + ': live price (' + fmtPx(t.pair, mk) + ') reached TP']);
        else if ((b ? mk > e : mk < e) && Math.abs(tp - mk) / Math.abs(tp - e) <= 0.2) a.push(['g', t.pair + ': price is close to TP']);
      }
    });
    if (rl.exp > 0 && m.exp > rl.exp) a.push(['r', 'Open risk ' + f2(m.exp) + '% is above your ' + rl.exp + '% limit']);
    if (rl.max > 0 && m.nw > rl.max) a.push(['r', m.nw + ' trades today. Your limit is ' + rl.max]);
    if (S.type === 'prop') {
      var dl = (+S.bal || 0) * (S.set.dl || 0) / 100;
      var u = Math.max(0, -(m.real + (m.fl || 0)));
      if (dl > 0) {
        if (u >= dl) a.push(['r', 'Daily loss limit reached']);
        else if (u >= dl * 0.7) a.push(['r', 'Daily loss used: $' + f2(u) + ' of $' + f2(dl)]);
      }
    }
    var ls = 0;
    var cts = m.ct.slice().sort(function (x, y) { return (x.ct || '') < (y.ct || '') ? -1 : 1; });
    for (var i = cts.length - 1; i >= 0; i--) {
      if ((+cts[i].pl || 0) < 0) ls++;
      else break;
    }
    if (ls >= 3) a.push(['r', ls + ' losses in a row today. Consider stopping.']);
    return a;
  };

  window.oCard = function () {
    var m = monStats();
    var al = monAlerts(m);
    var el = $('oc');
    if (!el) return;
    var T = function (b, l, c) { return '<div class="k"><b class="' + (c || '') + '">' + b + '</b><span>' + l + '</span></div>'; };
    var rows = (S.open || []).map(function (t) {
      var f = floatOf(t);
      var mk = livePxOf(t);
      var cSym = canonPair(t.pair);
      var buy = isBuySide(t);
      var hasLive = !t.mkManual && !!liveQuoteOf(t.pair);
      var floatCell = f !== null ? sgn(f) : (INST_META[cSym] && !LQS_META.ts ? '…' : '-');
      var dur = durStr(t);
      return '<div class="otd-row">' +
        '<div class="otd-top">' +
        '<div class="otd-pair">' +
        '<button type="button" class="lk-btn otd-sym" data-chart="' + esc(cSym) + '">' + esc(t.pair) + ' <span class="' + (buy ? 'g' : 'l') + '">' + (buy ? '▲' : '▼') + '</span></button>' +
        '<span class="otd-side ' + (buy ? 'b' : 's') + '">' + (buy ? 'Buy' : 'Sell') + '</span>' +
        '<span class="otd-sub">' + esc(t.lot || '-') + ' lot · ' + esc(dur) + '</span>' +
        '</div>' +
        '<div class="otd-fl ' + (f === null ? '' : cls(f)) + '">' + floatCell + '</div>' +
        '</div>' +
        '<div class="otd-grid">' +
        '<div class="otd-c"><small>Entry</small><b>' + esc(t.entry || '-') + '</b></div>' +
        '<div class="otd-c"><small>Now</small><b>' + (isNaN(mk) ? '-' : fmtPx(t.pair, mk)) + (hasLive ? ' <span class="g otd-dot">●</span>' : '') + '</b></div>' +
        '<div class="otd-c"><small>TP</small><b>' + esc(t.tp1 || t.tp || '-') + '</b></div>' +
        '<div class="otd-c otd-pc-hide"><small>Lot</small><b>' + esc(t.lot || '-') + '</b></div>' +
        '<div class="otd-c"><small>Risk</small><b>$' + f2(riskOf(t)) + '</b></div>' +
        '<div class="otd-c otd-pc-hide"><small>Time</small><b>' + esc(dur) + '</b></div>' +
        '</div></div>';
    }).join('');

    var liveStatus = LQS_META.ts ? 'Live quotes synced · tap a pair to view chart' : 'Connecting to live market feed…';
    var sndBtn = '<button type="button" class="lk-btn" data-hact="snd-toggle" style="margin-left:6px">' + (HIT_SOUND_ON ? '🔔 Sound On' : '🔇 Muted') + '</button>' +
      '<button type="button" class="lk-btn" data-hact="snd-test" style="margin-left:6px;color:var(--mu)">Test</button>';
    var actAlerts = getPriceAlerts().filter(function (a) { return a.active; });
    var paPreview = actAlerts.length
      ? '<div class="n" style="margin-top:6px">🔔 <b>' + actAlerts.length + '</b> active alert' + (actAlerts.length > 1 ? 's' : '') + ': ' +
        actAlerts.slice(0, 2).map(function (a) { return esc(a.sym) + ' ' + (a.cond === 'above' ? '▲' : '▼') + ' ' + esc(a.targetStr); }).join(' · ') +
        (actAlerts.length > 2 ? ' +' + (actAlerts.length - 2) : '') +
        ' <button type="button" class="lk-btn" data-pa-open="CURRENT" style="margin-left:4px">Manage</button></div>'
      : '';
    var nextHtml = '<h2>Today · PKT ' + m.td + '</h2><div class="kp">' +
      T(m.nw, 'New') + T(m.open, 'Open') + T(m.closed, 'Closed') +
      T(m.w, 'Wins', 'g') + T(m.lo, 'Losses', m.lo ? 'l' : '') +
      T(m.closed ? Math.round(m.w / m.closed * 100) + '%' : '-', 'Win rate') +
      T(sgn(m.real), 'Realized', cls(m.real)) +
      T(m.fl === null ? (m.open ? 'Syncing' : '-') : sgn(m.fl), 'Floating', m.fl === null ? (m.open ? 'am' : '') : cls(m.fl)) +
      T(f2(m.exp) + '%', 'Open risk') + '</div>' +
      '<div class="n" style="margin-top:6px">Risk taken today: $' + f2(m.dr) + ' (' + f2(m.drp) + '%)</div>' +
      al.map(function (a) { return '<div class="alert' + (a[0] === 'g' ? ' ok' : '') + '" style="margin-top:8px">' + esc(a[1]) + '</div>'; }).join('') +
      (rows ? '<div class="otd-list">' + rows + '</div><div class="n" style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:4px"><span>' + liveStatus + '</span><span>' + sndBtn + '</span></div>' : '') +
      paPreview +
      '<div class="row"><button id="gopen">Open trades</button><button class="alt" data-tab="chart">Live markets</button><button type="button" class="alt" data-pa-open="CURRENT">🔔 Alerts' + (actAlerts.length ? ' (' + actAlerts.length + ')' : '') + '</button></div>';
    if (el._lastHtml !== nextHtml) {
      el._lastHtml = nextHtml;
      el.innerHTML = nextHtml;
    }
  };

  function openSummaryHtml(o) {
    var totalFl = null;
    var totalBk = 0;
    var pricedCount = 0;
    o.forEach(function (t) {
      var b = pbook(t);
      totalBk += b.pl;
      var fl = floatOf(t);
      if (fl !== null) {
        totalFl = (totalFl || 0) + fl;
        pricedCount++;
      }
    });
    var netOpen = totalBk + (totalFl || 0);
    var flTxt = totalFl === null ? 'Syncing…' : sgn(totalFl);
    var flCls = totalFl === null ? 'am' : cls(totalFl);
    var totTxt = (totalFl === null && totalBk === 0) ? 'Syncing…' : sgn(netOpen);
    var totCls = (totalFl === null && totalBk === 0) ? 'am' : cls(netOpen);
    var T = function (v, lbl, c) {
      return '<div class="k"><b class="' + (c || '') + '">' + v + '</b><span>' + lbl + '</span></div>';
    };
    return '<div class="mh" style="margin-bottom:8px"><h2 style="margin:0">Running trades live P/L</h2>' +
      '<div style="display:flex;align-items:center;gap:8px">' +
      '<button type="button" class="lk-btn" data-hact="snd-toggle">' + (HIT_SOUND_ON ? '🔔 Sound On' : '🔇 Muted') + '</button>' +
      '<span class="ltag' + (pricedCount ? '' : ' man') + '">' + (pricedCount ? pricedCount + '/' + o.length + ' Live' : 'Syncing') + '</span>' +
      '</div></div>' +
      '<div class="kp">' +
      T(o.length, 'Running') +
      T(flTxt, 'Floating P/L', flCls) +
      T(sgn(totalBk), 'Booked', totalBk ? cls(totalBk) : '') +
      T(totTxt, 'Net Open P/L', totCls) +
      '</div>';
  }

  function openCardPvState(t, b, fl, cSym) {
    if (fl !== null) {
      var tot = b.pl + fl;
      return { cls: cls(tot), text: sgn(tot) };
    }
    if (b.pl !== 0) {
      return { cls: cls(b.pl), text: sgn(b.pl) };
    }
    var hasEntry = !isNaN(numVal(t.entry)) && numVal(t.lot) > 0;
    return {
      cls: 'am',
      text: !hasEntry ? 'Need entry/lot' : (INST_META[cSym] && !LQS_META.ts ? 'Syncing…' : '—')
    };
  }

  window.openList = function () {
    var o = (S.open || []).slice().sort(function (a, b) { return a.date < b.date ? 1 : -1; });
    if (!o.length) {
      $('list').innerHTML = '<div class="card" style="column-span:all"><div class="n">No open trades. Add one from the Add tab or directly from Markets chart.</div></div>';
      return;
    }
    var summaryCard = '<div class="card" data-ot-summary="1" style="column-span:all;margin-bottom:10px">' + openSummaryHtml(o) + '</div>';
    $('list').innerHTML = summaryCard + o.map(function (t) {
      var b = pbook(t);
      var d = daysRun(t);
      var bu = isBuySide(t);
      var mk = livePxOf(t);
      var q = liveQuoteOf(t.pair);
      var fl = floatOf(t);
      var isLive = !t.mkManual && !!q;
      var cSym = canonPair(t.pair);
      var pv = openCardPvState(t, b, fl, cSym);
      var tagCls = isLive ? '' : ' man';
      var tagTxt = isLive ? 'Live' : (!isNaN(mk) ? 'Manual' : (INST_META[cSym] ? 'Syncing' : 'Manual'));
      var pxStr = isNaN(mk) ? (INST_META[cSym] ? 'Fetching…' : 'Tap Price') : fmtPx(t.pair, mk);
      var flStr = fl === null ? (isNaN(numVal(t.entry)) || !(numVal(t.lot) > 0) ? 'Set entry & lot' : '—') : sgn(fl);
      var pxLine = '<div class="n" data-ot-row="' + t.id + '" style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-top:7px">' +
        '<span class="ltag' + tagCls + '" data-ot-tag="' + t.id + '">' + tagTxt + '</span>' +
        '<span>Price <b data-ot-px="' + t.id + '">' + pxStr + '</b></span>' +
        '<span>· Floating <b data-ot-fl="' + t.id + '" class="' + (fl === null ? '' : cls(fl)) + '">' + flStr + '</b></span>' +
        '<span data-ot-sp="' + t.id + '" style="color:var(--mu)">' + (q ? '(' + esc(q.source) + ' · spr ' + q.spreadPips + ')' : '') + '</span>' +
        '</div>';

      return '<div class="tc open" data-ot-card="' + t.id + '"><div class="tt"><div><b>' + esc(t.pair) + '</b> <span class="pill ' + (bu ? 'pb' : 'ps') + '">' + esc(t.side) + '</span> <span class="pill">Day ' + (d + 1) + '</span>' + (t.be ? ' <span class="pill pg">SL at BE</span>' : '') + '</div><div data-ot-pv="' + t.id + '" class="pv ' + pv.cls + '">' + pv.text + '</div></div>' +
        '<div class="tm">Opened ' + esc(t.date) + (t.time ? ' ' + esc(t.time) : '') + (t.session ? ' · ' + esc(t.session) : '') + ' · lot ' + esc(t.lot || '-') + (b.pl ? ' · Booked ' + sgn(b.pl) : '') + '</div>' +
        '<div class="lv"><span>Entry<br>' + esc(t.entry || '-') + '</span><span>SL<br>' + esc(t.sl || '-') + '</span><span>TP1<br>' + esc(t.tp1 || '-') + '</span><span>TP2<br>' + esc(t.tp2 || '-') + '</span></div>' +
        pxLine +
        '<div class="n">Overall TP ' + esc(t.tp || '-') + ' · Closed so far <b>' + f2(b.pc) + '%</b> · Remaining <b>' + f2(Math.max(0, 100 - b.pc)) + '%</b></div><div class="bar"><i style="width:' + Math.min(100, b.pc) + '%;background:var(--g)"></i></div>' +
        '<div class="tg">' + (t.setup ? '<span class="pill">' + esc(t.setup) + '</span>' : '') + (t.emo ? '<span class="pill">' + esc(t.emo) + '</span>' : '') + (t.parts || []).map(function (x) { return '<span class="pill pg">' + esc(x.k) + ' ' + x.pct + '% · ' + sgn(+x.pl || 0) + '</span>'; }).join('') + '</div>' +
        (t.notes ? '<div class="nt">' + esc(t.notes) + '</div>' : '') +
        '<div class="chs" style="margin-top:10px">' +
        (t.tp1 ? '<button class="ch" data-op="tp1:' + t.id + '">TP1 hit</button>' : '') +
        (t.tp2 ? '<button class="ch" data-op="tp2:' + t.id + '">TP2 hit</button>' : '') +
        (t.tp ? '<button class="ch" data-op="tp:' + t.id + '">TP hit</button>' : '') +
        '<button class="ch" data-op="part:' + t.id + '">Partial</button>' +
        '<button class="ch" data-op="mk:' + t.id + '">Price</button>' +
        '<button class="ch" data-chart="' + esc(cSym) + '">Chart</button>' +
        (t.be ? '' : '<button class="ch" data-op="be:' + t.id + '">SL → BE</button>') +
        '</div>' +
        '<div class="row" style="margin-top:8px"><button data-op="close:' + t.id + '" style="flex:1">Close trade</button></div>' +
        '<div class="ac"><button class="x" data-edit="' + t.id + '">Edit</button><button class="x" data-del="' + t.id + '">' + (delId === t.id ? 'Tap again to delete' : 'Delete') + '</button></div></div>';
    }).join('');
  };

  function updateOpenListInPlace() {
    var o = S.open || [];
    if (!o.length) return;
    var listEl = $('list');
    if (!listEl) return;
    var sumEl = listEl.querySelector('[data-ot-summary]');
    if (!sumEl || listEl.querySelectorAll('[data-ot-card]').length !== o.length) {
      openList();
      return;
    }
    sumEl.innerHTML = openSummaryHtml(o);
    var needsFull = false;
    o.forEach(function (t) {
      var b = pbook(t);
      var mk = livePxOf(t);
      var q = liveQuoteOf(t.pair);
      var fl = floatOf(t);
      var cSym = canonPair(t.pair);
      var isLive = !t.mkManual && !!q;
      var pv = openCardPvState(t, b, fl, cSym);
      var pvEl = listEl.querySelector('[data-ot-pv="' + t.id + '"]');
      var tagEl = listEl.querySelector('[data-ot-tag="' + t.id + '"]');
      var pxEl = listEl.querySelector('[data-ot-px="' + t.id + '"]');
      var flEl = listEl.querySelector('[data-ot-fl="' + t.id + '"]');
      var spEl = listEl.querySelector('[data-ot-sp="' + t.id + '"]');
      if (!pvEl || !pxEl || !flEl) { needsFull = true; return; }
      pvEl.className = 'pv ' + pv.cls;
      pvEl.textContent = pv.text;
      if (tagEl) {
        tagEl.className = 'ltag' + (isLive ? '' : ' man');
        tagEl.textContent = isLive ? 'Live' : (!isNaN(mk) ? 'Manual' : (INST_META[cSym] ? 'Syncing' : 'Manual'));
      }
      pxEl.textContent = isNaN(mk) ? (INST_META[cSym] ? 'Fetching…' : 'Tap Price') : fmtPx(t.pair, mk);
      flEl.className = fl === null ? '' : cls(fl);
      flEl.textContent = fl === null ? (isNaN(numVal(t.entry)) || !(numVal(t.lot) > 0) ? 'Set entry & lot' : '—') : sgn(fl);
      if (spEl) spEl.textContent = q ? '(' + q.source + ' · spr ' + q.spreadPips + ')' : '';
    });
    if (needsFull) openList();
  }

  window.propRooms = function () {
    var s2 = S.set;
    var b0 = +S.bal || 0;
    var b = b0;
    var pk = b0;
    sorted().forEach(function (t) { b += (+t.pl || 0); if (b > pk) pk = b; });
    var flSum = openFloatSum() || 0;
    var bal = b + openReal() + flSum;
    var mlD = b0 * (s2.ml || 0) / 100;
    var dlD = b0 * (s2.dl || 0) / 100;
    var fl = s2.dd === 'trailing' ? pk - mlD : (s2.dd === 'lock' ? Math.min(b0, pk - mlD) : b0 - mlD);
    return {
      bal: bal,
      room: mlD > 0 ? bal - fl : 1e9,
      droom: dlD > 0 ? dlD + sumFrom(tdy()) + flSum : 1e9
    };
  };

  var origDash = window.dash;
  function updateHeroLive() {
    var curEl = $('cur');
    var hnEl = $('hn');
    var perEl = $('per');
    if (!curEl || !hnEl) return;
    var closedBal = curBal();
    var openCount = (S.open || []).length;
    var fl = openFloatSum();
    var baseLabel = S.type === 'prop' ? 'Prop balance' : 'Balance';
    if (openCount > 0) {
      if (fl !== null) {
        var eq = closedBal + fl;
        curEl.innerHTML = balHtml(eq);
        hnEl.innerHTML = (S.type === 'prop' ? 'Prop live equity' : 'Live equity') +
          ' · Balance $' + f2(closedBal) +
          ' · Floating <b class="' + cls(fl) + '">' + sgn(fl) + '</b> <span class="ltag" style="margin-left:4px">Live</span>';
      } else {
        curEl.innerHTML = balHtml(closedBal);
        hnEl.innerHTML = baseLabel + ' · <span style="color:var(--amb)">Syncing live P/L for ' + openCount + ' trade' + (openCount > 1 ? 's' : '') + '…</span>';
      }
      if (perEl) {
        var chip = perEl.querySelector('[data-per-fl]');
        if (!chip) {
          chip = document.createElement('div');
          chip.className = 'chip';
          chip.setAttribute('data-per-fl', '1');
          perEl.appendChild(chip);
        }
        chip.innerHTML = '<b class="' + (fl === null ? 'am' : (fl === 0 ? '' : cls(fl))) + '">' +
          (fl === null ? 'Syncing…' : ((fl > 0 ? '▲ ' : (fl < 0 ? '▼ ' : '')) + sgn(fl).replace('+', ''))) +
          '</b><span>Floating (' + openCount + ' open)</span>';
      }
    } else {
      curEl.innerHTML = balHtml(closedBal);
      hnEl.textContent = baseLabel;
      if (perEl) {
        var oldChip = perEl.querySelector('[data-per-fl]');
        if (oldChip && oldChip.remove) oldChip.remove();
      }
    }
  }

  window.dash = function () {
    origDash();
    updateHeroLive();
    var fl = openFloatSum();
    if (fl !== null && (S.open || []).length > 0) {
      prop(curBal() + wdSum() + fl);
    }
  };

  var origAna = window.ana;
  function updateAnaOpenInPlace() {
    var an = $('an-body');
    if (!an) return;
    var kp = an.querySelector('[data-ana-open-kp]');
    var flEl = an.querySelector('[data-ana-fl]');
    if (!kp || !flEl) return;
    var fl = openFloatSum();
    flEl.className = fl === null ? 'am' : cls(fl);
    flEl.textContent = fl === null ? 'Syncing…' : sgn(fl);
  }

  window.ana = function () {
    origAna();
    var an = $('an-body');
    if (!an || !(S.open || []).length) return;
    var firstCard = an.querySelector('.card');
    if (!firstCard || !firstCard.querySelector('h2') || firstCard.querySelector('h2').textContent.indexOf('Open trades') < 0) return;
    var kp = firstCard.querySelector('.kp');
    if (!kp) return;
    kp.setAttribute('data-ana-open-kp', '1');
    if (!kp.querySelector('[data-ana-fl]')) {
      var fl = openFloatSum();
      var div = document.createElement('div');
      div.className = 'k';
      div.innerHTML = '<b data-ana-fl="1" class="' + (fl === null ? 'am' : cls(fl)) + '">' + (fl === null ? 'Syncing…' : sgn(fl)) + '</b><span>Live Floating</span>';
      kp.appendChild(div);
    }
  };

  /* ===== Override Add/Close/Price modals to use Live Bid/Ask ===== */
  var origOpAct = window.opAct;
  window.opAct = function (q0) {
    var q = q0.split(':');
    var k = q[0];
    var id = +q[1];
    var t = findOpen(id);
    if (!t) return;

    if (k === 'mk') {
      MK = id;
      var lq = liveQuoteOf(t.pair);
      var autoPx = lq ? fmtPx(t.pair, isBuySide(t) ? lq.bid : lq.ask) : '';
      var curV = t.mkManual ? (t.mk || '') : (autoPx || t.mk || '');
      modal(
        '<h2>Current price · ' + esc(t.pair) + '</h2>' +
        (lq ? '<div class="n" style="margin-bottom:8px">Live ' + (isBuySide(t) ? 'Bid' : 'Ask') + ': <b>' + autoPx + '</b> (' + esc(lq.source) + ')</div>' : '') +
        '<input id="mk_px" type="number" step="any" inputmode="decimal" value="' + esc(curV) + '">' +
        '<div class="row">' +
        '<button id="mk_save">Pin manual price</button>' +
        (lq ? '<button class="alt" id="mk_auto">Use auto live</button>' : '') +
        '<button class="alt" id="m_sc">Cancel</button></div>'
      );
      return;
    }

    if (k === 'close') {
      origOpAct(q0);
      var lqClose = liveQuoteOf(t.pair);
      if (lqClose) {
        var exitPx = isBuySide(t) ? lqClose.bid : lqClose.ask;
        var clPxEl = $('cl_px');
        if (clPxEl) {
          clPxEl.value = fmtPx(t.pair, exitPx);
          calcCloseEst(t);
        }
      }
      return;
    }

    origOpAct(q0);
    if (k === 'part') {
      var lqPart = liveQuoteOf(t.pair);
      var pmPxEl = $('pm_px');
      if (lqPart && pmPxEl && !pmPxEl.value) {
        pmPxEl.value = fmtPx(t.pair, isBuySide(t) ? lqPart.bid : lqPart.ask);
        pmEst();
      }
    }
  };

  window.mkSave = function () {
    var t = findOpen(MK);
    var v = $('mk_px') ? $('mk_px').value : '';
    if (t) {
      t.mk = v;
      t.mkManual = v !== '';
      t.mkt = Date.now();
    }
    closeM();
    sv();
    all();
  };

  function calcCloseEst(t) {
    if (!t) return;
    var clPxEl = $('cl_px');
    var clPlEl = $('cl_pl');
    if (!clPxEl || !clPlEl) return;
    var px = numVal(clPxEl.value);
    var e = numVal(t.entry);
    var l = numVal(t.lot);
    if (isNaN(px) || isNaN(e) || !(l > 0)) return;
    var p = pp(t.pair);
    var pv = (t.pv > 0) ? +t.pv : p[1];
    var remPct = Math.max(0, 100 - pbook(t).pc) / 100;
    var pips = (isBuySide(t) ? px - e : e - px) / p[0];
    clPlEl.value = f2(pips * l * remPct * pv);
  }

  /* ===== Add Trade Live Quote Strip ===== */
  function renderPairLive() {
    var box = $('pair-live');
    var uEntry = $('use-live-entry');
    var uExit = $('use-live-exit');
    var raw = ($('pair') && $('pair').value || '').trim();
    var sym = canonPair(raw);
    var q = sym ? LQ[sym] : null;
    if (uEntry) uEntry.classList.toggle('hide', !q);
    if (uExit) uExit.classList.toggle('hide', !q);
    if (!box) return;
    if (!sym || !INST_META[sym]) {
      box.classList.add('hide');
      return;
    }
    box.classList.remove('hide');
    if (!q) {
      box.innerHTML = '<div class="lq-px"><span class="ltag man">Syncing</span><span>Fetching live quote for <b>' + esc(sym) + '</b>…</span></div>' +
        '<div class="lq-act"><button type="button" class="ch sm" data-chart="' + esc(sym) + '">Chart</button></div>';
      fetchLiveQuotes([sym]);
      return;
    }
    var chCls = q.changePct >= 0 ? 'g' : 'l';
    box.innerHTML =
      '<div class="lq-px">' +
      '<span class="ltag">Live</span>' +
      '<span>Bid <b>' + fmtPx(sym, q.bid) + '</b></span>' +
      '<span>Ask <b>' + fmtPx(sym, q.ask) + '</b></span>' +
      '<span style="color:var(--mu)">Spr ' + q.spreadPips + '</span>' +
      '<span class="' + chCls + '"><b>' + (q.changePct >= 0 ? '+' : '') + f2(q.changePct) + '%</b></span>' +
      '<span style="color:var(--mu);font-size:10.5px">' + esc(q.source) + '</span>' +
      '</div>' +
      '<div class="lq-act">' +
      '<button type="button" class="ch sm" id="lq-fill-entry">Fill Entry</button>' +
      '<button type="button" class="ch sm" data-pa-open="' + esc(sym) + '">🔔 Alert</button>' +
      '<button type="button" class="ch sm" data-chart="' + esc(sym) + '">View Chart</button>' +
      '</div>';
  }

  function fillEntryFromLive(forceSide) {
    var sym = canonPair($('pair').value);
    var q = LQ[sym];
    if (!q) return;
    var side = forceSide || $('side').value;
    var px = side === 'Buy' ? q.ask : q.bid;
    $('entry').value = fmtPx(sym, px);
    live();
  }

  function fillExitFromLive() {
    var sym = canonPair($('pair').value);
    var q = LQ[sym];
    if (!q) return;
    var side = $('side').value;
    var px = side === 'Buy' ? q.bid : q.ask;
    $('exit').value = fmtPx(sym, px);
    live();
    if (EST !== null) {
      $('pl').value = f2(EST);
    }
  }

  function openChartTrade(sym, side, pxOverride) {
    var c = canonPair(sym);
    var q = LQ[c];
    var px = pxOverride != null ? pxOverride : (q ? (side === 'Buy' ? q.ask : q.bid) : null);
    reset();
    $('stt').value = 'open';
    $('side').value = side;
    $('pair').value = c;
    setPv();
    if (px != null && isFinite(px)) {
      $('entry').value = fmtPx(c, px);
    }
    $('date').value = tdy();
    $('time').value = nowT();
    setSes();
    tab('add');
    sttUI();
    chips();
    live();
    renderPairLive();
    setTimeout(function () {
      var lEl = $('lot');
      if (lEl && !lEl.value) lEl.focus();
    }, 60);
  }

  /* ===== Live Markets & Interactive Candlestick Chart (#v-chart) ===== */
  function getWatchlistSymbols() {
    var list = WATCHLIST.slice();
    (S.open || []).forEach(function (t) {
      var c = canonPair(t.pair);
      if (INST_META[c] && list.indexOf(c) < 0) list.unshift(c);
    });
    if (CHART.sym && INST_META[CHART.sym] && list.indexOf(CHART.sym) < 0) {
      list.unshift(CHART.sym);
    }
    return list;
  }

  var TV_GLOBAL_MAP = {
    XAUUSD: 'OANDA:XAUUSD',
    XAGUSD: 'TVC:SILVER',
    US100: 'NASDAQ:NDX',
    US30: 'OANDA:US30USD',
    US500: 'SP:SPX',
    GER40: 'OANDA:DE30EUR',
    UK100: 'TVC:UKX',
    USOIL: 'FX:USOIL',
    UKOIL: 'FX:UKOIL',
    NATGAS: 'OANDA:NATGASUSD',
    BTCUSD: 'BITSTAMP:BTCUSD',
    ETHUSD: 'BITSTAMP:ETHUSD'
  };

  var PIP_SIZE_MAP = {
    XAUUSD: 0.1,
    XAGUSD: 0.01,
    US100: 1,
    US30: 1,
    US500: 1,
    GER40: 1,
    UK100: 1,
    USOIL: 0.01,
    UKOIL: 0.01,
    NATGAS: 0.01,
    BTCUSD: 1,
    ETHUSD: 0.1
  };

  var BINANCE_CHART_MAP = {
    BTCUSD: 'BTCUSDT',
    ETHUSD: 'ETHUSDT',
    XAUUSD: 'PAXGUSDT'
  };

  var KRAKEN_CHART_MAP = {
    EURUSD: 'EURUSD',
    GBPUSD: 'GBPUSD',
    USDJPY: 'USDJPY',
    AUDUSD: 'AUDUSD',
    USDCAD: 'USDCAD',
    USDCHF: 'USDCHF',
    EURGBP: 'EURGBP',
    EURJPY: 'EURJPY',
    GBPJPY: 'GBPJPY'
  };

  var TV_TF_EMBED = { '1m': '1', '5m': '5', '15m': '15', '1h': '60', '4h': '240', '1d': 'D' };
  var KRAKEN_TF_MAP = { '1m': 1, '5m': 5, '15m': 15, '1h': 60, '4h': 240, '1d': 1440 };
  var ER_CACHE = { ts: 0, rates: null };

  function pipSizeOf(sym) {
    if (PIP_SIZE_MAP[sym]) return PIP_SIZE_MAP[sym];
    return /JPY$/.test(sym) ? 0.01 : 0.0001;
  }

  function tvTickerOf(sym) {
    if (TV_GLOBAL_MAP[sym]) return TV_GLOBAL_MAP[sym];
    if (INST_META[sym] && INST_META[sym].cat === 'Forex') return 'OANDA:' + sym;
    return '';
  }

  function buildStaticQuote(sym, mid, bid, ask, changePct, high, low, source) {
    var m = Number(mid);
    if (!isFinite(m) || m <= 0) return null;
    var pip = pipSizeOf(sym);
    var b = Number(bid);
    var a = Number(ask);
    if (!isFinite(b) || !isFinite(a) || a < b || b <= 0) {
      var half = pip * ((INST_META[sym] && INST_META[sym].cat === 'Forex') ? 0.6 : 1.0);
      b = m - half;
      a = m + half;
    }
    var spreadPips = Math.max(0, Math.round(((a - b) / pip) * 10) / 10);
    return {
      symbol: sym,
      bid: b,
      ask: a,
      mid: (b + a) / 2,
      spreadPips: spreadPips,
      changePct: isFinite(Number(changePct)) ? Number(changePct) : 0,
      high: isFinite(Number(high)) ? Number(high) : m,
      low: isFinite(Number(low)) ? Number(low) : m,
      source: source || 'Live',
      ts: Date.now()
    };
  }

  function tvWidgetTheme() {
    return document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
  }

  function selectChartSymbol(sym, forceFetch) {
    var c = canonPair(sym);
    if (!INST_META[c]) return;
    var changed = CHART.sym !== c;
    CHART.sym = c;
    CHART.hoverIdx = null;
    CHART.embedSym = tvTickerOf(c);
    CHART.bars = [];
    if (changed || forceFetch) {
      fetchChartData(c, CHART.tf, !!forceFetch);
    } else {
      updateChartCardInPlace();
    }
  }

  async function fetchChartDataStatic(sym, tf) {
    var bnSym = BINANCE_CHART_MAP[sym];
    var krSym = KRAKEN_CHART_MAP[sym];
    try {
      if (bnSym) {
        var rBn = await fetch('https://api.binance.com/api/v3/klines?symbol=' + encodeURIComponent(bnSym) + '&interval=' + encodeURIComponent(tf) + '&limit=80');
        if (rBn.ok) {
          var rawBn = await rBn.json();
          if (Array.isArray(rawBn) && rawBn.length) {
            var bnBars = rawBn.map(function (row) {
              return {
                time: Number(row[0]),
                open: parseFloat(row[1]),
                high: parseFloat(row[2]),
                low: parseFloat(row[3]),
                close: parseFloat(row[4])
              };
            }).filter(function (b) { return isFinite(b.open) && isFinite(b.close); });

            // Align PAXGUSDT bars cleanly to live XAUUSD spot quote when available
            if (sym === 'XAUUSD' && LQ.XAUUSD && bnBars.length) {
              var spot = LQ.XAUUSD.mid;
              var lastC = bnBars[bnBars.length - 1].close;
              var ratio = lastC > 0 ? spot / lastC : 1;
              if (ratio > 0.94 && ratio < 1.06) {
                bnBars = bnBars.map(function (b) {
                  return {
                    time: b.time,
                    open: b.open * ratio,
                    high: b.high * ratio,
                    low: b.low * ratio,
                    close: b.close * ratio
                  };
                });
              }
            }
            if (bnBars.length && CHART.sym === sym && CHART.tf === tf) {
              CHART.bars = bnBars;
              CHART.embedSym = '';
              CHART.quote = LQ[sym] || CHART.quote;
              CHART.loading = false;
              CHART.err = '';
              return true;
            }
          }
        }
      }

      if (krSym) {
        var krIv = KRAKEN_TF_MAP[tf] || 15;
        var rKr = await fetch('https://api.kraken.com/0/public/OHLC?pair=' + encodeURIComponent(krSym) + '&interval=' + krIv);
        if (rKr.ok) {
          var dKr = await rKr.json();
          var resObj = dKr && dKr.result;
          var key = resObj ? Object.keys(resObj).filter(function (k) { return k !== 'last'; })[0] : '';
          var arrKr = key && Array.isArray(resObj[key]) ? resObj[key] : [];
          if (arrKr.length) {
            var krBars = arrKr.slice(-80).map(function (row) {
              return {
                time: Number(row[0]) * 1000,
                open: parseFloat(row[1]),
                high: parseFloat(row[2]),
                low: parseFloat(row[3]),
                close: parseFloat(row[4])
              };
            }).filter(function (b) { return isFinite(b.open) && isFinite(b.close); });
            if (krBars.length && LQ[sym]) {
              var lastB = krBars[krBars.length - 1];
              lastB.close = LQ[sym].mid;
              if (LQ[sym].mid > lastB.high) lastB.high = LQ[sym].mid;
              if (LQ[sym].mid < lastB.low) lastB.low = LQ[sym].mid;
            }
            if (krBars.length && CHART.sym === sym && CHART.tf === tf) {
              CHART.bars = krBars;
              CHART.embedSym = '';
              CHART.quote = LQ[sym] || CHART.quote;
              CHART.loading = false;
              CHART.err = '';
              return true;
            }
          }
        }
      }
    } catch (e) {}

    var tvSym = tvTickerOf(sym);
    if (CHART.sym === sym && CHART.tf === tf) {
      CHART.bars = [];
      CHART.embedSym = tvSym;
      CHART.quote = LQ[sym] || CHART.quote;
      CHART.loading = false;
      CHART.err = tvSym ? '' : 'No candle history available right now.';
    }
    return !!tvSym;
  }

  async function fetchChartData(sym, tf, forceReload) {
    var tvSym = tvTickerOf(sym);
    CHART.bars = [];
    CHART.embedSym = tvSym;
    CHART.quote = LQ[sym] || CHART.quote;
    CHART.loading = false;
    CHART.err = tvSym ? '' : 'No TradingView chart available for ' + sym + '.';

    if (ACTIVE_TAB === 'chart') {
      if ($('ch-cwrap')) updateChartCardInPlace(!!forceReload);
      else renderChartView();
    }
    if (!LQ[sym]) {
      fetchLiveQuotes([sym]);
    }
  }

  function formatCandleTime(ms, tf) {
    try {
      var opts = { timeZone: 'Asia/Karachi', hourCycle: 'h23', month: 'short', day: 'numeric' };
      if (tf !== '1d') {
        opts.hour = '2-digit';
        opts.minute = '2-digit';
      }
      return new Intl.DateTimeFormat('en-GB', opts).format(new Date(ms));
    } catch (e) {
      return '';
    }
  }

  function buildTvEmbedHtml(sym, tvSym) {
    var tfCode = TV_TF_EMBED[CHART.tf] || '15';
    var theme = tvWidgetTheme();
    var tvKey = sym + ':' + CHART.tf + ':' + theme;
    var bg = theme === 'light' ? 'ffffff' : '0f1318';
    var src = 'https://s.tradingview.com/widgetembed/?symbol=' + encodeURIComponent(tvSym) +
      '&interval=' + encodeURIComponent(tfCode) +
      '&hidesidetoolbar=1&symboledit=0&saveimage=0&toolbarbg=' + bg +
      '&theme=' + theme + '&style=1&timezone=Asia%2FKarachi&locale=en';
    return '<iframe data-tv-key="' + esc(tvKey) + '" src="' + esc(src) + '" ' +
      'style="width:100%;height:390px;border:0;border-radius:12px;display:block;background:var(--card)" ' +
      'loading="eager" allowtransparency="true"></iframe>';
  }

  function buildCandleSvg(sym, bars, q) {
    var tvSym = CHART.embedSym || tvTickerOf(sym);
    if (tvSym) {
      return buildTvEmbedHtml(sym, tvSym);
    }
    if (!bars || !bars.length) {
      return '<div class="n" style="padding:40px 12px;text-align:center">' +
        esc(CHART.loading ? 'Loading live candles for ' + sym + '…' : (CHART.err || 'Select a market to view candles.')) +
        '</div>';
    }
    var W = 640, H = 310, PL = 10, PR = 72, PT = 14, PB = 26;
    var CW = W - PL - PR;
    var CH = H - PT - PB;
    var openTrades = (S.open || []).filter(function (t) { return canonPair(t.pair) === sym; });

    var mn = Infinity, mx = -Infinity;
    bars.forEach(function (b) {
      if (b.low < mn) mn = b.low;
      if (b.high > mx) mx = b.high;
    });
    if (q && isFinite(q.mid)) {
      if (q.mid < mn) mn = q.mid;
      if (q.mid > mx) mx = q.mid;
    }
    openTrades.forEach(function (t) {
      ['entry', 'sl', 'tp1', 'tp2', 'tp'].forEach(function (k) {
        var v = parseFloat(t[k]);
        if (isFinite(v) && Math.abs(v - (mx + mn) / 2) / ((mx + mn) / 2 || 1) < 0.08) {
          if (v < mn) mn = v;
          if (v > mx) mx = v;
        }
      });
    });

    if (!isFinite(mn) || !isFinite(mx)) return '';
    if (mx === mn) { mx += 1; mn -= 1; }
    var pad = (mx - mn) * 0.08;
    mn -= pad;
    mx += pad;
    var rg = mx - mn || 1;
    var Y = function (v) { return PT + (mx - v) / rg * CH; };
    var step = CW / bars.length;
    var bw = Math.max(2, Math.min(10, step * 0.66));
    var dec = pxDec(sym);

    var svg = '<svg id="c-svg" class="csvg" viewBox="0 0 ' + W + ' ' + H + '">';
    // Grid lines & right axis prices
    for (var gi = 0; gi <= 4; gi++) {
      var gv = mn + (rg * gi) / 4;
      var gy = Y(gv);
      svg += '<line x1="' + PL + '" x2="' + (W - PR) + '" y1="' + gy.toFixed(1) + '" y2="' + gy.toFixed(1) + '" stroke="var(--bd)" stroke-dasharray="3 3"/>';
      svg += '<text x="' + (W - PR + 6) + '" y="' + (gy + 3.5).toFixed(1) + '" font-size="10" fill="var(--mu)" font-family="ui-monospace,monospace">' + gv.toFixed(dec) + '</text>';
    }

    // Time ticks along bottom
    var tStep = Math.max(1, Math.floor(bars.length / 5));
    for (var ti = 0; ti < bars.length; ti += tStep) {
      var tx = PL + (ti + 0.5) * step;
      svg += '<text x="' + tx.toFixed(1) + '" y="' + (H - 6) + '" font-size="9.5" text-anchor="middle" fill="var(--mu)">' + esc(formatCandleTime(bars[ti].time, CHART.tf)) + '</text>';
    }

    // Open trade Entry/SL/TP overlays
    openTrades.forEach(function (t) {
      var lvls = [
        { k: 'entry', lbl: t.side.toUpperCase() + ' @ ' + t.entry, col: '#2a7fff' },
        { k: 'sl', lbl: 'SL ' + t.sl, col: 'var(--r)' },
        { k: 'tp1', lbl: 'TP1 ' + t.tp1, col: 'var(--g)' },
        { k: 'tp2', lbl: 'TP2 ' + t.tp2, col: 'var(--g)' },
        { k: 'tp', lbl: 'TP ' + t.tp, col: 'var(--g)' }
      ];
      lvls.forEach(function (lv) {
        var v = parseFloat(t[lv.k]);
        if (!isFinite(v) || v < mn || v > mx) return;
        var ly = Y(v);
        svg += '<line x1="' + PL + '" x2="' + (W - PR) + '" y1="' + ly.toFixed(1) + '" y2="' + ly.toFixed(1) + '" stroke="' + lv.col + '" stroke-width="1.2" stroke-dasharray="4 3" opacity=".88"/>';
        svg += '<rect x="' + (PL + 4) + '" y="' + (ly - 13).toFixed(1) + '" width="' + (lv.lbl.length * 6.2 + 10) + '" height="14" rx="4" fill="var(--card)" stroke="' + lv.col + '" stroke-width=".8"/>';
        svg += '<text x="' + (PL + 9) + '" y="' + (ly - 3).toFixed(1) + '" font-size="9" font-weight="600" fill="' + lv.col + '">' + esc(lv.lbl) + '</text>';
      });
    });

    // Candlesticks
    bars.forEach(function (b, idx) {
      var cx = PL + (idx + 0.5) * step;
      var up = b.close >= b.open;
      var col = up ? 'var(--g)' : 'var(--r)';
      var yH = Y(b.high);
      var yL = Y(b.low);
      var yO = Y(b.open);
      var yC = Y(b.close);
      var bodyTop = Math.min(yO, yC);
      var bodyH = Math.max(1.5, Math.abs(yO - yC));
      svg += '<line x1="' + cx.toFixed(1) + '" x2="' + cx.toFixed(1) + '" y1="' + yH.toFixed(1) + '" y2="' + yL.toFixed(1) + '" stroke="' + col + '" stroke-width="1.2"/>';
      svg += '<rect x="' + (cx - bw / 2).toFixed(1) + '" y="' + bodyTop.toFixed(1) + '" width="' + bw.toFixed(1) + '" height="' + bodyH.toFixed(1) + '" rx="1" fill="' + col + '"/>';
    });

    // Live price dashed line + axis tag
    var liveV = q ? q.mid : bars[bars.length - 1].close;
    if (isFinite(liveV)) {
      var lyLive = Math.max(PT, Math.min(PT + CH, Y(liveV)));
      var tagCol = q && q.changePct < 0 ? 'var(--r)' : 'var(--ac)';
      svg += '<line x1="' + PL + '" x2="' + (W - PR) + '" y1="' + lyLive.toFixed(1) + '" y2="' + lyLive.toFixed(1) + '" stroke="' + tagCol + '" stroke-width="1.2" stroke-dasharray="2 2"/>';
      svg += '<rect x="' + (W - PR + 2) + '" y="' + (lyLive - 9).toFixed(1) + '" width="' + (PR - 4) + '" height="18" rx="4" fill="' + tagCol + '"/>';
      svg += '<text x="' + (W - PR + 6) + '" y="' + (lyLive + 3.5).toFixed(1) + '" font-size="10" font-weight="700" fill="#03140d" font-family="ui-monospace,monospace">' + liveV.toFixed(dec) + '</text>';
    }

    // Crosshair lines (updated smoothly on hover)
    var hIdx = CHART.hoverIdx != null && bars[CHART.hoverIdx] ? CHART.hoverIdx : bars.length - 1;
    var hb = bars[hIdx];
    var hx = PL + (hIdx + 0.5) * step;
    var hy = Y(hb.close);
    svg += '<line id="ch-vx" x1="' + hx.toFixed(1) + '" x2="' + hx.toFixed(1) + '" y1="' + PT + '" y2="' + (H - PB) + '" stroke="var(--bd2)" stroke-dasharray="3 3" opacity="' + (CHART.hoverIdx == null ? '0' : '.85') + '"/>';
    svg += '<line id="ch-hy" x1="' + PL + '" x2="' + (W - PR) + '" y1="' + hy.toFixed(1) + '" y2="' + hy.toFixed(1) + '" stroke="var(--bd2)" stroke-dasharray="3 3" opacity="' + (CHART.hoverIdx == null ? '0' : '.85') + '"/>';
    svg += '<rect id="ch-hit" x="' + PL + '" y="' + PT + '" width="' + CW + '" height="' + CH + '" fill="transparent"/>';
    svg += '</svg>';
    return svg;
  }

  function ohlcSummaryHtml(sym, bar) {
    if (bar) {
      var up = bar.close >= bar.open;
      return '<span style="color:var(--mu)">' + esc(formatCandleTime(bar.time, CHART.tf)) + '</span> · ' +
        'O <b>' + fmtPx(sym, bar.open) + '</b> · ' +
        'H <b>' + fmtPx(sym, bar.high) + '</b> · ' +
        'L <b>' + fmtPx(sym, bar.low) + '</b> · ' +
        'C <b class="' + (up ? 'g' : 'l') + '">' + fmtPx(sym, bar.close) + '</b>';
    }
    if (CHART.embedSym) {
      var openOnSym = (S.open || []).filter(function (t) { return canonPair(t.pair) === sym; });
      if (openOnSym.length) {
        return openOnSym.map(function (t) {
          return '<span class="pill ' + (isBuySide(t) ? 'pb' : 'ps') + '">' + esc(t.side) + ' @ ' + esc(t.entry || '-') +
            (t.sl ? ' · SL ' + esc(t.sl) : '') +
            (t.tp1 || t.tp ? ' · TP ' + esc(t.tp1 || t.tp) : '') + '</span>';
        }).join(' ');
      }
      return '<span style="color:var(--mu)">TradingView live chart · ' + esc(CHART.embedSym) + '</span>';
    }
    return '';
  }

  function getFilteredMarketRows() {
    var openMap = {};
    (S.open || []).forEach(function (t) { openMap[canonPair(t.pair)] = 1; });
    var qFilter = MKT_Q.toUpperCase().replace(/[^A-Z0-9]/g, '');
    return ALL_SYMBOLS.filter(function (s) {
      var m = INST_META[s];
      if (MKT_CAT === 'open' && !openMap[s]) return false;
      if (MKT_CAT !== 'all' && MKT_CAT !== 'open' && m.cat !== MKT_CAT) return false;
      if (qFilter && s.indexOf(qFilter) < 0 && m.name.toUpperCase().replace(/[^A-Z0-9]/g, '').indexOf(qFilter) < 0) return false;
      return true;
    });
  }

  function chartHeaderHtml(sym, meta, q, openOnSym, openFlOnSym) {
    return '<b style="font-size:18px">' + esc(sym) + '</b><span class="pill">' + esc(meta.name) + '</span>' +
      (q ? '<span class="ltag">' + esc(q.source) + '</span>' : '') +
      (openOnSym.length ? '<span class="pill ' + (openFlOnSym >= 0 ? 'pg' : 'pr') + '">' + openOnSym.length + ' open · ' + sgn(openFlOnSym) + '</span>' : '');
  }

  function chartPxHtml(sym, q, activeBar) {
    return '<span class="bigp">' + (q ? fmtPx(sym, q.mid) : (activeBar ? fmtPx(sym, activeBar.close) : '—')) + '</span>' +
      (q ? '<span class="' + (q.changePct >= 0 ? 'g' : 'l') + '" style="font-weight:600">' + (q.changePct >= 0 ? '▲ +' : '▼ ') + f2(q.changePct) + '%</span>' : '') +
      (q ? '<span class="n" style="margin:0">Bid <b>' + fmtPx(sym, q.bid) + '</b> · Ask <b>' + fmtPx(sym, q.ask) + '</b> · Spr <b>' + q.spreadPips + '</b></span>' : '') +
      (q && q.high != null && q.low != null ? '<span class="n" style="margin:0">H ' + fmtPx(sym, q.high) + ' · L ' + fmtPx(sym, q.low) + '</span>' : '');
  }

  function chartExecHtml(sym, q) {
    return '<button type="button" class="warn" data-ctrade="' + esc(sym) + ':Sell">▼ Sell @ ' + (q ? fmtPx(sym, q.bid) : 'Bid') + '</button>' +
      '<button type="button" data-ctrade="' + esc(sym) + ':Buy">▲ Buy @ ' + (q ? fmtPx(sym, q.ask) : 'Ask') + '</button>';
  }

  function marketTableHtml(rows) {
    return '<table><tr><th>Symbol</th><th>Bid</th><th>Ask</th><th>Spr</th><th>24h</th><th>Trade</th></tr>' +
      rows.slice(0, 40).map(function (s) {
        var mq = LQ[s];
        var ch = mq ? mq.changePct : null;
        return '<tr data-mq-row="' + esc(s) + '">' +
          '<td><button type="button" class="lk-btn" data-chart="' + esc(s) + '" style="font-size:12.5px;color:var(--tx);font-weight:700">' + esc(s) + '</button><div class="n" style="margin:0;font-size:10px">' + esc(INST_META[s].name) + '</div></td>' +
          '<td data-mq-b="' + esc(s) + '" style="font-variant-numeric:tabular-nums">' + (mq ? fmtPx(s, mq.bid) : '—') + '</td>' +
          '<td data-mq-a="' + esc(s) + '" style="font-variant-numeric:tabular-nums">' + (mq ? fmtPx(s, mq.ask) : '—') + '</td>' +
          '<td data-mq-s="' + esc(s) + '">' + (mq ? mq.spreadPips : '—') + '</td>' +
          '<td data-mq-c="' + esc(s) + '" class="' + (ch == null ? '' : (ch >= 0 ? 'g' : 'l')) + '" style="font-weight:600">' + (ch == null ? '—' : ((ch >= 0 ? '+' : '') + f2(ch) + '%')) + '</td>' +
          '<td><div style="display:flex;gap:4px;justify-content:flex-end">' +
          '<button type="button" class="ch sm" data-ctrade="' + esc(s) + ':Buy" style="color:var(--g)">B</button>' +
          '<button type="button" class="ch sm" data-ctrade="' + esc(s) + ':Sell" style="color:var(--r)">S</button>' +
          '</div></td>' +
          '</tr>';
      }).join('') +
      '</table>';
  }

  function chartAlertsHtml(sym) {
    var all = getPriceAlerts();
    var activeAll = all.filter(function (a) { return a.active; });
    var onSym = activeAll.filter(function (a) { return a.sym === sym; });
    if (!onSym.length && !activeAll.length) return '';
    return onSym.map(function (a) {
      return '<span class="ch sm on" style="display:inline-flex;align-items:center;gap:6px">' +
        '<button type="button" class="lk-btn" data-pa-open="' + esc(sym) + '" style="color:inherit;font-size:inherit">' +
        '🔔 ' + (a.cond === 'above' ? '▲' : '▼') + ' ' + esc(a.targetStr) + (a.note ? ' · ' + esc(a.note) : '') +
        '</button>' +
        '<button type="button" class="lk-btn" data-padel-inline="' + a.id + '" style="color:var(--act);font-size:12px;line-height:1" aria-label="Delete alert">✕</button>' +
        '</span>';
    }).join('') +
      '<button type="button" class="ch sm" data-pa-open="' + esc(sym) + '">🔔 Manage (' + activeAll.length + ')</button>';
  }

  function updatePaModalLive() {
    var symEl = $('pa_sym');
    var qEl = $('pa_qline');
    if (!symEl || !qEl) return;
    var sym = canonPair(symEl.value);
    var q = LQ[sym];
    if (q) {
      qEl.innerHTML = '<span class="ltag">Live</span> Bid <b>' + fmtPx(sym, q.bid) + '</b> · Ask <b>' + fmtPx(sym, q.ask) + '</b> · Mid <b>' + fmtPx(sym, q.mid) + '</b>';
    } else {
      qEl.textContent = 'Syncing live quote for ' + sym + '…';
    }
    var hintEl = $('pa_hint');
    var pxEl = $('pa_px');
    if (!hintEl || !pxEl) return;
    var val = numVal(pxEl.value);
    if (!isFinite(val) || val <= 0) {
      hintEl.textContent = q ? 'Enter a price above or below ' + fmtPx(sym, q.mid) + '.' : 'Enter your target price level.';
      return;
    }
    var resolved = PA_COND === 'auto' ? (q && val < q.mid ? 'below' : 'above') : PA_COND;
    var diff = q ? Math.abs(val - q.mid) : NaN;
    var pips = isFinite(diff) ? Math.round((diff / pipSizeOf(sym)) * 10) / 10 : NaN;
    hintEl.innerHTML = 'Triggers when <b>' + esc(sym) + '</b> goes <b>' + (resolved === 'above' ? '▲ Above >=' : '▼ Below <=') + ' ' + esc(fmtPx(sym, val)) + '</b>' +
      (isFinite(pips) ? ' (' + pips + ' pips away)' : '') + '.';
  }

  function renderPriceAlertModalList() {
    var box = $('pa_list');
    if (!box) return;
    var alerts = getPriceAlerts().slice().sort(function (a, b) {
      if (a.active !== b.active) return a.active ? -1 : 1;
      return (b.triggeredAt || b.createdAt || 0) - (a.triggeredAt || a.createdAt || 0);
    });
    if (!alerts.length) {
      box.innerHTML = '<div class="n">No price alerts saved yet. Set a target above and you will hear a chime + notification when price crosses it.</div>';
      return;
    }
    box.innerHTML = alerts.map(function (a) {
      var q = LQ[a.sym];
      var sub = '';
      if (a.active) {
        if (q && isFinite(q.mid)) {
          var pips = Math.round((Math.abs(a.target - q.mid) / pipSizeOf(a.sym)) * 10) / 10;
          sub = 'Live ' + fmtPx(a.sym, q.mid) + ' · ' + pips + ' away';
        } else {
          sub = 'Watching live feed…';
        }
      } else {
        sub = 'Hit @ ' + (a.triggeredPx || a.targetStr);
      }
      return '<div class="pa-row">' +
        '<div style="min-width:0">' +
        '<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">' +
        '<b>' + esc(a.sym) + '</b>' +
        '<span class="pill ' + (a.cond === 'above' ? 'pg' : 'pr') + '">' + (a.cond === 'above' ? '▲ >= ' : '▼ <= ') + esc(a.targetStr) + '</span>' +
        '<span class="pill ' + (a.active ? '' : 'am') + '">' + (a.active ? 'Active' : 'Triggered') + '</span>' +
        '</div>' +
        '<div class="n" style="margin:3px 0 0">' + esc(sub) + (a.note ? ' · <b>' + esc(a.note) + '</b>' : '') + '</div>' +
        '</div>' +
        '<div style="display:flex;align-items:center;gap:5px;flex:none">' +
        (!a.active ? '<button type="button" class="ch sm" data-parearm="' + a.id + '">Re-arm</button>' : '') +
        '<button type="button" class="ch sm" data-pachart="' + esc(a.sym) + '">Chart</button>' +
        '<button type="button" class="ch sm" data-padel="' + a.id + '" style="color:var(--r)">✕</button>' +
        '</div></div>';
    }).join('');
  }

  function openPriceAlertModal(prefSym) {
    var sym = canonPair(prefSym || CHART.sym || 'XAUUSD');
    if (!INST_META[sym]) sym = CHART.sym || 'XAUUSD';
    PA_COND = 'auto';
    var opts = ALL_SYMBOLS.map(function (s) {
      return '<option value="' + esc(s) + '"' + (s === sym ? ' selected' : '') + '>' + esc(s) + ' · ' + esc(INST_META[s].name) + '</option>';
    }).join('');
    modal(
      '<h2>🔔 Custom price alerts</h2>' +
      '<label>Instrument</label>' +
      '<select id="pa_sym">' + opts + '</select>' +
      '<div id="pa_qline" class="n" style="margin:7px 0"></div>' +
      '<label>Condition</label>' +
      '<div class="chs" style="margin-bottom:8px">' +
      '<button type="button" class="ch sm on" data-pacond="auto">Auto (vs live)</button>' +
      '<button type="button" class="ch sm" data-pacond="above">▲ Above >=</button>' +
      '<button type="button" class="ch sm" data-pacond="below">▼ Below <=</button>' +
      '</div>' +
      '<div class="grid">' +
      '<div><label>Target price</label><input id="pa_px" type="number" step="any" inputmode="decimal" placeholder="Enter level…"></div>' +
      '<div><label>Note (optional)</label><input id="pa_note" placeholder="e.g. OB Entry, Sweep"></div>' +
      '</div>' +
      '<div id="pa_hint" class="n" style="margin-top:6px"></div>' +
      '<div id="pa_msg" class="msg l"></div>' +
      '<div class="row"><button type="button" id="pa_save" style="flex:1">Set price alert</button><button type="button" class="alt" id="m_sc">Close</button></div>' +
      '<div class="sec" style="margin-top:14px">Saved alerts</div>' +
      '<div id="pa_list" class="pa-list"></div>'
    );
    updatePaModalLive();
    renderPriceAlertModalList();
    if (!LQ[sym]) fetchLiveQuotes([sym]);
    setTimeout(function () {
      if ($('pa_px')) $('pa_px').focus();
    }, 40);
  }

  function savePriceAlertFromModal() {
    var symEl = $('pa_sym');
    var pxEl = $('pa_px');
    var noteEl = $('pa_note');
    var msgEl = $('pa_msg');
    if (!symEl || !pxEl) return;
    var sym = canonPair(symEl.value);
    var target = numVal(pxEl.value);
    if (!INST_META[sym]) {
      if (msgEl) { msgEl.className = 'msg l'; msgEl.textContent = 'Select a valid market symbol.'; }
      return;
    }
    if (!isFinite(target) || target <= 0) {
      if (msgEl) { msgEl.className = 'msg l'; msgEl.textContent = 'Enter a valid target price.'; }
      return;
    }
    var q = LQ[sym];
    if (PA_COND === 'auto' && q && Math.abs(target - q.mid) < pipSizeOf(sym) * 0.05) {
      if (msgEl) { msgEl.className = 'msg l'; msgEl.textContent = 'Enter a price clearly above or below current market (' + fmtPx(sym, q.mid) + ').'; }
      return;
    }
    var cond = PA_COND === 'auto' ? (q && target < q.mid ? 'below' : 'above') : PA_COND;
    var alerts = getPriceAlerts().slice();
    alerts.unshift({
      id: Date.now() + (PA_SEQ++),
      sym: sym,
      cond: cond,
      target: target,
      targetStr: fmtPx(sym, target),
      note: (noteEl && noteEl.value || '').trim().slice(0, 60),
      active: true,
      createdAt: Date.now(),
      triggeredAt: null,
      triggeredPx: ''
    });
    savePriceAlerts(alerts, true);

    ensureAudioCtx();
    if (!HIT_SOUND_ON) {
      HIT_SOUND_ON = true;
      try { localStorage.setItem('fxj_snd', '1'); } catch (e) {}
    }
    try {
      if (window.Notification && Notification.permission === 'default') Notification.requestPermission();
    } catch (e) {}

    pxEl.value = '';
    if (noteEl) noteEl.value = '';
    if (msgEl) {
      msgEl.className = 'msg g';
      msgEl.textContent = 'Alert set: ' + sym + ' ' + (cond === 'above' ? 'above ' : 'below ') + fmtPx(sym, target) + '.';
    }
    updatePaModalLive();
    renderPriceAlertModalList();
    if (ACTIVE_TAB === 'chart' && $('ch-alerts')) updateChartCardInPlace(false);
    if (ACTIVE_TAB === 'dash') oCard();
    fetchLiveQuotes([sym]);
  }

  function setHtmlIfChanged(el, html) {
    if (!el || el._lastHtml === html) return;
    el._lastHtml = html;
    el.innerHTML = html;
  }

  function updateChartCardInPlace(forceReload) {
    var sym = CHART.sym;
    var meta = INST_META[sym] || { name: sym, cat: 'Market' };
    var q = LQ[sym] || CHART.quote;
    var bars = CHART.bars;
    var activeBar = bars.length ? bars[CHART.hoverIdx != null && bars[CHART.hoverIdx] ? CHART.hoverIdx : bars.length - 1] : null;
    var openOnSym = (S.open || []).filter(function (t) { return canonPair(t.pair) === sym; });
    var openFlOnSym = openOnSym.reduce(function (acc, t) { var f = floatOf(t); return acc + (f || 0); }, 0);

    var wlStrip = $('ch-wl');
    if (wlStrip) {
      Array.prototype.forEach.call(wlStrip.querySelectorAll('.wl-item'), function (btn) {
        btn.classList.toggle('on', btn.dataset.chart === sym);
      });
    }
    Array.prototype.forEach.call(document.querySelectorAll('[data-ctf]'), function (btn) {
      btn.classList.toggle('on', btn.dataset.ctf === CHART.tf);
    });
    setHtmlIfChanged($('ch-head'), chartHeaderHtml(sym, meta, q, openOnSym, openFlOnSym));
    setHtmlIfChanged($('ch-px'), chartPxHtml(sym, q, activeBar));
    if (CHART.hoverIdx == null) setHtmlIfChanged($('ch-ohlc'), ohlcSummaryHtml(sym, activeBar));
    var wrap = $('ch-cwrap');
    if (wrap) {
      var wantKey = sym + ':' + CHART.tf + ':' + tvWidgetTheme();
      var existingTv = wrap.querySelector('iframe[data-tv-key]');
      if (!forceReload && existingTv && existingTv.getAttribute('data-tv-key') === wantKey) {
        // Keep TradingView interactive iframe intact without reloading
      } else {
        wrap.innerHTML = buildCandleSvg(sym, bars, q);
      }
    }
    var paBtn = $('ch-pa-btn');
    if (paBtn) {
      var symPaCnt = getPriceAlerts().filter(function (a) { return a.active && a.sym === sym; }).length;
      paBtn.textContent = symPaCnt ? '🔔 Alert (' + symPaCnt + ')' : '🔔 Alert';
      paBtn.classList.toggle('on', symPaCnt > 0);
    }
    var alBox = $('ch-alerts');
    if (alBox) {
      var alHtml = chartAlertsHtml(sym);
      alBox.classList.toggle('hide', !alHtml);
      setHtmlIfChanged(alBox, alHtml);
    }
    setHtmlIfChanged($('ch-exec'), chartExecHtml(sym, q));
  }

  function updateMarketTableRowsInPlace() {
    var rows = getFilteredMarketRows();
    if ($('mkt-cnt')) $('mkt-cnt').textContent = rows.length + ' instruments';
    Array.prototype.forEach.call(document.querySelectorAll('[data-mcat]'), function (btn) {
      btn.classList.toggle('on', btn.dataset.mcat === MKT_CAT);
    });
    if ($('ch-tbl')) $('ch-tbl').innerHTML = marketTableHtml(rows);
  }

  function openRunningChartHtml() {
    var o = S.open || [];
    if (!o.length) return '';
    var flSum = openFloatSum();
    return '<div class="mh" style="margin-bottom:6px"><h2 style="margin:0;font-size:13px">Running trades live P/L</h2>' +
      '<span class="pill ' + (flSum === null ? '' : (flSum >= 0 ? 'pg' : 'pr')) + '">' + (flSum === null ? 'Syncing…' : sgn(flSum)) + '</span></div>' +
      '<div class="chs">' + o.map(function (t) {
        var f = floatOf(t);
        var cSym = canonPair(t.pair);
        return '<button type="button" class="ch sm" data-chart="' + esc(cSym) + '">' +
          esc(t.pair) + (isBuySide(t) ? ' ▲' : ' ▼') + ' ' +
          '<b class="' + (f === null ? '' : cls(f)) + '">' + (f === null ? '…' : sgn(f)) + '</b></button>';
      }).join('') + '</div>';
  }

  function updateChartLiveInPlace() {
    var root = $('v-chart');
    if (!root || !$('ch-cwrap')) {
      renderChartView();
      return;
    }

    // 1. Update Watchlist strip prices in place (only touch changed DOM text)
    var wlStrip = $('ch-wl');
    if (wlStrip) {
      Array.prototype.forEach.call(wlStrip.querySelectorAll('.wl-item'), function (btn) {
        var sym = btn.dataset.chart;
        var q = LQ[sym];
        btn.classList.toggle('on', sym === CHART.sym);
        var pEl = btn.querySelector('.wl-p');
        var cEl = btn.querySelector('small');
        var nextP = q ? fmtPx(sym, q.mid) : '—';
        if (pEl && pEl.textContent !== nextP) pEl.textContent = nextP;
        if (cEl && q) {
          var nextCls = q.changePct >= 0 ? 'g' : 'l';
          var nextC = (q.changePct >= 0 ? '+' : '') + f2(q.changePct) + '%';
          if (cEl.className !== nextCls) cEl.className = nextCls;
          if (cEl.textContent !== nextC) cEl.textContent = nextC;
        }
      });
    }

    // 1b. Update Running trades P/L strip in place
    var chOpen = $('ch-open');
    if ((S.open || []).length > 0) {
      if (chOpen) {
        chOpen.classList.remove('hide');
        setHtmlIfChanged(chOpen, openRunningChartHtml());
      } else {
        renderChartView();
        return;
      }
    } else if (chOpen) {
      chOpen.classList.add('hide');
    }

    // 2. Update active Chart header, price bar, OHLC & Buy/Sell buttons in place
    updateChartCardInPlace(false);

    // 3. Update Market Quotes table cells in place only when changed
    var tbl = $('ch-tbl');
    if (tbl) {
      Array.prototype.forEach.call(tbl.querySelectorAll('tr[data-mq-row]'), function (tr) {
        var s = tr.getAttribute('data-mq-row');
        var mq = LQ[s];
        if (!mq) return;
        var bEl = tr.querySelector('[data-mq-b]');
        var aEl = tr.querySelector('[data-mq-a]');
        var sEl = tr.querySelector('[data-mq-s]');
        var cEl = tr.querySelector('[data-mq-c]');
        var bTxt = fmtPx(s, mq.bid);
        var aTxt = fmtPx(s, mq.ask);
        var sTxt = String(mq.spreadPips);
        var cCls = mq.changePct >= 0 ? 'g' : 'l';
        var cTxt = (mq.changePct >= 0 ? '+' : '') + f2(mq.changePct) + '%';
        if (bEl && bEl.textContent !== bTxt) bEl.textContent = bTxt;
        if (aEl && aEl.textContent !== aTxt) aEl.textContent = aTxt;
        if (sEl && sEl.textContent !== sTxt) sEl.textContent = sTxt;
        if (cEl) {
          if (cEl.className !== cCls) cEl.className = cCls;
          if (cEl.textContent !== cTxt) cEl.textContent = cTxt;
        }
      });
    }
  }

  function renderChartView() {
    var root = $('v-chart');
    if (!root) return;

    // 1. Watchlist strip
    var wl = getWatchlistSymbols();
    var wlHtml = '<div class="wl-strip" id="ch-wl">' + wl.map(function (sym) {
      var q = LQ[sym];
      var on = sym === CHART.sym;
      var ch = q ? q.changePct : null;
      return '<button type="button" class="wl-item' + (on ? ' on' : '') + '" data-chart="' + esc(sym) + '">' +
        '<b>' + esc(sym) + '</b>' +
        '<span class="wl-p">' + (q ? fmtPx(sym, q.mid) : '—') + '</span>' +
        '<small class="' + (ch == null ? '' : (ch >= 0 ? 'g' : 'l')) + '">' + (ch == null ? (INST_META[sym] ? INST_META[sym].cat : '') : ((ch >= 0 ? '+' : '') + f2(ch) + '%')) + '</small>' +
        '</button>';
    }).join('') + '</div>';

    // 2. Active Candlestick Chart Card
    var sym = CHART.sym;
    var meta = INST_META[sym] || { name: sym, cat: 'Market' };
    var q = LQ[sym] || CHART.quote;
    var bars = CHART.bars;
    var activeBar = bars.length ? bars[CHART.hoverIdx != null && bars[CHART.hoverIdx] ? CHART.hoverIdx : bars.length - 1] : null;
    var openOnSym = (S.open || []).filter(function (t) { return canonPair(t.pair) === sym; });
    var openFlOnSym = openOnSym.reduce(function (acc, t) { var f = floatOf(t); return acc + (f || 0); }, 0);

    var tfs = ['1m', '5m', '15m', '1h', '4h', '1d'];
    var symPaCnt = getPriceAlerts().filter(function (a) { return a.active && a.sym === sym; }).length;
    var chAlHtml = chartAlertsHtml(sym);
    var chartCard = '<div class="card">' +
      '<div class="c-bar">' +
      '<div><div id="ch-head" style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">' + chartHeaderHtml(sym, meta, q, openOnSym, openFlOnSym) + '</div></div>' +
      '<div class="chs">' + tfs.map(function (tf) {
        return '<button type="button" class="ch sm' + (CHART.tf === tf ? ' on' : '') + '" data-ctf="' + tf + '">' + tf.toUpperCase() + '</button>';
      }).join('') +
      '<button type="button" class="ch sm' + (symPaCnt ? ' on' : '') + '" id="ch-pa-btn" data-pa-open="CHART">' + (symPaCnt ? '🔔 Alert (' + symPaCnt + ')' : '🔔 Alert') + '</button>' +
      '<button type="button" class="ch sm" id="c-ref" title="Refresh chart">↻</button></div>' +
      '</div>' +
      '<div id="ch-px" class="c-px">' + chartPxHtml(sym, q, activeBar) + '</div>' +
      '<div id="ch-ohlc" class="n" style="min-height:18px;font-variant-numeric:tabular-nums">' + ohlcSummaryHtml(sym, activeBar) + '</div>' +
      '<div class="cwrap" id="ch-cwrap">' + buildCandleSvg(sym, bars, q) + '</div>' +
      '<div id="ch-alerts" class="chs' + (chAlHtml ? '' : ' hide') + '" style="margin-top:8px">' + chAlHtml + '</div>' +
      '<div class="c-exec" id="ch-exec">' + chartExecHtml(sym, q) + '</div>' +
      '<div class="n" style="margin-top:7px">Tap Buy or Sell to open the trade ticket pre-filled with the live market price.</div>' +
      '</div>';

    // 3. All Markets Table Card
    var cats = [
      ['all', 'All'],
      ['open', 'Open'],
      ['Metals', 'Metals'],
      ['Forex', 'Forex'],
      ['Indices', 'Indices'],
      ['Energy', 'Energy'],
      ['Crypto', 'Crypto']
    ];
    var rows = getFilteredMarketRows();

    var tableHtml = '<div class="card">' +
      '<div class="mh" style="margin-bottom:8px"><h2 style="margin:0">Live market quotes</h2><span id="mkt-cnt" class="n" style="margin:0">' + rows.length + ' instruments</span></div>' +
      '<div class="chs" style="margin-bottom:8px">' + cats.map(function (c) {
        return '<button type="button" class="ch sm' + (MKT_CAT === c[0] ? ' on' : '') + '" data-mcat="' + c[0] + '">' + c[1] + '</button>';
      }).join('') + '</div>' +
      '<input id="mkt-q" placeholder="Filter pairs: XAU, NAS100, EUR…" value="' + esc(MKT_Q) + '" style="margin-bottom:8px">' +
      '<div class="wrap" id="ch-tbl">' + marketTableHtml(rows) + '</div></div>';

    var openBarHtml = (S.open || []).length
      ? '<div class="card" id="ch-open" style="margin-bottom:10px">' + openRunningChartHtml() + '</div>'
      : '';

    root.innerHTML = wlHtml + openBarHtml + chartCard + tableHtml;
  }

  function handleChartMove(e) {
    var svg = e.target && e.target.closest && e.target.closest('#c-svg');
    if (!svg || !CHART.bars.length) return;
    var r = svg.getBoundingClientRect();
    var xSvg = (e.clientX - r.left) / r.width * 640;
    var PL = 10, PR = 72, CW = 640 - PL - PR;
    var idx = Math.floor((xSvg - PL) / (CW / CHART.bars.length));
    idx = Math.max(0, Math.min(CHART.bars.length - 1, idx));
    CHART.hoverIdx = idx;
    var step = CW / CHART.bars.length;
    var hx = PL + (idx + 0.5) * step;
    var vx = $('ch-vx');
    var ohlc = $('ch-ohlc');
    if (vx) {
      vx.setAttribute('x1', hx.toFixed(1));
      vx.setAttribute('x2', hx.toFixed(1));
      vx.setAttribute('opacity', '0.85');
    }
    if (ohlc) ohlc.innerHTML = ohlcSummaryHtml(CHART.sym, CHART.bars[idx]);
  }

  function applyQuotesMap(quotes) {
    if (!quotes) return;
    var count = 0;
    Object.keys(quotes).forEach(function (k) {
      if (quotes[k]) {
        LQ[k] = quotes[k];
        count++;
      }
    });
    if (!count) return;
    LQS_META.ts = Date.now();
    LQS_META.err = '';

    // Update latest candle close smoothly when live quote arrives
    if (CHART.bars.length && LQ[CHART.sym]) {
      var q = LQ[CHART.sym];
      var last = CHART.bars[CHART.bars.length - 1];
      last.close = q.mid;
      if (q.mid > last.high) last.high = q.mid;
      if (q.mid < last.low) last.low = q.mid;
    }

    // Check TP / SL live hit alerts and custom price alerts
    checkTradeTargetAlerts();
    checkPriceAlerts();
    if ($('pa_sym')) {
      updatePaModalLive();
      renderPriceAlertModalList();
    }

    // Refresh active UI surfaces without triggering Firestore sv()
    if (ACTIVE_TAB === 'dash') {
      updateHeroLive();
      oCard();
      rcard();
      var fl = openFloatSum();
      prop(curBal() + wdSum() + (fl || 0));
    } else if (ACTIVE_TAB === 'list' && $('tv') && $('tv').value === 'open') {
      updateOpenListInPlace();
    } else if (ACTIVE_TAB === 'add') {
      renderPairLive();
      rcard();
    } else if (ACTIVE_TAB === 'chart') {
      updateChartLiveInPlace();
    } else if (ACTIVE_TAB === 'ana') {
      updateAnaOpenInPlace();
    }
  }

  function queueWsQuote(sym, q) {
    if (!q) return;
    var prev = LQ[sym];
    if (prev) {
      if (!q.changePct && prev.changePct) q.changePct = prev.changePct;
      if (q.high === q.mid && prev.high != null) q.high = Math.max(prev.high, q.mid);
      if (q.low === q.mid && prev.low != null) q.low = Math.min(prev.low, q.mid);
    }
    q._wsTs = Date.now();
    WS_BUF[sym] = q;
    if (WS_FLUSH_TMR) return;
    WS_FLUSH_TMR = setTimeout(function () {
      WS_FLUSH_TMR = null;
      var batch = WS_BUF;
      WS_BUF = {};
      if (typeof document === 'undefined' || !document.hidden) {
        applyQuotesMap(batch);
      }
    }, 750);
  }

  function ensureStaticStreams() {
    if (!STATIC_MODE || typeof WebSocket === 'undefined') return;

    // 1. Binance Spot BookTicker WebSocket (BTCUSD & ETHUSD sub-second updates)
    if (!WS_BN || WS_BN.readyState === 2 || WS_BN.readyState === 3) {
      try {
        WS_BN = new WebSocket('wss://stream.binance.com:9443/stream?streams=btcusdt@bookTicker/ethusdt@bookTicker');
        WS_BN.onopen = function () { WS_BN_RETRY = 0; };
        WS_BN.onmessage = function (ev) {
          try {
            var msg = JSON.parse(ev.data);
            var d = msg && msg.data;
            if (!d || !d.s) return;
            var sym = d.s === 'BTCUSDT' ? 'BTCUSD' : (d.s === 'ETHUSDT' ? 'ETHUSD' : '');
            if (!sym) return;
            var b = parseFloat(d.b);
            var a = parseFloat(d.a);
            if (!(b > 0) || !(a > 0)) return;
            queueWsQuote(sym, buildStaticQuote(sym, (b + a) / 2, b, a, null, null, null, 'Binance WS'));
          } catch (e) {}
        };
        WS_BN.onerror = function () {};
        WS_BN.onclose = function () {
          WS_BN = null;
          if (STATIC_MODE && WS_BN_RETRY < 8 && (typeof document === 'undefined' || !document.hidden)) {
            WS_BN_RETRY++;
            setTimeout(ensureStaticStreams, Math.min(20000, 2000 * WS_BN_RETRY));
          }
        };
      } catch (e) {}
    }

    // 2. Kraken v2 Ticker WebSocket (Tight-spread major FX live BBO updates)
    if (!WS_KR || WS_KR.readyState === 2 || WS_KR.readyState === 3) {
      var krPairs = {
        'EUR/USD': 'EURUSD',
        'GBP/USD': 'GBPUSD',
        'AUD/USD': 'AUDUSD',
        'USD/CAD': 'USDCAD',
        'USD/CHF': 'USDCHF',
        'EUR/GBP': 'EURGBP'
      };
      try {
        WS_KR = new WebSocket('wss://ws.kraken.com/v2');
        WS_KR.onopen = function () {
          WS_KR_RETRY = 0;
          try {
            WS_KR.send(JSON.stringify({
              method: 'subscribe',
              params: {
                channel: 'ticker',
                event_trigger: 'bbo',
                symbol: Object.keys(krPairs)
              }
            }));
          } catch (e) {}
        };
        WS_KR.onmessage = function (ev) {
          try {
            var msg = JSON.parse(ev.data);
            if (msg && msg.channel === 'ticker' && Array.isArray(msg.data)) {
              msg.data.forEach(function (d) {
                var sym = krPairs[d && d.symbol];
                if (!sym) return;
                var b = Number(d.bid);
                var a = Number(d.ask);
                var pip = pipSizeOf(sym);
                if (!(b > 0) || !(a > b) || (a - b) > pip * 15) return;
                var prev = LQ[sym];
                queueWsQuote(sym, buildStaticQuote(
                  sym,
                  (b + a) / 2,
                  b,
                  a,
                  d.change_pct != null ? d.change_pct : (prev ? prev.changePct : 0),
                  d.high != null ? d.high : (prev ? prev.high : null),
                  d.low != null ? d.low : (prev ? prev.low : null),
                  'Kraken WS'
                ));
              });
            }
          } catch (e) {}
        };
        WS_KR.onerror = function () {};
        WS_KR.onclose = function () {
          WS_KR = null;
          if (STATIC_MODE && WS_KR_RETRY < 8 && (typeof document === 'undefined' || !document.hidden)) {
            WS_KR_RETRY++;
            setTimeout(ensureStaticStreams, Math.min(20000, 2500 * WS_KR_RETRY));
          }
        };
      } catch (e) {}
    }
  }

  async function fetchTvScanQuotes(endpoint, tickerToSym, out) {
    var tickers = Object.keys(tickerToSym);
    if (!tickers.length) return;
    try {
      // Omit bid/ask from TradingView scanner because those fields are often frozen/stale;
      // use 1-minute live close|1 alongside close so prices update continuously with the chart.
      var res = await fetchWithTimeout('https://scanner.tradingview.com/' + endpoint + '/scan', {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
        body: JSON.stringify({
          symbols: { tickers: tickers },
          columns: ['close|1', 'close', 'change', 'high', 'low']
        })
      }, 4500);
      if (!res.ok) return;
      var data = await res.json();
      var rows = data && Array.isArray(data.data) ? data.data : [];
      rows.forEach(function (row) {
        var sym = tickerToSym[row.s];
        var d = row && row.d;
        if (!sym || !Array.isArray(d)) return;
        var c1 = Number(d[0]);
        var c0 = Number(d[1]);
        var prev = TV_LAST[sym];
        var px = (isFinite(c1) && c1 > 0) ? c1 : c0;
        if (prev && isFinite(c1) && c1 > 0 && isFinite(c0) && c0 > 0) {
          if (c1 !== prev.c1) px = c1;
          else if (c0 !== prev.c0) px = c0;
        }
        TV_LAST[sym] = { c1: c1, c0: c0 };
        var q = buildStaticQuote(sym, px, null, null, d[2], d[3], d[4], 'TradingView');
        if (q) out[sym] = q;
      });
    } catch (e) {}
  }

  async function fetchStaticQuotes(list) {
    ensureStaticStreams();
    var out = {};
    var fxMap = {};
    var glMap = {};
    list.forEach(function (sym) {
      if (TV_GLOBAL_MAP[sym]) glMap[TV_GLOBAL_MAP[sym]] = sym;
      else if (INST_META[sym] && INST_META[sym].cat === 'Forex') fxMap['OANDA:' + sym] = sym;
    });

    await Promise.all([
      fetchTvScanQuotes('forex', fxMap, out),
      fetchTvScanQuotes('global', glMap, out)
    ]);

    var missing = list.filter(function (sym) { return !out[sym]; });
    if (missing.length) {
      var tasks = [];
      ['BTCUSD', 'ETHUSD'].forEach(function (cSym) {
        if (missing.indexOf(cSym) > -1) {
          var bn = cSym === 'BTCUSD' ? 'BTCUSDT' : 'ETHUSDT';
          tasks.push(
            fetchWithTimeout('https://api.binance.com/api/v3/ticker/24hr?symbol=' + bn, null, 4000)
              .then(function (r) { return r.ok ? r.json() : null; })
              .then(function (d) {
                if (d && d.lastPrice) {
                  var q = buildStaticQuote(cSym, d.lastPrice, d.bidPrice, d.askPrice, d.priceChangePercent, d.highPrice, d.lowPrice, 'Binance');
                  if (q) out[cSym] = q;
                }
              }).catch(function () {})
          );
        }
      });

      [['XAUUSD', 'XAU'], ['XAGUSD', 'XAG']].forEach(function (pair) {
        if (missing.indexOf(pair[0]) > -1) {
          tasks.push(
            fetchWithTimeout('https://api.gold-api.com/price/' + pair[1], null, 4000)
              .then(function (r) { return r.ok ? r.json() : null; })
              .then(function (d) {
                if (d && d.price) {
                  var q = buildStaticQuote(pair[0], d.price, null, null, 0, d.price, d.price, 'Gold-API');
                  if (q) out[pair[0]] = q;
                }
              }).catch(function () {})
          );
        }
      });

      var missFx = missing.filter(function (s) { return INST_META[s] && INST_META[s].cat === 'Forex'; });
      if (missFx.length) {
        tasks.push((async function () {
          try {
            if (!ER_CACHE.rates || Date.now() - ER_CACHE.ts > 60000) {
              var erRes = await fetchWithTimeout('https://open.er-api.com/v6/latest/USD', null, 4000);
              if (erRes.ok) {
                var erData = await erRes.json();
                if (erData && erData.rates) {
                  ER_CACHE.rates = erData.rates;
                  ER_CACHE.rates.USD = 1;
                  ER_CACHE.ts = Date.now();
                }
              }
            }
            if (ER_CACHE.rates) {
              missFx.forEach(function (s) {
                var bRate = ER_CACHE.rates[s.slice(0, 3)];
                var qRate = ER_CACHE.rates[s.slice(3, 6)];
                if (bRate > 0 && qRate > 0) {
                  var q = buildStaticQuote(s, qRate / bRate, null, null, 0, qRate / bRate, qRate / bRate, 'OpenER');
                  if (q) out[s] = q;
                }
              });
            }
          } catch (e) {}
        })());
      }

      await Promise.all(tasks);
    }

    // Do not clobber fresh live WebSocket quotes (< 3s old) with slower REST prices;
    // instead merge H/L & 24h % stats onto the live WebSocket quote.
    var now = Date.now();
    Object.keys(out).forEach(function (sym) {
      var cur = LQ[sym];
      if (cur && cur._wsTs && now - cur._wsTs < 3000) {
        var merged = Object.assign({}, cur);
        if (out[sym].changePct) merged.changePct = out[sym].changePct;
        if (out[sym].high != null) merged.high = out[sym].high;
        if (out[sym].low != null) merged.low = out[sym].low;
        out[sym] = merged;
      }
    });

    if (Object.keys(out).length) {
      applyQuotesMap(out);
    } else {
      LQS_META.err = 'Offline';
    }
  }

  /* ===== Live Quotes Polling ===== */
  async function fetchLiveQuotes(extraSyms, includeAll) {
    if (QUOTES_IN_FLIGHT) return;
    var syms = {};
    WATCHLIST.forEach(function (s) { syms[s] = 1; });
    (S.open || []).forEach(function (t) {
      var c = canonPair(t.pair);
      if (INST_META[c]) syms[c] = 1;
    });
    getPriceAlerts().forEach(function (a) {
      if (a.active && INST_META[a.sym]) syms[a.sym] = 1;
    });
    if (CHART.sym && INST_META[CHART.sym]) syms[CHART.sym] = 1;
    if ($('pair') && $('pair').value) {
      var cp = canonPair($('pair').value);
      if (INST_META[cp]) syms[cp] = 1;
    }
    if (Array.isArray(extraSyms)) {
      extraSyms.forEach(function (s) {
        var c = canonPair(s);
        if (INST_META[c]) syms[c] = 1;
      });
    }
    if ((includeAll || ACTIVE_TAB === 'chart') && Date.now() - ALL_QUOTES_TS > 15000) {
      ALL_SYMBOLS.forEach(function (s) { syms[s] = 1; });
      ALL_QUOTES_TS = Date.now();
    }

    var list = Object.keys(syms).slice(0, 45);
    if (!list.length) return;
    QUOTES_IN_FLIGHT = true;
    try {
      if (!STATIC_MODE) {
        var res = await fetchWithTimeout(apiUrl('/api/market/quotes?symbols=' + encodeURIComponent(list.join(','))), null, 4500);
        var ct = (res.headers && res.headers.get('content-type')) || '';
        if (!res.ok || ct.indexOf('json') < 0) {
          STATIC_MODE = true;
        } else {
          var data = await res.json();
          if (data && data.quotes) applyQuotesMap(data.quotes);
          return;
        }
      }
      await fetchStaticQuotes(list);
    } catch (e) {
      if (!STATIC_MODE) {
        STATIC_MODE = true;
        await fetchStaticQuotes(list);
      } else {
        LQS_META.err = 'Offline';
      }
    } finally {
      QUOTES_IN_FLIGHT = false;
    }
  }

  /* ===== Live Economic News Calendar Integration ===== */
  function mapLiveNewsEvents(events) {
    R.liveRem = R.liveRem || {};
    var out = [];
    (events || []).forEach(function (ev) {
      var ms = Number(ev.timestamp);
      if (!isFinite(ms) || ms <= 0) return;
      var cur = String(ev.country || 'USD').toUpperCase();
      var impRaw = String(ev.impact || 'Low').toLowerCase();
      var imp = impRaw.indexOf('hol') > -1 ? 'hol' : (impRaw.indexOf('high') > -1 ? 'high' : (impRaw.indexOf('med') > -1 ? 'med' : 'low'));
      var ek = 'live|' + ms + '|' + cur + '|' + (ev.title || '');
      var id = hs(ek);
      var dStr = nyDate(ms);
      var tStr = nyHM(ms);
      var allday = imp === 'hol';
      var defRem = (R.liveRem[ek] !== undefined) ? R.liveRem[ek] : (imp === 'high' && !allday ? [30] : []);
      out.push({
        id: id,
        ek: ek,
        src: 'live',
        name: (cur && cur !== 'USD' ? cur + ' · ' : '') + (ev.title || 'Economic Event'),
        cur: cur,
        cat: cur,
        imp: imp,
        utc: ms,
        allday: allday,
        time: allday ? '' : tStr,
        rec: 'once',
        date: dStr,
        dow: 5,
        dom: 1,
        rem: defRem,
        prev: ev.previous || '',
        fcst: ev.forecast || '',
        act: ev.actual || ''
      });
    });
    return out;
  }

  async function fetchLiveNewsStatic() {
    var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { try { ctrl.abort(); } catch (e) {} }, 5000) : null;
    try {
      var target = encodeURIComponent('https://nfs.faireconomy.media/ff_calendar_thisweek.json');
      var res = await fetch('https://api.allorigins.win/raw?url=' + target, ctrl ? { signal: ctrl.signal } : undefined);
      if (timer) clearTimeout(timer);
      if (!res.ok) throw new Error('Static news blocked');
      var arr = await res.json();
      if (!Array.isArray(arr)) throw new Error('Invalid calendar format');
      var mapped = arr.map(function (ev) {
        var ms = Date.parse(ev.date || '');
        return isFinite(ms) ? {
          title: ev.title || 'Event',
          country: (ev.country || 'USD').toUpperCase(),
          impact: ev.impact || 'Low',
          timestamp: ms,
          forecast: ev.forecast || '',
          previous: ev.previous || '',
          actual: ''
        } : null;
      }).filter(Boolean);
      LIVE_NEWS = mapLiveNewsEvents(mapped);
      LIVE_NEWS_TS = Date.now();
      LIVE_NEWS_ERR = '';
      ncCard();
      rcard();
      if (ACTIVE_TAB === 'news') newsR();
    } catch (e) {
      if (timer) clearTimeout(timer);
      LIVE_NEWS_ERR = 'Weekly auto-feed needs the backend server on static hosts. Import weekly JSON below.';
      if (ACTIVE_TAB === 'news') newsR();
    }
  }

  async function fetchLiveNews() {
    if (STATIC_MODE) {
      await fetchLiveNewsStatic();
      return;
    }
    try {
      var res = await fetch(apiUrl('/api/news/calendar'));
      var ct = (res.headers && res.headers.get('content-type')) || '';
      if (!res.ok || ct.indexOf('json') < 0) {
        STATIC_MODE = true;
        await fetchLiveNewsStatic();
        return;
      }
      var data = await res.json();
      if (data && Array.isArray(data.events)) {
        LIVE_NEWS = mapLiveNewsEvents(data.events);
        LIVE_NEWS_TS = Date.now();
        LIVE_NEWS_ERR = '';
        ncCard();
        rcard();
        if (ACTIVE_TAB === 'news') newsR();
      }
    } catch (e) {
      if (!STATIC_MODE) {
        STATIC_MODE = true;
        await fetchLiveNewsStatic();
      } else {
        LIVE_NEWS_ERR = 'Could not load live weekly calendar.';
        if (ACTIVE_TAB === 'news') newsR();
      }
    }
  }

  window.findEv = function (id) {
    var all = (R.news || []).concat(LIVE_NEWS);
    return all.filter(function (x) { return x.id === id; })[0];
  };

  window.evList = function () {
    var now = Date.now();
    return (R.news || []).concat(LIVE_NEWS).map(function (ev) {
      return { ev: ev, ms: nextOcc(ev, now) };
    }).sort(function (a, b) {
      return (a.ms == null ? 9e15 : a.ms) - (b.ms == null ? 9e15 : b.ms);
    });
  };

  var origNwImpact = window.nwImpact;
  window.nwImpact = function (id) {
    origNwImpact(id);
    var ev = findEv(id);
    if (ev && ev.src === 'live') {
      var md = document.querySelector('#md .n');
      if (md && md.textContent.indexOf('manual, unverified') > -1) {
        md.textContent = md.textContent.replace('(manual, unverified)', '(live calendar)');
      }
    }
  };

  function liveNewsCard(L, now) {
    var J = L.filter(function (o) { return o.ev.src === 'live'; });
    var td = tdy();
    var curs = { ALL: 1 };
    J.forEach(function (o) { if (o.ev.cur) curs[o.ev.cur] = 1; });
    var vis = J.filter(function (o) {
      var e = o.ev;
      var past = e.allday ? e.date < td : o.ms < now - 3 * 36e5;
      return (NF_LIVE.view === 'past' ? past : !past) && NF_LIVE.imp[e.imp] && (NF_LIVE.cur === 'ALL' || e.cur === NF_LIVE.cur);
    });
    if (NF_LIVE.view === 'past') vis.reverse();

    var h = '<div class="card">' +
      '<div class="mh" style="margin-bottom:8px"><h2 style="margin:0">Live economic calendar · ' + J.length + ' events</h2><button type="button" class="alt" id="nw_live_ref" style="padding:5px 10px;font-size:11.5px">↻ Sync</button></div>' +
      (LIVE_NEWS_ERR ? '<div class="alert" style="margin-bottom:8px">' + esc(LIVE_NEWS_ERR) + '</div>' : '') +
      '<div class="chs" style="margin-bottom:8px">' +
      '<button type="button" class="ch' + (NF_LIVE.view === 'up' ? ' on' : '') + '" data-nlv="up">Upcoming</button>' +
      '<button type="button" class="ch' + (NF_LIVE.view === 'past' ? ' on' : '') + '" data-nlv="past">Past</button>' +
      '</div>' +
      '<div class="chs" style="margin-bottom:8px">' + [['high', 'High'], ['med', 'Medium'], ['low', 'Low'], ['hol', 'Holiday']].map(function (x) {
        return '<button type="button" class="ch sm' + (NF_LIVE.imp[x[0]] ? ' on' : '') + '" data-nli="' + x[0] + '">' + x[1] + '</button>';
      }).join('') + '</div>' +
      '<div class="chs" style="margin-bottom:8px">' + Object.keys(curs).slice(0, 10).map(function (c) {
        return '<button type="button" class="ch sm' + (NF_LIVE.cur === c ? ' on' : '') + '" data-nlc="' + esc(c) + '">' + esc(c) + '</button>';
      }).join('') + '</div>';

    var last = '';
    vis.slice(0, 45).forEach(function (o) {
      var e = o.ev;
      var ms = o.ms;
      var key = e.allday ? e.date : pkDay(ms);
      if (key !== last) {
        last = key;
        var hd = e.allday
          ? new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'short' }).format(new Date(ms))
          : new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Karachi', weekday: 'long', day: 'numeric', month: 'short' }).format(new Date(ms));
        h += '<div class="sec" style="margin:14px 0 6px">' + hd + (key === pkDay(Date.now()) ? ' · today' : '') + '</div>';
      }
      var vals = [
        e.act ? 'Act <b>' + esc(e.act) + '</b>' : '',
        e.fcst ? 'Fcst ' + esc(e.fcst) : '',
        e.prev ? 'Prev ' + esc(e.prev) : ''
      ].filter(Boolean).join(' · ');
      h += '<div class="nrow"><i class="ib i-' + e.imp + '"></i>' +
        (e.allday ? '<div class="nt1"><b>All day</b><small>' + esc(e.cur) + '</small></div>' : '<div class="nt1"><b>' + pkHM(ms) + '</b><small>NY ' + nyHM(ms) + ' ' + nyLab(ms) + '</small></div>') +
        '<div class="nt2"><b>' + esc(e.name) + '</b><small>' + esc(e.cur) + (e.allday ? '' : ' · ' + (ms >= now ? 'in ' + durS(ms - now) : 'passed')) + (vals ? ' · ' + vals : '') + '</small></div></div>' +
        (e.allday || e.imp === 'low' ? '' : '<div class="chs nrc">' + [15, 30, 60].map(function (r) {
          return '<button type="button" class="ch sm' + ((e.rem || []).indexOf(r) > -1 ? ' on' : '') + '" data-nr="' + e.id + ':' + r + '">' + r + 'm</button>';
        }).join('') + '<button type="button" class="ch sm" data-nim="' + e.id + '">Gold impact</button></div>');
    });

    if (!vis.length) h += '<div class="n" style="margin-top:8px">No live events match these filters.</div>';
    return h + '</div>';
  }

  window.newsR = function () {
    var L = evList();
    var now = Date.now();
    var act = nyOff(now);
    var md = R.nz.mode;
    var bad = (md === 'EST' && act === -240) || (md === 'EDT' && act === -300);
    var perm = window.Notification ? Notification.permission : 'unsupported';
    var b = $('nw-body');
    var h = '<div class="card"><h2>New York time mode</h2><div class="chs">' + [['EST', 'EST · UTC-5 (winter)'], ['EDT', 'EDT · UTC-4 (summer)'], ['auto', 'Auto (calendar)']].map(function (x) { return '<button class="ch' + (md === x[0] ? ' on' : '') + '" data-nz="' + x[0] + '">' + x[1] + '</button>'; }).join('') + '</div><div class="n" style="margin-top:6px">Selected <b>' + md + '</b> · New York is on <b>' + (act === -240 ? 'EDT (UTC-4)' : 'EST (UTC-5)') + '</b> today</div>' + (bad ? '<div class="alert" style="margin-top:8px">Your selected mode does not match the New York calendar today. Change it or use Auto.</div>' : '') + '<div class="row"><button class="alt" id="nw_perm">Enable alerts on this device</button></div><div class="n">Alert permission: ' + perm + '. Reminders work while the app is open.</div></div>';
    h += liveNewsCard(L, now);
    h += njCard();
    h += NB.slice(-3).map(function (x) { return '<div class="alert ok">' + esc(x.m) + '</div>'; }).join('');
    var manualOnly = L.filter(function (o) { return o.ev.src !== 'json' && o.ev.src !== 'live'; });
    h += jsonList(L, now) + manualOnly.map(function (o) {
      var ev = o.ev, ms = o.ms, w = '';
      if (ms != null && md !== 'auto') {
        var ao = nyOff(ms);
        if ((md === 'EST' && ao === -240) || (md === 'EDT' && ao === -300)) {
          w = '<div class="alert" style="margin-top:6px">On ' + nyDate(ms) + ' New York is on ' + (ao === -240 ? 'EDT' : 'EST') + '. Your ' + md + ' setting shifts this time by 1 hour.</div>';
        }
      }
      return '<div class="card"><div class="tt"><div><b>' + esc(ev.name) + '</b> <span class="pill ' + (ev.imp === 'high' ? 'pr' : '') + '">' + esc(ev.imp || 'med') + '</span></div><div class="n">' + (ev.rec === 'once' ? 'one-time' : ev.rec) + '</div></div>' +
        (ms == null ? '<div class="n">No upcoming date.</div>' : '<div class="n" style="color:var(--tx)">NY ' + esc(ev.time) + ' ' + nyLab(ms) + ' · <b>PKT ' + pkFmt(ms) + '</b> · ' + (ms >= now ? 'in ' + durS(ms - now) : 'passed ' + durS(now - ms) + ' ago') + '</div>') + w +
        '<div class="grid" style="margin-top:8px">' + [['prev', 'Previous'], ['fcst', 'Forecast'], ['act', 'Actual']].map(function (x) { return '<div' + (x[0] === 'act' ? ' class="full"' : '') + '><label>' + x[1] + ' (manual)</label><input class="nin" data-ev="' + ev.id + '" data-f="' + x[0] + '" value="' + esc(ev[x[0]] || '') + '"></div>'; }).join('') + '</div>' +
        '<div class="chs" style="margin-top:8px">' + [15, 30, 60].map(function (r) { return '<button class="ch' + ((ev.rem || []).indexOf(r) > -1 ? ' on' : '') + '" data-nr="' + ev.id + ':' + r + '">' + r + ' min</button>'; }).join('') + '<button class="ch" data-nim="' + ev.id + '">Gold impact</button></div>' +
        '<div class="ac"><button class="x" data-nee="' + ev.id + '">Edit</button><button class="x" data-ned="' + ev.id + '">' + (NDEL === ev.id ? 'Tap again to delete' : 'Delete') + '</button></div></div>';
    }).join('');
    h += '<div class="n" style="padding:0 4px 8px">Live weekly calendar syncs automatically. Custom manual events remain saved in your journal.</div>';
    b.innerHTML = h;
  };

  window.newsTick = function () {
    var now = Date.now();
    (R.news || []).concat(LIVE_NEWS).forEach(function (ev) {
      var ms = nextOcc(ev, now);
      if (!ms || ev.allday) return;
      (ev.rem || []).forEach(function (r) {
        if (now >= ms - r * 6e4 && now < ms) {
          var k = 'fxn_' + ev.id + '_' + ms + '_' + r;
          try {
            if (localStorage.getItem(k)) return;
            localStorage.setItem(k, '1');
          } catch (e) {}
          NB.push({ t: now, m: ev.name + ' in about ' + r + ' min · PKT ' + pkFmt(ms) });
          try {
            if (window.Notification && Notification.permission === 'granted') {
              new Notification('FX Journal · News', { body: ev.name + ' in about ' + r + ' min' });
            }
          } catch (e) {}
        }
      });
    });
    ncCard();
  };

  function missingOpenSymbols() {
    var miss = [];
    (S.open || []).forEach(function (t) {
      var c = canonPair(t.pair);
      if (INST_META[c] && !LQ[c] && miss.indexOf(c) < 0) miss.push(c);
    });
    return miss;
  }

  /* ===== Tab Navigation Override ===== */
  window.tab = function (k) {
    ACTIVE_TAB = k;
    ['dash', 'chart', 'add', 'list', 'ana', 'str', 'news', 'data'].forEach(function (x) {
      var el = $('v-' + x);
      if (el) el.classList.toggle('hide', x !== k);
    });
    Array.prototype.forEach.call(document.querySelectorAll('#nav button'), function (b) {
      b.classList.toggle('on', b.dataset.tab === (['str', 'news'].indexOf(k) > -1 ? 'data' : k));
    });
    window.scrollTo(0, 0);
    chips();
    live();
    if (k === 'dash') {
      dash();
      var md = missingOpenSymbols();
      if (md.length) fetchLiveQuotes(md);
    }
    if (k === 'list') {
      if ((S.open || []).length > 0 && $('tv') && !window.__fxUserPickedClosed) {
        $('tv').value = 'open';
        chips();
      }
      list();
      var ml = missingOpenSymbols();
      if (ml.length) fetchLiveQuotes(ml);
    }
    if (k === 'ana') ana();
    if (k === 'add' && !editId) {
      $('time').value = nowT();
      setSes();
    }
    if (k === 'add') {
      sttUI();
      rcard();
      renderPairLive();
    }
    if (k === 'str') strR();
    if (k === 'news') newsR();
    if (k === 'chart') {
      CHART.embedSym = tvTickerOf(CHART.sym);
      if ($('ch-cwrap')) {
        updateChartLiveInPlace();
      } else {
        renderChartView();
      }
      if (Date.now() - ALL_QUOTES_TS > 10000) fetchLiveQuotes(ALL_SYMBOLS, true);
    }
  };

  var origAll = window.all;
  var lastAutoOpenFetch = '';
  window.all = function () {
    mergeCloudPriceAlerts();
    if ((S.open || []).length > 0 && $('tv') && !window.__fxUserPickedClosed) {
      $('tv').value = 'open';
      chips();
    }
    origAll();
    updateHeroLive();
    var miss = missingOpenSymbols();
    getPriceAlerts().forEach(function (a) {
      if (a.active && INST_META[a.sym] && !LQ[a.sym] && miss.indexOf(a.sym) < 0) miss.push(a.sym);
    });
    if (miss.length) {
      var key = miss.join(',');
      if (key !== lastAutoOpenFetch) {
        lastAutoOpenFetch = key;
        fetchLiveQuotes(miss);
      }
    }
  };

  var origReset = window.reset;
  window.reset = function () {
    origReset();
    renderPairLive();
  };

  /* ===== Global Delegated Event Handlers ===== */
  document.addEventListener('pointerdown', ensureAudioCtx, { once: true, passive: true });
  document.addEventListener('click', function (e) {
    var el = e.target && e.target.closest ? e.target.closest('button') : null;
    if (!el) return;

    if (el.dataset.hact) {
      var hp = el.dataset.hact.split(':');
      var act = hp[0];
      if (act === 'snd-toggle') {
        HIT_SOUND_ON = !HIT_SOUND_ON;
        try { localStorage.setItem('fxj_snd', HIT_SOUND_ON ? '1' : '0'); } catch (ex) {}
        if (HIT_SOUND_ON) {
          playAlertTone('tp');
          try {
            if (window.Notification && Notification.permission === 'default') Notification.requestPermission();
          } catch (ex) {}
        }
        oCard();
        if (ACTIVE_TAB === 'list') updateOpenListInPlace();
        return;
      }
      if (act === 'snd-test') {
        if (!HIT_SOUND_ON) {
          HIT_SOUND_ON = true;
          try { localStorage.setItem('fxj_snd', '1'); } catch (ex) {}
          oCard();
          if (ACTIVE_TAB === 'list') updateOpenListInPlace();
        }
        playAlertTone('tp');
        try {
          if (window.Notification && Notification.permission === 'default') Notification.requestPermission();
        } catch (ex) {}
        return;
      }
      if (act === 'dismiss') {
        var dKey = hp.slice(1).join(':');
        HIT_QUEUE = HIT_QUEUE.filter(function (x) { return x.key !== dKey; });
        renderHitBar();
        return;
      }
      if (act === 'be') {
        var bId = +hp[1];
        var bKey = hp.slice(2).join(':');
        opAct('be:' + bId);
        HIT_QUEUE = HIT_QUEUE.filter(function (x) { return x.key !== bKey; });
        renderHitBar();
        return;
      }
      if (act === 'tp1' || act === 'tp2') {
        var pId = +hp[1];
        var pKey = hp.slice(2).join(':');
        HIT_QUEUE = HIT_QUEUE.filter(function (x) { return x.key !== pKey; });
        renderHitBar();
        opAct(act + ':' + pId);
        return;
      }
      if (act === 'pa-chart') {
        var paSym = hp[1];
        var paKey1 = hp.slice(2).join(':');
        HIT_QUEUE = HIT_QUEUE.filter(function (x) { return x.key !== paKey1; });
        renderHitBar();
        if (paSym) selectChartSymbol(paSym);
        tab('chart');
        return;
      }
      if (act === 'pa-trade') {
        var ptSym = hp[1];
        var ptSide = hp[2] || 'Buy';
        var ptKey = hp.slice(3).join(':');
        HIT_QUEUE = HIT_QUEUE.filter(function (x) { return x.key !== ptKey; });
        renderHitBar();
        if (ptSym) openChartTrade(ptSym, ptSide);
        return;
      }
      if (act === 'close') {
        var cId = +hp[1];
        var cOut = hp[2] || '';
        var cPx = hp[3] || '';
        var cKey = hp.slice(4).join(':');
        HIT_QUEUE = HIT_QUEUE.filter(function (x) { return x.key !== cKey; });
        renderHitBar();
        opAct('close:' + cId);
        var tr = findOpen(cId);
        if (tr) {
          if (cPx && $('cl_px')) {
            $('cl_px').value = cPx;
            calcCloseEst(tr);
          }
          if (cOut) {
            var otBtn = document.querySelector('#md [data-ot="' + cOut + '"]');
            if (otBtn && otBtn.click) otBtn.click();
          }
        }
        return;
      }
    }

    if (el.dataset.paOpen) {
      var targetPa = el.dataset.paOpen;
      if (targetPa === 'CHART') targetPa = CHART.sym;
      else if (targetPa === 'PAIR') targetPa = canonPair($('pair') && $('pair').value) || CHART.sym;
      else if (targetPa === 'CURRENT') {
        var actOne = getPriceAlerts().filter(function (a) { return a.active; })[0];
        targetPa = (S.open && S.open[0] && canonPair(S.open[0].pair)) || (actOne && actOne.sym) || CHART.sym;
      }
      openPriceAlertModal(targetPa);
      return;
    }
    if (el.dataset.pacond) {
      PA_COND = el.dataset.pacond;
      Array.prototype.forEach.call(document.querySelectorAll('[data-pacond]'), function (b) {
        b.classList.toggle('on', b.dataset.pacond === PA_COND);
      });
      updatePaModalLive();
      return;
    }
    if (el.id === 'pa_save') {
      savePriceAlertFromModal();
      return;
    }
    if (el.dataset.parearm) {
      var rId = +el.dataset.parearm;
      var rAlerts = getPriceAlerts().slice();
      var rItem = rAlerts.filter(function (a) { return a.id === rId; })[0];
      if (rItem) {
        var rq = LQ[rItem.sym];
        if (rq && (rItem.cond === 'above' ? rq.mid >= rItem.target : rq.mid <= rItem.target)) {
          if ($('pa_sym')) $('pa_sym').value = rItem.sym;
          if ($('pa_px')) $('pa_px').value = rItem.targetStr;
          if ($('pa_note')) $('pa_note').value = rItem.note || '';
          PA_COND = rItem.cond;
          Array.prototype.forEach.call(document.querySelectorAll('[data-pacond]'), function (b) {
            b.classList.toggle('on', b.dataset.pacond === PA_COND);
          });
          if ($('pa_msg')) {
            $('pa_msg').className = 'msg l';
            $('pa_msg').textContent = 'Price is already past ' + rItem.targetStr + ' — adjust target price or switch Above/Below.';
          }
          updatePaModalLive();
        } else {
          rItem.active = true;
          rItem.triggeredAt = null;
          rItem.triggeredPx = '';
          savePriceAlerts(rAlerts, true);
          renderPriceAlertModalList();
          if (ACTIVE_TAB === 'chart' && $('ch-alerts')) updateChartCardInPlace(false);
          if (ACTIVE_TAB === 'dash') oCard();
          fetchLiveQuotes([rItem.sym]);
        }
      }
      return;
    }
    if (el.dataset.padel || el.dataset.padelInline) {
      var delPaId = +(el.dataset.padel || el.dataset.padelInline);
      var left = getPriceAlerts().filter(function (a) { return a.id !== delPaId; });
      savePriceAlerts(left, true);
      if ($('pa_list')) renderPriceAlertModalList();
      if (ACTIVE_TAB === 'chart' && $('ch-alerts')) updateChartCardInPlace(false);
      if (ACTIVE_TAB === 'dash') oCard();
      return;
    }
    if (el.dataset.pachart) {
      var goSym = canonPair(el.dataset.pachart);
      closeM();
      if (INST_META[goSym]) selectChartSymbol(goSym);
      tab('chart');
      return;
    }

    if (el.dataset.chart) {
      var targetSym = canonPair(el.dataset.chart);
      if (INST_META[targetSym]) {
        CHART.sym = targetSym;
        CHART.embedSym = tvTickerOf(targetSym);
        CHART.bars = [];
        CHART.hoverIdx = null;
      }
      tab('chart');
      return;
    }
    if (el.dataset.ctf) {
      CHART.tf = el.dataset.ctf;
      CHART.hoverIdx = null;
      fetchChartData(CHART.sym, CHART.tf);
      return;
    }
    if (el.id === 'c-ref') {
      fetchChartData(CHART.sym, CHART.tf, true);
      fetchLiveQuotes([CHART.sym]);
      return;
    }
    if (el.dataset.mcat) {
      MKT_CAT = el.dataset.mcat;
      if ($('ch-tbl')) updateMarketTableRowsInPlace();
      else renderChartView();
      return;
    }
    if (el.dataset.ctrade) {
      var pts = el.dataset.ctrade.split(':');
      openChartTrade(pts[0], pts[1]);
      return;
    }
    if (el.id === 'use-live-entry' || el.id === 'lq-fill-entry') {
      fillEntryFromLive();
      return;
    }
    if (el.id === 'use-live-exit') {
      fillExitFromLive();
      return;
    }
    if (el.id === 'mk_auto') {
      var t = findOpen(MK);
      if (t) {
        t.mkManual = false;
        var lq = liveQuoteOf(t.pair);
        if (lq) t.mk = fmtPx(t.pair, t.side === 'Buy' ? lq.bid : lq.ask);
        t.mkt = Date.now();
      }
      closeM();
      sv();
      all();
      return;
    }
    if (el.dataset.nlv) {
      NF_LIVE.view = el.dataset.nlv;
      newsR();
      return;
    }
    if (el.dataset.nli) {
      NF_LIVE.imp[el.dataset.nli] = NF_LIVE.imp[el.dataset.nli] ? 0 : 1;
      newsR();
      return;
    }
    if (el.dataset.nlc) {
      NF_LIVE.cur = el.dataset.nlc;
      newsR();
      return;
    }
    if (el.id === 'nw_live_ref') {
      fetchLiveNews();
      return;
    }
    // Sync live news reminder toggles into R.liveRem without double-toggling
    if (el.dataset.nr) {
      var pr = el.dataset.nr.split(':');
      var lev = LIVE_NEWS.filter(function (x) { return x.id === +pr[0]; })[0];
      if (lev) {
        R.liveRem = R.liveRem || {};
        R.liveRem[lev.ek] = (lev.rem || []).slice();
        sv();
      }
      return;
    }
    if (el.dataset.set) {
      var a = el.dataset.set.split(':');
      if (a[0] === 'tv') {
        window.__fxUserPickedClosed = (a[1] === 'closed');
      }
      if (a[0] === 'pair' || a[0] === 'stt' || a[0] === 'side') {
        setTimeout(renderPairLive, 0);
      }
    }
  });

  document.addEventListener('input', function (e) {
    var t = e.target;
    if (!t) return;
    if (t.id === 'pair') {
      renderPairLive();
    } else if (t.id === 'pa_px') {
      updatePaModalLive();
    } else if (t.id === 'mkt-q') {
      MKT_Q = t.value;
      if ($('ch-tbl')) updateMarketTableRowsInPlace();
      else renderChartView();
    } else if (t.id === 'cl_px' && CM) {
      calcCloseEst(findOpen(CM.id));
    }
  });

  document.addEventListener('change', function (e) {
    var t = e.target;
    if (!t) return;
    if (t.id === 'pa_sym') {
      var cSym = canonPair(t.value);
      updatePaModalLive();
      if (cSym && !LQ[cSym]) fetchLiveQuotes([cSym]);
    }
  });

  if ($('pls')) {
    $('pls').addEventListener('click', function () {
      setTimeout(renderPairLive, 0);
    });
  }

  /* ===== Boot Loops ===== */
  if (STATIC_MODE) ensureStaticStreams();
  fetchLiveQuotes(WATCHLIST);
  fetchLiveNews();
  if (QUOTE_TIMER) clearInterval(QUOTE_TIMER);
  if (CHART_TIMER) clearInterval(CHART_TIMER);
  if (NEWS_TIMER) clearInterval(NEWS_TIMER);
  QUOTE_TIMER = setInterval(function () {
    if (typeof document !== 'undefined' && document.hidden) return;
    if (!STATIC_MODE && Date.now() - LQS_META.ts < 4200) return;
    fetchLiveQuotes();
  }, 3000);
  NEWS_TIMER = setInterval(function () {
    if (typeof document === 'undefined' || !document.hidden) fetchLiveNews();
  }, 180000);
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden) {
      if (STATIC_MODE) ensureStaticStreams();
      fetchLiveQuotes();
    }
  });

  // Re-render dashboard with live helpers initialized
  all();
})();
