/* Kampung Piksel: lapisan online memakai Firebase (Realtime Database + Anonymous Auth).
 *
 * Game aslinya memanggil window.claude.use('user' | 'db' | 'room').
 * File ini menyediakan tiga hal itu di atas Firebase, jadi kode game tidak perlu diubah.
 * Kalau firebase-config.js belum diisi atau Firebase gagal dimuat, game otomatis jalan "Mode solo".
 */
(function () {
  'use strict';

  // Kalau sudah ada runtime lain (mis. dibuka sebagai artifact Claude), jangan ditimpa.
  if (window.claude && typeof window.claude.use === 'function') return;

  var CFG = window.KAMPUNG_FIREBASE;
  var SOLO = { use: function () { return Promise.resolve(null); } };

  function configured(c) {
    return !!c &&
      typeof c.apiKey === 'string' && c.apiKey.length > 10 && c.apiKey.indexOf('ISI_') !== 0 &&
      typeof c.databaseURL === 'string' && /^https:\/\//.test(c.databaseURL);
  }

  if (!configured(CFG)) {
    window.claude = SOLO;
    console.info('[Kampung Piksel] firebase-config.js belum diisi, jadi game jalan dalam mode solo.');
    return;
  }
  var auth = null, rtdb = null, sdkP = null;
  var ROOT = 'kp';
  var SDK = 'https://www.gstatic.com/firebasejs/10.12.2/firebase-';

  // akun56: karakter tamu memakai aplikasi Firebase bawaan, akun yang masuk di perangkat ini memakai aplikasi 'akun'.
  // Jadi sesi tamu tidak hilang waktu orang masuk ke akunnya, dan kembali lagi waktu ia keluar.
  var KA = 'janes56.akun', AKUN = null;
  try { AKUN = JSON.parse(localStorage.getItem(KA) || 'null'); } catch (e) { /* abaikan */ }
  if (!AKUN || typeof AKUN.uid !== 'string') AKUN = null;
  function appAkun() {
    for (var i = 0; i < firebase.apps.length; i++) if (firebase.apps[i].name === 'akun') return firebase.apps[i];
    return firebase.initializeApp(CFG, 'akun');
  }
  function mulaiSdk() {
    if (rtdb) return;
    if (!firebase.apps || !firebase.apps.some(function (x) { return x.name !== 'akun'; })) firebase.initializeApp(CFG);
    var app = AKUN && AKUN.app === 'akun' ? appAkun() : null;
    auth = app ? app.auth() : firebase.auth();
    rtdb = app ? app.database() : firebase.database();
  }
  function lengkap() { return typeof firebase !== 'undefined' && typeof firebase.auth === 'function' && typeof firebase.database === 'function'; }
  function muatSkrip(nama) {
    return new Promise(function (ok, no) {
      var s = document.createElement('script');
      s.src = SDK + nama + '-compat.js';
      s.onload = function () { ok(); };
      s.onerror = function () { s.remove(); var e = new Error('sdk'); e.code = 'solo/sdk'; no(e); };
      document.head.appendChild(s);
    });
  }
  // SDK biasanya sudah ada lewat <head>; kalau gagal (jaringan atau pemblokir), dicoba lagi di sini
  function siapkanSdk() {
    if (lengkap()) { try { mulaiSdk(); return Promise.resolve(); } catch (e) { return Promise.reject(e); } }
    if (!sdkP) {
      sdkP = (typeof firebase === 'undefined' ? muatSkrip('app') : Promise.resolve())
        .then(function () { return typeof firebase.auth === 'function' ? null : muatSkrip('auth'); })
        .then(function () { return typeof firebase.database === 'function' ? null : muatSkrip('database'); })
        .then(function () { mulaiSdk(); });
      sdkP.catch(function () { sdkP = null; });
    }
    return sdkP;
  }

  // Saat game baru dibuka, laptop lambat bisa macet belasan detik. Detik macet itu tidak dihitung,
  // jadi sambungan yang sebenarnya baik tidak dianggap gagal.
  function withTimeout(p, ms) {
    return new Promise(function (ok, no) {
      var sisa = ms, lalu = Date.now(), iv = setInterval(function () {
        var n = Date.now(); sisa -= Math.min(n - lalu, 500); lalu = n;
        if (sisa <= 0) { clearInterval(iv); var e = new Error('timeout'); e.code = 'solo/timeout'; no(e); }
      }, 250);
      p.then(function (v) { clearInterval(iv); ok(v); }, function (e) { clearInterval(iv); no(e); });
    });
  }

  // ---------- identitas (login anonim, tanpa akun) ----------
  var uidPromise = null;
  function getUid() {
    if (!uidPromise) {
      uidPromise = new Promise(function (resolve, reject) {
        var done = false;
        siapkanSdk().then(function () {
          var tanya = false;
          return new Promise(function (ok, no) {
            var lepas = auth.onAuthStateChanged(function (u) {
              if (done) return;
              if (AKUN) {
                // sudah punya akun: jangan pernah diam-diam jadi tamu baru, nanti rumahnya dianggap milik orang lain
                if (u && u.uid === AKUN.uid) beres(u); else { var e = new Error('akun'); e.code = 'akun/keluar'; no(e); }
                return;
              }
              if (u) { beres(u); return; }
              if (!tanya) { tanya = true; auth.signInAnonymously().catch(no); }
            }, no);
            function beres(u) { done = true; resolve(u.uid); ok(); setTimeout(function () { if (typeof lepas === 'function') lepas(); }, 0); }
          });
        }).catch(function (e) { if (!done) { done = true; uidPromise = null; reject(e); } });
      });
    }
    return uidPromise;
  }

  function makeUser(uid) {
    return {
      id: function () { return Promise.resolve(uid); },
      can: function () { return Promise.resolve(true); },
      isOwner: function () { return Promise.resolve(false); },
      canEdit: function () { return Promise.resolve(false); }
    };
  }

  // ---------- database (rumah, buku tamu, papan skor) ----------
  function dbErr(e) {
    var c = e && e.code ? String(e.code) : '';
    if (c === 'PERMISSION_DENIED') return { code: 'permission_denied', message: 'Ditolak oleh aturan database' };
    return { code: 'unavailable', message: (e && e.message) || 'Gagal terhubung' };
  }
  function parseDoc(v) {
    if (!v || typeof v.j !== 'string') return undefined;
    try { var o = JSON.parse(v.j); return (o && typeof o === 'object') ? o : {}; } catch (e) { return {}; }
  }
  function snapOf(id, v) {
    var data = parseDoc(v);
    return { id: id, exists: data !== undefined, data: function () { return data; }, metadata: { fromCache: false } };
  }

  function makeDb(uid) {
    var base = rtdb.ref(ROOT + '/db');
    function enc(obj) {
      var o = (obj && typeof obj.o === 'string') ? obj.o : null; // null berarti kunci dibuang oleh Firebase
      return { j: JSON.stringify(obj), u: uid, o: o };
    }
    function doc(path) {
      var ref = base.child(path);
      var id = path.split('/').pop();
      return {
        id: id,
        get: function () {
          return ref.once('value').then(function (s) { return snapOf(id, s.val()); }, function (e) { throw dbErr(e); });
        },
        set: function (data) {
          return ref.set(enc(data)).then(function () { return null; }, function (e) { throw dbErr(e); });
        },
        update: function (data) {
          return ref.once('value').then(function (s) {
            var cur = parseDoc(s.val()) || {};
            return ref.set(enc(Object.assign({}, cur, data)));
          }).then(function () { return null; }, function (e) { throw dbErr(e); });
        },
        delete: function () {
          return ref.remove().then(function () { return null; }, function (e) { throw dbErr(e); });
        },
        // kunci singkat supaya dua orang tidak merebut rumah yang sama di saat yang sama
        acquire: function (opts) {
          var ttl = (opts && opts.ttlMs) || 5000;
          var lref = rtdb.ref(ROOT + '/locks/' + path.replace(/\//g, '~'));
          return lref.transaction(function (cur) {
            if (cur && typeof cur.exp === 'number' && cur.exp > Date.now() && cur.h !== uid) return; // batal, dipegang orang lain
            return { h: uid, exp: Date.now() + ttl };
          }, undefined, false).then(
            function (r) { return { acquired: !!r.committed }; },
            function (e) { throw dbErr(e); }
          );
        }
      };
    }
    return {
      doc: doc,
      collection: function (name) {
        var ref = base.child(name);
        return {
          onSnapshot: function (cb, onErr) {
            var handler = ref.on('value', function (s) {
              var docs = [];
              s.forEach(function (c) { docs.push(snapOf(c.key, c.val())); });
              cb({ docs: docs, size: docs.length, empty: docs.length === 0, metadata: { fromCache: false } });
            }, function (e) { if (onErr) onErr(dbErr(e)); });
            return function () { ref.off('value', handler); };
          }
        };
      }
    };
  }

  // ---------- room (posisi pemain, chat, acara bersama) ----------
  var ALPHA = 'abcdefghijklmnopqrstuvwxyz0123456789';
  function rid(n) {
    var a = new Uint8Array(n);
    (window.crypto || window.msCrypto).getRandomValues(a);
    var s = '';
    for (var i = 0; i < n; i++) s += ALPHA[a[i] % 36];
    return s;
  }

  var HOT = { x: 1, y: 1, d: 1, mv: 1 }; // bagian yang berubah tiap langkah dikirim terpisah supaya hemat kuota
  var FLUSH_MS = 100;

  function makeChannel(uid, name, peerId) {
    var ref = rtdb.ref(ROOT + '/rooms/' + name);
    var mine = ref.child(peerId);
    var presence = {};
    var wrote = false, closed = false;
    var sentH = null, sentC = null;
    var timer = null, lastFlush = 0;
    var subs = [];
    var valueHandler = null;
    var parsed = {}; // cache: peer -> {c, obj}
    var prevKeys = {};

    function encode(p) {
      var cold = {}, k;
      for (k in p) if (!HOT[k] && p[k] !== undefined) cold[k] = p[k];
      var h = ('x' in p) ? [p.x, p.y, p.d, p.mv].map(function (v) { return typeof v === 'number' && isFinite(v) ? v : 0; }).join('|') : '';
      return { h: h, c: JSON.stringify(cold) };
    }

    function decode(pid, node) {
      var out = {}, k;
      if (typeof node.c === 'string') {
        var pc = parsed[pid];
        if (!pc || pc.c !== node.c) {
          var o = {};
          try { o = JSON.parse(node.c) || {}; } catch (e) { o = {}; }
          pc = parsed[pid] = { c: node.c, obj: o };
        }
        for (k in pc.obj) out[k] = pc.obj[k];
      }
      if (typeof node.h === 'string' && node.h) {
        var a = node.h.split('|');
        out.x = +a[0]; out.y = +a[1]; out.d = +a[2]; out.mv = +a[3];
      }
      return out;
    }

    function selfPeer() {
      var p = {};
      for (var k in presence) p[k] = presence[k];
      return { peer: peerId, by: uid, isMe: true, sameTab: true, kind: 'viewer', guest: false, presence: p };
    }

    function emit(val) {
      var peers = [], joined = [], left = [], updated = [], seen = {};
      var pid;
      for (pid in val) {
        var node = val[pid];
        if (pid === peerId || !node || typeof node !== 'object') continue;
        var peer = { peer: pid, by: node.u || null, isMe: node.u === uid, sameTab: false, kind: 'viewer', guest: false, presence: decode(pid, node) };
        peers.push(peer);
        seen[pid] = 1;
        if (!prevKeys[pid]) joined.push(peer); else updated.push(peer);
      }
      for (pid in prevKeys) if (!seen[pid]) { left.push({ peer: pid }); delete parsed[pid]; }
      prevKeys = seen;
      peers.push(selfPeer());
      var change = { peers: peers, joined: joined, left: left, updated: updated };
      for (var i = 0; i < subs.length; i++) { try { subs[i].fn(change); } catch (e) { console.error(e); } }
    }

    function attach() {
      if (valueHandler || closed) return;
      valueHandler = ref.on('value', function (s) { emit(s.val() || {}); }, function (e) {
        valueHandler = null; // supaya boleh mendengarkan lagi saat disambung ulang
        var list = subs.slice(); subs = [];
        list.forEach(function (sub) { if (sub.onClose) { try { sub.onClose(dbErr(e)); } catch (x) { console.error(x); } } });
      });
    }

    function flush() {
      timer = null;
      if (closed) return;
      lastFlush = Date.now();
      var enc = encode(presence);
      var upd = {};
      if (!wrote) {
        try { mine.onDisconnect().remove(); } catch (e) { /* abaikan */ }
        upd.u = uid; upd.h = enc.h; upd.c = enc.c;
      } else {
        if (enc.h !== sentH) upd.h = enc.h;
        if (enc.c !== sentC) upd.c = enc.c;
      }
      if (!Object.keys(upd).length) return;
      wrote = true; sentH = enc.h; sentC = enc.c;
      mine.update(upd).catch(function (e) { console.warn('[Kampung Piksel] presence gagal:', e && e.code); });
    }

    // setelah koneksi putus lalu tersambung lagi, tampilkan diri lagi di room
    function tampilLagi() {
      if (!wrote || closed) return;
      try { mine.onDisconnect().remove(); } catch (e) { /* abaikan */ }
      var enc = encode(presence);
      sentH = enc.h; sentC = enc.c;
      mine.set({ u: uid, h: enc.h, c: enc.c }).catch(function () {});
    }
    rtdb.ref('.info/connected').on('value', function (s) { if (s.val() === true) tampilLagi(); });
    // halaman dibuka lagi dari tombol kembali (iPhone): diri sendiri sudah terhapus saat halaman ditinggal
    window.addEventListener('pageshow', function (e) { if (e.persisted) tampilLagi(); });

    return {
      presence: function (patch) {
        if (closed) return Promise.resolve();
        if (patch && typeof patch === 'object') for (var k in patch) presence[k] = patch[k];
        if (!timer) timer = setTimeout(flush, Math.max(0, FLUSH_MS - (Date.now() - lastFlush)));
        // kalau ada yang sedang mendengarkan, segera tampilkan diri sendiri juga
        return Promise.resolve();
      },
      onPeers: function (fn, onClose) {
        var sub = { fn: fn, onClose: onClose };
        subs.push(sub);
        attach();
        return function () { subs = subs.filter(function (x) { return x !== sub; }); };
      },
      leave: function () {
        closed = true;
        if (timer) { clearTimeout(timer); timer = null; }
        if (valueHandler) { ref.off('value', valueHandler); valueHandler = null; }
        subs = [];
        try { mine.onDisconnect().cancel(); } catch (e) { /* abaikan */ }
        return mine.remove().then(function () {}, function () {});
      }
    };
  }

  // ---------- lobi hemat: kuat untuk ratusan pemain ----------
  // Data tiap pemain dibagi empat supaya yang sering berubah hanya dikirim ke orang di dekatnya:
  //   rooms/profil  : hal yang jarang berubah (penampilan, isi rumah)      -> semua orang
  //   rooms/kabar   : pesan, ajakan, telepon, permainan bersama            -> semua orang
  //   rooms/lobby   : nama, tempat, level, dan letak kasar sesekali        -> semua orang
  //   rooms/<wilayah>: langkah dan gerakan                                 -> hanya yang sewilayah
  var SAMAR = { x: 1, y: 1, d: 1, mv: 1, sx: 1, sy: 1 };
  var K_PROFIL = daftar('lk hf hy hd ht hl hm wk fl bm pk pt pa kl');
  var K_LOBI = daftar('g n uid z s sn rm ri lv kv k9 pa7 rv sc ar');
  var K_DEKAT = daftar('fi h b st a35 hh hi gt hpx ob ay ar ae as ak9 ab ag bs sm lt km g35 dk ig kk bpj');
  function daftar(t) { var o = {}; t.split(' ').forEach(function (k) { o[k] = 1; }); return o; }
  var PETAK_X = 704, PETAK_Y = 512, TEPI = 64;

  function makeLobi(uid, peerId) {
    var root = rtdb.ref(ROOT + '/rooms');
    var presence = {}, mulai = false, closed = false, subs = [];
    var tulisan = {};            // jalur -> tulisan terakhir {h,c}
    var orang = {};              // peer -> {lobby, profil, kabar, dekat: {wilayah: node}, urut}
    var kotor = {}, penuhT = 0, emitT = null, emitL = 0, prev = {};
    var pantau = {};             // wilayah -> {ref, fn}
    var jadwal = {}, terakhir = {};
    var wil = null, sel = null, urut = 0, tutupLama = [];
    var hitung = 0;              // jumlah pemain lain di lobi

    // ----- menulis -----
    function simpul(ch) { return root.child(ch).child(peerId); }
    function tulis(ch, isi, paksa) {
      if (closed) return;
      var l = tulisan[ch], upd = {};
      if (!l || paksa) {
        try { simpul(ch).onDisconnect().remove(); } catch (e) { /* abaikan */ }
        tulisan[ch] = { h: isi.h, c: isi.c };
        simpul(ch).set({ u: uid, h: isi.h, c: isi.c }).catch(gagal);
        return;
      }
      if (isi.h !== l.h) upd.h = isi.h;
      if (isi.c !== l.c) upd.c = isi.c;
      if (!Object.keys(upd).length) return;
      if ('h' in upd) l.h = upd.h;
      if ('c' in upd) l.c = upd.c;
      simpul(ch).update(upd).catch(gagal);
    }
    function gagal(e) { console.warn('[Kampung Piksel] presence gagal:', e && e.code); }
    function hapus(ch) {
      delete tulisan[ch];
      try { simpul(ch).onDisconnect().cancel(); } catch (e) { /* abaikan */ }
      return simpul(ch).remove().then(function () {}, function () {});
    }
    function angka(v) { return typeof v === 'number' && isFinite(v) ? v : 0; }
    function letak() {
      var p = presence;
      if (!('x' in p)) return '';
      var a = [angka(p.x), angka(p.y), angka(p.d), angka(p.mv)];
      if (typeof p.sx === 'number' && p.sn) a.push(angka(p.sx), angka(p.sy));
      return a.join('|');
    }
    var arL = null;
    function bagi(jenis) {
      var o = {}, k, v;
      for (k in presence) {
        v = presence[k];
        if (SAMAR[k] || v === null || v === undefined) continue;
        if (jenis === 'dekat') { if (K_DEKAT[k]) o[k] = v; }
        else if (jenis === 'profil') { if (K_PROFIL[k]) o[k] = v; }
        else if (jenis === 'lobby') { if (K_LOBI[k]) o[k] = v; }
        else if (!K_DEKAT[k] && !K_PROFIL[k] && !K_LOBI[k]) o[k] = v;
      }
      // keadaan arena berubah tiap saat; di lobi cukup salinan lama supaya jumlah pemainnya terlihat
      if (jenis === 'lobby') { if (!o.ar) arL = null; else { if (!arL || arL[0] !== o.ar[0]) arL = o.ar; o.ar = arL; } }
      return JSON.stringify(o);
    }
    // jeda kirim langkah: makin ramai wilayahnya, makin jarang, jadi beban tiap orang tetap
    function jedaDekat() {
      var n = 0, pid;
      for (pid in orang) if (orang[pid].dekat) n++;
      return Math.min(2500, Math.max(100, n * 14));
    }
    function jedaJauh() { return hitung <= 12 ? 3000 : hitung <= 50 ? 8000 : 20000; }
    function antre(nama, jeda, fn) {
      if (jadwal[nama]) return;
      jadwal[nama] = setTimeout(function () {
        jadwal[nama] = null;
        if (closed) return;
        terakhir[nama] = Date.now();
        fn();
      }, Math.max(0, jeda - (Date.now() - (terakhir[nama] || 0))));
    }
    function wilayahku() {
      var p = presence;
      if (Array.isArray(p.ar) && p.ar.length) return { n: 'a_' + bersih(p.ar[0]) };
      if (p.sn) return { n: 's_' + bersih(p.sn) };
      if (p.rm) return { n: 'r_' + bersih(p.rm) };
      var x = angka(p.x), y = angka(p.y);
      if (sel && x > sel.x * PETAK_X - TEPI && x < (sel.x + 1) * PETAK_X + TEPI && y > sel.y * PETAK_Y - TEPI && y < (sel.y + 1) * PETAK_Y + TEPI) return { n: 'o_' + sel.x + '_' + sel.y, x: sel.x, y: sel.y };
      sel = { x: Math.max(0, Math.floor(x / PETAK_X)), y: Math.max(0, Math.floor(y / PETAK_Y)) };
      return { n: 'o_' + sel.x + '_' + sel.y, x: sel.x, y: sel.y };
    }
    function bersih(v) { return String(v).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 30); }
    function kirimDekat() {
      var w = wilayahku(), isi = { h: letak(), c: bagi('dekat') };
      if (w.x === undefined) sel = null;
      if (wil !== w.n) {
        var lama = wil;
        wil = w.n;
        dengarWilayah(w);
        tulis(wil, isi);
        if (lama) {
          tulis('lobby', { h: isi.h, c: bagi('lobby') });
          tutupLama.push(lama);
          setTimeout(function () { var q = tutupLama.shift(); if (q && q !== wil && !closed) hapus(q); }, 500);
        }
      } else tulis(wil, isi);
    }
    function kirim() {
      if (closed) return;
      if (!mulai) {
        mulai = true;
        tulis('profil', { h: '', c: bagi('profil') });
        tulis('kabar', { h: '', c: bagi('kabar') });
        kirimDekat();
        tulis('lobby', { h: letak(), c: bagi('lobby') });
        var t = Date.now();
        terakhir = { dekat: t, lobi: t, jauh: t, kabar: t, profil: t };
        return;
      }
      antre('dekat', jedaDekat(), kirimDekat);
      antre('kabar', 250, function () { tulis('kabar', { h: '', c: bagi('kabar') }); });
      antre('profil', 1500, function () { tulis('profil', { h: '', c: bagi('profil') }); });
      antre('lobi', 500, function () { tulis('lobby', { h: tulisan.lobby ? tulisan.lobby.h : letak(), c: bagi('lobby') }); });
      antre('jauh', jedaJauh(), function () { tulis('lobby', { h: letak(), c: bagi('lobby') }); });
    }
    function tampilLagi() {
      if (!mulai || closed) return;
      arL = null;
      tulis('profil', { h: '', c: bagi('profil') }, true);
      tulis('kabar', { h: '', c: bagi('kabar') }, true);
      if (wil) tulis(wil, { h: letak(), c: bagi('dekat') }, true);
      tulis('lobby', { h: letak(), c: bagi('lobby') }, true);
    }
    rtdb.ref('.info/connected').on('value', function (s) { if (s.val() === true) tampilLagi(); });
    window.addEventListener('pageshow', function (e) { if (e.persisted) tampilLagi(); });

    // ----- membaca -----
    function buka(node) {
      var o = {};
      if (node && typeof node.c === 'string') { try { o = JSON.parse(node.c) || {}; } catch (e) { o = {}; } }
      return { u: node && node.u, h: node && typeof node.h === 'string' ? node.h : '', c: node && node.c, o: o };
    }
    function pasang(ch, jenis) {
      var ref = root.child(ch);
      function isi(s) {
        var pid = s.key, node = s.val();
        if (pid === peerId || !node || typeof node !== 'object') return;
        var q = orang[pid] || (orang[pid] = {}), lama;
        if (jenis === 'dekat') {
          if (!q.dekat) q.dekat = {};
          lama = q.dekat[ch];
          q.dekat[ch] = lama && lama.c === node.c ? { u: node.u, h: node.h || '', c: node.c, o: lama.o } : buka(node);
          q.dekat[ch].urut = ++urut;
        } else {
          lama = q[jenis];
          q[jenis] = lama && lama.c === node.c ? { u: node.u, h: node.h || '', c: node.c, o: lama.o } : buka(node);
        }
        tandai(pid);
      }
      function buang(s) {
        var pid = s.key, q = orang[pid];
        if (!q) return;
        if (jenis === 'dekat') {
          if (q.dekat) { delete q.dekat[ch]; if (!Object.keys(q.dekat).length) delete q.dekat; }
        } else delete q[jenis];
        if (!q.lobby && !q.profil && !q.kabar && !q.dekat) delete orang[pid];
        tandai(pid);
      }
      ref.on('child_added', isi, putus); ref.on('child_changed', isi, putus); ref.on('child_removed', buang, putus);
      return function () {
        ref.off('child_added', isi); ref.off('child_changed', isi); ref.off('child_removed', buang);
        if (jenis === 'dekat') for (var pid in orang) { var q = orang[pid]; if (q.dekat && q.dekat[ch]) { delete q.dekat[ch]; if (!Object.keys(q.dekat).length) delete q.dekat; tandai(pid); } }
      };
    }
    function putus(e) {
      if (closed) return;
      var list = subs.slice(); subs = [];
      lepasSemua();
      list.forEach(function (sub) { if (sub.onClose) { try { sub.onClose(dbErr(e)); } catch (x) { console.error(x); } } });
    }
    function dengarWilayah(w) {
      var mau = {}, k, a, b;
      if (w.x === undefined) mau[w.n] = 1;
      else for (a = -1; a <= 1; a++) for (b = -1; b <= 1; b++) if (w.x + a >= 0 && w.y + b >= 0 && w.x + a < 9 && w.y + b < 4) mau['o_' + (w.x + a) + '_' + (w.y + b)] = 1;
      for (k in mau) if (!pantau[k] && subs.length) pantau[k] = pasang(k, 'dekat');
      for (k in pantau) if (!mau[k] && k !== 'lobby' && k !== 'profil' && k !== 'kabar') { pantau[k](); delete pantau[k]; }
    }
    function lepasSemua() { for (var k in pantau) { try { pantau[k](); } catch (e) { /* abaikan */ } } pantau = {}; }
    function dengar() {
      if (pantau.lobby || closed) return;
      pantau.profil = pasang('profil', 'profil');
      pantau.kabar = pasang('kabar', 'kabar');
      if (mulai) dengarWilayah(wilayahku());
      pantau.lobby = pasang('lobby', 'lobby');
    }
    function tandai(pid) {
      kotor[pid] = 1;
      if (!emitT) emitT = setTimeout(emit, Math.max(0, (hitung > 40 ? 120 : hitung > 12 ? 70 : 30) - (Date.now() - emitL)));
    }
    function gabung(q) {
      var out = {}, k, i, d = null, L = [q.profil && q.profil.o, q.kabar && q.kabar.o, q.lobby.o], h = q.lobby.h;
      if (q.dekat) for (k in q.dekat) if (!d || q.dekat[k].urut > d.urut) d = q.dekat[k];
      if (d) { L.push(d.o); if (d.h) h = d.h; }
      for (i = 0; i < L.length; i++) if (L[i]) for (k in L[i]) out[k] = L[i][k];
      if (h) { var a = h.split('|'); out.x = +a[0]; out.y = +a[1]; out.d = +a[2]; out.mv = d ? +a[3] : 0; if (a.length > 5) { out.sx = +a[4]; out.sy = +a[5]; } }
      return out;
    }
    function siap(q) { return !!(q.lobby && ((q.profil && q.kabar) || q.lobby.o.lk)); } // pemain dengan halaman lama menaruh semuanya di lobi
    function emit() {
      emitT = null; emitL = Date.now();
      var peers = [], seen = {}, n = 0, pid, semua = emitL - penuhT > 2000, joined = [], left = [], updated = [];
      if (semua) penuhT = emitL;
      for (pid in orang) {
        var q = orang[pid];
        if (!siap(q)) continue;
        n++; seen[pid] = 1;
        var ubah = semua || kotor[pid] || !prev[pid] || !q.jadi;
        if (ubah) q.jadi = { peer: pid, by: q.lobby.u || null, isMe: q.lobby.u === uid, sameTab: false, kind: 'viewer', guest: false, presence: gabung(q) };
        q.jadi.sama = !ubah;
        peers.push(q.jadi);
        if (!prev[pid]) joined.push(q.jadi); else if (ubah) updated.push(q.jadi);
      }
      for (pid in prev) if (!seen[pid]) left.push({ peer: pid });
      prev = seen; hitung = n; kotor = {};
      var diri = {}, k;
      for (k in presence) diri[k] = presence[k];
      peers.push({ peer: peerId, by: uid, isMe: true, sameTab: true, kind: 'viewer', guest: false, presence: diri });
      var ch = { peers: peers, joined: joined, left: left, updated: updated };
      for (var i = 0; i < subs.length; i++) { try { subs[i].fn(ch); } catch (e) { console.error(e); } }
    }

    return {
      presence: function (patch) {
        if (closed) return Promise.resolve();
        if (patch && typeof patch === 'object') for (var k in patch) presence[k] = patch[k];
        kirim();
        return Promise.resolve();
      },
      onPeers: function (fn, onClose) {
        var sub = { fn: fn, onClose: onClose };
        subs.push(sub);
        dengar();
        if (!emitT) emitT = setTimeout(emit, 30);
        return function () { subs = subs.filter(function (x) { return x !== sub; }); };
      },
      leave: function () {
        closed = true;
        for (var k in jadwal) if (jadwal[k]) clearTimeout(jadwal[k]);
        if (emitT) clearTimeout(emitT);
        lepasSemua(); subs = [];
        return Promise.all(Object.keys(tulisan).map(hapus)).then(function () {});
      },
      hapusCepat: function () { for (var ch in tulisan) { try { simpul(ch).remove(); } catch (e) { /* abaikan */ } } }
    };
  }

  function makeRoom(uid) {
    var peerId = rid(16);
    var lobi = makeLobi(uid, peerId);
    var room = {
      presence: lobi.presence,
      onPeers: lobi.onPeers,
      leave: lobi.leave,
      join: function (name) {
        var safe = String(name || 'x').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40);
        return Promise.resolve(makeChannel(uid, safe, peerId));
      }
    };
    window.addEventListener('pagehide', lobi.hapusCepat);
    return room;
  }

  // ---------- akun (daftar dan masuk, tidak wajib) ----------
  // Kata sandi hanya lewat ke Firebase Authentication; tidak pernah dicatat atau disimpan di sini.
  var gerbang = null, buka = true; // selama belum dibuka, game belum boleh membaca atau menulis rumah dan teman
  function rumahAkun(app, uid) { return (app ? app.database() : rtdb).ref(ROOT + '/akun/' + uid); }
  var akun = {
    kunci: KA,
    catatan: function () { return AKUN; },
    pasang: function (a) { AKUN = a; },
    tahan: function (p) { gerbang = p; buka = false; p.then(function () { buka = true; }); },
    uid: getUid,
    pengguna: function () { return auth && auth.currentUser; },
    ref: function (uid) { return rumahAkun(null, uid); },
    waktu: function () { return firebase.database.ServerValue.TIMESTAMP; },
    dok: function (jalur) { return rtdb.ref(ROOT + '/db/' + jalur); },
    // daftar: karakter tamu yang sekarang dipasangi email, jadi id, rumah, dan temannya tetap
    daftar: function (email, sandi) {
      return withTimeout(getUid(), 15000).then(function () {
        var u = auth.currentUser;
        if (!u) { var e = new Error('luring'); e.code = 'auth/network-request-failed'; throw e; }
        return withTimeout(u.linkWithCredential(firebase.auth.EmailAuthProvider.credential(email, sandi)), 20000);
      }).then(function () { return auth.currentUser.uid; });
    },
    // masuk: dibuka di aplikasi kedua dulu, supaya karakter tamu di perangkat ini belum tersentuh sebelum orangnya memilih
    masuk: function (email, sandi) {
      return withTimeout(siapkanSdk().then(function () {
        return appAkun().auth().signInWithEmailAndPassword(email, sandi);
      }), 20000).then(function (r) {
        var app = appAkun(), uid = r.user.uid;
        return {
          uid: uid, email: r.user.email,
          ref: function () { return rumahAkun(app, uid); },
          dok: function (jalur) { return app.database().ref(ROOT + '/db/' + jalur); },
          batal: function () { return app.auth().signOut().catch(function () {}); }
        };
      });
    },
    lupa: function (email) { return withTimeout(siapkanSdk().then(function () { return firebase.auth().sendPasswordResetEmail(email); }), 20000); },
    keluar: function () { return auth ? auth.signOut().catch(function () {}) : Promise.resolve(); },
    keluarTamu: function () { return firebase.auth().signOut().catch(function () {}); }
  };

  // ---------- pintu masuk ----------
  // Yang gagal tidak disimpan, jadi game boleh memanggil use() lagi untuk mencoba menyambung ulang.
  var cache = {};
  var alasan = '';
  window.claude = {
    online: {
      akun: akun,
      // dipakai bagian game yang membaca Firebase langsung (dunia bersama misi misteri, IG dan TikTok)
      basis: function () { return buka && auth && auth.currentUser && rtdb ? rtdb : null; },
      idku: function () { return auth.currentUser.uid; },
      alasan: function () { return alasan; },
      // memberi tahu game saat sambungan ke server hidup (true) atau putus (false)
      pantau: function (fn) { if (rtdb) rtdb.ref('.info/connected').on('value', function (s) { fn(s.val() === true); }); }
    },
    use: function (name) {
      if (name !== 'user' && name !== 'db' && name !== 'room') return Promise.resolve(null);
      if (cache[name]) return cache[name];
      var p = cache[name] = (async function () {
        try {
          var uid = await withTimeout(getUid(), 20000);
          alasan = '';
          if (gerbang) await gerbang;
          if (name === 'user') return makeUser(uid);
          if (name === 'db') return makeDb(uid);
          return makeRoom(uid);
        } catch (e) {
          alasan = String((e && (e.code || e.message)) || 'tidak diketahui').slice(0, 80);
          console.warn('[Kampung Piksel] gagal masuk online (' + name + '):', alasan);
        }
        return null;
      })();
      p.then(function (v) { if (!v && cache[name] === p) delete cache[name]; });
      return p;
    }
  };
})();
