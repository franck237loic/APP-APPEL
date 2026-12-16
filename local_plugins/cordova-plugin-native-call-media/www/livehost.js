cordova.define("cordova-plugin-native-call-media.LiveHost", function(require, exports, module) { var exec = require('cordova/exec');

function rectOf(el) {
  if (!el) return null;
  var r = el.getBoundingClientRect();
  return { x: r.left, y: r.top, width: r.width, height: r.height };
}

// ---------- 1.7.0 : salle mediasoup ----------
// mediasoup-client (handler Safari12, bundle mediasoup-client-native.js) croit parler a un
// RTCPeerConnection : c'est MsPeerConnection, qui transmet chaque appel a LHMsBridge (natif).
// Les vraies connexions WebRTC sont donc natives : elles continuent en PiP / arriere-plan.
// lhOwner (dans additionalSettings du transport) : 'main' = grille, id invite = son usine.
var msSeq = 0, msPcs = {}, pageCb = null, eventsOn = false;

function msCall(op, args) {
  return new Promise(function (resolve, reject) {
    exec(function (r) { resolve(r || {}); }, function (e) { reject(new Error(String(e || op))); },
         'LiveHost', 'ms', [op, args || {}]);
  });
}

// Un seul canal d'evenements natif : etats des connexions mediasoup ici, le reste a la page
function dispatchEvent(e) {
  if (e && e.type === 'msPc') {
    var pc = msPcs[e.pc];
    if (pc) pc._native(e);
    return;
  }
  if (pageCb) pageCb(e);
}

function listenEvents() {
  if (eventsOn) return;
  eventsOn = true;
  exec(dispatchEvent, null, 'LiveHost', 'events', []);
}

function Emitter() { this._l = {}; }
Emitter.prototype.addEventListener = function (type, fn) { (this._l[type] = this._l[type] || []).push(fn); };
Emitter.prototype.removeEventListener = function (type, fn) {
  this._l[type] = (this._l[type] || []).filter(function (x) { return x !== fn; });
};
Emitter.prototype._emit = function (type) {
  var self = this, ev = Object.assign({ type: type, target: this }, arguments[1] || {});
  (this._l[type] || []).slice().forEach(function (fn) { try { fn.call(self, ev); } catch (e) {} });
  if (typeof this['on' + type] === 'function') { try { this['on' + type](ev); } catch (e) {} }
};

// Piste "native" : local = envoyee par LiveHost (grille ou son de l'invite), sinon recue
function MsTrack(kind, local) {
  Emitter.call(this);
  this.id = 'lh-' + kind + '-' + (++msSeq);
  this.kind = kind;
  this.label = local ? 'livehost' : 'remote';
  this._local = !!local;
  this._enabled = true;
  Object.defineProperty(this, 'enabled', {
    get: function () { return this._enabled; },
    set: function (on) {
      this._enabled = !!on;
      if (!this._local || !window.cordova || !cordova.plugins || !cordova.plugins.liveHost) return;
      if (this.kind === 'video') cordova.plugins.liveHost.setCameraEnabled(this._enabled);
      else cordova.plugins.liveHost.setMicEnabled(this._enabled);
    }
  });
  this.muted = false;
  this.readyState = 'live';
}
MsTrack.prototype = Object.create(Emitter.prototype);
MsTrack.prototype.stop = function () { this.enabled = false; this.readyState = 'ended'; };
MsTrack.prototype.getSettings = function () { return {}; };

function MsStream(tracks) {
  this.id = 'lh-stream-' + (++msSeq);
  this._tracks = (tracks || []).slice();
}
MsStream.prototype.getTracks = function () { return this._tracks.slice(); };
MsStream.prototype.getAudioTracks = function () {
  return this._tracks.filter(function (track) { return track.kind === 'audio'; });
};
MsStream.prototype.getVideoTracks = function () {
  return this._tracks.filter(function (track) { return track.kind === 'video'; });
};
MsStream.prototype.addTrack = function (track) {
  if (track && !this._tracks.includes(track)) this._tracks.push(track);
};
MsStream.prototype.removeTrack = function (track) {
  this._tracks = this._tracks.filter(function (item) { return item !== track; });
};

function MsTransceiver(pc, tid, kind, direction, track) {
  var t = this;
  this._pc = pc;
  this._tid = tid;
  this._dir = direction || 'sendrecv';
  this._enc = {};
  this.mid = null;
  this.currentDirection = null;
  this.stopped = false;
  this._received = false;
  this.sender = {
    track: track || null,
    replaceTrack: function (nt) {
      t.sender.track = nt || null;
      return pc._op('replaceTrack', { tid: tid, track: !!nt });
    },
    getParameters: function () { return { encodings: [Object.assign({}, t._enc)] }; },
    setParameters: function (p) {
      var e = p && p.encodings && p.encodings[0];
      t._enc = Object.assign({}, e || {});
      if (e && typeof e.maxBitrate === 'number') return pc._op('setMaxBitrate', { tid: tid, maxBitrate: e.maxBitrate });
      return Promise.resolve();
    },
    getStats: function () { return Promise.resolve(new Map()); }
  };
  this.receiver = { track: new MsTrack(kind, false), getStats: function () { return Promise.resolve(new Map()); } };
  this.receiver.track._lh = { pc: pc._id, tid: tid };   // msBindVideo : retrouver ce transceiver natif
}
Object.defineProperty(MsTransceiver.prototype, 'direction', {
  get: function () { return this._dir; },
  set: function (d) {
    this._dir = d;
    this._pc._op('setDirection', { tid: this._tid, direction: d }).catch(function () {});
  }
});
MsTransceiver.prototype.stop = function () {
  if (this.stopped) return;
  this.stopped = true;
  this._dir = this.currentDirection = 'stopped';
  this._pc._op('stopTransceiver', { tid: this._tid }).catch(function () {});
};

function MsPeerConnection(config) {
  Emitter.call(this);
  config = config || {};
  this._id = 'mspc' + (++msSeq);
  this._cfg = config;
  this._tx = [];
  this._closed = false;
  this.connectionState = 'new';
  this.iceConnectionState = 'new';
  this.iceGatheringState = 'new';
  this.signalingState = 'stable';
  this.localDescription = null;
  this.remoteDescription = null;
  this.sctp = null;
  msPcs[this._id] = this;
  listenEvents();
  // Toutes les operations attendent la creation et partent dans l'ordre d'appel
  this._ready = msCall('create', { pc: this._id, owner: config.lhOwner || 'main',
                                   iceServers: config.iceServers || [], iceTransportPolicy: config.iceTransportPolicy || 'all' });
  this._ready.catch(function () {});
}
MsPeerConnection.prototype = Object.create(Emitter.prototype);

MsPeerConnection.prototype._op = function (op, args) {
  var id = this._id;
  args = args || {};
  args.pc = id;
  return this._ready.then(function () { return msCall(op, args); });
};

// Etat natif apres une description : signalisation, descriptions, transceivers (mid, sens)
MsPeerConnection.prototype._apply = function (st) {
  var self = this;
  this.signalingState = st.signalingState || this.signalingState;
  this.localDescription = st.local || null;
  this.remoteDescription = st.remote || null;
  (st.transceivers || []).forEach(function (x) {
    var t = self._tx.filter(function (y) { return y._tid === x.tid; })[0];
    if (!t) {                                             // cree par une offre distante (reception)
      t = new MsTransceiver(self, x.tid, x.kind, x.direction, null);
      self._tx.push(t);
    }
    t.mid = x.mid || null;
    t._dir = x.direction;
    t.currentDirection = x.currentDirection || null;
    if (x.stopped) t.stopped = true;
    var receives = !t.stopped && /^(recvonly|sendrecv)$/.test(t.currentDirection || '');
    if (receives && !t._received) {
      t._received = true;
      self._emit('track', {
        track: t.receiver.track,
        receiver: t.receiver,
        transceiver: t,
        streams: []
      });
    } else if (!receives) {
      t._received = false;
    }
  });
};

MsPeerConnection.prototype._native = function (e) {
  if (this._closed) return;
  if (e.iceCandidate) {
    var data = e.iceCandidate;
    var candidate = {
      candidate: data.candidate || '',
      sdpMid: data.sdpMid == null ? null : data.sdpMid,
      sdpMLineIndex: Number(data.sdpMLineIndex)
    };
    candidate.toJSON = function () {
      return {
        candidate: candidate.candidate,
        sdpMid: candidate.sdpMid,
        sdpMLineIndex: candidate.sdpMLineIndex
      };
    };
    this._emit('icecandidate', { candidate: candidate });
  }
  if (e.connectionState) {
    this.connectionState = e.connectionState;
    this.iceConnectionState = { connecting: 'checking', connected: 'connected', disconnected: 'disconnected',
                                failed: 'failed', closed: 'closed' }[e.connectionState] || 'new';
    this._emit('connectionstatechange');
    this._emit('iceconnectionstatechange');
  }
  if (e.iceGatheringState) {
    this.iceGatheringState = e.iceGatheringState;
    this._emit('icegatheringstatechange');
  }
};

MsPeerConnection.prototype.addTransceiver = function (trackOrKind, init) {
  init = init || {};
  var track = typeof trackOrKind === 'string' ? null : trackOrKind;
  var kind = track ? track.kind : trackOrKind;
  var tid = 't' + (++msSeq);
  var t = new MsTransceiver(this, tid, kind, init.direction || 'sendrecv', track);
  var enc = init.sendEncodings && init.sendEncodings[0];
  if (enc) t._enc = Object.assign({}, enc);
  this._tx.push(t);
  var args = { tid: tid, kind: kind, direction: t._dir, track: !!track };
  if (enc && typeof enc.maxBitrate === 'number') args.maxBitrate = enc.maxBitrate;
  this._op('addTransceiver', args).catch(function () {});
  return t;
};
MsPeerConnection.prototype.getTransceivers = function () { return this._tx.slice(); };
MsPeerConnection.prototype.getSenders = function () { return this._tx.map(function (t) { return t.sender; }); };
MsPeerConnection.prototype.getReceivers = function () { return this._tx.map(function (t) { return t.receiver; }); };
MsPeerConnection.prototype.addTrack = function (track) {
  if (!track || (track.kind !== 'audio' && track.kind !== 'video')) {
    throw new TypeError('Piste locale invalide');
  }
  return this.addTransceiver(track, { direction: 'sendrecv' }).sender;
};
MsPeerConnection.prototype.removeTrack = function (sender) {
  var t = this._tx.filter(function (x) { return x.sender === sender; })[0];
  if (!t) return;
  sender.track = null;
  this._op('removeTrack', { tid: t._tid }).catch(function () {});
};
MsPeerConnection.prototype.createOffer = function (o) {
  return this._op('createOffer', { iceRestart: !!(o && o.iceRestart) });
};
MsPeerConnection.prototype.createAnswer = function () { return this._op('createAnswer', {}); };
MsPeerConnection.prototype.setLocalDescription = function (d) {
  var self = this;
  return this._op('setLocal', { type: d.type, sdp: d.sdp || '' }).then(function (st) { self._apply(st); });
};
MsPeerConnection.prototype.setRemoteDescription = function (d) {
  var self = this;
  return this._op('setRemote', { type: d.type, sdp: d.sdp || '' }).then(function (st) {
    self._apply(st);
    if (d.type === 'offer') self._associatePendingLocalTracks();
  });
};

// Le moteur natif n'associe pas, au setRemote(offer), les transceivers crees par
// addTrack avant la description (contrairement a Chrome) : il cree des transceivers
// recvonly neufs, et l'answer n'envoie alors rien. On migre ici chaque piste locale
// pendante (transceiver non associe avec sender.track) vers un transceiver neuf de
// meme nature : setDirection('sendrecv') + replaceTrack, puis on stoppe l'ancien.
MsPeerConnection.prototype._associatePendingLocalTracks = function () {
  var self = this;
  this._tx.slice().forEach(function (t) {
    var kind = t.sender.track && t.sender.track.kind;
    if (t.mid !== null || t.stopped || !kind) return;
    var target = self._tx.filter(function (y) {
      return y !== t && !y.stopped && y.mid !== null && !y.sender.track &&
             y.receiver.track.kind === kind &&
             /^(recvonly|inactive)$/.test(y.direction || '');
    })[0];
    if (!target) return;
    target.sender.track = t.sender.track;
    t.sender.track = null;
    target.direction = 'sendrecv';
    target.sender.replaceTrack(target.sender.track).catch(function (e) {
      console.error('[LHMs] replaceTrack impossible:', String(e && e.message || e));
    });
    t.stop();
    self._tx = self._tx.filter(function (y) { return y !== t; });
  });
};
MsPeerConnection.prototype.addIceCandidate = function (candidate) {
  if (!candidate) return Promise.resolve();
  var value = typeof candidate.toJSON === 'function' ? candidate.toJSON() : candidate;
  return this._op('addIceCandidate', {
    candidate: value.candidate,
    sdpMid: value.sdpMid,
    sdpMLineIndex: value.sdpMLineIndex
  });
};
MsPeerConnection.prototype.getStats = function () { return Promise.resolve(new Map()); };
MsPeerConnection.prototype.getConfiguration = function () { return Object.assign({}, this._cfg); };
MsPeerConnection.prototype.setConfiguration = function (c) { this._cfg = Object.assign({}, c); };
MsPeerConnection.prototype.createDataChannel = function () { throw new Error('DataChannel non pris en charge'); };
MsPeerConnection.prototype.close = function () {
  if (this._closed) return;
  this._closed = true;
  this.connectionState = 'closed';
  this.signalingState = 'closed';
  delete msPcs[this._id];
  this._op('close', {}).catch(function () {});
};

// Noms globaux remplaces dans mediasoup-client-native.js (esbuild --define)
window.LHMsPeerConnection = MsPeerConnection;
window.LHMsStream = MsStream;

module.exports = {
  // 2.11.0 : ce que LiveHost sait faire. MEME forme sur iOS et Android (seules les valeurs changent) :
  //   { version, platform ('ios' | 'android'), pipMode ('player' = la camera seule | 'app' = toute l'app),
  //     pipSupported, autoPip, floating, background (setBackground), encoding (envoi MP4 startEncoding),
  //     multitasking (camera en arriere-plan), sfu (salle mediasoup), guestCall (invite natif),
  //     previewArea ('screen' = apercu / grille sur tout l'ecran | 'webview' = exactement sur la WebView) }
  // Le code de l'app decide d'apres ces valeurs, jamais d'apres le systeme.
  getInfo: function (ok, err) { exec(ok, err, 'LiveHost', 'getInfo', []); },
  // Aperçu caméra natif, plein écran, SOUS la WebView. facing : 'user' | 'environment'
  startPreview: function (facing, ok, err) { exec(ok, err, 'LiveHost', 'startPreview', [facing || 'user']); },
  // Retourne la caméra (possible pendant le live). ok(nouveauFacing)
  flip: function (ok, err) { exec(ok, err, 'LiveHost', 'flip', []); },
  setPreviewHidden: function (hidden) { exec(null, null, 'LiveHost', 'setPreviewHidden', [!!hidden]); },
  // Ouvre le WebSocket. ok() quand connecté.
  //  - metadata (objet) : mode historique -> le plugin envoie metadata puis le flux MP4 fragmenté tout seul
  //    et arrête tout le live à la première coupure.
  //  - metadata null    : mode piloté (1.4.0) -> rien n'est envoyé : la page envoie ses messages
  //    (sendText) puis startEncoding() ; une coupure émet 'closed' {code} sans couper caméra / micro.
  startLive: function (wsUrl, metadata, ok, err) {
    exec(ok, err, 'LiveHost', 'startLive', [wsUrl, metadata ? JSON.stringify(metadata) : '']);
  },
  stopLive: function (ok) { exec(ok, null, 'LiveHost', 'stopLive', []); },
  setMicEnabled: function (on) { exec(null, null, 'LiveHost', 'setMicEnabled', [!!on]); },
  setCameraEnabled: function (on) { exec(null, null, 'LiveHost', 'setCameraEnabled', [!!on]); },
  startPip: function (ok, err) { exec(ok, err, 'LiveHost', 'startPip', []); },

  // ---------- 1.4.0 : live piloté par la page ----------
  // opts : { pip: false } -> aucun PiP streamer, l'aperçu reste toujours SOUS la WebView
  configure: function (opts, ok, err) { exec(ok, err, 'LiveHost', 'configure', [opts || {}]); },
  // Message texte sur le WebSocket du live (string ou objet -> JSON)
  sendText: function (text, ok, err) {
    exec(ok, err, 'LiveHost', 'sendText', [typeof text === 'string' ? text : JSON.stringify(text)]);
  },
  // Lance l'envoi vidéo (nouvel encodeur = nouvel en-tête MP4). A rappeler après chaque reconnect.
  startEncoding: function (ok, err) { exec(ok, err, 'LiveHost', 'startEncoding', []); },
  // 2.0.0 : le serveur fabrique la grille (melangeur serveur) -> plus d'encodage ni d'envoi ; startEncoding() pour reprendre
  stopEncoding: function (ok, err) { exec(ok, err, 'LiveHost', 'stopEncoding', []); },
  // Rouvre le WebSocket (même URL si wsUrl vide) sans couper caméra / micro. ok() quand connecté
  reconnect: function (wsUrl, ok, err) { exec(ok, err, 'LiveHost', 'reconnect', [wsUrl || '']); },
  // Arrête le live + la caméra et retire l'aperçu natif (sortie de la page live)
  stopPreview: function (ok, err) { exec(ok, err, 'LiveHost', 'stopPreview', []); },

  // ---------- 1.4.2 : mini-lecteur interne ----------
  // floating = true : la caméra passe AU-DESSUS de la WebView, à la place de el (coins arrondis radius),
  // sans capter les touchers ; false : retour plein écran SOUS la WebView. Position : setFrame(el).
  setFloating: function (floating, el, radius, ok, err) {
    exec(ok, err, 'LiveHost', 'setFloating', [!!floating, rectOf(el), radius || 0]);
  },
  setFrame: function (el) { exec(null, null, 'LiveHost', 'setFrame', [rectOf(el)]); },

  // ---------- 1.5.0 : effets ----------
  // params : null = aucun effet ; { matrix: [9], bias: [3], scale, offset, blur: pxCss } -> appliqué à
  // l'aperçu, au flux envoyé et à la PiP (v = borne(matrix x rgb + bias) x scale + offset, flou d'abord)
  setEffect: function (params, ok, err) { exec(ok, err, 'LiveHost', 'setEffect', [params || null]); },
  // DeepAR : { key: cle de licence DeepAR, effect: nom du fichier .deepar sans extension } ;
  // effect null ou '' = effet retire et DeepAR libere. Meme image a l'apercu, au live et a la PiP.
  deepar: function (params, ok, err) { exec(ok, err, 'LiveHost', 'deepar', [params || {}]); },
  // facebetter({ appId, appKey, smooth, white, rosy, reshape:{}, makeup:{}, filter, sticker }) ; null : arret
  facebetter: function (params, ok, err) { exec(ok, err, 'LiveHost', 'facebetter', [params || null]); },
  // face3d({ model: nom du fichier www/face3d/<model>.glb sans extension }) ; model vide ou null : arret.
  // Accessoire 3D maison (export Blender fm_face3d.py), suivi natif du visage, sans DeepAR ni FaceBetter
  face3d: function (params, ok, err) { exec(ok, err, 'LiveHost', 'face3d', [params || null]); },

  // ---------- 1.5.1 : fond ----------
  // dataUrl (image) : la personne est détourée (Vision, iOS 15+) et posée sur ce fond, avant l'effet ;
  // null = retrait. err('BACKGROUND_UNAVAILABLE ...') si l'iOS ne le permet pas
  setBackground: function (dataUrl, ok, err) { exec(ok, err, 'LiveHost', 'setBackground', [dataUrl || null]); },

  // ---------- 1.5.4 : caméra coupée ----------
  // dataUrl (image 480x854 : fond noir + photo de profil, faite par la page) : envoyée au flux, à la PiP
  // et au remplissage à la place du noir quand setCameraEnabled(false) ; null = retour au noir
  setCameraOffImage: function (dataUrl, ok, err) { exec(ok, err, 'LiveHost', 'setCameraOffImage', [dataUrl || null]); },

  // 2.4.0 : musique lue par le plugin et mélangée au micro. action : 'set' {url,start,end,volume} | 'volume' {volume} | 'pause' | 'resume' | 'clear'
  music: function (action, args, ok, err) { exec(ok, err, 'LiveHost', 'music', [action, args || {}]); },
  // 2.7.0 : son court (FMShortSongs) joue UNE fois, mixe au micro par-dessus la musique (baissee pendant le son)
  shortSong: function (url, opts, ok, err) { exec(ok, err, 'LiveHost', 'shortSong', [url, opts || {}]); },
  stopShortSong: function (ok, err) { exec(ok, err, 'LiveHost', 'stopShortSong', []); },
  // 2.8.0 : fond du live (FMBackground-Images) derriere les cases de la grille native ; '' = degrade d'origine
  setGridBackground: function (url, ok, err) { exec(ok, err, 'LiveHost', 'setGridBackground', [url || '']); },

  // ---------- 1.6.0 : invités ----------
  // Appel direct (WebRTC natif) avec chaque invité : la grille (mêmes cases qu'Android) et le son
  // mélangé partent au live, à la PiP et aux invités. La page relaie seulement les messages :
  // guestAdd -> ok() : envoyer costream_accept ; offre / candidats de l'invité -> guestSignal ;
  // événement rtcSignal(id, data JSON) -> à renvoyer à l'invité ; rtcState(id, message) = état de l'appel
  guestAdd: function (id, name, iceServers, ok, err) { exec(ok, err, 'LiveHost', 'guestAdd', [String(id), name || '', iceServers || []]); },
  guestSignal: function (id, data) { exec(null, null, 'LiveHost', 'guestSignal', [String(id), data || {}]); },
  guestRemove: function (id) { exec(null, null, 'LiveHost', 'guestRemove', [String(id)]); },
  guestSetCam: function (id, on) { exec(null, null, 'LiveHost', 'guestSetCam', [String(id), !!on]); },
  guestSetMic: function (id, on) { exec(null, null, 'LiveHost', 'guestSetMic', [String(id), !!on]); },

  // ---------- 1.7.0 : salle mediasoup ----------
  // guestAdd reste necessaire (case + carte son de l'invite) ; ses connexions sont ensuite creees par
  // mediasoup-client avec additionalSettings: { lhOwner: id } (son usine) ou 'main' (la grille).
  // msTrack(kind) : piste a donner a transport.produce() ('video' sur 'main' = grille,
  // 'audio' sur un invite = tout le monde sauf lui)
  msAvailable: true,
  msTrack: function (kind) { return new MsTrack(kind === 'audio' ? 'audio' : 'video', true); },
  // Diagnostic : flux RTP des connexions d'un owner -> Promise({ inbound: [{type, kind, packetsReceived, framesDecoded, codec...}] })
  msStats: function (owner) { return msCall('stats', { owner: String(owner || 'main') }); },

  // 1.9.0 : invité iOS natif. callStart() apres startPreview ; callRoom(liste [{id,name,cam,mic}], monId) ;
  // msBindVideo(piste recue d'un consumer, peerId) -> sa case dans la grille native
  callAvailable: true,
  // callStart(opts?, ok, err) : opts { audioOnly: true } = micro seul (appel audio,
  // sans camera). Sans opts, comportement historique (micro + camera).
  callStart: function (opts, ok, err) {
    if (typeof opts === 'function') { err = ok; ok = opts; opts = null; }
    exec(ok, err, 'LiveHost', 'callStart', [opts || {}]);
  },
  callStop: function (ok, err) { exec(ok, err, 'LiveHost', 'callStop', []); },
  // 2.3.0 : chaque element de list peut porter rect: [x, y, w, h] (px 480x854) = sa case (disposition choisie)
  callRoom: function (list, me) { exec(null, null, 'LiveHost', 'callRoom', [list || [], String(me || '')]); },
  // 2.3.0 : grille du STREAMER = cases calculees par la page (memes que le serveur) : tiles [{ id, name, rect }]
  // dans l'ordre (0 = streamer) ; forced = places fixes (grille meme sans invite) ; [] = disposition historique
  gridAvailable: true,
  setGrid: function (tiles, forced, ok, err) { exec(ok, err, 'LiveHost', 'setGrid', [tiles || [], !!forced]); },
  msBindVideo: function (track, peer) {
    if (!track || !track._lh) return Promise.reject(new Error('piste non native'));
    return msCall('bindVideo', { pc: track._lh.pc, tid: track._lh.tid, peer: String(peer) });
  },

  // Événements : connected | streaming | message(data) | closed(message, code) | error | interrupted |
  //              interruptionEnded | firstFrame | previewDiag | step | pipPossible | pipStarted | pipStopped | pipError |
  //              rtcSignal(id, data) | rtcState(id, message)
  onEvent: function (cb) { pageCb = cb; listenEvents(); }
};

});
