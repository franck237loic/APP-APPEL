// ============================================================
// MEETING SFU \u2014 adaptateur LiveKit pour les r\u00E9unions > 6
// participants (au-del\u00E0 du mesh WebRTC).
// ============================================================
//
// R\u00D4LE DE CE FICHIER
// ------------------
// En mode mesh (\u2264 6 participants), chaque t\u00E9l\u00E9phone envoie sa vid\u00E9o
// directement aux autres (P2P). Au-del\u00E0, \u00E7a sature : c'est le SFU
// (Selective Forwarding Unit) qui prend le relais. Un SFU est un
// serveur central : chaque participant n'envoie son flux QU'\u00C0 LUI,
// et c'est lui qui redistribue chaque flux \u00E0 tous les autres.
// Le SFU utilis\u00E9 est LiveKit (auto-h\u00E9berg\u00E9 ou cloud).
//
// CE FICHIER EST UN ADAPTATEUR VOLONTAIREMENT ISOL\u00C9
// -------------------------------------------------
// - Il ne touche \u00E0 AUCUNE autre partie de l'app : ni WebSocket de
//   signalisation, ni boutons, ni CSS.
// - L'app l'appelle seulement \u00E0 2 moments :
//     \u2022 MeetingSfu.join(...)  \u2192 entrer en mode SFU ;
//     \u2022 MeetingSfu.leave()    \u2192 quitter / nettoyer.
// - En cas d'\u00E9chec SFU, Meetings.js replie automatiquement sur le mesh.
//
// LES 3 DONN\u00C9ES N\u00C9CESSAIRES POUR SE CONNECTER
// -------------------------------------------
// Elles arrivent toutes du serveur Render (jamais en dur ici) :
//     \u2022 url      \u2192 ws(s)://serveur-livekit:port
//     \u2022 roomName \u2192 le salon r\u00E9serv\u00E9 \u00E0 CETTE r\u00E9union (meeting_<id>)
//     \u2022 token    \u2192 JWT sign\u00E9 par le serveur (identit\u00E9 + droits d'acc\u00E8s)
// Le secret qui signe les tokens ne quitte JAMAIS le serveur :
// s'il \u00E9tait dans l'app, n'importe qui pourrait fabriquer des tokens
// et entrer dans toutes les r\u00E9unions.

