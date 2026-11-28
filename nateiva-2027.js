/* ============================================================================
   NATEIVA — Campagne 2027 · Fresh Start
   ----------------------------------------------------------------------------
   Ce module ajoute au dashboard :
   1. Capture GPS (Global Positioning System) silencieuse + télémétrie de saisie
      (durée de remplissage, horodatage d'ouverture du formulaire) attachées à
      chaque suivi via les métadonnées de notes.
   2. La Campagne 2027 : repartir à zéro, avec la liste prioritaire des écoles
      prospectées les années précédentes qui n'ont PAS signé (à appeler /
      visiter en premier).
   3. Attribution exclusive 2027 : le premier membre qui saisit une note sur une
      école (ancienne ou nouvelle) en devient propriétaire pour la campagne.
      Tout autre membre doit envoyer une demande au Super Admin.
   4. Pilotage Super Admin : KPI (Key Performance Indicators — indicateurs clés
      de performance) comparés à la campagne précédente, à période équivalente,
      avec Insights IA (Intelligence Artificielle) générés depuis les données.
   5. Rapport Score de Confiance : détection des saisies suspectes (GPS
      manquant, écoles multiples au même endroit, déplacements impossibles,
      remplissage trop rapide, téléphones dupliqués, rafales) — classé par
      prospecteur.
   Le module se greffe sur les fonctions globales existantes d'index.html sans
   les réécrire : il enveloppe (wrap) validateSchoolSelectionForUser,
   updateSchoolOwnershipNotice et applyBackendBootstrap.
   ========================================================================== */
(function () {
  'use strict';
  if (window.__NATEIVA_C27_INIT__) return;
  window.__NATEIVA_C27_INIT__ = true;

  /* ======================= 0. CONFIGURATION ============================== */
  var NC = window.NATEIVA_CONFIG || {};
  var CFG = {
    YEAR: Number(NC.C27_YEAR || 2027),
    START_ISO: String(NC.C27_START || '2027-01-01T00:00:00'),
    PREV_LABEL: 'Campagne 2026',
    CUR_LABEL: 'Campagne 2027',
    GPS: {
      timeoutMs: 20000,       // délai max pour obtenir une position
      maxFixAgeMs: 10 * 60e3, // une position de moins de 10 min est utilisable à la soumission
      goodAcc: 60,            // ≤ 60 m : vraie position GPS
      poorAcc: 250            // > 250 m : position réseau (antenne), peu fiable
    },
    TRUST: {
      // Seuils des signaux — chaque seuil est expliqué dans l'interface.
      clusterMeters: 150,     // 2 écoles différentes saisies à < 150 m l'une de l'autre
      clusterWindowMin: 60,   // ... dans une fenêtre de 60 minutes
      travelKmh: 70,          // vitesse impossible entre 2 saisies géolocalisées (> 70 km/h)
      travelMinKm: 2,         // ... seulement si la distance dépasse 2 km
      fastVisitSecs: 60,      // visite terrain saisie en < 60 s = suspect
      fastCallSecs: 20,       // appel saisi en < 20 s = suspect
      burstCount: 6,          // plus de 6 saisies...
      burstWindowMin: 30,     // ... en 30 minutes = rafale (saisie de bureau probable)
      dupPhoneSchools: 3,     // même téléphone sur ≥ 3 écoles différentes
      nightStart: 22, nightEnd: 5, // saisies nocturnes (signal faible)
      // Pondérations du score (sur 100) — le score démarre à 100 et chaque
      // signal retire (poids × part des saisies concernées) points.
      weights: { noGps: 25, lowAcc: 10, cluster: 30, travel: 30, fast: 20, burst: 15, dupPhone: 20, night: 5, photoFlag: 15, callFieldDay: 15, fieldAsPhone: 20 }
    }
  };
  var START_MS = Date.parse(CFG.START_ISO);

  function tsMs(v) { var m = Date.parse(String(v || '')); return isFinite(m) ? m : null; }
  function inCampaign(ts) { var m = tsMs(ts); return m != null && m >= START_MS; }
  function campaignStarted() { return Date.now() >= START_MS; }
  function kmBetween(a, b) { // distance de Haversine en kilomètres
    var R = 6371, dLat = (b.lat - a.lat) * Math.PI / 180, dLng = (b.lng - a.lng) * Math.PI / 180;
    var s = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(a.lat * Math.PI / 180) * Math.cos(b.lat * Math.PI / 180) *
      Math.sin(dLng / 2) * Math.sin(dLng / 2);
    return 2 * R * Math.asin(Math.sqrt(s));
  }
  function _esc(v) { return (typeof esc === 'function') ? esc(v) : String(v == null ? '' : v); }
  function _attr(v) { return (typeof attrEsc === 'function') ? attrEsc(v) : _esc(v); }
  function _fmt(v) { return (typeof fmt === 'function') ? fmt(v) : String(Math.round(v || 0)); }
  function _me() { return (window.currentUser && window.currentUser.fullName) || ''; }
  // Accès aux données COMPLÈTES (toutes années), même quand le dashboard est
  // filtré sur une campagne : les moteurs internes (attributions, confiance,
  // comparaisons annuelles, carte) ont besoin de tout l'historique.
  var ORIG_FN = {};
  function fullRows() { var f = ORIG_FN.getAllRawRows || window.getAllRawRows; return typeof f === 'function' ? f() : []; }
  function fullFups() { var f = ORIG_FN.getAllFollowups || window.getAllFollowups; return typeof f === 'function' ? f() : []; }
  function fullVisibleFups() { var f = ORIG_FN.getVisibleFollowups || window.getVisibleFollowups; return typeof f === 'function' ? f() : []; }
  function _toast(msg, bad) { if (typeof showToast === 'function') showToast(msg, !!bad); }
  function dayDiff(a, b) { return Math.max(0, Math.round((a - b) / 86400000)); }

  /* ======================= 1. CAPTURE GPS SILENCIEUSE ===================== */
  // On capture, on ne bloque jamais : une saisie sans GPS reste possible mais
  // est marquée « sans position » et pèse sur le score de confiance.
  var GEO = { fixes: [], lastError: '', formOpenedAt: null, lastCaptureAt: 0 };

  function geoCapture(reason) {
    if (!navigator.geolocation) { GEO.lastError = 'unsupported'; return; }
    var now = Date.now();
    if (now - GEO.lastCaptureAt < 20000) return; // pas plus d'une demande / 20 s
    GEO.lastCaptureAt = now;
    try {
      navigator.geolocation.getCurrentPosition(function (pos) {
        var c = pos.coords || {};
        GEO.fixes.push({
          lat: c.latitude, lng: c.longitude,
          acc: Math.round(c.accuracy || 0),
          at: pos.timestamp || Date.now(),
          mock: (pos && pos.coords && pos.coords.isMock === true) ? 1 : 0,
          why: reason || ''
        });
        if (GEO.fixes.length > 30) GEO.fixes = GEO.fixes.slice(-30);
        GEO.lastError = '';
      }, function (err) {
        GEO.lastError = err && err.code === 1 ? 'denied' : (err && err.code === 3 ? 'timeout' : 'unavailable');
      }, { enableHighAccuracy: true, timeout: CFG.GPS.timeoutMs, maximumAge: 15000 });
    } catch (e) { GEO.lastError = 'error'; }
  }

  function bestRecentFix() {
    var now = Date.now(), best = null;
    for (var i = 0; i < GEO.fixes.length; i++) {
      var f = GEO.fixes[i];
      if (now - f.at > CFG.GPS.maxFixAgeMs) continue;
      if (!best || f.acc < best.acc) best = f;
    }
    return best;
  }

  function markFormOpened() {
    GEO.formOpenedAt = new Date().toISOString();
    geoCapture('form-open');
  }

  // Injection des métadonnées GPS + télémétrie dans la saisie. Appelée par
  // submitFollowup() juste après la construction de questionnaireMeta.
  // En mode édition, la position d'ORIGINE est préservée (on ne réécrit jamais
  // le GPS d'une visite passée avec la position du bureau au moment de l'édition).
  window.nateivaApplyGeoMeta = function (meta, editableExisting) {
    try {
      var rs = document.getElementById('c27RemarkSel');
      if (rs && rs.value) { meta.remark = rs.value; rs.value = ''; } // remarque rapide choisie
      else if (editableExisting && typeof splitFollowupNotes === 'function') {
        var prevM = splitFollowupNotes(editableExisting.Notes).meta || {};
        if (prevM.remark) meta.remark = prevM.remark;
      }
      var cxM = getDayCx();
      if (cxM && !editableExisting) { meta.dayCity = cxM.city; meta.dayQuartier = cxM.quartier; }
      applySignMeta(meta, editableExisting);
      applyExtrasMeta(meta, editableExisting);
    } catch (eR) { }
    try {
      if (editableExisting && typeof splitFollowupNotes === 'function') {
        var stored = splitFollowupNotes(editableExisting.Notes).meta || {};
        ['gpsLat', 'gpsLng', 'gpsAcc', 'gpsAt', 'gpsMock', 'gpsStatus', 'formOpenedAt', 'fillSecs'].forEach(function (k) {
          if (stored[k] != null && String(stored[k]) !== '') meta[k] = String(stored[k]);
        });
        meta.lastEditAt = new Date().toISOString();
        return meta;
      }
      var fix = bestRecentFix();
      if (fix) {
        meta.gpsLat = String(fix.lat);
        meta.gpsLng = String(fix.lng);
        meta.gpsAcc = String(fix.acc);                       // précision en mètres
        meta.gpsAt = new Date(fix.at).toISOString();         // heure de la position
        if (fix.mock) meta.gpsMock = '1';                    // position simulée détectée
        meta.gpsStatus = fix.acc <= CFG.GPS.goodAcc ? 'gps' : (fix.acc <= CFG.GPS.poorAcc ? 'network' : 'coarse');
      } else {
        meta.gpsStatus = 'none' + (GEO.lastError ? ':' + GEO.lastError : '');
      }
      if (GEO.formOpenedAt) {
        meta.formOpenedAt = GEO.formOpenedAt;
        var secs = Math.round((Date.now() - Date.parse(GEO.formOpenedAt)) / 1000);
        if (isFinite(secs) && secs >= 0) meta.fillSecs = String(secs); // durée de remplissage en secondes
      }
      if (typeof applyPhotoMeta === 'function') applyPhotoMeta(meta); // photo terrain prise sur place
      GEO.formOpenedAt = null; // réinitialisé pour la prochaine saisie
      geoCapture('post-submit');
    } catch (e) { /* la saisie ne doit jamais échouer à cause du GPS */ }
    return meta;
  };

  function readEntryGeo(item) {
    if (!item || typeof splitFollowupNotes !== 'function') return null;
    var m = splitFollowupNotes(item.Notes).meta || {};
    var lat = parseFloat(m.gpsLat), lng = parseFloat(m.gpsLng);
    return {
      has: isFinite(lat) && isFinite(lng),
      lat: lat, lng: lng,
      acc: parseFloat(m.gpsAcc) || null,
      mock: m.gpsMock === '1',
      status: m.gpsStatus || '',
      fillSecs: m.fillSecs != null && m.fillSecs !== '' ? parseFloat(m.fillSecs) : null
    };
  }

  /* ======================= 2. ATTRIBUTIONS 2027 (CLAIMS) ================== */
  var LS_KEYS = {
    serverClaims: 'nateiva_c27_server_claims',
    requests: 'nateiva_c27_requests',
    pendingReqs: 'nateiva_c27_pending_requests',
    tab: 'nateiva_c27_tab',
    trustScope: 'nateiva_c27_trust_scope'
  };
  function lsGet(k, fb) { try { var v = JSON.parse(localStorage.getItem(k)); return v == null ? fb : v; } catch (e) { return fb; } }
  function lsSet(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { } }

  var c27State = {
    serverClaims: lsGet(LS_KEYS.serverClaims, null), // [{schoolKey, schoolName, owner, ownerUsername, firstAt}]
    requests: lsGet(LS_KEYS.requests, []),
    pendingReqs: lsGet(LS_KEYS.pendingReqs, []),
    schedules: lsGet('nateiva_c27_schedules', [])
  };

  // Le serveur est la source de vérité (les Experts ne voient que leurs propres
  // suivis) ; on fusionne avec le calcul local pour couvrir le mode hors-ligne.
  var _claimsCache = { map: null, at: 0 };
  function getClaimsMap() {
    if (_claimsCache.map && (Date.now() - _claimsCache.at) < 30000) return _claimsCache.map;
    var map = {};
    (c27State.serverClaims || []).forEach(function (c) {
      if (c && c.schoolKey) map[c.schoolKey] = { owner: c.owner, ownerUsername: c.ownerUsername || '', firstAt: c.firstAt, schoolName: c.schoolName, src: 'server' };
    });
    var fups = fullFups();
    fups.forEach(function (f) {
      if (!f || !inCampaign(f.Timestamp)) return;
      var k = schoolKey(f.SchoolName); if (!k) return;
      var cur = map[k];
      var t = tsMs(f.Timestamp) || 0;
      if (!cur || (tsMs(cur.firstAt) || Infinity) > t) {
        map[k] = { owner: canonicalPersonName(f.Expert), ownerUsername: '', firstAt: f.Timestamp, schoolName: f.SchoolName, src: cur ? cur.src : 'local' };
      }
    });
    _claimsCache.map = map; _claimsCache.at = Date.now();
    return map;
  }
  function getClaim(schoolName) {
    var k = schoolKey(schoolName); if (!k) return null;
    return getClaimsMap()[k] || null;
  }
  function myApprovedRequest(schoolName) {
    var k = schoolKey(schoolName), meU = (window.currentUser && window.currentUser.username || '').toLowerCase();
    return (c27State.requests || []).some(function (r) {
      return r && r.status === 'approved' && r.schoolKey === k &&
        String(r.requestedByUsername || '').toLowerCase() === meU;
    });
  }
  function myPendingRequest(schoolName) {
    var k = schoolKey(schoolName), meU = (window.currentUser && window.currentUser.username || '').toLowerCase();
    return (c27State.requests || []).concat(c27State.pendingReqs || []).some(function (r) {
      return r && (r.status === 'pending' || r._local) && r.schoolKey === k &&
        String(r.requestedByUsername || '').toLowerCase() === meU;
    });
  }

  /* --- Règle d'attribution 2027 : enveloppe de validateSchoolSelectionForUser --- */
  var _origValidate = window.validateSchoolSelectionForUser;
  window.validateSchoolSelectionForUser = function (schoolName) {
    // Avant le 1er janvier 2027, les anciennes règles s'appliquent telles quelles.
    if (!campaignStarted()) return _origValidate ? _origValidate(schoolName) : { ok: true, level: 'ok', message: '' };
    var trimmed = String(schoolName || '').trim();
    if (!trimmed) return { ok: true, level: 'ok', message: '' };
    var claim = getClaim(trimmed);
    var me = _me();
    if (!claim) {
      return { ok: true, level: 'ok', c27: true, message: '🚀 Campagne ' + CFG.YEAR + ' — nouveau départ : votre première saisie vous attribue cette école.' };
    }
    if (samePerson(claim.owner, me)) {
      return { ok: true, level: 'ok', c27: true, message: '👑 École de votre portefeuille ' + CFG.YEAR + ' (attribuée le ' + new Date(tsMs(claim.firstAt) || Date.now()).toLocaleDateString('fr-FR') + ').' };
    }
    if (myApprovedRequest(trimmed)) {
      return { ok: true, level: 'warn', c27: true, message: '✅ Accès accordé par le Super Admin — école attribuée à ' + claim.owner + ', vous êtes autorisé(e) à la suivre.' };
    }
    if (typeof isSuperAdmin === 'function' && isSuperAdmin(window.currentUser)) {
      return { ok: true, level: 'warn', c27: true, message: '👑 École attribuée à ' + claim.owner + ' pour ' + CFG.YEAR + ' — votre rôle Super Admin vous permet de poursuivre.' };
    }
    return {
      ok: false, level: 'error', c27: true, c27Locked: true, lockedOwner: claim.owner, lockedSchool: trimmed,
      message: '🔒 École déjà attribuée à ' + claim.owner + ' pour la campagne ' + CFG.YEAR + '. ' +
        (myPendingRequest(trimmed) ? 'Votre demande d\'attribution est en attente de décision du Super Admin.' : 'Envoyez une demande d\'attribution au Super Admin pour pouvoir la suivre.')
    };
  };

  // Enveloppe de la notice du formulaire : ajoute le bouton « Demander l'attribution ».
  var _origNotice = window.updateSchoolOwnershipNotice;
  window.updateSchoolOwnershipNotice = function () {
    var result = _origNotice ? _origNotice() : { ok: true };
    try {
      var notice = document.getElementById('fuSchoolNotice');
      if (notice && result && result.c27Locked && !myPendingRequest(result.lockedSchool)) {
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'c27-ask-btn';
        btn.textContent = '🙋 Demander l\'attribution au Super Admin';
        btn.onclick = function () { requestClaim(result.lockedSchool); };
        notice.appendChild(document.createElement('br'));
        notice.appendChild(btn);
      }
    } catch (e) { }
    return result;
  };

  /* --- Demandes d'attribution : API + repli hors-ligne --- */
  function requestClaim(schoolName) {
    var name = String(schoolName || '').trim();
    if (!name || !window.currentUser) return;
    var claim = getClaim(name);
    var payload = {
      schoolName: name, campaignYear: CFG.YEAR,
      message: 'Demande via dashboard — école attribuée à ' + (claim ? claim.owner : '?')
    };
    var localReq = {
      _local: true, schoolKey: schoolKey(name), schoolName: name, status: 'pending',
      requestedByUsername: window.currentUser.username, requestedByFullName: _me(),
      currentOwnerFullName: claim ? claim.owner : '', createdAt: new Date().toISOString()
    };
    if (typeof backendRequest === 'function' && typeof isBackendConfigured === 'function' && isBackendConfigured() && window.nateivaApiToken) {
      backendRequest('/api/claims/requests', { method: 'POST', body: payload }).then(function (res) {
        if (res && res.success && res.request) {
          c27State.requests = (c27State.requests || []).filter(function (r) { return r.id !== res.request.id; }).concat([normalizeRequest(res.request)]);
          lsSet(LS_KEYS.requests, c27State.requests);
          _toast('Demande envoyée au Super Admin ✓');
        } else {
          queueLocalRequest(localReq);
        }
        repaint();
      }).catch(function () { queueLocalRequest(localReq); repaint(); });
    } else {
      queueLocalRequest(localReq);
      repaint();
    }
  }
  function queueLocalRequest(req) {
    var exists = (c27State.pendingReqs || []).some(function (r) { return r.schoolKey === req.schoolKey && r.requestedByUsername === req.requestedByUsername; });
    if (!exists) {
      c27State.pendingReqs = (c27State.pendingReqs || []).concat([req]);
      lsSet(LS_KEYS.pendingReqs, c27State.pendingReqs);
    }
    _toast('Demande enregistrée sur cet appareil — envoi au prochain passage en ligne ⏳');
  }
  function flushPendingRequests() {
    if (!(c27State.pendingReqs || []).length) return;
    if (!(typeof isBackendConfigured === 'function' && isBackendConfigured() && window.nateivaApiToken)) return;
    var queue = c27State.pendingReqs.slice();
    c27State.pendingReqs = [];
    lsSet(LS_KEYS.pendingReqs, []);
    queue.forEach(function (req) {
      backendRequest('/api/claims/requests', { method: 'POST', body: { schoolName: req.schoolName, campaignYear: CFG.YEAR, message: 'Demande (synchronisation différée)' } })
        .then(function (res) {
          if (res && res.success && res.request) {
            c27State.requests = (c27State.requests || []).concat([normalizeRequest(res.request)]);
            lsSet(LS_KEYS.requests, c27State.requests);
            repaint();
          } else { queueLocalRequest(req); }
        }).catch(function () { queueLocalRequest(req); });
    });
  }
  function normalizeRequest(r) {
    return {
      id: r.id, schoolKey: r.schoolKey || schoolKey(r.schoolName), schoolName: r.schoolName,
      requestedByUsername: r.requestedByUsername, requestedByFullName: r.requestedByFullName,
      currentOwnerFullName: r.currentOwnerFullName || '', status: r.status || 'pending',
      decidedByUsername: r.decidedByUsername || '', decisionNote: r.decisionNote || '',
      createdAt: r.createdAt || '', decidedAt: r.decidedAt || ''
    };
  }
  function decideRequest(id, decision) {
    backendRequest('/api/claims/requests/' + encodeURIComponent(id) + '/decision', { method: 'POST', body: { decision: decision } })
      .then(function (res) {
        if (res && res.success && res.request) {
          c27State.requests = (c27State.requests || []).map(function (r) { return r.id === res.request.id ? normalizeRequest(res.request) : r; });
          lsSet(LS_KEYS.requests, c27State.requests);
          _toast(decision === 'approved' ? 'Demande approuvée ✓' : 'Demande refusée');
          repaint();
        } else { _toast((res && res.error) || 'Décision impossible — vérifiez la connexion', true); }
      }).catch(function () { _toast('Décision impossible — vérifiez la connexion', true); });
  }

  // Récupération de l'état serveur à chaque bootstrap (login / resynchronisation).
  var _origBootstrap = window.applyBackendBootstrap;
  window.applyBackendBootstrap = function (payload) {
    if (_origBootstrap) _origBootstrap(payload);
    try {
      if (payload && Array.isArray(payload.campaignClaims)) {
        c27State.serverClaims = payload.campaignClaims;
        lsSet(LS_KEYS.serverClaims, c27State.serverClaims);
        _claimsCache.at = 0; // nouvelles attributions → cache invalidé
      }
      if (payload && Array.isArray(payload.claimRequests)) {
        c27State.requests = payload.claimRequests.map(normalizeRequest);
        lsSet(LS_KEYS.requests, c27State.requests);
      }
      if (payload && Array.isArray(payload.workSchedules)) {
        c27State.schedules = payload.workSchedules;
        lsSet('nateiva_c27_schedules', c27State.schedules);
      }
      if (payload && Array.isArray(payload.geoPlaces)) setServerPlaces(payload.geoPlaces);
      flushPlaces();
      flushPendingRequests();
      flushPendingSchedules();
      invalidateStripCache();
      setTimeout(flushDocQueue, 1500);
    } catch (e) { }
  };

  /* ======================= 3. LISTE PRIORITAIRE 2027 ====================== */
  // Écoles travaillées AVANT la campagne 2027 qui n'ont pas signé :
  // elles forment la liste « à appeler / visiter en premier ».
  var STAGE_ORDER = { chaud: 0, tiede: 1, nouveau: 2, froid: 3, perdu: 4 };
  var STAGE_LABEL = { chaud: '🔥 Chaud', tiede: '🌤 Tiède', nouveau: '✨ Nouveau', froid: '❄️ Froid', perdu: '⛔ Perdu' };

  function buildPriorityList() {
    if (typeof buildSchoolRecords !== 'function') return [];
    var raws = fullRows(), fups = fullFups();
    var recs = buildSchoolRecords(raws, fups);
    var claims = getClaimsMap();
    // Écoles ayant eu de l'activité AVANT la campagne 2027 : elles restent dans
    // la liste tant qu'elles n'ont pas signé, même après une saisie 2027 (la
    // pastille Attribution montre alors qui s'en occupe).
    var preKeys = {};
    raws.forEach(function (r) { var m = tsMs(r.t); if (m != null && m < START_MS) { var k = schoolKey(r.n); if (k) preKeys[k] = 1; } });
    fups.forEach(function (f) { var m = tsMs(f.Timestamp); if (m != null && m < START_MS) { var k = schoolKey(f.SchoolName); if (k) preKeys[k] = 1; } });
    return recs.filter(function (r) {
      if (!r || !r.schoolName) return false;
      if (r.stage === 'gagne') return false;                        // déjà signée → exclue
      var k = r.key || schoolKey(r.schoolName);
      return !!preKeys[k];                                          // travaillée avant 2027
    }).map(function (r) {
      var k = schoolKey(r.schoolName);
      var claim = claims[k] || null;
      var visitWanted = false;
      try { visitWanted = !!(r.callVisit === 'Oui' || (r.nextAction && /visite|visiter|passer|descente/i.test(r.nextAction))); } catch (e) { }
      return {
        key: k, name: r.schoolName, city: r.city || '', stage: r.stage || 'nouveau',
        rate: (r.rate == null ? null : r.rate), phone: r.phone || '', contact: r.contactName || '',
        lastExpert: r.expert || '', lastTouch: r.lastTouch || null,
        daysSince: r.lastTouch ? dayDiff(Date.now(), r.lastTouch.getTime()) : null,
        visitWanted: visitWanted,
        claim: claim
      };
    }).sort(function (a, b) {
      var c = (a.claim ? 1 : 0) - (b.claim ? 1 : 0); // non attribuées d'abord : à prendre
      if (c) return c;
      var s = (STAGE_ORDER[a.stage] != null ? STAGE_ORDER[a.stage] : 9) - (STAGE_ORDER[b.stage] != null ? STAGE_ORDER[b.stage] : 9);
      if (s) return s;
      var r = (b.rate || 0) - (a.rate || 0);
      if (r) return r;
      return (b.lastTouch ? b.lastTouch.getTime() : 0) - (a.lastTouch ? a.lastTouch.getTime() : 0);
    });
  }

  // Pré-remplit le formulaire de saisie avec l'école choisie dans la liste.
  window.c27StartEntry = function (name, city, contact, phone) {
    try {
      var ws = document.querySelector('.nav-btn[data-pane="suivi"]');
      if (ws) ws.click();
      setTimeout(function () {
        if (typeof activateSuiviPanel === 'function') activateSuiviPanel('add', { scroll: true });
        setTimeout(function () {
          var sel = document.getElementById('fuSchool');
          if (!sel) return;
          var matched = false;
          for (var i = 0; i < sel.options.length; i++) {
            if (schoolKey(sel.options[i].value) === schoolKey(name)) { sel.selectedIndex = i; matched = true; break; }
          }
          if (!matched) {
            for (var j = 0; j < sel.options.length; j++) { if (sel.options[j].value === '__other__') { sel.selectedIndex = j; break; } }
            var wrap = document.getElementById('fuSchoolCustomWrap'); if (wrap) wrap.style.display = '';
            var custom = document.getElementById('fuSchoolCustom'); if (custom) custom.value = name;
          }
          if (city) { var c = document.getElementById('fuCity'); if (c) c.value = city; }
          if (contact) { var ct = document.getElementById('fuContact'); if (ct && !ct.value) ct.value = contact; }
          if (phone) { var ph = document.getElementById('fuPhone'); if (ph && !ph.value) ph.value = phone; }
          if (typeof sel.onchange === 'function') sel.onchange();
          markFormOpened();
          if (typeof updateSchoolOwnershipNotice === 'function') updateSchoolOwnershipNotice();
        }, 120);
      }, 60);
    } catch (e) { }
  };
  window.c27RequestClaim = function (name) { requestClaim(name); };
  window.c27Decide = function (id, decision) { decideRequest(id, decision); };

  /* ======================= 4. MOTEUR SCORE DE CONFIANCE =================== */
  function computeTrust(scopeAll) {
    var fups = fullFups();
    var entries = fups.filter(function (f) {
      if (!f || !f.Timestamp || !f.Expert) return false;
      return scopeAll ? true : inCampaign(f.Timestamp);
    }).map(function (f) {
      var geo = readEntryGeo(f);
      return {
        id: f.ID || '', ts: tsMs(f.Timestamp), tsIso: f.Timestamp,
        expert: canonicalPersonName(f.Expert), school: f.SchoolName || '', key: schoolKey(f.SchoolName),
        type: f.FollowupType || '', phone: (typeof digitsOnly === 'function') ? digitsOnly(f.ContactPhone) : String(f.ContactPhone || ''),
        city: f.City || '', geo: geo, flags: [],
        photoFlag: (function () { var m = entryMetaOf(f); if (m.photoReview === 'rejected') return 'rejected'; if (m.photoReviewNeeded === '1' && m.photoReview !== 'ok') return 'pending'; return ''; })(),
        photoBy: (function () { var m = entryMetaOf(f); return m.photoReviewBy || ''; })()
      };
    }).filter(function (e) { return e.ts != null; });
    entries.sort(function (a, b) { return a.ts - b.ts; });

    var T = CFG.TRUST;
    // — Téléphones dupliqués (tous experts confondus)
    var phoneSchools = {};
    entries.forEach(function (e) {
      if (!e.phone || e.phone.length < 8) return;
      (phoneSchools[e.phone] = phoneSchools[e.phone] || new Set()).add(e.key);
    });
    // — Par expert : clusters, déplacements, rafales
    var byExpert = {};
    entries.forEach(function (e) { (byExpert[e.expert] = byExpert[e.expert] || []).push(e); });

    entries.forEach(function (e) {
      var isField = e.type === 'VISIT' || e.type === 'PROSPECTION';
      // GPS attendu uniquement pour les saisies de la campagne 2027 (le module
      // de capture n'existait pas avant) et pour les actions terrain.
      if (isField && inCampaign(e.tsIso)) {
        if (!e.geo || !e.geo.has) e.flags.push({ t: 'noGps', m: 'Visite terrain sans position GPS' });
        else if (e.geo.acc != null && e.geo.acc > T.clusterMeters) e.flags.push({ t: 'lowAcc', m: 'Précision GPS faible (' + Math.round(e.geo.acc) + ' m — position réseau)' });
        if (e.geo && e.geo.mock) e.flags.push({ t: 'travel', m: 'Position simulée détectée (mock location)' });
      }
      if (e.geo && e.geo.fillSecs != null) {
        if (isField && e.geo.fillSecs < T.fastVisitSecs) e.flags.push({ t: 'fast', m: 'Formulaire visite rempli en ' + Math.round(e.geo.fillSecs) + ' s (< ' + T.fastVisitSecs + ' s)' });
        else if (e.type === 'CALL' && e.geo.fillSecs < T.fastCallSecs) e.flags.push({ t: 'fast', m: 'Formulaire appel rempli en ' + Math.round(e.geo.fillSecs) + ' s (< ' + T.fastCallSecs + ' s)' });
      }
      if (e.phone && phoneSchools[e.phone] && phoneSchools[e.phone].size >= T.dupPhoneSchools) {
        e.flags.push({ t: 'dupPhone', m: 'Téléphone ' + e.phone + ' utilisé sur ' + phoneSchools[e.phone].size + ' écoles différentes' });
      }
      var h = new Date(e.ts).getHours();
      if (h >= T.nightStart || h < T.nightEnd) e.flags.push({ t: 'night', m: 'Saisie nocturne (' + h + 'h)' });
      if (e.photoFlag) e.flags.push({ t: 'photoFlag', m: e.photoFlag === 'rejected' ? 'Photo REJETÉE par ' + (e.photoBy || 'un admin') + ' après vérification' : 'Nom de l\'école non reconnu sur la photo (en attente de vérification)' });
      if (PHONE_TYPES[e.type] && inCampaign(e.tsIso)) {
        var dts = e.tsIso ? String(e.tsIso).slice(0, 10) : '';
        if (dts && dayTypeFor(e.expert, dts) === 'field') {
          e.flags.push({ t: 'callFieldDay', m: 'Prospection téléphonique un jour TERRAIN (' + new Date(e.ts).toLocaleDateString('fr-FR') + ')' });
        }
      }
      if (PHONE_TYPES[e.type] && e.geo && e.geo.has) {
        var knownPos = schoolGpsIndex()[e.key];
        if (knownPos && knownPos.isVisit) {
          var kmAway = kmBetween({ lat: e.geo.lat, lng: e.geo.lng }, { lat: knownPos.lat, lng: knownPos.lng });
          if (kmAway * 1000 <= 250) e.flags.push({ t: 'fieldAsPhone', m: 'Appel enregistré depuis l\'école même (' + Math.round(kmAway * 1000) + ' m) — visite déclarée comme appel ?' });
        }
      }
    });

    Object.keys(byExpert).forEach(function (name) {
      var list = byExpert[name];
      // Clusters : 2 écoles différentes à < clusterMeters dans la fenêtre
      for (var i = 0; i < list.length; i++) {
        var a = list[i];
        if (!a.geo || !a.geo.has) continue;
        for (var j = i + 1; j < list.length; j++) {
          var b = list[j];
          if (!b.geo || !b.geo.has) continue;
          if (Math.abs(b.ts - a.ts) > T.clusterWindowMin * 60000) break;
          if (a.key === b.key) continue;
          var km = kmBetween({ lat: a.geo.lat, lng: a.geo.lng }, { lat: b.geo.lat, lng: b.geo.lng });
          if (km * 1000 <= T.clusterMeters) {
            var msg = '2 écoles différentes saisies au même endroit (' + Math.round(km * 1000) + ' m d\'écart, ' + Math.round(Math.abs(b.ts - a.ts) / 60000) + ' min)';
            a.flags.push({ t: 'cluster', m: msg + ' — avec « ' + b.school + ' »' });
            b.flags.push({ t: 'cluster', m: msg + ' — avec « ' + a.school + ' »' });
          }
        }
      }
      // Déplacement impossible : vitesse entre 2 saisies géolocalisées consécutives
      var prev = null;
      list.forEach(function (e) {
        if (!e.geo || !e.geo.has) return;
        if (prev) {
          var hours = (e.ts - prev.ts) / 3600000;
          if (hours > 0) {
            var km = kmBetween({ lat: prev.geo.lat, lng: prev.geo.lng }, { lat: e.geo.lat, lng: e.geo.lng });
            if (km >= T.travelMinKm && (km / hours) > T.travelKmh) {
              e.flags.push({ t: 'travel', m: 'Déplacement impossible : ' + km.toFixed(1) + ' km en ' + Math.round(hours * 60) + ' min (' + Math.round(km / hours) + ' km/h) depuis « ' + prev.school + ' »' });
            }
          }
        }
        prev = e;
      });
      // Rafales : > burstCount saisies en burstWindowMin
      for (var s = 0; s < list.length; s++) {
        var cnt = 1;
        for (var t2 = s + 1; t2 < list.length && list[t2].ts - list[s].ts <= T.burstWindowMin * 60000; t2++) cnt++;
        if (cnt > T.burstCount) {
          for (var u = s; u < s + cnt && u < list.length; u++) {
            if (!list[u].flags.some(function (fl) { return fl.t === 'burst'; })) {
              list[u].flags.push({ t: 'burst', m: cnt + ' saisies en ' + T.burstWindowMin + ' min (rafale — saisie de bureau probable)' });
            }
          }
        }
      }
    });

    // Agrégation par prospecteur → score sur 100.
    var W = T.weights;
    var report = Object.keys(byExpert).map(function (name) {
      var list = byExpert[name];
      var counts = { noGps: 0, lowAcc: 0, cluster: 0, travel: 0, fast: 0, burst: 0, dupPhone: 0, night: 0, photoFlag: 0, callFieldDay: 0, fieldAsPhone: 0 };
      var flagged = 0;
      list.forEach(function (e) {
        if (e.flags.length) flagged++;
        var seen = {};
        e.flags.forEach(function (fl) { if (!seen[fl.t]) { counts[fl.t] = (counts[fl.t] || 0) + 1; seen[fl.t] = 1; } });
      });
      var n = list.length || 1;
      var score = 100;
      Object.keys(W).forEach(function (k) { score -= W[k] * ((counts[k] || 0) / n); });
      score = Math.max(0, Math.round(score));
      var gpsCovered = list.filter(function (e) { return (e.type === 'VISIT' || e.type === 'PROSPECTION') && inCampaign(e.tsIso); });
      var gpsOk = gpsCovered.filter(function (e) { return e.geo && e.geo.has; }).length;
      return {
        expert: name, entries: list.length, flagged: flagged, counts: counts, score: score,
        gpsRate: gpsCovered.length ? Math.round(100 * gpsOk / gpsCovered.length) : null,
        flaggedEntries: list.filter(function (e) { return e.flags.length; })
          .sort(function (a, b) { return b.flags.length - a.flags.length; }).slice(0, 40)
      };
    }).sort(function (a, b) { return b.score - a.score || b.entries - a.entries; });

    return { report: report, totalEntries: entries.length, scopeAll: scopeAll };
  }

  function scoreBadge(score) {
    var cls = score >= 85 ? 'c27-sc-good' : score >= 70 ? 'c27-sc-ok' : score >= 50 ? 'c27-sc-warn' : 'c27-sc-bad';
    var lab = score >= 85 ? 'Fiable' : score >= 70 ? 'Correct' : score >= 50 ? 'À surveiller' : 'Alerte';
    return '<span class="c27-score ' + cls + '"><b>' + score + '</b><i>/100 · ' + lab + '</i></span>';
  }

  /* ======================= 5. PILOTAGE — KPI YoY + INSIGHTS IA ============ */
  function computeYoY(fupsIn, rawsIn) {
    var fups = fupsIn || fullFups();
    var raws = rawsIn || fullRows();
    var prevFups = fups.filter(function (f) { return !inCampaign(f.Timestamp); });
    var curFups = fups.filter(function (f) { return inCampaign(f.Timestamp); });
    var prevRaws = raws.filter(function (r) { var m = tsMs(r.t); return m != null && m < START_MS; });
    var curRaws = raws.filter(function (r) { var m = tsMs(r.t); return m != null && m >= START_MS; });

    // Alignement « à période équivalente » : si la campagne 2027 a N jours
    // d'activité, on compare aux N premiers jours d'activité de la campagne
    // précédente (démarrée à sa première saisie).
    var prevStartMs = null;
    prevFups.concat(prevRaws.map(function (r) { return { Timestamp: r.t }; })).forEach(function (x) {
      var m = tsMs(x.Timestamp); if (m != null && (prevStartMs == null || m < prevStartMs)) prevStartMs = m;
    });
    var windowDays = campaignStarted() ? Math.max(1, dayDiff(Date.now(), START_MS)) : 0;
    var prevCutoff = prevStartMs != null ? prevStartMs + windowDays * 86400000 : null;
    var prevWinFups = prevCutoff ? prevFups.filter(function (f) { var m = tsMs(f.Timestamp); return m != null && m < prevCutoff; }) : prevFups;
    var prevWinRaws = prevCutoff ? prevRaws.filter(function (r) { var m = tsMs(r.t); return m != null && m < prevCutoff; }) : prevRaws;

    function metricsOf(rawsX, fupsX, winStart, winEnd) {
      var schools = new Set(), experts = new Set(), calls = 0, visits = 0, cost = 0;
      rawsX.forEach(function (r) { var k = schoolKey(r.n); if (k) schools.add(k); if (r.e) experts.add(canonicalPersonName(r.e)); });
      fupsX.forEach(function (f) {
        var k = schoolKey(f.SchoolName); if (k) schools.add(k);
        if (f.Expert) experts.add(canonicalPersonName(f.Expert));
        if (f.FollowupType === 'CALL') calls++;
        if (f.FollowupType === 'VISIT') visits++;
        cost += Number(f.Cost) || 0;
      });
      var recs = (typeof buildSchoolRecords === 'function') ? buildSchoolRecords(rawsX, fupsX) : [];
      var signed = recs.filter(function (r) {
        if (r.stage !== 'gagne') return false;
        if (!r.closedAt) return true;
        var m = r.closedAt.getTime();
        return (winStart == null || m >= winStart) && (winEnd == null || m < winEnd);
      });
      return {
        entries: rawsX.length + fupsX.length, schools: schools.size, experts: experts.size,
        calls: calls, visits: visits, cost: cost, signed: signed.length,
        conv: schools.size ? (100 * signed.length / schools.size) : 0,
        costPerSign: signed.length ? cost / signed.length : null
      };
    }
    var cur = metricsOf(curRaws, curFups, START_MS, null);
    var prevW = metricsOf(prevWinRaws, prevWinFups, prevStartMs, prevCutoff);
    var prevFull = metricsOf(prevRaws, prevFups, null, START_MS);
    return { cur: cur, prevW: prevW, prevFull: prevFull, windowDays: windowDays, prevStartMs: prevStartMs };
  }

  function deltaChip(cur, prev, goodUp, suffix) {
    if (prev == null || !isFinite(prev)) return '<span class="c27-delta c27-d-na">— réf. indisponible</span>';
    if (prev === 0) return cur > 0 ? '<span class="c27-delta c27-d-up">▲ nouveau</span>' : '<span class="c27-delta c27-d-na">=</span>';
    var pct = Math.round(100 * (cur - prev) / prev);
    var up = pct >= 0;
    var good = goodUp ? up : !up;
    return '<span class="c27-delta ' + (pct === 0 ? 'c27-d-na' : (good ? 'c27-d-up' : 'c27-d-down')) + '">' +
      (pct === 0 ? '=' : (up ? '▲ +' : '▼ ') + pct + '%') + (suffix || '') + '</span>';
  }

  function buildInsights(yoy, trust, priority) {
    var out = [];
    var cur = yoy.cur, prev = yoy.prevW;
    if (!campaignStarted()) {
      out.push({ icon: '🗓', sev: 'info', title: 'Campagne ' + CFG.YEAR + ' pas encore ouverte', text: 'Le pilotage comparatif s\'activera automatiquement le ' + new Date(START_MS).toLocaleDateString('fr-FR') + '. En attendant, la liste prioritaire ci-contre contient ' + _fmt(priority.length) + ' écoles non signées à rappeler dès l\'ouverture.' });
    } else {
      if (prev.entries > 0) {
        var pace = prev.entries ? Math.round(100 * cur.entries / prev.entries) : null;
        out.push({
          icon: pace >= 100 ? '🚀' : '🐢', sev: pace >= 100 ? 'good' : 'warn',
          title: pace >= 100 ? 'Rythme supérieur à ' + CFG.PREV_LABEL : 'Rythme en retrait vs ' + CFG.PREV_LABEL,
          text: 'À J+' + yoy.windowDays + ', la campagne compte ' + _fmt(cur.entries) + ' saisies contre ' + _fmt(prev.entries) + ' à période équivalente l\'an dernier (' + pace + '% du rythme). Calcul : saisies 2027 depuis le 1er janvier ÷ saisies de la campagne précédente sur ses ' + yoy.windowDays + ' premiers jours d\'activité.'
        });
      }
      if (cur.schools > 0 && yoy.windowDays >= 7) {
        var runRate = cur.signed / Math.max(1, yoy.windowDays);
        var proj = Math.round(runRate * 365);
        out.push({ icon: '📈', sev: 'info', title: 'Projection annuelle : ~' + _fmt(proj) + ' signatures', text: 'Calcul : ' + cur.signed + ' signature(s) en ' + yoy.windowDays + ' jours → ' + runRate.toFixed(2) + '/jour × 365. La campagne précédente avait signé ' + _fmt(yoy.prevFull.signed) + ' école(s) au total.' });
      }
      if (cur.calls + cur.visits > 0) {
        var ratio = cur.visits ? (cur.calls / cur.visits).toFixed(1) : '∞';
        out.push({ icon: '🔀', sev: 'info', title: ratio === '∞' || cur.visits === 0 ? 'Aucune visite terrain enregistrée' : ratio + ' appels pour 1 visite', text: 'La signature vient rarement sans visite : surveillez la conversion appel → visite. ' + _fmt(cur.calls) + ' appels · ' + _fmt(cur.visits) + ' visites sur la campagne.' });
      }
    }
    var hot = priority.filter(function (p) { return p.stage === 'chaud' && !p.claim; });
    if (hot.length) {
      out.push({ icon: '🔥', sev: 'good', title: hot.length + ' école(s) chaude(s) non attribuée(s)', text: 'Des écoles proches de signer l\'an dernier n\'ont encore aucun propriétaire ' + CFG.YEAR + ' : à attribuer en priorité — ' + hot.slice(0, 3).map(function (p) { return '« ' + p.name + ' »'; }).join(', ') + (hot.length > 3 ? '…' : '') + '.' });
    }
    var risky = (trust.report || []).filter(function (r) { return r.score < 70 && r.entries >= 5; });
    if (risky.length) {
      out.push({ icon: '🛡', sev: 'warn', title: 'Confiance : ' + risky.length + ' prospecteur(s) à vérifier', text: risky.map(function (r) { return r.expert + ' (' + r.score + '/100)'; }).join(' · ') + ' — détails dans l\'onglet Confiance. Un score < 70 signifie que plusieurs saisies présentent des signaux (GPS manquant, rafales, doublons…).' });
    }
    var pending = (c27State.requests || []).filter(function (r) { return r.status === 'pending'; });
    if (pending.length) {
      out.push({ icon: '🙋', sev: 'warn', title: pending.length + ' demande(s) d\'attribution en attente', text: 'Des membres attendent votre décision dans l\'onglet Attributions.' });
    }
    if (!out.length) out.push({ icon: '🤖', sev: 'info', title: 'Pas encore assez de données', text: 'Les insights se généreront automatiquement dès les premières saisies de la campagne.' });
    return out;
  }

  /* ======================= 6. INTERFACE — PANE « 2027 » =================== */
  var CSS = ''
    + '#p-c27,#p-carte{--c27-gold:#B08D2F;--c27-gold-soft:#F7F1E3;}'
    + '#p-c27 .c27-wrap{max-width:1180px;margin:0 auto;padding:8px 4px 64px}'
    + '#p-c27 .c27-hero{padding:34px 36px;border-radius:20px;background:linear-gradient(135deg,var(--g950),#2A2419 70%,#3B301A);color:#FAF7EF;position:relative;overflow:hidden;margin-bottom:22px}'
    + '#p-c27 .c27-hero:before{content:"";position:absolute;inset:0;background:radial-gradient(600px 220px at 85% -20%,rgba(176,141,47,.35),transparent 70%)}'
    + '#p-c27 .c27-hero .k{font-family:"JetBrains Mono",monospace;font-size:11px;letter-spacing:.22em;text-transform:uppercase;color:#CBB46A;margin-bottom:10px}'
    + '#p-c27 .c27-hero h2{font-family:"Fraunces",serif;font-size:clamp(28px,4vw,44px);font-weight:600;letter-spacing:-.02em;margin:0 0 10px;line-height:1.05}'
    + '#p-c27 .c27-hero p{max-width:640px;font-size:14px;line-height:1.65;color:#D9D2C0;margin:0}'
    + '#p-c27 .c27-tabs{display:flex;gap:8px;flex-wrap:wrap;margin:0 0 22px}'
    + '#p-c27 .c27-tab{border:1px solid var(--g200);background:var(--paper);border-radius:999px;padding:10px 18px;font-size:13px;font-weight:600;cursor:pointer;color:var(--g700);transition:all .18s}'
    + '#p-c27 .c27-tab:hover{border-color:var(--c27-gold);color:var(--g900)}'
    + '#p-c27 .c27-tab.act{background:var(--g900);color:#F4EBD6;border-color:var(--g900);box-shadow:0 6px 18px rgba(0,0,0,.14)}'
    + '#p-c27 .c27-card{background:var(--paper);border:1px solid var(--g200);border-radius:18px;padding:26px 28px;margin-bottom:20px;box-shadow:0 1px 2px rgba(0,0,0,.03)}'
    + '#p-c27 .c27-card h3{font-family:"Fraunces",serif;font-size:21px;font-weight:600;margin:0 0 4px;letter-spacing:-.01em}'
    + '#p-c27 .c27-sub{font-size:12.5px;color:var(--g500);margin:0 0 18px;line-height:1.55}'
    + '#p-c27 .c27-klabel{font-family:"JetBrains Mono",monospace;font-size:10px;letter-spacing:.18em;text-transform:uppercase;color:var(--c27-gold);margin-bottom:6px}'
    + '#p-c27 .c27-tiles{display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:14px;margin:6px 0 10px}'
    + '#p-c27 .c27-tile{border:1px solid var(--g200);border-radius:14px;padding:16px 18px;background:linear-gradient(180deg,var(--paper),var(--g50))}'
    + '#p-c27 .c27-tile .v{font-family:"Fraunces",serif;font-size:30px;font-weight:600;letter-spacing:-.02em;line-height:1.1}'
    + '#p-c27 .c27-tile .l{font-size:12px;color:var(--g500);margin-top:3px}'
    + '#p-c27 .c27-delta{display:inline-block;font-family:"JetBrains Mono",monospace;font-size:11px;margin-top:8px;padding:3px 8px;border-radius:6px}'
    + '#p-c27 .c27-d-up{background:#ECFDF5;color:var(--green)}#p-c27 .c27-d-down{background:#FEF2F2;color:var(--red)}#p-c27 .c27-d-na{background:var(--g100);color:var(--g500)}'
    + '#p-c27 .c27-filters{display:flex;gap:10px;flex-wrap:wrap;margin-bottom:16px}'
    + '#p-c27 .c27-filters select,#p-c27 .c27-filters input{border:1px solid var(--g200);border-radius:10px;padding:9px 12px;font-size:13px;background:var(--paper);min-width:150px}'
    + '#p-c27 table.c27-tbl{width:100%;border-collapse:collapse;font-size:13px}'
    + '#p-c27 table.c27-tbl th{text-align:left;font-family:"JetBrains Mono",monospace;font-size:10px;letter-spacing:.14em;text-transform:uppercase;color:var(--g500);padding:10px 12px;border-bottom:1px solid var(--g200);white-space:nowrap}'
    + '#p-c27 table.c27-tbl td{padding:12px;border-bottom:1px solid var(--g100);vertical-align:middle}'
    + '#p-c27 table.c27-tbl tr:hover td{background:var(--c27-gold-soft)}'
    + '#p-c27 .c27-school{font-weight:600;color:var(--g900)}'
    + '#p-c27 .c27-muted{color:var(--g500);font-size:12px}'
    + '#p-c27 .c27-chip{display:inline-block;padding:3px 10px;border-radius:999px;font-size:11.5px;font-weight:600;white-space:nowrap}'
    + '#p-c27 .c27-chip.chaud{background:#FEF2F2;color:#B91C1C}#p-c27 .c27-chip.tiede{background:#FFF7ED;color:#C2410C}'
    + '#p-c27 .c27-chip.nouveau{background:#EFF6FF;color:#1D4ED8}#p-c27 .c27-chip.froid{background:var(--g100);color:var(--g600)}'
    + '#p-c27 .c27-chip.perdu{background:var(--g100);color:var(--g500);text-decoration:line-through}'
    + '#p-c27 .c27-chip.libre{background:#ECFDF5;color:var(--green)}'
    + '#p-c27 .c27-chip.pris{background:var(--c27-gold-soft);color:var(--c27-gold)}'
    + '#p-c27 .c27-chip.pend{background:#FFF7ED;color:#C2410C}#p-c27 .c27-chip.appr{background:#ECFDF5;color:var(--green)}#p-c27 .c27-chip.deni{background:#FEF2F2;color:var(--red)}'
    + '#p-c27 .c27-act{display:inline-flex;align-items:center;gap:6px;border:1px solid var(--g200);background:var(--paper);border-radius:9px;padding:7px 11px;font-size:12px;font-weight:600;cursor:pointer;text-decoration:none;color:var(--g800);margin:2px;transition:all .15s}'
    + '#p-c27 .c27-act:hover{border-color:var(--c27-gold);background:var(--c27-gold-soft)}'
    + '#p-c27 .c27-act.primary{background:var(--g900);color:#F4EBD6;border-color:var(--g900)}'
    + '#p-c27 .c27-act.primary:hover{background:var(--g800)}'
    + '.c27-ask-btn{margin-top:8px;border:1px solid #B08D2F;background:#F7F1E3;color:#7A5F1C;border-radius:9px;padding:8px 14px;font-size:12.5px;font-weight:700;cursor:pointer}'
    + '#p-c27 .c27-ins{display:grid;grid-template-columns:repeat(auto-fill,minmax(310px,1fr));gap:14px}'
    + '#p-c27 .c27-in{border:1px solid var(--g200);border-left:4px solid var(--g300);border-radius:14px;padding:16px 18px;background:var(--paper)}'
    + '#p-c27 .c27-in.good{border-left-color:var(--green)}#p-c27 .c27-in.warn{border-left-color:var(--saffron)}#p-c27 .c27-in.info{border-left-color:var(--c27-gold)}'
    + '#p-c27 .c27-in b{display:block;font-size:14px;margin-bottom:5px}'
    + '#p-c27 .c27-in span{font-size:12.5px;color:var(--g600);line-height:1.6}'
    + '#p-c27 .c27-score{display:inline-flex;align-items:baseline;gap:4px;padding:5px 12px;border-radius:999px;font-size:15px}'
    + '#p-c27 .c27-score i{font-style:normal;font-size:10.5px;opacity:.75}'
    + '#p-c27 .c27-sc-good{background:#ECFDF5;color:var(--green)}#p-c27 .c27-sc-ok{background:#F0FDF4;color:#4D7C0F}'
    + '#p-c27 .c27-sc-warn{background:#FFF7ED;color:#C2410C}#p-c27 .c27-sc-bad{background:#FEF2F2;color:var(--red)}'
    + '#p-c27 .c27-bar{height:7px;border-radius:99px;background:var(--g100);overflow:hidden;margin-top:6px}'
    + '#p-c27 .c27-bar>i{display:block;height:100%;border-radius:99px;background:linear-gradient(90deg,#B08D2F,#D4AF37)}'
    + '#p-c27 details.c27-det{margin-top:8px}'
    + '#p-c27 details.c27-det summary{cursor:pointer;font-size:12px;color:var(--g500);font-weight:600}'
    + '#p-c27 .c27-flag{font-size:12px;padding:7px 10px;border-radius:9px;background:var(--g50);border:1px solid var(--g100);margin-top:6px;line-height:1.5}'
    + '#p-c27 .c27-empty{padding:44px 20px;text-align:center;color:var(--g400);font-size:13.5px}'
    + '#p-c27 .c27-note{font-size:11.5px;color:var(--g400);line-height:1.6;margin-top:14px;border-top:1px dashed var(--g200);padding-top:12px}'
    + '.c27-maplabel{background:rgba(255,255,255,.92);border:1px solid #D6D3D1;border-radius:7px;padding:2px 7px;font:600 10.5px "DM Sans",sans-serif;color:#1C1917;box-shadow:0 1px 4px rgba(0,0,0,.18);white-space:nowrap}'
    + '.c27-maplabel-osm{border-color:#F59E0B;color:#92400E}'
    + '.c27-maplabel:before{display:none}'
    + '@media(max-width:720px){#p-c27 .c27-hero{padding:24px 20px}#p-c27 .c27-card{padding:18px 16px}#p-c27 .c27-wrap{padding-bottom:110px}}';

  function injectCss() {
    if (document.getElementById('c27-style')) return;
    var st = document.createElement('style');
    st.id = 'c27-style';
    // Les mêmes styles s'appliquent à la page 🚀 2027 et à la page 🗺 Carte.
    st.textContent = CSS + CSS.split('#p-c27').join('#p-carte');
    document.head.appendChild(st);
  }

  var _filters = { city: '', stage: '', q: '', free: '' };

  function repaint() {
    var pane = document.getElementById('p-c27');
    if (pane && pane.classList.contains('act')) rC27();
    else if (window._paneDirty) window._paneDirty.c27 = true;
    var paneC = document.getElementById('p-carte');
    if (paneC && paneC.classList.contains('act') && typeof window.rCarte === 'function') window.rCarte();
    else if (window._paneDirty) window._paneDirty.carte = true;
  }

  function currentTab() { return lsGet(LS_KEYS.tab, 'list'); }
  window.c27SetTab = function (t) { lsSet(LS_KEYS.tab, t); rC27(); };
  window.c27SetFilter = function (k, v) { _filters[k] = v; rC27(); };
  window.c27SetTrustScope = function (v) { lsSet(LS_KEYS.trustScope, v); rC27(); };

  function rC27() {
    injectCss();
    var el = document.getElementById('p-c27');
    if (!el) return;
    if (!window.currentUser) {
      el.innerHTML = '<div class="c27-wrap"><div class="c27-card c27-empty">Connectez-vous pour accéder à la Campagne ' + CFG.YEAR + '.</div></div>';
      return;
    }
    var admin = (typeof canSeeAllData === 'function') && canSeeAllData(window.currentUser);
    var superA = (typeof isSuperAdmin === 'function') && isSuperAdmin(window.currentUser);
    var tab = currentTab();
    if ((tab === 'pilot' || tab === 'trust' || tab === 'plan' || tab === 'team') && !admin) tab = 'list';

    var priority = buildPriorityList();
    var claims = getClaimsMap();
    var myClaims = Object.keys(claims).map(function (k) { return Object.assign({ key: k }, claims[k]); })
      .filter(function (c) { return samePerson(c.owner, _me()); });

    var h = '<div class="c27-wrap">';
    h += '<div class="c27-hero"><div class="k">NATEIVA · Prospection — nouveau départ</div>'
      + '<h2>Campagne <span style="color:#D4AF37">' + CFG.YEAR + '</span></h2>'
      + '<p>Repartez de zéro, en commençant par les <b>' + _fmt(priority.length) + ' écoles</b> prospectées les années précédentes qui n\'ont pas signé. '
      + 'Première saisie ' + CFG.YEAR + ' sur une école = l\'école vous est attribuée pour la campagne. Position GPS (Global Positioning System) capturée automatiquement à chaque saisie.</p></div>';

    var myDay = myDayTypeToday();
    if (myDay) h += '<div style="margin:-6px 0 14px">' + dayTypeChip(myDay) + '</div>';
    h += '<div class="c27-tabs">'
      + tabBtn('list', '📞 Liste prioritaire', tab)
      + tabBtn('pipe', '📈 Pipeline', tab)
      + tabBtn('signed', '🏆 Signées', tab)
      + tabBtn('claims', '👑 Attributions & demandes', tab)
      + (admin ? tabBtn('team', '👥 Mon équipe', tab) : '')
      + (admin ? tabBtn('plan', '🗓 Planning', tab) : '')
      + (admin ? tabBtn('pilot', '📊 Pilotage & IA', tab) : '')
      + (admin ? tabBtn('trust', '🛡 Score de confiance', tab) : '')
      + (isGeoAdmin() ? tabBtn('places', '📍 Villes & quartiers', tab) : '')
      + '</div>';

    if (tab === 'map') tab = 'list'; // la carte est désormais sa propre page 🗺
    if (tab === 'list') h += renderPriorityTab(priority, admin);
    else if (tab === 'signed') h += renderSignedTab();
    else if (tab === 'pipe') h += renderPipelineTab();
    else if (tab === 'claims') h += renderClaimsTab(myClaims, superA, admin);
    else if (tab === 'team') h += renderTeamTab();
    else if (tab === 'plan') h += renderPlanningTab();
    else if (tab === 'pilot') h += renderPilotTab(priority);
    else if (tab === 'trust') h += renderTrustTab();
    else if (tab === 'places') h += isGeoAdmin() ? renderPlacesTab() : '';

    h += '</div>';
    el.innerHTML = h;
  }
  window.rC27 = rC27;

  // 🗺 Page Carte — distincte de 🚀 2027 : ici la GÉOGRAPHIE (toutes les
  // écoles — les nôtres + Internet —, zones de prospection, tournées GPS).
  // 🚀 2027 reste la CAMPAGNE : qui appelle quelle école, attributions,
  // planning, pilotage, confiance.
  function rCarte() {
    injectCss();
    var el = document.getElementById('p-carte');
    if (!el) return;
    if (!window.currentUser) {
      el.innerHTML = '<div class="c27-wrap"><div class="c27-card c27-empty">Connectez-vous pour accéder à la carte des écoles.</div></div>';
      return;
    }
    var admin = (typeof canSeeAllData === 'function') && canSeeAllData(window.currentUser);
    var h = '<div class="c27-wrap" id="p-c27-carte-scope">'
      + '<div class="c27-hero" style="padding:22px 26px;margin-bottom:16px"><div class="k">NATEIVA · Géographie</div>'
      + '<h2 style="font-size:clamp(22px,3vw,32px)">🗺 Carte des <span style="color:#D4AF37">écoles</span></h2>'
      + '<p>Toutes les écoles sur le terrain : <b style="color:#9CA3AF">● grises</b> prospectées par NATEIVA, <b style="color:#F87171">● rouges</b> signées, <b style="color:#FCD34D">● jaunes</b> trouvées sur Internet. Zones de prospection, tournées GPS et répertoire par quartier. Pour les appels, attributions et le pilotage, voyez la page 🚀 2027.</p></div>';
    h += renderMapTab(admin);
    h += '</div>';
    el.innerHTML = h;
    setTimeout(initMap, 60);
  }
  window.rCarte = rCarte;

  function tabBtn(key, label, act) {
    return '<button class="c27-tab' + (act === key ? ' act' : '') + '" onclick="c27SetTab(\'' + key + '\')">' + label + '</button>';
  }

  /* ---------- Onglet 1 : Liste prioritaire ---------- */
  function renderPriorityTab(priority, admin) {
    var cities = {};
    priority.forEach(function (p) { if (p.city) cities[p.city] = 1; });
    var list = priority.filter(function (p) {
      if (_filters.city && p.city !== _filters.city) return false;
      if (_filters.stage && p.stage !== _filters.stage) return false;
      if (_filters.free === 'libre' && p.claim) return false;
      if (_filters.free === 'pris' && !p.claim) return false;
      if (_filters.q && normalizeText(p.name).indexOf(normalizeText(_filters.q)) === -1) return false;
      return true;
    });
    var shown = list.slice(0, 250);
    var h = '<div style="margin:0 0 16px"><button class="c27-act primary" style="width:100%;justify-content:center;padding:14px;font-size:14.5px" onclick="c27OpenMap()">🗺 Ouvrir la carte des écoles — voir les écoles autour de vous</button></div>';
    h += '<div class="c27-card">'
      + '<div class="c27-klabel">À appeler · à visiter en premier</div>'
      + '<h3>Écoles non signées des campagnes précédentes</h3>'
      + '<p class="c27-sub">Toutes les écoles travaillées avant le ' + new Date(START_MS).toLocaleDateString('fr-FR') + ' sans signature, classées des plus chaudes aux plus froides (puis par taux d\'intérêt et dernier contact). Saisir une note dessus en ' + CFG.YEAR + ' vous l\'attribue.</p>';
    h += '<div class="c27-filters">'
      + '<select onchange="c27SetFilter(\'city\',this.value)"><option value="">Toutes les villes</option>' + Object.keys(cities).sort().map(function (c) { return '<option' + (_filters.city === c ? ' selected' : '') + ' value="' + _attr(c) + '">' + _esc(typeof getCityLabel === 'function' ? getCityLabel(c) : c) + '</option>'; }).join('') + '</select>'
      + '<select onchange="c27SetFilter(\'stage\',this.value)"><option value="">Tous les statuts</option>' + Object.keys(STAGE_LABEL).map(function (s) { return '<option' + (_filters.stage === s ? ' selected' : '') + ' value="' + s + '">' + STAGE_LABEL[s] + '</option>'; }).join('') + '</select>'
      + '<select onchange="c27SetFilter(\'free\',this.value)"><option value="">Attribuées & libres</option><option value="libre"' + (_filters.free === 'libre' ? ' selected' : '') + '>🟢 Libres uniquement</option><option value="pris"' + (_filters.free === 'pris' ? ' selected' : '') + '>👑 Déjà attribuées</option></select>'
      + '<input type="search" placeholder="Rechercher une école…" value="' + _attr(_filters.q) + '" oninput="c27SetFilter(\'q\',this.value)">'
      + (admin ? '<button class="c27-act" onclick="c27ExportPriority()">⬇️ Export CSV</button>' : '')
      + '</div>';
    if (!shown.length) {
      h += '<div class="c27-empty">Aucune école ne correspond à ces filtres.</div>';
    } else {
      h += '<div style="overflow-x:auto"><table class="c27-tbl"><thead><tr>'
        + '<th>École</th><th>Ville</th><th>Pipeline</th><th>Dernier contact</th><th>Attribution ' + CFG.YEAR + '</th><th>Actions</th>'
        + '</tr></thead><tbody>';
      shown.forEach(function (p) {
        var claimCell = p.claim
          ? '<span class="c27-chip pris">👑 ' + _esc(p.claim.owner) + '</span>'
          : '<span class="c27-chip libre">🟢 Libre</span>';
        var mine = p.claim && samePerson(p.claim.owner, _me());
        var acts = '';
        if (p.phone && typeof phoneHref === 'function') acts += '<a class="c27-act" href="' + _attr(phoneHref(p.phone)) + '">📞 Appeler</a>';
        if (p.phone && typeof whatsappHref === 'function') acts += '<a class="c27-act" target="_blank" rel="noopener" href="' + _attr(whatsappHref(p.phone)) + '">💬</a>';
        if (!p.claim || mine) acts += '<button class="c27-act primary" onclick="c27StartEntry(' + jsArg(p.name) + ',' + jsArg(p.city) + ',' + jsArg(p.contact) + ',' + jsArg(p.phone) + ')">✍️ Saisir</button>';
        else if (!myPendingRequest(p.name)) acts += '<button class="c27-act" onclick="c27RequestClaim(' + jsArg(p.name) + ')">🙋 Demander</button>';
        else acts += '<span class="c27-chip pend">⏳ Demande envoyée</span>';
        h += '<tr><td><div class="c27-school">' + _esc(p.name) + '</div>'
          + '<div class="c27-muted">' + _esc(p.contact || '') + (p.phone ? ' · ' + _esc(p.phone) : '') + (p.visitWanted ? ' · <b style="color:#C2410C">🚶 visite souhaitée</b>' : '') + '</div></td>'
          + '<td>' + _esc(typeof getCityLabel === 'function' ? getCityLabel(p.city) : p.city) + '</td>'
          + '<td><span class="c27-chip ' + p.stage + '">' + (STAGE_LABEL[p.stage] || p.stage) + '</span>' + (p.rate != null ? '<div class="c27-muted">taux ' + p.rate + '%</div>' : '') + '</td>'
          + '<td>' + (p.lastTouch ? p.lastTouch.toLocaleDateString('fr-FR') : '—') + (p.daysSince != null ? '<div class="c27-muted">il y a ' + p.daysSince + ' j · ' + _esc(p.lastExpert) + '</div>' : '') + '</td>'
          + '<td>' + claimCell + '</td><td style="white-space:nowrap">' + acts + '</td></tr>';
      });
      h += '</tbody></table></div>';
      if (list.length > shown.length) h += '<div class="c27-muted" style="margin-top:12px">' + _fmt(list.length - shown.length) + ' écoles supplémentaires — affinez les filtres.</div>';
    }
    h += '<div class="c27-note">Classement : écoles libres (non attribuées) d\'abord, puis Chaud → Tiède → Nouveau → Froid → Perdu, puis taux d\'intérêt décroissant, puis contact le plus récent. Une école reste listée tant qu\'elle n\'a pas signé ; dès qu\'elle signe, elle sort de la liste. « Taux » = dernier taux d\'intérêt relevé (0–100 %). Une école « Perdue » reste listée : nouvelle année scolaire, nouveau budget.</div>';
    h += '</div>';
    return h;
  }
  function jsArg(v) { return '\'' + String(v == null ? '' : v).replace(/\\/g, '\\\\').replace(/'/g, '\\\'').replace(/"/g, '&quot;') + '\''; }

  window.c27ExportPriority = function () {
    var rows = [['Ecole', 'Ville', 'Pipeline', 'Taux', 'Contact', 'Telephone', 'Dernier contact', 'Jours', 'Dernier expert', 'Attribution ' + CFG.YEAR]];
    buildPriorityList().forEach(function (p) {
      rows.push([p.name, p.city, p.stage, p.rate != null ? p.rate : '', p.contact, p.phone, p.lastTouch ? p.lastTouch.toISOString().slice(0, 10) : '', p.daysSince != null ? p.daysSince : '', p.lastExpert, p.claim ? p.claim.owner : 'LIBRE']);
    });
    downloadCsv('nateiva-liste-prioritaire-' + CFG.YEAR + '.csv', rows);
  };
  function downloadCsv(filename, rows) {
    var csv = rows.map(function (r) { return r.map(function (c) { return '"' + String(c == null ? '' : c).replace(/"/g, '""') + '"'; }).join(';'); }).join('\r\n');
    var blob = new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = filename; a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 4000);
  }

  /* ---------- Onglet 2 : Attributions & demandes ---------- */
  function renderClaimsTab(myClaims, superA, admin) {
    var h = '';
    // Mes écoles 2027
    h += '<div class="c27-card"><div class="c27-klabel">Mon portefeuille ' + CFG.YEAR + '</div><h3>Mes écoles attribuées</h3>'
      + '<p class="c27-sub">Une école vous est attribuée dès votre première saisie ' + CFG.YEAR + ' dessus. Personne d\'autre ne peut y saisir de note sans l\'accord du Super Admin.</p>';
    if (!myClaims.length) {
      h += '<div class="c27-empty">' + (campaignStarted() ? 'Aucune école attribuée pour l\'instant — votre première saisie ' + CFG.YEAR + ' démarre votre portefeuille.' : 'La campagne ouvre le ' + new Date(START_MS).toLocaleDateString('fr-FR') + ' : chaque première saisie vous attribuera l\'école.') + '</div>';
    } else {
      h += '<div style="overflow-x:auto"><table class="c27-tbl"><thead><tr><th>École</th><th>Attribuée le</th></tr></thead><tbody>';
      myClaims.sort(function (a, b) { return (tsMs(b.firstAt) || 0) - (tsMs(a.firstAt) || 0); }).forEach(function (c) {
        h += '<tr><td class="c27-school">' + _esc(c.schoolName) + '</td><td>' + (tsMs(c.firstAt) ? new Date(tsMs(c.firstAt)).toLocaleDateString('fr-FR') : '—') + '</td></tr>';
      });
      h += '</tbody></table></div>';
    }
    h += '</div>';

    // Demandes
    var meU = (window.currentUser.username || '').toLowerCase();
    var reqs = (c27State.requests || []).slice();
    var localPending = (c27State.pendingReqs || []).map(function (r) { return Object.assign({}, r, { status: 'pending', _localOnly: true }); });
    var mine = reqs.concat(localPending).filter(function (r) { return String(r.requestedByUsername || '').toLowerCase() === meU; });
    var forAdmin = superA ? reqs.filter(function (r) { return r.status === 'pending'; }) : [];

    if (superA) {
      h += '<div class="c27-card"><div class="c27-klabel">Super Admin</div><h3>Demandes d\'attribution à décider</h3>'
        + '<p class="c27-sub">Un membre demande l\'accès à une école déjà attribuée. Approuver l\'autorise à saisir des notes sur cette école (le propriétaire actuel la garde aussi).</p>';
      if (!forAdmin.length) h += '<div class="c27-empty">Aucune demande en attente. ✨</div>';
      else {
        h += '<div style="overflow-x:auto"><table class="c27-tbl"><thead><tr><th>École</th><th>Demandeur</th><th>Propriétaire actuel</th><th>Date</th><th>Décision</th></tr></thead><tbody>';
        forAdmin.forEach(function (r) {
          h += '<tr><td class="c27-school">' + _esc(r.schoolName) + '</td><td>' + _esc(r.requestedByFullName || r.requestedByUsername) + '</td>'
            + '<td>' + _esc(r.currentOwnerFullName || '—') + '</td><td>' + (tsMs(r.createdAt) ? new Date(tsMs(r.createdAt)).toLocaleDateString('fr-FR') : '—') + '</td>'
            + '<td style="white-space:nowrap"><button class="c27-act primary" onclick="c27Decide(' + r.id + ',\'approved\')">✅ Approuver</button>'
            + '<button class="c27-act" onclick="c27Decide(' + r.id + ',\'denied\')">⛔ Refuser</button></td></tr>';
        });
        h += '</tbody></table></div>';
      }
      h += '</div>';
      if (admin) {
        var decided = reqs.filter(function (r) { return r.status !== 'pending'; }).slice(0, 20);
        if (decided.length) {
          h += '<div class="c27-card"><h3>Historique des décisions</h3><div style="overflow-x:auto"><table class="c27-tbl"><thead><tr><th>École</th><th>Demandeur</th><th>Statut</th><th>Décidée le</th></tr></thead><tbody>';
          decided.forEach(function (r) {
            h += '<tr><td>' + _esc(r.schoolName) + '</td><td>' + _esc(r.requestedByFullName || r.requestedByUsername) + '</td>'
              + '<td>' + reqChip(r.status) + '</td><td>' + (tsMs(r.decidedAt) ? new Date(tsMs(r.decidedAt)).toLocaleDateString('fr-FR') : '—') + '</td></tr>';
          });
          h += '</tbody></table></div></div>';
        }
      }
    }

    h += '<div class="c27-card"><div class="c27-klabel">Suivi</div><h3>Mes demandes d\'attribution</h3>';
    if (!mine.length) h += '<div class="c27-empty">Aucune demande envoyée. Depuis la liste prioritaire, « 🙋 Demander » sur une école déjà attribuée.</div>';
    else {
      h += '<div style="overflow-x:auto"><table class="c27-tbl"><thead><tr><th>École</th><th>Propriétaire</th><th>Statut</th></tr></thead><tbody>';
      mine.forEach(function (r) {
        h += '<tr><td class="c27-school">' + _esc(r.schoolName) + '</td><td>' + _esc(r.currentOwnerFullName || '—') + '</td>'
          + '<td>' + reqChip(r.status) + (r._localOnly ? ' <span class="c27-muted">(en attente de synchronisation)</span>' : '') + '</td></tr>';
      });
      h += '</tbody></table></div>';
    }
    h += '</div>';
    return h;
  }
  function reqChip(status) {
    if (status === 'approved') return '<span class="c27-chip appr">✅ Approuvée</span>';
    if (status === 'denied') return '<span class="c27-chip deni">⛔ Refusée</span>';
    return '<span class="c27-chip pend">⏳ En attente</span>';
  }

  /* ---------- Onglet 3 : Pilotage YoY + Insights IA (admin) ---------- */
  function renderPilotTab(priority) {
    var yoy = computeYoY();
    var trust = computeTrust(false);
    var ins = buildInsights(yoy, trust, priority);
    var cur = yoy.cur, prev = yoy.prevW;
    var h = '<div class="c27-card"><div class="c27-klabel">Insights IA — générés automatiquement depuis vos données</div>'
      + '<h3>🤖 Ce que disent les chiffres</h3><p class="c27-sub">Chaque insight indique son mode de calcul. Les comparaisons se font « à période équivalente » : J+' + yoy.windowDays + ' de la campagne ' + CFG.YEAR + ' contre les ' + yoy.windowDays + ' premiers jours d\'activité de la campagne précédente.</p>'
      + '<div class="c27-ins">';
    ins.forEach(function (i) {
      h += '<div class="c27-in ' + i.sev + '"><b>' + i.icon + ' ' + _esc(i.title) + '</b><span>' + _esc(i.text) + '</span></div>';
    });
    h += '</div></div>';

    h += '<div class="c27-card"><div class="c27-klabel">' + CFG.CUR_LABEL + ' vs ' + CFG.PREV_LABEL + ' · période équivalente</div>'
      + '<h3>KPI de campagne</h3><p class="c27-sub">KPI = Key Performance Indicator (indicateur clé de performance). Référence entre parenthèses : valeur de la campagne précédente sur la même durée.</p>'
      + '<div class="c27-tiles">'
      + kpiTile('Saisies totales', cur.entries, prev.entries, true, 'descentes terrain + suivis')
      + kpiTile('Écoles touchées', cur.schools, prev.schools, true, 'écoles distinctes contactées')
      + kpiTile('Appels', cur.calls, prev.calls, true, 'suivis de type appel')
      + kpiTile('Visites terrain', cur.visits, prev.visits, true, 'suivis de type visite')
      + kpiTile('Écoles signées', cur.signed, prev.signed, true, 'deals gagnés sur la période')
      + kpiTile('Taux de conversion', cur.conv.toFixed(1) + '%', prev.conv ? prev.conv.toFixed(1) + '%' : null, true, 'signées ÷ écoles touchées', cur.conv, prev.conv)
      + kpiTile('Coût engagé', _fmt(cur.cost) + ' F', prev.cost ? _fmt(prev.cost) + ' F' : null, false, 'FCFA (Franc CFA) déclarés sur visites', cur.cost, prev.cost)
      + kpiTile('Coût / signature', cur.costPerSign != null ? _fmt(cur.costPerSign) + ' F' : '—', prev.costPerSign != null ? _fmt(prev.costPerSign) + ' F' : null, false, 'coût total ÷ signatures', cur.costPerSign, prev.costPerSign)
      + kpiTile('Prospecteurs actifs', cur.experts, prev.experts, true, 'membres avec ≥ 1 saisie')
      + '</div>'
      + '<div class="c27-note">Campagne précédente (totaux complets, pour mémoire) : ' + _fmt(yoy.prevFull.entries) + ' saisies · ' + _fmt(yoy.prevFull.schools) + ' écoles · ' + _fmt(yoy.prevFull.signed) + ' signatures · ' + _fmt(yoy.prevFull.cost) + ' FCFA engagés.</div>'
      + '</div>';
    return h;
  }
  function kpiTile(label, curV, prevV, goodUp, note, curNum, prevNum) {
    var cn = curNum != null ? curNum : (typeof curV === 'number' ? curV : null);
    var pn = prevNum != null ? prevNum : (typeof prevV === 'number' ? prevV : null);
    return '<div class="c27-tile"><div class="v">' + (typeof curV === 'number' ? _fmt(curV) : curV) + '</div>'
      + '<div class="l">' + label + (prevV != null ? ' <span class="c27-muted">(réf. ' + (typeof prevV === 'number' ? _fmt(prevV) : prevV) + ')</span>' : '') + '</div>'
      + (cn != null ? deltaChip(cn, pn, goodUp) : '')
      + '<div class="c27-muted" style="margin-top:6px;font-size:11px">' + note + '</div></div>';
  }

  /* ---------- Onglet 4 : Score de confiance (admin) ---------- */
  function renderTrustTab() {
    var scope = lsGet(LS_KEYS.trustScope, campaignStarted() ? 'c27' : 'all');
    var trust = computeTrust(scope === 'all');
    var h = renderPhotoReviewQueue();
    h += renderGpsRefusalReport(scope === 'all');
    h += '<div class="c27-card"><div class="c27-klabel">Intégrité des données terrain</div>'
      + '<h3>🛡 Score de confiance par prospecteur</h3>'
      + '<p class="c27-sub">Le score démarre à 100 et baisse selon la part de saisies présentant des signaux : GPS manquant sur visite (-' + CFG.TRUST.weights.noGps + ' pts max), écoles multiples au même endroit (-' + CFG.TRUST.weights.cluster + '), déplacement impossible ou position simulée (-' + CFG.TRUST.weights.travel + '), remplissage trop rapide (-' + CFG.TRUST.weights.fast + '), téléphone dupliqué (-' + CFG.TRUST.weights.dupPhone + '), rafales (-' + CFG.TRUST.weights.burst + '), photo non concordante ou rejetée (-' + CFG.TRUST.weights.photoFlag + '), précision faible (-' + CFG.TRUST.weights.lowAcc + '), saisie nocturne (-' + CFG.TRUST.weights.night + '). Chaque pénalité = poids × (saisies concernées ÷ saisies totales). <b>Ce sont des signaux à vérifier, pas des verdicts</b> : une rafale du soir peut être la saisie honnête d\'une tournée hors-ligne.</p>'
      + '<div class="c27-filters">'
      + '<select onchange="c27SetTrustScope(this.value)">'
      + '<option value="c27"' + (scope === 'c27' ? ' selected' : '') + '>Campagne ' + CFG.YEAR + '</option>'
      + '<option value="all"' + (scope === 'all' ? ' selected' : '') + '>Tout l\'historique</option></select>'
      + '<button class="c27-act" onclick="c27ExportTrust()">⬇️ Export CSV</button>'
      + '</div>';
    if (!trust.report.length || !trust.totalEntries) {
      h += '<div class="c27-empty">' + (scope === 'c27' && !campaignStarted() ? 'Le score de confiance se calculera sur les saisies de la campagne ' + CFG.YEAR + ' (GPS inclus) dès son ouverture. Basculez sur « Tout l\'historique » pour les contrôles hors GPS (téléphones dupliqués, rafales…).' : 'Aucune saisie sur la période.') + '</div></div>';
      return h;
    }
    h += '<div style="overflow-x:auto"><table class="c27-tbl"><thead><tr>'
      + '<th>#</th><th>Prospecteur</th><th>Score</th><th>Saisies</th><th>Signalées</th><th>Couverture GPS</th><th>Signaux principaux</th></tr></thead><tbody>';
    var FLAG_SHORT = { noGps: 'GPS manquant', lowAcc: 'Précision faible', cluster: 'Même endroit', travel: 'Déplacement impossible', fast: 'Trop rapide', burst: 'Rafales', dupPhone: 'Tél. dupliqué', night: 'Nocturne', photoFlag: 'Photo à vérifier/rejetée', callFieldDay: 'Appel un jour terrain', fieldAsPhone: 'Visite déguisée en appel' };
    trust.report.forEach(function (r, idx) {
      var tops = Object.keys(r.counts).filter(function (k) { return r.counts[k] > 0; })
        .sort(function (a, b) { return r.counts[b] - r.counts[a]; }).slice(0, 3)
        .map(function (k) { return FLAG_SHORT[k] + ' ×' + r.counts[k]; }).join(' · ') || '—';
      h += '<tr><td class="c27-muted">' + (idx + 1) + '</td>'
        + '<td><div class="c27-school">' + _esc(r.expert) + '</div><div class="c27-bar"><i style="width:' + r.score + '%"></i></div></td>'
        + '<td>' + scoreBadge(r.score) + '</td>'
        + '<td>' + _fmt(r.entries) + '</td>'
        + '<td>' + (r.flagged ? '<b>' + _fmt(r.flagged) + '</b> <span class="c27-muted">(' + Math.round(100 * r.flagged / r.entries) + '%)</span>' : '0') + '</td>'
        + '<td>' + (r.gpsRate == null ? '<span class="c27-muted">n/a</span>' : r.gpsRate + '%') + '</td>'
        + '<td style="max-width:260px"><span class="c27-muted">' + tops + '</span>'
        + (r.flaggedEntries.length ? '<details class="c27-det"><summary>Voir les ' + r.flaggedEntries.length + ' saisies signalées</summary>'
          + r.flaggedEntries.map(function (e) {
            return '<div class="c27-flag"><b>' + _esc(e.school) + '</b> · ' + (e.ts ? new Date(e.ts).toLocaleString('fr-FR') : '') + ' · ' + _esc(e.type)
              + '<br>' + e.flags.map(function (f) { return '• ' + _esc(f.m); }).join('<br>') + '</div>';
          }).join('') + '</details>' : '')
        + '</td></tr>';
    });
    h += '</tbody></table></div>'
      + '<div class="c27-note">Couverture GPS = visites/descentes de la campagne ' + CFG.YEAR + ' avec position ÷ total de ces saisies. Le GPS est capturé silencieusement à l\'ouverture et à l\'envoi du formulaire ; une saisie sans position reste acceptée mais pèse sur le score. Rappel : vérifier avant de sanctionner — appeler le directeur de l\'école concernée reste le meilleur contrôle.</div>'
      + '</div>';
    return h;
  }

  window.c27ExportTrust = function () {
    var scope = lsGet(LS_KEYS.trustScope, campaignStarted() ? 'c27' : 'all');
    var trust = computeTrust(scope === 'all');
    var rows = [['Rang', 'Prospecteur', 'Score/100', 'Saisies', 'Signalees', 'Couverture GPS %', 'GPS manquant', 'Precision faible', 'Meme endroit', 'Deplacement impossible', 'Trop rapide', 'Rafales', 'Tel duplique', 'Nocturne', 'Photo a verifier', 'Appel jour terrain', 'Visite deguisee en appel']];
    trust.report.forEach(function (r, i) {
      rows.push([i + 1, r.expert, r.score, r.entries, r.flagged, r.gpsRate == null ? '' : r.gpsRate,
        r.counts.noGps || 0, r.counts.lowAcc || 0, r.counts.cluster || 0, r.counts.travel || 0, r.counts.fast || 0, r.counts.burst || 0, r.counts.dupPhone || 0, r.counts.night || 0, r.counts.photoFlag || 0, r.counts.callFieldDay || 0, r.counts.fieldAsPhone || 0]);
    });
    downloadCsv('nateiva-score-confiance-' + (scope === 'all' ? 'historique' : CFG.YEAR) + '.csv', rows);
  };

  /* ======================= 8. PÉRIMÈTRE ANNUEL (YEAR SCOPE) ============== */
  // Dès le 1er janvier 2027, TOUT le dashboard démarre sur la campagne en
  // cours : les autres onglets ne voient que les données de l'année. Le
  // sélecteur d'année dans l'en-tête permet de consulter les campagnes
  // passées (« Campagne 2026 & avant » regroupe tout l'historique pré-2027).
  var SCOPE_KEY = 'nateiva_c27_year_scope';

  function activeCampaignYear() {
    var y = new Date(Date.now()).getFullYear();
    return y >= CFG.YEAR ? Math.max(y, CFG.YEAR) : null; // null = campagne pas commencée
  }
  function scopeWindow(year) {
    if (year <= CFG.YEAR - 1) return [-Infinity, START_MS]; // 2026 & avant = tout le pré-2027
    return [Date.parse(year + '-01-01T00:00:00'), Date.parse((year + 1) + '-01-01T00:00:00')];
  }
  function scopeActive() {
    var s = lsGet(SCOPE_KEY, 'auto');
    if (s === 'auto') { var y = activeCampaignYear(); return y ? String(y) : 'all'; }
    return s; // 'all' ou une année en chaîne
  }
  function inActiveScope(ms) {
    if (ms == null) return true; // jamais masquer une saisie sans date lisible
    var s = scopeActive();
    if (s === 'all') return true;
    var w = scopeWindow(Number(s));
    return ms >= w[0] && ms < w[1];
  }
  function scopeYears() {
    var years = {};
    fullRows().forEach(function (r) { var m = tsMs(r.t); if (m != null) years[new Date(m).getFullYear()] = 1; });
    fullFups().forEach(function (f) { var m = tsMs(f.Timestamp); if (m != null) years[new Date(m).getFullYear()] = 1; });
    var cy = activeCampaignYear(); if (cy) years[cy] = 1;
    years[CFG.YEAR - 1] = 1; // l'option « Campagne 2026 & avant » existe toujours
    // Les années pré-2027 sont regroupées sous une seule option (CFG.YEAR - 1).
    var out = {};
    Object.keys(years).map(Number).forEach(function (y) { out[y >= CFG.YEAR ? y : (CFG.YEAR - 1)] = 1; });
    return Object.keys(out).map(Number).sort(function (a, b) { return b - a; });
  }
  function markAllDirty() {
    try { Object.keys(window._paneDirty || {}).forEach(function (k) { window._paneDirty[k] = true; }); } catch (e) { }
    try { invalidateStripCache(); } catch (e) { }
    try { invalidateMapCaches(); } catch (e) { }
  }
  window.c27SetScope = function (v) {
    lsSet(SCOPE_KEY, v);
    markAllDirty();
    injectScopePill();
    if (typeof window.renderAll === 'function') { try { window.renderAll(); } catch (e) { } }
    repaint();
  };

  function installScopeWrappers() {
    if (ORIG_FN.getAllRawRows) return;
    if (typeof window.getAllRawRows === 'function') {
      ORIG_FN.getAllRawRows = window.getAllRawRows;
      window.getAllRawRows = function () { return ORIG_FN.getAllRawRows().filter(function (r) { return inActiveScope(tsMs(r && r.t)); }); };
    }
    if (typeof window.getAllFollowups === 'function') {
      ORIG_FN.getAllFollowups = window.getAllFollowups;
      window.getAllFollowups = function () { return ORIG_FN.getAllFollowups().filter(function (f) { return inActiveScope(tsMs(f && f.Timestamp)); }); };
    }
    if (typeof window.getVisibleFollowups === 'function') {
      ORIG_FN.getVisibleFollowups = window.getVisibleFollowups;
      window.getVisibleFollowups = function () { return ORIG_FN.getVisibleFollowups().filter(function (f) { return inActiveScope(tsMs(f && f.Timestamp)); }); };
    }
  }

  function scopeLabel(s) {
    if (s === 'all') return 'Tout l\'historique';
    var y = Number(s);
    return y <= CFG.YEAR - 1 ? 'Campagne ' + (CFG.YEAR - 1) + ' & avant' : 'Campagne ' + y;
  }
  function injectScopePill() {
    try {
      var block = document.querySelector('.meta-block');
      if (!block) return;
      var pill = document.getElementById('c27ScopePill');
      if (!pill) {
        pill = document.createElement('span');
        pill.id = 'c27ScopePill';
        pill.className = 'meta-pill';
        pill.style.cssText = 'background:#1C1917;color:#F4EBD6;border:1px solid #B08D2F;display:inline-flex;align-items:center;gap:7px;cursor:pointer';
        block.insertBefore(pill, block.firstChild);
      }
      var s = scopeActive();
      var stored = lsGet(SCOPE_KEY, 'auto');
      var years = scopeYears();
      var opts = '';
      years.forEach(function (y) {
        var val = String(y <= CFG.YEAR - 1 ? (CFG.YEAR - 1) : y);
        if (opts.indexOf('value="' + val + '"') > -1) return;
        opts += '<option value="' + val + '"' + (stored !== 'all' && s === val ? ' selected' : '') + '>' + scopeLabel(val) + '</option>';
      });
      opts += '<option value="all"' + (stored === 'all' ? ' selected' : '') + '>Tout l\'historique</option>';
      pill.innerHTML = '📅 <select id="c27ScopeSel" style="background:transparent;color:#F4EBD6;border:none;font:inherit;font-weight:700;outline:none;cursor:pointer" onchange="c27SetScope(this.value)">' + opts + '</select>';
      var sel = document.getElementById('c27ScopeSel');
      if (sel) { for (var i = 0; i < sel.options.length; i++) sel.options[i].style.color = '#1C1917'; }
    } catch (e) { }
  }

  /* ======================= 9. BANDEAU « CETTE ANNÉE VS N-1 » ============== */
  // Injecté en tête des onglets Dashboard, Analytics, Équipe, Activité et
  // Marché dès que la campagne 2027 est ouverte : les KPI clés de l'année en
  // cours comparés à la campagne précédente À PÉRIODE ÉQUIVALENTE, avec un
  // Indice de forme global. En consultation d'une année passée, le bandeau
  // devient un marqueur « Archive ».
  var STRIP_PANES = { home: 1, metrics: 1, team: 1, market: 1, activity: 1 };

  function teamMembersFor(user) {
    var users = (typeof getAllUsers === 'function') ? getAllUsers() : [];
    var city = String(user && user.city || '').toUpperCase();
    return users.filter(function (u) {
      if (!u || u.role === 'SuperAdmin') return false;
      if (!city || city === 'ALL') return true;
      return String(u.city || '').toUpperCase() === city || String(u.city || '').toUpperCase() === 'ALL';
    });
  }
  function filterByExperts(rows, fups, names) {
    var set = names.map(function (n) { return normalizeText(n); });
    function has(n) { return set.indexOf(normalizeText(canonicalPersonName(n))) > -1; }
    return {
      rows: rows.filter(function (r) { return has(r.e); }),
      fups: fups.filter(function (f) { return has(f.Expert); })
    };
  }
  function visibleDataForStrip() {
    var fups = fullVisibleFups();
    var rows = fullRows();
    var u = window.currentUser;
    var seeAll = (typeof canSeeAllData === 'function') && canSeeAllData(u);
    if (!seeAll && u) {
      rows = rows.filter(function (r) { return samePerson(r.e, _me()); });
      // fullVisibleFups est déjà restreint aux saisies de l'utilisateur côté données
    } else if (u && u.role === 'SubAdmin' && String(u.city || '').toUpperCase() !== 'ALL') {
      // Un Sub Admin pilote SON équipe (sa ville) : le bandeau vs N-1 est à son périmètre.
      var names = teamMembersFor(u).map(function (m) { return m.fullName; });
      var t = filterByExperts(rows, fups, names);
      rows = t.rows; fups = t.fups;
    }
    return { rows: rows, fups: fups };
  }

  /* ---- 👥 Mon équipe : cockpit du Sub Admin (et du Super Admin par ville) ---- */
  var _teamState = { city: '' };
  window.c27TeamCity = function (v) { _teamState.city = v; rC27(); };

  function renderTeamTab() {
    var me = window.currentUser || {};
    var superA = (typeof isSuperAdmin === 'function') && isSuperAdmin(me);
    var scopeUser = superA ? { city: _teamState.city || 'ALL', role: 'SubAdmin' } : me;
    var members = teamMembersFor(scopeUser);
    var names = members.map(function (m) { return m.fullName; });
    var data = filterByExperts(fullRows(), fullFups(), names);
    var yoy = computeYoY(data.fups, data.rows);
    var trust = computeTrust(false);
    var teamTrust = trust.report.filter(function (r) { return names.some(function (n) { return samePerson(n, r.expert); }); });
    var reviews = buildPhotoReviewList().filter(function (r) { return names.some(function (n) { return samePerson(n, r.expert); }); });
    var refusals = computeGpsRefusals(false).filter(function (r) { return names.some(function (n) { return samePerson(n, r.expert); }); });
    var today = todayStr();
    var cityLabel = String(scopeUser.city || 'ALL').toUpperCase() === 'ALL' ? 'Toutes les villes' : scopeUser.city;

    var h = '<div class="c27-card"><div class="c27-klabel">Cockpit ' + (superA ? 'Super Admin' : 'Sub Admin') + ' · ' + _esc(cityLabel) + '</div>'
      + '<h3>👥 Mon équipe — aujourd\'hui</h3>'
      + '<p class="c27-sub">Qui est sur le terrain, qui est au bureau, et ce qui attend votre décision. Jours définis dans l\'onglet 🗓 Planning.</p>';
    if (superA) {
      var cities = {};
      ((typeof getAllUsers === 'function') ? getAllUsers() : []).forEach(function (u) { var c = String(u.city || '').toUpperCase(); if (c && c !== 'ALL') cities[c] = 1; });
      h += '<div class="c27-filters"><select onchange="c27TeamCity(this.value)"><option value="ALL">Toutes les équipes</option>'
        + Object.keys(cities).sort().map(function (c) { return '<option' + (_teamState.city === c ? ' selected' : '') + ' value="' + _attr(c) + '">Équipe ' + _esc(c) + '</option>'; }).join('')
        + '</select></div>';
    }
    h += '<div style="overflow-x:auto"><table class="c27-tbl"><thead><tr><th>Membre</th><th>Aujourd\'hui</th><th>Score confiance</th><th>À traiter</th></tr></thead><tbody>';
    members.forEach(function (m) {
      var t = dayTypeFor(m.username, today) || dayTypeFor(m.fullName, today);
      var tr = teamTrust.filter(function (r) { return samePerson(r.expert, m.fullName); })[0];
      var nbRev = reviews.filter(function (r) { return samePerson(r.expert, m.fullName); }).length;
      var nbRef = refusals.filter(function (r) { return samePerson(r.expert, m.fullName); }).reduce(function (a, r) { return a + r.noGps; }, 0);
      h += '<tr><td class="c27-school">' + _esc(m.fullName) + '<div class="c27-muted">' + _esc(m.role) + (m.city ? ' · ' + _esc(m.city) : '') + '</div></td>'
        + '<td>' + (t === 'field' ? '<span class="c27-chip chaud">🥾 Terrain</span>' : t === 'office' ? '<span class="c27-chip nouveau">🏢 Bureau</span>' : '<span class="c27-muted">— non planifié</span>') + '</td>'
        + '<td>' + (tr ? scoreBadge(tr.score) : '<span class="c27-muted">pas de saisie campagne</span>') + '</td>'
        + '<td>' + (nbRev ? '<span class="c27-chip pend">📸 ' + nbRev + ' photo(s)</span> ' : '') + (nbRef ? '<span class="c27-chip pend">🚫 ' + nbRef + ' sans GPS</span>' : '') + (!nbRev && !nbRef ? '<span class="c27-muted">✓ rien</span>' : '') + '</td></tr>';
    });
    h += '</tbody></table></div>'
      + '<div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:14px">'
      + '<button class="c27-act primary" onclick="c27SetTab(\'plan\')">🗓 Assigner terrain / bureau</button>'
      + '<button class="c27-act" onclick="c27SetTab(\'trust\')">🛡 Vérifier les éléments signalés' + (reviews.length ? ' (' + reviews.length + ')' : '') + '</button>'
      + '</div></div>';

    h += '<div class="c27-card"><div class="c27-klabel">Équipe ' + _esc(cityLabel) + ' · vs campagne précédente à J+' + yoy.windowDays + '</div>'
      + '<h3>📊 Statistiques de l\'équipe vs ' + (CFG.YEAR - 1) + '</h3>'
      + '<p class="c27-sub">Uniquement les saisies des membres de cette équipe. Référence entre parenthèses : même équipe, campagne précédente, sur la même durée d\'activité.</p>'
      + '<div class="c27-tiles">'
      + kpiTile('Saisies', yoy.cur.entries, yoy.prevW.entries, true, 'descentes + suivis de l\'équipe')
      + kpiTile('Écoles touchées', yoy.cur.schools, yoy.prevW.schools, true, 'écoles distinctes contactées')
      + kpiTile('Appels', yoy.cur.calls, yoy.prevW.calls, true, 'suivis de type appel')
      + kpiTile('Visites', yoy.cur.visits, yoy.prevW.visits, true, 'suivis de type visite')
      + kpiTile('Signatures', yoy.cur.signed, yoy.prevW.signed, true, 'deals gagnés sur la période')
      + kpiTile('Conversion', yoy.cur.conv.toFixed(1) + '%', yoy.prevW.conv ? yoy.prevW.conv.toFixed(1) + '%' : null, true, 'signées ÷ touchées', yoy.cur.conv, yoy.prevW.conv)
      + '</div></div>';

    if (teamTrust.length) {
      h += '<div class="c27-card"><h3>🛡 Confiance — classement de l\'équipe</h3><div style="overflow-x:auto"><table class="c27-tbl"><thead><tr><th>#</th><th>Membre</th><th>Score</th><th>Saisies</th><th>Signalées</th></tr></thead><tbody>';
      teamTrust.forEach(function (r, i) {
        h += '<tr><td class="c27-muted">' + (i + 1) + '</td><td class="c27-school">' + _esc(r.expert) + '</td><td>' + scoreBadge(r.score) + '</td><td>' + _fmt(r.entries) + '</td><td>' + _fmt(r.flagged) + '</td></tr>';
      });
      h += '</tbody></table></div><div class="c27-note">Détail des signaux et exports dans l\'onglet 🛡 Score de confiance.</div></div>';
    }
    return h;
  }

  function formIndex(yoy) {
    // Indice de forme = moyenne des variations (%) vs N-1 à période équivalente
    // sur 4 KPI : saisies, écoles touchées, visites, signatures. Borné à ±100.
    var pairs = [[yoy.cur.entries, yoy.prevW.entries], [yoy.cur.schools, yoy.prevW.schools], [yoy.cur.visits, yoy.prevW.visits], [yoy.cur.signed, yoy.prevW.signed]];
    var ds = [];
    pairs.forEach(function (p) {
      if (p[1] > 0) ds.push(Math.max(-100, Math.min(100, 100 * (p[0] - p[1]) / p[1])));
      else if (p[0] > 0) ds.push(100);
    });
    if (!ds.length) return null;
    return Math.round(ds.reduce(function (a, b) { return a + b; }, 0) / ds.length);
  }

  var _stripCache = { key: '', html: '', at: 0 };
  function invalidateStripCache() { _stripCache.key = ''; _stripCache.at = 0; }
  function buildStripHtml() {
    var cacheKey = scopeActive() + '|' + (window.currentUser ? window.currentUser.username : '');
    if (_stripCache.key === cacheKey && (Date.now() - _stripCache.at) < 60000) return _stripCache.html;
    var html = buildStripHtmlRaw();
    _stripCache.key = cacheKey; _stripCache.html = html; _stripCache.at = Date.now();
    return html;
  }
  function buildStripHtmlRaw() {
    var s = scopeActive();
    if (s === 'all' && !campaignStarted()) return '';
    if (s !== 'all' && Number(s) <= CFG.YEAR - 1) {
      return '<div class="c27-strip c27-strip-archive">📦 <b>Archive — ' + scopeLabel(s) + '</b> · lecture des données passées. '
        + '<a href="javascript:void(0)" onclick="c27SetScope(\'auto\')">Revenir à la campagne en cours →</a></div>';
    }
    if (!campaignStarted()) return '';
    var data = visibleDataForStrip();
    var yoy = computeYoY(data.fups, data.rows);
    var fi = formIndex(yoy);
    var mood = fi == null ? ['⚪', 'Pas encore de référence', 'c27-fi-na'] : fi >= 10 ? ['🟢', 'En avance sur ' + (CFG.YEAR - 1), 'c27-fi-good'] : fi >= -10 ? ['🟡', 'Au niveau de ' + (CFG.YEAR - 1), 'c27-fi-mid'] : ['🔴', 'En retard sur ' + (CFG.YEAR - 1), 'c27-fi-bad'];
    function chip(label, cur, prev, goodUp) {
      return '<span class="c27-chipk"><i>' + label + '</i><b>' + _fmt(cur) + '</b>' + deltaChip(cur, prev, goodUp) + '</span>';
    }
    return '<div class="c27-strip">'
      + '<span class="c27-fi ' + mood[2] + '" title="Indice de forme = moyenne des variations en % vs campagne précédente à période équivalente (J+' + yoy.windowDays + ') sur 4 KPI : saisies, écoles touchées, visites, signatures. Borné à ±100.">' + mood[0] + ' <b>' + (fi == null ? '—' : (fi > 0 ? '+' : '') + fi) + '</b><em>' + mood[1] + '</em></span>'
      + chip('Saisies', yoy.cur.entries, yoy.prevW.entries, true)
      + chip('Écoles', yoy.cur.schools, yoy.prevW.schools, true)
      + chip('Visites', yoy.cur.visits, yoy.prevW.visits, true)
      + chip('Signatures', yoy.cur.signed, yoy.prevW.signed, true)
      + chip('Conversion %', Math.round(yoy.cur.conv * 10) / 10, Math.round(yoy.prevW.conv * 10) / 10, true)
      + '<span class="c27-chipk"><i>vs ' + (CFG.YEAR - 1) + ' à J+' + yoy.windowDays + '</i><b>📅</b></span>'
      + '</div>';
  }

  var STRIP_CSS = ''
    + '.c27-strip{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin:0 0 18px;padding:13px 16px;border:1px solid #E7E5E4;border-radius:14px;background:linear-gradient(135deg,#FAFAF9,#F7F1E3);box-shadow:0 1px 2px rgba(0,0,0,.03);font-size:12.5px}'
    + '.c27-strip-archive{background:#1C1917;color:#F4EBD6;border-color:#B08D2F;font-size:13px}'
    + '.c27-strip-archive a{color:#D4AF37;font-weight:700;text-decoration:none}'
    + '.c27-chipk{display:inline-flex;align-items:center;gap:7px;background:#fff;border:1px solid #E7E5E4;border-radius:999px;padding:6px 12px}'
    + '.c27-chipk i{font-style:normal;font-family:"JetBrains Mono",monospace;font-size:9.5px;letter-spacing:.12em;text-transform:uppercase;color:#78716C}'
    + '.c27-chipk b{font-family:"Fraunces",serif;font-size:16px}'
    + '.c27-chipk .c27-delta{margin-top:0}'
    + '.c27-fi{display:inline-flex;align-items:center;gap:7px;border-radius:999px;padding:7px 14px;font-size:13px;border:1px solid transparent}'
    + '.c27-fi b{font-family:"Fraunces",serif;font-size:17px}.c27-fi em{font-style:normal;font-size:11.5px;font-weight:600}'
    + '.c27-fi-good{background:#ECFDF5;color:#047857;border-color:#A7F3D0}.c27-fi-mid{background:#FFFBEB;color:#B45309;border-color:#FDE68A}'
    + '.c27-fi-bad{background:#FEF2F2;color:#B91C1C;border-color:#FECACA}.c27-fi-na{background:#F5F5F4;color:#78716C}'
    + '.c27-delta{display:inline-block;font-family:"JetBrains Mono",monospace;font-size:10.5px;padding:2px 7px;border-radius:6px}'
    + '.c27-d-up{background:#ECFDF5;color:#047857}.c27-d-down{background:#FEF2F2;color:#B91C1C}.c27-d-na{background:#F5F5F4;color:#78716C}';

  function injectStripCss() {
    if (document.getElementById('c27-strip-style')) return;
    var st = document.createElement('style');
    st.id = 'c27-strip-style';
    st.textContent = STRIP_CSS;
    document.head.appendChild(st);
  }

  function prependStrip(paneKey) {
    try {
      if (!window.currentUser) return;
      injectStripCss();
      var pane = document.getElementById('p-' + paneKey);
      if (!pane) return;
      var old = pane.querySelector('.c27-strip'); if (old) old.remove();
      var html = buildStripHtml();
      if (!html) return;
      var div = document.createElement('div');
      div.innerHTML = html;
      pane.insertBefore(div.firstChild, pane.firstChild);
    } catch (e) { }
  }

  // 🧹 Workspace réorganisé : 🎯 Actions principales tout en haut (au-dessus
  // des Objectifs), puis Objectifs, puis 📊 Mon activité ; tout ce qui suit
  // Mon activité est replié sous « 📂 Analyses détaillées » (les panneaux de
  // saisie restent fonctionnels, hors du pli).
  function reorganizeWorkspace() {
    try {
      var pane = document.getElementById('p-suivi');
      if (!pane || !window.currentUser || pane.querySelector('#c27WsFold')) return;
      var kids = function () { return Array.prototype.slice.call(pane.children); };
      // 1. Actions principales (+ note) remontées sous l'intro de page
      var action = pane.querySelector('.workspace-action-center');
      if (action) {
        var actionTop = action; while (actionTop.parentElement && actionTop.parentElement !== pane) actionTop = actionTop.parentElement;
        var note = actionTop.nextElementSibling && actionTop.nextElementSibling.classList && actionTop.nextElementSibling.classList.contains('workspace-action-note') ? actionTop.nextElementSibling : null;
        var intro = pane.querySelector('.page-intro');
        var anchor = intro && intro.parentElement === pane ? intro.nextSibling : pane.firstChild;
        pane.insertBefore(actionTop, anchor);
        if (note) pane.insertBefore(note, actionTop.nextSibling);
      }
      // 2. Repli de tout ce qui suit « 📊 Mon activité »
      var monAct = null;
      kids().forEach(function (el) { if (!monAct && el.textContent && el.textContent.indexOf('📊 Mon activité') > -1) monAct = el; });
      if (!monAct) return;
      var fold = document.createElement('details');
      fold.id = 'c27WsFold';
      fold.className = 'c27-det';
      fold.open = lsGet('nateiva_c27_ws_fold', '0') === '1';
      fold.innerHTML = '<summary style="padding:14px 18px;border:1px solid var(--g200);border-radius:14px;background:var(--g50);font-weight:700;font-size:13.5px;margin:14px 0">📂 Analyses détaillées — vue d\'ensemble, communication, conversion, qualification… (toucher pour ' + (fold.open ? 'replier' : 'ouvrir') + ')</summary>';
      fold.addEventListener('toggle', function () { lsSet('nateiva_c27_ws_fold', fold.open ? '1' : '0'); });
      pane.insertBefore(fold, monAct.nextSibling);
      var after = false;
      kids().forEach(function (el) {
        if (el === monAct) { after = true; return; }
        if (!after || el === fold) return;
        var cls = el.className || '';
        // restent visibles / fonctionnels : panneaux de saisie, formulaires, bandeaux
        if (/suivi-panel|workspace-action|c27-strip|page-intro/.test(cls) || el.id === 'c27WsFold' || el.querySelector && el.querySelector('.suivi-panel, #followupForm')) return;
        fold.appendChild(el);
      });
    } catch (e) { }
  }

  // 📜 Historique du portefeuille replié par défaut : le titre reste visible,
  // le contenu (pastilles + liste des suivis) s'ouvre d'un toucher ; l'état
  // ouvert/fermé est mémorisé par appareil.
  function collapseHistory() {
    try {
      var panel = document.getElementById('stab-history');
      if (!panel || panel.querySelector('#c27HistFold')) return;
      var card = panel.querySelector('.form-card');
      if (!card) return;
      var title = card.querySelector('h3');
      var count = card.querySelectorAll('.followup-list > *').length;
      var fold = document.createElement('details');
      fold.id = 'c27HistFold';
      fold.className = 'c27-det';
      fold.open = lsGet('nateiva_c27_hist_fold', '0') === '1';
      var sum = document.createElement('summary');
      sum.style.cssText = 'padding:12px 16px;border:1px solid var(--g200);border-radius:12px;background:var(--g50);font-weight:700;font-size:13.5px;margin:6px 0 12px;cursor:pointer';
      sum.textContent = '📜 ' + count + ' suivi(s) dans votre portefeuille — toucher pour ' + (fold.open ? 'replier' : 'afficher');
      fold.appendChild(sum);
      fold.addEventListener('toggle', function () {
        lsSet('nateiva_c27_hist_fold', fold.open ? '1' : '0');
        sum.textContent = '📜 ' + count + ' suivi(s) dans votre portefeuille — toucher pour ' + (fold.open ? 'replier' : 'afficher');
      });
      Array.prototype.slice.call(card.childNodes).forEach(function (n) {
        if (n === title) return;
        fold.appendChild(n);
      });
      card.appendChild(fold);
    } catch (e) { }
  }

  function wrapPaneRenderers() {
    try {
      if (typeof window._getPaneRenderers !== 'function') return;
      var m = window._getPaneRenderers();
      Object.keys(STRIP_PANES).forEach(function (key) {
        var orig = m[key];
        if (typeof orig !== 'function' || orig.__c27Wrapped) return;
        var wrapped = function () { var r = orig.apply(this, arguments); prependStrip(key); if (key === 'home') setTimeout(function () { injectPositionCard('p-home'); }, 60); return r; };
        wrapped.__c27Wrapped = true;
        m[key] = wrapped;
      });
      var origSuivi = m.suivi;
      if (typeof origSuivi === 'function' && !origSuivi.__c27Wrapped) {
        var wrappedSuivi = function () { var r = origSuivi.apply(this, arguments); setTimeout(reorganizeWorkspace, 30); setTimeout(collapseHistory, 40); setTimeout(function () { injectPositionCard('p-suivi'); }, 60); setTimeout(function () { ensureGeo(enhanceForm); }, 120); setTimeout(applySimpleForm, 150); return r; };
        wrappedSuivi.__c27Wrapped = true;
        m.suivi = wrappedSuivi;
      }
    } catch (e) { }
  }

  /* ======================= 10. CARTE DES ÉCOLES + TERRAIN ================= */
  // Carte Leaflet (bibliothèque libre) + fonds OpenStreetMap (gratuit, sans
  // clé API). Position précise = meilleure position GPS des saisies 2027 ;
  // sinon position approximative au centre-ville (dispersée de façon stable)
  // en attendant la première visite géolocalisée.
  var CITY_COORDS = {
    'DOUALA': [4.0511, 9.7679], 'YAOUNDE': [3.8480, 11.5021], 'BAFOUSSAM': [5.4781, 10.4179],
    'BAMENDA': [5.9631, 10.1591], 'GAROUA': [9.3265, 13.3958], 'MAROUA': [10.5956, 14.3247],
    'NGAOUNDERE': [7.3167, 13.5833], 'BERTOUA': [4.5776, 13.6846], 'EBOLOWA': [2.9000, 11.1500],
    'BUEA': [4.1527, 9.2920], 'LIMBE': [4.0215, 9.2125], 'KUMBA': [4.6363, 9.4469],
    'KRIBI': [2.9404, 9.9098], 'EDEA': [3.8000, 10.1333], 'NKONGSAMBA': [4.9547, 9.9404],
    'DSCHANG': [5.4437, 10.0533], 'FOUMBAN': [5.7287, 10.8984], 'MBALMAYO': [3.5167, 11.5000],
    'SANGMELIMA': [2.9333, 11.9833], 'BAFIA': [4.7500, 11.2333], 'KUMBO': [6.2000, 10.6667],
    'MBOUDA': [5.6264, 10.2542], 'LOUM': [4.7182, 9.7351], 'YAGOUA': [10.3428, 15.2406], 'MEIGANGA': [6.5167, 14.3000]
  };
  var STAGE_COLOR = { gagne: '#047857', chaud: '#DC2626', tiede: '#D97706', nouveau: '#2563EB', froid: '#78716C', perdu: '#44403C' };
  var _map = null, _mapLayer = null, _trackLayer = null;
  var _mapState = { city: 'DOUALA', q: '', stage: '', precise: '', expert: '', period: 'c27', quartier: '', osm: '1', labels: '1', zones: '' };
  window.c27MapCity = function (v) {
    _mapState.city = v || 'DOUALA';
    _mapState.quartier = '';
    rC27();
    // Si les écoles Internet étaient affichées, on les charge pour la nouvelle
    // ville automatiquement (cache 14 jours, sinon requête).
    if (_mapState.osm) setTimeout(function () { window.c27LoadOsm(); }, 300);
  };
  window.c27ToggleZones = function () { _mapState.zones = _mapState.zones === '1' ? '' : '1'; rC27(); };

  function ensureLeaflet(cb) {
    if (window.L && window.L.map) return cb();
    // Bibliothèque de carte LIVRÉE AVEC L'APPLICATION (même serveur que le
    // dashboard) : plus aucune dépendance à un CDN externe, souvent lent ou
    // bloqué sur les réseaux locaux. CDN uniquement en tout dernier recours.
    if (!document.getElementById('c27-leaflet-css')) {
      var link = document.createElement('link');
      link.id = 'c27-leaflet-css'; link.rel = 'stylesheet';
      link.href = 'vendor-leaflet.css?v=1';
      document.head.appendChild(link);
    }
    var sc = document.getElementById('c27-leaflet-js');
    if (sc) { sc.addEventListener('load', cb); return; }
    sc = document.createElement('script');
    sc.id = 'c27-leaflet-js';
    sc.src = 'vendor-leaflet.js?v=1';
    sc.onload = cb;
    sc.onerror = function () {
      var sc2 = document.createElement('script');
      sc2.src = 'https://cdn.jsdelivr.net/npm/leaflet@1.9.4/dist/leaflet.min.js';
      sc2.onload = cb;
      sc2.onerror = function () {
        var box = document.getElementById('c27MapBox');
        if (box) box.innerHTML = '<div class="c27-empty">Impossible de charger la carte. <button class="c27-act primary" onclick="rC27()">🔄 Réessayer</button></div>';
      };
      document.head.appendChild(sc2);
    };
    document.head.appendChild(sc);
    // Garde-fou : si la carte n'est pas prête en 12 s, proposer de réessayer.
    setTimeout(function () {
      if (!(window.L && window.L.map) && document.getElementById('c27MapBox') && !_map) {
        var box = document.getElementById('c27MapBox');
        if (box && box.innerHTML.indexOf('Chargement') > -1) {
          box.innerHTML = '<div class="c27-empty">La carte met trop de temps à charger. <button class="c27-act primary" onclick="rC27()">🔄 Réessayer</button></div>';
      }
      }
    }, 12000);
  }

  function schoolGpsIndex() {
    if (_mapCaches.gps && (Date.now() - _mapCaches.gpsAt) < 60000) return _mapCaches.gps;
    // meilleure position GPS par école : priorité visites, puis précision
    var idx = {};
    fullFups().forEach(function (f) {
      if (!f) return;
      var geo = readEntryGeo(f);
      if (!geo || !geo.has) return;
      var k = schoolKey(f.SchoolName); if (!k) return;
      var isVisit = f.FollowupType === 'VISIT' || f.FollowupType === 'PROSPECTION';
      var cur = idx[k];
      var better = !cur || (isVisit && !cur.isVisit) || (isVisit === !!cur.isVisit && (geo.acc || 9999) < (cur.acc || 9999));
      if (better) idx[k] = { lat: geo.lat, lng: geo.lng, acc: geo.acc, at: f.Timestamp, isVisit: isVisit };
    });
    _mapCaches.gps = idx; _mapCaches.gpsAt = Date.now();
    return idx;
  }
  function quartierAnchors() {
    // Points de référence quartier : nos écoles géolocalisées avec quartier
    // connu + écoles Internet qui publient leur quartier.
    var anchors = [];
    buildMapSchools().forEach(function (sch) {
      if (sch.quartier && sch.pos) anchors.push({ lat: sch.pos[0], lng: sch.pos[1], q: String(sch.quartier).toUpperCase() });
    });
    return anchors;
  }
  function nearestQuartier(lat, lng, extraAnchors) {
    var best = null, bd = Infinity;
    quartierAnchors().concat(extraAnchors || []).forEach(function (a) {
      var d = kmBetween({ lat: lat, lng: lng }, a);
      if (d < bd) { bd = d; best = a; }
    });
    if (!best || bd > 3) return null; // au-delà de 3 km, trop incertain
    return { q: best.q, km: bd };
  }
  function schoolPhotoIndex() {
    if (_mapCaches.photos && (Date.now() - _mapCaches.photosAt) < 60000) return _mapCaches.photos;
    // dernière photo terrain par école (vignette compressée stockée dans la saisie)
    var idx = {};
    fullFups().forEach(function (f) {
      if (!f || typeof splitFollowupNotes !== 'function') return;
      var m = splitFollowupNotes(f.Notes).meta || {};
      if (!m.photoData) return;
      var k = schoolKey(f.SchoolName); if (!k) return;
      var ms = tsMs(f.Timestamp) || 0;
      if (!idx[k] || idx[k].ts < ms) idx[k] = { data: m.photoData, ts: ms };
    });
    _mapCaches.photos = idx; _mapCaches.photosAt = Date.now();
    return idx;
  }

  // --- Estimations à partir de NOTRE base de prospection ---
  // Pour une école trouvée sur Internet, on estime : élèves ≈ médiane des
  // effectifs déclarés des écoles du même niveau connues dans la ville ;
  // frais ≈ standing le plus fréquent de ces mêmes écoles (ou du quartier si
  // on y connaît des écoles). Toujours affiché comme « est. » avec le calcul.
  function kindBucket(label) {
    var n = normalizeText(label || '');
    if (/matern|kinder|creche|nursery/.test(n)) return 'maternelle';
    if (/second|lycee|college|high/.test(n)) return 'secondaire';
    if (/univers|superieur|polytech|grande ecole/.test(n)) return 'superieur';
    return 'primaire';
  }
  function buildEstimates(ourSchools, city) {
    var byBucket = {};
    ourSchools.forEach(function (s) {
      if (city && s.city !== city) return;
      var b = kindBucket(s.type);
      var e = byBucket[b] = byBucket[b] || { effectifs: [], standings: {}, n: 0 };
      e.n++;
      if (s.effectif) e.effectifs.push(s.effectif);
      if (s.standing) e.standings[s.standing] = (e.standings[s.standing] || 0) + 1;
    });
    var out = {};
    Object.keys(byBucket).forEach(function (b) {
      var e = byBucket[b];
      e.effectifs.sort(function (a, c) { return a - c; });
      var med = e.effectifs.length ? e.effectifs[Math.floor(e.effectifs.length / 2)] : null;
      var topStanding = '', topN = 0;
      Object.keys(e.standings).forEach(function (k) { if (e.standings[k] > topN) { topN = e.standings[k]; topStanding = k; } });
      out[b] = { medEffectif: med, sample: e.effectifs.length, standing: topStanding, standingN: topN, total: e.n };
    });
    return out;
  }

  function quartiersOf(schools, city) {
    var map = {};
    schools.forEach(function (s) {
      if (city && s.city !== city) return;
      var q = String(s.quartier || '').trim().toUpperCase();
      if (!q) return;
      var k = normalizeText(q);
      if (!map[k]) map[k] = { name: q, count: 0 };
      map[k].count++;
    });
    return Object.keys(map).map(function (k) { return map[k]; }).sort(function (a, b) { return b.count - a.count; });
  }

  function jitterFor(key, span) {
    var hsh = 0; for (var i = 0; i < key.length; i++) { hsh = ((hsh << 5) - hsh + key.charCodeAt(i)) | 0; }
    var a = ((hsh % 1000) / 1000) * Math.PI * 2, r = (((hsh >> 10) % 1000) / 1000) * span;
    return [Math.sin(a) * r, Math.cos(a) * r];
  }

  var _mapCaches = { schools: null, schoolsAt: 0, gps: null, gpsAt: 0, photos: null, photosAt: 0 };
  function invalidateMapCaches() { _mapCaches.schoolsAt = 0; _mapCaches.gpsAt = 0; _mapCaches.photosAt = 0; }
  function buildMapSchools() {
    if (_mapCaches.schools && (Date.now() - _mapCaches.schoolsAt) < 60000) return _mapCaches.schools;
    var recs = (typeof buildSchoolRecords === 'function') ? buildSchoolRecords(fullRows(), fullFups()) : [];
    var gps = schoolGpsIndex();
    var claims = getClaimsMap();
    var out = recs.filter(function (r) { return r && r.schoolName; }).map(function (r) {
      var k = r.key || schoolKey(r.schoolName);
      var g = gps[k] || null;
      var city = String(r.city || '').toUpperCase().trim();
      var cc = CITY_COORDS[city] || null;
      var pos = null, precise = false;
      if (g) { pos = [g.lat, g.lng]; precise = true; }
      else if (cc) { var j = jitterFor(k, 0.025); pos = [cc[0] + j[0], cc[1] + j[1]]; }
      return {
        key: k, name: r.schoolName, city: city, stage: r.stage || 'nouveau',
        effectif: (r.effectif && r.effectif > 0) ? r.effectif : null,
        standing: r.standing || '', type: r.type || '', quartier: r.quartier || r.zone || '',
        location: r.location || '', phone: r.phone || '', contact: r.contactName || '',
        rate: r.rate != null ? r.rate : null, lastTouch: r.lastTouch || null,
        owner: claims[k] ? claims[k].owner : '', pos: pos, precise: precise, gpsAt: g ? g.at : null
      };
    }).filter(function (s) { return !!s.pos; });
    _mapCaches.schools = out; _mapCaches.schoolsAt = Date.now();
    return out;
  }

  window.c27MapFilter = function (k, v) { _mapState[k] = v; refreshMapMarkers(); };
  var _searchTimer = null;
  window.c27MapSearch = function (v) {
    clearTimeout(_searchTimer);
    _searchTimer = setTimeout(function () { _mapState.q = v; refreshMapMarkers(); }, 350);
  };
  window.c27MapTrack = function (k, v) { _mapState[k] = v; refreshTrack(); };

  /* ---------- 10b. Écoles découvertes sur Internet (OpenStreetMap) ---------- */
  // En plus de nos écoles, la carte peut charger TOUTES les écoles connues
  // d'OpenStreetMap (base cartographique mondiale alimentée par la communauté,
  // les gouvernements et l'imagerie satellite) : maternelles, primaires,
  // secondaires et universités, avec leur position réelle. Chaque école
  // découverte est automatiquement rapprochée de notre base : si on ne la
  // connaît pas, elle est marquée « à prospecter ». Requête via l'API Overpass
  // (gratuite, sans clé), mise en cache 14 jours sur l'appareil.
  var OSM_ENDPOINTS = [
    'https://overpass-api.de/api/interpreter',
    'https://overpass.kumi.systems/api/interpreter',
    'https://overpass.private.coffee/api/interpreter'
  ];
  var OSM_CACHE_DAYS = 14;
  var _osmData = {};      // city → [{name,lat,lng,kind,tags}]
  var _osmLoading = '';

  function osmCacheKey(city) { return 'nateiva_c27_osm_' + normalizeText(city).replace(/\s+/g, '_'); }
  function osmKindOf(tags) {
    var a = (tags.amenity || '').toLowerCase();
    var name = normalizeText(tags.name || '');
    if (a === 'university') return 'Université';
    if (a === 'college') return 'Supérieur / Grande école';
    if (a === 'kindergarten') return 'Maternelle';
    if (/universite|university|institut superieur|polytech/.test(name)) return 'Université';
    if (/lycee|lycée|college|collège|secondary|high school|comprehensive/.test(name)) return 'Secondaire';
    if (/maternelle|nursery|kindergarten|creche/.test(name)) return 'Maternelle';
    return 'Primaire / École';
  }
  var OSM_GENERIC_TOKENS = { groupe: 1, scolaire: 1, bilingue: 1, bilingual: 1, complexe: 1, college: 1, lycee: 1, ecole: 1, school: 1, schools: 1, nursery: 1, primary: 1, secondary: 1, high: 1, prive: 1, privee: 1, laic: 1, laique: 1, publique: 1, public: 1, the: 1, and: 1, et: 1, de: 1, du: 1, des: 1, la: 1, le: 1, les: 1, institut: 1, institution: 1, academy: 1, academie: 1, centre: 1, center: 1, gs: 1, gsb: 1, csb: 1, nkk: 1, enieg: 1 };
  function osmNameTokens(name) {
    return normalizeText(name).replace(/[^a-z0-9 ]/g, ' ').split(/\s+/)
      .filter(function (t) { return t.length > 1 && !OSM_GENERIC_TOKENS[t]; });
  }
  function osmMatchesOurs(osmName, ourTokensIndex) {
    var t = osmNameTokens(osmName);
    if (!t.length) return null;
    var best = null, bestScore = 0;
    Object.keys(ourTokensIndex).forEach(function (key) {
      var ours = ourTokensIndex[key];
      if (!ours.length) return;
      var inter = 0;
      t.forEach(function (tok) { if (ours.indexOf(tok) > -1) inter++; });
      var score = inter / Math.max(1, Math.min(t.length, ours.length));
      if (score > bestScore) { bestScore = score; best = key; }
    });
    return bestScore >= 0.6 ? best : null;
  }

  window.c27LoadOsm = function (useCache) {
    var city = (_mapState.city || 'DOUALA').toUpperCase();
    var cc = CITY_COORDS[city];
    var btn = document.getElementById('c27OsmBtn');
    if (!cc) { _toast('Sélectionnez d\'abord une ville connue de la carte', true); return; }
    // cache appareil (le bouton « Mettre à jour » force la requête en ligne)
    if (useCache !== false) {
      try {
        var cached = JSON.parse(localStorage.getItem(osmCacheKey(city)) || 'null');
        if (cached && cached.at && (Date.now() - cached.at) < OSM_CACHE_DAYS * 86400000 && Array.isArray(cached.items)) {
          _osmData[city] = cached.items;
          _mapState.osm = '1';
          refreshMapMarkers();
          return;
        }
      } catch (e) { }
    }
    if (_osmLoading === city) return;
    _osmLoading = city;
    if (btn) { btn.disabled = true; btn.textContent = '🌐 Chargement des écoles de ' + city + '…'; }
    var query = '[out:json][timeout:50];(nwr["amenity"~"^(school|college|university|kindergarten)$"](around:30000,' + cc[0] + ',' + cc[1] + '););out center tags;';
    var tryEndpoint = function (i) {
      if (i >= OSM_ENDPOINTS.length) {
        _osmLoading = '';
        if (btn) { btn.disabled = false; btn.textContent = '🌐 Réessayer le chargement Internet'; }
        _toast('Serveurs OpenStreetMap injoignables — réessayez dans quelques minutes', true);
        return;
      }
      fetch(OSM_ENDPOINTS[i], { method: 'POST', body: 'data=' + encodeURIComponent(query), headers: { 'Content-Type': 'application/x-www-form-urlencoded' } })
        .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
        .then(function (json) {
          var items = (json.elements || []).map(function (el) {
            var lat = el.lat != null ? el.lat : (el.center ? el.center.lat : null);
            var lng = el.lon != null ? el.lon : (el.center ? el.center.lon : null);
            var tags = el.tags || {};
            if (lat == null || lng == null || !tags.name) return null;
            return {
              name: tags.name, lat: lat, lng: lng, kind: osmKindOf(tags),
              operator: tags.operator || '', religion: tags.religion || '',
              capacity: tags.capacity || tags['capacity:pupils'] || '', fee: tags.fee || '',
              phone: tags.phone || tags['contact:phone'] || '',
              quartier: tags['addr:suburb'] || tags['addr:quarter'] || tags['addr:street'] || ''
            };
          }).filter(Boolean);
          _osmData[city] = items;
          try { localStorage.setItem(osmCacheKey(city), JSON.stringify({ at: Date.now(), items: items })); } catch (e) { }
          _osmLoading = '';
          _mapState.osm = '1';
          _toast(items.length + ' écoles trouvées sur Internet pour ' + city + ' ✓');
          var pane = document.getElementById('p-c27');
          if (pane && pane.classList.contains('act')) { rC27(); }
        })
        .catch(function () { tryEndpoint(i + 1); });
    };
    tryEndpoint(0);
  };

  var _dirLoading = false, _dirWaiters = [];
  function ensureDirectory(cb) {
    // Le répertoire (~4 000 écoles) n'est plus chargé au démarrage de l'app
    // mais à la première ouverture de la carte : démarrage bien plus rapide.
    if (Array.isArray(window.NATEIVA_DIRECTORY)) return cb();
    _dirWaiters.push(cb);
    if (_dirLoading) return;
    _dirLoading = true;
    function done() { _dirLoading = false; var w = _dirWaiters.splice(0); w.forEach(function (f) { try { f(); } catch (e) { } }); }
    var sc = document.createElement('script');
    // adresse fixe : gardé sur le téléphone (hors-ligne), revérifié en arrière-plan
    sc.src = 'nateiva-schools-directory.generated.js?v=ref';
    sc.onload = done;
    sc.onerror = function () { window.NATEIVA_DIRECTORY = window.NATEIVA_DIRECTORY || []; done(); };
    document.head.appendChild(sc);
  }
  function entryIsNew(d) {
    // ✨ Nouveauté = ajoutée au répertoire depuis moins de 45 jours (champ
    // addedAt posé par la récolte quand une école apparaît pour la 1re fois).
    if (!d || !d.addedAt) return false;
    var ms = Date.parse(d.addedAt);
    return isFinite(ms) && (Date.now() - ms) < 45 * 86400000;
  }
  function directoryForCity(city) {
    // Répertoire préchargé livré avec l'application (nateiva-schools-directory
    // .generated.js) : disponible sur tous les appareils, même sans réseau.
    var dir = Array.isArray(window.NATEIVA_DIRECTORY) ? window.NATEIVA_DIRECTORY : [];
    return dir.filter(function (d) { return d && String(d.city || '').toUpperCase() === city && d.name && d.lat != null; });
  }
  function discoveredForCity(city) {
    var items = _osmData[city];
    if (!items) {
      try {
        var cached = JSON.parse(localStorage.getItem(osmCacheKey(city)) || 'null');
        if (cached && Array.isArray(cached.items)) { _osmData[city] = cached.items; items = cached.items; }
      } catch (e) { }
    }
    // Fusion répertoire préchargé + résultats en ligne, dédupliqués par nom.
    var merged = (items || []).slice();
    var seen = {};
    merged.forEach(function (d) { seen[normalizeText(d.name)] = 1; });
    directoryForCity(city).forEach(function (d) {
      if (!seen[normalizeText(d.name)]) { merged.push(d); seen[normalizeText(d.name)] = 1; }
    });
    return merged;
  }
  window.c27ExportDirectory = function () {
    // Export du répertoire de la ville courante → à envoyer à Claude pour
    // qu'il soit préchargé dans l'application pour toute l'équipe.
    var city = (_mapState.city || 'DOUALA').toUpperCase();
    var items = discoveredForCity(city).map(function (d) { return Object.assign({ city: city }, d); });
    var blob = new Blob([JSON.stringify(items, null, 1)], { type: 'application/json' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = 'nateiva-repertoire-' + city + '.json'; a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 4000);
    _toast(items.length + ' écoles exportées — envoyez ce fichier à Claude pour les précharger pour toute l\'équipe');
  };

  function renderMapTab(admin) {
    var schools = buildMapSchools();
    var cities = {}; schools.forEach(function (s) { if (s.city) cities[s.city] = (cities[s.city] || 0) + 1; });
    var experts = {};
    if (admin) fullFups().forEach(function (f) { if (f && f.Expert) { var g = readEntryGeo(f); if (g && g.has) experts[canonicalPersonName(f.Expert)] = 1; } });
    var nPrecise = schools.filter(function (s) { return s.precise; }).length;
    var h = '<div class="c27-card">'
      + '<div class="c27-klabel">Carte interactive · OpenStreetMap</div>'
      + '<h3>Écoles sur la carte</h3>'
      + '<p class="c27-sub">Recherchez une école par son nom ou sa zone. Marqueur plein = position GPS réelle (relevée lors d\'une saisie) ; marqueur pâle = position approximative au centre de la ville, précisée automatiquement à la première visite géolocalisée. ' + _fmt(nPrecise) + ' position(s) précise(s) sur ' + _fmt(schools.length) + ' écoles cartographiées.</p>'
      + '<div class="c27-filters" style="align-items:center">'
      + '<select style="font-weight:700;border-color:#B08D2F" onchange="c27MapCity(this.value)">' + Object.keys(CITY_COORDS).sort().map(function (c) { var n = cities[c] || 0; return '<option' + (_mapState.city === c ? ' selected' : '') + ' value="' + _attr(c) + '">📍 ' + _esc(c) + (n ? ' · ' + n + ' école(s) connue(s)' : '') + '</option>'; }).join('') + '</select>'
      + '<select onchange="c27MapFilter(\'quartier\',this.value)"><option value="">Tous les quartiers</option>' + quartiersOf(schools, _mapState.city).map(function (qr) { return '<option' + (normalizeText(_mapState.quartier) === normalizeText(qr.name) ? ' selected' : '') + ' value="' + _attr(qr.name) + '">' + _esc(qr.name) + ' (' + qr.count + ')</option>'; }).join('') + '</select>'
      + '<input type="search" placeholder="🔎 École, quartier, repère…" value="' + _attr(_mapState.q) + '" oninput="c27MapSearch(this.value)">'
      + '</div>'
      + '<div class="c27-filters" style="align-items:center">'
      + '<button id="c27OsmBtn" class="c27-act" onclick="c27LoadOsm(false)">🔄 Mettre à jour la liste Internet (' + _esc(_mapState.city) + ')</button>'
      + (admin ? '<button class="c27-act" onclick="c27ExportDirectory()">💾 Exporter le répertoire</button>' : '')
      + '<button class="c27-act' + (_mapState.zones === '1' ? ' primary' : '') + '" onclick="c27ToggleZones()">🎯 Zones de prospection' + (_mapState.zones === '1' ? ' ✓' : '') + '</button>'
      + '<button class="c27-act" onclick="c27MapFilter(\'labels\', \'' + (_mapState.labels === '1' ? '' : '1') + '\')">' + (_mapState.labels === '1' ? '🏷 Masquer les noms' : '🏷 Afficher les noms') + '</button>'
      + '<details class="c27-det" style="margin:0"><summary style="padding:9px 12px;border:1px solid var(--g200);border-radius:10px">⚙️ Filtres avancés</summary>'
      + '<div class="c27-filters" style="margin-top:10px">'
      + '<select onchange="c27MapFilter(\'stage\',this.value)"><option value="">Tous les statuts</option><option value="gagne"' + (_mapState.stage === 'gagne' ? ' selected' : '') + '>🏆 Signées</option>' + Object.keys(STAGE_LABEL).map(function (s) { return '<option' + (_mapState.stage === s ? ' selected' : '') + ' value="' + s + '">' + STAGE_LABEL[s] + '</option>'; }).join('') + '</select>'
      + '<select onchange="c27MapFilter(\'precise\',this.value)"><option value="">GPS + approximatives</option><option value="1"' + (_mapState.precise === '1' ? ' selected' : '') + '>📍 Positions GPS seulement</option></select>'
      + '<select onchange="c27MapFilter(\'osm\',this.value)">'
      + '<option value=""' + (!_mapState.osm ? ' selected' : '') + '>Nos écoles seulement</option>'
      + '<option value="1"' + (_mapState.osm === '1' ? ' selected' : '') + '>🌐 + écoles Internet</option>'
      + '<option value="new"' + (_mapState.osm === 'new' ? ' selected' : '') + '>🆕 À prospecter seulement</option></select>'
      + '</div></details>'
      + '</div>'
      + '<div id="c27MapStats" style="display:flex;gap:10px;flex-wrap:wrap;margin:0 0 14px"></div>'
      + '<div id="c27ZonesBox" style="margin:0 0 12px"></div>'
      + '<div id="c27MapBox" style="height:480px;border-radius:16px;overflow:hidden;border:1px solid var(--g200);background:var(--g50)"><div class="c27-empty">Chargement de la carte…</div></div>'
      + '<div id="c27MapCount" class="c27-muted" style="margin-top:10px"></div>'
      + '<div id="c27MapConc" style="margin-top:14px"></div>'
      + '<div id="c27OsmList" style="margin-top:14px"></div>'
      + '<div style="display:flex;gap:16px;flex-wrap:wrap;align-items:center;margin-top:12px;padding:12px 16px;border:1px solid var(--g200);border-radius:12px;background:var(--g50);font-size:13px;font-weight:600">'
      + '<span><b style="color:#6B7280;font-size:17px">●</b> École prospectée NATEIVA</span>'
      + '<span><b style="color:#DC2626;font-size:17px">●</b> École SIGNÉE NATEIVA</span>'
      + '<span><b style="color:#F59E0B;font-size:17px">●</b> École Internet (pas encore prospectée)</span>'
      + '<span><b style="color:#FBBF24;font-size:19px">●</b> ✨ Nouvelle au dernier répertoire (< 45 jours)</span>'
      + '</div>'
      + '<div class="c27-note">Une école Internet prospectée par l\'équipe passe automatiquement du jaune au gris (puis au rouge si elle signe). Le statut détaillé du pipeline (chaud, tiède, froid…) reste visible en touchant le marqueur. « Effectif » = nombre d\'élèves déclaré lors de la prospection ; « Standing » = niveau de frais de scolarité estimé par le prospecteur (de Très basse à Très haute). Les écoles Internet (maternelles, primaires, secondaires, universités) proviennent d\'OpenStreetMap, la base cartographique mondiale communautaire — les pages Facebook ne peuvent pas être aspirées automatiquement : une école repérée sur Facebook s\'ajoute en la saisissant une fois, elle apparaîtra ensuite sur la carte.</div>'
      + '</div>';
    if (admin) {
      h += '<div class="c27-card"><div class="c27-klabel">Suivi terrain · Super Admin & Admins</div>'
        + '<h3>🥾 Tournées des prospecteurs</h3>'
        + '<p class="c27-sub">Affiche sur la carte les points GPS des saisies d\'un prospecteur, numérotés dans l\'ordre chronologique et reliés par son parcours : vous voyez où il est réellement passé, quand, et la distance parcourue (calculée à vol d\'oiseau entre points successifs — distance de Haversine).</p>'
        + '<div class="c27-filters">'
        + '<select onchange="c27MapTrack(\'expert\',this.value)"><option value="">— Choisir un prospecteur —</option>' + Object.keys(experts).sort().map(function (e2) { return '<option' + (_mapState.expert === e2 ? ' selected' : '') + ' value="' + _attr(e2) + '">' + _esc(e2) + '</option>'; }).join('') + '</select>'
        + '<select onchange="c27MapTrack(\'period\',this.value)">'
        + '<option value="today"' + (_mapState.period === 'today' ? ' selected' : '') + '>Aujourd\'hui</option>'
        + '<option value="7d"' + (_mapState.period === '7d' ? ' selected' : '') + '>7 derniers jours</option>'
        + '<option value="30d"' + (_mapState.period === '30d' ? ' selected' : '') + '>30 derniers jours</option>'
        + '<option value="c27"' + (_mapState.period === 'c27' ? ' selected' : '') + '>Toute la campagne</option></select>'
        + '</div>'
        + '<div id="c27TrackInfo" class="c27-muted"></div>'
        + '</div>';
    }
    return h;
  }

  function mapFail(msg, err) {
    var box = document.getElementById('c27MapBox');
    if (box) box.innerHTML = '<div class="c27-empty">⚠️ ' + _esc(msg) + (err ? '<br><code style="font-size:11px;color:var(--red)">' + _esc(String(err && err.message || err).slice(0, 180)) + '</code>' : '') + '<br><button class="c27-act primary" style="margin-top:10px" onclick="c27OpenMap()">🔄 Réessayer</button></div>';
  }
  function initMap() {
    var box = document.getElementById('c27MapBox');
    if (!box) return;
    box.innerHTML = '<div class="c27-empty">Chargement de la carte… <span class="c27-muted">(1/3 bibliothèque)</span></div>';
    ensureLeaflet(function () {
      try {
      if (_map) { try { _map.remove(); } catch (eR) { } _map = null; _mapLayer = null; _trackLayer = null; _zonesLayer = null; }
      box.innerHTML = '';
      var center = CITY_COORDS['DOUALA'];
      _map = L.map(box, { scrollWheelZoom: true, preferCanvas: true }).setView(center, 12);
      ensureDirectory(function () { try { refreshMapMarkers(); } catch (eD) { mapFail('Erreur à l\'affichage du répertoire', eD); } });
      L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
        maxZoom: 19,
        attribution: '© OpenStreetMap'
      }).addTo(_map);
      _mapLayer = L.layerGroup().addTo(_map);
      _trackLayer = L.layerGroup().addTo(_map);
      _zonesLayer = L.layerGroup().addTo(_map);
      refreshMapMarkers();
      refreshTrack();
      // Préchargement automatique : cache appareil / répertoire livré, puis
      // mise à jour en ligne silencieuse si rien en cache pour cette ville.
      try {
        var cty = (_mapState.city || 'DOUALA').toUpperCase();
        if (!_osmData[cty] && !localStorage.getItem(osmCacheKey(cty))) setTimeout(function () { window.c27LoadOsm(); }, 800);
      } catch (eA) { }
      } catch (eInit) { mapFail('Erreur à l\'initialisation de la carte', eInit); }
    });
  }

  function refreshMapMarkers() {
    if (!_map || !_mapLayer) return;
    _mapLayer.clearLayers();
    var q = normalizeText(_mapState.q || '');
    var list = buildMapSchools().filter(function (s) {
      if (_mapState.city && s.city !== _mapState.city.toUpperCase()) return false;
      if (_mapState.stage && s.stage !== _mapState.stage) return false;
      if (_mapState.precise === '1' && !s.precise) return false;
      if (_mapState.quartier && normalizeText(s.quartier || '').indexOf(normalizeText(_mapState.quartier)) === -1) return false;
      if (q) {
        var hay = normalizeText([s.name, s.quartier, s.location, s.city].join(' '));
        if (hay.indexOf(q) === -1) return false;
      }
      return true;
    });
    var bounds = [];
    var showLabels = _mapState.labels === '1' && list.length <= 160;
    var photos = schoolPhotoIndex();
    list.forEach(function (s) {
      // Code couleur : 🔴 rouge = école SIGNÉE NATEIVA · ⬜ gris = école
      // prospectée par NATEIVA (pas encore signée) · 🟡 jaune = Internet.
      var color = s.stage === 'gagne' ? '#DC2626' : '#6B7280';
      var photo = photos[s.key] || null;
      var mk = L.circleMarker(s.pos, {
        radius: s.precise ? 9 : 7,
        color: color, weight: s.precise ? 2.5 : 1.5,
        fillColor: color, fillOpacity: s.precise ? 0.85 : 0.3,
        dashArray: s.precise ? null : '3,4'
      });
      var pop = '<div style="font-family:\'DM Sans\',sans-serif;min-width:230px;max-width:280px">'
        + (photo ? '<img src="' + photo.data + '" style="width:100%;max-height:110px;object-fit:cover;border-radius:10px;margin-bottom:7px" alt="Photo école">' : '')
        + '<div style="font-weight:800;font-size:14px;margin-bottom:3px">' + _esc(s.name) + '</div>'
        + '<div style="font-size:11px;color:#78716C;margin-bottom:8px">' + _esc(s.city) + (s.quartier ? ' · ' + _esc(s.quartier) : '') + (s.location ? ' · ' + _esc(s.location) : '') + (s.precise ? '' : ' · <i>position approximative</i>') + '</div>'
        + '<div style="display:grid;grid-template-columns:1fr 1fr;gap:4px;font-size:12px;margin-bottom:8px">'
        + '<div>📶 <b>' + (STAGE_LABEL[s.stage] || (s.stage === 'gagne' ? '🏆 Signée' : s.stage)) + '</b></div>'
        + '<div>🎯 Taux : <b>' + (s.rate != null ? s.rate + '%' : '—') + '</b></div>'
        + '<div>👩‍🎓 Élèves : <b>' + (s.effectif ? _fmt(s.effectif) : '—') + '</b></div>'
        + '<div>🏷 Standing : <b>' + (s.standing ? _esc(s.standing) : '—') + '</b></div>'
        + '<div>🏫 ' + (s.type ? _esc(s.type) : '—') + '</div>'
        + '<div>👑 ' + (s.owner ? _esc(s.owner) : 'Libre') + '</div>'
        + '</div>'
        + (s.contact || s.phone ? '<div style="font-size:12px;margin-bottom:8px">' + _esc(s.contact || '') + (s.phone ? ' · <a href="tel:' + _attr(s.phone) + '">' + _esc(s.phone) + '</a>' : '') + '</div>' : '')
        + '<div style="display:flex;gap:6px">'
        + '<button onclick="c27StartEntry(' + jsArg(s.name) + ',' + jsArg(s.city) + ',' + jsArg(s.contact) + ',' + jsArg(s.phone) + ')" style="flex:1;background:#1C1917;color:#F4EBD6;border:none;border-radius:8px;padding:7px;font-weight:700;cursor:pointer">✍️ Saisir</button>'
        + (s.phone ? '<a href="tel:' + _attr(s.phone) + '" style="flex:1;text-align:center;border:1px solid #E7E5E4;border-radius:8px;padding:7px;text-decoration:none;color:#1C1917;font-weight:700">📞</a>' : '')
        + '</div></div>';
      mk.bindPopup(pop);
      if (showLabels) mk.bindTooltip(s.name, { permanent: true, direction: 'top', offset: [0, -8], className: 'c27-maplabel' });
      mk.addTo(_mapLayer);
      bounds.push(s.pos);
    });
    // — Écoles découvertes sur Internet (OpenStreetMap) —
    var osmShown = 0, osmNew = 0;
    var _osmFiltered = [];
    if (_mapState.osm) {
      var city = (_mapState.city || 'DOUALA').toUpperCase();
      var discovered = discoveredForCity(city);
      if (discovered.length) {
        // index de rapprochement : école connue → jetons de nom significatifs
        var ourIdx = {};
        buildMapSchools().forEach(function (s) { ourIdx[s.name] = osmNameTokens(s.name); });
        discovered.forEach(function (d) {
          var known = osmMatchesOurs(d.name, ourIdx);
          if (_mapState.quartier && normalizeText(d.quartier || '').indexOf(normalizeText(_mapState.quartier)) === -1) return;
          if (known) {
            // École Internet déjà prospectée par NATEIVA : elle est passée du
            // jaune au gris — notre marqueur gris la représente, pas de doublon.
            _osmFiltered.push({ name: d.name, kind: d.kind, quartier: d.quartier || '', phone: d.phone || '', capacity: d.capacity || '', operator: d.operator || '', known: known, lat: d.lat, lng: d.lng, isNew: false, addedAt: '' });
            osmShown++;
            return;
          }
          if (q) {
            var hay2 = normalizeText([d.name, d.kind, d.quartier, d.operator].join(' '));
            if (hay2.indexOf(q) === -1) return;
          }
          osmShown++;
          osmNew++;
          _osmFiltered.push({ name: d.name, kind: d.kind, quartier: d.quartier || '', phone: d.phone || '', capacity: d.capacity || '', operator: d.operator || '', known: '', lat: d.lat, lng: d.lng, isNew: isNew, addedAt: d.addedAt || '' });
          // 🟡 jaune = Internet pas prospectée · ✨ nouveauté = jaune vif + anneau
          var isNew = entryIsNew(d);
          var col = isNew ? '#FBBF24' : '#F59E0B';
          var mk2 = L.circleMarker([d.lat, d.lng], {
            radius: isNew ? 11 : 8, color: isNew ? '#92400E' : '#B45309', weight: isNew ? 3 : 1.5,
            fillColor: col, fillOpacity: isNew ? 0.95 : 0.85
          });
          var pop2 = '<div style="font-family:\'DM Sans\',sans-serif;min-width:220px;max-width:270px">'
            + '<div style="font-weight:800;font-size:14px;margin-bottom:3px">' + _esc(d.name) + '</div>'
            + (entryIsNew(d) ? '<div style="background:#FEF3C7;color:#92400E;font-weight:800;font-size:11px;border-radius:7px;padding:4px 8px;margin-bottom:6px">✨ NOUVELLE — ajoutée au répertoire le ' + _esc(d.addedAt) + '</div>' : '')
            + '<div style="font-size:11px;color:#57534E;font-weight:700;margin-bottom:6px">🌐 Trouvée sur Internet — ' + _esc(d.kind) + '</div>'
            + '<div style="font-size:12px;line-height:1.7;margin-bottom:8px">'
            + (known ? '🔗 Correspond à notre école « <b>' + _esc(known) + '</b> »' : '🆕 <b>Pas encore prospectée par NATEIVA</b>')
            + (d.quartier ? '<br>📍 ' + _esc(d.quartier) : (function () { var nq = nearestQuartier(d.lat, d.lng); return nq ? '<br>📍 près de ' + _esc(nq.q) + ' (≈ ' + nq.km.toFixed(1) + ' km, estimé)' : ''; })())
            + (d.operator ? '<br>🏛 ' + _esc(d.operator) : '')
            + (d.capacity ? '<br>👩‍🎓 Capacité estimée : ' + _esc(d.capacity) : '')
            + (d.phone ? '<br>📞 <a href="tel:' + _attr(d.phone) + '">' + _esc(d.phone) + '</a>' : '')
            + '</div>'
            + (known ? '' : '<button onclick="c27StartEntry(' + jsArg(d.name) + ',' + jsArg(city) + ',\'\',' + jsArg(d.phone || '') + ')" style="width:100%;background:#1C1917;color:#F4EBD6;border:none;border-radius:8px;padding:8px;font-weight:700;cursor:pointer">✍️ Prospecter cette école</button>')
            + '</div>';
          mk2.bindPopup(pop2);
          if (showLabels) mk2.bindTooltip(d.name, { permanent: true, direction: 'top', offset: [0, -8], className: 'c27-maplabel c27-maplabel-osm' });
          mk2.addTo(_mapLayer);
          bounds.push([d.lat, d.lng]);
        });
      }
    }
    // Compteurs clés de la ville affichée
    try {
      var statsEl = document.getElementById('c27MapStats');
      if (statsEl) {
        var signedPrev = 0, signedCur = 0;
        list.forEach(function (s0) {
          if (s0.stage !== 'gagne') return;
          var when = s0.closedAt ? s0.closedAt : s0.lastTouch;
          var ms0 = when ? when.getTime() : null;
          if (ms0 != null && ms0 >= START_MS) signedCur++; else signedPrev++;
        });
        function statChip(dot, label, val) {
          return '<span style="display:inline-flex;align-items:center;gap:8px;background:var(--paper);border:1px solid var(--g200);border-radius:12px;padding:10px 16px">'
            + '<b style="color:' + dot + ';font-size:18px">●</b>'
            + '<span style="font-family:Fraunces,serif;font-size:21px;font-weight:600">' + _fmt(val) + '</span>'
            + '<span style="font-size:11.5px;color:var(--g500);max-width:130px;line-height:1.3">' + label + '</span></span>';
        }
        var nNew = _osmFiltered.filter(function (x) { return x.isNew && !x.known; }).length;
        statsEl.innerHTML = statChip('#6B7280', 'écoles prospectées<br>(' + _esc(_mapState.city) + ')', list.length)
          + statChip('#DC2626', 'signées campagne<br>précédente', signedPrev)
          + statChip('#DC2626', 'signées cette<br>année (' + CFG.YEAR + ')', signedCur)
          + statChip('#F59E0B', 'Internet — pas<br>encore prospectées', osmNew)
          + (nNew ? statChip('#FBBF24', '✨ nouvelles au<br>dernier répertoire', nNew) : '');
      }
    } catch (eS) { }
    var count = document.getElementById('c27MapCount');
    if (count) {
      var txt = list.length + ' école(s) de notre base affichée(s)' + (_mapState.q ? ' pour « ' + _mapState.q + ' »' : '');
      if (_mapState.osm) txt += ' · 🌐 ' + osmShown + ' école(s) Internet dont ' + osmNew + ' à prospecter';
      count.textContent = txt;
    }
    renderConcentration(list, _osmFiltered);
    renderOsmList(list, _osmFiltered);
    try { drawZones(list, _osmFiltered); } catch (eZ) { }
    if (bounds.length) { try { _map.fitBounds(bounds, { padding: [30, 30], maxZoom: 14 }); } catch (e) { } }
  }

  /* ---- 🎯 Zones de prospection : clusters + point de départ + parcours ---- */
  // Cibles = écoles non signées affichées + écoles Internet « à prospecter ».
  // Regroupement : une école rejoint une zone si elle est à ≤ 1,1 km du centre
  // de la zone (regroupement glouton). Pour chaque zone (≥ 3 écoles), on
  // calcule le parcours « plus proche voisin » en essayant plusieurs points de
  // départ et on garde le plus court : d'où le 🚩 Départ et la direction.
  var _zonesLayer = null;
  var _lastZones = [];
  function bearingLabel(a, b) {
    var dLng = (b.lng - a.lng) * Math.cos((a.lat + b.lat) / 2 * Math.PI / 180);
    var dLat = b.lat - a.lat;
    var ang = (Math.atan2(dLng, dLat) * 180 / Math.PI + 360) % 360;
    var dirs = ['nord', 'nord-est', 'est', 'sud-est', 'sud', 'sud-ouest', 'ouest', 'nord-ouest'];
    return dirs[Math.round(ang / 45) % 8];
  }
  function nnPath(points, startIdx) {
    var left = points.slice(), order = [], cur = left.splice(startIdx, 1)[0], km = 0;
    order.push(cur);
    while (left.length) {
      var bi = 0, bd = Infinity;
      for (var i = 0; i < left.length; i++) { var d = kmBetween(cur, left[i]); if (d < bd) { bd = d; bi = i; } }
      km += bd; cur = left.splice(bi, 1)[0]; order.push(cur);
    }
    return { order: order, km: km };
  }
  function computeZones(targets) {
    var clusters = [];
    targets.forEach(function (t) {
      var best = null, bd = Infinity;
      clusters.forEach(function (c) { var d = kmBetween(t, c.center); if (d < bd) { bd = d; best = c; } });
      if (best && bd <= 1.1) {
        best.points.push(t);
        best.center = {
          lat: best.points.reduce(function (a, p) { return a + p.lat; }, 0) / best.points.length,
          lng: best.points.reduce(function (a, p) { return a + p.lng; }, 0) / best.points.length
        };
      } else {
        clusters.push({ points: [t], center: { lat: t.lat, lng: t.lng } });
      }
    });
    return clusters.filter(function (c) { return c.points.length >= 3; })
      .sort(function (a, b) { return b.points.length - a.points.length; })
      .slice(0, 8)
      .map(function (c, idx) {
        var pts = c.points.slice(0, 40);
        var tries = Math.min(pts.length, 12), best = null;
        for (var i = 0; i < tries; i++) {
          var p = nnPath(pts, Math.floor(i * pts.length / tries));
          if (!best || p.km < best.km) best = p;
        }
        var quartCount = {};
        c.points.forEach(function (p) { var q = String(p.quartier || '').trim().toUpperCase(); if (q) quartCount[q] = (quartCount[q] || 0) + 1; });
        var topQ = '', tn = 0;
        Object.keys(quartCount).forEach(function (q) { if (quartCount[q] > tn) { tn = quartCount[q]; topQ = q; } });
        return {
          rank: idx + 1, count: c.points.length, center: c.center, quartier: topQ,
          order: best.order, km: best.km,
          start: best.order[0],
          dir: bearingLabel(best.order[0], best.order[best.order.length - 1])
        };
      });
  }
  window.c27ZoneFocus = function (i) {
    var z = _lastZones[i];
    if (!z || !_map) return;
    try { _map.fitBounds(z.order.map(function (p) { return [p.lat, p.lng]; }), { padding: [50, 50], maxZoom: 16 }); } catch (e) { }
  };
  function drawZones(list, osmRows) {
    var box = document.getElementById('c27ZonesBox');
    if (_zonesLayer) _zonesLayer.clearLayers();
    if (_mapState.zones !== '1') { if (box) box.innerHTML = ''; _lastZones = []; return; }
    if (!_zonesLayer && _map) _zonesLayer = L.layerGroup().addTo(_map);
    var targets = [];
    list.forEach(function (s) { if (s.stage !== 'gagne') targets.push({ lat: s.pos[0], lng: s.pos[1], name: s.name, quartier: s.quartier, src: 'nateiva' }); });
    (osmRows || []).forEach(function (d) { if (!d.known && d.lat != null) targets.push({ lat: d.lat, lng: d.lng, name: d.name, quartier: d.quartier, src: 'osm' }); });
    _lastZones = computeZones(targets);
    if (!_lastZones.length) {
      if (box) box.innerHTML = '<div class="c27-note">🎯 Pas assez d\'écoles regroupées avec les filtres actuels. Ajoutez les écoles Internet de la ville pour révéler les zones denses.</div>';
      return;
    }
    _lastZones.forEach(function (z) {
      var radius = Math.max.apply(null, z.order.map(function (p) { return kmBetween(p, z.center); })) * 1000 + 160;
      L.circle([z.center.lat, z.center.lng], { radius: radius, color: '#B08D2F', weight: 2, dashArray: '8,6', fillColor: '#D4AF37', fillOpacity: 0.08 }).addTo(_zonesLayer);
      L.polyline(z.order.map(function (p) { return [p.lat, p.lng]; }), { color: '#B08D2F', weight: 3, opacity: 0.85 }).addTo(_zonesLayer);
      L.marker([z.start.lat, z.start.lng], {
        icon: L.divIcon({ className: '', html: '<div style="background:#1C1917;color:#F4EBD6;border:2px solid #D4AF37;border-radius:10px;padding:4px 9px;font:800 11.5px \'DM Sans\',sans-serif;white-space:nowrap;box-shadow:0 3px 10px rgba(0,0,0,.35)">🚩 Départ Z' + z.rank + '</div>', iconSize: [1, 1], iconAnchor: [10, 28] })
      }).addTo(_zonesLayer);
      z.order.forEach(function (p, j) {
        if (j === 0) return;
        L.marker([p.lat, p.lng], {
          icon: L.divIcon({ className: '', html: '<div style="background:#B08D2F;color:#fff;border:1.5px solid #fff;border-radius:50%;width:19px;height:19px;display:flex;align-items:center;justify-content:center;font:700 10px \'DM Sans\',sans-serif">' + (j + 1) + '</div>', iconSize: [19, 19], iconAnchor: [10, 10] })
        }).bindPopup('<b>' + (j + 1) + '. ' + _esc(p.name) + '</b>').addTo(_zonesLayer);
      });
    });
    if (box) {
      var h = '<div class="c27-card" style="padding:16px 18px;margin-bottom:0"><div class="c27-klabel">Où commencer pour toucher le plus d\'écoles</div>';
      _lastZones.forEach(function (z, i) {
        h += '<div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:9px 0;border-bottom:1px dashed var(--g200)">'
          + '<span class="c27-chip chaud">Zone ' + z.rank + '</span>'
          + '<b>' + z.count + ' écoles</b>'
          + (z.quartier ? '<span class="c27-muted">' + _esc(z.quartier) + '</span>' : '')
          + '<span class="c27-muted">🚩 départ : <b>' + _esc(z.start.name) + '</b> · direction ' + z.dir + ' · parcours ≈ ' + z.km.toFixed(1) + ' km</span>'
          + '<button class="c27-act" onclick="c27ZoneFocus(' + i + ')">Voir</button>'
          + '</div>';
      });
      h += '<div class="c27-note">Zone = écoles non signées (nôtres + Internet « à prospecter ») à moins de 1,1 km les unes des autres, classées par nombre d\'écoles. Parcours = ordre de visite « plus proche voisin » (chaque étape va à l\'école la plus proche), départ choisi pour minimiser la distance totale ; « ≈ km » = distance à vol d\'oiseau cumulée. Numéros 2, 3, 4… sur la carte = ordre de passage conseillé.</div></div>';
      box.innerHTML = h;
    }
  }

  // Liste de concentration : où les écoles sont-elles les plus regroupées ?
  // Agrégées par quartier sur la sélection courante de la carte ; cliquer une
  // ligne filtre la carte sur ce quartier. Export CSV disponible.
  window.c27ConcPick = function (q) { _mapState.quartier = (normalizeText(_mapState.quartier) === normalizeText(q)) ? '' : q; rC27(); };
  var _lastConc = [];
  window.c27ExportConc = function () {
    var rows = [['Quartier', 'Nos ecoles', 'Signees', 'Chaudes', 'Internet a prospecter', 'Total']];
    _lastConc.forEach(function (r) { rows.push([r.name, r.ours, r.signed, r.hot, r.osmNew, r.total]); });
    downloadCsv('nateiva-concentration-quartiers' + (_mapState.city ? '-' + _mapState.city : '') + '.csv', rows);
  };
  function renderConcentration(list, osmFiltered) {
    var box = document.getElementById('c27MapConc');
    if (!box) return;
    var map = {};
    function bucket(q) {
      var name = String(q || '').trim().toUpperCase() || '(QUARTIER NON RENSEIGNÉ)';
      var k = normalizeText(name);
      if (!map[k]) map[k] = { name: name, ours: 0, signed: 0, hot: 0, osmNew: 0, total: 0 };
      return map[k];
    }
    list.forEach(function (s) {
      var b = bucket(s.quartier);
      b.ours++; b.total++;
      if (s.stage === 'gagne') b.signed++;
      if (s.stage === 'chaud') b.hot++;
    });
    (osmFiltered || []).forEach(function (d) {
      var b = bucket(d.quartier);
      b.total++;
      if (!d.known) b.osmNew++;
    });
    var rows = Object.keys(map).map(function (k) { return map[k]; }).sort(function (a, b) { return b.total - a.total; });
    _lastConc = rows;
    if (!rows.length) { box.innerHTML = ''; return; }
    var h = '<details class="c27-det" open><summary style="font-size:13px;font-weight:700;color:var(--g700)">📊 Concentration par quartier (' + rows.length + ') — où les écoles sont le plus regroupées <button class="c27-act" style="margin-left:10px" onclick="event.preventDefault();c27ExportConc()">⬇️ CSV</button></summary>'
      + '<div style="overflow-x:auto;margin-top:10px"><table class="c27-tbl"><thead><tr><th>Quartier</th><th>Nos écoles</th><th>Signées</th><th>🔥 Chaudes</th><th>🌐 À prospecter</th><th>Total</th></tr></thead><tbody>';
    rows.slice(0, 40).forEach(function (r) {
      var active = normalizeText(_mapState.quartier) === normalizeText(r.name);
      h += '<tr onclick="c27ConcPick(' + jsArg(r.name) + ')" style="cursor:pointer' + (active ? ';background:var(--c27-gold-soft)' : '') + '">'
        + '<td class="c27-school">' + (active ? '📍 ' : '') + _esc(r.name) + '</td>'
        + '<td>' + r.ours + '</td><td>' + r.signed + '</td><td>' + r.hot + '</td><td>' + r.osmNew + '</td><td><b>' + r.total + '</b></td></tr>';
    });
    h += '</tbody></table></div><div class="c27-note">Total = nos écoles affichées + écoles Internet affichées du quartier (selon les filtres actifs). Toucher une ligne filtre la carte sur ce quartier ; retoucher la même ligne annule le filtre. « 🌐 À prospecter » nécessite d\'avoir chargé les écoles Internet de la ville.</div></details>';
    box.innerHTML = h;
  }

  var _lastOsmRows = [];
  window.c27ExportOsm = function () {
    var rows = [['Ecole', 'Type', 'Quartier', 'Telephone', 'Eleves (est.)', 'Source eleves', 'Frais (standing est.)', 'Source frais', 'Statut NATEIVA']];
    _lastOsmRows.forEach(function (r) { rows.push([r.name, r.kind, r.quartier, r.phone, r.students, r.studentsSrc, r.fees, r.feesSrc, r.status]); });
    downloadCsv('nateiva-ecoles-internet' + (_mapState.city ? '-' + _mapState.city : '-DOUALA') + '.csv', rows);
  };
  function renderOsmList(ourSchools, osmRows) {
    var box = document.getElementById('c27OsmList');
    if (!box) return;
    if (!_mapState.osm) {
      box.innerHTML = '<div class="c27-note">🌐 Chargez les écoles Internet de la ville (bouton ci-dessus) pour obtenir la liste complète avec téléphone, élèves estimés et frais estimés.</div>';
      _lastOsmRows = [];
      return;
    }
    var city = (_mapState.city || 'DOUALA').toUpperCase();
    var est = buildEstimates(ourSchools, city);
    var ourByName = {};
    ourSchools.forEach(function (s) { ourByName[s.name] = s; });
    var rows = (osmRows || []).map(function (d) {
      var ours = d.known ? ourByName[d.known] : null;
      var b = kindBucket(d.kind);
      var e = est[b] || null;
      var students, studentsSrc;
      if (ours && ours.effectif) { students = String(ours.effectif); studentsSrc = 'déclaré lors de notre prospection'; }
      else if (d.capacity) { students = String(d.capacity); studentsSrc = 'capacité indiquée sur OpenStreetMap'; }
      else if (e && e.medEffectif) { students = '≈ ' + _fmt(e.medEffectif); studentsSrc = 'est. : médiane des ' + e.sample + ' écoles ' + b + ' connues à ' + city; }
      else { students = '—'; studentsSrc = 'aucune donnée de référence'; }
      var fees, feesSrc;
      if (ours && ours.standing) { fees = ours.standing; feesSrc = 'standing relevé lors de notre prospection'; }
      else if (e && e.standing) { fees = '≈ ' + e.standing; feesSrc = 'est. : standing le plus fréquent des écoles ' + b + ' connues à ' + city + ' (' + e.standingN + '/' + e.total + ')'; }
      else { fees = '—'; feesSrc = 'aucune donnée de référence'; }
      var phone = d.phone || (ours && ours.phone) || '';
      return { name: d.name, kind: d.kind, quartier: d.quartier, phone: phone, students: students, studentsSrc: studentsSrc, fees: fees, feesSrc: feesSrc, status: d.known ? 'Connue (' + d.known + ')' : 'À prospecter', known: !!d.known, isNew: !!d.isNew, addedAt: d.addedAt || '', lat: d.lat, lng: d.lng };
    }).sort(function (a, b2) {
      if (a.isNew !== b2.isNew) return a.isNew ? -1 : 1;     // ✨ nouveautés d'abord
      if (a.known !== b2.known) return a.known ? 1 : -1;      // puis à prospecter
      return a.name.localeCompare(b2.name);
    });
    _lastOsmRows = rows;
    if (!rows.length) { box.innerHTML = '<div class="c27-note">Aucune école Internet pour ces filtres.</div>'; return; }
    var h = '<details class="c27-det" open><summary style="font-size:13px;font-weight:700;color:var(--g700)">🌐 Liste des écoles trouvées sur Internet (' + rows.length + ') <button class="c27-act" style="margin-left:10px" onclick="event.preventDefault();c27ExportOsm()">⬇️ CSV</button></summary>'
      + '<div style="overflow-x:auto;margin-top:10px"><table class="c27-tbl"><thead><tr><th>École</th><th>Type</th><th>Quartier</th><th>📞 Téléphone</th><th>👩‍🎓 Élèves</th><th>🏷 Frais (standing)</th><th>Statut</th><th></th></tr></thead><tbody>';
    rows.slice(0, 120).forEach(function (r) {
      h += '<tr' + (r.isNew ? ' style="background:#FFFBEB"' : '') + '><td class="c27-school">' + (r.isNew ? '✨ ' : '') + _esc(r.name) + (r.isNew ? '<div class="c27-muted">nouvelle — ajoutée le ' + _esc(r.addedAt) + '</div>' : '') + '</td>'
        + '<td>' + _esc(r.kind) + '</td>'
        + '<td>' + (r.quartier ? _esc(r.quartier) : (function () { var nq = nearestQuartier(r.lat, r.lng); return nq ? '<span class="c27-muted" title="Quartier estimé : école connue la plus proche avec quartier renseigné, à ' + nq.km.toFixed(1) + ' km">≈ près de ' + _esc(nq.q) + '</span>' : '<span class="c27-muted">—</span>'; })()) + '</td>'
        + '<td>' + (r.phone ? '<a href="tel:' + _attr(r.phone) + '">' + _esc(r.phone) + '</a>' : '<span class="c27-muted">non publié</span>') + '</td>'
        + '<td title="' + _attr(r.studentsSrc) + '">' + _esc(r.students) + '</td>'
        + '<td title="' + _attr(r.feesSrc) + '">' + _esc(r.fees) + '</td>'
        + '<td>' + (r.known ? '<span class="c27-chip pris">🔗 Connue</span>' : '<span class="c27-chip libre">🆕 À prospecter</span>') + '</td>'
        + '<td style="white-space:nowrap">' + (r.known ? '' : '<button class="c27-act primary" onclick="c27StartEntry(' + jsArg(r.name) + ',' + jsArg(city) + ',\'\',' + jsArg(r.phone) + ')">✍️ Prospecter</button>') + '</td></tr>';
    });
    h += '</tbody></table></div>'
      + '<div class="c27-note">« ≈ » = estimation calculée depuis NOTRE base : élèves ≈ médiane des effectifs déclarés des écoles du même niveau connues dans la ville ; frais ≈ standing (niveau de frais de scolarité, de Très basse à Très haute) le plus fréquent de ces écoles. Survolez/touchez une valeur pour voir son calcul exact. Téléphone : celui publié en ligne, ou celui de notre base si l\'école est déjà connue — la plupart des écoles ne le publient pas : il se récupère au premier appel ou passage. Sources : OpenStreetMap (automatique) + répertoire préchargé dans l\'application. Facebook et Google Maps ne permettent pas l\'aspiration automatique ; les annuaires officiels (MINEDUB, MINESEC, MINESUP, ANIPES…) sont des listes à importer : envoyez toute liste à Claude (ou l\'export 💾 du Super Admin) et elle sera préchargée ici pour toute l\'équipe.</div></details>';
    box.innerHTML = h;
  }

  function refreshTrack() {
    if (!_map || !_trackLayer) return;
    _trackLayer.clearLayers();
    var info = document.getElementById('c27TrackInfo');
    if (!_mapState.expert) { if (info) info.textContent = ''; return; }
    var now = Date.now();
    var from = _mapState.period === 'today' ? new Date(new Date().setHours(0, 0, 0, 0)).getTime()
      : _mapState.period === '7d' ? now - 7 * 86400000
        : _mapState.period === '30d' ? now - 30 * 86400000
          : START_MS;
    var pts = fullFups().filter(function (f) {
      if (!f || !samePerson(f.Expert, _mapState.expert)) return false;
      var m = tsMs(f.Timestamp);
      if (m == null || m < from) return false;
      var g = readEntryGeo(f);
      return g && g.has;
    }).map(function (f) {
      var g = readEntryGeo(f);
      return { lat: g.lat, lng: g.lng, ts: tsMs(f.Timestamp), school: f.SchoolName || '', type: f.FollowupType || '' };
    }).sort(function (a, b) { return a.ts - b.ts; });
    if (!pts.length) { if (info) info.textContent = 'Aucun point GPS pour ' + _mapState.expert + ' sur cette période.'; return; }
    var km = 0, path = [];
    pts.forEach(function (p, i) {
      path.push([p.lat, p.lng]);
      if (i > 0) km += kmBetween(pts[i - 1], p);
      var mk = L.marker([p.lat, p.lng], {
        icon: L.divIcon({
          className: '',
          html: '<div style="background:#B08D2F;color:#fff;border:2px solid #fff;border-radius:50%;width:26px;height:26px;display:flex;align-items:center;justify-content:center;font:700 12px \'DM Sans\',sans-serif;box-shadow:0 2px 6px rgba(0,0,0,.3)">' + (i + 1) + '</div>',
          iconSize: [26, 26], iconAnchor: [13, 13]
        })
      });
      mk.bindPopup('<b>' + (i + 1) + '. ' + _esc(p.school) + '</b><br>' + new Date(p.ts).toLocaleString('fr-FR') + ' · ' + _esc(p.type));
      mk.addTo(_trackLayer);
    });
    L.polyline(path, { color: '#B08D2F', weight: 3, dashArray: '6,8', opacity: 0.8 }).addTo(_trackLayer);
    if (info) info.innerHTML = '<b>' + _esc(_mapState.expert) + '</b> : ' + pts.length + ' point(s) GPS · ~' + km.toFixed(1) + ' km parcourus (vol d\'oiseau entre points successifs) · du ' + new Date(pts[0].ts).toLocaleString('fr-FR') + ' au ' + new Date(pts[pts.length - 1].ts).toLocaleString('fr-FR');
    try { _map.fitBounds(path, { padding: [40, 40], maxZoom: 15 }); } catch (e) { }
  }

  /* ======================= 11. PHOTO TERRAIN OBLIGATOIRE ================== */
  // Pour toute VISITE terrain : une photo de l'école prise SUR PLACE, avec
  // l'appareil photo (capture="environment" ouvre directement la caméra sur
  // mobile). Une image choisie dans la galerie est rejetée : le fichier doit
  // dater de moins de 5 minutes. La photo est compressée (~560 px) et voyage
  // dans les métadonnées de la saisie ; l'heure de prise et la position GPS
  // sont enregistrées avec elle.
  var PHOTO_MAX_AGE_MS = 5 * 60 * 1000;
  var PHOTO_MAX_B64 = 45000; // la colonne notes (TEXT, 64 Ko) doit tout contenir avant la migration MEDIUMTEXT
  var _photoState = null;

  function photoRequired() {
    var sel = document.getElementById('fuType');
    if (!sel) return false;
    if (window.followupEditMode === 'edit') return false; // l'édition garde la photo d'origine
    if (sel.value !== 'VISIT') return false;
    return !hasPriorVisitPhoto(currentFormSchoolName()); // première visite sur place → photo
  }
  function hasPriorVisitPhoto(schoolName) {
    // On peut prospecter au téléphone d'abord ; la photo est due à la
    // PREMIÈRE visite physique de l'école seulement.
    var k = schoolKey(schoolName || '');
    if (!k) return false;
    return fullFups().some(function (f) {
      if (!f || schoolKey(f.SchoolName) !== k) return false;
      if (f.FollowupType !== 'VISIT' && f.FollowupType !== 'PROSPECTION') return false;
      if (!inCampaign(f.Timestamp)) return false;
      return !!entryMetaOf(f).photoAt;
    });
  }

  function ensurePhotoField() {
    try {
      var notes = document.getElementById('fuNotes');
      if (!notes || document.getElementById('c27PhotoWrap')) { updatePhotoUi(); return; }
      var locEl = document.getElementById('fuLocation');
      var field = (locEl && locEl.closest ? locEl.closest('.form-field') : null) || (notes.closest ? notes.closest('.form-field') : null);
      if (!field || !field.parentNode) return;
      var wrap = document.createElement('div');
      wrap.className = 'form-field full';
      wrap.style.gridColumn = '1/-1';
      wrap.id = 'c27PhotoWrap';
      wrap.innerHTML = '<div style="background:linear-gradient(135deg,#F7F1E3,#FAFAF9);border:1.5px solid #B08D2F;border-radius:12px;padding:14px 16px">'
        + '<label style="font-weight:800;color:#7A5F1C;text-transform:uppercase;letter-spacing:.06em;font-size:11px">📸 Photo des lieux <span id="c27PhotoReq" style="color:#B91C1C"></span></label>'
        + '<div style="font-size:12px;color:#78716C;margin:4px 0 10px">Prise sur place avec l\'appareil photo (façade ou plaque de l\'école). Les images de la galerie sont refusées.</div>'
        + '<input type="file" id="c27PhotoInput" accept="image/*" capture="environment" style="display:none">'
        + '<div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap">'
        + '<button type="button" class="c27-ask-btn" style="margin-top:0" onclick="document.getElementById(\'c27PhotoInput\').click()">📸 Prendre la photo</button>'
        + '<img id="c27PhotoPreview" style="display:none;height:64px;border-radius:9px;border:2px solid #B08D2F">'
        + '<span id="c27PhotoStatus" style="font-size:12.5px;font-weight:600;color:#78716C"></span>'
        + '</div></div>';
      field.parentNode.insertBefore(wrap, field.nextSibling);
      document.getElementById('c27PhotoInput').addEventListener('change', onPhotoPicked);
      updatePhotoUi();
    } catch (e) { }
  }

  function updatePhotoUi() {
    var wrap = document.getElementById('c27PhotoWrap');
    if (!wrap) return;
    var req = document.getElementById('c27PhotoReq');
    var needed = photoRequired();
    wrap.style.display = ''; // toujours disponible : photo des lieux prise depuis l'application
    if (req) { req.textContent = needed ? '· OBLIGATOIRE (première visite de cette école)' : '· facultative'; req.style.color = needed ? '#B91C1C' : '#78716C'; }
  }

  var _pendingSubmit = false;

  function currentFormSchoolName() {
    try {
      var sel = document.getElementById('fuSchool');
      if (!sel) return '';
      if (sel.value === '__other__') { var c = document.getElementById('fuSchoolCustom'); return c ? c.value : ''; }
      return sel.value || '';
    } catch (e) { return ''; }
  }

  // --- OCR (Optical Character Recognition) : lire le nom de l'école sur la photo ---
  function ensureTesseract(cb) {
    if (window.Tesseract) return cb(true);
    var sc = document.getElementById('c27-tess-js');
    if (sc) { sc.addEventListener('load', function () { cb(!!window.Tesseract); }); return; }
    sc = document.createElement('script');
    sc.id = 'c27-tess-js';
    sc.src = 'https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js';
    sc.onload = function () { cb(!!window.Tesseract); };
    sc.onerror = function () { cb(false); };
    document.head.appendChild(sc);
  }
  function ocrMatchSchool(text, schoolName) {
    var hay = normalizeText(text || '').replace(/[^a-z0-9 ]/g, ' ');
    var toks = osmNameTokens(schoolName || '');
    if (!hay.trim()) return { status: 'unreadable', score: 0 };
    if (!toks.length) return { status: 'unreadable', score: 0 };
    var found = 0, strong = false;
    toks.forEach(function (t) { if (hay.indexOf(t) > -1) { found++; if (t.length >= 4) strong = true; } });
    var score = Math.round(100 * found / toks.length);
    return { status: (score >= 40 || strong) ? 'match' : 'mismatch', score: score };
  }
  function runPhotoOcr(img, schoolName, done) {
    try {
      var scale = Math.min(1, 1000 / Math.max(img.width, img.height));
      var cv = document.createElement('canvas');
      cv.width = Math.max(1, Math.round(img.width * scale));
      cv.height = Math.max(1, Math.round(img.height * scale));
      cv.getContext('2d').drawImage(img, 0, 0, cv.width, cv.height);
      var big = cv.toDataURL('image/jpeg', 0.8);
      ensureTesseract(function (ok) {
        if (!ok) return done({ status: 'unreadable', score: 0, text: '' });
        var finished = false;
        var to = setTimeout(function () { if (!finished) { finished = true; done({ status: 'unreadable', score: 0, text: '' }); } }, 30000);
        try {
          window.Tesseract.recognize(big, 'fra+eng').then(function (res) {
            if (finished) return; finished = true; clearTimeout(to);
            var text = (res && res.data && res.data.text) || '';
            var m = ocrMatchSchool(text, schoolName);
            m.text = text.replace(/\s+/g, ' ').trim().slice(0, 180);
            done(m);
          }).catch(function () { if (!finished) { finished = true; clearTimeout(to); done({ status: 'unreadable', score: 0, text: '' }); } });
        } catch (e) { if (!finished) { finished = true; clearTimeout(to); done({ status: 'unreadable', score: 0, text: '' }); } }
      });
    } catch (e) { done({ status: 'unreadable', score: 0, text: '' }); }
  }

  function onPhotoPicked(ev) {
    var file = ev.target.files && ev.target.files[0];
    var status = document.getElementById('c27PhotoStatus');
    var preview = document.getElementById('c27PhotoPreview');
    _photoState = null;
    if (preview) preview.style.display = 'none';
    if (!file) { if (status) status.textContent = ''; _pendingSubmit = false; return; }
    var age = Date.now() - (file.lastModified || 0);
    if (!(age >= -120000 && age <= PHOTO_MAX_AGE_MS)) {
      if (status) { status.textContent = '⛔ Photo refusée : elle doit être prise à l\'instant avec l\'appareil photo, pas choisie dans la galerie.'; status.style.color = '#B91C1C'; }
      ev.target.value = '';
      _pendingSubmit = false;
      return;
    }
    var img = new Image();
    var url = URL.createObjectURL(file);
    img.onload = function () {
      var dataUrl = '', fits = true;
      try {
        var quality = 0.55, size = 560;
        for (var attempt = 0; attempt < 4; attempt++) {
          var scale = Math.min(1, size / Math.max(img.width, img.height));
          var cv = document.createElement('canvas');
          cv.width = Math.max(1, Math.round(img.width * scale));
          cv.height = Math.max(1, Math.round(img.height * scale));
          cv.getContext('2d').drawImage(img, 0, 0, cv.width, cv.height);
          dataUrl = cv.toDataURL('image/jpeg', quality);
          if (dataUrl.length <= PHOTO_MAX_B64) break;
          quality -= 0.12; size -= 90;
        }
        fits = dataUrl.length <= PHOTO_MAX_B64;
      } catch (e) { dataUrl = ''; }
      if (preview && dataUrl) { preview.src = dataUrl; preview.style.display = ''; }
      if (status) { status.textContent = '🔍 Lecture du nom de l\'école sur la photo… (quelques secondes)'; status.style.color = '#B45309'; }
      var schoolName = currentFormSchoolName();
      runPhotoOcr(img, schoolName, function (ocr) {
        _photoState = {
          data: fits ? dataUrl : '',
          takenAt: new Date().toISOString(),
          fileAt: new Date(file.lastModified || Date.now()).toISOString(),
          bytes: file.size || 0,
          ocrStatus: ocr.status, ocrScore: ocr.score || 0, ocrText: ocr.text || ''
        };
        if (status) {
          if (ocr.status === 'match') { status.textContent = '✅ Photo vérifiée : le nom de l\'école est reconnu sur la photo (' + ocr.score + '% des mots retrouvés).'; status.style.color = '#047857'; }
          else if (ocr.status === 'mismatch') { status.textContent = '⚠️ Nom de l\'école non reconnu sur la photo — la visite sera soumise à vérification par votre admin.'; status.style.color = '#B45309'; }
          else { status.textContent = '📷 Panneau illisible sur la photo — la visite sera soumise à vérification par votre admin.'; status.style.color = '#B45309'; }
        }
        URL.revokeObjectURL(url);
        if (_pendingSubmit) { _pendingSubmit = false; setTimeout(function () { window.submitFollowup(); }, 400); }
      });
    };
    img.onerror = function () { if (status) { status.textContent = 'Fichier illisible — reprenez la photo.'; status.style.color = '#B91C1C'; } _pendingSubmit = false; URL.revokeObjectURL(url); };
    img.src = url;
  }

  // Verrou à l'enregistrement : pas de visite sans photo prise sur place.
  function installPhotoGate() {
    var orig = window.submitFollowup;
    if (typeof orig !== 'function' || orig.__c27PhotoGate) return;
    var wrapped = function () {
      // Règle planning : un jour TERRAIN, pas de prospection téléphonique.
      try {
        var typeSel = document.getElementById('fuType');
        var t = typeSel ? String(typeSel.value || '').toUpperCase() : '';
        if (PHONE_TYPES[t] && myDayTypeToday() === 'field' && !((typeof isSuperAdmin === 'function') && isSuperAdmin(window.currentUser))) {
          _toast('🥾 Aujourd\'hui est un jour TERRAIN décidé par votre admin : la prospection téléphonique n\'est pas autorisée. Enregistrez une visite, ou faites vos appels un jour bureau.', true);
          return;
        }
      } catch (e2) { }
      // Produit vendu : rempli depuis Ma journée, modifiable, obligatoire.
      try {
        var ptEl = document.getElementById('fuProductType');
        if (ptEl && !ptEl.value && window.followupEditMode !== 'edit') {
          var dcx0 = getDayCx();
          if (dcx0 && dcx0.product) ptEl.value = dcx0.product;
          else { var pf0 = fieldOf('fuProductType'); if (pf0) { pf0.style.display = ''; pf0.scrollIntoView({ behavior: 'smooth', block: 'center' }); } _toast('🛍 Choisissez le produit présenté', true); return; }
        }
      } catch (eP) { }
      // Téléphone + WhatsApp (et fondateur s'il est donné) obligatoires.
      try {
        var mx = extrasMissing();
        if (mx) {
          var ex = document.getElementById(mx.el); if (ex) { var fx0 = ex.closest ? (ex.closest('.form-field') || ex) : ex; fx0.scrollIntoView({ behavior: 'smooth', block: 'center' }); }
          _toast(mx.msg, true);
          return;
        }
      } catch (eX) { }
      // Signature : infos obligatoires quand le statut est 🟢 Converti.
      try {
        ensureSignBlock();
        var miss = signMissing();
        if (miss) {
          var sw = document.getElementById('c27SignWrap'); if (sw) sw.scrollIntoView({ behavior: 'smooth', block: 'center' });
          _toast('✍️ École signée : indiquez ' + miss, true);
          return;
        }
      } catch (eS) { }
      // Ville + quartier du jour appliqués si le champ est resté vide.
      try {
        var qIn = document.getElementById('fuQuartier');
        var cxNow = getDayCx();
        if (qIn && !qIn.value && cxNow) qIn.value = cxNow.quartier;
      } catch (e3) { }
      // Contrôle de périmètre du quartier (visites terrain).
      try {
        var g = geofenceCheck();
        if (g) { showGeoNotice(g); _toast('📍 Vous êtes hors du quartier ' + g.q + ' — indiquez le quartier où vous êtes', true); return; }
      } catch (e4) { }
      if (photoRequired() && !_photoState) {
        if (typeof isSuperAdmin === 'function' && isSuperAdmin(window.currentUser)) {
          _toast('⚠️ Visite sans photo — autorisé pour le Super Admin uniquement');
          return orig.apply(this, arguments);
        }
        // Enregistrer → l'appareil photo s'ouvre ; après la photo (et sa
        // vérification), l'enregistrement repart automatiquement.
        ensurePhotoField();
        var wrap = document.getElementById('c27PhotoWrap');
        if (wrap) { wrap.scrollIntoView({ behavior: 'smooth', block: 'center' }); }
        _pendingSubmit = true;
        var input = document.getElementById('c27PhotoInput');
        if (input) { input.click(); }
        _toast('📸 Prenez la photo de la façade ou de la plaque de l\'école pour enregistrer la visite');
        return;
      }
      return orig.apply(this, arguments);
    };
    wrapped.__c27PhotoGate = true;
    window.submitFollowup = wrapped;
  }

  function applyPhotoMeta(meta) {
    if (_photoState) {
      meta.photoAt = _photoState.takenAt;      // heure de prise de la photo
      meta.photoFileAt = _photoState.fileAt;   // horodatage du fichier (contrôle anti-galerie)
      meta.photoBytes = String(_photoState.bytes || 0);
      if (_photoState.data) meta.photoData = _photoState.data; // vignette JPEG compressée
      // Résultat OCR (lecture du nom de l'école sur la photo)
      meta.photoOcrStatus = _photoState.ocrStatus || 'unreadable';
      meta.photoOcrScore = String(_photoState.ocrScore || 0);
      if (_photoState.ocrText) meta.photoOcrText = _photoState.ocrText;
      if (meta.photoOcrStatus !== 'match') meta.photoReviewNeeded = '1'; // → revue par l'admin
      _photoState = null;
      var preview = document.getElementById('c27PhotoPreview');
      var status = document.getElementById('c27PhotoStatus');
      var input = document.getElementById('c27PhotoInput');
      if (preview) preview.style.display = 'none';
      if (status) status.textContent = '';
      if (input) input.value = '';
    }
    return meta;
  }

  /* ======================= 11b. REVUE DES PHOTOS (SUB ADMIN) ============== */
  // Les visites dont la photo n'a pas permis de reconnaître le nom de l'école
  // (nom non concordant ou panneau illisible) arrivent dans cette file. Le
  // Sub Admin / Super Admin assigné voit la photo, le texte lu par l'OCR, et
  // Valide ou Rejette ; la décision est enregistrée dans la saisie.
  var PHOTO_REVIEW_LS = 'nateiva_c27_photo_reviews';

  function entryMetaOf(f) {
    try { return splitFollowupNotes(f.Notes).meta || {}; } catch (e) { return {}; }
  }
  function buildPhotoReviewList() {
    var localDecisions = lsGet(PHOTO_REVIEW_LS, {});
    var superA = (typeof isSuperAdmin === 'function') && isSuperAdmin(window.currentUser);
    return fullVisibleFups().filter(function (f) {
      if (!f || !f.ID) return false;
      var m = entryMetaOf(f);
      if (!(m.photoReviewNeeded === '1' && !m.photoReview && !localDecisions[f.ID])) return false;
      // Un Sub Admin prospecte aussi : il ne peut pas valider SES PROPRES
      // visites — elles remontent au Super Admin.
      if (!superA && samePerson(f.Expert, _me())) return false;
      return true;
    }).map(function (f) {
      var m = entryMetaOf(f);
      return {
        id: f.ID, ts: tsMs(f.Timestamp), expert: canonicalPersonName(f.Expert), school: f.SchoolName || '',
        city: f.City || '', photo: m.photoData || '', ocrStatus: m.photoOcrStatus || 'unreadable',
        ocrScore: m.photoOcrScore || '0', ocrText: m.photoOcrText || '', photoAt: m.photoAt || ''
      };
    }).sort(function (a, b) { return (b.ts || 0) - (a.ts || 0); });
  }

  window.c27ReviewPhoto = function (id, decision) {
    var entry = fullFups().filter(function (f) { return f && String(f.ID) === String(id); })[0];
    if (!entry) { _toast('Saisie introuvable', true); return; }
    // Garde-fou : on ne décide jamais sur sa propre visite (sauf Super Admin).
    if (samePerson(entry.Expert, _me()) && !((typeof isSuperAdmin === 'function') && isSuperAdmin(window.currentUser))) {
      _toast('Vos propres visites sont vérifiées par le Super Admin', true);
      return;
    }
    var split = splitFollowupNotes(entry.Notes);
    var meta = split.meta || {};
    meta.photoReview = decision;                       // 'ok' | 'rejected'
    meta.photoReviewBy = _me();
    meta.photoReviewAt = new Date().toISOString();
    var marker = (typeof FOLLOWUP_META_MARKER === 'string') ? FOLLOWUP_META_MARKER : '[NATEIVA_META]';
    var newNotes = (split.text ? split.text + '\n' : '') + marker + JSON.stringify(meta);
    var body = {
      timestamp: entry.Timestamp, expert: entry.Expert, schoolName: entry.SchoolName,
      contactName: entry.ContactName || '', contactPhone: entry.ContactPhone || '',
      followupType: entry.FollowupType || 'FOLLOWUP', notes: newNotes,
      outcome: entry.Outcome || '', nextAction: entry.NextAction || '', nextDate: entry.NextDate || '',
      cost: entry.Cost || 0, status: entry.Status || 'En cours', city: entry.City || '',
      sector: entry.Sector || '', schoolType: entry.SchoolType || '', category: entry.Category || '',
      effectif: entry.Effectif || '', location: entry.Location || '', contactRole: entry.ContactRole || ''
    };
    var localDecisions = lsGet(PHOTO_REVIEW_LS, {});
    localDecisions[id] = { decision: decision, by: _me(), at: new Date().toISOString() };
    lsSet(PHOTO_REVIEW_LS, localDecisions);
    if (typeof backendRequest === 'function' && typeof isBackendConfigured === 'function' && isBackendConfigured() && window.nateivaApiToken) {
      backendRequest('/api/followups/' + encodeURIComponent(id), { method: 'PUT', body: body })
        .then(function (res) {
          _toast(res && res.success ? (decision === 'ok' ? 'Visite validée ✓' : 'Visite rejetée — signalée dans le score de confiance') : 'Décision gardée sur cet appareil (synchronisation impossible)', !(res && res.success));
          repaint();
        })
        .catch(function () { _toast('Décision gardée sur cet appareil (hors-ligne)'); repaint(); });
    } else {
      _toast('Décision gardée sur cet appareil (hors-ligne)');
      repaint();
    }
  };

  function renderPhotoReviewQueue() {
    var list = buildPhotoReviewList();
    var h = '<div class="c27-card"><div class="c27-klabel">Contrôle photo · Sub Admin & Super Admin</div>'
      + '<h3>📸 Visites à vérifier (' + list.length + ')</h3>'
      + '<p class="c27-sub">Le système lit le nom de l\'école sur la photo prise sur place (OCR = Optical Character Recognition, lecture automatique du texte). Quand le nom lu ne correspond pas à l\'école saisie, ou que le panneau est illisible, la visite arrive ici pour décision. « % des mots retrouvés » = mots significatifs du nom de l\'école retrouvés dans le texte lu ÷ mots significatifs totaux. Un Sub Admin qui prospecte ne voit jamais ses propres visites ici : elles sont vérifiées par le Super Admin.</p>';
    if (!list.length) {
      h += '<div class="c27-empty">✨ Aucune visite en attente de vérification.</div></div>';
      return h;
    }
    h += '<div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(290px,1fr));gap:14px">';
    list.slice(0, 30).forEach(function (r) {
      h += '<div style="border:1px solid var(--g200);border-radius:14px;overflow:hidden;background:var(--paper)">'
        + (r.photo ? '<img src="' + r.photo + '" style="width:100%;height:130px;object-fit:cover" alt="Photo école">' : '<div class="c27-empty" style="padding:18px">Pas de vignette (photo lourde — attestation seule)</div>')
        + '<div style="padding:12px 14px">'
        + '<div class="c27-school">' + _esc(r.school) + '</div>'
        + '<div class="c27-muted">' + _esc(r.expert) + ' · ' + (r.ts ? new Date(r.ts).toLocaleDateString('fr-FR') + ' ' + new Date(r.ts).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }) : '—') + (r.city ? ' · ' + _esc(r.city) : '') + '</div>'
        + '<div style="margin:8px 0"><span class="c27-chip ' + (r.ocrStatus === 'mismatch' ? 'pend' : 'froid') + '">' + (r.ocrStatus === 'mismatch' ? '⚠️ Nom non concordant (' + _esc(r.ocrScore) + '%)' : '📷 Panneau illisible') + '</span></div>'
        + (r.ocrText ? '<div class="c27-flag">Texte lu : « ' + _esc(r.ocrText) + ' »</div>' : '')
        + '<div style="display:flex;gap:8px;margin-top:10px">'
        + '<button class="c27-act primary" style="flex:1" onclick="c27ReviewPhoto(' + jsArg(r.id) + ',\'ok\')">✅ Valider</button>'
        + '<button class="c27-act" style="flex:1" onclick="c27ReviewPhoto(' + jsArg(r.id) + ',\'rejected\')">⛔ Rejeter</button>'
        + '</div></div></div>';
    });
    h += '</div>'
      + (list.length > 30 ? '<div class="c27-muted" style="margin-top:10px">' + (list.length - 30) + ' autres en attente…</div>' : '')
      + '<div class="c27-note">Valider = visite authentique (le signal est levé). Rejeter = visite douteuse : elle reste signalée et pèse sur le score de confiance du prospecteur. La décision est enregistrée dans la saisie (nom du décideur + date).</div></div>';
    return h;
  }

  /* ======================= 11c. FORMULAIRE SIMPLIFIÉ (MODE TERRAIN) ======= */
  // Le formulaire complet compte ~45 champs : trop pour une saisie sur le
  // terrain. En mode simple (par défaut pour les prospecteurs/ambassadeurs),
  // seuls les champs essentiels restent visibles ; le reste est replié sous
  // « Détails complémentaires » et reste facultatif. Les admins gardent le
  // formulaire complet par défaut ; chacun peut basculer.
  var FORM_MODE_LS = 'nateiva_c27_form_mode'; // 'simple' | 'full' | '' (auto)
  var SIMPLE_HIDE_IDS = ['fuBudgetTiming', 'fuCallRating', 'fuCallStart', 'fuCampusCount', 'fuCategory', 'fuCurrentSystem', 'fuDaysToAnswer', 'fuDecisionMaker', 'fuDecisionReach', 'fuDeliveryMode', 'fuDepositor', 'fuDepotDate', 'fuDepotLocation', 'fuFollowedUpBy', 'fuInternetQuality', 'fuPowerQuality', 'fuPreferredChannel', 'fuProspectionYear', 'fuRecordedAt', 'fuRequestedModules', 'fuResponseDate', 'fuResponseReceived', 'fuSecondCall', 'fuSector', 'fuSupportRequest', 'fuTimesCalled', 'fuToSuperior', 'fuWhatsappDocs'];

  function formModeActive() {
    var stored = lsGet(FORM_MODE_LS, '');
    if (stored === 'simple' || stored === 'full') return stored;
    var isAdmin = window.currentUser && (typeof canSeeAllData === 'function') && canSeeAllData(window.currentUser);
    return isAdmin ? 'full' : 'simple';
  }
  window.c27ToggleFormMode = function () {
    lsSet(FORM_MODE_LS, formModeActive() === 'simple' ? 'full' : 'simple');
    applySimpleForm();
  };

  function applySimpleForm() {
    try {
      var notes = document.getElementById('fuNotes');
      if (!notes) return;
      var simple = formModeActive() === 'simple';
      var hidden = 0;
      SIMPLE_HIDE_IDS.forEach(function (id) {
        var el = document.getElementById(id);
        if (!el || !el.closest) return;
        var field = el.closest('.form-field');
        if (!field) return;
        // Jamais replier un bloc spécifique au canal (lettre/email) géré par l'app.
        if (field.closest && field.closest('#fuLetterEmailFields')) return;
        // Champs retirés définitivement (v12.18) : jamais réaffichés.
        if (field.getAttribute('data-c27-removed') === '1' || HARD_HIDE_IDS.indexOf(id) > -1) { field.style.display = 'none'; return; }
        field.style.display = (simple || field.getAttribute('data-c27-ch') === 'off') ? 'none' : '';
        if (simple) hidden++;
        field.setAttribute('data-c27-adv', '1');
      });
      var btn = document.getElementById('c27FormModeBtn');
      if (!btn) {
        var notesField = notes.closest ? notes.closest('.form-field') : null;
        if (notesField && notesField.parentNode) {
          var holder = document.createElement('div');
          holder.className = 'form-field full';
          holder.id = 'c27FormModeHolder';
          holder.innerHTML = '<button type="button" id="c27FormModeBtn" class="c27-ask-btn" style="margin-top:0;width:100%" onclick="c27ToggleFormMode()"></button>';
          notesField.parentNode.insertBefore(holder, notesField);
          btn = document.getElementById('c27FormModeBtn');
        }
      }
      if (btn) {
        btn.textContent = simple
          ? '➕ Détails complémentaires (' + hidden + ' champs facultatifs — appareil, budget, courrier…)'
          : '➖ Revenir au mode simple (saisie rapide terrain)';
      }
      applyChannelLayout();
    } catch (e) { }
  }

  /* ======================= 11d. MISE À JOUR AUTOMATIQUE =================== */
  // Les téléphones du terrain gardent parfois une vieille version en cache.
  // Toutes les 5 minutes (et au retour sur l'app), on compare la version
  // affichée avec celle du serveur ; si une nouvelle version existe, un
  // bandeau « Actualiser » apparaît.
  function currentPillVersion() {
    try {
      var pill = document.querySelector('.meta-pill.red');
      var m = pill && pill.textContent.match(/v[\d.]+/);
      return m ? m[0] : '';
    } catch (e) { return ''; }
  }
  var _updateShown = false;
  var _knownEtag = '';
  function checkForUpdate() {
    if (_updateShown || !navigator.onLine) return;
    try {
      // Requête HEAD : on ne télécharge que les en-têtes (quelques octets), pas
      // la page entière — l'ETag (empreinte de version du serveur) suffit.
      fetch(window.location.pathname, { method: 'HEAD', cache: 'no-store' })
        .then(function (r) {
          if (!r.ok) return;
          var etag = r.headers.get('etag') || r.headers.get('last-modified') || '';
          if (!etag) return;
          if (!_knownEtag) { _knownEtag = etag; return; } // première mesure = référence
          if (etag !== _knownEtag) {
            _updateShown = true;
            var bar = document.createElement('div');
            bar.id = 'c27UpdateBar';
            bar.style.cssText = 'position:fixed;left:50%;bottom:86px;transform:translateX(-50%);z-index:99999;background:#1C1917;color:#F4EBD6;border:1.5px solid #D4AF37;border-radius:999px;padding:12px 20px;font:700 13.5px "DM Sans",sans-serif;box-shadow:0 10px 30px rgba(0,0,0,.35);cursor:pointer;display:flex;align-items:center;gap:10px';
            bar.innerHTML = '⬆️ Nouvelle version disponible — <u>toucher pour actualiser</u>';
            bar.onclick = function () { window.location.reload(); };
            document.body.appendChild(bar);
          }
        }).catch(function () { });
    } catch (e) { }
  }

  /* ======================= 14. PLANNING TERRAIN / BUREAU ================== */
  // Le Sub Admin décide, pour chaque membre de son équipe, les jours TERRAIN
  // (🥾 visites) et les jours BUREAU (🏢 relances et prospection téléphonique).
  // Règle : un jour terrain, la prospection téléphonique est interdite
  // (bloquée à l'enregistrement, côté appareil ET côté serveur).
  var SCHED_LS = 'nateiva_c27_schedules';
  var SCHED_PENDING_LS = 'nateiva_c27_schedules_pending';
  var PHONE_TYPES = { CALL: 1, WHATSAPP: 1, SMS: 1 };

  function getSchedules() { return c27State.schedules || lsGet(SCHED_LS, []) || []; }
  function dateStrOf(d) { var x = new Date(d); return x.getFullYear() + '-' + String(x.getMonth() + 1).padStart(2, '0') + '-' + String(x.getDate()).padStart(2, '0'); }
  function todayStr() { return dateStrOf(Date.now()); }
  function dayTypeFor(usernameOrName, dateStr) {
    var list = getSchedules();
    for (var i = 0; i < list.length; i++) {
      var s = list[i];
      if (s.date !== dateStr) continue;
      if (String(s.memberUsername || '').toLowerCase() === String(usernameOrName || '').toLowerCase()) return s.dayType;
      if (samePerson(s.memberFullName, usernameOrName)) return s.dayType;
    }
    return '';
  }
  function myDayTypeToday() {
    var u = window.currentUser;
    if (!u) return '';
    return dayTypeFor(u.username, todayStr()) || dayTypeFor(u.fullName, todayStr());
  }
  function dayTypeChip(t) {
    if (t === 'field') return '<span class="c27-chip chaud">🥾 Jour TERRAIN — appels de prospection non autorisés</span>';
    if (t === 'office') return '<span class="c27-chip nouveau">🏢 Jour BUREAU — relances & prospection téléphonique</span>';
    return '';
  }

  // Envoi du planning (Sub Admin / Super Admin) avec repli hors-ligne.
  function pushScheduleEntries(entries) {
    if (typeof backendRequest === 'function' && typeof isBackendConfigured === 'function' && isBackendConfigured() && window.nateivaApiToken) {
      backendRequest('/api/schedule', { method: 'POST', body: { entries: entries } }).then(function (res) {
        if (res && res.success) {
          entries.forEach(applyScheduleLocally);
          _toast('Planning enregistré ✓');
        } else {
          queueSchedule(entries);
        }
        repaint();
      }).catch(function () { queueSchedule(entries); repaint(); });
    } else { queueSchedule(entries); repaint(); }
  }
  function queueSchedule(entries) {
    entries.forEach(applyScheduleLocally);
    var q = lsGet(SCHED_PENDING_LS, []);
    lsSet(SCHED_PENDING_LS, q.concat(entries));
    _toast('Planning gardé sur cet appareil — envoi à la prochaine synchronisation ⏳');
  }
  function applyScheduleLocally(e) {
    var list = getSchedules().filter(function (s) { return !(s.date === e.date && String(s.memberUsername || '').toLowerCase() === String(e.memberUsername || '').toLowerCase()); });
    if (e.dayType === 'field' || e.dayType === 'office') list.push(e);
    c27State.schedules = list;
    lsSet(SCHED_LS, list);
  }
  function flushPendingSchedules() {
    var q = lsGet(SCHED_PENDING_LS, []);
    if (!q.length) return;
    if (!(typeof isBackendConfigured === 'function' && isBackendConfigured() && window.nateivaApiToken)) return;
    lsSet(SCHED_PENDING_LS, []);
    backendRequest('/api/schedule', { method: 'POST', body: { entries: q } })
      .then(function (res) { if (!(res && res.success)) lsSet(SCHED_PENDING_LS, q); })
      .catch(function () { lsSet(SCHED_PENDING_LS, q); });
  }

  /* ---- Interface Planning (onglet admin) ---- */
  var _planState = { member: '', weekOffset: 0 };
  window.c27PlanSet = function (k, v) { _planState[k] = (k === 'weekOffset') ? Number(v) : v; rC27(); };
  window.c27PlanDay = function (username, fullname, date) {
    // Chaque touche fait tourner : — → 🥾 terrain → 🏢 bureau → —
    var cur = dayTypeFor(username, date);
    var next = cur === '' ? 'field' : (cur === 'field' ? 'office' : 'clear');
    pushScheduleEntries([{ memberUsername: username, memberFullName: fullname, date: date, dayType: next }]);
  };

  function renderPlanningTab() {
    var users = (typeof getAllUsers === 'function') ? getAllUsers() : [];
    var me = window.currentUser || {};
    var superA = (typeof isSuperAdmin === 'function') && isSuperAdmin(me);
    var members = users.filter(function (u) {
      if (!u || u.role === 'SuperAdmin') return false;
      if (superA || String(me.city || '').toUpperCase() === 'ALL') return true;
      // Un Sub Admin planifie son équipe : même ville (lui inclus).
      return String(u.city || '').toUpperCase() === String(me.city || '').toUpperCase() || String(u.city || '').toUpperCase() === 'ALL';
    });
    var start = new Date(); start.setHours(0, 0, 0, 0);
    start.setDate(start.getDate() + _planState.weekOffset * 7);
    var days = []; for (var i = 0; i < 7; i++) { var d = new Date(start.getTime() + i * 86400000); days.push(d); }
    var DOW = ['Dim', 'Lun', 'Mar', 'Mer', 'Jeu', 'Ven', 'Sam'];
    var h = '<div class="c27-card"><div class="c27-klabel">Organisation de l\'équipe</div>'
      + '<h3>🗓 Planning terrain / bureau</h3>'
      + '<p class="c27-sub">Touchez une case pour faire tourner : vide → 🥾 Terrain → 🏢 Bureau → vide. Un jour 🥾 Terrain, le membre ne peut PAS enregistrer d\'appel/WhatsApp/SMS de prospection (bloqué à l\'enregistrement) ; un jour 🏢 Bureau sert aux relances et à la prospection téléphonique. Sans planning défini, rien n\'est bloqué.</p>'
      + '<div class="c27-filters">'
      + '<button class="c27-act" onclick="c27PlanSet(\'weekOffset\',' + (_planState.weekOffset - 1) + ')">← Semaine préc.</button>'
      + '<span class="c27-chip nouveau">' + days[0].toLocaleDateString('fr-FR') + ' → ' + days[6].toLocaleDateString('fr-FR') + '</span>'
      + '<button class="c27-act" onclick="c27PlanSet(\'weekOffset\',' + (_planState.weekOffset + 1) + ')">Semaine suiv. →</button>'
      + '</div>'
      + '<div style="overflow-x:auto"><table class="c27-tbl"><thead><tr><th>Membre</th>';
    days.forEach(function (d) { h += '<th style="text-align:center">' + DOW[d.getDay()] + '<br>' + String(d.getDate()).padStart(2, '0') + '/' + String(d.getMonth() + 1).padStart(2, '0') + '</th>'; });
    h += '</tr></thead><tbody>';
    members.forEach(function (u) {
      h += '<tr><td class="c27-school">' + _esc(u.fullName) + '<div class="c27-muted">' + _esc(u.city || '') + ' · ' + _esc(u.role) + '</div></td>';
      days.forEach(function (d) {
        var ds = dateStrOf(d);
        var t = dayTypeFor(u.username, ds) || dayTypeFor(u.fullName, ds);
        var icon = t === 'field' ? '🥾' : (t === 'office' ? '🏢' : '·');
        var bg = t === 'field' ? '#FEF2F2' : (t === 'office' ? '#EFF6FF' : 'transparent');
        h += '<td style="text-align:center"><button onclick="c27PlanDay(' + jsArg(u.username) + ',' + jsArg(u.fullName) + ',' + jsArg(ds) + ')" style="width:44px;height:40px;border:1px solid var(--g200);border-radius:10px;background:' + bg + ';font-size:17px;cursor:pointer">' + icon + '</button></td>';
      });
      h += '</tr>';
    });
    h += '</tbody></table></div>'
      + '<div class="c27-note">🥾 Terrain = visites d\'écoles (photo + GPS). 🏢 Bureau = relances, prospection téléphonique, WhatsApp. Le planning est visible par chaque membre sur son appareil et appliqué aussi côté serveur. Un appel saisi un jour terrain, ou un appel enregistré depuis l\'emplacement même de l\'école, est signalé dans le Score de confiance.</div>'
      + '</div>';
    return h;
  }

  /* ======================= 12. RAPPORT « GPS NON AUTORISÉ » =============== */
  // Qui n'autorise pas la géolocalisation ? Pour chaque prospecteur : combien
  // de saisies terrain sans position, lesquelles ont explicitement REFUSÉ la
  // permission, avec dates, heures et écoles — exportable en CSV.
  function computeGpsRefusals(scopeAll) {
    var rows = {};
    fullFups().forEach(function (f) {
      if (!f || !f.Timestamp || !f.Expert) return;
      var isField = f.FollowupType === 'VISIT' || f.FollowupType === 'PROSPECTION';
      if (!isField) return;
      if (!scopeAll && !inCampaign(f.Timestamp)) return;
      var name = canonicalPersonName(f.Expert);
      var r = rows[name] = rows[name] || { expert: name, field: 0, noGps: 0, denied: 0, entries: [], firstAt: null, lastAt: null };
      r.field++;
      var geo = readEntryGeo(f);
      var status = geo ? String(geo.status || '') : '';
      if (geo && geo.has) return;
      r.noGps++;
      var isDenied = status.indexOf('denied') > -1;
      if (isDenied) r.denied++;
      var ms = tsMs(f.Timestamp);
      if (ms != null) {
        if (r.firstAt == null || ms < r.firstAt) r.firstAt = ms;
        if (r.lastAt == null || ms > r.lastAt) r.lastAt = ms;
      }
      r.entries.push({ ts: ms, school: f.SchoolName || '', type: f.FollowupType || '', status: isDenied ? 'Permission REFUSÉE' : (status.indexOf('none') > -1 ? 'Position indisponible' : 'Aucune position enregistrée') });
    });
    return Object.keys(rows).map(function (k) { return rows[k]; })
      .filter(function (r) { return r.noGps > 0; })
      .map(function (r) { r.coverage = r.field ? Math.round(100 * (r.field - r.noGps) / r.field) : null; r.entries.sort(function (a, b) { return (b.ts || 0) - (a.ts || 0); }); return r; })
      .sort(function (a, b) { return b.denied - a.denied || b.noGps - a.noGps; });
  }

  function renderGpsRefusalReport(scopeAll) {
    var data = computeGpsRefusals(scopeAll);
    var h = '<div class="c27-card"><div class="c27-klabel">Permission de géolocalisation</div>'
      + '<h3>🚫 Prospecteurs sans suivi GPS</h3>'
      + '<p class="c27-sub">Saisies terrain (visites/descentes) enregistrées SANS position, par prospecteur. « Permission REFUSÉE » = le téléphone a explicitement bloqué la géolocalisation au moment de la saisie ; « Position indisponible » = délai dépassé ou signal absent (tunnel, intérieur). Couverture GPS = saisies terrain avec position ÷ saisies terrain totales.</p>'
      + '<div class="c27-filters"><button class="c27-act" onclick="c27ExportGpsRefusals()">⬇️ Export CSV (dates & heures)</button></div>';
    if (!data.length) {
      h += '<div class="c27-empty">🎉 Aucune saisie terrain sans position sur la période.</div></div>';
      return h;
    }
    h += '<div style="overflow-x:auto"><table class="c27-tbl"><thead><tr><th>Prospecteur</th><th>Saisies terrain</th><th>Sans GPS</th><th>Permission refusée</th><th>Couverture GPS</th><th>Du — au</th><th>Détail</th></tr></thead><tbody>';
    data.forEach(function (r) {
      h += '<tr><td class="c27-school">' + _esc(r.expert) + '</td>'
        + '<td>' + _fmt(r.field) + '</td>'
        + '<td><b>' + _fmt(r.noGps) + '</b> <span class="c27-muted">(' + Math.round(100 * r.noGps / r.field) + '%)</span></td>'
        + '<td>' + (r.denied ? '<b style="color:var(--red)">' + _fmt(r.denied) + '</b>' : '0') + '</td>'
        + '<td>' + (r.coverage == null ? '—' : r.coverage + '%') + '</td>'
        + '<td class="c27-muted">' + (r.firstAt ? new Date(r.firstAt).toLocaleDateString('fr-FR') : '—') + ' — ' + (r.lastAt ? new Date(r.lastAt).toLocaleDateString('fr-FR') : '—') + '</td>'
        + '<td><details class="c27-det"><summary>' + r.entries.length + ' saisie(s)</summary>'
        + r.entries.slice(0, 40).map(function (e) {
          return '<div class="c27-flag">' + (e.ts ? new Date(e.ts).toLocaleDateString('fr-FR') + ' à ' + new Date(e.ts).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }) : '—')
            + ' · <b>' + _esc(e.school) + '</b> · ' + _esc(e.type) + ' · ' + e.status + '</div>';
        }).join('') + '</details></td></tr>';
    });
    h += '</tbody></table></div>'
      + '<div class="c27-note">À faire appliquer : la géolocalisation doit être autorisée sur le téléphone professionnel pendant les heures de tournée. Un refus répété pèse aussi sur le Score de confiance ci-dessous (-' + CFG.TRUST.weights.noGps + ' pts max).</div></div>';
    return h;
  }
  window.c27ExportGpsRefusals = function () {
    var scope = lsGet(LS_KEYS.trustScope, campaignStarted() ? 'c27' : 'all');
    var data = computeGpsRefusals(scope === 'all');
    var rows = [['Prospecteur', 'Date', 'Heure', 'Ecole', 'Type', 'Statut GPS']];
    data.forEach(function (r) {
      r.entries.forEach(function (e) {
        rows.push([r.expert, e.ts ? new Date(e.ts).toLocaleDateString('fr-FR') : '', e.ts ? new Date(e.ts).toLocaleTimeString('fr-FR') : '', e.school, e.type, e.status]);
      });
    });
    downloadCsv('nateiva-gps-non-autorise.csv', rows);
  };

  /* ======================= 13. NAVIGATION SIMPLIFIÉE + ACCÈS CARTE ======== */
  // Un bouton « 🗺 Carte » de premier niveau ouvre directement la carte des
  // écoles. Pour les prospecteurs (non-admins), la navigation est allégée aux
  // onglets essentiels ; les admins et le Super Admin gardent tout.
  var EXPERT_HIDDEN_PANES = { metrics: 1, market: 1, playbook: 1, intel: 1, glossary: 1 };

  window.c27PresetMapTab = function () { window.c27OpenMap(); };
  window.c27OpenMap = function () {
    var btn = document.querySelector('.nav-btn[data-pane="carte"]');
    if (btn) btn.click();
    else { if (window._paneDirty) window._paneDirty.carte = true; if (typeof window.rCarte === 'function') window.rCarte(); }
  };

  function injectMapShortcut() {
    try {
      if (!document.getElementById('c27MapNavBtn')) {
        var ref = document.querySelector('.nav-btn[data-pane="c27"]');
        if (ref && ref.parentNode) {
          var b = document.createElement('button');
          b.className = 'nav-btn'; b.id = 'c27MapNavBtn';
          b.innerHTML = '<span class="nav-icon">🗺</span><span class="nav-label">Carte</span><span class="nav-desc">Écoles & Terrain</span>';
          b.onclick = function () { window.c27OpenMap(); };
          ref.parentNode.insertBefore(b, ref.nextSibling);
        }
      }
      if (!document.getElementById('c27MapTabBtn')) {
        var refT = document.querySelector('.bottom-tab[data-pane="c27"]');
        if (refT && refT.parentNode) {
          var t = document.createElement('button');
          t.className = 'bottom-tab'; t.id = 'c27MapTabBtn';
          t.innerHTML = '<span class="bt-icon">🗺</span><span class="bt-label">Carte</span>';
          t.onclick = function () { window.c27OpenMap(); };
          refT.parentNode.insertBefore(t, refT.nextSibling);
        }
      }
    } catch (e) { }
  }

  function applyNavSimplification() {
    // Depuis v12.9, la visibilité des onglets est pilotée par les autorisations
    // par personne (éditeur d'accès du Super Admin, honorées par
    // normalizePermissions / applyNavigationAccess dans index.html).
  }

  /* ======================= 15. TERRAIN : PROFIL, JOURNÉE, FORMULAIRE ====== */
  // 15a. Référentiel géographique (régions → villes → quartiers), chargé à la
  //      demande (nateiva-geo.generated.js) + quartiers vus dans nos données.
  var _geoLoading = false;
  var GEO_FILE_REV = 'ref';
  function ensureGeo(cb) {
    if (window.NATEIVA_GEO && window.NATEIVA_GEO.regions) return cb();
    if (_geoLoading) { setTimeout(function () { ensureGeo(cb); }, 300); return; }
    _geoLoading = true;
    var sc = document.createElement('script');
    sc.src = 'nateiva-geo.generated.js?v=' + GEO_FILE_REV; // même adresse que le préchargement de index.html
    sc.onload = function () { _geoLoading = false; cb(); };
    sc.onerror = function () { _geoLoading = false; window.NATEIVA_GEO = window.NATEIVA_GEO || { regions: [] }; cb(); };
    document.head.appendChild(sc);
  }
  function geoKey(x) { return String(x || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim(); }
  function geoRegions() { return mergedRegions(); } // référentiel livré + ajouts/suppressions de l'équipe
  function geoCity(cityKey) {
    var k = geoKey(cityKey), found = null;
    geoRegions().forEach(function (r) { r.cities.forEach(function (c) { if (!found && (c.key === k || geoKey(c.name) === k)) found = Object.assign({ region: r.name, regionCode: r.code }, c); }); });
    return found;
  }
  function geoQuartiers(cityKey) {
    // Quartiers du référentiel + quartiers déjà saisis par l'équipe pour cette ville.
    var c = geoCity(cityKey), map = {};
    (c ? c.quartiers : []).forEach(function (q) { map[geoKey(q.n)] = { n: geoKey(q.n), lat: q.lat, lng: q.lng, custom: !!q.custom, by: q.by || '', pending: !!q.pending }; });
    try {
      buildMapSchools().forEach(function (s) {
        if (geoKey(s.city) !== geoKey(cityKey) || !s.quartier) return;
        var k = geoKey(s.quartier);
        if (!map[k] && !isQuartierHidden(cityKey, k)) map[k] = { n: k, seen: true };
      });
    } catch (e) { }
    return Object.keys(map).sort().map(function (k) { return map[k]; });
  }
  function quartierCoords(cityKey, q) {
    var k = geoKey(q), hit = null;
    geoQuartiers(cityKey).forEach(function (x) { if (x.n === k && x.lat != null) hit = x; });
    return hit;
  }

  // 15b. Profil de l'utilisateur : jusqu'à 5 provinces et 5 villes (par appareil).
  var MAX_PICK = 5;
  function profKey() { return 'nateiva_c27_profile_' + String((window.currentUser && window.currentUser.username) || '').toLowerCase(); }
  function getProfile() { return lsGet(profKey(), { regions: [], cities: [] }); }
  function setProfile(p) { lsSet(profKey(), p); }

  // 15c. Contexte du jour : ville + quartier choisis à l'entrée dans le système.
  function dayKey() { return 'nateiva_c27_daycx_' + String((window.currentUser && window.currentUser.username) || '').toLowerCase(); }
  function getDayCx() {
    var cx = lsGet(dayKey(), null);
    return (cx && cx.date === todayStr()) ? cx : null;
  }
  function setDayCx(city, quartier, extra) {
    var prev = getDayCx() || {};
    extra = extra || {};
    lsSet(dayKey(), { date: todayStr(), city: geoKey(city), quartier: geoKey(quartier), product: extra.product != null ? extra.product : (prev.product || ''), version: extra.version != null ? extra.version : (prev.version || '') });
    renderDayPill();
    applyDayCxToForm(true);
  }

  // ---- Fenêtre « Ma journée » (ville + quartier) et « Mes zones » (profil) ----
  var _cxDismissed = false;
  function modalShell(inner) {
    var ov = document.getElementById('c27Modal');
    if (!ov) {
      ov = document.createElement('div');
      ov.id = 'c27Modal';
      ov.style.cssText = 'position:fixed;inset:0;z-index:100000;background:rgba(28,25,23,.55);display:flex;align-items:center;justify-content:center;padding:16px';
      document.body.appendChild(ov);
    }
    ov.innerHTML = '<div style="background:#FFFDF8;border:1.5px solid #B08D2F;border-radius:20px;max-width:520px;width:100%;max-height:90vh;overflow:auto;padding:24px 22px;box-shadow:0 24px 60px rgba(0,0,0,.35);font-family:\'DM Sans\',sans-serif">' + inner + '</div>';
    ov.style.display = 'flex';
    return ov;
  }
  function closeModal() { var ov = document.getElementById('c27Modal'); if (ov) ov.style.display = 'none'; }
  window.c27CloseModal = function () { _cxDismissed = true; closeModal(); };

  function cityOptionsForUser(selected) {
    var prof = getProfile();
    var keys = prof.cities && prof.cities.length ? prof.cities : null;
    var opts = '';
    geoRegions().forEach(function (r) {
      var cs = r.cities.filter(function (c) { return !keys || keys.indexOf(c.key) > -1 || c.key === selected; });
      if (!cs.length) return;
      opts += '<optgroup label="' + _attr(r.name) + '">' + cs.map(function (c) { return '<option value="' + _attr(c.key) + '"' + (c.key === selected ? ' selected' : '') + '>' + _esc(c.name) + '</option>'; }).join('') + '</optgroup>';
    });
    return opts + '<option value="__addcity__">➕ Ville absente ? L\'ajouter pour tous…</option>';
  }
  function quartierOptions(cityKey, selected) {
    var qs = geoQuartiers(cityKey);
    var sel = geoKey(selected);
    var o = '<option value="">— Choisir le quartier —</option>' + qs.map(function (q) { return '<option value="' + _attr(q.n) + '"' + (q.n === sel ? ' selected' : '') + '>' + _esc(q.n) + (q.lat != null ? ' 📍' : '') + '</option>'; }).join('');
    if (sel && !qs.some(function (q) { return q.n === sel; })) o += '<option value="' + _attr(sel) + '" selected>' + _esc(sel) + '</option>';
    return o + '<option value="__add__">➕ Quartier absent ? L\'ajouter pour tous…</option>';
  }

  window.c27OpenDayCx = function (cityOverride, qOverride) {
    ensureGeo(function () {
      var cx = Object.assign({}, getDayCx() || {});
      if (typeof qOverride === 'string') cx.quartier = qOverride;
      var prof = getProfile();
      var city = (typeof cityOverride === 'string' && cityOverride) || cx.city || (prof.cities && prof.cities[0]) || 'DOUALA';
      var h = '<div style="font-family:\'JetBrains Mono\',monospace;font-size:10.5px;letter-spacing:.2em;text-transform:uppercase;color:#B08D2F">Ma journée · ' + new Date().toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long' }) + '</div>'
        + '<h3 style="font-family:Fraunces,serif;font-size:24px;margin:6px 0 4px">📍 Où travaillez-vous aujourd\'hui ?</h3>'
        + '<p style="font-size:13px;color:#78716C;margin:0 0 16px;line-height:1.55">La ville et le quartier choisis s\'appliquent automatiquement à toutes vos saisies de la journée. Vous pouvez les changer à tout moment.</p>'
        + '<label style="font-size:11px;font-weight:800;text-transform:uppercase;letter-spacing:.06em;color:#57534E">Ville</label>'
        + '<select id="c27CxCity" style="width:100%;padding:11px;border-radius:10px;border:1px solid #D6D3D1;margin:5px 0 12px;font-size:14px" onchange="c27CxCityChanged(this.value)">' + cityOptionsForUser(city) + '</select>'
        + '<label style="font-size:11px;font-weight:800;text-transform:uppercase;letter-spacing:.06em;color:#57534E">Quartier</label>'
        + '<select id="c27CxQ" style="width:100%;padding:11px;border-radius:10px;border:1px solid #D6D3D1;margin:5px 0 6px;font-size:14px" onchange="c27CxQChanged(this.value)">' + quartierOptions(city, cx.quartier) + '</select>'
        + '<div style="font-size:11.5px;color:#A8A29E;margin-bottom:14px">📍 = quartier géolocalisé : vos visites y seront contrôlées par GPS.</div>'
        + '<label style="font-size:11px;font-weight:800;text-transform:uppercase;letter-spacing:.06em;color:#57534E">Produit que je vends aujourd\'hui <span style="color:#B91C1C">*</span></label>'
        + '<select id="c27CxProd" style="width:100%;padding:11px;border-radius:10px;border:1px solid #D6D3D1;margin:5px 0 12px;font-size:14px"><option value="">— Choisir le produit —</option>'
        + ['Nateiva School','Nateiva Learn','Marketplace','Conference','Build','Ambassadeur','Pack complet'].map(function (p) { return '<option value="' + _attr(p) + '"' + (cx.product === p ? ' selected' : '') + '>' + _esc(p) + '</option>'; }).join('') + '</select>'
        + '<label style="font-size:11px;font-weight:800;text-transform:uppercase;letter-spacing:.06em;color:#57534E">Version</label>'
        + '<div class="c27-chips" id="c27CxVerBox" style="margin:5px 0 16px">' + ['Online', 'Offline'].map(function (v) { return '<button type="button" data-v="' + v + '" class="' + (cx.version === v ? 'on' : '') + '" onclick="c27CxVer(\'' + v + '\')">' + (v === 'Online' ? '🌐 Online' : '💾 Offline') + '</button>'; }).join('') + '</div><input type="hidden" id="c27CxVer" value="' + _attr(cx.version || '') + '">'
        + '<button onclick="c27CxSave()" style="width:100%;background:#1C1917;color:#F4EBD6;border:none;border-radius:12px;padding:13px;font-weight:800;font-size:14.5px;cursor:pointer">Commencer ma journée</button>'
        + '<div style="display:flex;justify-content:space-between;margin-top:12px;font-size:12.5px">'
        + '<a href="javascript:void(0)" onclick="c27OpenProfile()" style="color:#7A5F1C;font-weight:700">⚙️ Mes provinces & villes</a>'
        + '<a href="javascript:void(0)" onclick="c27CloseModal()" style="color:#78716C">Plus tard</a></div>';
      modalShell(h);
    });
  };
  window.c27CxVer = function (v) {
    var h = document.getElementById('c27CxVer'); if (!h) return;
    h.value = h.value === v ? '' : v;
    Array.prototype.forEach.call(document.querySelectorAll('#c27CxVerBox button'), function (b) { b.classList.toggle('on', b.getAttribute('data-v') === h.value); });
  };
  window.c27CxQChanged = function (v) {
    if (v !== '__add__') return;
    var city = (document.getElementById('c27CxCity') || {}).value || '';
    window.c27AddPlace('quartier', city, function (key) { window.c27OpenDayCx(city, key || ''); });
  };
  window.c27CxCityChanged = function (city) {
    if (city === '__addcity__') {
      window.c27AddPlace('city', '', function (key) { window.c27OpenDayCx(key || '', ''); });
      return;
    }
    var q = document.getElementById('c27CxQ');
    if (q) q.innerHTML = quartierOptions(city, '');
  };
  window.c27CxSave = function () {
    var city = (document.getElementById('c27CxCity') || {}).value || '';
    var qSel = (document.getElementById('c27CxQ') || {}).value || '';
    var q = qSel === '__add__' ? '' : qSel;
    if (!((document.getElementById('c27CxProd') || {}).value)) { _toast('Choisissez le produit que vous vendez aujourd\'hui', true); return; }
    if (!city || city === '__addcity__' || !q) { _toast('Choisissez la ville ET le quartier', true); return; }
    setDayCx(city, q, { product: (document.getElementById('c27CxProd') || {}).value || '', version: (document.getElementById('c27CxVer') || {}).value || '' });
    closeModal();
    gpsWarm(15);
    var pr = (document.getElementById('c27CxProd') || {}).value;
    _toast('📍 Journée : ' + (geoCity(city) ? geoCity(city).name : city) + ' · ' + geoKey(q) + (pr ? ' · ' + pr : ''));
  };

  window.c27OpenProfile = function () {
    ensureGeo(function () {
      var prof = getProfile();
      var h = '<h3 style="font-family:Fraunces,serif;font-size:22px;margin:0 0 4px">⚙️ Mes provinces & villes</h3>'
        + '<p style="font-size:13px;color:#78716C;margin:0 0 14px">Choisissez jusqu\'à ' + MAX_PICK + ' provinces, puis jusqu\'à ' + MAX_PICK + ' villes : ce sont les seules proposées dans « Ma journée ».</p>'
        + '<div style="font-size:11px;font-weight:800;text-transform:uppercase;color:#57534E;margin-bottom:6px">Provinces (' + MAX_PICK + ' max)</div><div style="display:flex;flex-wrap:wrap;gap:6px;margin-bottom:14px">';
      geoRegions().forEach(function (r) {
        var on = prof.regions.indexOf(r.code) > -1;
        h += '<button onclick="c27ProfToggle(\'regions\',\'' + r.code + '\')" style="border:1.5px solid ' + (on ? '#B08D2F' : '#D6D3D1') + ';background:' + (on ? '#F7F1E3' : '#fff') + ';border-radius:999px;padding:7px 12px;font-size:12.5px;font-weight:700;cursor:pointer">' + (on ? '✓ ' : '') + _esc(r.name) + '</button>';
      });
      h += '</div><div style="font-size:11px;font-weight:800;text-transform:uppercase;color:#57534E;margin-bottom:6px">Villes (' + MAX_PICK + ' max) — de vos provinces</div><div style="display:flex;flex-wrap:wrap;gap:6px;margin-bottom:16px">';
      var any = false;
      geoRegions().forEach(function (r) {
        if (prof.regions.indexOf(r.code) === -1) return;
        r.cities.forEach(function (c) {
          any = true;
          var on = prof.cities.indexOf(c.key) > -1;
          h += '<button onclick="c27ProfToggle(\'cities\',\'' + _attr(c.key) + '\')" style="border:1.5px solid ' + (on ? '#1C1917' : '#D6D3D1') + ';background:' + (on ? '#1C1917' : '#fff') + ';color:' + (on ? '#F4EBD6' : '#1C1917') + ';border-radius:999px;padding:7px 12px;font-size:12.5px;font-weight:700;cursor:pointer">' + _esc(c.name) + '</button>';
        });
      });
      if (!any) h += '<span style="font-size:12.5px;color:#A8A29E">Choisissez d\'abord une ou plusieurs provinces.</span>';
      h += '</div><button onclick="c27OpenDayCx()" style="width:100%;background:#1C1917;color:#F4EBD6;border:none;border-radius:12px;padding:13px;font-weight:800;cursor:pointer">✓ Enregistrer et revenir à ma journée</button>';
      modalShell(h);
    });
  };
  window.c27ProfToggle = function (kind, val) {
    var p = getProfile();
    var arr = p[kind] || [];
    var i = arr.indexOf(val);
    if (i > -1) arr.splice(i, 1);
    else {
      if (arr.length >= MAX_PICK) { _toast('Maximum ' + MAX_PICK + ' ' + (kind === 'regions' ? 'provinces' : 'villes'), true); return; }
      arr.push(val);
    }
    p[kind] = arr;
    if (kind === 'regions') { // retirer les villes des provinces désélectionnées
      var allowed = {};
      geoRegions().forEach(function (r) { if (p.regions.indexOf(r.code) > -1) r.cities.forEach(function (c) { allowed[c.key] = 1; }); });
      p.cities = (p.cities || []).filter(function (c) { return allowed[c]; });
    }
    setProfile(p);
    window.c27OpenProfile();
  };

  function renderDayPill() {
    try {
      var block = document.querySelector('.meta-block');
      if (!block || !window.currentUser) return;
      var pill = document.getElementById('c27DayPill');
      if (!pill) {
        pill = document.createElement('span');
        pill.id = 'c27DayPill';
        pill.className = 'meta-pill';
        pill.style.cssText = 'background:#F7F1E3;color:#7A5F1C;border:1px solid #B08D2F;cursor:pointer;font-weight:700';
        pill.onclick = function () { window.c27OpenDayCx(); };
        block.insertBefore(pill, block.firstChild);
      }
      var cx = getDayCx();
      var c = cx ? geoCity(cx.city) : null;
      pill.textContent = cx ? ('📍 ' + (c ? c.name : cx.city) + ' · ' + cx.quartier + ' — changer') : '📍 Choisir ma ville et mon quartier du jour';
    } catch (e) { }
  }
  function maybeAskDayCx() {
    var cx0 = getDayCx();
    if (!window.currentUser || _cxDismissed || (cx0 && cx0.product)) return;
    if (document.getElementById('c27Modal') && document.getElementById('c27Modal').style.display === 'flex') return;
    window.c27OpenDayCx();
  }

  // 15d. Formulaire de saisie : champs retirés, note de localisation, rôle et
  //      remarque en listes, quartier en liste, ville/quartier du jour auto.
  var HARD_HIDE_IDS = ['fuInternetQuality', 'fuPowerQuality', 'fuCampusCount', 'fuRequestedModules', 'fuSupportRequest', 'fuSector'];
  var ROLES = ['DIRECTEUR (TRICE)', 'FONDATEUR / PROMOTEUR', 'PRINCIPAL', 'PROVISEUR', 'VICE DIRECTEUR', 'VICE PRINCIPAL', 'CENSEUR', 'PREFET DES ETUDES', 'DIRECTEUR DES ETUDES', 'SURVEILLANT GENERAL', 'SECRETAIRE', 'ECONOME / INTENDANT', 'COMPTABLE', 'INFORMATICIEN', 'ENSEIGNANT(E)', 'PDG', 'RECTEUR', 'VICE-RECTEUR', 'DOYEN', 'CHEF DE DEPARTEMENT', 'PRESIDENT APEE'];
  // Remarques prédéfinies : thèmes les plus fréquents des remarques, commentaires
  // et résumés d'appels historiques (392 textes analysés, 78 % couverts),
  // classés par fréquence ; + statuts d'appel courants.
  var REMARKS = ['Voir fondateur', 'Intéressé', 'Docs WhatsApp', 'Déjà un logiciel', 'Responsable absent', 'Occupé / examens', 'Pas intéressé', 'Ambassadeur', 'École fermée', 'Rappeler plus tard', 'Rendez-vous', 'Formations', 'Budget / paiement', 'Nouvelle école', 'Anglophone', 'Injoignable', 'Aucune réponse'];

  function hookValue(el, onSet) {
    if (!el || el.__c27Hooked) return;
    var proto = el.tagName === 'SELECT' ? HTMLSelectElement.prototype : (el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype);
    var desc = Object.getOwnPropertyDescriptor(proto, 'value');
    if (!desc) return;
    Object.defineProperty(el, 'value', { configurable: true, get: function () { return desc.get.call(this); }, set: function (v) { desc.set.call(this, v); try { onSet(v); } catch (e) { } } });
    el.__c27Hooked = true;
  }
  function fieldOf(id) { var el = document.getElementById(id); return el && el.closest ? el.closest('.form-field') : null; }

  function selectFor(input, id, options, placeholder, addOpt) {
    // Liste déroulante devant un champ texte existant (qui reste la source de
    // vérité pour l'enregistrement) ; « Autre » révèle le champ libre.
    if (document.getElementById(id)) return document.getElementById(id);
    var sel = document.createElement('select');
    sel.id = id;
    sel.style.marginBottom = '6px';
    input.parentNode.insertBefore(sel, input);
    function fill(cur) {
      var v = geoKey(cur), list = options();
      var inList = list.some(function (o) { return geoKey(o) === v; });
      sel.innerHTML = '<option value="">' + placeholder + '</option>' + list.map(function (o) { return '<option value="' + _attr(o) + '"' + (geoKey(o) === v && v ? ' selected' : '') + '>' + _esc(o) + '</option>'; }).join('')
        + (v && !inList ? '<option value="__cur__" selected>' + _esc(cur) + '</option>' : '')
        + (addOpt ? '<option value="__add__">' + addOpt.label + '</option>' : '<option value="__autre__">✏️ Autre (saisir)…</option>');
      input.style.display = (v && !inList && !addOpt) ? '' : 'none';
    }
    sel.__fill = fill;
    sel.addEventListener('change', function () {
      if (sel.value === '__autre__') { input.style.display = ''; input.__c27Silent = true; input.value = ''; input.__c27Silent = false; input.focus(); return; }
      if (sel.value === '__cur__') return;
      if (sel.value === '__add__') {
        var prev = input.value;
        fill(prev);
        addOpt.onAdd(function (key) {
          var nv = key || prev;
          input.__c27Silent = true; input.value = nv; input.__c27Silent = false;
          fill(nv);
          if (key) input.dispatchEvent(new Event('input', { bubbles: true }));
        });
        return;
      }
      input.__c27Silent = true; input.value = sel.value; input.__c27Silent = false;
      input.style.display = 'none';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    hookValue(input, function (v) { if (!input.__c27Silent) fill(v); });
    fill(input.value);
    return sel;
  }

  function enhanceForm() {
    try {
      var notes = document.getElementById('fuNotes');
      if (!notes) return;
      // a) champs retirés : Qualité internet / électricité, campus, modules, support
      HARD_HIDE_IDS.forEach(function (id) { var f = fieldOf(id); if (f) { f.style.display = 'none'; f.setAttribute('data-c27-removed', '1'); } });
      // b) Localisation : une simple note facultative
      var loc = document.getElementById('fuLocation');
      if (loc) {
        var lf = fieldOf('fuLocation');
        var lab = lf && lf.querySelector('label');
        if (lab) lab.textContent = '📝 Note sur la localisation / repère (facultatif)';
        loc.placeholder = 'Ex : en face de la pharmacie, portail bleu après le carrefour';
      }
      // c) Rôle du contact : liste déroulante (+ Autre)
      var role = document.getElementById('fuContactRole');
      if (role) selectFor(role, 'c27RoleSel', function () { return ROLES; }, '— Choisir le poste —');
      // d) Quartier : liste des quartiers de la ville (+ Autre)
      var q = document.getElementById('fuQuartier');
      var city = document.getElementById('fuCity');
      if (q && city) {
        var qs = selectFor(q, 'c27QuartierSel', function () { return geoQuartiers(city.value).map(function (x) { return x.n; }); }, '— Choisir le quartier —',
          { label: '➕ Quartier absent ? L\'ajouter pour tous…', onAdd: function (done) { window.c27AddPlace('quartier', city.value, done); } });
        ensureAddCityLink(city);
        if (!city.__c27CityHooked) {
          city.__c27CityHooked = true;
          ensureCityOption(city);
          city.addEventListener('change', function () { qs.__fill(q.value); });
          // la liste se recalcule aussi à l'ouverture (ville changée par le code)
          qs.addEventListener('focus', function () { qs.__fill(q.value); });
          qs.addEventListener('mousedown', function () { qs.__fill(q.value); });
        }
      }
      // e) Remarque : liste prédéfinie + champ libre éditable (Notes)
      if (!document.getElementById('c27RemarkSel')) {
        var nf = fieldOf('fuNotes');
        var wrap = document.createElement('div');
        wrap.className = 'form-field';
        wrap.id = 'c27RemarkWrap';
        wrap.innerHTML = '<label>💬 Remarque (choix rapide)</label><select id="c27RemarkSel"><option value="">— Choisir une remarque —</option>'
          + REMARKS.map(function (r) { return '<option value="' + _attr(r) + '">' + _esc(r) + '</option>'; }).join('') + '</select>';
        nf.parentNode.insertBefore(wrap, nf);
        var nl = nf.querySelector('label');
        if (nl) nl.textContent = '✍️ Remarque libre / détails (à saisir ou éditer)';
      }
      // f) photo des lieux, juste sous la note de localisation
      ensurePhotoField();
      // f2) bloc Signature (visible quand le statut est 🟢 Converti)
      ensureSignBlock();
      // g) ville + quartier (+ produit) du jour appliqués aux nouvelles saisies
      applyDayCxToForm(false);
      // h) canal, téléphone/WhatsApp, fondateur, temps passé, prochaine action, GPS
      enhanceForm2();
    } catch (e) { }
  }

  function ensureAddCityLink(city) {
    if (document.getElementById('c27AddCityLink') || !city.parentNode) return;
    var a = document.createElement('a');
    a.id = 'c27AddCityLink'; a.href = 'javascript:void(0)';
    a.style.cssText = 'display:inline-block;margin-top:6px;font-size:12.5px;font-weight:700;color:#7A5F1C';
    a.textContent = '➕ Ville absente de la liste ? L\'ajouter pour tous';
    a.onclick = function () {
      window.c27AddPlace('city', '', function (key) {
        if (!key) return;
        ensureCityOption(city); city.value = key;
        city.dispatchEvent(new Event('change', { bubbles: true }));
      });
    };
    city.parentNode.insertBefore(a, city.nextSibling);
  }
  function ensureCityOption(sel) {
    // Les villes du référentiel (+ ajouts de l'équipe) absentes de la liste d'origine y sont ajoutées.
    try {
      var have = {};
      Array.prototype.forEach.call(sel.options, function (o) { have[geoKey(o.value)] = 1; });
      geoRegions().forEach(function (r) {
        r.cities.forEach(function (c) {
          if (have[c.key]) return;
          var o = document.createElement('option');
          o.value = c.key; o.textContent = c.name + ' (' + r.name + ')';
          sel.appendChild(o);
          have[c.key] = 1;
        });
      });
    } catch (e) { }
  }

  function applyDayCxToForm(force) {
    try {
      if (window.followupEditMode === 'edit') return;
      var cx = getDayCx();
      if (!cx) return;
      var city = document.getElementById('fuCity'), q = document.getElementById('fuQuartier');
      var school = document.getElementById('fuSchool');
      var isNewSchool = !school || !school.value || school.value === '__other__';
      if (city && (force || isNewSchool)) { ensureCityOption(city); city.value = cx.city; }
      if (q && (force || isNewSchool || !q.value)) q.value = cx.quartier;
      // produit (et version) de la journée pré-sélectionnés ; modifiables dans la saisie
      var pt = document.getElementById('fuProductType');
      if (pt && cx.product && (force || isNewSchool || !pt.value)) pt.value = cx.product;
      var am = document.getElementById('fuAppMode');
      if (am && cx.version && (force || !am.value)) am.value = cx.version;
    } catch (e) { }
  }

  // 15e. Contrôle de périmètre : une visite terrain doit être faite DANS le
  //      quartier choisi ; hors périmètre → choisir le nouveau quartier.
  var QUARTIER_RADIUS_KM = 2;
  function nearestGeoQuartier(cityKey, p) {
    var best = null, bd = Infinity;
    geoQuartiers(cityKey).forEach(function (x) { if (x.lat == null) return; var d = kmBetween(p, x); if (d < bd) { bd = d; best = x; } });
    return best ? { n: best.n, km: bd } : null;
  }
  function geofenceCheck() {
    // Renvoie null si OK, sinon { msg, suggest }.
    var type = (document.getElementById('fuType') || {}).value;
    if (type !== 'VISIT' && type !== 'PROSPECTION') return null;
    if ((typeof isSuperAdmin === 'function') && isSuperAdmin(window.currentUser)) return null;
    var fix = bestRecentFix();
    if (!fix) return null; // sans position, la saisie reste possible (signalée dans le score de confiance)
    var city = (document.getElementById('fuCity') || {}).value || '';
    var q = (document.getElementById('fuQuartier') || {}).value || '';
    var qc = quartierCoords(city, q);
    if (!qc) return null; // quartier non géolocalisé : contrôle impossible
    var d = kmBetween({ lat: fix.lat, lng: fix.lng }, qc);
    if (d <= QUARTIER_RADIUS_KM) return null;
    var near = nearestGeoQuartier(city, { lat: fix.lat, lng: fix.lng });
    return { km: d, q: geoKey(q), suggest: near && near.n !== geoKey(q) ? near.n : '' };
  }
  window.c27UseQuartier = function (q) {
    var input = document.getElementById('fuQuartier');
    if (input) input.value = q;
    var cx = getDayCx();
    if (cx) setDayCx(cx.city, q);
    var box = document.getElementById('c27GeoNotice'); if (box) box.remove();
    _toast('📍 Quartier mis à jour : ' + q);
  };
  function showGeoNotice(g) {
    var old = document.getElementById('c27GeoNotice'); if (old) old.remove();
    var anchor = fieldOf('fuQuartier'); if (!anchor) return;
    var div = document.createElement('div');
    div.id = 'c27GeoNotice';
    div.className = 'form-field full';
    div.style.cssText = 'grid-column:1/-1;background:#FEF2F2;border:1.5px solid #FCA5A5;border-radius:12px;padding:12px 14px;font-size:13px;line-height:1.55;color:#7F1D1D';
    div.innerHTML = '📍 <b>Hors du périmètre de ' + _esc(g.q) + '</b> : votre position est à ' + g.km.toFixed(1) + ' km de ce quartier (rayon accepté ' + QUARTIER_RADIUS_KM + ' km). Indiquez le quartier où vous êtes réellement.'
      + (g.suggest ? '<br><button type="button" class="c27-ask-btn" onclick="c27UseQuartier(\'' + _attr(g.suggest) + '\')">✓ Je suis à ' + _esc(g.suggest) + '</button>' : '');
    anchor.parentNode.insertBefore(div, anchor.nextSibling);
    div.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  // 15f. Option Suivi : historique complet de l'école sélectionnée.
  function schoolHistory(name) {
    var k = schoolKey(name);
    var items = [];
    fullFups().forEach(function (f) {
      if (!f || schoolKey(f.SchoolName) !== k) return;
      var m = entryMetaOf(f);
      var txt = (typeof splitFollowupNotes === 'function') ? splitFollowupNotes(f.Notes).text : String(f.Notes || '');
      items.push({ ts: tsMs(f.Timestamp), type: f.FollowupType || '', who: f.ContactName || '', role: f.ContactRole || '', said: txt || f.Outcome || '', outcome: f.Outcome || '', remark: m.remark || '', next: f.NextAction || '', nextDate: f.NextDate || '', expert: canonicalPersonName(f.Expert) });
    });
    fullRows().forEach(function (r) {
      if (!r || schoolKey(r.n) !== k) return;
      items.push({ ts: tsMs(r.t), type: 'PROSPECTION', who: r.rn || '', role: r.rp || '', said: [r.re, r.co].filter(Boolean).join(' — '), outcome: '', remark: '', next: '', nextDate: '', expert: canonicalPersonName(r.e) });
    });
    items.sort(function (a, b) { return (b.ts || 0) - (a.ts || 0); });
    return items;
  }
  var CHANNEL_LABEL = { CALL: '📞 Appel', WHATSAPP: '💬 WhatsApp', SMS: '📱 SMS', VISIT: '🚶 Visite', PROSPECTION: '🚶 Descente terrain', EMAIL: '📧 Email', LETTER: '📨 Courrier', FOLLOWUP: '🔁 Suivi' };
  function renderSchoolHistory() {
    try {
      var sel = document.getElementById('fuSchool');
      var old = document.getElementById('c27SchoolHist');
      if (!sel || !sel.value || sel.value === '__other__') { if (old) old.remove(); return; }
      var items = schoolHistory(sel.value);
      if (!old) {
        old = document.createElement('div');
        old.id = 'c27SchoolHist';
        old.className = 'form-field full';
        old.style.gridColumn = '1/-1';
        var anchor = sel.closest ? sel.closest('.form-field') : null;
        if (!anchor) return;
        anchor.parentNode.insertBefore(old, anchor.nextSibling);
      }
      if (!items.length) { old.innerHTML = '<div class="note teal" style="margin:0">🆕 Aucun échange enregistré avec cette école pour l\'instant.</div>'; attachDocsToHistory(); return; }
      var visits = items.filter(function (x) { return x.type === 'VISIT' || x.type === 'PROSPECTION'; }).length;
      var calls = items.filter(function (x) { return x.type === 'CALL'; }).length;
      var people = {};
      items.forEach(function (x) { if (x.who) people[x.who.trim()] = x.role || people[x.who.trim()] || ''; });
      var rdv = items.filter(function (x) { return /rendez|rdv/i.test([x.next, x.said, x.outcome, x.remark].join(' ')); });
      var nextRdv = items.filter(function (x) { return x.nextDate; }).map(function (x) { return x.nextDate; }).sort().reverse()[0] || '';
      var h = '<div style="border:1.5px solid #B08D2F;border-radius:14px;background:linear-gradient(135deg,#F7F1E3,#FFFDF8);padding:14px 16px">'
        + '<div style="font-family:\'JetBrains Mono\',monospace;font-size:10px;letter-spacing:.18em;text-transform:uppercase;color:#B08D2F;margin-bottom:8px">Historique de l\'école · informations reprises automatiquement</div>'
        + '<div style="display:flex;flex-wrap:wrap;gap:8px;margin-bottom:10px">'
        + chipH('🚶 Visites terrain', visits) + chipH('📞 Appels', calls) + chipH('👥 Personnes jointes', Object.keys(people).length) + chipH('🤝 Rendez-vous', rdv.length)
        + (nextRdv ? '<span style="background:#1C1917;color:#F4EBD6;border-radius:999px;padding:6px 12px;font-size:12px;font-weight:700">📅 Prochaine action : ' + _esc(nextRdv) + '</span>' : '')
        + '</div>'
        + (Object.keys(people).length ? '<div style="font-size:12.5px;margin-bottom:10px"><b>Personnes jointes :</b> ' + Object.keys(people).map(function (p) { return _esc(p) + (people[p] ? ' <span class="c27-muted">(' + _esc(people[p]) + ')</span>' : ''); }).join(' · ') + '</div>' : '')
        + '<div style="overflow-x:auto"><table class="c27-tbl" style="width:100%;font-size:12.5px;border-collapse:collapse"><thead><tr>'
        + '<th style="text-align:left;padding:6px">Date</th><th style="text-align:left;padding:6px">Canal</th><th style="text-align:left;padding:6px">Personne</th><th style="text-align:left;padding:6px">Ce qui a été dit</th><th style="text-align:left;padding:6px">Remarque</th></tr></thead><tbody>';
      items.slice(0, 10).forEach(function (x) {
        h += '<tr style="border-top:1px solid #E7E5E4"><td style="padding:6px;white-space:nowrap">' + (x.ts ? new Date(x.ts).toLocaleDateString('fr-FR') : '—') + '</td>'
          + '<td style="padding:6px;white-space:nowrap">' + (CHANNEL_LABEL[x.type] || _esc(x.type)) + '</td>'
          + '<td style="padding:6px">' + _esc(x.who || '—') + (x.expert ? '<div class="c27-muted">par ' + _esc(x.expert) + '</div>' : '') + '</td>'
          + '<td style="padding:6px">' + _esc(String(x.said || '—').slice(0, 220)) + (x.next ? '<div class="c27-muted">➡ ' + _esc(x.next) + (x.nextDate ? ' (' + _esc(x.nextDate) + ')' : '') + '</div>' : '') + '</td>'
          + '<td style="padding:6px">' + (x.remark ? '<span style="background:#F7F1E3;border-radius:999px;padding:3px 9px;font-weight:700;color:#7A5F1C">' + _esc(x.remark) + '</span>' : '<span class="c27-muted">—</span>') + '</td></tr>';
      });
      h += '</tbody></table></div>' + (items.length > 10 ? '<div class="c27-muted" style="margin-top:6px">+ ' + (items.length - 10) + ' échange(s) plus ancien(s) dans l\'historique du portefeuille.</div>' : '') + '</div>';
      old.innerHTML = h;
      attachDocsToHistory();
    } catch (e) { }
  }
  function chipH(label, n) { return '<span style="background:#fff;border:1px solid #E7E5E4;border-radius:999px;padding:6px 12px;font-size:12px;font-weight:700">' + label + ' : <b style="font-family:Fraunces,serif;font-size:15px">' + n + '</b></span>'; }

  /* ======================= 16. TÉLÉPHONE : RAPIDE, CLAIR, CONCIS ========== */
  // 16a. Ouverture instantanée : service worker (application gardée en mémoire
  //      du téléphone) + bandeau quand une nouvelle version est prête.
  function showUpdateBar() {
    if (document.getElementById('c27UpdateBar')) return;
    var bar = document.createElement('div');
    bar.id = 'c27UpdateBar';
    bar.style.cssText = 'position:fixed;left:50%;bottom:86px;transform:translateX(-50%);z-index:99999;background:#1C1917;color:#F4EBD6;border:1.5px solid #D4AF37;border-radius:999px;padding:12px 20px;font:700 13.5px "DM Sans",sans-serif;box-shadow:0 10px 30px rgba(0,0,0,.35);cursor:pointer;white-space:nowrap';
    bar.innerHTML = '⬆️ Nouvelle version — <u>toucher pour actualiser</u>';
    bar.onclick = function () { window.location.reload(); };
    document.body.appendChild(bar);
  }
  function registerServiceWorker() {
    try {
      if (!('serviceWorker' in navigator) || location.protocol !== 'https:') return;
      navigator.serviceWorker.register('/sw.js').catch(function () { });
      navigator.serviceWorker.addEventListener('message', function (ev) {
        if (ev.data && ev.data.type === 'nateiva-update') showUpdateBar();
      });
    } catch (e) { }
  }

  // 16b. Mise en page téléphone : moins de texte, cibles tactiles larges,
  //      en-tête compact, champs à 16 px (pas de zoom automatique sur iPhone).
  var MOBILE_CSS = '@media (max-width:720px){'
    + '.page-intro p,.workspace-action-copy p,.workspace-action-note,.c27-sub,.c27-note,.c27-hero p,.nav-desc,.exec-insight,.impact-summary p{display:none!important}'
    + '.page-intro h2{font-size:22px!important;margin:0 0 6px!important}'
    + '.app{padding:10px 10px 110px!important}'
    + '.meta-pill.red{max-width:110px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:10px!important}'
    + '.c27-hero{padding:16px 18px!important;margin-bottom:12px!important;border-radius:16px!important}'
    + '.c27-hero h2{font-size:24px!important;margin:0!important}'
    + '.c27-card{padding:14px 14px!important;border-radius:14px!important;margin-bottom:12px!important}'
    + '.c27-card h3{font-size:17px!important}'
    + '.c27-tabs{flex-wrap:nowrap!important;overflow-x:auto;-webkit-overflow-scrolling:touch;scrollbar-width:none;margin-bottom:12px!important}'
    + '.c27-tab{white-space:nowrap;padding:10px 14px!important}'
    + '.c27-act,.c27-tab,.c27-ask-btn,.bottom-tab{min-height:44px}'
    + 'input,select,textarea{font-size:16px!important}'
    + '.c27-tbl{font-size:12px!important}.c27-tbl th,.c27-tbl td{padding:8px 6px!important}'
    + '#c27MapBox{height:60vh!important}'
    + '.c27-strip{padding:10px!important;gap:6px!important}.c27-chipk{padding:5px 9px!important}.c27-chipk i{display:none}'
    + '}';
  function injectMobileCss() {
    if (document.getElementById('c27-mobile-style')) return;
    var st = document.createElement('style');
    st.id = 'c27-mobile-style';
    st.textContent = MOBILE_CSS;
    document.head.appendChild(st);
  }

  // 16c. « Ma position » : où j'en suis dans l'écosystème NATEIVA, en un coup
  //      d'œil — rang, objectif du mois, mes écoles, signatures, relances du
  //      jour, confiance, niveau.
  function monthStartMs() { var d = new Date(Date.now()); return new Date(d.getFullYear(), d.getMonth(), 1).getTime(); }
  function myPosition() {
    var me = _me();
    if (!me) return null;
    var mStart = monthStartMs(), today = todayStr();
    var mine = fullFups().filter(function (f) { return f && samePerson(f.Expert, me); });
    var mineRows = fullRows().filter(function (r) { return r && samePerson(r.e, me); });
    var inMonth = function (ts) { var m = tsMs(ts); return m != null && m >= mStart; };
    var entries = mine.filter(function (f) { return inMonth(f.Timestamp); }).length + mineRows.filter(function (r) { return inMonth(r.t); }).length;
    var visits = mine.filter(function (f) { return inMonth(f.Timestamp) && (f.FollowupType === 'VISIT' || f.FollowupType === 'PROSPECTION'); }).length + mineRows.filter(function (r) { return inMonth(r.t); }).length;
    var calls = mine.filter(function (f) { return inMonth(f.Timestamp) && f.FollowupType === 'CALL'; }).length;
    var T = ((window.NATEIVA_CONFIG || {}).MONTHLY_TARGETS) || { entries: 100, calls: 80, visits: 40, conversions: 2 };
    var pct = Math.min(100, Math.round(100 * entries / Math.max(1, T.entries)));
    var dueToday = mine.filter(function (f) { return f.NextDate && String(f.NextDate).slice(0, 10) <= today && f.Status !== 'Converti' && f.Status !== 'Terminé'; }).length;
    var claims = 0;
    try { var cm = getClaimsMap(); Object.keys(cm).forEach(function (k) { if (samePerson(cm[k].owner, me)) claims++; }); } catch (e) { }
    var signed = 0;
    try { buildMapSchools().forEach(function (s) { if (s.stage === 'gagne' && samePerson(s.owner || '', me)) signed++; }); } catch (e) { }
    // Rang : saisies de la campagne en cours parmi les membres de l'équipe.
    var counts = {};
    fullFups().forEach(function (f) { if (f && f.Expert && inCampaignOrScope(f.Timestamp)) { var n = canonicalPersonName(f.Expert); counts[n] = (counts[n] || 0) + 1; } });
    fullRows().forEach(function (r) { if (r && r.e && inCampaignOrScope(r.t)) { var n = canonicalPersonName(r.e); counts[n] = (counts[n] || 0) + 1; } });
    var board = Object.keys(counts).map(function (n) { return { n: n, c: counts[n] }; }).sort(function (a, b) { return b.c - a.c; });
    var rank = 0; board.forEach(function (b, i) { if (samePerson(b.n, me)) rank = i + 1; });
    var trust = null;
    try { var tr = computeTrust(false).report.filter(function (r) { return samePerson(r.expert, me); })[0]; if (tr) trust = tr.score; } catch (e) { }
    var level = pct >= 100 ? ['🥇', 'Or'] : pct >= 60 ? ['🥈', 'Argent'] : pct >= 30 ? ['🥉', 'Bronze'] : ['🌱', 'Démarrage'];
    return { entries: entries, visits: visits, calls: calls, T: T, pct: pct, dueToday: dueToday, claims: claims, signed: signed, rank: rank, teamSize: board.length, trust: trust, level: level };
  }
  function inCampaignOrScope(ts) { return campaignStarted() ? inCampaign(ts) : true; }

  function positionCardHtml() {
    var p = myPosition();
    if (!p) return '';
    var cx = getDayCx();
    function tile(icon, val, label, onclick, accent) {
      return '<button type="button" onclick="' + (onclick || '') + '" style="flex:1 1 30%;min-width:92px;border:1px solid #E7E5E4;background:#fff;border-radius:14px;padding:10px 6px;cursor:pointer;text-align:center;font-family:inherit">'
        + '<div style="font-size:20px;line-height:1">' + icon + '</div>'
        + '<div style="font-family:Fraunces,serif;font-size:22px;font-weight:700;color:' + (accent || '#1C1917') + ';line-height:1.2;margin-top:4px">' + val + '</div>'
        + '<div style="font-size:10.5px;font-weight:700;color:#78716C;text-transform:uppercase;letter-spacing:.04em">' + label + '</div></button>';
    }
    var trustColor = p.trust == null ? '#78716C' : p.trust >= 85 ? '#047857' : p.trust >= 70 ? '#4D7C0F' : p.trust >= 50 ? '#C2410C' : '#B91C1C';
    return '<div id="c27PosCard" style="background:linear-gradient(135deg,#1C1917,#2A2419 70%,#3B301A);border-radius:18px;padding:14px;margin:0 0 14px;color:#F4EBD6">'
      + '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:10px">'
      + '<div style="font-weight:800;font-size:15px">' + p.level[0] + ' Niveau ' + p.level[1] + '</div>'
      + '<button type="button" onclick="c27OpenDayCx()" style="background:#F7F1E3;color:#7A5F1C;border:none;border-radius:999px;padding:7px 12px;font-weight:800;font-size:12px;cursor:pointer;max-width:58%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">📍 ' + (cx ? _esc(cx.quartier) : 'Ma journée') + '</button></div>'
      + '<div style="display:flex;align-items:center;gap:10px;margin-bottom:12px">'
      + '<div style="flex:1;height:10px;border-radius:99px;background:rgba(255,255,255,.15);overflow:hidden"><i style="display:block;height:100%;width:' + p.pct + '%;background:linear-gradient(90deg,#B08D2F,#D4AF37);border-radius:99px"></i></div>'
      + '<div style="font-weight:800;font-size:13px;white-space:nowrap">🎯 ' + p.entries + '/' + p.T.entries + '</div></div>'
      + '<div style="display:flex;flex-wrap:wrap;gap:8px">'
      + tile('🏅', p.rank ? '#' + p.rank + '<span style="font-size:13px;color:#A8A29E">/' + p.teamSize + '</span>' : '—', 'Rang')
      + tile('🏫', p.claims, 'Mes écoles', 'c27GoTab(\'claims\')')
      + tile('✅', p.signed, 'Signées', '', '#B91C1C')
      + tile('⏰', p.dueToday, 'À relancer', 'c27GoRelances()', p.dueToday ? '#C2410C' : '#1C1917')
      + tile('🚶', p.visits + '<span style="font-size:13px;color:#A8A29E">/' + p.T.visits + '</span>', 'Visites')
      + tile('🛡', p.trust == null ? '—' : p.trust, 'Confiance', '', trustColor)
      + '</div></div>';
  }
  window.c27GoTab = function (t) { lsSet(LS_KEYS.tab, t); var b = document.querySelector('.nav-btn[data-pane="c27"]'); if (b) b.click(); };
  window.c27GoRelances = function () { if (typeof activateSuiviPanel === 'function') activateSuiviPanel('planner', { scroll: true }); };
  function injectPositionCard(paneId) {
    try {
      var pane = document.getElementById(paneId);
      if (!pane || !window.currentUser) return;
      if ((typeof isSuperAdmin === 'function') && isSuperAdmin(window.currentUser)) return; // le Super Admin a le Pilotage
      var old = document.getElementById('c27PosCard_' + paneId); if (old) old.remove();
      var html = positionCardHtml();
      if (!html) return;
      var div = document.createElement('div');
      div.innerHTML = html;
      var card = div.firstChild;
      card.id = 'c27PosCard_' + paneId;
      var intro = pane.querySelector('.page-intro');
      var anchor = (intro && intro.parentElement === pane) ? intro.nextSibling : pane.firstChild;
      pane.insertBefore(card, anchor);
    } catch (e) { }
  }

  /* ======================= 17. SIGNATURES, DOCUMENTS & NOTES ============== */
  // 17a. Bloc « Signature » : dès que le statut est 🟢 Converti, la saisie
  //      exige le nom complet et le téléphone du signataire, la version signée
  //      (Online / Offline) et la ville.
  function isConverti() { var st = document.getElementById('fuStatus'); return !!st && st.value === 'Converti'; }
  function ensureSignBlock() {
    try {
      var st = document.getElementById('fuStatus');
      if (!st) return;
      var wrap = document.getElementById('c27SignWrap');
      if (!wrap) {
        var anchor = st.closest ? st.closest('.form-field') : null;
        if (!anchor) return;
        wrap = document.createElement('div');
        wrap.id = 'c27SignWrap';
        wrap.className = 'form-field full';
        wrap.style.gridColumn = '1/-1';
        wrap.innerHTML = '<div style="border:2px solid #DC2626;border-radius:14px;background:#FEF2F2;padding:14px 16px">'
          + '<div style="font-weight:900;color:#991B1B;font-size:14px;margin-bottom:10px">✍️ Signature — obligatoire pour une école signée</div>'
          + '<div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">'
          + '<div><label style="font-size:11px;font-weight:800;text-transform:uppercase;color:#7F1D1D">Nom complet du signataire</label><input id="c27SignName" placeholder="Ex : Mme Simo Clarisse" style="width:100%"></div>'
          + '<div><label style="font-size:11px;font-weight:800;text-transform:uppercase;color:#7F1D1D">Téléphone du signataire</label><input id="c27SignPhone" type="tel" inputmode="tel" placeholder="6XX XX XX XX" style="width:100%"></div>'
          + '<div><label style="font-size:11px;font-weight:800;text-transform:uppercase;color:#7F1D1D">Version signée</label><div style="display:flex;gap:6px">'
          + '<button type="button" id="c27SignOnline" onclick="c27SignMode(\'Online\')" style="flex:1;border:1.5px solid #D6D3D1;background:#fff;border-radius:10px;padding:10px;font-weight:800;cursor:pointer">🌐 Online</button>'
          + '<button type="button" id="c27SignOffline" onclick="c27SignMode(\'Offline\')" style="flex:1;border:1.5px solid #D6D3D1;background:#fff;border-radius:10px;padding:10px;font-weight:800;cursor:pointer">💾 Offline</button></div></div>'
          + '<div><label style="font-size:11px;font-weight:800;text-transform:uppercase;color:#7F1D1D">Ville</label><input id="c27SignCity" placeholder="Ville" style="width:100%"></div>'
          + '</div><input type="hidden" id="c27SignModeVal"></div>';
        anchor.parentNode.insertBefore(wrap, anchor.nextSibling);
        st.addEventListener('change', updateSignBlock);
      }
      updateSignBlock();
    } catch (e) { }
  }
  window.c27SignMode = function (m) {
    var v = document.getElementById('c27SignModeVal'); if (v) v.value = m;
    var app = document.getElementById('fuAppMode'); if (app) app.value = m; // alimente aussi l'analyse Online/Offline
    ['Online', 'Offline'].forEach(function (k) {
      var b = document.getElementById('c27Sign' + k);
      if (b) { var on = k === m; b.style.background = on ? '#1C1917' : '#fff'; b.style.color = on ? '#F4EBD6' : '#1C1917'; b.style.borderColor = on ? '#1C1917' : '#D6D3D1'; }
    });
  };
  function updateSignBlock() {
    var wrap = document.getElementById('c27SignWrap');
    if (!wrap) return;
    var show = isConverti();
    wrap.style.display = show ? '' : 'none';
    if (show) {
      var city = document.getElementById('c27SignCity');
      var fuCity = document.getElementById('fuCity');
      if (city && !city.value && fuCity && fuCity.value) city.value = fuCity.value;
      var mode = document.getElementById('c27SignModeVal');
      var app = document.getElementById('fuAppMode');
      if (mode && !mode.value && app && app.value) window.c27SignMode(app.value);
    }
  }
  function signMissing() {
    if (!isConverti()) return '';
    var n = (document.getElementById('c27SignName') || {}).value || '';
    var p = digitsOnly((document.getElementById('c27SignPhone') || {}).value || '');
    var m = (document.getElementById('c27SignModeVal') || {}).value || '';
    var c = (document.getElementById('c27SignCity') || {}).value || '';
    if (n.trim().length < 3) return 'le nom complet du signataire';
    if (p.length < 8) return 'le téléphone du signataire';
    if (!m) return 'la version signée (Online ou Offline)';
    if (!c.trim()) return 'la ville';
    return '';
  }
  function applySignMeta(meta, editableExisting) {
    var prev = {};
    try { if (editableExisting) prev = splitFollowupNotes(editableExisting.Notes).meta || {}; } catch (e) { }
    if (isConverti()) {
      var n = ((document.getElementById('c27SignName') || {}).value || '').trim();
      var p = ((document.getElementById('c27SignPhone') || {}).value || '').trim();
      var m = (document.getElementById('c27SignModeVal') || {}).value || '';
      var c = ((document.getElementById('c27SignCity') || {}).value || '').trim();
      meta.signerName = n || prev.signerName || '';
      meta.signerPhone = p || prev.signerPhone || '';
      meta.signedMode = m || prev.signedMode || '';
      meta.signedCity = c ? geoKey(c) : (prev.signedCity || '');
      meta.signedAt = prev.signedAt || new Date(Date.now()).toISOString();
      if (meta.signedMode) meta.appMode = meta.signedMode;
      ['c27SignName', 'c27SignPhone', 'c27SignCity', 'c27SignModeVal'].forEach(function (id) { var el = document.getElementById(id); if (el) el.value = ''; });
      window.c27SignMode('');
    } else if (prev.signerName) {
      ['signerName', 'signerPhone', 'signedMode', 'signedCity', 'signedAt'].forEach(function (k) { if (prev[k]) meta[k] = prev[k]; });
    }
  }

  // 17b. Registre des écoles signées (onglet 🏆 de la page 2027).
  function signedRegister() {
    var bySchool = {};
    fullVisibleFups().forEach(function (f) {
      if (!f || f.Status !== 'Converti') return;
      var k = schoolKey(f.SchoolName); if (!k) return;
      var m = entryMetaOf(f), ts = tsMs(f.Timestamp) || 0;
      var cur = bySchool[k];
      // on garde la saisie de signature la plus complète, puis la plus récente
      var score = (m.signerName ? 2 : 0) + (m.signerPhone ? 1 : 0);
      if (!cur || score > cur._score || (score === cur._score && ts > cur.ts)) {
        bySchool[k] = {
          _score: score, ts: ts, school: f.SchoolName, signer: m.signerName || f.ContactName || '', phone: m.signerPhone || f.ContactPhone || '',
          mode: m.signedMode || normalizeAppModeSafe(m.appMode || f.AppMode || ''), city: m.signedCity || f.City || '',
          by: canonicalPersonName(f.Expert), date: m.signedAt ? tsMs(m.signedAt) : ts,
          complete: !!(m.signerName && m.signerPhone && m.signedMode)
        };
      }
    });
    return Object.keys(bySchool).map(function (k) { return bySchool[k]; }).sort(function (a, b) { return (b.date || 0) - (a.date || 0); });
  }
  function normalizeAppModeSafe(v) { try { return typeof normalizeAppMode === 'function' ? normalizeAppMode(v) : v; } catch (e) { return v; } }
  function renderSignedTab() {
    var rows = signedRegister();
    var online = rows.filter(function (r) { return /online/i.test(r.mode); }).length;
    var offline = rows.filter(function (r) { return /offline/i.test(r.mode); }).length;
    var incomplete = rows.filter(function (r) { return !r.complete; }).length;
    var h = '<div class="c27-card"><div class="c27-klabel">Écoles signées</div><h3>🏆 Registre des signatures</h3>'
      + '<div style="display:flex;gap:8px;flex-wrap:wrap;margin:6px 0 14px">'
      + '<span class="c27-chip deni" style="font-size:13px">✅ ' + rows.length + ' signée(s)</span>'
      + '<span class="c27-chip nouveau" style="font-size:13px">🌐 ' + online + ' Online</span>'
      + '<span class="c27-chip froid" style="font-size:13px">💾 ' + offline + ' Offline</span>'
      + (incomplete ? '<span class="c27-chip pend" style="font-size:13px">⚠️ ' + incomplete + ' à compléter</span>' : '')
      + '<button class="c27-act" onclick="c27ExportSigned()">⬇️ CSV</button></div>';
    if (!rows.length) return h + '<div class="c27-empty">Aucune école signée pour l\'instant. Une saisie au statut 🟢 Converti l\'ajoute ici.</div></div>';
    h += '<div style="overflow-x:auto"><table class="c27-tbl"><thead><tr><th>École</th><th>Signataire</th><th>Téléphone</th><th>Version</th><th>Ville</th><th>Date</th><th></th></tr></thead><tbody>';
    rows.forEach(function (r) {
      h += '<tr><td class="c27-school">' + _esc(r.school) + (r.complete ? '' : '<div class="c27-muted" style="color:#C2410C">⚠️ infos de signature à compléter</div>') + '<div class="c27-muted">par ' + _esc(r.by) + '</div></td>'
        + '<td>' + _esc(r.signer || '—') + '</td>'
        + '<td>' + (r.phone ? '<a href="tel:' + _attr(digitsOnly(r.phone)) + '">' + _esc(r.phone) + '</a>' : '—') + '</td>'
        + '<td>' + (/online/i.test(r.mode) ? '<span class="c27-chip nouveau">🌐 Online</span>' : /offline/i.test(r.mode) ? '<span class="c27-chip froid">💾 Offline</span>' : '—') + '</td>'
        + '<td>' + _esc(r.city || '—') + '</td>'
        + '<td class="c27-muted">' + (r.date ? new Date(r.date).toLocaleDateString('fr-FR') : '—') + '</td>'
        + '<td><button class="c27-act" onclick="c27OpenDocs(' + jsArg(r.school) + ')">📎</button></td></tr>';
    });
    return h + '</tbody></table></div></div>';
  }
  window.c27ExportSigned = function () {
    var rows = [['Ecole', 'Signataire', 'Telephone', 'Version', 'Ville', 'Date', 'Prospecteur', 'Complet']];
    signedRegister().forEach(function (r) { rows.push([r.school, r.signer, r.phone, r.mode, r.city, r.date ? new Date(r.date).toISOString().slice(0, 10) : '', r.by, r.complete ? 'oui' : 'non']); });
    downloadCsv('nateiva-ecoles-signees.csv', rows);
  };

  // 17c. Documents & notes par école — stockés sur le serveur NATEIVA ; si le
  //      serveur ne répond pas encore (hors-ligne ou pas encore mis à jour),
  //      gardés sur le téléphone (IndexedDB) et envoyés automatiquement ensuite.
  var DOC_MAX = 3.5 * 1024 * 1024;
  function idbOpen() {
    return new Promise(function (res, rej) {
      if (!window.indexedDB) return rej(new Error('no idb'));
      var r = indexedDB.open('nateiva-docs', 1);
      r.onupgradeneeded = function () { r.result.createObjectStore('queue', { keyPath: 'clientRef' }); };
      r.onsuccess = function () { res(r.result); };
      r.onerror = function () { rej(r.error); };
    });
  }
  function idbDo(mode, fn) {
    return idbOpen().then(function (db) {
      return new Promise(function (res, rej) {
        var tx = db.transaction('queue', mode), st = tx.objectStore('queue'), out = fn(st);
        tx.oncomplete = function () { res(out && out.result !== undefined ? out.result : out); };
        tx.onerror = function () { rej(tx.error); };
      });
    });
  }
  function queuePut(item) { return idbDo('readwrite', function (st) { st.put(item); }); }
  function queueDel(ref) { return idbDo('readwrite', function (st) { st.delete(ref); }); }
  function queueAll() { return idbDo('readonly', function (st) { return st.getAll(); }).catch(function () { return []; }); }
  function backendReady() { return typeof backendRequest === 'function' && typeof isBackendConfigured === 'function' && isBackendConfigured() && !!window.nateivaApiToken; }
  function sendDoc(item) {
    // Résout : 'ok' | 'later' (à garder en file) | message d'erreur définitif
    if (!backendReady()) return Promise.resolve('later');
    return backendRequest('/api/documents', { method: 'POST', body: item.payload }).then(function (res) {
      if (res && res.success) return 'ok';
      if (res && /413|400|non accept|trop lourd|vide|requise/i.test(String(res.error || ''))) return String(res.error);
      return 'later';
    }).catch(function () { return 'later'; });
  }
  function flushDocQueue() {
    if (!backendReady()) return;
    queueAll().then(function (items) {
      (items || []).forEach(function (it) {
        sendDoc(it).then(function (r) { if (r === 'ok' || (r !== 'later')) queueDel(it.clientRef); if (r === 'ok') refreshDocsPanels(); });
      });
    });
  }
  function fileToBase64(file) {
    return new Promise(function (res, rej) {
      var fr = new FileReader();
      fr.onload = function () { res(String(fr.result).split(',')[1] || ''); };
      fr.onerror = function () { rej(fr.error); };
      fr.readAsDataURL(file);
    });
  }
  function compressImage(file) {
    // Photos de téléphone (souvent 3–8 Mo) ramenées à ~1600 px JPEG.
    return new Promise(function (res) {
      if (!/^image\/(jpeg|png|webp)$/.test(file.type) || file.size < 900 * 1024) return res(file);
      var img = new Image(), url = URL.createObjectURL(file);
      img.onload = function () {
        try {
          var sc = Math.min(1, 1600 / Math.max(img.width, img.height));
          var cv = document.createElement('canvas');
          cv.width = Math.round(img.width * sc); cv.height = Math.round(img.height * sc);
          cv.getContext('2d').drawImage(img, 0, 0, cv.width, cv.height);
          cv.toBlob(function (b) { URL.revokeObjectURL(url); res(b ? new File([b], file.name.replace(/\.\w+$/, '') + '.jpg', { type: 'image/jpeg' }) : file); }, 'image/jpeg', 0.8);
        } catch (e) { URL.revokeObjectURL(url); res(file); }
      };
      img.onerror = function () { URL.revokeObjectURL(url); res(file); };
      img.src = url;
    });
  }
  function newRef() { return 'd' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }

  window.c27AddDocFile = function (school, input) {
    var file = input.files && input.files[0];
    input.value = '';
    if (!file) return;
    compressImage(file).then(function (f) {
      if (f.size > DOC_MAX) { _toast('Fichier trop lourd (3,5 Mo max)', true); return; }
      return fileToBase64(f).then(function (b64) {
        var item = { clientRef: newRef(), school: school, at: Date.now(), payload: { schoolName: school, kind: 'file', fileName: f.name || file.name, mime: f.type || file.type || 'application/octet-stream', dataBase64: b64, title: '', clientRef: '' } };
        item.payload.clientRef = item.clientRef;
        return deliverDoc(item);
      });
    });
  };
  window.c27AddDocNote = function (school) {
    var ta = document.getElementById('c27DocNoteTxt');
    var txt = ta ? ta.value.trim() : '';
    if (!txt) { _toast('Écrivez la note d\'abord', true); return; }
    var item = { clientRef: newRef(), school: school, at: Date.now(), payload: { schoolName: school, kind: 'note', note: txt, clientRef: '' } };
    item.payload.clientRef = item.clientRef;
    if (ta) ta.value = '';
    deliverDoc(item);
  };
  function deliverDoc(item) {
    return sendDoc(item).then(function (r) {
      if (r === 'ok') { _toast(item.payload.kind === 'note' ? 'Note enregistrée ✓' : 'Document enregistré ✓'); refreshDocsPanels(); return; }
      if (r !== 'later') { _toast(r, true); return; }
      return queuePut(item).then(function () {
        _toast('Gardé sur ce téléphone — envoi automatique dès que le serveur répond ⏳');
        refreshDocsPanels();
      }).catch(function () { _toast('Enregistrement impossible sur ce téléphone', true); });
    });
  }
  window.c27OpenServerDoc = function (id, name) {
    fetch(getApiBaseUrl() + '/api/documents/' + encodeURIComponent(id) + '/raw', { headers: { Authorization: 'Bearer ' + window.nateivaApiToken } })
      .then(function (r) { if (!r.ok) throw new Error(r.status); return r.blob(); })
      .then(function (b) { openBlob(b, name); })
      .catch(function () { _toast('Ouverture impossible (connexion ?)', true); });
  };
  window.c27OpenLocalDoc = function (ref) {
    queueAll().then(function (items) {
      var it = (items || []).filter(function (x) { return x.clientRef === ref; })[0];
      if (!it || it.payload.kind !== 'file') return;
      var bin = atob(it.payload.dataBase64), arr = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
      openBlob(new Blob([arr], { type: it.payload.mime }), it.payload.fileName);
    });
  };
  function openBlob(blob, name) {
    var url = URL.createObjectURL(blob), a = document.createElement('a');
    a.href = url; a.target = '_blank'; a.rel = 'noopener';
    if (!/^image\/|pdf/.test(blob.type)) a.download = name || 'document';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 60000);
  }
  window.c27DeleteDoc = function (id) {
    backendRequest('/api/documents/' + encodeURIComponent(id), { method: 'DELETE' })
      .then(function (r) { _toast(r && r.success ? 'Supprimé' : ((r && r.error) || 'Suppression impossible'), !(r && r.success)); refreshDocsPanels(); })
      .catch(function () { _toast('Suppression impossible (connexion ?)', true); });
  };

  function docIcon(mime) { return /pdf/.test(mime) ? '📄' : /^image/.test(mime) ? '🖼' : /sheet|excel/.test(mime) ? '📊' : /word/.test(mime) ? '📝' : '📎'; }
  function renderDocsPanel(box, school) {
    if (!box || !school) return;
    box.setAttribute('data-c27-docs', school);
    var meU = String((window.currentUser && window.currentUser.username) || '').toLowerCase();
    var superA = (typeof isSuperAdmin === 'function') && isSuperAdmin(window.currentUser);
    var head = '<div style="font-weight:900;font-size:14px;margin-bottom:8px">📎 Documents & notes</div>'
      + '<textarea id="c27DocNoteTxt" rows="2" placeholder="Ajouter une note sur cette école…" style="width:100%;margin-bottom:6px"></textarea>'
      + '<div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:10px">'
      + '<button type="button" class="c27-ask-btn" style="margin:0" onclick="c27AddDocNote(' + jsArg(school) + ')">➕ Note</button>'
      + '<label class="c27-ask-btn" style="margin:0;display:inline-flex;align-items:center;cursor:pointer">➕ Document / photo<input type="file" accept="image/*,application/pdf,.doc,.docx,.xls,.xlsx,.txt" style="display:none" onchange="c27AddDocFile(' + jsArg(school) + ', this)"></label>'
      + '</div>';
    box.innerHTML = head + '<div class="c27-muted" id="c27DocList">Chargement…</div>';
    var listEl = box.querySelector('#c27DocList');
    Promise.all([
      backendReady() ? backendRequest('/api/documents?school=' + encodeURIComponent(school)).catch(function () { return null; }) : Promise.resolve(null),
      queueAll()
    ]).then(function (res) {
      var server = res[0] && res[0].success ? (res[0].documents || []) : null;
      var local = (res[1] || []).filter(function (x) { return schoolKey(x.school) === schoolKey(school); });
      var html = '';
      local.forEach(function (x) {
        var p = x.payload;
        html += '<div class="c27-flag" style="border-color:#FDE68A;background:#FFFBEB">⏳ ' + (p.kind === 'note' ? '💬 ' + _esc(String(p.note).slice(0, 200)) : docIcon(p.mime) + ' <a href="javascript:void(0)" onclick="c27OpenLocalDoc(\'' + x.clientRef + '\')">' + _esc(p.fileName) + '</a>')
          + '<div class="c27-muted">en attente d\'envoi · ' + new Date(x.at).toLocaleString('fr-FR') + '</div></div>';
      });
      (server || []).forEach(function (d) {
        var mine = String(d.createdByUsername || '').toLowerCase() === meU;
        html += '<div class="c27-flag">' + (d.kind === 'note' ? '💬 ' + _esc(d.note) : docIcon(d.mime) + ' <a href="javascript:void(0)" onclick="c27OpenServerDoc(' + d.id + ',' + jsArg(d.fileName) + ')">' + _esc(d.fileName) + '</a> <span class="c27-muted">(' + Math.max(1, Math.round((d.sizeBytes || 0) / 1024)) + ' Ko)</span>')
          + '<div class="c27-muted">' + _esc(d.createdByFullName || d.createdByUsername) + ' · ' + (d.createdAt ? new Date(d.createdAt).toLocaleString('fr-FR') : '')
          + ((mine || superA) ? ' · <a href="javascript:void(0)" style="color:#B91C1C" onclick="c27DeleteDoc(' + d.id + ')">supprimer</a>' : '') + '</div></div>';
      });
      if (!html) html = '<div class="c27-muted">Aucun document ni note pour cette école.</div>';
      if (server === null && backendReady()) html += '<div class="c27-muted" style="margin-top:6px">ℹ️ Serveur des documents pas encore disponible : vos ajouts restent sur ce téléphone et partiront automatiquement.</div>';
      listEl.innerHTML = html;
      listEl.className = '';
    });
  }
  function refreshDocsPanels() {
    Array.prototype.forEach.call(document.querySelectorAll('[data-c27-docs]'), function (b) { renderDocsPanel(b, b.getAttribute('data-c27-docs')); });
  }
  window.c27OpenDocs = function (school) {
    modalShell('<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px"><b style="font-family:Fraunces,serif;font-size:19px">' + _esc(school) + '</b><a href="javascript:void(0)" onclick="c27CloseModal()" style="font-size:22px;text-decoration:none;color:#78716C">✕</a></div><div id="c27DocsModalBox"></div>');
    renderDocsPanel(document.getElementById('c27DocsModalBox'), school);
  };
  function attachDocsToHistory() {
    // Sous l'historique de l'école sélectionnée dans le formulaire.
    try {
      var sel = document.getElementById('fuSchool');
      var hist = document.getElementById('c27SchoolHist');
      var box = document.getElementById('c27FormDocs');
      if (!sel || !hist || !sel.value || sel.value === '__other__') { if (box) box.remove(); return; }
      if (!box) { box = document.createElement('div'); box.id = 'c27FormDocs'; box.style.cssText = 'margin-top:10px;border:1px solid #E7E5E4;border-radius:14px;padding:12px 14px;background:#fff'; hist.appendChild(box); }
      if (box.getAttribute('data-c27-docs') !== sel.value) renderDocsPanel(box, sel.value);
    } catch (e) { }
  }

  /* ======================= 18. VILLES & QUARTIERS PARTAGÉS ================ */
  // Le référentiel (nateiva-geo.generated.js) est livré avec l'application et
  // n'est rafraîchi qu'une fois par an (robot du 1er février). Par-dessus, les
  // lieux ajoutés par l'équipe (et ceux supprimés par un Sub Admin / le Super
  // Admin) sont stockés sur le serveur et partagés avec tout le monde.
  var PLACES_LS = 'nateiva_c27_geo_places', PLACES_PENDING_LS = 'nateiva_c27_geo_pending';
  var _places = lsGet(PLACES_LS, []), _placesPending = lsGet(PLACES_PENDING_LS, []);
  var _mergedGeo = null;
  function isGeoAdmin() {
    var u = window.currentUser || {};
    return u.role === 'SuperAdmin' || u.role === 'SubAdmin' || ((typeof isSuperAdmin === 'function') && isSuperAdmin(u));
  }
  function placeId(p) { return p.kind + '|' + (p.kind === 'city' ? '' : geoKey(p.cityKey || p.city)) + '|' + geoKey(p.nameKey || p.name); }
  function effectivePlaces() {
    var map = {};
    (_places || []).forEach(function (p) { map[placeId(p)] = p; });
    (_placesPending || []).forEach(function (p) { map[placeId(p)] = Object.assign({}, map[placeId(p)] || {}, p, { pending: true }); });
    return Object.keys(map).map(function (k) { return map[k]; });
  }
  function hiddenSets() {
    var cities = {}, qs = {};
    effectivePlaces().forEach(function (p) {
      if (p.action !== 'hide') return;
      if (p.kind === 'city') cities[geoKey(p.nameKey || p.name)] = 1;
      else qs[geoKey(p.cityKey || p.city) + '|' + geoKey(p.nameKey || p.name)] = 1;
    });
    return { cities: cities, qs: qs };
  }
  function invalidateGeo() { _mergedGeo = null; }
  function baseRegions() { return (window.NATEIVA_GEO && window.NATEIVA_GEO.regions) || []; }
  function mergedRegions() {
    var base = baseRegions();
    if (_mergedGeo && _mergedGeo.__base === base) return _mergedGeo;
    if (!base.length && !effectivePlaces().length) return base;
    var regions = base.map(function (r) {
      return Object.assign({}, r, { cities: r.cities.map(function (c) { return Object.assign({}, c, { quartiers: c.quartiers.slice() }); }) });
    });
    var hid = hiddenSets(), cityIdx = {};
    regions.forEach(function (r) { r.cities.forEach(function (c) { cityIdx[c.key] = c; }); });
    var adds = effectivePlaces().filter(function (p) { return p.action === 'add'; });
    adds.filter(function (p) { return p.kind === 'city'; }).forEach(function (p) {
      var k = geoKey(p.nameKey || p.name);
      if (cityIdx[k]) return;
      var rk = geoKey(p.region), reg = null;
      regions.forEach(function (r) { if (!reg && (geoKey(r.name) === rk || geoKey(r.code) === rk)) reg = r; });
      if (!reg) {
        reg = regions.filter(function (r) { return r.code === 'XX'; })[0];
        if (!reg) { reg = { code: 'XX', name: 'Autres villes', cities: [] }; regions.push(reg); }
      }
      var c = { key: k, name: p.name, quartiers: [], custom: true, by: p.by || '', pending: !!p.pending };
      reg.cities.push(c); cityIdx[k] = c;
    });
    adds.filter(function (p) { return p.kind === 'quartier'; }).forEach(function (p) {
      var c = cityIdx[geoKey(p.cityKey || p.city)];
      if (!c) return;
      var n = geoKey(p.nameKey || p.name);
      var ex = c.quartiers.filter(function (q) { return geoKey(q.n) === n; })[0];
      if (ex) { if (ex.lat == null && p.lat != null) { ex.lat = p.lat; ex.lng = p.lng; } return; }
      c.quartiers.push({ n: n, lat: p.lat == null ? undefined : p.lat, lng: p.lng == null ? undefined : p.lng, custom: true, by: p.by || '', pending: !!p.pending });
    });
    regions.forEach(function (r) {
      r.cities = r.cities.filter(function (c) { return !hid.cities[c.key]; });
      r.cities.forEach(function (c) { c.quartiers = c.quartiers.filter(function (q) { return !hid.qs[c.key + '|' + geoKey(q.n)]; }); });
    });
    _mergedGeo = regions.filter(function (r) { return r.cities.length || r.code !== 'XX'; });
    _mergedGeo.__base = base;
    return _mergedGeo;
  }
  function isQuartierHidden(cityKey, q) { return !!hiddenSets().qs[geoKey(cityKey) + '|' + geoKey(q)]; }

  function setServerPlaces(list) {
    if (!Array.isArray(list)) return;
    _places = list; lsSet(PLACES_LS, _places);
    // les envois en attente déjà présents sur le serveur sont retirés
    var srv = {}; list.forEach(function (p) { srv[placeId(p)] = p.action; });
    _placesPending = (_placesPending || []).filter(function (p) { return srv[placeId(p)] !== p.action; });
    lsSet(PLACES_PENDING_LS, _placesPending);
    invalidateGeo();
  }
  function sendPlace(p) {
    if (!backendReady()) return Promise.resolve('later');
    return backendRequest('/api/geo/places', { method: 'POST', body: { kind: p.kind, action: p.action, region: p.region || '', city: p.cityKey || p.city || '', name: p.name, lat: p.lat, lng: p.lng } })
      .then(function (res) {
        if (res && res.success && res.place) {
          _places = (_places || []).filter(function (x) { return placeId(x) !== placeId(res.place); }).concat([res.place]);
          lsSet(PLACES_LS, _places); invalidateGeo();
          return 'ok';
        }
        if (res && res.error && /refus|supprim|requis|court|Seuls/i.test(res.error)) return String(res.error);
        return 'later';
      }).catch(function () { return 'later'; });
  }
  function savePlace(p) {
    // Appliqué tout de suite sur ce téléphone ; envoyé au serveur (ou mis en attente).
    p.by = (window.currentUser && (window.currentUser.fullName || window.currentUser.username)) || '';
    _placesPending = (_placesPending || []).filter(function (x) { return placeId(x) !== placeId(p); }).concat([p]);
    lsSet(PLACES_PENDING_LS, _placesPending); invalidateGeo();
    return sendPlace(p).then(function (r) {
      if (r === 'ok' || r !== 'later') {
        _placesPending = _placesPending.filter(function (x) { return placeId(x) !== placeId(p); });
        lsSet(PLACES_PENDING_LS, _placesPending); invalidateGeo();
      }
      return r;
    });
  }
  function flushPlaces() {
    if (!backendReady() || !(_placesPending || []).length) return;
    _placesPending.slice().forEach(function (p) {
      sendPlace(p).then(function (r) {
        if (r === 'later') return;
        _placesPending = _placesPending.filter(function (x) { return placeId(x) !== placeId(p); });
        lsSet(PLACES_PENDING_LS, _placesPending); invalidateGeo();
      });
    });
  }
  function refreshPlaces() {
    if (!backendReady()) return;
    backendRequest('/api/geo/places').then(function (r) { if (r && r.success) setServerPlaces(r.places || []); }).catch(function () { });
  }

  // Fenêtre « Ajouter une ville / un quartier » (ouverte depuis le formulaire,
  // Ma journée ou l'onglet 📍 Lieux). onDone(nomNormalisé) est rappelé après.
  var _addPlaceCb = null;
  window.c27AddPlace = function (kind, cityKey, onDone) {
    ensureGeo(function () {
      _addPlaceCb = onDone || null;
      var c = kind === 'quartier' ? geoCity(cityKey) : null;
      if (kind === 'quartier' && !geoKey(cityKey)) { _toast('Choisissez d\'abord la ville', true); return; }
      var fix = bestRecentFix();
      var h = '<h3 style="font-family:Fraunces,serif;font-size:21px;margin:0 0 4px">' + (kind === 'city' ? '➕ Ajouter une ville' : '➕ Ajouter un quartier') + '</h3>'
        + '<p style="font-size:13px;color:#78716C;margin:0 0 14px">' + (kind === 'city' ? 'La ville sera proposée à toute l\'équipe.' : 'Quartier de <b>' + _esc(c ? c.name : geoKey(cityKey)) + '</b> — proposé ensuite à toute l\'équipe.') + '</p>'
        + '<input id="c27PlName" placeholder="' + (kind === 'city' ? 'Nom de la ville' : 'Nom du quartier') + '" style="width:100%;padding:12px;border-radius:10px;border:1px solid #D6D3D1;font-size:15px;margin-bottom:10px">';
      if (kind === 'city') {
        h += '<select id="c27PlRegion" style="width:100%;padding:12px;border-radius:10px;border:1px solid #D6D3D1;font-size:14px;margin-bottom:10px"><option value="">— Province —</option>'
          + baseRegions().map(function (r) { return '<option value="' + _attr(r.name) + '">' + _esc(r.name) + '</option>'; }).join('') + '</select>';
      } else if (fix) {
        h += '<label style="display:flex;gap:8px;align-items:center;font-size:13px;margin-bottom:10px"><input type="checkbox" id="c27PlHere"> 📍 Je suis dans ce quartier en ce moment (enregistrer sa position)</label>';
      }
      h += '<button onclick="c27AddPlaceSave(\'' + kind + '\',' + jsArg(geoKey(cityKey)) + ')" style="width:100%;background:#1C1917;color:#F4EBD6;border:none;border-radius:12px;padding:13px;font-weight:800;font-size:14.5px;cursor:pointer">✓ Ajouter pour toute l\'équipe</button>'
        + '<div style="text-align:right;margin-top:10px"><a href="javascript:void(0)" onclick="c27AddPlaceCancel()" style="color:#78716C;font-size:12.5px">Annuler</a></div>';
      modalShell(h);
      var typed = takeTyped();
      setTimeout(function () { var i = document.getElementById('c27PlName'); if (i) { if (typed) i.value = typed; i.focus(); } }, 50);
    });
  };
  window.c27AddPlaceCancel = function () { closeModal(); var cb = _addPlaceCb; _addPlaceCb = null; if (cb) cb(''); };
  window.c27AddPlaceSave = function (kind, cityKey) {
    var name = String((document.getElementById('c27PlName') || {}).value || '').replace(/\s+/g, ' ').trim();
    var key = geoKey(name);
    if (key.length < 2) { _toast('Indiquez le nom', true); return; }
    var p = { kind: kind, action: 'add', name: name, nameKey: key, at: Date.now() };
    if (kind === 'city') {
      p.region = (document.getElementById('c27PlRegion') || {}).value || '';
      if (!p.region) { _toast('Choisissez la province', true); return; }
      if (geoCity(key)) { _toast('Cette ville est déjà dans la liste'); closeModal(); finish(); return; }
    } else {
      p.cityKey = cityKey;
      var dup = geoQuartiers(cityKey).some(function (q) { return q.n === key; });
      if (dup) { _toast('Ce quartier est déjà dans la liste'); closeModal(); finish(); return; }
      var here = document.getElementById('c27PlHere'), fix = bestRecentFix();
      if (here && here.checked && fix) { p.lat = Math.round(fix.lat * 1e6) / 1e6; p.lng = Math.round(fix.lng * 1e6) / 1e6; }
    }
    closeModal();
    savePlace(p).then(function (r) {
      if (r === 'ok') _toast('✓ ' + key + ' ajouté pour toute l\'équipe');
      else if (r === 'later') _toast('✓ ' + key + ' ajouté — partagé avec l\'équipe dès que le serveur répond ⏳');
      else { _toast(r, true); return; }
    });
    finish();
    function finish() { var cb = _addPlaceCb; _addPlaceCb = null; if (cb) cb(key); }
  };
  window.c27HidePlace = function (kind, cityKey, name) {
    if (!isGeoAdmin()) { _toast('Réservé aux Sub Admins et au Super Admin', true); return; }
    savePlace({ kind: kind, action: 'hide', cityKey: cityKey, name: name, nameKey: geoKey(name), at: Date.now() }).then(function (r) {
      _toast(r === 'ok' ? '🗑 ' + geoKey(name) + ' supprimé pour tous' : r === 'later' ? '🗑 Supprimé — appliqué à l\'équipe dès que le serveur répond ⏳' : r, r !== 'ok' && r !== 'later');
      if (typeof window.rC27 === 'function') window.rC27();
    });
    if (typeof window.rC27 === 'function') window.rC27();
  };
  window.c27RestorePlace = function (kind, cityKey, name, region) {
    if (!isGeoAdmin()) return;
    savePlace({ kind: kind, action: 'add', cityKey: cityKey, region: region || '', name: name, nameKey: geoKey(name), at: Date.now() }).then(function (r) {
      _toast(r === 'ok' || r === 'later' ? '↩ ' + geoKey(name) + ' rétabli' : r, r !== 'ok' && r !== 'later');
      if (typeof window.rC27 === 'function') window.rC27();
    });
    if (typeof window.rC27 === 'function') window.rC27();
  };

  // Onglet 📍 Lieux (Sub Admins / Super Admin) : voir, ajouter, supprimer, rétablir.
  window.c27PlacesCity = function (k) { lsSet('nateiva_c27_places_city', k); if (typeof window.rC27 === 'function') window.rC27(); };
  function renderPlacesTab() {
    var regions = geoRegions();
    if (!regions.length) { ensureGeo(function () { if (typeof window.rC27 === 'function') window.rC27(); }); return '<div class="c27-card c27-empty">Chargement des villes…</div>'; }
    var cur = lsGet('nateiva_c27_places_city', 'DOUALA');
    if (!geoCity(cur)) cur = regions[0].cities[0] ? regions[0].cities[0].key : '';
    var c = geoCity(cur) || { name: cur, quartiers: [] };
    var nCities = 0, nQ = 0, nCustom = 0;
    regions.forEach(function (r) { r.cities.forEach(function (x) { nCities++; nQ += x.quartiers.length; if (x.custom) nCustom++; x.quartiers.forEach(function (q) { if (q.custom) nCustom++; }); }); });
    var gen = (window.NATEIVA_GEO && window.NATEIVA_GEO.generatedAt) || '';
    var h = '<div class="c27-card"><div class="c27-klabel">Référentiel partagé</div><h3>📍 Villes & quartiers</h3>'
      + '<div class="c27-muted" style="margin-bottom:10px">' + nCities + ' villes · ' + nQ + ' quartiers · ' + nCustom + ' ajout(s) de l\'équipe' + (gen ? ' · référentiel du ' + _esc(gen) + ' (mis à jour une fois par an, le 1er février)' : '') + '</div>'
      + '<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:12px">'
      + '<select onchange="c27PlacesCity(this.value)" style="padding:10px;border-radius:10px;border:1px solid #D6D3D1;font-size:14px;min-width:200px">'
      + regions.map(function (r) { return '<optgroup label="' + _attr(r.name) + '">' + r.cities.map(function (x) { return '<option value="' + _attr(x.key) + '"' + (x.key === cur ? ' selected' : '') + '>' + _esc(x.name) + (x.custom ? ' ✚' : '') + '</option>'; }).join('') + '</optgroup>'; }).join('')
      + '</select>'
      + '<button class="c27-act" onclick="c27AddPlace(\'quartier\',' + jsArg(cur) + ',function(){rC27()})">➕ Quartier</button>'
      + '<button class="c27-act" onclick="c27AddPlace(\'city\',\'\',function(k){if(k)c27PlacesCity(k);else rC27()})">➕ Ville</button>'
      + '<button class="c27-act" style="color:#B91C1C" onclick="if(confirmDel(' + jsArg(c.name) + '))c27HidePlace(\'city\',\'\',' + jsArg(cur) + ')">🗑 Supprimer la ville</button>'
      + '</div>';
    var qs = geoQuartiers(cur);
    if (!qs.length) h += '<div class="c27-empty">Aucun quartier pour ' + _esc(c.name) + '. Ajoutez-en avec ➕ Quartier.</div>';
    else {
      h += '<div style="display:flex;flex-wrap:wrap;gap:6px">';
      qs.forEach(function (q) {
        var src = q.custom ? 'ajouté' + (q.by ? ' par ' + q.by : '') + (q.pending ? ' ⏳' : '') : q.seen ? 'vu dans les saisies' : 'référentiel';
        h += '<span style="display:inline-flex;align-items:center;gap:6px;border:1px solid ' + (q.custom ? '#B08D2F' : '#E7E5E4') + ';background:' + (q.custom ? '#F7F1E3' : '#fff') + ';border-radius:999px;padding:6px 10px;font-size:12.5px" title="' + _attr(src) + '">'
          + _esc(q.n) + (q.lat != null ? ' 📍' : '') + (q.custom ? ' ✚' : '')
          + ' <a href="javascript:void(0)" style="text-decoration:none;color:#B91C1C;font-weight:800" onclick="c27HidePlace(\'quartier\',' + jsArg(cur) + ',' + jsArg(q.n) + ')" title="Supprimer pour tous">✕</a></span>';
      });
      h += '</div><div class="c27-muted" style="margin-top:8px">✚ = ajouté par l\'équipe · 📍 = position connue (contrôle GPS du quartier) · ✕ = supprimer pour tous</div>';
    }
    var hidden = effectivePlaces().filter(function (p) { return p.action === 'hide'; });
    if (hidden.length) {
      h += '<div style="margin-top:16px;font-weight:800;font-size:13px">🗑 Supprimés (' + hidden.length + ')</div><div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:6px">';
      hidden.forEach(function (p) {
        var label = p.kind === 'city' ? '🏙 ' + geoKey(p.nameKey || p.name) : geoKey(p.nameKey || p.name) + ' · ' + geoKey(p.cityKey || p.city);
        h += '<span style="display:inline-flex;gap:6px;align-items:center;border:1px dashed #D6D3D1;border-radius:999px;padding:6px 10px;font-size:12.5px;color:#78716C">' + _esc(label)
          + ' <a href="javascript:void(0)" style="text-decoration:none;font-weight:800" onclick="c27RestorePlace(' + jsArg(p.kind) + ',' + jsArg(p.cityKey || '') + ',' + jsArg(p.nameKey || p.name) + ',' + jsArg(p.region || '') + ')">↩ rétablir</a></span>';
      });
      h += '</div>';
    }
    return h + '</div>';
  }
  window.confirmDel = function (name) { return window.confirm ? window.confirm('Supprimer « ' + name + ' » et ses quartiers pour toute l\'équipe ?') : true; };

  /* ======================= 19. LISTES AVEC RECHERCHE (TOUTES) ============= */
  // Chaque liste déroulante devient un bouton : en le touchant, une feuille
  // s'ouvre avec une barre de recherche (sans accents, tolérante) et de
  // grandes lignes faciles à toucher. Le <select> d'origine reste la source
  // de vérité (valeur + événement « change »), donc rien ne casse ailleurs.
  var COMBO_MAX_ROWS = 150;
  function nrm(s) { return String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim(); }
  function comboEligible(sel) {
    if (!sel || sel.tagName !== 'SELECT' || sel.multiple || (sel.size && sel.size > 1)) return false;
    if (sel.__c27Combo || sel.classList.contains('c27-native') || sel.closest('.c27-combo-sheet,.leaflet-container')) return false;
    return true;
  }
  function selText(sel) {
    var o = sel.options[sel.selectedIndex];
    return o ? o.textContent.trim() : '';
  }
  function syncCombo(sel) {
    var b = sel.__c27Combo;
    if (!b) return;
    var hiddenByCode = sel.style.display === 'none' && !sel.classList.contains('c27-combo-src');
    var t = selText(sel) || '—';
    var empty = !sel.value;
    if (b.__t !== t || b.__e !== empty) {
      b.__t = t; b.__e = empty;
      b.querySelector('.c27-cb-txt').textContent = t;
      b.classList.toggle('is-empty', empty);
    }
    var dis = !!sel.disabled;
    if (b.disabled !== dis) b.disabled = dis;
    var hide = hiddenByCode || sel.__c27Hidden;
    b.style.display = hide ? 'none' : '';
  }
  function enhanceSelect(sel) {
    if (!comboEligible(sel)) return;
    var b = document.createElement('button');
    b.type = 'button';
    b.className = 'c27-combo';
    b.innerHTML = '<span class="c27-cb-txt"></span><span class="c27-cb-ic">🔍▾</span>';
    // les styles de largeur/marge posés sur le select sont repris par le bouton
    if (sel.style.width) b.style.width = sel.style.width;
    if (sel.style.marginBottom) b.style.marginBottom = sel.style.marginBottom;
    if (sel.style.marginTop) b.style.marginTop = sel.style.marginTop;
    if (sel.style.margin) b.style.margin = sel.style.margin;
    b.addEventListener('click', function (e) { e.preventDefault(); openComboSheet(sel); });
    sel.parentNode.insertBefore(b, sel.nextSibling);
    sel.classList.add('c27-combo-src');
    sel.__c27Combo = b;
    sel.addEventListener('change', function () { syncCombo(sel); });
    syncCombo(sel);
  }
  function enhanceAllSelects(root) {
    try { Array.prototype.forEach.call((root || document).querySelectorAll('select'), enhanceSelect); } catch (e) { }
  }
  var _comboObs = null, _comboTimer = null;
  function startComboWatcher() {
    if (_comboObs || typeof MutationObserver === 'undefined') return;
    _comboObs = new MutationObserver(function () {
      if (_comboTimer) return;
      _comboTimer = setTimeout(function () { _comboTimer = null; enhanceAllSelects(document); }, 120);
    });
    _comboObs.observe(document.body, { childList: true, subtree: true });
    // les valeurs posées par le code (sans événement) sont reflétées en continu
    setInterval(function () {
      if (document.hidden) return;
      Array.prototype.forEach.call(document.querySelectorAll('select.c27-combo-src'), syncCombo);
    }, 700);
    enhanceAllSelects(document);
  }

  // --- feuille de recherche ---
  var _sheetSel = null;
  function openComboSheet(sel) {
    _sheetSel = sel;
    // certains selects se remplissent à l'ouverture (ex. quartiers de la ville)
    try { sel.dispatchEvent(new Event('focus')); sel.dispatchEvent(new Event('mousedown')); } catch (e) { }
    var ov = document.getElementById('c27ComboSheet');
    if (!ov) {
      ov = document.createElement('div');
      ov.id = 'c27ComboSheet';
      ov.className = 'c27-combo-sheet';
      ov.innerHTML = '<div class="c27-cs-back" onclick="c27ComboClose()"></div><div class="c27-cs-panel" role="dialog" aria-modal="true">'
        + '<div class="c27-cs-head"><div class="c27-cs-title"></div><button type="button" class="c27-cs-x" onclick="c27ComboClose()" aria-label="Fermer">✕</button></div>'
        + '<input type="search" class="c27-cs-q" placeholder="🔍 Tapez pour chercher…" autocomplete="off" autocorrect="off" spellcheck="false">'
        + '<div class="c27-cs-list"></div></div>';
      document.body.appendChild(ov);
      var q = ov.querySelector('.c27-cs-q');
      q.addEventListener('input', function () { renderComboList(q.value); });
      q.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') { e.preventDefault(); var first = ov.querySelector('.c27-cs-row'); if (first) first.click(); }
        if (e.key === 'Escape') window.c27ComboClose();
      });
    }
    var lab = '';
    try { var f = sel.closest('.form-field'); var l = f && f.querySelector('label'); lab = l ? l.textContent.trim() : ''; } catch (e) { }
    ov.querySelector('.c27-cs-title').textContent = lab || 'Choisir';
    var qEl = ov.querySelector('.c27-cs-q');
    qEl.value = '';
    var n = sel.options.length;
    qEl.style.display = n > 7 || sel.id === 'fuSchool' || /Quartier|Next|Sel$/.test(sel.id) ? '' : 'none';
    ov.style.display = 'block';
    document.documentElement.classList.add('c27-noscroll');
    renderComboList('');
    if (sel.id === 'fuSchool') ensureDirectory(function () { if (_sheetSel === sel) renderComboList(qEl.value); });
    if (qEl.style.display !== 'none' && !('ontouchstart' in window && n < 25)) setTimeout(function () { try { qEl.focus(); } catch (e) { } }, 60);
  }
  window.c27ComboClose = function () {
    var ov = document.getElementById('c27ComboSheet');
    if (ov) ov.style.display = 'none';
    document.documentElement.classList.remove('c27-noscroll');
    _sheetSel = null;
  };
  function rowHtml(i, label, cls, sub) {
    return '<div class="c27-cs-row ' + (cls || '') + '" data-i="' + _attr(i) + '">' + _esc(label) + (sub ? '<small>' + _esc(sub) + '</small>' : '') + '</div>';
  }
  function renderComboList(query) {
    var sel = _sheetSel, ov = document.getElementById('c27ComboSheet');
    if (!sel || !ov) return;
    var list = ov.querySelector('.c27-cs-list');
    var q = nrm(query), words = q ? q.split(' ') : [];
    var h = '', shown = 0, exact = false, lastGroup = null, total = 0, addIdx = -1;
    Array.prototype.forEach.call(sel.options, function (o, i) {
      if (o.hidden || (o.disabled && o.value !== '')) return;
      if (o.value === '__add__' || o.value === '__addcity__') { addIdx = i; return; }
      if (o.value === '' && q) return;
      var t = nrm(o.textContent);
      if (words.length && !words.every(function (w) { return t.indexOf(w) > -1; })) return;
      total++;
      if (q && (t === q || nrm(o.value) === q)) exact = true;
      if (shown >= COMBO_MAX_ROWS) return;
      var g = o.parentNode && o.parentNode.tagName === 'OPTGROUP' ? o.parentNode.label : '';
      if (g !== lastGroup) { if (g) h += '<div class="c27-cs-grp">' + _esc(g) + '</div>'; lastGroup = g; }
      h += rowHtml(i, o.textContent.trim() || '—', (i === sel.selectedIndex ? 'is-on' : '') + (o.value === '' ? ' is-ph' : '') + (o.value === '__other__' || o.value === '__autre__' ? ' is-add' : ''));
      shown++;
    });
    if (total > shown) h += '<div class="c27-cs-more">… ' + (total - shown) + ' autres — tapez pour affiner</div>';
    // écoles du répertoire (trouvées en ligne) pour le champ École
    if (sel.id === 'fuSchool' && q.length >= 2 && Array.isArray(window.NATEIVA_DIRECTORY)) {
      var have = {};
      Array.prototype.forEach.call(sel.options, function (o) { have[nrm(o.value)] = 1; });
      var hits = [];
      for (var k = 0; k < window.NATEIVA_DIRECTORY.length && hits.length < 15; k++) {
        var d = window.NATEIVA_DIRECTORY[k], dn = nrm(d.name);
        if (have[dn]) continue;
        if (words.every(function (w) { return dn.indexOf(w) > -1 || nrm(d.city).indexOf(w) > -1; })) hits.push(k);
      }
      if (hits.length) {
        h += '<div class="c27-cs-grp">🌐 Écoles trouvées en ligne (répertoire)</div>';
        hits.forEach(function (k) { var d = window.NATEIVA_DIRECTORY[k]; h += rowHtml('dir:' + k, d.name, 'is-dir', [d.kind, d.quartier, d.city].filter(Boolean).join(' · ')); });
      }
    }
    if (q && !exact) {
      if (sel.id === 'fuSchool') h += rowHtml('new:', '➕ Nouvelle école / organisation : « ' + query.trim() + ' »', 'is-add');
      else if (addIdx > -1) h += rowHtml('typed:' + addIdx, '➕ Ajouter « ' + query.trim() + ' »', 'is-add');
      else if (sel.querySelector('option[value="__autre__"]')) h += rowHtml('autre:', '✏️ Saisir « ' + query.trim() + ' »', 'is-add');
    }
    if (addIdx > -1) h += rowHtml(addIdx, sel.options[addIdx].textContent.trim(), 'is-add');
    if (!h) h = '<div class="c27-cs-more">Aucun résultat.</div>';
    list.innerHTML = h;
    Array.prototype.forEach.call(list.querySelectorAll('.c27-cs-row'), function (r) {
      r.addEventListener('click', function () { pickComboRow(sel, r.getAttribute('data-i'), (ov.querySelector('.c27-cs-q').value || '').trim()); });
    });
  }
  function setSelect(sel, v) {
    sel.value = v;
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    syncCombo(sel);
  }
  function setInput(id, v) {
    var el = document.getElementById(id);
    if (!el) return;
    el.value = v;
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }
  function pickComboRow(sel, key, typed) {
    window.c27ComboClose();
    if (/^dir:/.test(key) || key === 'new:') {
      var d = /^dir:/.test(key) ? window.NATEIVA_DIRECTORY[Number(key.slice(4))] : { name: typed };
      setSelect(sel, '__other__');
      setTimeout(function () {
        setInput('fuSchoolCustom', d.name);
        var c = document.getElementById('fuCity');
        if (d.city && c) { ensureCityOption(c); if (Array.prototype.some.call(c.options, function (o) { return geoKey(o.value) === geoKey(d.city); })) { c.value = Array.prototype.filter.call(c.options, function (o) { return geoKey(o.value) === geoKey(d.city); })[0].value; c.dispatchEvent(new Event('change', { bubbles: true })); } }
        if (d.quartier) setInput('fuQuartier', geoKey(d.quartier));
        if (d.phone) { var ph = document.getElementById('fuPhone'); if (ph && !ph.value) setInput('fuPhone', d.phone); }
        var wrap = document.getElementById('fuSchoolCustomWrap'); if (wrap) wrap.style.display = '';
      }, 30);
      return;
    }
    if (/^typed:/.test(key)) { window.__c27ComboTyped = typed; setSelect(sel, sel.options[Number(key.slice(6))].value); return; }
    if (key === 'autre:') {
      setSelect(sel, '__autre__');
      var inp = sel.parentNode && sel.parentNode.querySelector('input[type=text],input:not([type])');
      if (inp) { inp.value = typed; inp.dispatchEvent(new Event('input', { bubbles: true })); }
      return;
    }
    var o = sel.options[Number(key)];
    if (o) setSelect(sel, o.value);
  }
  // Texte tapé dans la recherche, repris par les fenêtres d'ajout (une fois).
  function takeTyped() { var t = window.__c27ComboTyped || ''; window.__c27ComboTyped = ''; return t; }

  var COMBO_CSS = ''
    + 'select.c27-combo-src{display:none!important}'
    + '.c27-combo{display:flex;align-items:center;justify-content:space-between;gap:10px;width:100%;min-height:46px;padding:11px 14px;border:1.5px solid #D6D3D1;border-radius:12px;background:#fff;color:#1C1917;font:600 15px/1.3 "DM Sans",sans-serif;text-align:left;cursor:pointer;box-shadow:0 1px 0 rgba(0,0,0,.03)}'
    + '.c27-combo:hover{border-color:#B08D2F}.c27-combo:focus{outline:none;border-color:#B08D2F;box-shadow:0 0 0 3px rgba(176,141,47,.18)}'
    + '.c27-combo.is-empty .c27-cb-txt{color:#A8A29E;font-weight:500}.c27-combo:disabled{opacity:.55}'
    + '.c27-cb-txt{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.c27-cb-ic{font-size:12px;color:#B08D2F;flex:none;letter-spacing:2px}'
    + '.c27-combo-sheet{display:none;position:fixed;inset:0;z-index:100060}'
    + '.c27-cs-back{position:absolute;inset:0;background:rgba(28,25,23,.55);backdrop-filter:blur(2px)}'
    + '.c27-cs-panel{position:absolute;left:50%;bottom:0;transform:translateX(-50%);width:100%;max-width:560px;max-height:85vh;box-sizing:border-box;background:#FFFDF8;border-radius:22px 22px 0 0;border-top:3px solid #B08D2F;box-shadow:0 -18px 50px rgba(0,0,0,.35);padding:14px 14px calc(14px + env(safe-area-inset-bottom))}'
    + '@media(min-width:721px){.c27-cs-panel{bottom:auto;top:12vh;border-radius:20px;border:1.5px solid #B08D2F}}'
    + '.c27-cs-head{display:flex;align-items:center;justify-content:space-between;margin:2px 4px 10px}'
    + '.c27-cs-title{font:800 12px/1 "JetBrains Mono",monospace;letter-spacing:.14em;text-transform:uppercase;color:#7A5F1C}'
    + '.c27-cs-x{border:none;background:#F5F5F4;border-radius:999px;width:34px;height:34px;font-size:15px;cursor:pointer}'
    + '.c27-cs-q{width:100%;box-sizing:border-box;padding:13px 14px;border:1.5px solid #D6D3D1;border-radius:12px;font-size:16px;margin-bottom:8px;background:#fff}'
    + '.c27-cs-q:focus{outline:none;border-color:#B08D2F}'
    + '.c27-cs-list{overflow-y:auto;-webkit-overflow-scrolling:touch;max-height:calc(85vh - 150px);min-height:120px;overscroll-behavior:contain}'
    + '.c27-cs-row{display:block;color:#1C1917;background:#fff;opacity:1;visibility:visible}'
    + '.c27-cs-row{padding:13px 14px;border-radius:12px;font-size:15px;cursor:pointer;border-bottom:1px solid #F5F5F4}'
    + '.c27-cs-row small{display:block;color:#78716C;font-size:12px;margin-top:2px}'
    + '.c27-cs-row:hover,.c27-cs-row:active{background:#F7F1E3}'
    + '.c27-cs-row.is-on{background:#1C1917;color:#F4EBD6;font-weight:700}.c27-cs-row.is-on small{color:#D6C9A8}'
    + '.c27-cs-row.is-ph{color:#A8A29E}.c27-cs-row.is-add{color:#7A5F1C;font-weight:800}.c27-cs-row.is-dir{border-left:3px solid #EAB308}'
    + '.c27-cs-grp{font:800 10.5px/1 "JetBrains Mono",monospace;letter-spacing:.12em;text-transform:uppercase;color:#B08D2F;padding:14px 8px 6px}'
    + '.c27-cs-more{padding:12px;color:#A8A29E;font-size:13px;text-align:center}'
    + 'html.c27-noscroll,html.c27-noscroll body{overflow:hidden}';
  /* ======================= 20. SAISIE RAPIDE : CANAL, TÉLÉPHONE, ACTIONS ===== */
  // 20a. Champs selon le canal choisi en haut du formulaire : seuls les champs
  //      qui concernent ce canal apparaissent.
  var CHANNEL_ONLY = {
    fuCallStart: ['CALL'], fuCallRating: ['CALL'], fuTimesCalled: ['CALL'], fuSecondCall: ['CALL'],
    fuWhatsappDocs: ['CALL', 'WHATSAPP'], fuVisitFlag: ['CALL', 'WHATSAPP', 'SMS'],
    fuCallDuration: ['VISIT', 'PROSPECTION'], fuCost: ['VISIT', 'PROSPECTION', 'LETTER']
  };
  // champs du canal toujours visibles (même en mode simple) quand le canal correspond
  var CHANNEL_FORCE = { fuTimesCalled: 1, fuSecondCall: 1, fuWhatsappDocs: 1, fuCallDuration: 1, fuVisitFlag: 1 };
  var PHONE_REQUIRED = { CALL: 1, WHATSAPP: 1, SMS: 1, VISIT: 1, PROSPECTION: 1 };
  var REMOTE_ONLY_OUTCOMES = ['Aucune réponse/Ligne occupée', 'Numéro injoignable / erreur', 'Pas joignable'];
  function curChannel() { return (document.getElementById('fuType') || {}).value || 'CALL'; }
  function applyChannelLayout() {
    try {
      var t = curChannel(), simple = formModeActive() === 'simple';
      Object.keys(CHANNEL_ONLY).forEach(function (id) {
        var f = fieldOf(id); if (!f) return;
        var on = CHANNEL_ONLY[id].indexOf(t) > -1;
        if (!on) { f.setAttribute('data-c27-ch', 'off'); f.style.display = 'none'; return; }
        f.removeAttribute('data-c27-ch');
        if (f.getAttribute('data-c27-removed') === '1') return;
        f.style.display = (simple && f.getAttribute('data-c27-adv') === '1' && !CHANNEL_FORCE[id]) ? 'none' : '';
      });
      var oc = document.getElementById('fuOutcome');
      if (oc) Array.prototype.forEach.call(oc.options, function (o) {
        var hide = (t === 'VISIT' || t === 'PROSPECTION' || t === 'EMAIL' || t === 'LETTER') && REMOTE_ONLY_OUTCOMES.indexOf(o.value) > -1;
        o.hidden = hide; o.disabled = hide;
        if (hide && o.selected) oc.value = '';
      });
      if (t === 'WHATSAPP') setWa('c27PhoneWa', 'Oui');
      var phf = fieldOf('fuPhone'), lab = phf && phf.querySelector('label');
      if (lab) lab.innerHTML = '📞 Téléphone du contact' + (PHONE_REQUIRED[t] ? ' <span style="color:#B91C1C">*</span>' : '');
      // secteur retiré du formulaire
      var sf = fieldOf('fuSector'); if (sf) { sf.style.display = 'none'; sf.setAttribute('data-c27-removed', '1'); }
    } catch (e) { }
  }

  // 20b. « Temps passé à l'école » : 15 min / 30 min / 1 h + (au lieu de l'horloge).
  var TIME_CHOICES = [['00:15:00', '15 min'], ['00:30:00', '30 min'], ['01:00:00', '1 h +']];
  function ensureTimeChips() {
    var inp = document.getElementById('fuCallDuration');
    if (!inp || document.getElementById('c27TimeChips')) return syncTimeChips();
    var f = fieldOf('fuCallDuration'); if (!f) return;
    var lab = f.querySelector('label'); if (lab) lab.textContent = '⏱ Temps passé à l\'école';
    inp.style.display = 'none';
    var box = document.createElement('div');
    box.id = 'c27TimeChips'; box.className = 'c27-chips';
    box.innerHTML = TIME_CHOICES.map(function (c) { return '<button type="button" data-v="' + c[0] + '" onclick="c27SetTime(\'' + c[0] + '\')">' + c[1] + '</button>'; }).join('');
    inp.parentNode.insertBefore(box, inp.nextSibling);
    syncTimeChips();
  }
  function timeBucket(v) {
    var m = String(v || '').match(/^(\d{1,2}):(\d{2})/); if (!m) return '';
    var mins = Number(m[1]) * 60 + Number(m[2]);
    return mins <= 0 ? '' : mins <= 15 ? '00:15:00' : mins <= 30 ? '00:30:00' : '01:00:00';
  }
  function syncTimeChips() {
    var inp = document.getElementById('fuCallDuration'), box = document.getElementById('c27TimeChips');
    if (!inp || !box) return;
    var b = timeBucket(inp.value);
    Array.prototype.forEach.call(box.querySelectorAll('button'), function (x) { x.classList.toggle('on', x.getAttribute('data-v') === b); });
  }
  window.c27SetTime = function (v) {
    var inp = document.getElementById('fuCallDuration'); if (!inp) return;
    inp.value = timeBucket(inp.value) === v ? '' : v;
    syncTimeChips();
  };

  // 20c. Téléphone obligatoire + « est-il sur WhatsApp ? » ; téléphone du fondateur.
  function waChips(id, label) {
    return '<label>' + label + '</label><div class="c27-chips" id="' + id + 'Box">'
      + '<button type="button" data-v="Oui" onclick="c27SetWa(\'' + id + '\',\'Oui\')">💬 Oui, WhatsApp</button>'
      + '<button type="button" data-v="Non" onclick="c27SetWa(\'' + id + '\',\'Non\')">📵 Non</button></div><input type="hidden" id="' + id + '">';
  }
  function setWa(id, v) {
    var h = document.getElementById(id); if (!h) return;
    h.value = v;
    var box = document.getElementById(id + 'Box');
    if (box) Array.prototype.forEach.call(box.querySelectorAll('button'), function (x) { x.classList.toggle('on', x.getAttribute('data-v') === v); });
  }
  window.c27SetWa = function (id, v) { var h = document.getElementById(id); setWa(id, h && h.value === v ? '' : v); };
  function ensurePhoneBlocks() {
    var phf = fieldOf('fuPhone');
    if (!phf || document.getElementById('c27PhoneWa')) return;
    var ph = document.getElementById('fuPhone'); ph.setAttribute('inputmode', 'tel'); ph.type = 'tel';
    var a = document.createElement('div'); a.className = 'form-field'; a.id = 'c27PhoneWaWrap';
    a.innerHTML = waChips('c27PhoneWa', 'Ce numéro est-il sur WhatsApp ? <span style="color:#B91C1C">*</span>');
    var b = document.createElement('div'); b.className = 'form-field'; b.id = 'c27FounderWrap';
    b.innerHTML = '<label>👑 Téléphone du fondateur / promoteur</label><input type="tel" inputmode="tel" id="c27FounderPhone" placeholder="Si connu : 6XX XX XX XX">'
      + '<div id="c27FounderWaWrap" style="display:none;margin-top:8px">' + waChips('c27FounderWa', 'Le numéro du fondateur est-il sur WhatsApp ? <span style="color:#B91C1C">*</span>') + '</div>';
    phf.parentNode.insertBefore(a, phf.nextSibling);
    a.parentNode.insertBefore(b, a.nextSibling);
    document.getElementById('c27FounderPhone').addEventListener('input', function () {
      document.getElementById('c27FounderWaWrap').style.display = digitsOnly(this.value).length >= 3 ? '' : 'none';
    });
  }
  function lastSchoolMeta(name) {
    var k = schoolKey(name), best = null, bt = -1;
    if (!k) return {};
    fullFups().forEach(function (f) {
      if (schoolKey(f.SchoolName) !== k) return;
      var m = entryMetaOf(f), t = tsMs(f.Timestamp) || 0;
      if ((m.phoneWhatsapp || m.founderPhone) && t > bt) { bt = t; best = m; }
    });
    return best || {};
  }
  function prefillPhoneMeta() {
    try {
      if (window.followupEditMode === 'edit') return;
      var s = (document.getElementById('fuSchool') || {}).value;
      var m = s && s !== '__other__' ? lastSchoolMeta(s) : {};
      setWa('c27PhoneWa', m.phoneWhatsapp || (curChannel() === 'WHATSAPP' ? 'Oui' : ''));
      var fp = document.getElementById('c27FounderPhone');
      if (fp) { fp.value = m.founderPhone || ''; fp.dispatchEvent(new Event('input')); }
      setWa('c27FounderWa', m.founderWhatsapp || '');
    } catch (e) { }
  }
  function extrasMissing() {
    var t = curChannel();
    var ph = digitsOnly((document.getElementById('fuPhone') || {}).value || '');
    if (PHONE_REQUIRED[t] && ph.length < 8) return { msg: '📞 Le numéro de téléphone du contact est obligatoire', el: 'fuPhone' };
    if (ph.length >= 8 && !((document.getElementById('c27PhoneWa') || {}).value)) return { msg: '💬 Précisez si ce numéro est sur WhatsApp (Oui / Non)', el: 'c27PhoneWaWrap' };
    var fp = digitsOnly((document.getElementById('c27FounderPhone') || {}).value || '');
    if (fp.length && fp.length < 8) return { msg: '👑 Numéro du fondateur incomplet', el: 'c27FounderWrap' };
    if (fp.length >= 8 && !((document.getElementById('c27FounderWa') || {}).value)) return { msg: '💬 Précisez si le numéro du fondateur est sur WhatsApp', el: 'c27FounderWrap' };
    return null;
  }
  function applyExtrasMeta(meta, editableExisting) {
    var prev = {};
    try { if (editableExisting) prev = splitFollowupNotes(editableExisting.Notes).meta || {}; } catch (e) { }
    var wa = (document.getElementById('c27PhoneWa') || {}).value || prev.phoneWhatsapp || '';
    var fp = ((document.getElementById('c27FounderPhone') || {}).value || '').trim() || prev.founderPhone || '';
    var fw = (document.getElementById('c27FounderWa') || {}).value || prev.founderWhatsapp || '';
    if (wa) meta.phoneWhatsapp = wa;
    if (fp) { meta.founderPhone = fp; if (fw) meta.founderWhatsapp = fw; }
    var tb = timeBucket((document.getElementById('fuCallDuration') || {}).value);
    if (tb) meta.timeAtSchool = tb === '00:15:00' ? '15' : tb === '00:30:00' ? '30' : '60+';
    var dcx = getDayCx();
    if (dcx && dcx.product && !editableExisting) meta.dayProduct = dcx.product;
    setWa('c27PhoneWa', ''); setWa('c27FounderWa', '');
    var f = document.getElementById('c27FounderPhone'); if (f) { f.value = ''; f.dispatchEvent(new Event('input')); }
    setTimeout(syncTimeChips, 50);
  }

  // 20d. Prochaine action : liste issue de l'analyse des remarques après visite
  //      (thèmes les plus fréquents) + suggestions selon la dernière remarque
  //      de l'école + actions déjà utilisées par l'équipe + ajout manuel.
  var NEXT_ACTIONS = [
    'Envoyer les documents sur WhatsApp',
    'Revenir rencontrer le fondateur / promoteur',
    'Revenir voir le directeur / principal',
    'Rappeler pour confirmer l\'intérêt',
    'Fixer un rendez-vous',
    'Planifier une démo de la plateforme',
    'Présenter les formations enseignants',
    'Présenter le programme Ambassadeur',
    'Comparer avec leur logiciel actuel',
    'Envoyer une proposition de prix adaptée',
    'Déposer un dossier / une lettre physique',
    'Attendre la décision de la fondation / réunion',
    'Relancer à la rentrée / plus tard',
    'Faire signer le contrat',
    'Clôturer — pas intéressé'
  ];
  // mots repérés dans une remarque → action la plus utile ensuite
  var NEXT_RULES = [
    [/fondat|promoteur|proprietaire/, 'Revenir rencontrer le fondateur / promoteur'],
    [/directeur|directrice|principal|proviseur|absent|pas la|n.etait pas|personne n/, 'Revenir voir le directeur / principal'],
    [/whatsapp|document|plaquette|brochure|envoy/, 'Envoyer les documents sur WhatsApp'],
    [/demo|presentation|voir la plateforme/, 'Planifier une démo de la plateforme'],
    [/rdv|rendez/, 'Fixer un rendez-vous'],
    [/formation|enseignant/, 'Présenter les formations enseignants'],
    [/ambassad/, 'Présenter le programme Ambassadeur'],
    [/logiciel|deja un|systeme|application|excel/, 'Comparer avec leur logiciel actuel'],
    [/prix|budget|cher|payer|moyens|abonnement/, 'Envoyer une proposition de prix adaptée'],
    [/reunion|conseil|superieur|convaincre|fondation/, 'Attendre la décision de la fondation / réunion'],
    [/rentree|septembre|plus tard|annee prochaine|ouvrir en/, 'Relancer à la rentrée / plus tard'],
    [/forte chance|signer|pret a/, 'Faire signer le contrat'],
    [/pas interess|refus|non interess/, 'Clôturer — pas intéressé'],
    [/interess|aime/, 'Planifier une démo de la plateforme']
  ];
  var NEXT_CUSTOM_LS = 'nateiva_c27_next_custom';
  function schoolLastRemark(name) {
    var k = schoolKey(name), best = '', bt = -1;
    if (!k) return '';
    fullFups().forEach(function (f) {
      if (schoolKey(f.SchoolName) !== k) return;
      var t = tsMs(f.Timestamp) || 0;
      if (t <= bt) return;
      var m = entryMetaOf(f), txt = '';
      try { txt = splitFollowupNotes(f.Notes).text || ''; } catch (e) { }
      bt = t; best = [m.remark, txt, f.Outcome].filter(Boolean).join(' ');
    });
    return best;
  }
  function nextActionOptions() {
    var out = [], seen = {};
    function add(a) { var k = nrm(a); if (a && !seen[k]) { seen[k] = 1; out.push(a); } }
    var s = (document.getElementById('fuSchool') || {}).value;
    var ctx = nrm([s && s !== '__other__' ? schoolLastRemark(s) : '', (document.getElementById('c27RemarkSel') || {}).value, (document.getElementById('fuNotes') || {}).value, (document.getElementById('fuOutcome') || {}).value].join(' '));
    if (ctx) NEXT_RULES.forEach(function (r) { if (r[0].test(ctx)) add(r[1]); });
    NEXT_ACTIONS.forEach(add);
    // actions déjà saisies par l'équipe (≥ 2 fois) puis les miennes
    var freq = {};
    fullFups().forEach(function (f) { var a = String(f.NextAction || '').trim(); if (a.length > 3 && a.length < 80) freq[a] = (freq[a] || 0) + 1; });
    Object.keys(freq).filter(function (a) { return freq[a] >= 2; }).sort(function (a, b) { return freq[b] - freq[a]; }).slice(0, 12).forEach(add);
    lsGet(NEXT_CUSTOM_LS, []).forEach(add);
    return out;
  }
  function saveCustomNext(v) {
    var l = lsGet(NEXT_CUSTOM_LS, []);
    if (l.indexOf(v) === -1) { l.unshift(v); lsSet(NEXT_CUSTOM_LS, l.slice(0, 30)); }
  }
  function ensureNextActionSelect() {
    var inp = document.getElementById('fuNextAction');
    if (!inp || document.getElementById('c27NextSel')) return;
    var f = fieldOf('fuNextAction'), lab = f && f.querySelector('label'); if (lab) lab.textContent = '➡️ Prochaine action';
    selectFor(inp, 'c27NextSel', nextActionOptions, '— Choisir la prochaine action —', {
      label: '➕ Autre action (saisir)…',
      onAdd: function (done) {
        var typed = takeTyped();
        if (typed) { saveCustomNext(typed); done(typed); return; }
        promptText('➕ Autre prochaine action', 'Ex : Revenir avec le contrat imprimé', function (v) { if (v) saveCustomNext(v); done(v || ''); });
      }
    });
  }
  function promptText(title, ph, cb) {
    modalShell('<h3 style="font-family:Fraunces,serif;font-size:20px;margin:0 0 12px">' + _esc(title) + '</h3>'
      + '<input id="c27PromptIn" placeholder="' + _attr(ph) + '" style="width:100%;box-sizing:border-box;padding:12px;border-radius:10px;border:1px solid #D6D3D1;font-size:15px;margin-bottom:12px">'
      + '<button id="c27PromptOk" style="width:100%;background:#1C1917;color:#F4EBD6;border:none;border-radius:12px;padding:13px;font-weight:800;cursor:pointer">✓ Valider</button>'
      + '<div style="text-align:right;margin-top:10px"><a href="javascript:void(0)" id="c27PromptNo" style="color:#78716C;font-size:12.5px">Annuler</a></div>');
    var i = document.getElementById('c27PromptIn');
    function end(v) { closeModal(); cb(v); }
    document.getElementById('c27PromptOk').onclick = function () { end(String(i.value || '').trim()); };
    document.getElementById('c27PromptNo').onclick = function () { end(''); };
    i.addEventListener('keydown', function (e) { if (e.key === 'Enter') end(String(i.value || '').trim()); });
    setTimeout(function () { try { i.focus(); } catch (e) { } }, 50);
  }

  function enhanceForm2() {
    try {
      if (!document.getElementById('fuNotes')) return;
      var pf = fieldOf('fuProductType');
      if (pf) { var pl = pf.querySelector('label'); if (pl) pl.innerHTML = '🛍 Produit présenté <span style="color:#B91C1C">*</span> <span style="font-weight:500;color:#78716C;text-transform:none">(celui de ma journée — modifiable)</span>'; pf.removeAttribute('data-c27-adv'); pf.style.display = ''; }
      ensureTimeChips();
      ensurePhoneBlocks();
      ensureNextActionSelect();
      var ty = document.getElementById('fuType');
      if (ty && !ty.__c27Ch) { ty.__c27Ch = true; ty.addEventListener('change', applyChannelLayout); }
      var sc = document.getElementById('fuSchool');
      if (sc && !sc.__c27Ph) { sc.__c27Ph = true; sc.addEventListener('change', function () { setTimeout(prefillPhoneMeta, 60); }); }
      var dur = document.getElementById('fuCallDuration');
      if (dur && !dur.__c27Hooked) hookValue(dur, function () { setTimeout(syncTimeChips, 0); });
      applyChannelLayout();
      ensureGpsChip();
    } catch (e) { }
  }

  /* ======================= 21. HORS-LIGNE, GPS SANS INTERNET, INSTALLATION == */
  // 21a. Les saisies faites sans réseau restent sur le téléphone (déjà en
  //      place) ; elles partent dès que le réseau revient, et un badge montre
  //      combien attendent.
  function pendingCount() {
    var n = 0;
    try { n += (window.pendingFollowups || []).length; } catch (e) { }
    n += (_placesPending || []).length;
    return n;
  }
  var _syncBusy = false;
  window.c27SyncNow = function (quiet) {
    if (_syncBusy) return;
    if (navigator.onLine === false) { if (!quiet) _toast('📴 Pas de réseau : vos saisies sont gardées sur le téléphone et partiront toutes seules.'); return; }
    _syncBusy = true;
    var p = (typeof window.flushPendingFollowups === 'function') ? Promise.resolve(window.flushPendingFollowups()) : Promise.resolve();
    p.catch(function () { }).then(function () {
      flushPlaces(); flushDocQueue();
      var before = pendingCount();
      if (typeof window.refreshSyncedState === 'function' && before === 0) return window.refreshSyncedState();
    }).catch(function () { }).then(function () {
      _syncBusy = false; renderSyncPill();
      if (!quiet) _toast(pendingCount() ? '⏳ ' + pendingCount() + ' élément(s) encore en attente' : '✓ Tout est synchronisé');
    });
  };
  function renderSyncPill() {
    try {
      var block = document.querySelector('.meta-block'); if (!block || !window.currentUser) return;
      var pill = document.getElementById('c27SyncPill');
      if (!pill) {
        pill = document.createElement('span'); pill.id = 'c27SyncPill'; pill.className = 'meta-pill';
        pill.style.cssText = 'cursor:pointer;font-weight:800';
        pill.onclick = function () { window.c27SyncNow(false); };
        block.insertBefore(pill, block.firstChild);
      }
      var off = navigator.onLine === false, n = pendingCount();
      pill.style.display = (off || n) ? '' : 'none';
      pill.textContent = off ? '📴 Hors ligne' + (n ? ' · ' + n + ' en attente' : '') : '⏳ ' + n + ' à synchroniser';
      pill.style.background = off ? '#FEF3C7' : '#FFF7ED'; pill.style.color = '#92400E'; pill.style.border = '1px solid #F59E0B';
    } catch (e) { }
  }

  // 21b. GPS sans internet : le GPS du téléphone capte les satellites même
  //      sans données mobiles (seule la 1re position est plus lente, 30 s à
  //      2 min). On « réchauffe » le GPS dès l'ouverture du formulaire / de la
  //      journée, on garde la dernière bonne position sur le téléphone, et un
  //      indicateur montre si la position est prête avant d'enregistrer.
  var LASTFIX_LS = 'nateiva_c27_lastfix', _watchId = null, _watchStop = null;
  function pushFix(pos, why) {
    var c = pos.coords || {};
    var fx = { lat: c.latitude, lng: c.longitude, acc: Math.round(c.accuracy || 0), at: pos.timestamp || Date.now(), mock: c.isMock === true ? 1 : 0, why: why || 'watch' };
    GEO.fixes.push(fx);
    if (GEO.fixes.length > 30) GEO.fixes = GEO.fixes.slice(-30);
    GEO.lastError = '';
    if (fx.acc && fx.acc <= CFG.GPS.poorAcc) lsSet(LASTFIX_LS, fx);
    updateGpsChip();
  }
  function restoreLastFix() {
    var fx = lsGet(LASTFIX_LS, null);
    if (fx && fx.at && Date.now() - fx.at < CFG.GPS.maxFixAgeMs) GEO.fixes.push(fx);
  }
  function gpsWarm(minutes) {
    if (!navigator.geolocation || !navigator.geolocation.watchPosition) return;
    if (_watchStop) clearTimeout(_watchStop);
    _watchStop = setTimeout(gpsCool, (minutes || 10) * 60000);
    if (_watchId != null) return;
    try {
      _watchId = navigator.geolocation.watchPosition(function (p) { pushFix(p, 'watch'); }, function (err) {
        GEO.lastError = err && err.code === 1 ? 'denied' : (err && err.code === 3 ? 'timeout' : 'unavailable');
        updateGpsChip();
      }, { enableHighAccuracy: true, maximumAge: 30000, timeout: 120000 });
    } catch (e) { }
  }
  function gpsCool() {
    try { if (_watchId != null) navigator.geolocation.clearWatch(_watchId); } catch (e) { }
    _watchId = null;
  }
  function ensureGpsChip() {
    var grid = document.querySelector('#followupForm .form-grid');
    if (!grid || document.getElementById('c27GpsChip')) return updateGpsChip();
    var d = document.createElement('div');
    d.id = 'c27GpsChip'; d.className = 'form-field full'; d.style.gridColumn = '1/-1';
    grid.insertBefore(d, grid.firstChild);
    updateGpsChip();
  }
  function updateGpsChip() {
    var d = document.getElementById('c27GpsChip'); if (!d) return;
    var t = curChannel(), fx = bestRecentFix();
    var field = t === 'VISIT' || t === 'PROSPECTION';
    var html, bg, col;
    if (fx) {
      var age = Math.round((Date.now() - fx.at) / 60000);
      html = '📍 <b>Position prête</b> · ±' + fx.acc + ' m' + (age >= 1 ? ' · il y a ' + age + ' min' : '') + (navigator.onLine === false ? ' · fonctionne sans internet' : '');
      bg = '#ECFDF5'; col = '#065F46';
    } else if (GEO.lastError === 'denied') {
      html = '⚠️ <b>Localisation refusée</b> — autorisez-la dans les réglages du téléphone (pèse sur votre score de confiance).'; bg = '#FEF2F2'; col = '#991B1B';
    } else if (!navigator.geolocation) {
      html = '⚠️ Ce téléphone ne donne pas de position.'; bg = '#FEF2F2'; col = '#991B1B';
    } else {
      html = '🛰 <b>Recherche des satellites…</b> pas besoin d\'internet ; restez à l\'extérieur, 30 s à 2 min la première fois.'; bg = '#FFFBEB'; col = '#92400E';
    }
    d.style.display = field || fx ? '' : 'none';
    d.innerHTML = '<div style="background:' + bg + ';color:' + col + ';border-radius:12px;padding:10px 14px;font-size:13px">' + html + '</div>';
  }

  // 21c. Installer l'application sur le téléphone (icône sur l'écran d'accueil).
  var _installEvt = null;
  try {
    window.addEventListener('beforeinstallprompt', function (e) { e.preventDefault(); _installEvt = e; renderInstallBtn(); });
    window.addEventListener('appinstalled', function () { _installEvt = null; lsSet('nateiva_c27_installed', 1); renderInstallBtn(); });
  } catch (e) { }
  function isStandalone() {
    try { return (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) || window.navigator.standalone === true; } catch (e) { return false; }
  }
  function isIOS() { return /iphone|ipad|ipod/i.test(navigator.userAgent || ''); }
  function renderInstallBtn() {
    try {
      var block = document.querySelector('.meta-block'); if (!block || !window.currentUser) return;
      var b = document.getElementById('c27InstallPill');
      var show = !isStandalone() && (_installEvt || isIOS()) && !lsGet('nateiva_c27_installed', 0);
      if (!show) { if (b) b.style.display = 'none'; return; }
      if (!b) {
        b = document.createElement('span'); b.id = 'c27InstallPill'; b.className = 'meta-pill';
        b.style.cssText = 'cursor:pointer;font-weight:800;background:#1C1917;color:#F4EBD6;border:1px solid #B08D2F';
        b.textContent = '📲 Installer';
        b.onclick = window.c27Install;
        block.insertBefore(b, block.firstChild);
      }
      b.style.display = '';
    } catch (e) { }
  }
  window.c27Install = function () {
    if (_installEvt) {
      _installEvt.prompt();
      _installEvt.userChoice.then(function (r) { if (r && r.outcome === 'accepted') lsSet('nateiva_c27_installed', 1); _installEvt = null; renderInstallBtn(); }).catch(function () { });
      return;
    }
    modalShell('<h3 style="font-family:Fraunces,serif;font-size:21px;margin:0 0 10px">📲 Installer NATEIVA</h3>'
      + '<ol style="font-size:14px;line-height:1.9;padding-left:20px;margin:0 0 14px"><li>Touchez <b>Partager</b> <span style="font-size:17px">⬆️</span> en bas de Safari</li><li>Choisissez <b>« Sur l\'écran d\'accueil »</b></li><li>Touchez <b>Ajouter</b></li></ol>'
      + '<div style="font-size:12.5px;color:#78716C;margin-bottom:14px">L\'application s\'ouvrira ensuite en plein écran, même sans réseau.</div>'
      + '<button onclick="c27CloseModal()" style="width:100%;background:#1C1917;color:#F4EBD6;border:none;border-radius:12px;padding:13px;font-weight:800;cursor:pointer">Compris</button>');
  };

  var FORM2_CSS = ''
    + '.c27-chips{display:flex;gap:8px;flex-wrap:wrap}'
    + '.c27-chips button{flex:1;min-width:84px;min-height:46px;border:1.5px solid #D6D3D1;background:#fff;border-radius:12px;padding:10px 12px;font:700 14px/1.2 "DM Sans",sans-serif;color:#1C1917;cursor:pointer}'
    + '.c27-chips button.on{background:#1C1917;color:#F4EBD6;border-color:#1C1917;box-shadow:inset 0 -2px 0 #B08D2F}';
  /* ======================= 22. PIPELINE : VITESSE DANS L'ENTONNOIR ========= */
  // Chaque école avance par étapes ; on date la 1re fois où elle atteint
  // chaque étape, ce qui donne la vitesse (jours entre étapes), la conversion
  // d'une étape à l'autre et les écoles qui stagnent.
  var STAGES = [
    { k: 'contact', label: 'Premier contact', ic: '👋' },
    { k: 'decideur', label: 'Décideur joint', ic: '🎯' },
    { k: 'rdv', label: 'RDV / démo', ic: '📅' },
    { k: 'dossier', label: 'Dossier / proposition', ic: '📄' },
    { k: 'signe', label: 'Signée', ic: '🏆' }
  ];
  var STUCK_DAYS = 14;
  function stageOfEntry(f) {
    var m = entryMetaOf(f), o = String(f.Outcome || ''), na = nrm(f.NextAction || ''), st = String(f.Status || '');
    if (st === 'Converti' || /^Converti/.test(o)) return 4;
    if (/Dossier transmis/.test(o) || m.callWhatsappDocs === 'Oui' || /proposition|prix|contrat/.test(na)) return 3;
    if (/RDV fixé|Démo faite/.test(o) || /rdv|rendez|demo/.test(na)) return 2;
    if (/Fondateur|Décideur joint/.test(String(m.decisionReach || '')) || /personne concernée jointe|^Intéressé/.test(o)) return 1;
    return 0;
  }
  function pipelineData(scopeAll) {
    var me = canonicalPersonName(_me());
    var sc = scopeActive(), y = sc === 'all' ? null : (Number(sc) <= CFG.YEAR - 1 ? (CFG.YEAR - 1) + ' & avant' : sc);
    var bySchool = {};
    fullVisibleFups().forEach(function (f) {
      var t = tsMs(f.Timestamp); if (!t) return;
      if (!inActiveScope(t)) return;
      var k = schoolKey(f.SchoolName); if (!k) return;
      var who = canonicalPersonName(f.Expert);
      if (!scopeAll && who !== me) return;
      var s = bySchool[k] || (bySchool[k] = { name: f.SchoolName, who: who, city: f.City || '', at: [null, null, null, null, null], last: 0, n: 0 });
      s.n++;
      if (t > s.last) { s.last = t; s.who = who; }
      var sg = stageOfEntry(f);
      for (var i = 0; i <= sg; i++) if (s.at[i] == null || t < s.at[i]) s.at[i] = t;
    });
    var list = Object.keys(bySchool).map(function (k) {
      var s = bySchool[k], top = 0;
      s.at.forEach(function (v, i) { if (v != null) top = i; });
      s.stage = top; return s;
    });
    return { list: list, year: y };
  }
  function median(a) { if (!a.length) return null; a = a.slice().sort(function (x, y) { return x - y; }); var m = Math.floor(a.length / 2); return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2; }
  function renderPipelineTab() {
    var admin = (typeof canSeeAllData === 'function') && canSeeAllData(window.currentUser);
    var pd = pipelineData(admin), L = pd.list, now = Date.now();
    var reached = STAGES.map(function (_, i) { return L.filter(function (s) { return s.at[i] != null; }).length; });
    var gaps = STAGES.map(function (_, i) {
      if (!i) return null;
      return median(L.filter(function (s) { return s.at[i] != null && s.at[i - 1] != null; }).map(function (s) { return (s.at[i] - s.at[i - 1]) / 86400000; }));
    });
    var toSign = median(L.filter(function (s) { return s.at[4] != null; }).map(function (s) { return (s.at[4] - s.at[0]) / 86400000; }));
    var moved30 = L.filter(function (s) { return s.at.some(function (v, i) { return i > 0 && v != null && now - v < 30 * 86400000; }); }).length;
    var stuck = L.filter(function (s) { return s.stage < 4 && s.stage > 0 && now - s.last > STUCK_DAYS * 86400000; }).sort(function (a, b) { return b.stage - a.stage || a.last - b.last; });
    var max = Math.max(1, reached[0]);
    var h = '<div class="c27-card"><div class="c27-klabel">' + (admin ? 'Équipe' : 'Mon portefeuille') + (pd.year ? ' · campagne ' + pd.year : ' · toutes années') + '</div><h3>📈 Pipeline — vitesse dans l\'entonnoir</h3>'
      + '<div class="c27-pk">'
      + kpi(reached[0], 'écoles dans le pipeline') + kpi(reached[4], 'signées') + kpi(reached[0] ? Math.round(reached[4] * 100 / reached[0]) + ' %' : '—', 'taux de signature')
      + kpi(toSign != null ? Math.round(toSign) + ' j' : '—', 'du 1er contact à la signature (médiane)') + kpi(moved30, 'ont avancé en 30 jours') + kpi(stuck.length, 'bloquées > ' + STUCK_DAYS + ' j', stuck.length ? '#B91C1C' : '')
      + '</div><div class="c27-funnel">';
    STAGES.forEach(function (st, i) {
      var w = Math.max(6, Math.round(reached[i] * 100 / max));
      var conv = i ? (reached[i - 1] ? Math.round(reached[i] * 100 / reached[i - 1]) : 0) : null;
      h += '<div class="c27-fr"><div class="c27-fl">' + st.ic + ' ' + st.label + '</div><div class="c27-fbar"><span style="width:' + w + '%"></span><b>' + reached[i] + '</b></div>'
        + '<div class="c27-fm">' + (i ? conv + ' % de l\'étape précédente' + (gaps[i] != null ? ' · ' + (gaps[i] < 1 ? '< 1' : Math.round(gaps[i])) + ' j' : '') : 'point de départ') + '</div></div>';
    });
    h += '</div><div class="c27-muted" style="margin-top:8px">Les jours indiqués sont la médiane du temps passé pour franchir chaque étape. Étapes repérées automatiquement : décideur joint (accès décideur / contact établi), RDV ou démo (résultat ou prochaine action), dossier (docs envoyés, dossier transmis, proposition), signée (statut Converti).</div></div>';
    if (admin) {
      var per = {};
      L.forEach(function (s) {
        var p = per[s.who] || (per[s.who] = { who: s.who, n: 0, signed: 0, days: [], moved: 0, stuck: 0 });
        p.n++;
        if (s.at[4] != null) { p.signed++; p.days.push((s.at[4] - s.at[0]) / 86400000); }
        if (s.at.some(function (v, i) { return i > 0 && v != null && now - v < 30 * 86400000; })) p.moved++;
        if (s.stage < 4 && s.stage > 0 && now - s.last > STUCK_DAYS * 86400000) p.stuck++;
      });
      var rows = Object.keys(per).map(function (k) { return per[k]; }).sort(function (a, b) { return b.signed - a.signed || b.moved - a.moved; });
      h += '<div class="c27-card"><h3>🏃 Vitesse par prospecteur</h3><div style="overflow-x:auto"><table class="c27-tbl"><thead><tr><th>Prospecteur</th><th>Écoles</th><th>Signées</th><th>Jours → signature</th><th>Avancées 30 j</th><th>Bloquées</th></tr></thead><tbody>';
      rows.forEach(function (p) {
        var md = median(p.days);
        h += '<tr><td class="c27-school">' + _esc(p.who) + '</td><td>' + p.n + '</td><td><b>' + p.signed + '</b></td><td>' + (md != null ? Math.round(md) + ' j' : '—') + '</td><td>' + p.moved + '</td><td' + (p.stuck ? ' style="color:#B91C1C;font-weight:800"' : '') + '>' + p.stuck + '</td></tr>';
      });
      h += '</tbody></table></div></div>';
    }
    h += '<div class="c27-card"><h3>⏸ À relancer en priorité — bloquées depuis plus de ' + STUCK_DAYS + ' jours</h3>';
    if (!stuck.length) h += '<div class="c27-empty">Aucune école bloquée. 👏</div>';
    else {
      h += '<div style="overflow-x:auto"><table class="c27-tbl"><thead><tr><th>École</th><th>Étape atteinte</th><th>Sans nouvelle</th>' + (admin ? '<th>Prospecteur</th>' : '') + '<th></th></tr></thead><tbody>';
      stuck.slice(0, 40).forEach(function (s) {
        h += '<tr><td class="c27-school">' + _esc(s.name) + '<div class="c27-muted">' + _esc(s.city) + '</div></td><td>' + STAGES[s.stage].ic + ' ' + STAGES[s.stage].label + '</td><td>' + Math.round((now - s.last) / 86400000) + ' j</td>'
          + (admin ? '<td>' + _esc(s.who) + '</td>' : '') + '<td><button class="c27-act" onclick="c27FollowSchool(' + jsArg(s.name) + ')">➡️ Relancer</button></td></tr>';
      });
      h += '</tbody></table></div>';
    }
    return h + '</div>';
  }
  function kpi(v, l, col) { return '<div class="c27-pkc"><b' + (col ? ' style="color:' + col + '"' : '') + '>' + _esc(String(v)) + '</b><span>' + _esc(l) + '</span></div>'; }
  window.c27FollowSchool = function (name) {
    // ouvre le formulaire de suivi sur cette école
    try {
      var btn = document.querySelector('.nav-btn[data-pane="suivi"]'); if (btn) btn.click();
      setTimeout(function () {
        if (typeof activateSuiviPanel === 'function') activateSuiviPanel('add');
        var s = document.getElementById('fuSchool');
        if (s && Array.prototype.some.call(s.options, function (o) { return o.value === name; })) { s.value = name; s.dispatchEvent(new Event('change', { bubbles: true })); }
        var f = document.getElementById('followupForm'); if (f && f.scrollIntoView) f.scrollIntoView({ behavior: 'smooth' });
      }, 350);
    } catch (e) { }
  };
  var PIPE_CSS = ''
    + '.c27-pk{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:10px;margin:8px 0 18px}'
    + '.c27-pkc{background:linear-gradient(160deg,#1C1917,#2B2620);color:#F4EBD6;border-radius:14px;padding:14px;border:1px solid #3F3A33}'
    + '.c27-pkc b{display:block;font:700 26px/1.1 Fraunces,serif;color:#E9D9A8}.c27-pkc span{font-size:11.5px;color:#C9BFA9;line-height:1.35;display:block;margin-top:4px}'
    + '.c27-funnel{display:flex;flex-direction:column;gap:10px}'
    + '.c27-fr{display:grid;grid-template-columns:170px 1fr;gap:4px 12px;align-items:center}'
    + '.c27-fl{font-weight:800;font-size:13.5px}.c27-fm{grid-column:2;font-size:11.5px;color:#78716C}'
    + '.c27-fbar{position:relative;height:30px;background:#F5F5F4;border-radius:999px;overflow:hidden}'
    + '.c27-fbar span{position:absolute;inset:0 auto 0 0;background:linear-gradient(90deg,#B08D2F,#E9D9A8);border-radius:999px}'
    + '.c27-fbar b{position:absolute;right:12px;top:6px;font-size:13px;color:#1C1917}'
    + '@media(max-width:720px){.c27-fr{grid-template-columns:1fr}.c27-fm{grid-column:1}}';

  function injectCss2() {
    if (document.getElementById('c27-style2')) return;
    var st = document.createElement('style'); st.id = 'c27-style2';
    st.textContent = COMBO_CSS + FORM2_CSS + PIPE_CSS;
    document.head.appendChild(st);
  }

  /* ======================= 7. BRANCHEMENTS (HOOKS) ======================== */
  function boot() {
    injectCss();
    injectStripCss();
    injectMobileCss();
    registerServiceWorker();
    injectCss2();
    restoreLastFix();
    try { startComboWatcher(); } catch (eC) { }
    try {
      window.addEventListener('online', function () { renderSyncPill(); updateGpsChip(); setTimeout(function () { window.c27SyncNow(true); }, 1500); });
      window.addEventListener('offline', function () { renderSyncPill(); updateGpsChip(); });
    } catch (eO) { }
    setInterval(function () { renderSyncPill(); renderInstallBtn(); if (pendingCount() && navigator.onLine !== false) window.c27SyncNow(true); }, 60000);
    setTimeout(function () { renderSyncPill(); renderInstallBtn(); }, 2500);
    setInterval(updateGpsChip, 15000);
    ensureGeo(function () { invalidateGeo(); });          // référentiel préchargé (déjà en mémoire du téléphone)
    setTimeout(function () { flushPlaces(); refreshPlaces(); }, 6000);
    setTimeout(flushDocQueue, 5000);
    // 1. Périmètre annuel : filtre global des données + sélecteur d'année.
    installScopeWrappers();
    injectScopePill();
    // Le pill doit survivre aux re-rendus de l'en-tête (login/logout).
    setInterval(injectScopePill, 10000);
    // Enregistrement du pane dans le registre des rendus + état « à rafraîchir ».
    try {
      if (window._paneDirty) window._paneDirty.c27 = true;
      if (typeof window._getPaneRenderers === 'function') {
        var m = window._getPaneRenderers();
        if (m && !m.c27) m.c27 = rC27;
      }
    } catch (e) { }
    // 2. Bandeau « cette année vs N-1 » sur les onglets clés.
    wrapPaneRenderers();
    markAllDirty();
    // 3. Photo terrain obligatoire + raccourci Carte + navigation allégée.
    installPhotoGate();
    injectMapShortcut();
    applyNavSimplification();
    setInterval(function () { injectMapShortcut(); applySimpleForm(); renderDayPill(); maybeAskDayCx(); if (document.getElementById('fuNotes') && !document.getElementById('c27RemarkSel')) ensureGeo(enhanceForm); }, 10000);
    // 5. Journée (ville + quartier) : référentiel chargé, pastille, demande du jour.
    ensureGeo(function () { renderDayPill(); setTimeout(maybeAskDayCx, 1500); });
    // 4. Mise à jour automatique : vérification 5 min + au retour sur l'app.
    setInterval(checkForUpdate, 5 * 60 * 1000);
    document.addEventListener('visibilitychange', function () { if (!document.hidden) checkForUpdate(); });
    setTimeout(checkForUpdate, 20000);
    document.addEventListener('change', function (ev) {
      if (ev.target && ev.target.id === 'fuType') { ensurePhotoField(); updatePhotoUi(); applyChannelLayout(); var tv = ev.target.value; if (tv === 'VISIT' || tv === 'PROSPECTION') gpsWarm(10); updateGpsChip(); }
      if (ev.target && ev.target.id === 'fuSchool') {
        // après le pré-remplissage d'origine : historique + quartier du jour si vide
        setTimeout(function () {
          renderSchoolHistory(); applyDayCxToForm(false); updatePhotoUi();
          var qs = document.getElementById('c27QuartierSel'), qi = document.getElementById('fuQuartier');
          if (qs && qs.__fill && qi) qs.__fill(qi.value);
        }, 80);
      }
    }, true);
    // Capture GPS : au chargement (si connecté), à l'activation du Workspace et du pane 2027.
    if (window.currentUser) geoCapture('boot');
    document.addEventListener('click', function (ev) {
      var btn = ev.target && ev.target.closest ? ev.target.closest('[data-pane]') : null;
      if (!btn) return;
      var pane = btn.dataset ? btn.dataset.pane : '';
      if (pane === 'suivi') { geoCapture('workspace'); markFormOpened(); gpsWarm(10); setTimeout(function () { ensureGeo(enhanceForm); applySimpleForm(); }, 250); }
      if (pane === 'c27') { geoCapture('c27'); setTimeout(rC27, 50); }
      if (pane === 'carte') { geoCapture('carte'); setTimeout(function () { if (typeof window.rCarte === 'function') window.rCarte(); }, 50); }
    }, true);
    // Ouverture du panneau « Nouveau suivi » → horodatage du formulaire.
    var _origActivate = window.activateSuiviPanel;
    if (typeof _origActivate === 'function') {
      window.activateSuiviPanel = function (key, opts) {
        if (key === 'add') { markFormOpened(); setTimeout(function () { ensureGeo(enhanceForm); applySimpleForm(); renderSchoolHistory(); }, 200); }
        return _origActivate(key, opts);
      };
    }
    flushPendingRequests();
  }
  // Points d'entrée internes pour les tests automatisés (sans effet en prod).
  window.__c27Test = { buildMapSchools: buildMapSchools, buildStripHtml: buildStripHtml, scopeActive: scopeActive, osmMatchesOurs: osmMatchesOurs, osmNameTokens: osmNameTokens, osmKindOf: osmKindOf, computeGpsRefusals: computeGpsRefusals, photoRequired: photoRequired, setPhoto: function (p) { _photoState = p; }, renderGpsRefusalReport: renderGpsRefusalReport, ocrMatchSchool: ocrMatchSchool, buildPhotoReviewList: buildPhotoReviewList, renderPhotoReviewQueue: renderPhotoReviewQueue, dayTypeFor: dayTypeFor, applyScheduleLocally: applyScheduleLocally, hasPriorVisitPhoto: hasPriorVisitPhoto, renderPlanningTab: renderPlanningTab, myDayTypeToday: myDayTypeToday, renderTeamTab: renderTeamTab, quartiersOf: quartiersOf, buildEstimates: buildEstimates, kindBucket: kindBucket, computeZones: computeZones, bearingLabel: bearingLabel, entryIsNew: entryIsNew, geoQuartiers: geoQuartiers, geoCity: geoCity, setDayCx: function (c, q) { setDayCx(c, q); }, getDayCx: getDayCx, geofenceCheck: geofenceCheck, schoolHistory: schoolHistory, enhanceForm: enhanceForm, setFix: function (f) { GEO.fixes = [f]; }, REMARKS: REMARKS, ROLES: ROLES, getProfile: getProfile, myPosition: myPosition, positionCardHtml: positionCardHtml, signMissing: signMissing, ensureSignBlock: ensureSignBlock, signedRegister: signedRegister, renderSignedTab: renderSignedTab, renderDocsPanel: renderDocsPanel, geoRegions: geoRegions, geoQuartiers: geoQuartiers, setServerPlaces: setServerPlaces, savePlace: savePlace, renderPlacesTab: renderPlacesTab, effectivePlaces: effectivePlaces, quartierOptions: quartierOptions, cityOptionsForUser: cityOptionsForUser, enhanceAllSelects: enhanceAllSelects, openComboSheet: openComboSheet, renderComboList: renderComboList, applyChannelLayout: applyChannelLayout, extrasMissing: extrasMissing, nextActionOptions: nextActionOptions, renderPipelineTab: renderPipelineTab, pipelineData: pipelineData, stageOfEntry: stageOfEntry, pendingCount: pendingCount, enhanceForm2: enhanceForm2, getDayCx: getDayCx, setDayCx: setDayCx };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