(function () {
  "use strict";

  // ------------------------------------------------------------
  // \u00C9TAT INTERNE (priv\u00E9 \u2014 inaccessible depuis l'ext\u00E9rieur du fichier)
  // ------------------------------------------------------------
  const state = {
    room: null,          // L'objet Room du SDK LiveKit (la connexion au SFU)
    connected: false,    // true = connect\u00E9 au SFU et flux publi\u00E9s
    joining: false,      // true = connexion en cours (anti double-join)
    isVideo: false,      // R\u00E9union vid\u00E9o ou audio seulement ?
    gridEl: null,        // L'\u00E9l\u00E9ment DOM #meeting-video-grid (la grille)
    tiles: new Map(),    // Annuaire : identit\u00E9 participant \u2192 tuile DOM
    selfTile: null,      // Ma propre tuile (vid\u00E9o locale, muette)
    pollTimer: null,     // Timer du sondage micro/cam\u00E9ra (400 ms)
    lastMicEnabled: null, // Dernier \u00E9tat connu du micro (pour d\u00E9tecter les changements)
    lastCamEnabled: null, // Dernier \u00E9tat connu de la cam\u00E9ra
    onFailure: null,     // Callback d'\u00E9chec fournie par Meetings.js (repli mesh)
    localStream: null,   // Le flux local de l'app, r\u00E9utilis\u00E9 (jamais dupliqu\u00E9)
  };

  // ------------------------------------------------------------
  // lib() \u2014 r\u00E9cup\u00E8re le SDK LiveKit
  // ------------------------------------------------------------
  // Le SDK est charg\u00E9 dans index.html depuis la copie locale js/vendor/
  // (version fig\u00E9e 2.13.3, avec repli CDN). Il expose la variable globale window.LivekitClient.
  // Cette fonction v\u00E9rifie simplement qu'il est bien l\u00E0 avant usage \u2014
  // si la copie locale et le CDN ont tous deux \u00E9chou\u00E9, on renvoie null
  // et l'appelant d\u00E9clenchera le repli mesh.
  function lib() {
    const client = window.LivekitClient;
    if (!client) console.warn("[SFU] livekit-client non charg\u00E9 (window.LivekitClient absent)");
    return client;
  }

  // ------------------------------------------------------------
  // toast(message) \u2014 affiche un message \u00E0 l'utilisateur
  // ------------------------------------------------------------
  // Utilise la fonction de toast de l'app si disponible (CallManager) ;
  // sinon, se contente de logger dans la console (mode d\u00E9grad\u00E9).
  function toast(message) {
    if (window.callManager?.showCallToast) window.callManager.showCallToast(message);
    else console.log("[SFU]", message);
  }

  // ------------------------------------------------------------
  // setQualityBadge(wrap, level) - badge qualite reseau sur une tuile
  // ------------------------------------------------------------
  // LiveKit remonte la qualite de connexion de chaque participant
  // (excellent / good / decent / poor / lost). On la traduit en 3 niveaux
  // affichables et on dessine le MEME badge que le mode mesh (classes
  // .net-quality-badge partagees dans meeting.css).
  function setQualityBadge(wrap, level) {
    if (!wrap) return;
    let badge = wrap.querySelector(".net-quality-badge");
    if (!badge) {
      badge = document.createElement("span");
      badge.className = "net-quality-badge";
      badge.innerHTML = "<i></i><i></i><i></i>";
      wrap.appendChild(badge);
    }
    badge.dataset.level = level;
    const label = level === "good" ? "bonne" : level === "fair" ? "moyenne" : "faible";
    badge.title = `Qualit\u00E9 r\u00E9seau ${label}`;
  }

  // ------------------------------------------------------------
  // getGrid() \u2014 retrouve la grille vid\u00E9o des r\u00E9unions
  // ------------------------------------------------------------
  // Renvoie l'\u00E9l\u00E9ment #meeting-video-grid (la grille o\u00F9 s'affichent
  // les tuiles). Mise en cache : le DOM n'est cherch\u00E9 qu'une fois.
  function getGrid() {
    if (!state.gridEl) state.gridEl = document.getElementById("meeting-video-grid");
    return state.gridEl;
  }

  // ------------------------------------------------------------
  // buildTile(identity, displayName, isSelf) \u2014 cr\u00E9e une tuile vid\u00E9o
  // ------------------------------------------------------------
  // Construit le bloc DOM d'un participant, AVEC LE M\u00CAME LOOK que le
  // mesh (classes communes video-tile / group-video / group-avatar...),
  // pour que le CSS existant s'applique sans changement :
  //   - <video>          \u2192 le flux (muted si c'est moi : jamais d'\u00E9cho)
  //   - avatar + initiale \u2192 affich\u00E9 tant qu'il n'y a pas de vid\u00E9o
  //   - badge micro coup\u00E9 \u2192 affich\u00E9 selon l'\u00E9tat du micro distant
  //   - nom du participant
  // Ajoute la tuile \u00E0 la grille et la renvoie. Renvoie null si la
  // grille n'existe pas (ex: \u00E9cran de r\u00E9union d\u00E9j\u00E0 ferm\u00E9).
  function buildTile(identity, displayName, isSelf) {
    const grid = getGrid();
    if (!grid) return null;
    const wrap = document.createElement("div");
    wrap.className = "video-tile sfu-tile" + (isSelf ? " self" : "");
    wrap.dataset.sfuIdentity = identity; // rep\u00E8re pour retrouver la tuile
    wrap.innerHTML = `
      <video class="group-video" autoplay playsinline muted></video>
      <div class="group-avatar"><span class="group-initial"></span></div>
      <i class="fa-solid fa-microphone-slash group-badge-mute" style="display:none"></i>
      <div class="group-tile-info video-tile-info">
        <span class="group-tile-name user-name"></span>
      </div>`;
    wrap.querySelector(".group-tile-name").textContent = displayName;
    wrap.querySelector(".group-initial").textContent = (displayName || "?").substring(0, 1).toUpperCase();
    const video = wrap.querySelector("video");
    video.muted = isSelf; // jamais d'\u00E9cho local
    wrap.style.setProperty("position", "relative", "important");
    grid.appendChild(wrap);
    return wrap;
  }

  // ------------------------------------------------------------
  // tileFor(identity, displayName, isSelf) \u2014 retrouve OU cr\u00E9e la tuile
  // ------------------------------------------------------------
  // Renvoie la tuile existante du participant `identity`, ou en cr\u00E9e
  // une (via buildTile) et l'enregistre dans la Map `state.tiles`.
  // La Map sert d'annuaire : une seule tuile par participant, jamais
  // de doublon m\u00EAme si plusieurs pistes arrivent en m\u00EAme temps.
  function tileFor(identity, displayName, isSelf) {
    if (state.tiles.has(identity)) return state.tiles.get(identity);
    const wrap = buildTile(identity, displayName, isSelf);
    if (!wrap) return null;
    const entry = {
      wrap: wrap,
      video: wrap.querySelector("video"),
      avatar: wrap.querySelector(".group-avatar"),
    };
    state.tiles.set(identity, entry);
    return entry;
  }

  // ------------------------------------------------------------
  // removeTile(identity) \u2014 supprime la tuile d'un participant parti
  // ------------------------------------------------------------
  // D\u00E9tache le flux de la <video> (sinon la piste reste vivante en
  // m\u00E9moire), retire le bloc DOM de la grille et supprime l'entr\u00E9e
  // de l'annuaire. Appel\u00E9 quand un participant quitte la r\u00E9union.
  function removeTile(identity) {
    const entry = state.tiles.get(identity);
    if (!entry) return;
    if (entry.video) entry.video.srcObject = null;
    entry.wrap.remove();
    state.tiles.delete(identity);
  }

  // ------------------------------------------------------------
  // clearGrid() \u2014 vide compl\u00E8tement la grille
  // ------------------------------------------------------------
  // Supprime TOUTES les tuiles (d\u00E9part de r\u00E9union, \u00E9chec SFU,
  // bascule mesh\u2192SFU...). D\u00E9tache chaque flux avant de retirer le DOM.
  function clearGrid() {
    state.tiles.forEach((entry) => {
      if (entry.video) entry.video.srcObject = null;
      entry.wrap.remove();
    });
    state.tiles.clear();
    state.selfTile = null;
  }

  // ------------------------------------------------------------
  // publishLocal(client, room) \u2014 publie mon flux vers le SFU
  // ------------------------------------------------------------
  // POINT CL\u00C9 : on R\u00C9UTILISE le flux d\u00E9j\u00E0 acquis par l'app (celui de
  // l'aper\u00E7u ou de la salle d'attente, pass\u00E9 via options.localStream).
  // \u2192 Pas de nouvelle permission, pas de 2e cam\u00E9ra ouverte, et les
  //   boutons Micro/Cam\u00E9ra EXISTANTS de l'app continuent de piloter
  //   ce m\u00EAme flux (voir startPolling).
  // S'il n'existe pas encore (cas improbable), on l'acquiert en secours.
  // Puis on publie au SFU :
  //   - la piste audio (source Microphone, dtx=true = suspend l'envoi
  //     quand personne ne parle \u2192 \u00E9conomie de bande passante) ;
  //   - la piste vid\u00E9o (source Camera) si la r\u00E9union est en vid\u00E9o.
  async function publishLocal(client, room) {
    const lp = room.localParticipant;
    // R\u00E9utilise le flux d\u00E9j\u00E0 acquis (aper\u00E7u / salle d'attente / mesh) :
    // les boutons micro/vid\u00E9o EXISTANTS restent les m\u00EAmes.
    let stream = state.localStream;
    if (!stream) {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: state.isVideo });
      state.localStream = stream;
    }
    const audioTrack = stream.getAudioTracks()[0];
    if (audioTrack) await lp.publishTrack(audioTrack, { source: client.Track.Source.Microphone, dtx: true });
    if (state.isVideo) {
      const videoTrack = stream.getVideoTracks()[0];
      if (videoTrack) await lp.publishTrack(videoTrack, { source: client.Track.Source.Camera });
    }
  }

  // ------------------------------------------------------------
  // renderSelf(client, room) \u2014 affiche ma propre tuile
  // ------------------------------------------------------------
  // Cr\u00E9e ma tuile (isSelf=true \u2192 vid\u00E9o muette pour \u00E9viter l'\u00E9cho) et
  // y attache ma piste cam\u00E9ra locale si elle est publi\u00E9e et active.
  // S'appelle juste apr\u00E8s la connexion, AVANT de recevoir les autres.
  function renderSelf(client, room) {
    const entry = tileFor(room.localParticipant.identity || "self", room.localParticipant.name || "Vous", true);
    if (!entry) return;
    state.selfTile = entry;
    const pub = room.localParticipant.getTrackPublication(client.Track.Source.Camera);
    if (pub?.track && !pub.isMuted) {
      try { pub.track.attach(entry.video); } catch (e) { /* ignore */ }
    }
  }

  // ------------------------------------------------------------
  // wireRoomEvents(client, room) \u2014 branche les \u00E9v\u00E9nements du SFU
  // ------------------------------------------------------------
  // C'est le c\u0153ur r\u00E9actif : le SDK pr\u00E9vient \u00E0 chaque changement dans
  // la salle, et on met l'UI \u00E0 jour. \u00C9quivalent exact des
  // room.on(...) de la page de test, mais avec tuiles + \u00E9tats.
  function wireRoomEvents(client, room) {
    // Une piste distante (vid\u00E9o ou audio) vient d'arriver \u2192 l'attacher
    // \u00E0 la tuile du participant. Une vid\u00E9o valide masque l'avatar.
    room.on(client.RoomEvent.TrackSubscribed, (track, _pub, participant) => {
      const entry = tileFor(participant.identity, participant.name || participant.identity, false);
      if (!entry) return;
      try { track.attach(entry.video); } catch (e) { /* ignore */ }
      if (track.kind === "video") entry.avatar.style.display = "none";
    });
    // Une piste distante s'en va (participant a coup\u00E9 sa cam\u00E9ra ou quitte)
    // \u2192 d\u00E9tacher, vider la <video>, r\u00E9afficher l'avatar.
    room.on(client.RoomEvent.TrackUnsubscribed, (track, _pub, participant) => {
      const entry = state.tiles.get(participant.identity);
      if (!entry) return;
      try { track.detach(entry.video); } catch (e) { /* ignore */ }
      if (track.kind === "video" && entry.video) {
        entry.video.srcObject = null;
        entry.avatar.style.display = "";
      }
    });
    // Un participant quitte la salle \u2192 sa tuile dispara\u00EEt.
    room.on(client.RoomEvent.ParticipantDisconnected, (participant) => removeTile(participant.identity));
    // Le SFU indique qui parle (niveaux audio analys\u00E9s c\u00F4t\u00E9 serveur) \u2192
    // bordure \u00AB en train de parler \u00BB sur les tuiles concern\u00E9es.
    room.on(client.RoomEvent.ActiveSpeakersChanged, (speakers) => {
      const speakingIds = new Set(speakers.map((s) => s.identity));
      state.tiles.forEach((entry, identity) => {
        entry.wrap.classList.toggle("is-speaking", speakingIds.has(identity));
      });
    });
    // Qualit\u00E9 de connexion calcul\u00E9e par le SFU pour chaque participant
    // (et pour moi-m\u00EAme) \u2192 badge vert/orange/rouge sur la tuile.
    room.on(client.RoomEvent.ConnectionQualityChanged, (quality, participant) => {
      if (quality === "unknown") return;
      const level = (quality === "excellent" || quality === "good") ? "good"
        : quality === "decent" ? "fair" : "poor";
      const isSelf = participant === room.localParticipant;
      const entry = isSelf ? state.selfTile : state.tiles.get(participant.identity);
      if (!entry) return;
      setQualityBadge(entry.wrap, level);
    });
    // D\u00E9connexion du SFU (coupure r\u00E9seau, serveur down, kick...) \u2192
    // nettoyer l'\u00E9tat. NB : pas de repli automatique ICI ; le repli
    // mesh est g\u00E9r\u00E9 par Meetings.js / le serveur.
    room.on(client.RoomEvent.Disconnected, (reason) => {
      console.log("[SFU] D\u00E9connect\u00E9 de LiveKit :", reason || "");
      state.connected = false;
      stopPolling();
      clearGrid();
    });
  }

  // ------------------------------------------------------------
  // startPolling(client, room) \u2014 synchronise les boutons avec le SFU
  // ------------------------------------------------------------
  // ASTUCE D'INT\u00C9GRATION : l'app ne parle pas directement au SFU quand
  // tu appuies sur Micro/Cam\u00E9ra. Tes boutons existants coupent/activent
  // les pistes du flux LOCAL (track.enabled). Ce sondage (toutes les
  // 400 ms) compare l'\u00E9tat local au dernier \u00E9tat connu et, s'il a
  // chang\u00E9, applique mute()/unmute() sur la publication SFU.
  // \u2192 Toute l'interface existante fonctionne sans \u00EAtre modifi\u00E9e.
  function startPolling(client, room) {
    stopPolling();
    state.lastMicEnabled = null;
    state.lastCamEnabled = null;
    state.pollTimer = setInterval(() => {
      if (!state.connected || !state.room) { stopPolling(); return; }
      const lp = state.room.localParticipant;
      const micPub = lp.getTrackPublication(client.Track.Source.Microphone);
      const camPub = lp.getTrackPublication(client.Track.Source.Camera);
      const localMic = state.localStream?.getAudioTracks()[0];
      const localCam = state.localStream?.getVideoTracks()[0];
      if (micPub?.track && localMic && localMic.enabled !== state.lastMicEnabled) {
        state.lastMicEnabled = localMic.enabled;
        if (localMic.enabled) micPub.track.unmute(); else micPub.track.mute();
        console.log("[SFU] Micro", localMic.enabled ? "activ\u00E9" : "coup\u00E9", "\u2192 SFU");
      }
      if (camPub?.track && state.isVideo && localCam && localCam.enabled !== state.lastCamEnabled) {
        state.lastCamEnabled = localCam.enabled;
        if (localCam.enabled) camPub.track.unmute(); else camPub.track.mute();
        console.log("[SFU] Cam\u00E9ra", localCam.enabled ? "activ\u00E9e" : "d\u00E9sactiv\u00E9e", "\u2192 SFU");
      }
    }, 400);
  }

  // ------------------------------------------------------------
  // stopPolling() \u2014 arr\u00EAte le sondage micro/cam\u00E9ra
  // ------------------------------------------------------------
  // Appel\u00E9 \u00E0 la d\u00E9connexion et au leave pour ne laisser AUCUN timer
  // tourner en arri\u00E8re-plan (\u00E9conomie de batterie).
  function stopPolling() {
    if (state.pollTimer) { clearInterval(state.pollTimer); state.pollTimer = null; }
  }

  // ============================================================
  // API PUBLIQUE \u2014 les 3 seules portes d'entr\u00E9e (window.MeetingSfu)
  // ============================================================

  // ------------------------------------------------------------
  // join(info, options) \u2014 entre en mode SFU
  // ------------------------------------------------------------
  // info    = { url, roomName, token } \u2014 envoy\u00E9s par le serveur Render
  //           dans meeting-joined (champ sfu) ou meeting-sfu-switch.
  // options = { localStream, isVideo, onFailure } \u2014 le flux local \u00E0
  //           r\u00E9utiliser, le type de r\u00E9union, et le callback d'\u00E9chec
  //           (Meetings.js s'en sert pour replier sur le mesh).
  // Renvoie true si connect\u00E9, false en cas d'\u00E9chec.
  // D\u00C9ROUL\u00C9 :
  //   1. SDK absent \u2192 \u00E9chec imm\u00E9diat (repli mesh) ;
  //   2. d\u00E9j\u00E0 connect\u00E9 / en cours \u2192 ignore (anti double-join) ;
  //   3. pr\u00E9pare l'\u00E9tat + vide la grille (au cas o\u00F9) ;
  //   4. cr\u00E9e la Room + branche les \u00E9v\u00E9nements ;
  //   5. room.connect(url, token) \u2014 LE moment cl\u00E9 (signalisation,
  //      SDP, ICE : tout est g\u00E9r\u00E9 par le SDK) ;
  //   6. affiche ma tuile, publie mon flux ;
  //   7. cr\u00E9e les tuiles des participants D\u00C9J\u00C0 pr\u00E9sents ;
  //   8. d\u00E9marre le sondage micro/cam\u00E9ra.
  // En cas d'\u00E9chec (URL injoignable, token refus\u00E9...) : nettoyage
  // complet + callback onFailure \u2192 repli mesh par Meetings.js.
  // join({ url, roomName, token }, { localStream, isVideo, onFailure })
  async function join(info, options) {
    const client = lib();
    if (!client) {
      if (options?.onFailure) options.onFailure("SFU indisponible (SDK non charg\u00E9)");
      else toast("Connexion \u00E0 la r\u00E9union impossible (SFU)");
      return false;
    }
    if (state.connected || state.joining) {
      console.warn("[SFU] D\u00E9j\u00E0 connect\u00E9 / connexion en cours \u2014 join ignor\u00E9");
      return true;
    }
    state.joining = true;
    state.isVideo = !!options?.isVideo;
    state.localStream = options?.localStream || state.localStream;
    state.onFailure = options?.onFailure || null;
    state.gridEl = document.getElementById("meeting-video-grid");
    clearGrid();
    try {
      const room = new client.Room({ adaptiveStream: true, dynacast: true });
      state.room = room;
      wireRoomEvents(client, room);
      // Log sans jamais afficher un token embarqu\u00E9 dans l'URL (s\u00E9curit\u00E9).
      console.log("\uD83D\uDEF0\uFE0F [SFU] Connexion LiveKit :", info.roomName, "\u2192", String(info.url).replace(/\/\/.*@/, "//***@"));
      await room.connect(info.url, info.token);
      console.log("\uD83D\uDEF0\uFE0F [SFU] Connect\u00E9 (identit\u00E9:", room.localParticipant.identity, ")");
      renderSelf(client, room);
      await publishLocal(client, room);
      // Tuiles pour les participants d\u00E9j\u00E0 dans la salle avant nous
      // (leurs pistes arriveront ensuite via TrackSubscribed).
      room.remoteParticipants.forEach((participant) => {
        tileFor(participant.identity, participant.name || participant.identity, false);
      });
      state.connected = true;
      state.joining = false;
      startPolling(client, room);
      return true;
    } catch (error) {
      console.error("[SFU] \u00C9chec connexion LiveKit :", error);
      state.joining = false;
      state.connected = false;
      clearGrid();
      if (state.onFailure) state.onFailure("Connexion \u00E0 la r\u00E9union impossible (SFU) \u2014 repli\u2026");
      else toast("Connexion \u00E0 la r\u00E9union impossible (SFU)");
      return false;
    }
  }

  // ------------------------------------------------------------
  // leave() \u2014 quitte le SFU et nettoie TOUT
  // ------------------------------------------------------------
  // Appel\u00E9 quand on quitte la r\u00E9union (Meetings.js resetMeetingState).
  // Nettoyage complet : arr\u00EAt du sondage, d\u00E9connexion de la salle,
  // suppression des tuiles, remise \u00E0 z\u00E9ro de chaque champ d'\u00E9tat.
  // Le flux local n'est PAS ferm\u00E9 ici : il appartient \u00E0 l'app
  // (CallManager/Meetings g\u00E8rent son cycle de vie).
  async function leave() {
    stopPolling();
    const room = state.room;
    if (room) {
      try { await room.disconnect(); } catch (e) { /* ignore */ }
    }
    clearGrid();
    state.connected = false;
    state.joining = false;
    state.room = null;
    state.localStream = null;
    state.onFailure = null;
    console.log("[SFU] Session quitt\u00E9e");
  }

  // ------------------------------------------------------------
  // isConnected() \u2014 suis-je actuellement connect\u00E9 au SFU ?
  // ------------------------------------------------------------
  // Utilis\u00E9 par l'app pour savoir si les flux passent par LiveKit
  // (true) ou par le mesh (false).
  function isConnected() { return state.connected && !!state.room; }

  // Exposition publique : le seul objet pos\u00E9 sur window.
  window.MeetingSfu = { join, leave, isConnected };
})();
