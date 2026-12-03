/**
 * ============================================
 *  R\u00C9UNIONS PLANIFI\u00C9ES - EXTENSION CALLMANAGER
 * ============================================
 *
 * Ce fichier \u00E9tend CallManager avec les fonctionnalit\u00E9s de r\u00E9unions planifi\u00E9es.
 * Il doit \u00EAtre inclus apr\u00E8s CallManager.js dans index.html
 */

// Une seule classe porte d\u00E9sormais les m\u00E9thodes de r\u00E9union. Elle h\u00E9rite de
// CallManager afin de r\u00E9utiliser ses appels, son \u00E9tat WebRTC et sa connexion.
class Meetings extends CallManager {}
window.escapeHtml = function(value) {
  return String(value == null ? "" : value).replace(/[&<>\"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" }[char]));
};
/**
 * confirmMeetingAction(title, message) - Affiche une modale de confirmation bloquante et attend le choix.
 * Cree un fond assombri (.mt-modal-backdrop) avec une section .mt-modal : titre, message,
 * boutons "Annuler" et "Confirmer". Fermeture par Echap, clic sur le fond ou Annuler -> resolve(false).
 * Tab fait tourner le focus entre les 2 boutons. La modale est retiree du DOM dans tous les cas.
 * Retour : Promise<boolean> (true uniquement si "Confirmer").
 */
Meetings.prototype.confirmMeetingAction = function(title, message) {
  return new Promise((resolve) => {
    const overlay = document.createElement("div");
    overlay.className = "mt-modal-backdrop";
    overlay.innerHTML = `<section class="mt-modal" role="dialog" aria-modal="true" aria-labelledby="mt-modal-title"><h2 id="mt-modal-title">${window.escapeHtml(title)}</h2><p>${window.escapeHtml(message)}</p><div class="mt-modal-actions"><button type="button" data-choice="cancel" class="btn btn-secondary">Annuler</button><button type="button" data-choice="confirm" class="btn btn-danger">Confirmer</button></div></section>`;
    const finish = (answer) => { document.removeEventListener("keydown", onKey); overlay.remove(); resolve(answer); };
    const onKey = (event) => { if (event.key === "Escape") finish(false); if (event.key === "Tab") { event.preventDefault(); buttons[1 - active] .focus(); active = 1 - active; } };
    const buttons = overlay.querySelectorAll("button"); let active = 0;
    buttons[0].addEventListener("click", () => finish(false)); buttons[1].addEventListener("click", () => finish(true));
    overlay.addEventListener("click", (event) => { if (event.target === overlay) finish(false); });
    document.addEventListener("keydown", onKey); document.body.appendChild(overlay); buttons[1].focus();
  });
};
/**
 * copyMeetingText(value, label) - Copie un texte (code ou lien de reunion) avec repli visuel en cas d'echec.
 * Essaie navigator.clipboard.writeText(String(value)) puis toast "${label} copi\u00E9".
 * Echec (permission refusee, contexte non securise) : modale .mt-modal-backdrop avec un
 * champ readonly mt-copy-value pre-rempli et un bouton "Fermer" ; fermeture aussi par clic
 * sur le fond ; le champ est focus et selectionne pour un Ctrl+C manuel. Pas de retour.
 */
Meetings.prototype.copyMeetingText = async function(value, label) {
  try { await navigator.clipboard.writeText(String(value)); this.showCallToast(`${label} copi\u00E9`); }
  catch (_) {
    const overlay = document.createElement("div"); overlay.className = "mt-modal-backdrop";
    overlay.innerHTML = `<section class="mt-modal" role="dialog" aria-modal="true"><h2>Copier le ${window.escapeHtml(label.toLowerCase())}</h2><input class="mt-copy-value" readonly value="${window.escapeHtml(value)}"><div class="mt-modal-actions"><button type="button" class="btn btn-secondary">Fermer</button></div></section>`;
    const input = overlay.querySelector("input"); overlay.querySelector("button").addEventListener("click", () => overlay.remove()); overlay.addEventListener("click", (event) => { if (event.target === overlay) overlay.remove(); }); document.body.appendChild(overlay); input.focus(); input.select();
  }
};

// CallManager est cr\u00E9\u00E9 \u00E0 la fin de CallManager.js; on rattache cette instance
// \u00E0 la classe sp\u00E9cialis\u00E9e sans la recr\u00E9er ni perdre sa connexion active.
Object.setPrototypeOf(window.callManager, Meetings.prototype);
// ===== HANDLERS DES MESSAGES SERVEUR (r\u00E9unions) =====
// Ces m\u00E9thodes sont ajout\u00E9es \u00E0 Meetings.prototype

// ===== \u00C9TAT MEETING CENTRALIS\u00C9 =====
// Machine \u00E0 \u00E9tats : idle \u2192 create \u2192 preview \u2192 waiting \u2192 (approval) \u2192 live \u2192 ended
// Source de v\u00E9rit\u00E9 unique : this.meetingState. Les vues restent g\u00E9r\u00E9es par leurs
// close*View existantes ; ici on centralise uniquement les DONN\u00C9ES et les TIMERS.

Meetings.MEETING_PHASES = {
  IDLE: "idle",           // aucune r\u00E9union en cours (\u00E9tat initial)
  CREATE: "create",       // demande de cr\u00E9ation envoy\u00E9e (meetingCreateSubmitting)
  PREVIEW: "preview",     // aper\u00E7u cam\u00E9ra/micro avant de rejoindre
  WAITING: "waiting",     // dans la salle d'attente
  APPROVAL: "approval",   // en attente d'approbation de l'h\u00F4te
  LIVE: "live",           // r\u00E9union active
  ENDED: "ended",         // termin\u00E9e / quitt\u00E9e (juste avant retour IDLE)
};

// ===== MODE TEST SFU (LiveKit uniquement) =====
// true  : toutes les reunions passent par LiveKit ; si le SFU echoue,
//         AUCUN repli vers le mesh : l'echec reste visible a l'ecran.
// false : comportement normal (mesh jusqu'a 6 participants, SFU au-dela,
//         avec repli mesh en cas d'echec SFU).
// Apres le test : remettre false ici ET LIVEKIT_SFU_THRESHOLD = 6 dans
// server/serveur.js.
Meetings.MEETING_SFU_TEST_MODE = true;

/**
 * _setMeetingPhase(phase) - Ecrit this.meetingState si phase est valide et differente de l'actuelle.
 * Valide phase contre les VALEURS de Meetings.MEETING_PHASES (minuscules) : valeur inconnue
 * -> console.warn et retour de la phase courante SANS modification. Phase identique
 * -> no-op silencieux. Sinon console.log "Phase: X -> Y" puis this.meetingState = phase.
 * Retour : la phase appliquee (ou this.meetingState en cas de refus).
 */
Meetings.prototype._setMeetingPhase = function(phase) {
  // Les phases sont les VALEURS de MEETING_PHASES (minuscules), pas les cl\u00E9s.
  const known = Object.values(Meetings.MEETING_PHASES || {});
  if (!known.includes(phase)) {
    console.warn("\uD83D\uDCC5 [MEETING] Phase inconnue ignor\u00E9e:", phase);
    return this.meetingState || Meetings.MEETING_PHASES.IDLE;
  }
  const previous = this.meetingState || Meetings.MEETING_PHASES.IDLE;
  if (previous === phase) return phase;
  console.log(`\uD83D\uDCC5 [MEETING] Phase: ${previous} \u2192 ${phase}`);
  this.meetingState = phase;
  return phase;
};

/**
 * resetMeetingState(opts) - Remet a zero tout l'etat meeting apres quit/kick/fin de reunion.
 * clearInterval(meetingTimer), clearTimeout(meetingCreateTimeout), _pendingMeetingCreate = null,
 * meetingCreateSubmitting = false, meetingConnectionRetryPending = false. RAZ de groupIsMeeting,
 * groupRoomId, meetingWaitingRoomId, meetingApprovalPending, isMeetingHost, meetingCreatedBy,
 * currentMeetingId/Code/Title. Vide meetingPendingRequests + re-rend le badge
 * (_renderPendingApprovalRequestsUI), ferme le dialogue de demande, stoppe et detruit la musique
 * d'attente, meetingSfuInfo = null + MeetingSfu.leave(). Ne touche ni aux vues DOM ni aux streams
 * WebRTC (roles des appelants). Sauf opts.clearPending, garde meetingPendingCode/meetingPendingMeetingId.
 * Finit par _setMeetingPhase(IDLE).
 */
Meetings.prototype.resetMeetingState = function(opts) {
  const clearPending = !!(opts && opts.clearPending);
  // Timers de compte \u00E0 rebours (salle d'attente)
  if (this.meetingTimer) {
    clearInterval(this.meetingTimer);
    this.meetingTimer = null;
  }
  // Timers de cr\u00E9ation en attente (garde session 4)
  this._pendingMeetingCreate = null;
  clearTimeout(this.meetingCreateTimeout);
  this.meetingCreateTimeout = null;
  this.meetingCreateSubmitting = false;
  // Retry de connexion (reconnexion auto)
  this.meetingConnectionRetryPending = false;
  // Identit\u00E9 / contr\u00F4les
  this.groupIsMeeting = false;
  this.groupRoomId = null;
  this.meetingWaitingRoomId = null;
  this.meetingApprovalPending = false;
  this.isMeetingHost = false;
  this.meetingCreatedBy = null;
  this.currentMeetingId = null;
  this.currentMeetingCode = "";
  this.currentMeetingTitle = null;
  this.meetingIsInstant = false;
  this.meetingWaitForHost = false;
  // Verrou de salle / epingle utilisateur / qualite reseau : RAZ complete
  // (la prochaine reunion repart d'un etat neutre).
  this.meetingRoomLocked = false;
  this.meetingUserPinnedId = null;
  this.stopNetworkQualityMonitor();
  this.groupNetworkQuality = new Map();
  this._netQualityLast = new Map();
  this._lastSelfRtt = null;
  if (clearPending) {
    this.meetingPendingCode = null;
    this.meetingPendingMeetingId = null;
  }
  // Musique d'attente : purge compl\u00E8te (aucun son r\u00E9siduel)
  this.stopWaitingMusicLocally();
  this._destroyWaitingMusicNode();
  // SFU LiveKit : purge de la session si elle est encore connect\u00E9e/no-op sinon
  this.meetingSfuInfo = null;
  if (window.MeetingSfu?.leave) {
    try { window.MeetingSfu.leave(); } catch (e) { console.warn("resetMeetingState sfu:", e); }
  }
  // Demandes d'acc\u00E8s en attente : purge liste + badge/panneau flottant
  this.meetingPendingRequests = [];
  this._renderPendingApprovalRequestsUI();
  this.closePendingRequestDialog?.();
  this._setMeetingPhase(Meetings.MEETING_PHASES.IDLE);
};

/**
 * normalizeMeetingCode(code) - Normalise un code de reunion en majuscules avec tirets tous les 3.
 * Trim, toUpperCase, suppression de tout caractere non [A-Z0-9]. Chaine vide -> "".
 * 9 caracteres -> XXX-XXX-XXX ; 11 caracteres -> tiret apres chaque groupe de 3 ;
 * autre longueur -> renvoyee telle quelle. Ainsi b2h-tsp-ek7 et B2HTSPEK7 donnent
 * le meme resultat. Retour : le code normalise (string).
 */
Meetings.prototype.normalizeMeetingCode = function(code) {
  if (!code && code !== 0) return "";
  const cleaned = String(code).trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (!cleaned) return "";
  if (cleaned.length === 9) {
    return `${cleaned.slice(0, 3)}-${cleaned.slice(3, 6)}-${cleaned.slice(6, 9)}`;
  }
  if (cleaned.length === 11) {
    return cleaned.replace(/(.{3})(?=.)/g, "$1-");
  }
  return cleaned;
};

/**
 * handleMeetingCreated(data) - Recoit le message WS "meeting-creation-ok" apres une creation reussie.
 * Termine l'envoi : meetingCreateSubmitting = false, _pendingMeetingCreate = null,
 * clearTimeout(meetingCreateTimeout), ferme la vue de creation (closeMeetingCreateView).
 * Si _pendingWaitingMusicFiles existe et data.meetingId, planifie leur upload HTTP via
 * _uploadWaitingMusicFiles dans 400 ms (setTimeout). Toast si data.musicSkipped (ancien serveur).
 * Reunion instantanee (instantMeetingPending) -> showMeetingPreviewView(code, isVideo) et sortie ;
 * sinon showMeetingCreatedView(data) : code, lien, controles musique, bouton demarrer.
 */
Meetings.prototype.handleMeetingCreated = function(data) {
  console.log("\uD83D\uDCC5 [MEETING] meeting-created re\u00E7u (meetingId:", data.meetingId, ", code:", data.code, ", requestId:", data.requestId || "-", ")");
  this.meetingCreateSubmitting = false;
  this._pendingMeetingCreate = null; // demande servie : pas de rejeu
  clearTimeout(this.meetingCreateTimeout);
  this.meetingCreateTimeout = null;
  this.closeMeetingCreateView();

  // Upload HTTP de la musique planifi\u00E9e (fichiers mis de c\u00F4t\u00E9 \u00E0 l'\u00E9cran de
  // cr\u00E9ation) : hors WebSocket, ne peut plus bloquer quoi que ce soit.
  const pendingFiles = this._pendingWaitingMusicFiles;
  this._pendingWaitingMusicFiles = null;
  if (data.meetingId && pendingFiles?.length) {
    setTimeout(() => {
      console.log(`\u2B06\uFE0F [MEETING] T\u00E9l\u00E9versement HTTP de ${pendingFiles.length} morceau(x) de musique d'attente\u2026`);
      this._uploadWaitingMusicFiles(data.meetingId, pendingFiles);
    }, 400);
  }

  // Ancien canal (serveur pas encore \u00E0 jour) : musique ignor\u00E9e par le serveur.
  if (data.musicSkipped && data.musicSkippedReason) {
    console.warn("\uD83D\uDCC5 [MEETING]", data.musicSkippedReason);
    if (typeof this.showCallToast === "function") this.showCallToast(data.musicSkippedReason);
  }

  // R\u00E9union instantan\u00E9e : on va directement \u00E0 l'aper\u00E7u cam\u00E9ra, sans \u00E9cran interm\u00E9diaire
  if (this.instantMeetingPending) {
    this.instantMeetingPending = false;
    this.showMeetingPreviewView(data.code, !!data.isVideo);
    return;
  }

  this.showMeetingCreatedView(data);
};

// T\u00E9l\u00E9verse des FICHIERS bruts (File objects) apr\u00E8s la cr\u00E9ation d'une r\u00E9union.
// D\u00E9tach\u00E9 de _uploadWaitingMusicPlaylist car ici on n'a que des File, pas de
// dataUrls. \u00C9chec non bloquant : la r\u00E9union existe d\u00E9j\u00E0.
/**
 * _uploadWaitingMusicFiles(meetingId, files) - Envoie en HTTP POST les fichiers audio bruts de la salle d'attente.
 * Pour chaque File : POST binaire vers /api/meeting/{meetingId}/waiting-music-upload
 * (query userId, token, name, mime ; corps octet-stream). Toast de progression par morceau.
 * Premier echec -> toast "Musique d'attente non partagee (echec envoi)" et arret complet.
 * Puis POST waiting-music-finalize pour activer la playlist ; echec -> toast. La reunion
 * existe deja, donc aucun echec n'est bloquant. Retour : rien.
 */
Meetings.prototype._uploadWaitingMusicFiles = async function(meetingId, files) {
  const base = (CallManager.HTTP_SERVER_URL || "").replace(/\/$/, "");
  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    try {
      const bytes = await file.arrayBuffer();
      const query = new URLSearchParams({
        userId: this.myId || "",
        token: this.authToken || "",
        name: file.name || "Musique d'attente",
        mime: file.type || "audio/mpeg",
      });
      const response = await fetch(
        `${base}/api/meeting/${encodeURIComponent(meetingId)}/waiting-music-upload?${query.toString()}`,
        { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: bytes },
      );
      if (!response.ok) {
        const errText = await response.json().catch(() => ({}));
        // Le serveur renvoie 403/404 si l'auth expire : on ne r\u00E9essaie pas en boucle.
        throw new Error(errText.error || `HTTP ${response.status}`);
      }
      console.log(`\u2705 [MEETING] Musique ${i + 1}/${files.length} \u00AB ${file.name} \u00BB t\u00E9l\u00E9vers\u00E9e`);
      this.showCallToast(`\uD83D\uDCE4 Musique ${i + 1}/${files.length} : \u00AB ${file.name} \u00BB envoy\u00E9e`);
    } catch (error) {
      console.warn(`[MEETING] T\u00E9l\u00E9versement \u00AB ${file.name} \u00BB impossible \u2014 musique non partag\u00E9e :`, error);
      this.showCallToast("Musique d'attente non partag\u00E9e (\u00E9chec envoi)");
      return;
    }
  }
  try {
    const query = new URLSearchParams({ userId: this.myId || "", token: this.authToken || "" });
    const response = await fetch(
      `${base}/api/meeting/${encodeURIComponent(meetingId)}/waiting-music-finalize?${query.toString()}`,
      { method: "POST" },
    );
    if (!response.ok) {
      const errText = await response.json().catch(() => ({}));
      throw new Error(errText.error || `HTTP ${response.status}`);
    }
    console.log(`\uD83C\uDFA7 [MEETING] Musique d'attente active pour ${files.length} morceau(x)`);
    this.showCallToast(`\uD83C\uDFA7 Musique d'attente active pour les participants (${files.length} morceau${files.length > 1 ? "x" : ""})`);
  } catch (error) {
    console.warn("[MEETING] Finalisation musique impossible :", error);
    this.showCallToast("Musique d'attente non diffus\u00E9e (finalisation \u00E9chou\u00E9e)");
  }
};

// Rejoue la demande de cr\u00E9ation perdue \u00E0 cause d'une coupure WebSocket survenue
// juste apr\u00E8s l'envoi (appel\u00E9 automatiquement apr\u00E8s la r\u00E9inscription au serveur).
/**
 * _retryPendingMeetingCreate() - Rejoue apres reconnexion WS une demande meeting-create non aboutie.
 * Lis _pendingMeetingCreate (vide -> sortie), le retire de la file AVANT le rejeu ; abandon
 * si l'age depasse 30 s (Date.now() - sentAt). Si le WebSocket n'est pas OPEN, remet la
 * demande en file pour le prochain handleRegistered. Sinon renvoie le signal WS
 * { type: "meeting-create", ... } avec le MEME requestId : le serveur deduplique, pas de
 * 2e reunion. Le timeout de 20 s arme par createMeeting() reste valable.
 */
Meetings.prototype._retryPendingMeetingCreate = function() {
  const pending = this._pendingMeetingCreate;
  if (!pending) return;

  // Volontairement retir\u00E9 de la file AVANT le rejeu : si le serveur r\u00E9pond
  // (created OU error), on ne doit plus le rejouer \u00E0 l'infini.
  this._pendingMeetingCreate = null;

  // Trop vieux (la reconnexion a pris plus de 30 s) : abandon propre.
  if (Date.now() - pending.sentAt > 30000) {
    console.log("\uD83D\uDCC5 [MEETING] Demande de cr\u00E9ation trop ancienne apr\u00E8s reconnexion, abandon du rejeu");
    return;
  }

  const isConnected = this.wsReadyState === WebSocket.OPEN || (this.ws && this.ws.readyState === WebSocket.OPEN);
  if (!isConnected) {
    // Toujours d\u00E9connect\u00E9 : on remet la demande en file, le prochain
    // handleRegistered la rejouera.
    this._pendingMeetingCreate = pending;
    return;
  }

  console.log("\uD83D\uDD01 [MEETING] Reconnexion d\u00E9tect\u00E9e \u2014 rejoue la demande de cr\u00E9ation de r\u00E9union");
  this.sendSignal({
    type: "meeting-create",
    title: pending.title,
    description: pending.description,
    scheduledAt: pending.scheduledAt,
    durationMin: pending.durationMin,
    isVideo: pending.isVideo,
    participants: pending.participants,
    accessPolicy: pending.accessPolicy,
    waitingMusicTracks: pending.waitingMusicTracks,
    instant: !!pending.instant,
    requestId: pending.requestId, // m\u00EAme ID : le serveur d\u00E9duplique (pas de 2e r\u00E9union)
  });
  // Le timeout de 20 s d\u00E9j\u00E0 arm\u00E9 par createMeeting() reste valable.
};

/**
 * handleMeetingLiveReady(data) - Recoit le message WS "meeting-live-ready" (salle live prete cote serveur).
 * Se contente d'un console.log d'information : aucun champ modifie, aucun signal renvoye,
 * aucun DOM. Le createur rejoint ensuite comme les autres participants via son code ou lien,
 * il n'y a pas de join automatique.
 */
Meetings.prototype.handleMeetingLiveReady = function(data) {
  console.log("\uD83D\uDCC5 [MEETING] R\u00E9union maintenant live:", data);
  // Plus besoin de rejoindre automatiquement - le cr\u00E9ateur rejoint comme les autres
  // en utilisant son code ou lien
};

// Apporte aux 3 points d'acquisition m\u00E9dia les p\u00E9riph\u00E9riques choisis dans
// l'\u00E9cran de pr\u00E9visualisation (sinon comportement par d\u00E9faut).
/**
 * _mediaDeviceOptionsForMeeting() - Extrait les peripheriques choisis a l'ecran d'apercu pour getUserMedia.
 * Lis window.meetingMediaAdapter ; absent -> retourne {}. Sinon retourne
 * { cameraDeviceId: adapter.selectedCamera || undefined,
 *   microphoneDeviceId: adapter.selectedMicrophone || undefined }.
 * Passe a acquireGroupMedia au moment du join de la salle d'attente et de la salle live.
 */
Meetings.prototype._mediaDeviceOptionsForMeeting = function() {
  const adapter = window.meetingMediaAdapter;
  if (!adapter) return {};
  return {
    cameraDeviceId: adapter.selectedCamera || undefined,
    microphoneDeviceId: adapter.selectedMicrophone || undefined,
  };
};

// R\u00E9applique les choix micro/cam\u00E9ra faits en pr\u00E9visualisation (ou en salle
// d'attente) \u00E0 la salle live de la r\u00E9union. Condense la logique historique
// de handleMeetingJoined pour \u00EAtre partag\u00E9e avec la salle d'attente.
/**
 * _applyPendingMeetingMediaPreferences() - Reapplique au flux de groupe les choix micro/camera faits en apercu ou en salle d'attente.
 * Lis this.pendingMeetingMediaPreferences (null -> sortie sans rien faire). Sur
 * this.groupLocalStream : audioTrack.enabled = microphoneEnabled et groupIsMuted mis a jour ;
 * si groupIsVideo && !cameraEnabled -> videoTrack.enabled = false et groupIsCamOff = true.
 * Publie l'etat local via groupPeerStates.set(myId, { micMuted, camOff, screenSharing: false })
 * puis remet pendingMeetingMediaPreferences a null.
 */
Meetings.prototype._applyPendingMeetingMediaPreferences = function() {
  const mediaPreferences = this.pendingMeetingMediaPreferences;
  if (!mediaPreferences) return;
  const stream = this.groupLocalStream;
  const audioTrack = stream?.getAudioTracks()[0];
  if (audioTrack) {
    audioTrack.enabled = !!mediaPreferences.microphoneEnabled;
    this.groupIsMuted = !mediaPreferences.microphoneEnabled;
  }
  const videoTrack = stream?.getVideoTracks()[0];
  if (this.groupIsVideo && !mediaPreferences.cameraEnabled) {
    if (videoTrack) videoTrack.enabled = false;
    this.groupIsCamOff = true;
  }
  this.groupPeerStates.set(this.myId, {
    micMuted: this.groupIsMuted,
    camOff: this.groupIsCamOff,
    screenSharing: false,
  });
  this.pendingMeetingMediaPreferences = null;
};

/**
 * handleMeetingJoined(data) - Recoit le message WS "meeting-joined" et entre dans la salle live.
 * Stoppe la musique d'attente (+ _destroyWaitingMusicNode), envoie { type: "group-leave" }
 * pour l'ancienne salle d'attente, ferme la vue d'attente ; pose groupIsMeeting = true,
 * groupRoomId = data.roomId, groupIsVideo, currentMeetingId/Code/Title, meetingCreatedBy et
 * isMeetingHost. Acquiere les medias si besoin (echec -> group-leave + sortie), applique les
 * prefs d'apercu, limite le roster a soi-meme. Si data.sfu -> meetingSfuInfo, showMeetingScreen
 * + joinMeetingViaSfu ; sinon arme le timeout GROUP_REQUEST_TIMEOUT_MS, envoie
 * { type: "group-join", roomId } puis showMeetingScreen(data).
 */
Meetings.prototype.handleMeetingJoined = async function(data) {
  console.log("\uD83D\uDCC5 [MEETING] R\u00E9union jointe, salle live:", data.roomId);
  this.stopWaitingMusicLocally();
  // Lib\u00E9rer aussi le n\u0153ud audio <Audio> (sinon jusqu'\u00E0 ~30 Mo retenus en RAM
  // pendant toute la r\u00E9union).
  this._destroyWaitingMusicNode();
  const previousWaitingRoom = this.meetingWaitingRoomId;
  if (previousWaitingRoom && previousWaitingRoom !== data.roomId) {
    this.sendSignal({ type: "group-leave", roomId: previousWaitingRoom });
    this.meetingWaitingRoomId = null;
  }
  this.closeMeetingWaitingView();

  // Marquer que c'est une r\u00E9union planifi\u00E9e pour emp\u00EAcher la bascule automatique
  // vers l'\u00E9cran 1-\u00E0-1 lorsqu'il ne reste qu'un autre participant dans la salle.
  this.groupIsMeeting = true;
  this.groupDowngradingToOneToOne = false;
  this.groupRoomId = data.roomId;
  this.groupIsVideo = !!data.isVideo;

  // Stocker les infos de la r\u00E9union
  this.currentMeetingTitle = data.title || "R\u00E9union";
  this.currentMeetingId = data.meetingId;
    this.currentMeetingCode = data.code
    ? this.normalizeMeetingCode(data.code)
    : (this.meetingPendingCode || this.currentMeetingCode || "");
  // Qui est l'h\u00F4te ? (cr\u00E9ateur de la r\u00E9union)
  this.meetingCreatedBy = data.createdBy || data.hostId || null;
  this.isMeetingHost = !!(this.meetingCreatedBy && this.meetingCreatedBy === this.myId);

  // Le flux de r\u00E9union doit avoir les m\u00E9dias du groupe pr\u00EAts avant d'ouvrir
  // la salle live et d'envoyer le group-join. Sans cela le client se retrouve
  // avec un roster mais sans peer WebRTC r\u00E9el, ce qui provoque la fausse
  // sensation "personne pr\u00E9sente" alors qu'un participant est en attente.
  if (!this.groupLocalStream) {
    try {
      await this.acquireGroupMedia(this.groupIsVideo, this._mediaDeviceOptionsForMeeting());
    } catch (error) {
      console.error("\u274C [MEETING] Impossible d'acqu\u00E9rir les m\u00E9dias de la r\u00E9union:", error);
      this.showCallToast("Acc\u00E8s m\u00E9dia impossible");
      this.sendSignal({ type: "group-leave", roomId: data.roomId });
      this.groupIsMeeting = false;
      this.pendingMeetingMediaPreferences = null;
      return;
    }
  }

  // Appliquer ici les choix faits dans l'aper\u00E7u / la salle d'attente.
  this._applyPendingMeetingMediaPreferences();

  // Pr\u00E9parer le roster temporaire
  this.groupRoster = [{ userId: this.myId, state: "JOINED" }];

  // ---------- SFU (LiveKit) : r\u00E9unions pr\u00E9vues pour plus de 6 participants ----------
  // Le serveur fournit data.sfu = { url, roomName, token, threshold } quand la
  // r\u00E9union doit passer par le SFU. Sinon, flux mesh habituel.
  if (data.sfu && data.sfu.token && window.MeetingSfu) {
    this.meetingSfuInfo = data.sfu;
    console.log("\uD83D\uDEF0\uFE0F [MEETING] R\u00E9union en mode SFU (LiveKit), salon:", data.sfu.roomName);
    this.showMeetingScreen(data);
    this.joinMeetingViaSfu(data);
    return;
  }
  // MODE TEST SFU : sans donnees sfu (serveur non configure ou SDK absent),
  // on refuse le mesh pour que le test LiveKit soit franc : echec visible.
  if (Meetings.MEETING_SFU_TEST_MODE) {
    console.error("\uD83D\uDEF0\uFE0F [MEETING] MODE TEST SFU : aucune donnee sfu dans meeting-joined \u2014 mesh desactive");
    this.showCallToast("SFU indisponible (mode test LiveKit)");
    return;
  }
  this.meetingSfuInfo = null;

  // Encha\u00EEner sur l'appel de groupe existant
  this.groupJoinPending = true;
  clearTimeout(this.groupRequestTimer);
  this.groupRequestTimer = setTimeout(() => {
    if (this.groupJoinPending && this.groupRoomId === data.roomId) {
      this.finishGroupCall("Impossible de rejoindre la reunion. Reessayez.");
    }
  }, CallManager.GROUP_REQUEST_TIMEOUT_MS);
  this.sendSignal({
    type: "group-join",
    roomId: data.roomId,
  });

  // Afficher l'\u00E9cran de r\u00E9union sp\u00E9cifique (Google Meet style)
  this.showMeetingScreen(data);
};

/**
 * joinMeetingViaSfu(data) - Connecte la reunion au SFU LiveKit (data.sfu sinon this.meetingSfuInfo).
 * Sans infos sfu, token ou SDK MeetingSfu -> console.warn et retour false (repli mesh).
 * Sinon MeetingSfu.join(sfu, { localStream: groupLocalStream, isVideo, onFailure }) : en cas
 * d'echec de connexion SFU, toast "Connexion SFU impossible" puis envoi de
 * { type: "group-join", roomId } si le mesh n'a pas encore ete joint.
 * Retour : true si la connexion SFU a ete tentee.
 */
Meetings.prototype.joinMeetingViaSfu = function(data) {
  const sfu = data.sfu || this.meetingSfuInfo;
  if (!sfu || !sfu.token || !window.MeetingSfu) {
    console.warn("\uD83D\uDEF0\uFE0F [SFU] Infos SFU absentes \u2014 repli mesh");
    return false;
  }
  window.MeetingSfu.join(sfu, {
    localStream: this.groupLocalStream,
    isVideo: this.groupIsVideo,
    onFailure: () => {
      console.warn("\uD83D\uDEF0\uFE0F [SFU] \u00C9chec \u2014 repli sur le mesh");
      // MODE TEST SFU : pas de repli mesh, l'echec doit rester visible.
      if (Meetings.MEETING_SFU_TEST_MODE) {
        this.showCallToast("Connexion LiveKit impossible (mode test)");
        return;
      }
      this.showCallToast("Connexion SFU impossible \u2014 bascule en mode normal");
      // Repli mesh : envoyer le group-join si pas encore fait c\u00F4t\u00E9 mesh.
      if (data.roomId && this.groupRoomId === data.roomId && !this.groupJoinPending) {
        this.groupJoinPending = true;
        this.sendSignal({ type: "group-join", roomId: data.roomId });
      }
    },
  });
  return true;
};

/**
 * handleMeetingSfuSwitch(data) - Recoit "meeting-sfu-switch" et fait basculer le mesh vers le SFU LiveKit.
 * Sans data.sfu, token ou SDK -> warn et reste en mesh. Sinon meetingSfuInfo = data.sfu ;
 * envoie { type: "group-leave", roomId: groupRoomId } et closeAllGroupPeers() pour quitter
 * le mesh SANS terminer la reunion (groupIsMeeting, groupRoomId et flux local conserves),
 * reset du roster a soi-meme, puis showMeetingScreen({ roomId, meetingId }) et
 * joinMeetingViaSfu(data).
 */
Meetings.prototype.handleMeetingSfuSwitch = function(data) {
  console.log("\uD83D\uDEF0\uFE0F [SFU] Bascule mesh \u2192 SFU demand\u00E9e pour", data.meetingId);
  if (!data.sfu || !data.sfu.token || !window.MeetingSfu) {
    console.warn("\uD83D\uDEF0\uFE0F [SFU] Bascule impossible (infos/manque SDK) \u2014 on reste en mesh");
    return;
  }
  this.meetingSfuInfo = data.sfu;
  // 1) Quitter le mesh SANS terminer la r\u00E9union : on garde l'UI, l'\u00E9tat
  //    groupIsMeeting / groupRoomId et le flux local.
  if (this.groupRoomId) {
    this.sendSignal({ type: "group-leave", roomId: this.groupRoomId });
  }
  if (window.callManager && typeof window.callManager.closeAllGroupPeers === "function") {
    try { window.callManager.closeAllGroupPeers(); } catch (e) { console.warn("closeAllGroupPeers:", e); }
  }
  this.groupRoster = [{ userId: this.myId, state: "JOINED" }];
  // 2) Rejoindre le SFU avec le flux local existant.
  this.showMeetingScreen({ roomId: data.roomId, meetingId: data.meetingId });
  this.joinMeetingViaSfu(data);
};

/**
 * handleMeetingReconnect(data) - Recoit "meeting-reconnect" et re-entre directement dans la salle live apres une coupure.
 * Toast "Reconnexion en cours", ferme closeMeetingScreen + closeMeetingWaitingView, puis pose
 * groupIsMeeting = true, groupRoomId = data.roomId, groupIsVideo, currentMeetingId/Code/Title,
 * meetingCreatedBy et isMeetingHost. Acquiere les medias si absents (echec -> toast + sortie
 * sans group-join). Roster limite a soi-meme, arme le timeout GROUP_REQUEST_TIMEOUT_MS
 * (echec -> finishGroupCall), envoie { type: "group-join", roomId } et showMeetingScreen(data).
 */
Meetings.prototype.handleMeetingReconnect = async function(data) {
  console.log("\uD83D\uDCC5 [MEETING] Reconnexion \u00E0 la r\u00E9union demand\u00E9e:", data.roomId);
  this.showCallToast("Reconnexion \u00E0 la r\u00E9union en cours...");

  // Fermer l'\u00E9cran actuel si existant
  this.closeMeetingScreen();
  this.closeMeetingWaitingView();

  // Marquer que c'est une r\u00E9union planifi\u00E9e
  this.groupIsMeeting = true;
  this.groupDowngradingToOneToOne = false;
  this.groupRoomId = data.roomId;
  this.groupIsVideo = !!data.isVideo;

  // Stocker les infos de la r\u00E9union
  this.currentMeetingTitle = data.title || "R\u00E9union";
  this.currentMeetingId = data.meetingId;
    this.currentMeetingCode = data.code
    ? this.normalizeMeetingCode(data.code)
    : (this.meetingPendingCode || this.currentMeetingCode || "");
  this.meetingCreatedBy = data.createdBy || data.hostId || null;
  this.isMeetingHost = !!(this.meetingCreatedBy && this.meetingCreatedBy === this.myId);

  // Acqu\u00E9rir les m\u00E9dias
  if (!this.groupLocalStream) {
    try {
      await this.acquireGroupMedia(this.groupIsVideo, this._mediaDeviceOptionsForMeeting());
    } catch (error) {
      console.error("\u274C [MEETING] Impossible d'acqu\u00E9rir les m\u00E9dias:", error);
      this.showCallToast("Acc\u00E8s m\u00E9dia impossible");
      this.groupIsMeeting = false;
      return;
    }
  }

  // Pr\u00E9parer le roster temporaire
  this.groupRoster = [{ userId: this.myId, state: "JOINED" }];

  // Rejoindre la salle
  this.groupJoinPending = true;
  clearTimeout(this.groupRequestTimer);
  this.groupRequestTimer = setTimeout(() => {
    if (this.groupJoinPending && this.groupRoomId === data.roomId) {
      this.finishGroupCall("Impossible de se reconnecter a la reunion.");
    }
  }, CallManager.GROUP_REQUEST_TIMEOUT_MS);
  this.sendSignal({
    type: "group-join",
    roomId: data.roomId,
  });

  // Afficher l'\u00E9cran de r\u00E9union
  this.showMeetingScreen(data);
};

/**
 * handleMeetingWaiting(data) - Recoit "meeting-waiting" et affiche la salle d'attente avec compte a rebours et musique.
 * Passe en phase WAITING ; ignore le message si deja en reunion live (groupIsMeeting && groupRoomId).
 * Stocke meetingPendingCode et meetingPendingMeetingId. Si data.approvedByHost :
 * meetingApprovalPending = false, retrait du DOM de this.meetingApprovalView, toast
 * "Approuve par l'hote" (la reunion ne demarre pas pour autant). Si data.waitingRoomId est
 * nouveau : pose groupIsMeeting/groupRoomId, acquiert les medias puis envoie
 * { type: "group-join", roomId: waitingRoomId } (echec media non bloquant). Calibre
 * this.clockOffset sur data.serverNow, puis showMeetingWaitingView + receiveWaitingMusic.
 */
Meetings.prototype.handleMeetingWaiting = async function(data) {
  console.log("\uD83D\uDCC5 [MEETING] R\u00E9union en attente, temps restant:", data.waitTimeMin, "min");
  this._setMeetingPhase(Meetings.MEETING_PHASES.WAITING);

  // Ne PAS \u00E9craser l'\u00E9cran live si on est d\u00E9j\u00E0 dans la r\u00E9union
  if (this.groupIsMeeting && this.groupRoomId) {
    console.log("\uD83D\uDCC5 [MEETING] D\u00E9j\u00E0 en r\u00E9union live, on ignore meeting-waiting");
    return;
  }

  this.meetingPendingCode = data.code;
  this.meetingPendingMeetingId = data.meetingId;
  // Reunion instantanee : le compte a rebours ne doit PAS auto-rejoindre a 0
  // (scheduledAt = creation + 3 s, deja passee). L'invite attend le demarrage
  // de l'hote ; le serveur l'admettra via handoffWaitingUsers / meeting-host-started.
  this.meetingIsInstant = !!data.isInstant;

  // Cas \u00AB approuv\u00E9 par l'h\u00F4te alors que la r\u00E9union n'est pas encore d\u00E9marr\u00E9e \u00BB :
  // on ferme l'\u00E9cran de demande d'acc\u00E8s (le participant passe en salle d'attente,
  // la r\u00E9union ne d\u00E9marre PAS tant que l'h\u00F4te n'a pas cliqu\u00E9 sur \u00AB D\u00E9marrer \u00BB).
  if (data.approvedByHost) {
    this.meetingApprovalPending = false;
    // L'hote a approuve AVANT le demarrage : l'invite n'ouvre jamais la salle
    // lui-meme, meme a l'heure scheduledAt. Il entrera quand l'hote demarrera
    // (handoffWaitingUsers au join de l'hote, ou meeting-host-started).
    this.meetingWaitForHost = true;
    if (this.meetingApprovalView) {
      this.meetingApprovalView.remove();
      this.meetingApprovalView = null;
    }
    if (typeof this.showCallToast === "function") {
      this.showCallToast("Approuv\u00E9 par l'h\u00F4te \u2014 en salle d'attente");
    }
  }

  if (data.waitingRoomId && data.waitingRoomId !== this.meetingWaitingRoomId) {
    this.groupIsMeeting = true;
    this.groupIsVideo = !!data.isVideo;
    this.groupRoomId = data.waitingRoomId;
    this.meetingWaitingRoomId = data.waitingRoomId;
    this.groupIsLeaving = false;
    this.groupRoster = [{ userId: this.myId, state: "JOINED" }];
    try {
      if (!this.groupLocalStream) {
        await this.acquireGroupMedia(this.groupIsVideo, this._mediaDeviceOptionsForMeeting());
        // Respecter micro/cam\u00E9ra choisis en pr\u00E9visualisation pendant l'attente
        this._applyPendingMeetingMediaPreferences();
      }
      this.sendSignal({ type: "group-join", roomId: data.waitingRoomId });
    } catch (error) {
      console.warn("[MEETING] Waiting media unavailable:", error);
      // L'utilisateur peut quand m\u00EAme attendre sans cam\u00E9ra ni micro
    }
  }

  if (data.serverNow) {
    this.clockOffset = data.serverNow - Date.now();
    console.log("\uD83D\uDD50 D\u00E9calage d'horloge:", this.clockOffset, "ms");
  }

  this.showMeetingWaitingView(data);
  if (data.waitingMusic && (data.waitingMusic.dataUrl || data.waitingMusic.tracks)) {
    this.receiveWaitingMusic(data.waitingMusic);
  }
};

// ===== LECTEUR DE MUSIQUE D'ATTENTE =====
// Playlist transmise par l'h\u00F4te, lecture locale chez chaque participant.
// - passage automatique au morceau suivant + boucle de playlist
// - progression, volume, pause/reprise (contr\u00F4les 100% locaux)
// - gestion de l'autoplay refus\u00E9 (bouton "Activer la musique", pas de faux \u00E9tat)
// - synchronisation approximative via syncAt (horodatage serveur) + clockOffset
// - lib\u00E9ration compl\u00E8te des ressources audio \u00E0 l'arr\u00EAt
/**
 * receiveWaitingMusic(music) - Recoit la playlist du serveur et lance la lecture locale synchronisee.
 * Accepte tracks[].url (resolue en URL absolue sur HTTP_SERVER_URL) ou l'ancien format
 * tracks[].dataUrl ; aucune piste ou waitingMusicStoppedForMeeting -> sortie sans rien faire.
 * Detruit le noeud audio courant (_destroyWaitingMusicNode) puis pose waitingMusicTracks,
 * waitingMusicTrackIndex = 0, waitingMusicDataUrl/Title et remet LocallyEnabled = true,
 * LocallyPaused = false, Blocked = false. Calcule waitingMusicPendingSeekSec depuis
 * music.syncAt et this.clockOffset (garde-fou : au-dela de 2 h on repart du debut), puis
 * renderWaitingMusicPlaylist + updateWaitingMusicControls + playWaitingMusicLocally(seek).
 */
Meetings.prototype.receiveWaitingMusic = function(music) {
  // DEUX FORMATS ACCEPT\u00C9S :
  // - ancien : tracks[].dataUrl (data:audio/...;base64) \u2014 ne circule plus
  //   depuis que le serveur diffuse des URLs l\u00E9g\u00E8res (anti-blocage).
  // - nouveau : tracks[].url (chemin relatif du flux HTTP) : on le r\u00E9sout
  //   en URL absolue pour la lecture Audio.
  const HTTP_BASE = (CallManager.HTTP_SERVER_URL || "").replace(/\/$/, "");
  const rawTracks = Array.isArray(music?.tracks) && music.tracks.length
    ? music.tracks
    : (music?.dataUrl ? [{ dataUrl: music.dataUrl, name: music.name }] : []);
  const tracks = rawTracks.map((t) => {
    let src = t && (t.dataUrl || t.url || "");
    if (src && !/^(data:|https?:)/.test(src)) {
      src = `${HTTP_BASE}${src.startsWith("/") ? src : "/" + src}`;
    }
    return src ? { dataUrl: src, name: t.name, duration: t.duration || 0 } : null;
  }).filter(Boolean);
  if (!tracks.length || this.waitingMusicStoppedForMeeting) return;
  // Nouvelle playlist (ou arriv\u00E9e tardive) : repartir du d\u00E9but proprement
  this._destroyWaitingMusicNode();
  this.waitingMusicTracks = tracks;
  this.waitingMusicTrackIndex = 0;
  this.waitingMusicDataUrl = tracks[0].dataUrl;
  this.waitingMusicTitle = tracks[0].name || "Musique d'attente";
  this.waitingMusicLocallyEnabled = true;
  this.waitingMusicLocallyPaused = false;
  this.waitingMusicBlocked = false;
  // Synchronisation approximative : position de lecture calcul\u00E9e depuis
  // l'horodatage serveur (syncAt) et le d\u00E9calage d'horloge mesur\u00E9 (clockOffset).
  const syncAt = music?.syncAt ? Number(music.syncAt) : null;
  this.waitingMusicPendingSeekSec = 0;
  if (syncAt) {
    const nowSync = Date.now() + (this.clockOffset || 0);
    const elapsed = Math.max(0, (nowSync - syncAt) / 1000);
    // Garde-fou : au-del\u00E0 de 2 h on repart simplement du d\u00E9but
    this.waitingMusicPendingSeekSec = elapsed > 7200 ? 0 : elapsed;
  }
  this.renderWaitingMusicPlaylist();
  this.updateWaitingMusicControls();
  this.playWaitingMusicLocally(this.waitingMusicPendingSeekSec);
};

/**
 * _ensureWaitingMusicAudio() - Cree (ou retourne) l'unique element Audio de la musique d'attente.
 * Si this.waitingMusicAudio existe deja -> retourne-le tel quel (jamais de doublon).
 * Sinon : new Audio() avec preload = "auto" et volume = waitingMusicVolume (ou 1 par defaut),
 * stocke dans this.waitingMusicAudio et retourne-le.
 */
Meetings.prototype._ensureWaitingMusicAudio = function() {
  if (this.waitingMusicAudio) return this.waitingMusicAudio;
  const audio = new Audio();
  audio.preload = "auto";
  audio.volume = typeof this.waitingMusicVolume === "number" ? this.waitingMusicVolume : 1;
  this.waitingMusicAudio = audio;
  return audio;
};

// Lecture locale. `seekSec` optionnel : position de d\u00E9part (synchronisation).
/**
 * playWaitingMusicLocally(seekSec = 0) - Lance ou reprend la lecture locale du morceau courant (effet strictement local).
 * Sans piste -> sortie. Installe une fois les ecouteurs du noeud audio : "ended" ->
 * _advanceWaitingTrack(true), "timeupdate" -> _updateWaitingMusicProgress, "loadedmetadata"
 * -> applique waitingMusicPendingSeekSec puis le remet a 0, "error" -> morceau suivant.
 * Change audio.src si different, sinon applique seekSec directement. audio.play() : echec
 * d'autoplay (NotAllowedError/NotSupportedError) -> waitingMusicBlocked = true et
 * LocallyPaused = true, l'UI affichera "Activer la musique". Finit par updateWaitingMusicControls.
 */
Meetings.prototype.playWaitingMusicLocally = async function(seekSec = 0) {
  const tracks = this.waitingMusicTracks || [];
  if (!tracks.length) return;
  const index = Math.min(this.waitingMusicTrackIndex || 0, tracks.length - 1);
  const track = tracks[index];
  const audio = this._ensureWaitingMusicAudio();
  this.waitingMusicTrackIndex = index;

  // \u00C9couteurs install\u00E9s une fois (le ou\u00EF-dire "ended" avance la playlist)
  if (!audio.dataset.cmWired) {
    audio.dataset.cmWired = "1";
    audio.addEventListener("ended", () => {
      this._advanceWaitingTrack(true);
    });
    audio.addEventListener("timeupdate", () => this._updateWaitingMusicProgress());
    audio.addEventListener("loadedmetadata", () => {
      // Appliquer la position de synchronisation d\u00E8s que la dur\u00E9e est connue
      if (this.waitingMusicPendingSeekSec > 0 && isFinite(audio.duration)) {
        try { audio.currentTime = this.waitingMusicPendingSeekSec % Math.max(audio.duration, 1); } catch (e) {}
      }
      this.waitingMusicPendingSeekSec = 0;
    });
    audio.addEventListener("error", () => {
      // Fichier illisible : ignorer ce morceau et essayer le suivant
      console.warn("[MEETING] Morceau audio illisible, passage au suivant");
      this._advanceWaitingTrack(true);
    });
  }

  if (audio.src !== track.dataUrl) {
    audio.src = track.dataUrl;
    this.waitingMusicPendingSeekSec = seekSec || 0;
    this.waitingMusicTitle = track.name || "Musique d'attente";
  } else if (seekSec > 0) {
    try { audio.currentTime = seekSec; } catch (e) {}
  }

  this.waitingMusicLocallyEnabled = true;
  try {
    await audio.play();
    this.waitingMusicLocallyPaused = false;
    this.waitingMusicBlocked = false;
  } catch (err) {
    if (err && (err.name === "NotAllowedError" || err.name === "NotSupportedError" || /permission/i.test(err.message || ""))) {
      // Autoplay refus\u00E9 par le navigateur / WebView : NE PAS mentir sur l'\u00E9tat.
      // Un bouton "Activer la musique" s'affiche ; le prochain geste utilisateur d\u00E9bloque.
      console.warn("[MEETING] Lecture musique bloqu\u00E9e par l'autoplay :", err.name);
      this.waitingMusicBlocked = true;
      this.waitingMusicLocallyPaused = true;
    } else {
      console.warn("[MEETING] Lecture musique impossible :", err);
      this.waitingMusicBlocked = true;
      this.waitingMusicLocallyPaused = true;
    }
  }
  this.updateWaitingMusicControls();
};

// Avance d'un morceau (boucle de playlist). `auto` = fin ou erreur du morceau.
/**
 * _advanceWaitingTrack(auto = false) - Passe au morceau suivant et boucle la playlist.
 * Sans piste -> sortie. Incremente waitingMusicTrackIndex modulo la longueur de la playlist,
 * puis playWaitingMusicLocally(0). Si la lecture repart en echec d'autoplay
 * (waitingMusicBlocked) alors qu'elle tournait avant (wasPlaying), updateWaitingMusicControls
 * reaffiche le bouton "Activer la musique" au lieu de retenter en boucle. Appelle par les
 * evenements "ended" et "error" du noeud audio.
 */
Meetings.prototype._advanceWaitingTrack = function(auto = false) {
  const tracks = this.waitingMusicTracks || [];
  if (!tracks.length) return;
  const wasPlaying = this.waitingMusicLocallyEnabled && !this.waitingMusicLocallyPaused;
  this.waitingMusicTrackIndex = ((this.waitingMusicTrackIndex || 0) + 1) % tracks.length;
  // Autoplay autoris\u00E9 seulement si la lecture \u00E9tait d\u00E9j\u00E0 en cours (geste utilisateur
  // ant\u00E9rieur) : apr\u00E8s "ended" le navigateur accepte en g\u00E9n\u00E9ral ; en cas d'erreur
  // d'autoplay, passer en mode "bloqu\u00E9" sans boucle infinie.
  this.playWaitingMusicLocally(0).then(() => {
    if (this.waitingMusicBlocked && wasPlaying) {
      // Re-tentative unique via geste : l'UI affichera "Activer la musique"
      this.updateWaitingMusicControls();
    }
  });
};

/**
 * pauseWaitingMusicLocally() - Met en pause la lecture locale de la musique d'attente (effet strictement local).
 * Pose waitingMusicLocallyPaused = true et appelle pause() sur this.waitingMusicAudio
 * (erreurs avalees) ; waitingMusicLocallyEnabled reste true (en pause, pas coupe). La playlist
 * et l'index du morceau ne changent pas, les autres participants ne sont pas informes.
 * Finit par updateWaitingMusicControls : le bouton passe en "Reprendre la musique".
 */
Meetings.prototype.pauseWaitingMusicLocally = function() {
  this.waitingMusicLocallyPaused = true;
  if (this.waitingMusicAudio) {
    try { this.waitingMusicAudio.pause(); } catch (e) {}
  }
  this.waitingMusicLocallyEnabled = true; // en pause, pas coup\u00E9
  this.updateWaitingMusicControls();
};

// D\u00E9truit compl\u00E8tement le n\u0153ud audio et lib\u00E8re ses ressources.
/**
 * _destroyWaitingMusicNode() - Detruit le noeud Audio de la musique d'attente et libere ses ressources.
 * Si this.waitingMusicAudio existe : pause(), removeAttribute("src") puis load() pour arreter
 * lecture et telechargement, puis this.waitingMusicAudio = null (erreurs avalees). Contrairement
 * a stopWaitingMusicLocally, le noeud n'est plus reelouable : il sera recree par
 * _ensureWaitingMusicAudio. Appelle par receiveWaitingMusic (nouvelle playlist),
 * handleMeetingJoined et removeWaitingTrack quand la playlist devient vide.
 */
Meetings.prototype._destroyWaitingMusicNode = function() {
  if (this.waitingMusicAudio) {
    try {
      this.waitingMusicAudio.pause();
      this.waitingMusicAudio.removeAttribute("src");
      this.waitingMusicAudio.load();
    } catch (e) {}
    this.waitingMusicAudio = null;
  }
};

/**
 * stopWaitingMusicLocally() - Arrete la lecture locale de la musique d'attente sans detruire le noeud audio.
 * Pause sur this.waitingMusicAudio et remise a currentTime = 0 (erreurs avalees), puis
 * waitingMusicLocallyEnabled = false, waitingMusicLocallyPaused = false,
 * waitingMusicTrackIndex = 0. La playlist (waitingMusicTracks) est conservee et le noeud
 * reste utilisable. Appelle a la sortie de la salle d'attente, au stop de l'hote et
 * dans handleMeetingJoined. Finit par updateWaitingMusicControls.
 */
Meetings.prototype.stopWaitingMusicLocally = function() {
  if (this.waitingMusicAudio) {
    try {
      this.waitingMusicAudio.pause();
      this.waitingMusicAudio.currentTime = 0;
    } catch (e) {}
  }
  this.waitingMusicLocallyEnabled = false;
  this.waitingMusicLocallyPaused = false;
  this.waitingMusicTrackIndex = 0;
  this.updateWaitingMusicControls();
};

/**
 * setWaitingMusicVolume(volume) - Applique le volume local de la musique d'attente (curseur des controles).
 * Convertit volume en nombre borne [0, 1] ; NaN -> sortie sans rien faire. Sinon pose
 * this.waitingMusicVolume = v et, si le noeud audio existe, waitingMusicAudio.volume = v
 * (effet immediat, sans relancer la lecture). Finit par updateWaitingMusicControls pour
 * resynchroniser l'affichage du curseur.
 */
Meetings.prototype.setWaitingMusicVolume = function(volume) {
  const v = Math.min(1, Math.max(0, Number(volume)));
  if (isNaN(v)) return;
  this.waitingMusicVolume = v;
  if (this.waitingMusicAudio) this.waitingMusicAudio.volume = v;
  this.updateWaitingMusicControls();
};

// L'utilisateur accepte la lecture depuis un geste (anti-autoplay)
/**
 * unlockWaitingMusic() - Debloque la lecture refusee par la politique d'autoplay grace a un geste utilisateur.
 * Remet waitingMusicBlocked = false, waitingMusicLocallyEnabled = true,
 * waitingMusicLocallyPaused = false, puis relance playWaitingMusicLocally(0) depuis le debut.
 * Appelle depuis le bouton "Activer la musique" affiche par updateWaitingMusicControls et
 * depuis toggleWaitingMusicLocally quand waitingMusicBlocked vaut true.
 */
Meetings.prototype.unlockWaitingMusic = function() {
  this.waitingMusicBlocked = false;
  this.waitingMusicLocallyEnabled = true;
  this.waitingMusicLocallyPaused = false;
  this.playWaitingMusicLocally(0);
};

// Toggle local : lecture \u2194 pause (couper CHEZ MOI n'arr\u00EAte pas chez les autres)
/**
 * toggleWaitingMusicLocally() - Bascule la musique d'attente entre lecture et pause, uniquement chez moi.
 * Si waitingMusicBlocked (autoplay refuse) -> unlockWaitingMusic() et sortie : le tap sert
 * de geste utilisateur attendu par le navigateur. Sinon si lecture en cours
 * (LocallyEnabled && !LocallyPaused) -> pauseWaitingMusicLocally(), sinon
 * -> playWaitingMusicLocally(0) (debut ou reprise).
 */
Meetings.prototype.toggleWaitingMusicLocally = function() {
  if (this.waitingMusicBlocked) {
    // Autoplay refus\u00E9 : le tap sur le bouton est le geste utilisateur attendu
    this.unlockWaitingMusic();
    return;
  }
  if (this.waitingMusicLocallyEnabled && !this.waitingMusicLocallyPaused) {
    this.pauseWaitingMusicLocally();
  } else {
    this.playWaitingMusicLocally(0);
  }
};

// S\u00E9lection des musiques par l'h\u00F4te : validation type / taille / d\u00E9codage,
// ajout \u00E0 la playlist, lecture locale et diffusion aux participants.
Meetings.WAITING_MUSIC_MAX_PER_FILE_BYTES = 30 * 1024 * 1024;  // 30 Mo / morceau (MP3 320 kbps \u2248 4 min, WAV courts)
Meetings.WAITING_MUSIC_MAX_TOTAL_BYTES = 100 * 1024 * 1024;    // 100 Mo total (\u2248 10 MP3)
/**
 * selectWaitingMusic(fileList) - (Hote) valide et ajoute des fichiers audio a la playlist d'attente.
 * Rejette (toast + arret) : format non audio (MIME ou extension mp3/wav/opus/...), fichier
 * > 30 Mo (WAITING_MUSIC_MAX_PER_FILE_BYTES) ou playlist > 100 Mo au total
 * (WAITING_MUSIC_MAX_TOTAL_BYTES). Deduplique par nom + taille, lit chaque File en dataURL
 * (FileReader), verifie la duree via un Audio de test (illisible ou > 15 min -> ignore avec
 * toast). Puis met a jour waitingMusicTracks/Index/DataUrl/Title, remet
 * waitingMusicStoppedForMeeting = false, lance playWaitingMusicLocally(0) puis
 * _broadcastWaitingMusicPlaylist() pour diffuser la playlist aux participants.
 */
Meetings.prototype.selectWaitingMusic = async function(fileList) {
  const files = Array.from(fileList || []);
  if (!files.length) return;

  // 1) Validation du format (type MIME audio ou extension connue)
  const audioExtOk = (name) => /\.(mp3|aac|m4a|ogg|oga|opus|wav|webm|flac)$/i.test(name || "");
  const invalid = files.filter((file) => !/^audio\//i.test(file.type) && !audioExtOk(file.name));
  if (invalid.length) {
    this.showCallToast(`Format non audio : ${invalid[0].name}`);
    return;
  }

  // 2) Validation de la taille (\u00E9vite de saturer la WS et la RAM du serveur)
  for (const file of files) {
    if (file.size > Meetings.WAITING_MUSIC_MAX_PER_FILE_BYTES) {
      this.showCallToast(`\u00AB ${file.name} \u00BB d\u00E9passe 30 Mo \u2014 non ajout\u00E9`);
      return;
    }
  }
  const currentBytes = (this.waitingMusicTracks || [])
    .reduce((sum, track) => sum + (track.dataUrl ? track.dataUrl.length * 0.75 : 0), 0);
  const newBytes = files.reduce((sum, file) => sum + file.size, 0);
  if (currentBytes + newBytes > Meetings.WAITING_MUSIC_MAX_TOTAL_BYTES) {
    this.showCallToast("Playlist trop lourde (max 100 Mo au total)");
    return;
  }

  // 3) D\u00E9codage en dataURL + v\u00E9rification de d\u00E9codabilit\u00E9 (dur\u00E9e lisible)
  const existingTracks = this.waitingMusicTracks || [];
  this.showCallToast("Lecture des fichiers audio\u2026");
  for (const file of files) {
    const existing = existingTracks.some((t) => t.name === file.name && t.fileSize === file.size);
    if (existing) continue;
    try {
      const dataUrl = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(new Error("read error"));
        reader.readAsDataURL(file);
      });
      // V\u00E9rifier que le navigateur sait d\u00E9coder le fichier et r\u00E9cup\u00E9rer la dur\u00E9e
      const duration = await new Promise((resolve) => {
        const probe = new Audio();
        const done = (value) => { probe.removeAttribute("src"); probe.load(); resolve(value); };
        probe.preload = "metadata";
        probe.onloadedmetadata = () => done(isFinite(probe.duration) ? probe.duration : 0);
        probe.onerror = () => done(-1);
        probe.src = dataUrl;
        setTimeout(() => done(-1), 8000);
      });
      if (duration === -1) {
        this.showCallToast(`\u00AB ${file.name} \u00BB illisible \u2014 ignor\u00E9`);
        continue;
      }
      if (duration > 15 * 60) {
        this.showCallToast(`\u00AB ${file.name} \u00BB d\u00E9passe 15 min \u2014 ignor\u00E9`);
        continue;
      }
      existingTracks.push({ dataUrl, name: file.name, fileSize: file.size, duration: Math.round(duration) });
    } catch (error) {
      console.warn("[MEETING] Fichier audio ignor\u00E9:", file.name, error);
    }
  }

  if (!existingTracks.length) {
    this.showCallToast("Aucun fichier audio valide");
    return;
  }

  const firstAdded = (this.waitingMusicTracks || []).length !== existingTracks.length;
  this.waitingMusicTracks = existingTracks;
  if (firstAdded && !this.waitingMusicAudio) {
    this.waitingMusicTrackIndex = 0;
    this.waitingMusicLocallyEnabled = true;
    this.waitingMusicLocallyPaused = false;
  }
  this.waitingMusicDataUrl = this.waitingMusicTracks[0].dataUrl;
  this.waitingMusicTrackIndex = Math.min(this.waitingMusicTrackIndex || 0, this.waitingMusicTracks.length - 1);
  const current = this.waitingMusicTracks[this.waitingMusicTrackIndex];
  this.waitingMusicTitle = current?.name || "Musique d'attente";
  this.waitingMusicStoppedForMeeting = false;
  this.updateWaitingMusicControls();
  // Lecture locale imm\u00E9diate pour l'h\u00F4te, puis diffusion synchronis\u00E9e
  this.playWaitingMusicLocally(0).then(() => this._broadcastWaitingMusicPlaylist());
};

// Message serveur : playlist \u00E0 jour (set) ou arr\u00EAt collectif (stop)
/**
 * handleWaitingMusicMessage(data) - Traite les messages serveur de musique d'attente.
 * Ignore le message si data.meetingId ne correspond pas a meetingPendingMeetingId.
 * "meeting-waiting-music-set" : anti-echo (clientOnly, comparaison par nom de morceau et
 * waitingMusicLastSyncAt/syncAt) puis receiveWaitingMusic(data) recharge la playlist.
 * "meeting-waiting-music-stop" : _broadcastWaitingMusicStop() purge localement la playlist
 * (noeud audio detruit, champs reinitialises, UI rafraichie).
 */
Meetings.prototype.handleWaitingMusicMessage = function(data) {
  if (data.meetingId && this.meetingPendingMeetingId && data.meetingId !== this.meetingPendingMeetingId) return;
  if (data.type === "meeting-waiting-music-set") {
    // L'h\u00F4te re\u00E7oit son propre \u00E9cho : pas d'\u00E9crasement brutal si identique.
    // NB : l'\u00E9cho du serveur contient d\u00E9sormais des URLs HTTP (payload l\u00E9ger),
    // pas les dataUrls locaux de l'h\u00F4te \u2014 on compare donc par NOM de morceau.
    const incoming = Array.isArray(data.tracks) ? data.tracks : [];
    const current = this.waitingMusicTracks || [];
    if (data.clientOnly) return;
    if (incoming.length && incoming.length === current.length &&
        incoming.every((t, i) => (t.name || "") === (current[i]?.name || "")) &&
        data.syncAt && this.waitingMusicLastSyncAt === data.syncAt) {
      return;
    }
    this.waitingMusicLastSyncAt = data.syncAt || null;
    this.waitingMusicStoppedForMeeting = false;
    this.receiveWaitingMusic(data);
  }
  if (data.type === "meeting-waiting-music-stop") {
    this._broadcastWaitingMusicStop(); // purge compl\u00E8te + lib\u00E9ration ressources
  }
};

/**
 * _updateWaitingMusicProgress() - Rafraichit la barre de progression du morceau en lecture locale.
 * Appellee sur l'evenement "timeupdate" de this.waitingMusicAudio : positionne la largeur de
 * #waiting-music-progress-fill en % de currentTime/duration, ecrit #waiting-music-current-time
 * et #waiting-music-total-time au format m:ss ("--:--" si duree inconnue).
 * Sort immediatement si aucun lecteur audio actif.
 */
Meetings.prototype._updateWaitingMusicProgress = function() {
  const audio = this.waitingMusicAudio;
  if (!audio) return;
  const bar = document.getElementById("waiting-music-progress-fill");
  const cur = document.getElementById("waiting-music-current-time");
  const total = document.getElementById("waiting-music-total-time");
  if (bar && isFinite(audio.duration) && audio.duration > 0) {
    bar.style.width = `${Math.min(100, (audio.currentTime / audio.duration) * 100)}%`;
  }
  const fmt = (s) => {
    if (!isFinite(s)) return "--:--";
    const m = Math.floor(s / 60);
    const sec = Math.floor(s % 60);
    return `${m}:${sec.toString().padStart(2, "0")}`;
  };
  if (cur) cur.textContent = fmt(audio.currentTime);
  if (total) total.textContent = fmt(audio.duration);
};

/**
 * updateWaitingMusicControls() - Synchronise tous les controles UI de la musique d'attente avec l'etat reel.
 * Titre dans #meeting-waiting-music-title ; bouton #meeting-waiting-music-toggle (classe "playing",
 * libelle Pause/Reprendre ou "Activer la musique" si waitingMusicBlocked) ; #meeting-waiting-music-stop-all
 * et -stop-local (disabled), #waiting-music-track-pos (i/N), #waiting-music-volume (sauf focus clavier),
 * statut #waiting-music-status (classe waiting-music-blocked + texte selon pause/bloque/en cours).
 * Termine par renderWaitingMusicPlaylist().
 */
Meetings.prototype.updateWaitingMusicControls = function() {
  const title = document.getElementById("meeting-waiting-music-title");
  if (title) title.textContent = this.waitingMusicTitle || "Aucune musique s\u00E9lectionn\u00E9e";
  const hasTracks = (this.waitingMusicTracks || []).length > 0;

  const toggle = document.getElementById("meeting-waiting-music-toggle");
  if (toggle) {
    toggle.disabled = !hasTracks;
    toggle.classList.toggle(
      "playing",
      !!(this.waitingMusicLocallyEnabled && !this.waitingMusicLocallyPaused && !this.waitingMusicBlocked),
    );
    if (this.waitingMusicBlocked) {
      toggle.textContent = "\uD83D\uDD0A Activer la musique";
    } else if (this.waitingMusicLocallyEnabled && !this.waitingMusicLocallyPaused) {
      toggle.textContent = "\u23F8 Pause (chez moi)";
    } else {
      toggle.textContent = "\u25B6\uFE0E Reprendre la musique";
    }
  }

  const hostStop = document.getElementById("meeting-waiting-music-stop-all");
  if (hostStop) hostStop.disabled = !hasTracks;
  const hostStopLocal = document.getElementById("meeting-waiting-music-stop-local");
  if (hostStopLocal) hostStopLocal.disabled = !hasTracks || !(this.waitingMusicLocallyEnabled || this.waitingMusicLocallyPaused);

  const trackPos = document.getElementById("waiting-music-track-pos");
  if (trackPos && hasTracks) {
    trackPos.textContent = `${(this.waitingMusicTrackIndex || 0) + 1}/${this.waitingMusicTracks.length}`;
  }
  const volume = document.getElementById("waiting-music-volume");
  if (volume && document.activeElement !== volume) {
    volume.value = String(typeof this.waitingMusicVolume === "number" ? this.waitingMusicVolume : 1);
  }

  // \u00C9tat visible : en pause / bloqu\u00E9, la barre de progression se fige mais ne
  // donne pas la fausse impression que la musique tourne.
  const status = document.getElementById("waiting-music-status");
  if (status) {
    status.classList.toggle("waiting-music-blocked", !!this.waitingMusicBlocked);
    if (!hasTracks) {
      status.textContent = "";
    } else if (this.waitingMusicBlocked) {
      status.textContent = "Lecture bloqu\u00E9e par le navigateur \u2014 appuyez sur \u00AB Activer la musique \u00BB";
    } else if (this.waitingMusicLocallyPaused) {
      status.textContent = "Musique en pause chez vous";
    } else {
      status.textContent = "Musique en cours (chez vous et chez les participants en attente)";
    }
  }
  this.renderWaitingMusicPlaylist();
};

// Rend la playlist dans le(s) conteneur(s) pr\u00E9sents \u00E0 l'\u00E9cran (h\u00F4te uniquement
// en \u00E9dition, participants en lecture seule).
/**
 * renderWaitingMusicPlaylist() - Regenerate la liste <li> de la playlist dans #waiting-music-playlist.
 * Vide le conteneur si aucune piste. Marque la piste courante (classe "now-playing", icone fa-music
 * animee si lecture locale en cours). Cote hote (presence de #waiting-music-file) ajoute les boutons
 * up/down/remove (data-music-action, fleches desactivees aux bornes). Noms echappes via
 * window.escapeHtml. La liaison des clics est faite par _bindWaitingMusicPlaylist.
 */
Meetings.prototype.renderWaitingMusicPlaylist = function() {
  const list = document.getElementById("waiting-music-playlist");
  if (!list) return;
  const tracks = this.waitingMusicTracks || [];
  if (!tracks.length) {
    list.innerHTML = "";
    return;
  }
  const isEditableHost = !!document.getElementById("waiting-music-file");
  list.innerHTML = tracks.map((track, index) => `
    <li class="waiting-music-track${index === (this.waitingMusicTrackIndex || 0) ? " now-playing" : ""}"
        data-music-index="${index}">
      ${index === (this.waitingMusicTrackIndex || 0) && this.waitingMusicLocallyEnabled && !this.waitingMusicLocallyPaused
        ? '<i class="fa-solid fa-music fa-beat" style="color:#00a884"></i> '
        : `<span class="waiting-music-index">${index + 1}</span> `}
      <span class="waiting-music-track-name" title="${window.escapeHtml(track.name || "")}">${window.escapeHtml(track.name || "Morceau")}</span>
      ${isEditableHost ? `
        <button type="button" class="waiting-music-track-btn" data-music-action="up" aria-label="Monter" ${index === 0 ? "disabled" : ""}><i class="fa-solid fa-arrow-up"></i></button>
        <button type="button" class="waiting-music-track-btn" data-music-action="down" aria-label="Descendre" ${index === tracks.length - 1 ? "disabled" : ""}><i class="fa-solid fa-arrow-down"></i></button>
        <button type="button" class="waiting-music-track-btn" data-music-action="remove" aria-label="Retirer"><i class="fa-solid fa-trash-can"></i></button>
      ` : ""}
    </li>`).join("");
};

/**
 * _bindWaitingMusicPlaylist(list) - Branche une seule fois les clics sur la liste de la playlist.
 * Pose list.dataset.bound = "1" pour eviter les doublons d'ecouteurs. Boutons data-music-action :
 * up/down -> moveWaitingTrack(index, -1 ou 1), remove -> removeWaitingTrack(index). Tap sur une
 * ligne autre que la piste courante : waitingMusicTrackIndex = index puis playWaitingMusicLocally(0)
 * pour la lire immediatement.
 */
Meetings.prototype._bindWaitingMusicPlaylist = function(list) {
  if (!list || list.dataset.bound) return;
  list.dataset.bound = "1";
  list.addEventListener("click", (event) => {
    const item = event.target.closest("[data-music-index]");
    if (!item) return;
    const index = Number(item.dataset.musicIndex);
    const action = event.target.closest("[data-music-action]")?.dataset.musicAction;
    if (action) {
      if (action === "up") this.moveWaitingTrack(index, -1);
      if (action === "down") this.moveWaitingTrack(index, 1);
      if (action === "remove") this.removeWaitingTrack(index);
      event.stopPropagation();
      return;
    }
    // Tap sur un morceau : le lire imm\u00E9diatement
    if (index !== this.waitingMusicTrackIndex) {
      this.waitingMusicTrackIndex = index;
      this.playWaitingMusicLocally(0);
    }
  });
};

// R\u00E9ordonner (h\u00F4te) : d\u00E9placer le morceau et diffuser la nouvelle playlist
/**
 * moveWaitingTrack(index, direction) - (Hote) Echange le morceau index avec son voisin (direction -1 ou +1).
 * Recalcule waitingMusicTrackIndex en retrouvant dans la playlist le dataUrl actuellement charge dans
 * waitingMusicAudio.src (fallback 0). Sortie sans effet si playlist vide ou cible hors bornes.
 * Puis _broadcastWaitingMusicPlaylist() (diffusion aux participants) et updateWaitingMusicControls().
 */
Meetings.prototype.moveWaitingTrack = function(index, direction) {
  const tracks = this.waitingMusicTracks;
  if (!Array.isArray(tracks) || !tracks.length) return;
  const target = index + direction;
  if (target < 0 || target >= tracks.length) return;
  [tracks[index], tracks[target]] = [tracks[target], tracks[index]];
  this.waitingMusicTrackIndex = tracks.indexOf(
    tracks.find((t) => t.dataUrl === (this.waitingMusicAudio?.src || tracks[0].dataUrl)),
  );
  if (this.waitingMusicTrackIndex < 0) this.waitingMusicTrackIndex = 0;
  this._broadcastWaitingMusicPlaylist();
  this.updateWaitingMusicControls();
};

/**
 * removeWaitingTrack(index) - (Hote) Retire le morceau index de waitingMusicTracks et rediffuse.
 * Si la playlist devient vide : _destroyWaitingMusicNode(), champs reinitialises, titre "Aucune
 * musique selectionnee", _broadcastWaitingMusicStop(). Si le morceau supprime etait en lecture :
 * recale waitingMusicTrackIndex, detruit le noeud et relance playWaitingMusicLocally(0) si la lecture
 * etait active. Sinon simple splice puis _broadcastWaitingMusicPlaylist() et updateWaitingMusicControls().
 */
Meetings.prototype.removeWaitingTrack = function(index) {
  const tracks = this.waitingMusicTracks;
  if (!Array.isArray(tracks) || !tracks.length) return;
  const removedDataUrl = tracks[index]?.dataUrl;
  tracks.splice(index, 1);
  if (!tracks.length) {
    this._destroyWaitingMusicNode();
    this.waitingMusicTracks = [];
    this.waitingMusicTrackIndex = 0;
    this.waitingMusicDataUrl = null;
    this.waitingMusicTitle = "Aucune musique s\u00E9lectionn\u00E9e";
    this._broadcastWaitingMusicStop();
    this.updateWaitingMusicControls();
    return;
  }
  const currentNode = this.waitingMusicAudio;
  if (currentNode && removedDataUrl && currentNode.src === removedDataUrl) {
    this.waitingMusicTrackIndex = Math.min(index, tracks.length - 1);
    this._destroyWaitingMusicNode();
    if (this.waitingMusicLocallyEnabled && !this.waitingMusicLocallyPaused) {
      this.playWaitingMusicLocally(0);
    }
  }
  this._broadcastWaitingMusicPlaylist();
  this.updateWaitingMusicControls();
};

// Diffuse la playlist \u00E0 jour aux participants (h\u00F4te).
// NOUVEAU : passe par HTTP (binaire brut) au lieu de messages WS g\u00E9ants qui
// saturaient le socket. Repli legacy : si le serveur ne conna\u00EEt pas encore les
// routes d'upload (ancien d\u00E9ploiement), on renvoie l'ancien message WS.
/**
 * _broadcastWaitingMusicPlaylist() - (Hote) Diffuse la playlist courante aux participants.
 * Avec meetingPendingMeetingId : passe par HTTP via _uploadWaitingMusicPlaylist (payload binaire leger).
 * Sans meetingId (reunion pas encore creee) : repli direct sur le canal WS legacy via
 * _broadcastWaitingMusicPlaylistLegacy. Sans piste, ne fait rien.
 */
Meetings.prototype._broadcastWaitingMusicPlaylist = function() {
  if (!this.waitingMusicTracks?.length) return;
  if (this.meetingPendingMeetingId) {
    this._uploadWaitingMusicPlaylist(this.meetingPendingMeetingId);
    return;
  }
  // Sans meetingId (r\u00E9union pas encore cr\u00E9\u00E9e), l'ancien canal WS est le seul.
  this._broadcastWaitingMusicPlaylistLegacy();
};

// Canal historique (dataUrls en WS) \u2014 uniquement en repli.
/**
 * _broadcastWaitingMusicPlaylistLegacy() - Repli historique : envoie la playlist en dataUrls base64 dans la WebSocket.
 * Annule et affiche un toast si le total depasse 4 Mo (socket sature). Sinon envoie
 * sendSignal({ type: "meeting-waiting-music-set", meetingId: meetingPendingMeetingId,
 * syncAt: Date.now() + clockOffset, tracks: [{ dataUrl, name }] }). Utilisee si l'upload HTTP
 * echoue (ancien deploiement) ou si la reunion n'a pas encore d'id.
 */
Meetings.prototype._broadcastWaitingMusicPlaylistLegacy = function() {
  if (!this.waitingMusicTracks?.length) return;
  const approxBytes = this.waitingMusicTracks.reduce((s, t) => s + (t.dataUrl || "").length, 0);
  if (approxBytes > 4 * 1024 * 1024) {
    console.warn("[MEETING] Playlist musique trop lourde pour la WebSocket ("
      + Math.round(approxBytes / 1048576) + " Mo) \u2014 diffusion annul\u00E9e (utilise la mont\u00E9e HTTP)");
    this.showCallToast("Musique trop lourde pour le canal de repli");
    return;
  }
  this.sendSignal({
    type: "meeting-waiting-music-set",
    meetingId: this.meetingPendingMeetingId,
    syncAt: Date.now() + (this.clockOffset || 0),
    tracks: this.waitingMusicTracks.map((t) => ({ dataUrl: t.dataUrl, name: t.name })),
  });
};

// dataURL -> ArrayBuffer (pour l'upload binaire HTTP).
/**
 * _dataUrlToBytes(dataUrl) - Decode une dataURL base64 en ArrayBuffer binaire.
 * Simple fetch(dataUrl) puis response.arrayBuffer() : evite de transporter le morceau en base64
 * dans les messages WebSocket. Utilise par _uploadWaitingMusicPlaylist pour POSTer les octets au
 * serveur. Retour : Promise<ArrayBuffer>.
 */
Meetings.prototype._dataUrlToBytes = async function(dataUrl) {
  const response = await fetch(dataUrl);
  return response.arrayBuffer();
};

// T\u00E9l\u00E9verse la playlist courante (dataUrls locaux) vers le serveur en HTTP,
// puis la finalise : le serveur la diffuse en payload l\u00E9ger aux visiteurs.
// Ne JAMAIS jeter d'erreur bloquante : la musique est un confort, pas vital.
/**
 * _uploadWaitingMusicPlaylist(meetingId) - Televerse chaque morceau en HTTP binaire puis finalise la diffusion.
 * Pour chaque piste : POST des octets sur {HTTP_SERVER_URL}/api/meeting/{meetingId}/waiting-music-upload
 * (query: userId, token, name, mime extraite de la dataURL, Content-Type octet-stream). Puis POST
 * .../waiting-music-finalize pour declencher la diffusion legere aux visiteurs. Sur echec (upload ou
 * finalize) : repli _broadcastWaitingMusicPlaylistLegacy. Sans meetingId ni piste : no-op.
 */
Meetings.prototype._uploadWaitingMusicPlaylist = async function(meetingId) {
  const tracks = (this.waitingMusicTracks || []).filter((t) => t && t.dataUrl);
  if (!meetingId || !tracks.length) return;
  const base = (CallManager.HTTP_SERVER_URL || "").replace(/\/$/, "");
  for (let i = 0; i < tracks.length; i++) {
    const track = tracks[i];
    try {
      console.log(`\u2B06\uFE0F [MEETING] Musique ${i + 1}/${tracks.length} \u2014 t\u00E9l\u00E9versement de \u00AB ${track.name} \u00BB\u2026`);
      const bytes = await this._dataUrlToBytes(track.dataUrl);
      const query = new URLSearchParams({
        userId: this.myId || "",
        token: this.authToken || "",
        name: track.name || "Musique d'attente",
        mime: /^data:(audio\/[a-zA-Z0-9.+-]+);/.exec(track.dataUrl)?.[1] || "audio/mpeg",
      });
      const url = `${base}/api/meeting/${encodeURIComponent(meetingId)}/waiting-music-upload?${query.toString()}`;
      const response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream" },
        body: bytes,
      });
      if (!response.ok) {
        const errText = await response.json().catch(() => ({}));
        throw new Error(errText.error || `HTTP ${response.status}`);
      }
      console.log(`\u2705 [MEETING] Musique ${i + 1}/${tracks.length} t\u00E9l\u00E9vers\u00E9e (${bytes.byteLength} octets)`);
    } catch (error) {
      console.warn(`[MEETING] \u00C9chec t\u00E9l\u00E9versement \u00AB ${track.name} \u00BB, repli WS legacy :`, error);
      // Repli : ancien canal si le d\u00E9ploiement serveur n'a pas les routes.
      this._broadcastWaitingMusicPlaylistLegacy();
      return;
    }
  }
  try {
    const query = new URLSearchParams({ userId: this.myId || "", token: this.authToken || "" });
    const response = await fetch(`${base}/api/meeting/${encodeURIComponent(meetingId)}/waiting-music-finalize?${query.toString()}`, { method: "POST" });
    if (!response.ok) {
      const errText = await response.json().catch(() => ({}));
      throw new Error(errText.error || `HTTP ${response.status}`);
    }
    console.log(`\uD83C\uDFA7 [MEETING] Musique d'attente finalis\u00E9e (${tracks.length} morceau(x)) \u2014 diffusion aux visiteurs`);
  } catch (error) {
    console.warn("[MEETING] \u00C9chec finalisation musique, repli WS legacy :", error);
    this._broadcastWaitingMusicPlaylistLegacy();
  }
};

// Arr\u00EAte la musique chez tout le monde (h\u00F4te) \u2014 y compris chez l'h\u00F4te lui-m\u00EAme.
/**
 * stopWaitingMusicForEveryone() - (Hote) Arrete la musique d'attente chez tout le monde, lui-meme inclus.
 * Envoie sendSignal({ type: "meeting-waiting-music-stop", meetingId: meetingPendingMeetingId })
 * que le serveur retransmet aux participants, puis applique immediatement la meme purge locale via
 * _broadcastWaitingMusicStop() pour que l'hote s'arrete meme si le reseau fait defaut.
 */
Meetings.prototype.stopWaitingMusicForEveryone = function() {
  this.sendSignal({ type: "meeting-waiting-music-stop", meetingId: this.meetingPendingMeetingId });
  // Effet imm\u00E9diat local (le serveur renvoie aussi le message, mais soyons
  // certains que l'h\u00F4te s'arr\u00EAte m\u00EAme si le r\u00E9seau fait d\u00E9faut) :
  this._broadcastWaitingMusicStop();
};

// Purge locale finale : playlist effac\u00E9e + ressources lib\u00E9r\u00E9es.
/**
 * _broadcastWaitingMusicStop() - Purge LOCALE de la musique d'attente (n'envoie rien au reseau).
 * Met waitingMusicStoppedForMeeting a true, vide waitingMusicTracks et waitingMusicDataUrl, remet
 * waitingMusicTrackIndex a 0, titre "La musique a ete arretee par l'hote", detruit le noeud audio
 * (_destroyWaitingMusicNode), repasse waitingMusicLocallyEnabled et waitingMusicLocallyPaused a
 * false, puis rafraichit l'UI via updateWaitingMusicControls().
 */
Meetings.prototype._broadcastWaitingMusicStop = function() {
  this.waitingMusicStoppedForMeeting = true;
  this.waitingMusicDataUrl = null;
  this.waitingMusicTracks = [];
  this.waitingMusicTrackIndex = 0;
  this.waitingMusicTitle = "La musique a \u00E9t\u00E9 arr\u00EAt\u00E9e par l\u2019h\u00F4te";
  this._destroyWaitingMusicNode();
  this.waitingMusicLocallyEnabled = false;
  this.waitingMusicLocallyPaused = false;
  this.updateWaitingMusicControls();
};

/**
 * handleMeetingHostStarted(data) - Reagit au message serveur "meeting-host-started" (l'hote a demarre).
 * Toast "L'hote a demarre la reunion". Si deja dans la salle live (sans meetingWaitingRoomId, avec
 * groupRoomId egal a data.roomId ou roomId absent) : ferme seulement la vue d'attente et s'arrete.
 * Sinon : closeMeetingWaitingView() puis handleMeetingJoined({ meetingId, roomId, isVideo, title,
 * code, createdBy: hostId }) si data.roomId est fourni, sinon joinMeeting(meetingPendingCode).
 */
Meetings.prototype.handleMeetingHostStarted = function(data) {
  console.log("\uD83D\uDCC5 [MEETING] L'h\u00F4te a d\u00E9marr\u00E9 la r\u00E9union:", data.hostId);
  this.showCallToast("L'h\u00F4te a d\u00E9marr\u00E9 la r\u00E9union");

  // D\u00E9j\u00E0 dans la salle LIVE de la r\u00E9union (et pas en salle d'attente) : on ne
  // bouge pas \u2014 \u00E9vite de repartir en attente ou de double-rejoindre.
  const alreadyInLiveRoom = !this.meetingWaitingRoomId && this.groupRoomId
    && (!data.roomId || this.groupRoomId === data.roomId);
  if (alreadyInLiveRoom) {
    this.closeMeetingWaitingView();
    return;
  }

  // On \u00E9tait en salle d'attente : quitter PROPREMENT la salle d'attente PUIS
  // rejoindre la salle live. (Corrige le bug historique : les participants en
  // attente quittaient la salle puis restaient sur l'\u00E9cran d'accueil sans
  // jamais rejoindre la r\u00E9union.)
  this.closeMeetingWaitingView();

  if (data.roomId) {
    this.handleMeetingJoined({
      meetingId: data.meetingId,
      roomId: data.roomId,
      isVideo: data.isVideo,
      title: data.title,
      code: data.code || this.meetingPendingCode,
      createdBy: data.hostId,
    });
    return;
  }

  if (this.meetingPendingCode) {
    this.joinMeeting(this.meetingPendingCode);
  }
};

/**
 * handleMeetingError(data) - Traite le message serveur "meeting-error" (data.reason).
 * Toast "Erreur: " + reason. Reinitialise meetingCreateSubmitting, instantMeetingPending,
 * _pendingMeetingCreate (demande plus a rejouer) et pendingMeetingMediaPreferences, et annule le
 * timer meetingCreateTimeout. Ferme la salle d'attente (closeMeetingWaitingView) et l'ecran de
 * creation (closeMeetingCreatedView).
 */
Meetings.prototype.handleMeetingError = function(data) {
  console.error("\uD83D\uDCC5 [MEETING] Erreur:", data.reason);
  this.meetingCreateSubmitting = false;
  this.instantMeetingPending = false;
  // Le serveur a r\u00E9pondu explicitement : la demande n'est plus \u00E0 rejouer.
  this._pendingMeetingCreate = null;
  clearTimeout(this.meetingCreateTimeout);
  this.meetingCreateTimeout = null;
  this.pendingMeetingMediaPreferences = null;
  this.showCallToast("Erreur: " + data.reason);
  this.closeMeetingWaitingView();
  this.closeMeetingCreatedView();
};

/**
 * handleMeetingApprovalGranted(data) - L'hote a ACCEPTE la demande d'acces (message "meeting-approval-granted").
 * Passe meetingApprovalPending a false, toast "Acces accepte - connexion...", ferme la salle
 * d'attente et la previsualisation si presente, puis enchaine le flux standard via
 * handleMeetingJoined({ meetingId, roomId, isVideo, title, createdBy: data.createdBy || data.hostId })
 * qui lance l'entree dans la salle live.
 */
Meetings.prototype.handleMeetingApprovalGranted = async function(data) {
  console.log("\uD83D\uDCC5 [MEETING] Acc\u00E8s accord\u00E9:", data);
  this.meetingApprovalPending = false;
  // La phase passe \u00E0 LIVE via showMeetingScreen/handleMeetingJoined (m\u00EAme flux)
  this.showCallToast("Acc\u00E8s accept\u00E9 \u2014 connexion\u2026");
  this.closeMeetingWaitingView();
  if (typeof this.closeMeetingPreviewView === "function") {
    try { this.closeMeetingPreviewView(); } catch (e) {}
  }

  // M\u00EAme flux que handleMeetingJoined
  await this.handleMeetingJoined({
    meetingId: data.meetingId,
    roomId: data.roomId,
    isVideo: data.isVideo,
    title: data.title,
    createdBy: data.createdBy || data.hostId,
  });
};

/**
 * handleMeetingApprovalDenied(data) - L'hote a REFUSE la demande d'acces (message "meeting-approval-denied").
 * Passe meetingApprovalPending a false, toast avec data.reason (defaut "Acces refuse par l'hote"),
 * remet pendingMeetingMediaPreferences a null et ferme l'ecran de salle d'attente via
 * closeMeetingWaitingView (retour a l'etat initial, aucune tentative de reconnexion).
 */
Meetings.prototype.handleMeetingApprovalDenied = function(data) {
  console.log("\uD83D\uDCC5 [MEETING] Acc\u00E8s refus\u00E9:", data);
  this.meetingApprovalPending = false;
  this.showCallToast(data.reason || "Acc\u00E8s refus\u00E9 par l'h\u00F4te");
  this.pendingMeetingMediaPreferences = null;
  this.closeMeetingWaitingView();
};

/**
 * handleMeetingPendingApproval(data) - La demande d'acces est partie (message "meeting-pending-approval") : affiche l'ecran d'attente.
 * Passe la phase a APPROVAL (_setMeetingPhase) et met meetingApprovalPending = true pour bloquer
 * l'auto-join du compte a rebours. Toast "Demande d'acces envoyee a l'hote", fermeture de la
 * previsualisation et de la salle d'attente classiques, puis ouverture de
 * showMeetingApprovalWaitingView(data).
 */
Meetings.prototype.handleMeetingPendingApproval = function(data) {
  console.log("\uD83D\uDCC5 [MEETING] En attente d'approbation:", data);
  this._setMeetingPhase(Meetings.MEETING_PHASES.APPROVAL);
  this.meetingApprovalPending = true; // bloque l'auto-join du compte \u00E0 rebours
  this.showCallToast("Demande d'acc\u00E8s envoy\u00E9e \u00E0 l'h\u00F4te");
  // Fermer pr\u00E9visualisation / attente classique
  if (typeof this.closeMeetingPreviewView === "function") {
    try { this.closeMeetingPreviewView(); } catch (e) {}
  }
  this.closeMeetingWaitingView();
  this.showMeetingApprovalWaitingView(data);
};

/**
 * showMeetingApprovalWaitingView(data) - Affiche l'ecran plein "En attente de l'hote" pendant l'arbitrage d'acces.
 * Detruit d'abord une eventuelle vue d'attente precedente (this.meetingWaitingView). Insere dans
 * body la vue #meeting-approval-view (fond #202124, bouton retour -> closeMeetingWaitingView,
 * icone user-shield, titre de la reunion, spinner CSS "spin", bouton Annuler) et stocke le noeud
 * dans this.meetingApprovalView. Aucun reseau : la sortie se fera par approval-granted/denied ou annulation.
 */
Meetings.prototype.showMeetingApprovalWaitingView = function(data) {
  if (this.meetingWaitingView) {
    try { this.meetingWaitingView.remove(); } catch (e) {}
    this.meetingWaitingView = null;
  }

  const title = data.title || "la r\u00E9union";
  const html = `
    <div class="view-container meeting-waiting-view active" id="meeting-approval-view">
      <div class="app-container" style="background:#202124;">
        <div class="header" style="background:transparent;">
          <button class="icon-btn-top" onclick="window.closeMeetingWaitingView()">
            <i class="fa-solid fa-arrow-left"></i>
          </button>
          <div class="contact-info">
            <div class="contact-name">Acc\u00E8s en attente</div>
          </div>
          <div style="width:40px;"></div>
        </div>
        <div style="flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:24px;padding:24px;text-align:center;">
          <div style="width:96px;height:96px;border-radius:50%;background:#3c4043;display:flex;align-items:center;justify-content:center;">
            <i class="fa-solid fa-user-shield" style="font-size:40px;color:#8ab4f8;"></i>
          </div>
          <div>
            <div style="font-size:18px;font-weight:500;color:#e8eaed;margin-bottom:8px;">En attente de l'h\u00F4te</div>
            <div style="font-size:14px;color:#9aa0a6;line-height:1.5;">
              Votre demande pour rejoindre <strong style="color:#e8eaed;">${title}</strong> a \u00E9t\u00E9 envoy\u00E9e.<br>
              Vous entrerez automatiquement d\u00E8s que l'h\u00F4te aura accept\u00E9.
            </div>
          </div>
          <div style="width:32px;height:32px;border:3px solid #3c4043;border-top-color:#8ab4f8;border-radius:50%;animation:spin 1s linear infinite;"></div>
          <button onclick="window.closeMeetingWaitingView()"
                  style="width:100%;max-width:280px;padding:14px;background:#3c4043;border:none;border-radius:24px;color:#e8eaed;font-size:15px;cursor:pointer;">
            Annuler
          </button>
        </div>
      </div>
    </div>
    <style>@keyframes spin{to{transform:rotate(360deg)}}</style>
  `;
  document.body.insertAdjacentHTML("beforeend", html);
  this.meetingApprovalView = document.getElementById("meeting-approval-view");
};

/**
 * handleMeetingPendingRequest(data) - (Hote) Recoit une nouvelle demande d'acces d'un participant.
 * Ajoute { meetingId, userId, displayName, title } au panneau via _addPendingApprovalRequest
 * (le badge compte les demandes), toast "X demande a rejoindre" (nom echappe via window.escapeHtml),
 * puis ouvre la modale showPendingRequestDialog(data) - meme si l'hote est deja dans la reunion.
 */
Meetings.prototype.handleMeetingPendingRequest = function(data) {
  console.log("\uD83D\uDCC5 [MEETING] Demande d'acc\u00E8s re\u00E7ue:", data);
  // Ajouter \u00E0 la liste d\u00E9roulante des demandes en attente (badge + panneau)
  this._addPendingApprovalRequest({
    meetingId: data.meetingId,
    userId: data.userId,
    displayName: data.displayName || data.userId,
    title: data.title || "",
  });
  this.showCallToast(`${window.escapeHtml(data.displayName || data.userId || "Participant")} demande \u00E0 rejoindre`);
  // Toujours afficher le dialogue, m\u00EAme si l'h\u00F4te est d\u00E9j\u00E0 dans la r\u00E9union
  this.showPendingRequestDialog(data);
};

/**
 * handleMeetingPendingRequestsList(data) - Rattrapage serveur des demandes stockees pendant l'absence de l'hote.
 * data = { meetingId, title, requests: [{userId, displayName, requestedAt}] }. Injecte chaque
 * demande dans meetingPendingRequests via _addPendingApprovalRequest (doublons filtres), toast
 * "N demande(s) d'acces en attente - appuie sur le badge" si non vide, puis rafraichit le badge et
 * le panneau via _renderPendingApprovalRequestsUI().
 */
Meetings.prototype.handleMeetingPendingRequestsList = function(data) {
  console.log("\uD83D\uDCC5 [MEETING] Rattrapage demandes en attente:", (data.requests || []).length);
  const requests = Array.isArray(data.requests) ? data.requests : [];
  requests.forEach((req) => {
    this._addPendingApprovalRequest({
      meetingId: data.meetingId,
      userId: req.userId,
      displayName: req.displayName || req.userId,
      title: data.title || "",
    });
  });
  if (requests.length) {
    this.showCallToast(`\uD83D\uDCCB ${requests.length} demande(s) d'acc\u00E8s en attente \u2014 appuie sur le badge`);
  }
  this._renderPendingApprovalRequestsUI();
};

/**
 * _addPendingApprovalRequest(request) - Ajoute une demande d'acces a meetingPendingRequests sans doublon.
 * Ignore si request est sans userId ou meetingId, ou si une entree avec le meme couple
 * (userId, meetingId) existe deja. Sinon pousse la demande et relance _renderPendingApprovalRequestsUI()
 * pour mettre a jour le badge flottant et le panneau.
 */
Meetings.prototype._addPendingApprovalRequest = function(request) {
  if (!request || !request.userId || !request.meetingId) return;
  this.meetingPendingRequests = this.meetingPendingRequests || [];
  if (this.meetingPendingRequests.some((r) => r.userId === request.userId && r.meetingId === request.meetingId)) {
    return; // d\u00E9j\u00E0 list\u00E9e
  }
  this.meetingPendingRequests.push(request);
  this._renderPendingApprovalRequestsUI();
};

/**
 * _removePendingApprovalRequest(meetingId, userId) - Retire la demande correspondante de meetingPendingRequests.
 * Filtre l'entree au couple (userId, meetingId) apres acceptation ou refus, puis relance
 * _renderPendingApprovalRequestsUI() : le badge et le panneau sont reconstruits et supprimes
 * totalement si la liste devient vide.
 */
Meetings.prototype._removePendingApprovalRequest = function(meetingId, userId) {
  this.meetingPendingRequests = (this.meetingPendingRequests || [])
    .filter((r) => !(r.userId === userId && r.meetingId === meetingId));
  this._renderPendingApprovalRequestsUI();
};

/**
 * _renderPendingApprovalRequestsUI() - Redessine le badge flottant et le panneau des demandes d'acces (injectes dans body).
 * Liste vide : supprime #pending-requests-badge et #pending-requests-panel. Sinon cree/actualise
 * le badge "Demandes N" (bouton -> togglePendingRequestsPanel) et reconstruit entierement le
 * panneau en conservant son etat ouvert (classe "active") ; chaque ligne porte data-pr-user /
 * data-pr-meeting et des boutons approve/deny branches sur approveMeetingRequest /
 * rejectMeetingRequest. Noms et titres echappes via window.escapeHtml.
 */
Meetings.prototype._renderPendingApprovalRequestsUI = function() {
  const requests = this.meetingPendingRequests || [];
  let badge = document.getElementById("pending-requests-badge");

  if (!requests.length) {
    if (badge) badge.remove();
    const panel = document.getElementById("pending-requests-panel");
    if (panel) panel.remove();
    return;
  }

  if (!badge) {
    badge = document.createElement("button");
    badge.id = "pending-requests-badge";
    badge.type = "button";
    badge.addEventListener("click", () => this.togglePendingRequestsPanel());
    document.body.appendChild(badge);
  }
  badge.innerHTML = `<i class="fa-solid fa-user-clock"></i> Demandes <span class="pending-badge-count">${requests.length}</span>`;

  // Panneau : re-render complet \u00E0 chaque changement
  let panel = document.getElementById("pending-requests-panel");
  const isOpen = !!(panel && panel.classList.contains("active"));
  if (panel) panel.remove();
  panel = document.createElement("div");
  panel.id = "pending-requests-panel";
  if (isOpen) panel.classList.add("active");
  panel.innerHTML = `
    <div class="pending-requests-head">Demandes d'acc\u00E8s en attente (${requests.length})</div>
    ${requests.map((req) => `
      <div class="pending-request-item" data-pr-user="${window.escapeHtml(req.userId || "")}" data-pr-meeting="${window.escapeHtml(req.meetingId || "")}">
        <div class="pending-request-info">
          <span class="pending-request-name">${window.escapeHtml(req.displayName || req.userId)}</span>
          <span class="pending-request-title">${window.escapeHtml(req.title || "")}</span>
        </div>
        <div class="pending-request-actions">
          <button type="button" class="pending-request-accept" data-pr-action="approve"><i class="fa-solid fa-check"></i></button>
          <button type="button" class="pending-request-deny" data-pr-action="deny"><i class="fa-solid fa-times"></i></button>
        </div>
      </div>`).join("")}
  `;
  panel.addEventListener("click", (event) => {
    const action = event.target.closest("[data-pr-action]")?.dataset.prAction;
    if (!action) return;
    const item = event.target.closest("[data-pr-user]");
    if (!item) return;
    const userId = item.dataset.prUser;
    const meetingId = item.dataset.prMeeting;
    if (action === "approve") this.approveMeetingRequest(meetingId, userId);
    else this.rejectMeetingRequest(meetingId, userId);
  });
  document.body.appendChild(panel);
};

/**
 * togglePendingRequestsPanel() - Bascule l'affichage du panneau des demandes en attente.
 * Ajoute ou retire simplement la classe "active" sur #pending-requests-panel (cree par
 * _renderPendingApprovalRequestsUI). No-op silencieux si le panneau n'existe pas.
 */
Meetings.prototype.togglePendingRequestsPanel = function() {
  const panel = document.getElementById("pending-requests-panel");
  if (panel) panel.classList.toggle("active");
};

/**
 * handleMeetingKicked(data) - Expulsion de la reunion (message serveur "meeting-kicked").
 * Toast avec data.reason (defaut "Vous avez ete retire de la reunion"). Remet a zero le chat
 * (meetingChat.reset) et la liste des participants (meetingParticipants.reset), quitte la salle si
 * groupRoomId ou groupIsMeeting via endGroupCall (peers WebRTC et medias liberes), ferme l'ecran
 * reunion (closeMeetingScreen) puis remise a zero complete via resetMeetingState.
 */
Meetings.prototype.handleMeetingKicked = function(data) {
  console.log("\uD83D\uDCC5 [MEETING] Expuls\u00E9 de la r\u00E9union:", data);
  this.showCallToast(data.reason || "Vous avez \u00E9t\u00E9 retir\u00E9 de la r\u00E9union");
  // Nettoyage complet : apreinte h\u00F4te effac\u00E9e, panneaux ferm\u00E9s, m\u00E9dias lib\u00E9r\u00E9s
  this.meetingChat?.reset?.();
  this.meetingParticipants?.reset?.();
  if (this.groupRoomId || this.groupIsMeeting) {
    try {
      this.endGroupCall(undefined);
    } catch (e) { console.warn("kicked cleanup:", e); }
  }
  this.closeMeetingScreen();
  // \u00C9TAT CENTRALIS\u00C9 : tous les champs + timers + musique en un seul appel
  this.resetMeetingState();
};

/**
 * endGroupCall(message) - Quitte la salle de groupe en cours avec nettoyage complet.
 * Envoie sendSignal({ type: "group-leave", roomId: groupRoomId }) si une salle existe, passe
 * groupIsMeeting a false et groupIsLeaving a true, arrete le timer (stopMeetingTimer) et ferme
 * l'ecran reunion. Remet chat et participants a zero, puis libere peers WebRTC, tuiles, medias et
 * timers via leaveGroupCall(message) ou, a defaut, closeAllGroupPeers + stop des tracks de
 * groupLocalStream. pendingMeetingMediaPreferences remis a null ; erreurs logguees sans bloquer.
 */
Meetings.prototype.endGroupCall = function(message) {
  if (this.groupRoomId) {
    this.sendSignal({ type: "group-leave", roomId: this.groupRoomId });
  }
  this.groupIsMeeting = false;
  this.groupIsLeaving = true;
  this.stopMeetingTimer?.();
  this.closeMeetingScreen();
  // Fermer les panneaux chat/participants et \u00E9viter les r\u00E9sidus d'\u00E9tat
  this.meetingChat?.reset?.();
  this.meetingParticipants?.reset?.();
  try {
    if (typeof this.leaveGroupCall === "function") {
      // lib\u00E8re peers WebRTC, tuiles, m\u00E9dias, timers et interfaces d'appel
      this.leaveGroupCall(typeof message === "string" ? message : undefined);
    } else {
      if (typeof this.closeAllGroupPeers === "function") this.closeAllGroupPeers();
      if (this.groupLocalStream) {
        this.groupLocalStream.getTracks().forEach((track) => track.stop());
        this.groupLocalStream = null;
      }
      if (this.groupRoomId) this.groupRoomId = null;
    }
  } catch (e) {
    console.warn("endGroupCall cleanup:", e);
  }
  this.pendingMeetingMediaPreferences = null;
};

/**
 * showPendingRequestDialog(data) - (Hote) Affiche la modale "Demande d'acces" pour une demande entrante.
 * Detruit une modale precedente puis cree .pending-request-dialog (id #pending-request-dialog,
 * z-index 5000) : overlay et croix -> closePendingRequestDialog, boutons Refuser / Accepter ->
 * window.rejectMeetingRequest / window.approveMeetingRequest avec (data.meetingId, data.userId).
 * Stocke la reference dans this.pendingRequestDialog et applique la classe "active" apres 10 ms
 * pour l'animation d'entree.
 */
Meetings.prototype.showPendingRequestDialog = function(data) {
  // Toujours recr\u00E9er avec les bonnes donn\u00E9es (nouvelle demande)
  if (this.pendingRequestDialog) {
    try { this.pendingRequestDialog.remove(); } catch (e) {}
    this.pendingRequestDialog = null;
  }

  const dialog = document.createElement("div");
  dialog.className = "pending-request-dialog";
  dialog.id = "pending-request-dialog";
  dialog.style.zIndex = "5000";
  dialog.innerHTML = `
    <div class="dialog-overlay" data-close-pending></div>
    <div class="dialog-content">
      <div class="dialog-header">
        <h3>Demande d'acc\u00E8s</h3>
        <button class="dialog-close" data-close-pending aria-label="Fermer">
          <i class="fa-solid fa-times"></i>
        </button>
      </div>
      <div class="dialog-body">
        <p>${window.escapeHtml(data.displayName || data.userId || "Participant")} souhaite rejoindre la r\u00E9union "${window.escapeHtml(data.title || "R\u00e9union")}"</p>
      </div>
      <div class="dialog-footer">
        <button class="btn-secondary" data-request-action="reject">
          Refuser
        </button>
        <button class="btn-primary" data-request-action="approve">
          Accepter
        </button>
      </div>
    </div>
  `;

  dialog.querySelector("[data-close-pending]").addEventListener("click", () => this.closePendingRequestDialog());
  dialog.querySelector("[data-request-action=reject]").addEventListener("click", () => window.rejectMeetingRequest(data.meetingId, data.userId));
  dialog.querySelector("[data-request-action=approve]").addEventListener("click", () => window.approveMeetingRequest(data.meetingId, data.userId));
  document.body.appendChild(dialog);
  this.pendingRequestDialog = dialog;
  setTimeout(() => dialog.classList.add("active"), 10);
};

/**
 * closePendingRequestDialog() - Ferme la modale de demande d'acces avec animation.
 * Retire la classe "active" de this.pendingRequestDialog puis supprime le noeud du DOM et met la
 * reference a null apres 300 ms (duree de la transition de sortie). No-op si aucune modale ouverte.
 */
Meetings.prototype.closePendingRequestDialog = function() {
  if (this.pendingRequestDialog) {
    this.pendingRequestDialog.classList.remove("active");
    setTimeout(() => {
      if (this.pendingRequestDialog) {
        this.pendingRequestDialog.remove();
        this.pendingRequestDialog = null;
      }
    }, 300);
  }
};

/**
 * approveMeetingRequest(meetingId, userId) - (Hote) ACCEPTE une demande d'acces.
 * Envoie sendSignal({ type: "meeting-approve", meetingId, userId }) ; le serveur fera entrer
 * l'invite en salle d'attente ou directement dans la salle live si la reunion est deja demarree.
 * Retire ensuite la demande du panneau (_removePendingApprovalRequest), ferme la modale
 * (closePendingRequestDialog) et toast "Demande acceptee".
 */
Meetings.prototype.approveMeetingRequest = function(meetingId, userId) {
  this.sendSignal({
    type: "meeting-approve",
    meetingId,
    userId,
  });
  this._removePendingApprovalRequest(meetingId, userId);
  this.closePendingRequestDialog();
  this.showCallToast("Demande accept\u00E9e");
};

/**
 * rejectMeetingRequest(meetingId, userId) - (Hote) REFUSE une demande d'acces.
 * Envoie sendSignal({ type: "meeting-reject", meetingId, userId }) ; l'invite recevra
 * meeting-approval-denied (toast + retour a l'etat initial). Retire la demande du panneau
 * (_removePendingApprovalRequest), ferme la modale (closePendingRequestDialog) et toast
 * "Demande refusee".
 */
Meetings.prototype.rejectMeetingRequest = function(meetingId, userId) {
  this.sendSignal({
    type: "meeting-reject",
    meetingId,
    userId,
  });
  this._removePendingApprovalRequest(meetingId, userId);
  this.closePendingRequestDialog();
  this.showCallToast("Demande refus\u00E9e");
};

/**
 * handleMeetingParticipantJoined(data) - Un participant est entre dans la salle (message "participant-joined").
 * Met a jour le roster via window.meetingParticipants.updateParticipant(data.userId, "JOINED"),
 * toast "<userId> a rejoint la reunion", puis recalcule l'affichage du compteur avec
 * updateMeetingParticipantCount(). Signal de presence uniquement, aucun flux WebRTC ici.
 */
Meetings.prototype.handleMeetingParticipantJoined = function(data) {
  console.log("\uD83D\uDCC5 [MEETING] Participant rejoint:", data);
  if (window.meetingParticipants) {
    meetingParticipants.updateParticipant(data.userId, "JOINED");
  }
  this.showCallToast(`${data.userId} a rejoint la r\u00E9union`);
  this.updateMeetingParticipantCount();
};

/**
 * handleMeetingParticipantLeft(data) - Un participant est sorti de la salle (message "participant-left").
 * Met a jour le roster via window.meetingParticipants.updateParticipant(data.userId, "LEFT"),
 * toast "<userId> a quitte la reunion", puis recalcule l'affichage du compteur avec
 * updateMeetingParticipantCount().
 */
Meetings.prototype.handleMeetingParticipantLeft = function(data) {
  console.log("\uD83D\uDCC5 [MEETING] Parti:", data);
  if (window.meetingParticipants) {
    meetingParticipants.updateParticipant(data.userId, "LEFT");
  }
  this.showCallToast(`${data.userId} a quitt\u00E9 la r\u00E9union`);
  this.updateMeetingParticipantCount();
};

/**
 * handleMeetingParticipantState(data) - Un participant a change d'etat (message "participant-state") : met a jour sa tuile.
 * Format courant : data.state est un objet { micEnabled, camEnabled, screenSharing } ->
 * meetingParticipants.updateParticipantMedia(data.userId, data.state). Format ancien : data.state
 * est une chaine brute -> updateParticipant(data.userId, data.state). Ignore les messages sans
 * data.userId ou si le module participants n'est pas charge.
 */
Meetings.prototype.handleMeetingParticipantState = function(data) {
  console.log("\uD83D\uDCC5 [MEETING] \u00C9tat participant:", data);
  if (!data || !data.userId) return;
  if (!window.meetingParticipants) return;
  // Nouveau format born\u00E9 (serveur) : objet { micEnabled, camEnabled, screenSharing }
  if (data.state && typeof data.state === "object") {
    meetingParticipants.updateParticipantMedia(data.userId, data.state);
    return;
  }
  // Ancien format (cha\u00EEne d'\u00E9tat brut) \u2014 conserv\u00E9 pour compatibilit\u00E9
  if (typeof data.state === "string") {
    meetingParticipants.updateParticipant(data.userId, data.state);
  }
};

/**
 * broadcastParticipantState(state) - Publie MON etat local (micro, camera, main levee...) a la salle.
 * Envoie sendSignal({ type: "meeting-participant-state", roomId: groupRoomId, userId: myId,
 * state }) ; les autres participants recevront "participant-state" et mettront a jour ma tuile.
 * Exemple : { micEnabled: false }. No-op si groupRoomId ou myId manquent (hors reunion).
 */
Meetings.prototype.broadcastParticipantState = function(state) {
  if (!this.groupRoomId || !this.myId) return;

  this.sendSignal({
    type: "meeting-participant-state",
    roomId: this.groupRoomId,
    userId: this.myId,
    state,
  });
};

/**
 * toggleMeetingMic() - Bouton MICRO de l'ecran reunion : coupe/reactive le micro local.
 * Delegue la bascule reelle a toggleGroupMic (logique des appels de groupe), lit le resultat
 * groupIsMuted, puis met a jour #meeting-mic-btn (classe "active", icone microphone ou
 * microphone-slash), la tuile locale via meetingParticipants.updateParticipantMedia(myId,
 * { micEnabled }) et diffuse le nouvel etat avec broadcastParticipantState({ micEnabled }).
 * No-op si le bouton est absent du DOM.
 */
Meetings.prototype.toggleMeetingMic = function() {
  const btn = document.getElementById("meeting-mic-btn");
  if (!btn) return;

  // Utilise la m\u00EAme logique que les appels de groupe
  if (typeof this.toggleGroupMic === "function") {
    this.toggleGroupMic();
  }

  const muted = !!this.groupIsMuted;
  if (muted) {
    btn.classList.remove("active");
    btn.innerHTML = '<i class="fa-solid fa-microphone-slash"></i>';
  } else {
    btn.classList.add("active");
    btn.innerHTML = '<i class="fa-solid fa-microphone"></i>';
  }

  if (window.meetingParticipants) {
    meetingParticipants.updateParticipantMedia(this.myId, { micEnabled: !muted });
  }
  this.broadcastParticipantState({ micEnabled: !muted });
};

/**
 * toggleMeetingCam() - Bouton CAMERA de l'ecran reunion : allume/eteint la camera locale (async).
 * Delegue la bascule reelle a toggleGroupCamera (ouverture/fermeture du flux video), lit le
 * resultat groupIsCamOff, puis met a jour #meeting-cam-btn (classe "active", icone video ou
 * video-slash), la tuile locale via meetingParticipants.updateParticipantMedia(myId,
 * { camEnabled }) et diffuse le nouvel etat avec broadcastParticipantState({ camEnabled }).
 * No-op si le bouton est absent du DOM.
 */
Meetings.prototype.toggleMeetingCam = async function() {
  const btn = document.getElementById("meeting-cam-btn");
  if (!btn) return;

  if (typeof this.toggleGroupCamera === "function") {
    await this.toggleGroupCamera();
  }

  const camOff = !!this.groupIsCamOff;
  if (camOff) {
    btn.classList.remove("active");
    btn.innerHTML = '<i class="fa-solid fa-video-slash"></i>';
  } else {
    btn.classList.add("active");
    btn.innerHTML = '<i class="fa-solid fa-video"></i>';
  }

  if (window.meetingParticipants) {
    meetingParticipants.updateParticipantMedia(this.myId, { camEnabled: !camOff });
  }
  this.broadcastParticipantState({ camEnabled: !camOff });
};

/**
 * leaveMeeting() - Quitte la reunion : purge la musique d'attente, sort de la salle de groupe, ferme l'ecran et reset l'etat.
 * Stoppe la musique (stopWaitingMusicLocally + _destroyWaitingMusicNode). Si groupRoomId ou groupIsMeeting :
 * appelle leaveGroupCall("Vous avez quitte la reunion"), sinon envoie le signal "group-leave" {roomId}
 * puis finishGroupCall. Enchaine stopMeetingTimer, closeMeetingScreen, meetingChat.reset,
 * meetingParticipants.reset et resetMeetingState (champs, timers, musique). Pas de message
 * "meeting-leave" dedie : la sortie passe par le mecanisme de groupe.
 */
Meetings.prototype.leaveMeeting = function() {
  // Purge musique d'attente (aucun son ne doit continuer en arri\u00E8re-plan)
  this.stopWaitingMusicLocally();
  this._destroyWaitingMusicNode();
  // Quitter proprement la salle de groupe (peers WebRTC + m\u00E9dias + signal)
  if (this.groupRoomId || this.groupIsMeeting) {
    try {
      if (typeof this.leaveGroupCall === "function") {
        this.leaveGroupCall("Vous avez quitt\u00E9 la r\u00E9union");
      } else {
        this.sendSignal({ type: "group-leave", roomId: this.groupRoomId });
        if (typeof this.finishGroupCall === "function") {
          this.finishGroupCall("Vous avez quitt\u00E9 la r\u00E9union");
        }
      }
    } catch (e) {
      console.warn("leaveMeeting cleanup:", e);
    }
  }
  this.stopMeetingTimer?.();
  this.closeMeetingScreen();
  // Fermer les panneaux chat/participants (sinon r\u00E9sidus pour la prochaine r\u00E9union)
  this.meetingChat?.reset?.();
  this.meetingParticipants?.reset?.();
  // \u00C9TAT CENTRALIS\u00C9 : tous les champs + timers + musique en un seul appel
  this.resetMeetingState();
};

/**
 * endMeetingForEveryone() - (Hote) Termine la reunion pour tous les participants puis quitte.
 * Ouvre d'abord confirmMeetingAction ("Terminer la reunion", "Voulez-vous terminer la reunion pour
 * tous les participants ?") : si refuse, sortie sans rien faire. Sinon, si this.currentMeetingId
 * existe, envoie le signal "meeting-end" {meetingId}, puis appelle leaveMeeting() (musique, salle
 * de groupe, timer, ecran, etat). Branche "Terminer pour tous" de la barre de controle.
 */
Meetings.prototype.endMeetingForEveryone = async function() {
  if (!(await this.confirmMeetingAction("Terminer la R\u00e9union", "Voulez-vous terminer la r\u00e9union pour tous les participants ?"))) {
    return;
  }

  if (this.currentMeetingId) {
    this.sendSignal({
      type: "meeting-end",
      meetingId: this.currentMeetingId,
    });
  }

  this.leaveMeeting();
};

/**
 * handleMeetingChatMessage(data) - Recoit un message de chat de reunion signale par le serveur.
 * Log la reception puis transmet data (contenu, expediteur, ids de reunion/salle) a
 * meetingChat.receiveMessage(data), qui l'insere dans le panneau chat. Ne modifie aucun champ
 * this.xxx, n'envoie aucun signal et ne touche pas au DOM lui-meme.
 */
Meetings.prototype.handleMeetingChatMessage = function(data) {
  console.log("\uD83D\uDCC5 [MEETING] Message chat re\u00E7u:", data);
  if (window.meetingChat) {
    meetingChat.receiveMessage(data);
  }
};

/**
 * showMeetingScreen(data) - Construit (ou reaffiche) l'ecran plein de reunion et passe en phase LIVE.
 * _setMeetingPhase(LIVE) ; si this.meetingScreen existe deja, se contente de rajouter "active" et la
 * classe "meeting-ui-active" au body. Sinon injecte le DOM #meeting-screen : header (titre echappe,
 * heure, boutons participants/#participant-count, chat, copie), #meeting-video-grid (rempli par
 * renderGroupGrid), overlay et picker de reactions (8 emojis), barre de controle (micro, camera,
 * partage, main, reactions, raccrocher + "Terminer pour tous" si isMeetingHost). Pose une delegation
 * de clic sur [data-meeting-action] vers meetingParticipants.show / meetingChat.show / copyMeetingCode,
 * resynchronise les boutons micro/camera selon groupIsMuted/groupIsCamOff, puis renderGroupGrid()
 * et updateMeetingParticipantCount().
 */
Meetings.prototype.showMeetingScreen = function(data) {
  console.log("\uD83D\uDCC5 [MEETING] Affichage \u00E9cran de r\u00E9union:", data);
  this._setMeetingPhase(Meetings.MEETING_PHASES.LIVE);

  if (this.meetingScreen) {
    this.meetingScreen.classList.add("active");
    document.body.classList.add("meeting-ui-active");
    // Re-affichage : resynchroniser verrou + moniteur reseau (l'ecran existe deja).
    this._updateMeetingLockUI();
    this.startNetworkQualityMonitor();
    return;
  }

  const html = `
    <div class="view-container meeting-screen" id="meeting-screen">
      <div class="meeting-container">
        <!-- Header de r\u00E9union -->
        <div class="meeting-header">
          <div class="meeting-room-info">
            <h1 class="meeting-title">${window.escapeHtml(this.currentMeetingTitle || "R\u00e9union")}</h1>
            <div class="meeting-time">${new Date().toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })}</div>
          </div>
          <div class="meeting-actions">
            ${this.isMeetingHost ? `<button class="meeting-action-btn" id="meeting-lock-btn" aria-label="Verrouiller la salle" data-meeting-action="lock" title="Verrouiller la salle">
              <i class="fa-solid fa-lock-open"></i>
            </button>` : ''}
            <span id="meeting-lock-indicator" aria-label="Salle verrouill\u00E9e" title="Salle verrouill\u00E9e par l'h\u00F4te" style="display:none">
              <i class="fa-solid fa-lock"></i>
            </span>
            <button class="meeting-action-btn" aria-label="Participants" data-meeting-action="participants" title="Participants">
              <i class="fa-solid fa-users"></i>
              <span id="participant-count">1</span>
            </button>
            <button class="meeting-action-btn" aria-label="Ouvrir le chat" data-meeting-action="chat" title="Chat">
              <i class="fa-solid fa-comment"></i>
            </button>
            <button class="meeting-action-btn" aria-label="Copier le code" data-meeting-action="copy" title="Copier le code de la r\u00E9union">
              <i class="fa-solid fa-key"></i>
            </button>
          </div>
        </div>

        <!-- Zone vid\u00E9o principale -->
        <div class="meeting-video-area" id="meeting-video-area">
          <div class="video-grid" id="meeting-video-grid">
            <!-- Rempli dynamiquement par renderGroupGrid (m\u00EAme logique que les appels de groupe) -->
          </div>
        </div>

        <!-- Overlay r\u00E9actions flottantes -->
        <div id="meeting-reaction-overlay" class="meeting-reaction-overlay" aria-hidden="true"></div>

        <!-- Barre de contr\u00F4le (plus haute, style Meet) -->
        <div class="meeting-controls meeting-controls-raised">
          <div class="meeting-time-display" id="meeting-time-display">00:00:00</div>
          <div class="meeting-control-buttons">
            <button class="meeting-control-btn active" id="meeting-mic-btn" aria-label="Activer ou couper le micro" onclick="window.toggleMeetingMic()" title="Micro">
              <i class="fa-solid fa-microphone"></i>
            </button>
            <button class="meeting-control-btn active" id="meeting-cam-btn" aria-label="Activer ou couper la cam\u00e9ra" onclick="window.toggleMeetingCam()" title="Cam\u00E9ra">
              <i class="fa-solid fa-video"></i>
            </button>
            <button class="meeting-control-btn" id="meeting-screen-btn" aria-label="Partager l\u2019\u00e9cran" onclick="window.toggleMeetingScreenShare()" title="Partager l'\u00E9cran">
              <i class="fa-solid fa-desktop"></i>
            </button>
            <button class="meeting-control-btn" id="meeting-hand-btn" aria-label="Lever ou baisser la main" onclick="window.toggleMeetingHand()" title="Lever la main">
              <i class="fa-solid fa-hand"></i>
            </button>
            <button class="meeting-control-btn" id="meeting-reaction-btn" aria-label="Afficher les r\u00e9actions" onclick="window.showMeetingReactions()" title="R\u00E9actions">
              <i class="fa-solid fa-face-smile"></i>
            </button>
            <button class="meeting-control-btn meeting-hangup" aria-label="Quitter la r\u00e9union" onclick="window.leaveMeeting()" title="Quitter">
              <i class="fa-solid fa-phone-slash"></i>
            </button>
            ${this.isMeetingHost ? `<button class="meeting-control-btn meeting-end" onclick="window.endMeetingForEveryone()" title="Terminer pour tous">
              <i class="fa-solid fa-power-off"></i>
            </button>` : ''}
          </div>
        </div>
        <!-- Picker r\u00E9actions -->
        <div id="meeting-reaction-picker" class="meeting-reaction-picker" style="display:none">
          <button type="button" onclick="window.sendMeetingReaction('\uD83D\uDC4D')">\uD83D\uDC4D</button>
          <button type="button" onclick="window.sendMeetingReaction('\uD83D\uDC4F')">\uD83D\uDC4F</button>
          <button type="button" onclick="window.sendMeetingReaction('\u2764\uFE0F')">\u2764\uFE0F</button>
          <button type="button" onclick="window.sendMeetingReaction('\uD83D\uDE02')">\uD83D\uDE02</button>
          <button type="button" onclick="window.sendMeetingReaction('\uD83D\uDE2E')">\uD83D\uDE2E</button>
          <button type="button" onclick="window.sendMeetingReaction('\uD83C\uDF89')">\uD83C\uDF89</button>
          <button type="button" onclick="window.sendMeetingReaction('\uD83D\uDD25')">\uD83D\uDD25</button>
          <button type="button" onclick="window.sendMeetingReaction('\uD83D\uDC4E')">\uD83D\uDC4E</button>
        </div>
      </div>
    </div>
  `;

  document.body.insertAdjacentHTML("beforeend", html);
  this.meetingScreen = document.getElementById("meeting-screen");
  this.meetingScreen.addEventListener("click", (event) => {
    const action = event.target.closest("[data-meeting-action]")?.dataset.meetingAction;
    if (action === "participants") window.meetingParticipants.show(this.currentMeetingId, this.groupRoomId, !!this.isMeetingHost);
    if (action === "chat") window.meetingChat.show(this.currentMeetingId, this.groupRoomId);
    if (action === "copy") this.copyMeetingCode(this.currentMeetingCode);
    if (action === "lock") this.toggleMeetingRoomLock();
  });
  this.meetingScreen.classList.add("active");
  document.body.classList.add("meeting-ui-active");
  // Verrou : resynchroniser le bouton/indicateur avec l'etat courant.
  this._updateMeetingLockUI();
  // Moniteur de qualite reseau (sans effet en mode SFU : LiveKit gere les badges).
  this.startNetworkQualityMonitor();

  const micButton = document.getElementById("meeting-mic-btn");
  if (micButton) {
    micButton.classList.toggle("active", !this.groupIsMuted);
    micButton.innerHTML = this.groupIsMuted
      ? '<i class="fa-solid fa-microphone-slash"></i>'
      : '<i class="fa-solid fa-microphone"></i>';
  }
  const cameraButton = document.getElementById("meeting-cam-btn");
  if (cameraButton) {
    cameraButton.classList.toggle("active", !this.groupIsCamOff);
    cameraButton.innerHTML = this.groupIsCamOff
      ? '<i class="fa-solid fa-video-slash"></i>'
      : '<i class="fa-solid fa-video"></i>';
  }

  // Afficher imm\u00E9diatement la grille (moi + participants d\u00E9j\u00E0 pr\u00E9sents)
  // via le m\u00EAme syst\u00E8me que les appels de groupe
  if (typeof this.renderGroupGrid === "function") {
    this.renderGroupGrid();
  }

  this.updateMeetingParticipantCount();
};

/**
 * startMeetingTimer() - Arme le chronometre de la reunion et affiche la duree ecoulee.
 * Ne fait rien si meetingTimerInterval existe deja. Memorise meetingStartTime = Date.now(), puis un
 * setInterval de 1000 ms calcule heures/minutes/secondes ecoulees et ecrit "HH:MM:SS" dans
 * #meeting-time-display. Le timer n'est annule que par stopMeetingTimer (appele par leaveMeeting
 * et closeMeetingScreen). A noter : le commentaire orphelin "Attacher la video locale" ci-dessus
 * ne decrivait pas cette fonction.
 */
Meetings.prototype.startMeetingTimer = function() {
  if (this.meetingTimerInterval) return;
  this.meetingStartTime = Date.now();

  this.meetingTimerInterval = setInterval(() => {
    const elapsed = Date.now() - this.meetingStartTime;
    const hours = Math.floor(elapsed / 3600000);
    const minutes = Math.floor((elapsed % 3600000) / 60000);
    const seconds = Math.floor((elapsed % 60000) / 1000);

    const timeDisplay = document.getElementById("meeting-time-display");
    if (timeDisplay) {
      timeDisplay.textContent = `${hours.toString().padStart(2, '0')}:${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}`;
    }
  }, 1000);
};

/**
 * maybeStartMeetingTimer() - Demarre le chronometre seulement si d'autres participants sont reellement presents.
 * Sort si groupIsMeeting est faux ou si meetingTimerInterval est deja arme. Filtre groupRoster sur
 * state "JOINED" hors this.myId : si personne d'autre, seul l'hote (isMeetingHost) lance
 * startMeetingTimer. Sinon, le chronometre demarre seulement si au moins un peer de groupPeers est
 * en connState "connected" (connexion media effectivement etablie).
 */
Meetings.prototype.maybeStartMeetingTimer = function() {
  if (!this.groupIsMeeting || this.meetingTimerInterval) return;
  const others = (this.groupRoster || []).filter(
    participant => participant?.userId !== this.myId && participant?.state === "JOINED",
  );
  if (others.length === 0) {
    if (this.isMeetingHost) this.startMeetingTimer();
    return;
  }
  const hasConnectedPeer = Array.from(this.groupPeers?.values?.() || [])
    .some(peer => peer.connState === "connected");
  if (hasConnectedPeer) this.startMeetingTimer();
};

/**
 * stopMeetingTimer() - Annule le setInterval du chronometre et remet meetingTimerInterval a null.
 * Sans effet si aucun timer n'est arme ; meetingStartTime n'est pas reinitialise. Appele par
 * leaveMeeting et closeMeetingScreen pour couper le rafraichissement de #meeting-time-display.
 */
Meetings.prototype.stopMeetingTimer = function() {
  if (this.meetingTimerInterval) {
    clearInterval(this.meetingTimerInterval);
    this.meetingTimerInterval = null;
  }
};

/**
 * closeMeetingScreen() - Ferme puis supprime le DOM de l'ecran de reunion.
 * Stoppe d'abord le chronometre (stopMeetingTimer). Si this.meetingScreen existe : retire la classe
 * "active" de l'ecran et "meeting-ui-active" du body, puis apres un setTimeout de 300 ms (transition
 * CSS) supprime le noeud #meeting-screen et remet this.meetingScreen = null.
 */
Meetings.prototype.closeMeetingScreen = function() {
  this.stopMeetingTimer();
  // Plus d'ecran : inutile de sonder la qualite reseau (economie batterie).
  this.stopNetworkQualityMonitor();

  if (this.meetingScreen) {
    this.meetingScreen.classList.remove("active");
    document.body.classList.remove("meeting-ui-active");
    setTimeout(() => {
      if (this.meetingScreen) {
        this.meetingScreen.remove();
        this.meetingScreen = null;
      }
    }, 300);
  }
};

/**
 * toggleMeetingHand() - Leve ou baisse la main et diffuse l'etat a la salle.
 * Sans effet sans #meeting-hand-btn ou sans groupRoomId. Inverse this.handRaised : a la levee, ajoute
 * la classe "active" au bouton, envoie le signal "meeting-hand-raise" {roomId, meetingId} et affiche
 * le toast "Main levee" ; a la baisse, retire la classe et envoie "meeting-hand-lower". La mise a jour
 * des tuiles des autres se fait cote destinataires (handleMeetingHandRaised/Lowered).
 */
Meetings.prototype.toggleMeetingHand = function() {
  const btn = document.getElementById("meeting-hand-btn");
  if (!btn || !this.groupRoomId) return;

  this.handRaised = !this.handRaised;
  if (this.handRaised) {
    btn.classList.add("active");
    this.sendSignal({
      type: "meeting-hand-raise",
      roomId: this.groupRoomId,
      meetingId: this.currentMeetingId,
    });
    this.showCallToast("Main lev\u00E9e");
  } else {
    btn.classList.remove("active");
    this.sendSignal({
      type: "meeting-hand-lower",
      roomId: this.groupRoomId,
      meetingId: this.currentMeetingId,
    });
  }
};

/**
 * handleMeetingHandRaised(data) - Recoit "meeting-hand-raise" d'un autre participant et marque sa tuile.
 * Ignore data sans userId ou si userId === this.myId. Affiche le toast "<userId> a leve la main" puis,
 * sur la tuile groupTiles.get(data.userId), ajoute la classe "hand-raised" et cree au besoin un badge
 * enfant span.hand-raised-badge (main levee). Sans effet si la tuile n'existe pas encore.
 */
Meetings.prototype.handleMeetingHandRaised = function(data) {
  if (!data || !data.userId) return;
  if (data.userId === this.myId) return;
  this.showCallToast(`${data.userId} a lev\u00E9 la main \u270B`);
  // Badge sur la tuile
  const tile = this.groupTiles && this.groupTiles.get(data.userId);
  if (tile) {
    tile.classList.add("hand-raised");
    let badge = tile.querySelector(".hand-raised-badge");
    if (!badge) {
      badge = document.createElement("span");
      badge.className = "hand-raised-badge";
      badge.textContent = "\u270B";
      tile.appendChild(badge);
    }
  }
};

/**
 * handleMeetingHandLowered(data) - Recoit "meeting-hand-lower" et efface l'indicateur de main levee.
 * Cherche la tuile groupTiles.get(data.userId) : retire la classe "hand-raised" et supprime le badge
 * enfant .hand-raised-badge s'il existe. Sort sans rien faire si data ou data.userId manque ; aucun
 * toast n'est affiche et aucun signal n'est renvoye.
 */
Meetings.prototype.handleMeetingHandLowered = function(data) {
  if (!data || !data.userId) return;
  const tile = this.groupTiles && this.groupTiles.get(data.userId);
  if (tile) {
    tile.classList.remove("hand-raised");
    const badge = tile.querySelector(".hand-raised-badge");
    if (badge) badge.remove();
  }
};

/**
 * showMeetingReactions() - Ouvre ou ferme le picker d'emojis de l'ecran de reunion.
 * Bascule #meeting-reaction-picker entre display "none" et "flex" : visible -> cache, cache ->
 * visible. Sans effet si l'element n'existe pas. La fermeture automatique apres envoi est faite
 * par sendMeetingReaction.
 */
Meetings.prototype.showMeetingReactions = function() {
  const picker = document.getElementById("meeting-reaction-picker");
  if (!picker) return;
  const visible = picker.style.display !== "none";
  picker.style.display = visible ? "none" : "flex";
};

/**
 * sendMeetingReaction(emoji) - Diffuse un emoji a toute la salle et l'affiche localement.
 * Sort sans groupRoomId ni emoji. Envoie le signal "meeting-reaction" {roomId, meetingId,
 * reaction: emoji}, appelle showFloatingReaction(this.myId, emoji) pour l'animation locale, puis
 * cache #meeting-reaction-picker (display "none"). Les autres participants le recoivent via
 * handleMeetingReaction.
 */
Meetings.prototype.sendMeetingReaction = function(emoji) {
  if (!this.groupRoomId || !emoji) return;
  this.sendSignal({
    type: "meeting-reaction",
    roomId: this.groupRoomId,
    meetingId: this.currentMeetingId,
    reaction: emoji,
  });
  // Afficher localement aussi
  this.showFloatingReaction(this.myId, emoji);
  const picker = document.getElementById("meeting-reaction-picker");
  if (picker) picker.style.display = "none";
};

/**
 * handleMeetingReaction(data) - Recoit "meeting-reaction" du serveur et lance l'animation flottante.
 * Lit data.userId et data.reaction et les passe a showFloatingReaction, qui affiche le toast et
 * l'emoji anime. Sort si data est absent ; aucune modification d'etat ni de DOM au-dela de
 * l'animation declenchee.
 */
Meetings.prototype.handleMeetingReaction = function(data) {
  if (!data) return;
  this.showFloatingReaction(data.userId, data.reaction);
};

/**
 * showFloatingReaction(userId, emoji) - Anime un emoji qui monte sur l'ecran de reunion puis s'efface.
 * Ajoute dans #meeting-reaction-overlay un div.floating-reaction (textContent = emoji) positionne a
 * gauche entre 10% et 80% (aleatoire), puis le supprime du DOM apres 2500 ms via setTimeout. Si
 * userId est fourni et different de this.myId, affiche aussi le toast "<userId>: <emoji>". Sans
 * effet sans overlay ou sans emoji.
 */
Meetings.prototype.showFloatingReaction = function(userId, emoji) {
  const overlay = document.getElementById("meeting-reaction-overlay");
  if (!overlay || !emoji) return;
  const el = document.createElement("div");
  el.className = "floating-reaction";
  el.textContent = emoji;
  el.style.left = (10 + Math.random() * 70) + "%";
  overlay.appendChild(el);
  setTimeout(() => el.remove(), 2500);
  if (userId && userId !== this.myId) {
    this.showCallToast(`${userId}: ${emoji}`);
  }
};

/**
 * toggleMeetingScreenShare() - Demarre/stoppe le partage d'ecran via le mecanisme des appels de groupe.
 * Appelle await this.toggleScreenShare() ; en cas d'erreur, log + toast "Partage d'ecran impossible"
 * et sortie. Sinon, 300 ms apres (setTimeout), met a jour #meeting-screen-btn selon
 * this.isScreenSharing : partage actif -> classes "active"+"sharing" et toast "Partage d'ecran
 * active" ; sinon classes retirees.
 */
Meetings.prototype.toggleMeetingScreenShare = async function() {
  const btn = document.getElementById("meeting-screen-btn");
  try {
    if (typeof this.toggleScreenShare === "function") {
      await this.toggleScreenShare();
    }
  } catch (e) {
    console.error("screen share error", e);
    this.showCallToast("Partage d'\u00E9cran impossible");
    return;
  }
  // Mettre \u00E0 jour le bouton
  setTimeout(() => {
    if (!btn) return;
    if (this.isScreenSharing) {
      btn.classList.add("active", "sharing");
      btn.innerHTML = '<i class="fa-solid fa-desktop"></i>';
      this.showCallToast("Partage d'\u00E9cran activ\u00E9");
    } else {
      btn.classList.remove("active", "sharing");
      btn.innerHTML = '<i class="fa-solid fa-desktop"></i>';
    }
  }, 300);
};

/**
 * handleMeetingForceMute(data) - Applique l'ordre de l'hote de couper/reactiver mon micro ou ma camera.
 * data.muted (defaut true si absent) et data.media ("mic" ou "cam"). Pour "mic" : appelle
 * toggleGroupMic seulement si l'etat local groupIsMuted differe de la demande, resynchronise
 * #meeting-mic-btn (classe "active" + icone) et toast "L'hote a coupe/reactive votre micro". Pour
 * "cam" : appelle toggleGroupCamera si besoin, resynchronise #meeting-cam-btn avec 200 ms de retard
 * (apres le toggle), toast equivalent. Ignore tout autre media.
 */
Meetings.prototype.handleMeetingForceMute = function(data) {
  if (!data) return;
  const muted = data.muted !== false;
  if (data.media === "mic") {
    if (muted && !this.groupIsMuted) {
      if (typeof this.toggleGroupMic === "function") this.toggleGroupMic();
    } else if (!muted && this.groupIsMuted) {
      if (typeof this.toggleGroupMic === "function") this.toggleGroupMic();
    }
    // Sync bouton UI
    const btn = document.getElementById("meeting-mic-btn");
    if (btn) {
      if (this.groupIsMuted) {
        btn.classList.remove("active");
        btn.innerHTML = '<i class="fa-solid fa-microphone-slash"></i>';
      } else {
        btn.classList.add("active");
        btn.innerHTML = '<i class="fa-solid fa-microphone"></i>';
      }
    }
    this.showCallToast(muted ? "L'h\u00F4te a coup\u00E9 votre micro" : "L'h\u00F4te a r\u00E9activ\u00E9 votre micro");
  } else if (data.media === "cam") {
    const needOff = muted && !this.groupIsCamOff;
    const needOn = !muted && this.groupIsCamOff;
    if (needOff || needOn) {
      if (typeof this.toggleGroupCamera === "function") this.toggleGroupCamera();
    }
    setTimeout(() => {
      const btn = document.getElementById("meeting-cam-btn");
      if (btn) {
        if (this.groupIsCamOff) {
          btn.classList.remove("active");
          btn.innerHTML = '<i class="fa-solid fa-video-slash"></i>';
        } else {
          btn.classList.add("active");
          btn.innerHTML = '<i class="fa-solid fa-video"></i>';
        }
      }
    }, 200);
    this.showCallToast(muted ? "L'h\u00F4te a coup\u00E9 votre cam\u00E9ra" : "L'h\u00F4te a r\u00E9activ\u00E9 votre cam\u00E9ra");
  }
};

/**
 * hostMuteParticipant(targetUserId, media, muted = true) - (Hote) Coupe/reactive micro ou camera d'un participant.
 * Reserve a isMeetingHost avec groupRoomId et targetUserId : sinon toast "Action reservee a l'hote"
 * et sortie. Envoie le signal "meeting-host-mute" {meetingId, roomId, targetUserId, media ("mic" ou
 * "cam"), muted} que le destinataire applique dans handleMeetingForceMute. Affiche un toast local de
 * confirmation ("Micro coupe", "Camera reactivee"...).
 */
Meetings.prototype.hostMuteParticipant = function(targetUserId, media, muted = true) {
  if (!this.isMeetingHost || !this.groupRoomId || !targetUserId) {
    this.showCallToast("Action r\u00E9serv\u00E9e \u00E0 l'h\u00F4te");
    return;
  }
  this.sendSignal({
    type: "meeting-host-mute",
    meetingId: this.currentMeetingId,
    roomId: this.groupRoomId,
    targetUserId,
    media, // "mic" | "cam"
    muted,
  });
  this.showCallToast(muted
    ? (media === "mic" ? "Micro coup\u00E9" : "Cam\u00E9ra coup\u00E9e")
    : (media === "mic" ? "Micro r\u00E9activ\u00E9" : "Cam\u00E9ra r\u00E9activ\u00E9e"));
};

// ===== VERROU DE SALLE =====
// L'hote peut verrouiller la reunion en cours : plus personne ne peut la
// rejoindre (le serveur refuse le join via le champ `locked` de Firestore).
// L'etat arrive a tous via "meeting-lock-state" ; l'hote bascule son UI
// de facon optimiste des le clic.

/**
 * toggleMeetingRoomLock() - (Hote) Verrouille ou deverrouille la salle de reunion en cours.
 * Reserve a isMeetingHost avec groupRoomId et currentMeetingId : sinon toast "Action reservee a
 * l'hote" et sortie. Inverse this.meetingRoomLocked, envoie le signal WS "meeting-lock-set"
 * {meetingId, roomId, locked} et met a jour l'UI tout de suite (bascule optimiste) : le serveur
 * confirme ensuite via meeting-lock-state (diffuse a toute la salle) ou refuse via meeting-error.
 * Affiche un toast local de confirmation ("Salle verrouillee" / "Salle deverrouillee").
 */
Meetings.prototype.toggleMeetingRoomLock = function() {
  if (!this.isMeetingHost) {
    this.showCallToast("Action r\u00E9serv\u00E9e \u00E0 l'h\u00F4te");
    return;
  }
  if (!this.groupRoomId || !this.currentMeetingId) return;
  const locked = !this.meetingRoomLocked;
  // Bascule optimiste : l'UI change des le clic, la confirmation serveur
  // (meeting-lock-state) resynchronisera tout le monde avec la meme valeur.
  this.meetingRoomLocked = locked;
  this.sendSignal({
    type: "meeting-lock-set",
    meetingId: this.currentMeetingId,
    roomId: this.groupRoomId,
    locked,
  });
  this._updateMeetingLockUI();
  this.showCallToast(locked ? "Salle verrouill\u00E9e \u2014 personne ne peut plus rejoindre" : "Salle d\u00E9verrouill\u00E9e");
};

/**
 * handleMeetingLockState(data) - Recoit "meeting-lock-state" : l'etat du verrou de la salle a change.
 * Ignore data sans booleen locked ou concerne une autre reunion (meetingId different). Met a jour
 * meetingRoomLocked puis l'UI (_updateMeetingLockUI : cadenas du header). Si le changement vient
 * d'un autre (data.by different de myId), affiche le toast "L'hote a verrouille/deverrouille la
 * salle" ; l'hote a l'origine de l'action ne se repete pas son propre toast.
 */
Meetings.prototype.handleMeetingLockState = function(data) {
  if (!data || typeof data.locked !== "boolean") return;
  if (data.meetingId && this.currentMeetingId && data.meetingId !== this.currentMeetingId) return;
  const changed = this.meetingRoomLocked !== data.locked;
  this.meetingRoomLocked = data.locked;
  this._updateMeetingLockUI();
  if (changed && data.by && data.by !== this.myId) {
    this.showCallToast(data.locked ? "L'h\u00F4te a verrouill\u00E9 la salle" : "L'h\u00F4te a d\u00E9verrouill\u00E9 la salle");
  }
};

/**
 * _updateMeetingLockUI() - Synchronise l'interface du verrou de salle avec l'etat meetingRoomLocked.
 * Bouton #meeting-lock-btn (hote uniquement) : icone fa-lock/fa-lock-open, classe "meeting-lock-active"
 * et libelle title selon l'etat. Indicateur #meeting-lock-indicator (non-hotes) : visible seulement
 * quand la salle est verrouillee. Sans effet si les elements n'existent pas (ecran ferme).
 */
Meetings.prototype._updateMeetingLockUI = function() {
  const btn = document.getElementById("meeting-lock-btn");
  if (btn) {
    btn.classList.toggle("meeting-lock-active", !!this.meetingRoomLocked);
    btn.innerHTML = this.meetingRoomLocked
      ? '<i class="fa-solid fa-lock"></i>'
      : '<i class="fa-solid fa-lock-open"></i>';
    btn.title = this.meetingRoomLocked ? "Salle verrouill\u00E9e \u2014 cliquer pour d\u00E9verrouiller" : "Verrouiller la salle";
  }
  const indicator = document.getElementById("meeting-lock-indicator");
  if (indicator) indicator.style.display = this.meetingRoomLocked ? "" : "none";
};

// ===== QUALITE RESEAU (mode mesh) =====
// Sondage periodique des RTCPeerConnection via getStats() : perte de paquets
// (delta entre 2 sondages), RTT (paire de candidats retenue) et jitter.
// Chaque participant recoit un badge vert/orange/rouge sur sa tuile.
// En mode SFU, LiveKit fournit deja ConnectionQualityChanged (MeetingSfu.js).

// Intervalle de sondage : 5 s = bon compromis fraicheur/batterie.
Meetings.NETWORK_POLL_INTERVAL_MS = 5000;

/**
 * classifyNetworkQuality(rttMs, lossPct, jitterSec) - Convertit des mesures reseau en niveau affichable.
 * Seuils choisis d apres des recommandations WebRTC : poor au-dela de 300 ms de RTT, 8% de perte ou 100 ms
 * de jitter ; fair au-dela de 150 ms, 3% ou 50 ms ; sinon good. rttMs peut etre null (jamais mesure).
 * Retour : "good" | "fair" | "poor".
 */
Meetings.classifyNetworkQuality = function(rttMs, lossPct, jitterSec) {
  if (rttMs != null && rttMs > 300) return "poor";
  if (lossPct > 8 || jitterSec > 0.1) return "poor";
  if (rttMs != null && rttMs > 150) return "fair";
  if (lossPct > 3 || jitterSec > 0.05) return "fair";
  return "good";
};

/**
 * startNetworkQualityMonitor() - Arme le sondage periodique de qualite reseau de la reunion.
 * Ne fait rien si meetingNetworkTimer existe deja. setInterval toutes les NETWORK_POLL_INTERVAL_MS
 * appelant _pollNetworkQuality, plus un premier sondage a 1,5 s (le temps que les connexions WebRTC
 * s'etablissent). Arme par showMeetingScreen ; arrete par closeMeetingScreen et resetMeetingState.
 */
Meetings.prototype.startNetworkQualityMonitor = function() {
  if (this.meetingNetworkTimer) return;
  this.meetingNetworkTimer = setInterval(() => {
    this._pollNetworkQuality();
  }, Meetings.NETWORK_POLL_INTERVAL_MS);
  // Premier sondage differe : les paires ICE ne sont pas encore candidates
  // a la creation de la grille.
  setTimeout(() => {
    if (this.groupIsMeeting) this._pollNetworkQuality();
  }, 1500);
};

/**
 * stopNetworkQualityMonitor() - Annule le setInterval du sondage reseau et remet meetingNetworkTimer a null.
 * Sans effet si aucun timer n'est arme. Les badges deja affiches restent en place : ils disparaitront
 * avec leurs tuiles a la fermeture de l'ecran.
 */
Meetings.prototype.stopNetworkQualityMonitor = function() {
  if (this.meetingNetworkTimer) {
    clearInterval(this.meetingNetworkTimer);
    this.meetingNetworkTimer = null;
  }
};

/**
 * _pollNetworkQuality() - Mesure la qualite de chaque connexion WebRTC et met a jour les badges.
 * Sort sans rien faire hors reunion (groupIsMeeting) ou en mode SFU connecte (badges geres par
 * LiveKit). Pour chaque peer de groupPeers : getStats() -> _qualityFromStats (perte, RTT, jitter)
 * puis _applyNetworkQuality. Mon propre badge utilise le meilleur RTT mesure parmi les connexions
 * actives (pas de perte mesurable en emission sans senderStats, on reste honnete sur le RTT seul).
 * Les erreurs getStats sont avalees : un navigateur sans support degrade sans casser la reunion.
 */
Meetings.prototype._pollNetworkQuality = async function() {
  if (!this.groupIsMeeting) return;
  // Mode SFU : la qualite vient des evenements LiveKit (ConnectionQualityChanged).
  if (window.MeetingSfu?.isConnected && window.MeetingSfu.isConnected()) return;
  this._lastSelfRtt = null;
  for (const [userId, peer] of this.groupPeers) {
    if (!peer || !peer.pc || typeof peer.pc.getStats !== "function") continue;
    try {
      const stats = await peer.pc.getStats();
      const quality = this._qualityFromStats(stats, userId);
      if (!quality) continue;
      this._applyNetworkQuality(userId, quality.level, quality.rttMs);
      // Meilleur aller-retour observe = approximation de MA qualite reseau.
      if (quality.rttMs != null && (this._lastSelfRtt == null || quality.rttMs < this._lastSelfRtt)) {
        this._lastSelfRtt = quality.rttMs;
      }
    } catch (e) { /* stats indisponibles pour ce peer : on retentera au prochain sondage */ }
  }
  if (this._lastSelfRtt != null) {
    this._applyNetworkQuality(this.myId, Meetings.classifyNetworkQuality(this._lastSelfRtt, 0, 0), this._lastSelfRtt);
  }
};

/**
 * _qualityFromStats(stats, userId) - Extrait niveau et RTT d'un rapport getStats d'une RTCPeerConnection.
 * Lit les inbound-rtp VIDEO (perte cumulee, paquets recus, jitter) et la paire de candidats nominatee
 * (currentRoundTripTime en secondes -> ms). La perte est calculee en DELTA depuis le sondage precedent
 * (compteurs cumulatifs stores dans _netQualityLast : la valeur brute serait figee sur toute la
 * reunion). userId sert de cle de memoire ; sans historique (premier sondage) perte = 0%.
 * Retour : { level, rttMs } ou null si rien de mesurable.
 */
Meetings.prototype._qualityFromStats = function(stats, userId) {
  let packetsLost = 0;
  let packetsReceived = 0;
  let jitterSec = 0;
  let rttMs = null;
  stats.forEach((report) => {
    const kind = report.kind || report.mediaType;
    if (report.type === "inbound-rtp" && kind === "video") {
      if (typeof report.packetsLost === "number" && report.packetsLost >= 0) packetsLost += report.packetsLost;
      if (typeof report.packetsReceived === "number") packetsReceived += report.packetsReceived;
      if (typeof report.jitter === "number") jitterSec = Math.max(jitterSec, report.jitter);
    }
    if (report.type === "candidate-pair" && typeof report.currentRoundTripTime === "number"
        && (report.nominated || report.state === "succeeded")) {
      rttMs = Math.round(report.currentRoundTripTime * 1000);
    }
  });
  if (rttMs == null && packetsReceived === 0) return null;
  // Delta de perte depuis le sondage precedent (sinon ratio cumulatif fige).
  this._netQualityLast = this._netQualityLast || new Map();
  const last = this._netQualityLast.get(userId);
  let lossPct = 0;
  if (last && packetsReceived >= last.received) {
    const deltaReceived = packetsReceived - last.received;
    const deltaLost = Math.max(0, packetsLost - last.lost);
    lossPct = deltaReceived + deltaLost > 0 ? (deltaLost * 100) / (deltaReceived + deltaLost) : 0;
  }
  this._netQualityLast.set(userId, { received: packetsReceived, lost: packetsLost });
  return { level: Meetings.classifyNetworkQuality(rttMs, lossPct, jitterSec), rttMs };
};

/**
 * _applyNetworkQuality(userId, level, rttMs) - Memorise la qualite d'un participant et rafraichit sa tuile.
 * Ecrit groupNetworkQuality (Map userId -> {level, rttMs}) puis, si la tuile existe dans groupTiles,
 * dessine/met a jour le badge via _renderNetworkBadge. Sans effet sans userId.
 */
Meetings.prototype._applyNetworkQuality = function(userId, level, rttMs) {
  if (!userId) return;
  this.groupNetworkQuality = this.groupNetworkQuality || new Map();
  this.groupNetworkQuality.set(userId, { level, rttMs });
  const tile = this.groupTiles && this.groupTiles.get(userId);
  if (tile) this._renderNetworkBadge(tile, level, rttMs);
};

/**
 * _renderNetworkBadge(tile, level, rttMs) - Dessine ou met a jour le badge de qualite reseau d'une tuile.
 * Cree au besoin un span.net-quality-badge (3 barres verticales) enfant de la tuile, pose data-level
 * ("good"|"fair"|"poor" : la couleur vient du CSS) et un title explicite ("Qualite reseau bonne
 * (42 ms)"). Sans effet sans tuile.
 */
Meetings.prototype._renderNetworkBadge = function(tile, level, rttMs) {
  if (!tile) return;
  let badge = tile.querySelector(".net-quality-badge");
  if (!badge) {
    badge = document.createElement("span");
    badge.className = "net-quality-badge";
    badge.innerHTML = "<i></i><i></i><i></i>";
    tile.appendChild(badge);
  }
  badge.dataset.level = level;
  const label = level === "good" ? "bonne" : level === "fair" ? "moyenne" : "faible";
  badge.title = rttMs != null ? `Qualit\u00E9 r\u00E9seau ${label} (${rttMs} ms)` : "Qualit\u00E9 r\u00E9seau inconnue";
};

/**
 * Quitter la r\u00E9union (avec confirmation)
 * Note: la version sans confirm est d\u00E9finie plus haut et appel\u00E9e par endMeetingForEveryone.
 * Cette version demande confirmation pour le bouton "quitter".
 */
Meetings.prototype.leaveMeetingWithConfirm = async function() {
  if (await this.confirmMeetingAction("Quitter la r\u00e9union", "Voulez-vous vraiment quitter la r\u00e9union ?")) {
    this.leaveMeeting();
  }
};

/**
 * updateMeetingParticipantCount() - Recalcule et affiche le nombre de participants dans le header de reunion.
 * Ecrit dans #participant-count le nombre d'entrees de groupRoster avec state "JOINED" ; si le filtre
 * donne 0, affiche 1 (moi seul). Sans effet si l'element n'existe pas. Appele notamment a la fin de
 * showMeetingScreen.
 */
Meetings.prototype.updateMeetingParticipantCount = function() {
  const el = document.getElementById("participant-count");
  if (!el) return;
  const roster = this.groupRoster || [];
  const count = roster.filter(r => r && r.state === "JOINED").length || 1;
  el.textContent = String(count);
};

/**
 * Ouvrir le panel participants
 */
window.showMeetingParticipants = function() {
  if (window.callManager && window.meetingParticipants) {
    const meetingId = window.callManager.currentMeetingId;
    const roomId = window.callManager.groupRoomId;
    const isHost = !!window.callManager.isMeetingHost;
    window.meetingParticipants.show(meetingId, roomId, isHost);
  }
};

/**
 * Ouvrir le panel chat
 */
window.showMeetingChat = function() {
  if (window.callManager && window.meetingChat) {
    const meetingId = window.callManager.currentMeetingId;
    const roomId = window.callManager.groupRoomId;
    window.meetingChat.show(meetingId, roomId);
  }
};

/**
 * handleMeetingCancelled(data) - Recoit "meeting-cancelled" : la reunion planifiee a ete annulee par l'hote.
 * Log data.meetingId, affiche le toast "Reunion annulee" puis ferme la vue "reunion creee"
 * (closeMeetingCreatedView). Ne touche ni a la salle de groupe, ni au chronometre, ni a l'etat d'une
 * reunion deja en cours.
 */
Meetings.prototype.handleMeetingCancelled = function(data) {
  console.log("\uD83D\uDCC5 [MEETING] R\u00E9union annul\u00E9e:", data.meetingId);
  this.showCallToast("R\u00E9union annul\u00E9e");
  this.closeMeetingCreatedView();
};

/**
 * handleMeetingList(data) - Recoit la reponse "meeting-list" du serveur et affiche l'ecran "Mes reunions".
 * Log les compteurs data.upcoming (a venir) et data.past (passees) puis delegue tout le travail de
 * rendu a showMeetingListView(data), qui construit ou reutilise le DOM de la vue et dessine les cartes.
 */
Meetings.prototype.handleMeetingList = function(data) {
  console.log("\uD83D\uDCC5 [MEETING] Liste re\u00E7ue:", data.upcoming.length, "\u00E0 venir,", data.past.length, "pass\u00E9es");
  this.showMeetingListView(data);
};

/**
 * handleMeetingEnded(data) - Recoit "meeting-ended" : l'hote a termine la reunion pour tout le monde.
 * Affiche le toast data.reason (ou "La reunion est terminee"), purge la musique d'attente
 * (_broadcastWaitingMusicStop), ferme la salle d'attente et la vue "reunion creee"
 * (closeMeetingWaitingView / closeMeetingCreatedView), puis endGroupCall(undefined) (leave + peers +
 * medias + ecran + panneaux) et enfin resetMeetingState (champs, timers, musique).
 */
Meetings.prototype.handleMeetingEnded = function(data) {
  console.log("\uD83D\uDCC5 [MEETING] R\u00E9union termin\u00E9e:", data.meetingId, "raison:", data.reason);
  this.showCallToast(data.reason || "La r\u00E9union est termin\u00E9e");
  // Purge musique d'attente + compte \u00E0 rebours + salle d'attente
  this._broadcastWaitingMusicStop();
  this.closeMeetingWaitingView();
  this.closeMeetingCreatedView();
  // endGroupCall : leave signal + peers + m\u00E9dias + \u00E9cran + panneaux
  this.endGroupCall(undefined);
  // \u00C9TAT CENTRALIS\u00C9 : tous les champs + timers + musique en un seul appel
  this.resetMeetingState();
};

// ===== UI LISTE DES R\u00C9UNIONS =====

/**
 * showMeetingListView(data) - Affiche l'ecran "Mes reunions" et y rend la liste passee par handleMeetingList.
 * Si this.meetingListView existe deja : rajoute la classe "active" et relance seulement
 * _renderMeetingList(data). Sinon, injecte le DOM #meeting-list-view (header avec retour
 * window.closeMeetingListView et bouton "+" window.createMeetingFromList, conteneur scrollable
 * #meeting-list-content), le memorise dans this.meetingListView, ajoute "active" puis appelle
 * _renderMeetingList(data).
 */
Meetings.prototype.showMeetingListView = function(data) {
  if (this.meetingListView) {
    this.meetingListView.classList.add("active");
    this._renderMeetingList(data);
    return;
  }

  const html = `
    <div class="view-container meeting-list-view" id="meeting-list-view">
      <div class="app-container">
        <div class="header">
          <button class="icon-btn-top" onclick="window.closeMeetingListView()">
            <i class="fa-solid fa-arrow-left"></i>
          </button>
          <div class="contact-info">
            <div class="contact-name">Mes r\u00E9unions</div>
          </div>
          <button class="icon-btn-top" onclick="window.createMeetingFromList()">
            <i class="fa-solid fa-plus"></i>
          </button>
        </div>

        <div style="flex: 1; width: 100%; overflow-y: auto; padding: 0 16px;">
          <div id="meeting-list-content"></div>
        </div>
      </div>
    </div>
  `;

  document.body.insertAdjacentHTML("beforeend", html);
  this.meetingListView = document.getElementById("meeting-list-view");
  this.meetingListView.classList.add("active");

  this._renderMeetingList(data);
};

/**
 * _renderMeetingList(data) - Rend les cartes de reunions dans #meeting-list-content depuis data.upcoming/data.past.
 * Section "A venir" : carte cliquable (data-action="details" + data-meeting-id) avec titre echappe,
 * date/heure localisees fr-FR, badge Video/Audio, et boutons "Demarrer" (data-action="start" + code)
 * et copie du code (data-action="copy"). Section "Passees" : cartes estompees avec statut colore
 * (ended/cancelled). Si aucune reunion a venir : etat vide avec bouton "Creer une reunion". Pose un
 * onclick delegue vers openMeetingDetails / startMeetingFromList / copyMeetingText ; sortie sans
 * effet si le conteneur est absent.
 */
Meetings.prototype._renderMeetingList = function(data) {
  const content = document.getElementById("meeting-list-content");
  if (!content) return;

  let html = "";

  // R\u00E9unions \u00E0 venir
  if (data.upcoming && data.upcoming.length > 0) {
    html += `<div style="margin-top: 16px;">
      <div style="color: #8696a0; font-size: 13px; margin-bottom: 12px; padding-left: 8px;">\u00C0 venir</div>`;

    data.upcoming.forEach(meeting => {
      const date = new Date(meeting.scheduledAt);
      const dateStr = date.toLocaleDateString('fr-FR', { weekday: 'short', day: 'numeric', month: 'short' });
      const timeStr = date.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });

      html += `
        <div style="background: #222d34; border-radius: 12px; padding: 16px; margin-bottom: 12px; cursor: pointer;"
             data-action="details" data-meeting-id="${window.escapeHtml(meeting.id)}">
          <div style="display: flex; justify-content: space-between; align-items: flex-start; margin-bottom: 8px;">
            <div style="flex: 1;">
              <div style="font-size: 16px; font-weight: 500; color: white; margin-bottom: 4px;">${window.escapeHtml(meeting.title || "R\u00e9union sans titre")}</div>
              <div style="font-size: 13px; color: #8696a0;">${dateStr} \u00E0 ${timeStr}</div>
            </div>
            <div style="background: ${meeting.isVideo ? '#00a884' : '#374045'}; padding: 4px 8px; border-radius: 6px; font-size: 11px; color: white;">
              ${meeting.isVideo ? 'Vid\u00E9o' : 'Audio'}
            </div>
          </div>
          <div style="display: flex; gap: 8px; margin-top: 12px;">
            <button data-action="start" data-meeting-code="${window.escapeHtml(meeting.code)}"
                    style="flex: 1; padding: 10px; background: #00a884; border: none; border-radius: 8px; color: white; font-size: 14px; cursor: pointer;">
              D\u00E9marrer
            </button>
            <button data-action="copy" data-meeting-code="${window.escapeHtml(meeting.code)}" aria-label="Copier le code"
                    style="padding: 10px 16px; background: #374045; border: none; border-radius: 8px; color: white; font-size: 14px; cursor: pointer;">
              <i class="fa-solid fa-copy"></i>
            </button>
          </div>
        </div>
      `;
    });

    html += `</div>`;
  }

  // R\u00E9unions pass\u00E9es
  if (data.past && data.past.length > 0) {
    html += `<div style="margin-top: 16px;">
      <div style="color: #8696a0; font-size: 13px; margin-bottom: 12px; padding-left: 8px;">Pass\u00E9es</div>`;

    data.past.forEach(meeting => {
      const date = new Date(meeting.scheduledAt);
      const dateStr = date.toLocaleDateString('fr-FR', { weekday: 'short', day: 'numeric', month: 'short' });
      const timeStr = date.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });

      const statusColors = {
        ended: '#8696a0',
        cancelled: '#ef5350'
      };
      const statusLabels = {
        ended: 'Termin\u00E9e',
        cancelled: 'Annul\u00E9e'
      };

      html += `
        <div style="background: #1f2c33; border-radius: 12px; padding: 16px; margin-bottom: 12px; opacity: 0.7;">
          <div style="display: flex; justify-content: space-between; align-items: flex-start; margin-bottom: 8px;">
            <div style="flex: 1;">
              <div style="font-size: 16px; font-weight: 500; color: white; margin-bottom: 4px;">${window.escapeHtml(meeting.title || "R\u00e9union sans titre")}</div>
              <div style="font-size: 13px; color: #8696a0;">${dateStr} \u00E0 ${timeStr}</div>
            </div>
            <div style="background: ${statusColors[meeting.status] || '#374045'}; padding: 4px 8px; border-radius: 6px; font-size: 11px; color: white;">
              ${window.escapeHtml(statusLabels[meeting.status] || meeting.status || "\u00c9tat inconnu")}
            </div>
          </div>
        </div>
      `;
    });

    html += `</div>`;
  }

  // Liste vide
  if (!data.upcoming || data.upcoming.length === 0) {
    html += `
      <div style="flex: 1; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 16px; padding: 40px 16px;">
        <i class="fa-solid fa-calendar-plus" style="font-size: 48px; color: #374045;"></i>
        <div style="text-align: center; color: #8696a0; font-size: 14px;">
          Aucune r\u00E9union \u00E0 venir
        </div>
        <button onclick="window.createMeetingFromList()"
                style="padding: 12px 24px; background: #00a884; border: none; border-radius: 20px; color: white; font-size: 15px; cursor: pointer;">
          Cr\u00E9er une r\u00E9union
        </button>
      </div>
    `;
  }

  content.innerHTML = html;
  content.onclick = (event) => {
    const button = event.target.closest("[data-action]"); if (!button) return;
    const action = button.dataset.action;
    if (action === "details") this.openMeetingDetails(button.dataset.meetingId);
    if (action === "start") this.startMeetingFromList(button.dataset.meetingCode);
    if (action === "copy") this.copyMeetingText(button.dataset.meetingCode, "Code");
  };
};

/**
 * closeMeetingListView() - Ferme puis supprime l'ecran "Mes reunions".
 * Retire la classe "active" de this.meetingListView (transition CSS de 300 ms), puis dans un
 * setTimeout supprime le noeud du DOM et remet this.meetingListView = null. Sans effet si la vue
 * n'existe pas.
 */
Meetings.prototype.closeMeetingListView = function() {
  if (this.meetingListView) {
    this.meetingListView.classList.remove("active");
    setTimeout(() => {
      if (this.meetingListView) {
        this.meetingListView.remove();
        this.meetingListView = null;
      }
    }, 300);
  }
};

/**
 * createMeetingFromList() - Ferme l'ecran "Mes reunions" puis ouvre le formulaire de creation.
 * Enchene closeMeetingListView() puis showMeetingCreateView() sans editMeetingId, donc en mode
 * creation vierge (pas en modification). Branche sur le bouton "+" du header de la liste et sur le
 * bouton de l'etat vide rendu par _renderMeetingList.
 */
Meetings.prototype.createMeetingFromList = function() {
  this.closeMeetingListView();
  this.showMeetingCreateView();
};

/**
 * startMeetingFromList(code) - Lance immediatement une reunion planifiee depuis sa carte de la liste.
 * Ferme d'abord l'ecran "Mes reunions" (closeMeetingListView) puis appelle this.startMeeting(code),
 * code etant le data-meeting-code porte par le bouton "Demarrer". La suite (rejoindre la salle,
 * signalements serveur) est geree par startMeeting.
 */
Meetings.prototype.startMeetingFromList = function(code) {
  this.closeMeetingListView();
  this.startMeeting(code);
};

/**
 * openMeetingDetails(meetingId) - Ouvre une reunion de la liste en mode modification.
 * Malgre son nom, n'affiche pas une fiche de lecture : delegue a showMeetingCreateView(meetingId),
 * qui ouvre le formulaire pre-rempli (titre, date, participants...) via loadMeetingForEdit. Appelle
 * par le clic sur le corps d'une carte (data-action="details") pose par _renderMeetingList.
 */
Meetings.prototype.openMeetingDetails = function(meetingId) {
  // Ouvrir l'\u00E9cran de modification
  this.showMeetingCreateView(meetingId);
};

// ===== M\u00C9THODES DE R\u00C9UNION =====

/**
 * createMeeting(title, scheduledAt, durationMin, isVideo, participants, description, accessPolicy, waitingMusicTracks, instant) -
 * Cree une reunion : valide les entrees puis envoie le signal "meeting-create" au serveur.
 * instant=true (reunion instantanee) : le marqueur part au serveur ; les invites approuves
 * attendront alors le demarrage de l'hote au lieu d'ouvrir la salle a scheduledAt.
 * WebSocket ferme : relance connectWebSocket puis retente toutes les 200 ms pendant 20 s (drapeau
 * meetingConnectionRetryPending anti-doublon). Refuse sans this.myId ou si scheduledAt n'est pas une
 * date future. Memorise la demande dans _pendingMeetingCreate (requestId unique "mc_..." anti-doublon
 * serveur, _setMeetingPhase(CREATE)) pour un rejeu apres deconnexion. Arme meetingCreateTimeout de
 * 20 s : sans reponse, rejoue UNE fois la demande (toujours connecte et demande < 30 s), sinon toast
 * d'echec et reset de meetingCreateTimeout / meetingCreateSubmitting / instantMeetingPending. Log un
 * avertissement si waitingMusicTracks contient des dataUrl (musique a passer par upload HTTP).
 */
Meetings.prototype.createMeeting = function(title, scheduledAt, durationMin, isVideo, participants, description = "", accessPolicy = "direct", waitingMusicTracks = [], instant = false) {
  console.log("\uD83D\uDCC5 [MEETING] createMeeting appel\u00E9 - wsReadyState:", this.wsReadyState, "wsId:", this.wsId);

  // Pour Cordova : utiliser wsReadyState, pour navigateur : utiliser ws.readyState
  const isConnected = this.wsReadyState === WebSocket.OPEN || (this.ws && this.ws.readyState === WebSocket.OPEN);

  if (!isConnected) {
    if (this.meetingConnectionRetryPending) return;
    this.meetingConnectionRetryPending = true;
    this.showCallToast("Connexion au serveur\u2026");
    console.log("\uD83D\uDCC5 [MEETING] WebSocket non connect\u00E9, tentative de connexion...");
    this.connectWebSocket();

    const deadline = Date.now() + 20000;
    const retryCreate = () => {
      const nowConnected = this.wsReadyState === WebSocket.OPEN || (this.ws && this.ws.readyState === WebSocket.OPEN);
      if (nowConnected) {
        this.meetingConnectionRetryPending = false;
        this.createMeeting(title, scheduledAt, durationMin, isVideo, participants, description, accessPolicy, waitingMusicTracks, instant);
      } else if (Date.now() < deadline) {
        setTimeout(retryCreate, 200);
      } else {
        this.meetingConnectionRetryPending = false;
        console.error("\uD83D\uDCC5 [MEETING] WebSocket toujours non connect\u00E9 apr\u00E8s tentative");
        this.showCallToast("Connexion au serveur impossible. R\u00E9essayez.");
      }
    };
    setTimeout(retryCreate, 150);
    return;
  }

  if (!this.myId) {
    this.showCallToast("ID utilisateur requis - veuillez patienter");
    return;
  }

  const scheduledAtTimestamp = new Date(scheduledAt).getTime();
  if (isNaN(scheduledAtTimestamp) || scheduledAtTimestamp <= Date.now()) {
    this.showCallToast("Date invalide (doit \u00EAtre dans le futur)");
    return;
  }

  // M\u00E9moriser la demande pour pouvoir la REJOUER si la connexion WebSocket
  // tombe juste apr\u00E8s l'envoi (le socket natif peut se fermer pendant que
  // wsReadyState vaut encore OPEN \u2014 log observable \u00AB Erreur WebSocket :
  // closed \u00BB juste apr\u00E8s l'envoi). La demande est rejou\u00E9e automatiquement
  // apr\u00E8s la reconnexion (voir _retryPendingMeetingCreate), tant qu'elle a
  // moins de 30 s ; sinon elle est abandonn\u00E9e proprement.
  this._createRequestIdSeq = (this._createRequestIdSeq || 0) + 1;
  const createRequestId = `mc_${Date.now()}_${this._createRequestIdSeq}_${Math.random().toString(36).slice(2, 8)}`;
  this._setMeetingPhase(Meetings.MEETING_PHASES.CREATE);
  this._pendingMeetingCreate = {
    title,
    description,
    scheduledAt: scheduledAtTimestamp,
    durationMin: parseInt(durationMin),
    isVideo: !!isVideo,
    participants: participants || [],
    accessPolicy: accessPolicy || "direct",
    waitingMusicTracks,
    instant: !!instant,
    requestId: createRequestId,
    sentAt: Date.now(),
  };

  // DIAGNOSTIC : une musique embarqu\u00E9e en dataUrl fait des dizaines de Mo et
  // tue le WebSocket. Elle ne doit plus passer par ce message (upload HTTP).
  const musicBytes = (waitingMusicTracks || []).reduce((s, t) => s + ((t && t.dataUrl) ? t.dataUrl.length : 0), 0);
  if (musicBytes > 0) {
    console.warn(`\uD83D\uDCC5 [MEETING] meeting-create contient ${(musicBytes / 1048576).toFixed(1)} Mo de musique en WebSocket \u2014 \u00E0 ne plus faire (utiliser l'upload HTTP)`);
  }

  this.sendSignal({
    type: "meeting-create",
    title,
    description,
    scheduledAt: scheduledAtTimestamp,
    durationMin: parseInt(durationMin),
    isVideo: !!isVideo,
    participants: participants || [],
    accessPolicy: accessPolicy || "direct",
    waitingMusicTracks,
    instant: !!instant,
    requestId: createRequestId,
  });

  clearTimeout(this.meetingCreateTimeout);
  const showCreateTimeoutToast = () => {
    this.meetingCreateTimeout = null;
    this.meetingCreateSubmitting = false;
    this.instantMeetingPending = false;
    const connected = this.wsReadyState === WebSocket.OPEN || (this.ws && this.ws.readyState === WebSocket.OPEN);
    this.showCallToast(connected
      ? "Aucune r\u00E9ponse du serveur. V\u00E9rifie ta connexion puis r\u00E9essaie."
      : "Connexion au serveur interrompue. V\u00E9rifie ta connexion puis r\u00E9essaie.");
  };
  this.meetingCreateTimeout = setTimeout(() => {
    // DIAGNOSTIC COMPLET : expliquer POURQUOI aucune r\u00E9ponse n'est arriv\u00E9e
    // (socket ouvert ? demande encore en file ? r\u00E9ponse perdue en route ?).
    const connectedNow = this.wsReadyState === WebSocket.OPEN || (this.ws && this.ws.readyState === WebSocket.OPEN);
    const pending = this._pendingMeetingCreate;
    console.error("\u23F0 [MEETING] meeting-create : AUCUNE r\u00E9ponse du serveur apr\u00E8s 20 s.", JSON.stringify({
      wsReadyState: this.wsReadyState,
      nativeReadyState: this.ws ? this.ws.readyState : null,
      connected: connectedNow,
      requestId: pending ? pending.requestId : null,
      ageSec: pending ? Math.round((Date.now() - pending.sentAt) / 1000) : null,
      myId: this.myId || null,
      musicInWSMb: +(musicBytes / 1048576).toFixed(1),
    }));
    // Auto-r\u00E9cup\u00E9ration UNE FOIS : si toujours connect\u00E9 et demande < 30 s,
    // on rejoue (le serveur d\u00E9duplique par requestId \u2014 pas de 2e r\u00E9union).
    // \u00C9vite les faux \u00AB Aucune r\u00E9ponse \u00BB quand le message s'est perdu en route.
    if (pending && connectedNow && !pending._replayed && Date.now() - pending.sentAt < 30000) {
      pending._replayed = true;
      console.log("\uD83D\uDD01 [MEETING] meeting-create : r\u00E9ponse toujours attendue \u2014 rejoue UNE fois la demande");
      this.sendSignal({
        type: "meeting-create",
        title: pending.title,
        description: pending.description,
        scheduledAt: pending.scheduledAt,
        durationMin: pending.durationMin,
        isVideo: pending.isVideo,
        participants: pending.participants,
        accessPolicy: pending.accessPolicy,
        waitingMusicTracks: pending.waitingMusicTracks,
        instant: !!pending.instant,
        requestId: pending.requestId,
      });
      this.meetingCreateTimeout = setTimeout(showCreateTimeoutToast, 20000);
      return;
    }
    showCreateTimeoutToast();
  }, 20000);

  console.log("\uD83D\uDCC5 [MEETING] Demande de cr\u00E9ation de r\u00E9union envoy\u00E9e avec politique:", accessPolicy);
};

/**
 * joinMeeting(code) - Rejoint une reunion par son code : normalise puis envoie le signal "meeting-join".
 * normalizeMeetingCode(code) doit donner un code non vide (sinon toast "Code requis") ; il est stocke
 * dans this.meetingPendingCode pour les reessais. Si le WebSocket est ferme : toast "Connexion en
 * cours...", connectWebSocket() puis, 1 s apres (setTimeout), rappelle joinMeeting(meetingPendingCode)
 * si connecte, sinon toast "Impossible de se connecter au serveur (timeout)". Refuse sans this.myId.
 * La reponse du serveur (joined / waiting / approbation / erreur) est traitee par les handlers
 * meeting-*, pas ici.
 */
Meetings.prototype.joinMeeting = function(code) {
  console.log("\uD83D\uDCC5 [MEETING] joinMeeting appel\u00E9 - wsReadyState:", this.wsReadyState, "wsId:", this.wsId);

  const normalizedCode = this.normalizeMeetingCode(code);
  if (!normalizedCode) {
    this.showCallToast("Code requis");
    return;
  }

  // Stocker le code pour les r\u00E9essais
  this.meetingPendingCode = normalizedCode;

  // Pour Cordova : utiliser wsReadyState, pour navigateur : utiliser ws.readyState
  const isConnected = this.wsReadyState === WebSocket.OPEN || (this.ws && this.ws.readyState === WebSocket.OPEN);

  if (!isConnected) {
    // Tenter de connecter automatiquement
    this.showCallToast("Connexion en cours...");
    console.log("\uD83D\uDCC5 [MEETING] WebSocket non connect\u00E9, tentative de connexion...");

    this.connectWebSocket().then(() => {
      console.log("\uD83D\uDCC5 [MEETING] Connexion termin\u00E9e, nouvel \u00E9tat wsReadyState:", this.wsReadyState);

      // Attendre un peu pour s'assurer que la connexion est stable
      setTimeout(() => {
        const nowConnected = this.wsReadyState === WebSocket.OPEN || (this.ws && this.ws.readyState === WebSocket.OPEN);
        if (nowConnected) {
          console.log("\uD83D\uDCC5 [MEETING] WebSocket maintenant connect\u00E9, tentative de rejoindre");
          this.joinMeeting(this.meetingPendingCode);
        } else {
          console.error("\uD83D\uDCC5 [MEETING] WebSocket toujours non connect\u00E9 apr\u00E8s tentative");
          this.showCallToast("Impossible de se connecter au serveur (timeout)");
        }
      }, 1000);
    });

    return;
  }

  if (!this.myId) {
    this.showCallToast("ID utilisateur requis - veuillez patienter");
    return;
  }

  this.sendSignal({
    type: "meeting-join",
    code: this.meetingPendingCode,
  });

  console.log("\uD83D\uDCC5 [MEETING] Demande de rejoindre r\u00E9union envoy\u00E9e pour code:", this.meetingPendingCode);
};

/**
 * listMeetings() - Demande au serveur la liste des reunions de l'utilisateur courant.
 * Verifie que le WebSocket est ouvert (this.wsReadyState ou this.ws.readyState) ; sinon
 * affiche le toast "Connexion requise" et sort sans rien envoyer. Si connecte, envoie
 * le message { type: "meeting-list" } via sendSignal ; la reponse serveur est traitee
 * ailleurs pour remplir la liste affichee.
 */
Meetings.prototype.listMeetings = function() {
  const isConnected = this.wsReadyState === WebSocket.OPEN || (this.ws && this.ws.readyState === WebSocket.OPEN);
  if (!isConnected) {
    this.showCallToast("Connexion requise");
    return;
  }

  this.sendSignal({
    type: "meeting-list",
  });

  console.log("\uD83D\uDCC5 [MEETING] Demande de liste de r\u00E9unions envoy\u00E9e");
};

// ===== UI R\u00C9UNIONS =====

/**
 * showMeetingCreateView(editMeetingId) - Affiche le formulaire de creation/planification de reunion.
 * Stocke editMeetingId dans this.editingMeetingId. Si this.meetingCreateView existe, ajoute
 * "active" et charge la reunion a editer. Sinon insere la vue #meeting-create-view : titre,
 * description, mode Planifiee/Immediate (#meeting-mode-*), acces Direct/Approbation (access-*),
 * date/heure (defaut demain 9h locale), duree 15-480 min, audio/video (#meeting-type-*),
 * bouton "Annuler la reunion" (edit-actions, edition seulement) et picker de musique d'attente
 * deduplique dans this.scheduledMusicFiles (absent en edition). Si editMeetingId, appelle
 * ensuite loadMeetingForEdit.
 */
Meetings.prototype.showMeetingCreateView = function(editMeetingId = null) {
  this.editingMeetingId = editMeetingId;

  if (this.meetingCreateView) {
    this.meetingCreateView.classList.add("active");
    if (editMeetingId) {
      this.loadMeetingForEdit(editMeetingId);
    }
    return;
  }

  const html = `
    <div class="view-container meeting-create-view" id="meeting-create-view">
      <div class="app-container">
        <div class="header">
          <button class="icon-btn-top" onclick="window.closeMeetingCreateView()">
            <i class="fa-solid fa-arrow-left"></i>
          </button>
          <div class="contact-info">
            <div class="contact-name">${editMeetingId ? 'Modifier la r\u00E9union' : 'Programmer une r\u00E9union'}</div>
          </div>
          <div style="width: 40px;"></div>
        </div>

        <div style="flex: 1; width: 100%; display: flex; flex-direction: column; gap: 20px; padding: 0 16px; overflow-y: auto;">
          <div>
            <label style="color: #8696a0; font-size: 13px; margin-bottom: 8px; display: block;">Titre *</label>
            <input type="text" id="meeting-title" placeholder="Ex: R\u00E9union d'\u00E9quipe" maxlength="100"
                   style="width: 100%; padding: 12px; background: #222d34; border: 1px solid #374045;
                          border-radius: 8px; color: white; font-size: 15px; outline: none;">
          </div>

          <div>
            <label style="color: #8696a0; font-size: 13px; margin-bottom: 8px; display: block;">Description (optionnel)</label>
            <textarea id="meeting-description" placeholder="Ajoutez une description..."
                      style="width: 100%; padding: 12px; background: #222d34; border: 1px solid #374045;
                             border-radius: 8px; color: white; font-size: 15px; outline: none; resize: vertical; min-height: 80px;"></textarea>
          </div>

          <div>
            <label style="color: #8696a0; font-size: 13px; margin-bottom: 8px; display: block;">Mode de r\u00E9union</label>
            <div style="display: flex; gap: 10px;">
              <button id="meeting-mode-scheduled" class="meeting-type-btn active" onclick="window.selectMeetingMode('scheduled')">
                <i class="fa-solid fa-calendar"></i>
                <span>Planifi\u00E9e</span>
              </button>
              <button id="meeting-mode-instant" class="meeting-type-btn" onclick="window.selectMeetingMode('instant')">
                <i class="fa-solid fa-bolt"></i>
                <span>Imm\u00E9diate</span>
              </button>
            </div>
          </div>

          <div>
            <label style="color: #8696a0; font-size: 13px; margin-bottom: 8px; display: block;">Politique d'acc\u00E8s</label>
            <div style="display: flex; gap: 10px;">
              <button id="access-direct" class="meeting-type-btn active" onclick="window.selectAccessPolicy('direct')">
                <i class="fa-solid fa-unlock"></i>
                <span>Direct</span>
              </button>
              <button id="access-approval" class="meeting-type-btn" onclick="window.selectAccessPolicy('approval')">
                <i class="fa-solid fa-user-shield"></i>
                <span>Approbation</span>
              </button>
            </div>
          </div>

          <div id="datetime-container">
            <label style="color: #8696a0; font-size: 13px; margin-bottom: 8px; display: block;">Date et heure *</label>
            <input type="datetime-local" id="meeting-datetime"
                   style="width: 100%; padding: 12px; background: #222d34; border: 1px solid #374045;
                          border-radius: 8px; color: white; font-size: 15px; outline: none;">
          </div>

          <div>
            <label style="color: #8696a0; font-size: 13px; margin-bottom: 8px; display: block;">Dur\u00E9e (minutes) *</label>
            <select id="meeting-duration"
                    style="width: 100%; padding: 12px; background: #222d34; border: 1px solid #374045;
                           border-radius: 8px; color: white; font-size: 15px; outline: none; cursor: pointer;">
              <option value="15">15 minutes</option>
              <option value="30">30 minutes</option>
              <option value="45">45 minutes</option>
              <option value="60" selected>1 heure</option>
              <option value="90">1 heure 30</option>
              <option value="120">2 heures</option>
              <option value="180">3 heures</option>
              <option value="240">4 heures</option>
              <option value="480">8 heures</option>
            </select>
          </div>

          ${editMeetingId ? '' : `<div class="scheduled-waiting-music-picker">
            <label style="color:#8696a0;font-size:13px;margin-bottom:8px;display:block;">Musique pendant l\u2019attente (optionnel)</label>
            <label class="waiting-music-choose" for="meeting-scheduled-music-files">Choisir un morceau ou une liste</label>
            <input id="meeting-scheduled-music-files" type="file" accept="audio/*" multiple hidden>
            <div id="meeting-scheduled-music-names" style="color:#8696a0;font-size:12px;margin-top:8px;">Aucun morceau s\u00E9lectionn\u00E9</div>
          </div>`}

          <div>
            <label style="color: #8696a0; font-size: 13px; margin-bottom: 8px; display: block;">Type</label>
            <div style="display: flex; gap: 10px;">
              <button id="meeting-type-audio" class="meeting-type-btn" onclick="window.selectMeetingType('audio')">
                <i class="fa-solid fa-phone"></i>
                <span>Audio</span>
              </button>
              <button id="meeting-type-video" class="meeting-type-btn active" onclick="window.selectMeetingType('video')">
                <i class="fa-solid fa-video"></i>
                <span>Vid\u00E9o</span>
              </button>
            </div>
          </div>

          <div id="edit-actions" style="display: none; gap: 8px;">
            <button onclick="window.cancelMeeting()"
                    style="flex: 1; padding: 12px; background: #ef5350; border: none; border-radius: 20px;
                           color: white; font-size: 15px; font-weight: 500; cursor: pointer;">
              Annuler la r\u00E9union
            </button>
          </div>
        </div>

        <div style="width: 100%; padding: 0 16px;">
          <button onclick="window.confirmCreateMeeting()"
                  style="width: 100%; padding: 14px; background: #00a884; border: none; border-radius: 24px;
                         color: white; font-size: 16px; font-weight: 500; cursor: pointer;">
            ${editMeetingId ? 'Enregistrer les modifications' : 'Cr\u00E9er la r\u00E9union'}
          </button>
        </div>
      </div>
    </div>
  `;

  document.body.insertAdjacentHTML("beforeend", html);
  this.meetingCreateView = document.getElementById("meeting-create-view");
  this.meetingCreateView.classList.add("active");
  const musicInput = document.getElementById("meeting-scheduled-music-files");
  this.scheduledMusicFiles = [];
  if (musicInput) musicInput.addEventListener("change", () => {
    const selectedFiles = Array.from(musicInput.files || []);
    const existingFiles = this.scheduledMusicFiles || [];
    this.scheduledMusicFiles = [...existingFiles, ...selectedFiles.filter((file) => !existingFiles.some((existing) => existing.name === file.name && existing.size === file.size && existing.lastModified === file.lastModified))];
    const names = document.getElementById("meeting-scheduled-music-names");
    if (names) names.textContent = this.scheduledMusicFiles.length ? this.scheduledMusicFiles.map((file) => file.name).join(" \u2022 ") : "Aucun morceau s\u00E9lectionn\u00E9";
    musicInput.value = "";
  });

  // Date par d\u00E9faut (demain \u00E0 9h)
  const tomorrow = new Date();
  tomorrow.setDate(tomorrow.getDate() + 1);
  tomorrow.setHours(9, 0, 0, 0);
  tomorrow.setMinutes(tomorrow.getMinutes() - tomorrow.getTimezoneOffset());
  document.getElementById("meeting-datetime").value = tomorrow.toISOString().slice(0, 16);

  // Charger si \u00E9dition
  if (editMeetingId) {
    this.loadMeetingForEdit(editMeetingId);
  }
};

/**
 * loadMeetingForEdit(meetingId) - Pre-remplit le formulaire de creation avec une reunion existante, pour modification.
 * Charge la reunion via meetingService.loadMeetingById puis remplit #meeting-title,
 * #meeting-description, #meeting-datetime (converti en heure locale) et #meeting-duration ;
 * applique le type via selectMeetingType(meeting.isVideo ? "video" : "audio") et affiche
 * #edit-actions (bouton d'annulation). Ne fait rien sans window.meetingService.
 * En cas d'erreur : console.error + toast "Erreur lors du chargement".
 */
Meetings.prototype.loadMeetingForEdit = async function(meetingId) {
  try {
    if (window.meetingService) {
      const meeting = await meetingService.loadMeetingById(meetingId);

      document.getElementById("meeting-title").value = meeting.title || "";
      document.getElementById("meeting-description").value = meeting.description || "";

      const date = new Date(meeting.scheduledAt);
      date.setMinutes(date.getMinutes() - date.getTimezoneOffset());
      document.getElementById("meeting-datetime").value = date.toISOString().slice(0, 16);

      document.getElementById("meeting-duration").value = meeting.durationMin || 60;

      this.selectMeetingType(meeting.isVideo ? "video" : "audio");

      document.getElementById("edit-actions").style.display = "flex";
    }
  } catch (error) {
    console.error("Erreur chargement r\u00E9union pour \u00E9dition:", error);
    this.showCallToast("Erreur lors du chargement");
  }
};

/**
 * closeMeetingCreateView() - Ferme le formulaire de creation de reunion.
 * Retire la classe "active" de this.meetingCreateView puis, apres 300 ms (animation CSS),
 * supprime l'element du DOM et remet this.meetingCreateView a null. Aucun effet si la vue
 * n'existe pas. Ne touche ni this.editingMeetingId ni this.scheduledMusicFiles.
 */
Meetings.prototype.closeMeetingCreateView = function() {
  if (this.meetingCreateView) {
    this.meetingCreateView.classList.remove("active");
    setTimeout(() => {
      if (this.meetingCreateView) {
        this.meetingCreateView.remove();
        this.meetingCreateView = null;
      }
    }, 300);
  }
};

/**
 * selectMeetingType(type) - Bascule la selection audio/video dans le formulaire de creation.
 * Ajoute la classe "active" au bouton #meeting-type-audio ou #meeting-type-video selon que
 * type vaut "audio" ou autre chose ("video"), et la retire a l'autre bouton.
 * Ne modifie aucune donnee : l'etat reel est relu au moment de la creation
 * (confirmCreateMeeting regarde la classe "active" de #meeting-type-video).
 */
Meetings.prototype.selectMeetingType = function(type) {
  const audioBtn = document.getElementById("meeting-type-audio");
  const videoBtn = document.getElementById("meeting-type-video");

  if (type === "audio") {
    audioBtn.classList.add("active");
    videoBtn.classList.remove("active");
  } else {
    videoBtn.classList.add("active");
    audioBtn.classList.remove("active");
  }
};

/**
 * selectMeetingMode(mode) - Bascule le mode du formulaire : reunion planifiee ou immediate.
 * mode="scheduled" : active #meeting-mode-scheduled et affiche le champ date/heure
 * (#datetime-container en display:block). Sinon : active #meeting-mode-instant et cache
 * #datetime-container (display:none). L'etat est relu par confirmCreateMeeting, qui passe
 * la date a now+5 s en mode immediate.
 */
Meetings.prototype.selectMeetingMode = function(mode) {
  const scheduledBtn = document.getElementById("meeting-mode-scheduled");
  const instantBtn = document.getElementById("meeting-mode-instant");
  const datetimeContainer = document.getElementById("datetime-container");

  if (mode === "scheduled") {
    scheduledBtn.classList.add("active");
    instantBtn.classList.remove("active");
    datetimeContainer.style.display = "block";
  } else {
    instantBtn.classList.add("active");
    scheduledBtn.classList.remove("active");
    datetimeContainer.style.display = "none";
  }
};

/**
 * selectAccessPolicy(policy) - Bascule la politique d'acces du formulaire : direct ou approbation.
 * Ajoute la classe "active" a #access-direct (entree libre avec le code) ou #access-approval
 * (l'hote doit approuver les demandes d'entree) et la retire a l'autre bouton, selon que
 * policy vaut "direct" ou autre. Etat relu par confirmCreateMeeting via la classe "active"
 * de #access-approval, puis transmis a createMeeting.
 */
Meetings.prototype.selectAccessPolicy = function(policy) {
  const directBtn = document.getElementById("access-direct");
  const approvalBtn = document.getElementById("access-approval");

  if (policy === "direct") {
    directBtn.classList.add("active");
    approvalBtn.classList.remove("active");
  } else {
    approvalBtn.classList.add("active");
    directBtn.classList.remove("active");
  }
};

/**
 * confirmCreateMeeting() - Valide le formulaire puis cree ou modifie la reunion.
 * Relit titre, description, duree, type, mode et musique ; toast et sortie si titre vide,
 * duree hors 15-480 min, ou (mode planifie) date absente ou posterieure d'au moins 1 minute
 * impossible. Edition (this.editingMeetingId) : meetingService.updateMeeting puis fermeture.
 * Sinon lit les fichiers audio en dataUrls (FileReader), initialise this.waitingMusic*
 * et joue un apercu local (playWaitingMusicLocally, avec toast si lecture bloquee) ; garde
 * les fichiers bruts dans this._pendingWaitingMusicFiles (televerses en HTTP apres creation,
 * jamais dans le WS). Termine par createMeeting(...) qui envoie meeting-create.
 */
Meetings.prototype.confirmCreateMeeting = async function() {
  if (this.meetingCreateSubmitting) return;
  const title = document.getElementById("meeting-title").value.trim();
  const description = document.getElementById("meeting-description").value.trim();
  const duration = document.getElementById("meeting-duration").value;
  const isVideo = document.getElementById("meeting-type-video").classList.contains("active");
  const isInstant = document.getElementById("meeting-mode-instant").classList.contains("active");
  const musicFiles = this.scheduledMusicFiles || [];

  if (!title) {
    this.showCallToast("Veuillez entrer un titre");
    return;
  }

  if (!duration || duration < 15 || duration > 480) {
    this.showCallToast("Dur\u00E9e invalide (15-480 minutes)");
    return;
  }

  let scheduledAtTimestamp;
  let datetime;

  if (isInstant) {
    // R\u00E9union imm\u00E9diate: commencer dans 5 secondes
    scheduledAtTimestamp = Date.now() + 5000;
    datetime = new Date(scheduledAtTimestamp).toISOString();
  } else {
    // R\u00E9union planifi\u00E9e: date requise
    datetime = document.getElementById("meeting-datetime").value;
    if (!datetime) {
      this.showCallToast("Veuillez s\u00E9lectionner une date et heure");
      return;
    }

    scheduledAtTimestamp = new Date(datetime).getTime();
    if (isNaN(scheduledAtTimestamp) || scheduledAtTimestamp <= Date.now() + 60000) {
      this.showCallToast("Date invalide (doit \u00EAtre dans le futur, au moins 1 minute)");
      return;
    }
  }

  // Mode \u00E9dition
  if (this.editingMeetingId) {
    try {
      const updates = {
        title,
        description,
        scheduledAt: scheduledAtTimestamp,
        durationMin: parseInt(duration),
        isVideo,
        userId: this.myId
      };

      await meetingService.updateMeeting(this.editingMeetingId, updates);
      this.showCallToast("R\u00E9union modifi\u00E9e avec succ\u00E8s");
      this.closeMeetingCreateView();
      this.editingMeetingId = null;
    } catch (error) {
      console.error("Erreur modification r\u00E9union:", error);
      this.showCallToast("Erreur lors de la modification");
    }
    return;
  }

  // R\u00E9cup\u00E9rer la politique d'acc\u00E8s
  const accessPolicy = document.getElementById("access-approval").classList.contains("active") ? "approval" : "direct";

  if (musicFiles.some((file) => !/^audio\//i.test(file.type))) {
    this.showCallToast("Choisis des fichiers audio valides");
    return;
  }
  this.meetingCreateSubmitting = true;
  let waitingMusicTracks;
  try {
    waitingMusicTracks = await Promise.all(musicFiles.map((file) => new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve({ dataUrl: reader.result, name: file.name });
      reader.onerror = reject;
      reader.readAsDataURL(file);
    })));
  } catch (error) {
    this.meetingCreateSubmitting = false;
    console.error("Erreur lecture de la musique d\u2019attente:", error);
    this.showCallToast("Impossible de lire un des fichiers audio");
    return;
  }
  this.waitingMusicTracks = waitingMusicTracks;
  this.waitingMusicTrackIndex = 0;
  this.waitingMusicDataUrl = waitingMusicTracks[0]?.dataUrl || null;
  this.waitingMusicTitle = waitingMusicTracks.map((track) => track.name).join(" \u2022 ");
  this.waitingMusicLocallyEnabled = true;
  this.waitingMusicLocallyPaused = false;
  this.waitingMusicStoppedForMeeting = false;

  // APER\u00C7U LOCAL IMM\u00C9DIAT : l'h\u00F4te doit ENTENDRE que la musique choisie
  // fonctionne (sinon un fichier illisible ou un \u00E9chec d'envoi passerait
  // inaper\u00E7u). Le clic sur \u00AB Cr\u00E9er \u00BB compte comme geste utilisateur, donc
  // l'autoplay est autoris\u00E9 par la WebView.
  this.playWaitingMusicLocally(0).then(() => {
    if (this.waitingMusicBlocked) {
      this.showCallToast("\u26A0\uFE0F Musique enregistr\u00E9e, mais lecture bloqu\u00E9e \u2014 elle d\u00E9marrera en salle d'attente");
    } else {
      this.showCallToast(`\uD83C\uDFA7 Aper\u00E7u : \u00AB ${waitingMusicTracks[0]?.name || "musique"} \u00BB joue en local`);
    }
  });

  // ANTI-SATURATION WS : les dataUrls de la musique ne passent PLUS dans le
  // message meeting-create (un message de dizaines de Mo faisait mourir le
  // socket => \u00AB Aucune r\u00E9ponse du serveur \u00BB r\u00E9p\u00E9t\u00E9e + cr\u00E9ation impossible).
  // Les fichiers sont t\u00E9l\u00E9vers\u00E9s en HTTP apr\u00E8s la cr\u00E9ation (voir
  // handleMeetingCreated) ; on garde ici un aper\u00E7u LOCAL pour l'h\u00F4te.
  this._pendingWaitingMusicFiles = musicFiles.filter(Boolean);
  this.createMeeting(title, datetime, duration, isVideo, [], description, accessPolicy, []);
};

/**
 * cancelMeeting() - (Hote) annule la reunion en cours d'edition apres confirmation.
 * Sans effet si this.editingMeetingId est vide. Affiche confirmMeetingAction("Annuler la reunion")
 * ; si confirme et WebSocket ouvert, envoie { type: "meeting-cancel", meetingId } via sendSignal
 * (le serveur notifie les invites et ferme la salle), affiche le toast "Reunion annulee", ferme
 * le formulaire, remet this.editingMeetingId a null et relance listMeetings si la liste est
 * affichee (this.meetingListView). En cas d'erreur : console.error + toast.
 */
Meetings.prototype.cancelMeeting = async function() {
  if (!this.editingMeetingId) return;

  if (await this.confirmMeetingAction("Annuler la r\u00e9union", "\u00cates-vous s\u00fbr de vouloir annuler cette r\u00e9union ?")) {
    try {
      const isConnected = this.wsReadyState === WebSocket.OPEN || (this.ws && this.ws.readyState === WebSocket.OPEN);
      if (!isConnected) {
        this.showCallToast("Connexion requise");
        return;
      }
      this.sendSignal({ type: "meeting-cancel", meetingId: this.editingMeetingId });
      this.showCallToast("R\u00E9union annul\u00E9e");
      this.closeMeetingCreateView();
      this.editingMeetingId = null;

      // Rafra\u00EEchir la liste si affich\u00E9e
      if (this.meetingListView) {
        this.listMeetings();
      }
    } catch (error) {
      console.error("Erreur annulation r\u00E9union:", error);
      this.showCallToast("Erreur lors de l'annulation");
    }
  }
};

/**
 * showMeetingCreatedView(data) - Affiche l'ecran "Reunion creee" : titre, date, code, lien et controles musique d'attente.
 * Si this.meetingCreatedView existe, le re-active et synchronise les boutons musique. Sinon
 * insere #meeting-created-view : recap (titre/date/duree/type), bloc code (copy-code ->
 * copyMeetingCode), bloc lien (copy-link -> copyMeetingText), section musique (music-toggle ->
 * toggleWaitingMusicLocally ; music-stop-local -> stopWaitingMusicLocally + toast) et boutons
 * start -> startMeeting(data.code) et share -> shareMeetingLink(data.link). Les clics sont
 * delegues sur la vue via les attributs data-created-action.
 */
Meetings.prototype.showMeetingCreatedView = function(data) {
  if (this.meetingCreatedView) {
    this.meetingCreatedView.classList.add("active");
    this.updateWaitingMusicControls();
    return;
  }

  const html = `
    <div class="view-container meeting-created-view" id="meeting-created-view">
      <div class="app-container">
        <div class="header">
          <button class="icon-btn-top" onclick="window.closeMeetingCreatedView()">
            <i class="fa-solid fa-arrow-left"></i>
          </button>
          <div class="contact-info">
            <div class="contact-name">R\u00E9union cr\u00E9\u00E9e</div>
          </div>
          <div style="width: 40px;"></div>
        </div>

        <div style="flex: 1; width: 100%; display: flex; flex-direction: column; align-items: center; justify-content: flex-start; gap: 15px; padding: 0 16px; overflow-y: auto;">
          <div style="width: 80px; height: 80px; border-radius: 50%; background: linear-gradient(145deg, #00a884, #008f6f);
                     display: flex; align-items: center; justify-content: center; flex-shrink: 0;">
            <i class="fa-solid fa-calendar-check" style="font-size: 35px; color: white;"></i>
          </div>

          <div style="text-align: center;">
            <div style="font-size: 18px; font-weight: 500; color: white; margin-bottom: 4px;">${window.escapeHtml(data.title || "R\u00e9union sans titre")}</div>
            <div style="font-size: 12px; color: #8696a0;">
              ${new Date(data.scheduledAt).toLocaleString('fr-FR', {
                weekday: 'short',
                day: 'numeric',
                month: 'short',
                hour: '2-digit',
                minute: '2-digit'
              })}
            </div>
            <div style="font-size: 12px; color: #8696a0; margin-top: 2px;">
              Dur\u00E9e: ${data.durationMin} min \u2022 ${data.isVideo ? 'Vid\u00E9o' : 'Audio'}
            </div>
          </div>

          <div style="background: #222d34; padding: 12px; border-radius: 10px; width: 100%; text-align: center;">
            <div style="font-size: 11px; color: #8696a0; margin-bottom: 6px;">Code de la r\u00E9union</div>
            <div style="font-size: 22px; font-weight: 600; color: #00a884; letter-spacing: 2px; margin-bottom: 8px;">
              ${window.escapeHtml(data.code || "") }
            </div>
            <button data-created-action="copy-code"
                    style="padding: 8px 16px; background: #374045; border: none; border-radius: 16px;
                           color: white; font-size: 13px; cursor: pointer; display: inline-flex; align-items: center; gap: 6px;">
              <i class="fa-solid fa-copy"></i>
              Copier
            </button>
          </div>

          <div style="background: #222d34; padding: 12px; border-radius: 10px; width: 100%; text-align: center;">
            <div style="font-size: 11px; color: #8696a0; margin-bottom: 6px;">Lien de partage</div>
            <div style="font-size: 12px; color: white; word-break: break-all; margin-bottom: 8px; padding: 6px; background: #1f2c33; border-radius: 6px;">
              ${window.escapeHtml(data.link || "")}
            </div>
            <button data-created-action="copy-link"
                    style="padding: 8px 16px; background: #374045; border: none; border-radius: 16px;
                           color: white; font-size: 13px; cursor: pointer; display: inline-flex; align-items: center; gap: 6px;">
              <i class="fa-solid fa-copy"></i>
              Copier
            </button>
          </div>

          <section class="waiting-music-controls" aria-label="Musique d'attente"
                   style="background:#222d34; padding:12px; border-radius:10px; width:100%; text-align:left;">
            <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:4px;">
              <strong style="color:white; font-size:13px;"><i class="fa-solid fa-music"></i> Musique d'attente</strong>
              <span id="waiting-music-track-pos" style="color:#8696a0; font-size:12px;"></span>
            </div>
            <span id="meeting-waiting-music-title" class="waiting-music-title">Aucune musique s\u00E9lectionn\u00E9e</span>
            <span id="waiting-music-status" class="waiting-music-status"></span>
            <div style="display:flex; gap:8px; margin-top:8px; flex-wrap:wrap;">
              <button id="meeting-waiting-music-toggle" data-created-action="music-toggle" type="button" disabled
                      style="flex:1; min-height:38px; padding:0 12px; background:#00a884; border:none; border-radius:16px;
                             color:white; font-size:13px; cursor:pointer;">\u00C9couter la musique</button>
              <button id="meeting-waiting-music-stop-local" data-created-action="music-stop-local" type="button" disabled
                      title="Arr\u00EAte la musique uniquement sur VOTRE \u00E9cran \u2014 les participants continuent de l'entendre"
                      style="flex:1; min-height:38px; padding:0 12px; background:#374045; border:none; border-radius:16px;
                             color:white; font-size:13px; cursor:pointer;">
                <i class="fa-solid fa-stop"></i> Stop (chez moi)
              </button>
            </div>
          </section>

          <div style="width: 100%; display: flex; flex-direction: column; gap: 8px;">
            <button data-created-action="start"
                    style="width: 100%; padding: 12px; background: #00a884; border: none; border-radius: 20px;
                           color: white; font-size: 15px; font-weight: 500; cursor: pointer; display: flex;
                           align-items: center; justify-content: center; gap: 8px;">
              <i class="fa-solid fa-play"></i>
              D\u00E9marrer maintenant
            </button>
            <button data-created-action="share"
                    style="width: 100%; padding: 12px; background: #374045; border: none; border-radius: 20px;
                           color: white; font-size: 15px; font-weight: 500; cursor: pointer; display: flex;
                           align-items: center; justify-content: center; gap: 8px;">
              <i class="fa-solid fa-share-nodes"></i>
              Partager
            </button>
          </div>
        </div>
      </div>
    </div>
  `;

  document.body.insertAdjacentHTML("beforeend", html);
  this.meetingCreatedView = document.getElementById("meeting-created-view");
  this.meetingCreatedView.addEventListener("click", (event) => {
    const action = event.target.closest("[data-created-action]")?.dataset.createdAction;
    if (action === "copy-code") this.copyMeetingCode(data.code);
    if (action === "copy-link") this.copyMeetingText(data.link, "Lien");
    if (action === "start") this.startMeeting(data.code);
    if (action === "share") this.shareMeetingLink(data.link);
    if (action === "music-toggle") this.toggleWaitingMusicLocally();
    if (action === "music-stop-local") {
      this.stopWaitingMusicLocally();
      this.showCallToast("\u23F9 Musique arr\u00EAt\u00E9e chez vous \u2014 les participants l'entendent toujours");
    }
  });
  // Synchroniser les boutons musique avec l'\u00E9tat r\u00E9el (morceaux pr\u00E9sents ?)
  this.updateWaitingMusicControls();
  this.meetingCreatedView.classList.add("active");
};

/**
 * closeMeetingCreatedView() - Ferme l'ecran "Reunion creee".
 * Retire la classe "active" de this.meetingCreatedView puis, apres 300 ms (animation CSS),
 * supprime l'element du DOM et remet this.meetingCreatedView a null. Aucun effet si la vue
 * n'existe pas. N'arrete pas la musique d'attente locale.
 */
Meetings.prototype.closeMeetingCreatedView = function() {
  if (this.meetingCreatedView) {
    this.meetingCreatedView.classList.remove("active");
    setTimeout(() => {
      if (this.meetingCreatedView) {
        this.meetingCreatedView.remove();
        this.meetingCreatedView = null;
      }
    }, 300);
  }
};

/**
 * copyMeetingCode(code) - Copie le code de la reunion dans le presse-papiers.
 * Toast "Code indisponible" et sortie si code vide. Prefere navigator.clipboard.writeText
 * (toast "Code copie: <code>" au succes, "Echec de la copie" sinon) ; sinon retombe sur
 * la methode de secours copyMeetingText(code, "Code").
 */
Meetings.prototype.copyMeetingCode = function(code) {
  if (!code) {
    this.showCallToast("Code indisponible");
    return;
  }
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(code).then(
      () => this.showCallToast("Code copi\u00E9: " + code),
      () => this.showCallToast("\u00C9chec de la copie")
    );
  } else {
    this.copyMeetingText(code, "Code");
  }
};

/**
 * shareMeetingLink(link) - Partage le lien d'invitation de la reunion.
 * Si navigator.share existe : feuille de partage (titre "Rejoindre ma reunion", url=link),
 * annulation ignoree en console.log. Sinon copie via navigator.clipboard.writeText (toast
 * "Lien copie" ou "Echec de la copie") ; sinon fallback copyMeetingText(link, "Lien").
 */
Meetings.prototype.shareMeetingLink = function(link) {
  if (navigator.share) {
    navigator.share({
      title: "Rejoindre ma r\u00E9union",
      text: "Rejoins ma r\u00E9union via ce lien :",
      url: link,
    }).catch((err) => console.log("Share error:", err));
  } else if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(link).then(
      () => this.showCallToast("Lien copi\u00E9"),
      () => this.showCallToast("\u00C9chec de la copie")
    );
  } else {
    this.copyMeetingText(link, "Lien");
  }
};

// ===== R\u00C9UNION INSTANTAN\u00C9E (\u00E9quivalent de "Nouvelle r\u00E9union" dans Google Meet) =====
/**
 * startInstantMeeting() - Cree et programme le demarrage immediat d'une reunion instantanee.
 * Anti double-clic : this.instantMeetingPending=true puis remis a false par un setTimeout
 * de 25 s (securite si la creation echoue). Appelle createMeeting("Reunion de <myId>",
 * date now+3 s en ISO, duree 480 min, video, aucun invite, description vide, acces "direct")
 * ; le message meeting-create part ensuite et handleMeetingCreated poursuit l'affichage.
 */
Meetings.prototype.startInstantMeeting = function() {
  if (this.instantMeetingPending) return; // anti double-clic
  this.instantMeetingPending = true;
  setTimeout(() => { this.instantMeetingPending = false; }, 25000); // s\u00E9curit\u00E9 si la cr\u00E9ation \u00E9choue

  this.createMeeting(
    "R\u00E9union de " + (this.myId || "moi"),
    new Date(Date.now() + 3000).toISOString(), // d\u00E9marre dans 3 s
    480,       // dur\u00E9e max autoris\u00E9e par le serveur
    true,      // vid\u00E9o
    [],        // pas d'invit\u00E9s : on partage le code
    "",
    "direct",  // entr\u00E9e libre avec le code
    [],        // pas de musique d'attente en instantan\u00E9
    true       // instantan\u00E9e : l'invit\u00E9 approuv\u00E9 attend le d\u00E9marrage de l'h\u00F4te
  );
};

/**
 * startMeetingFromCreated(code) - (Hote) ferme l'ecran "Reunion creee" puis demarre la reunion.
 * Enchene simplement closeMeetingCreatedView() puis startMeeting(code), qui enverra le
 * message { type: "meeting-force-start" } au serveur.
 */
Meetings.prototype.startMeetingFromCreated = function(code) {
  this.closeMeetingCreatedView();
  this.startMeeting(code);
};

/**
 * startMeeting(code) - (Hote) demande au serveur le demarrage force de la reunion (avant l'heure ou a l'heure).
 * Normalise le code (normalizeMeetingCode, toast "Code requis" si vide) et verifie le WebSocket
 * (toast "Connexion requise" sinon). Passe en mode reunion cote client avant la reponse serveur :
 * this.groupIsMeeting=true, stopWaitingMusicLocally() + this.waitingMusicStoppedForMeeting=true,
 * this.groupDowngradingToOneToOne=false, stocke this.meetingPendingCode=cleanCode, puis envoie
 * { type: "meeting-force-start", code } via sendSignal. La confirmation serveur declenche la
 * suite (salle d'attente ou entree directe).
 */
Meetings.prototype.startMeeting = function(code) {
  console.log("\uD83D\uDCC5 [MEETING] startMeeting appel\u00E9 pour code:", code);

  const cleanCode = this.normalizeMeetingCode(code);
  if (!cleanCode) {
    this.showCallToast("Code requis");
    return;
  }

  const isConnected = this.wsReadyState === WebSocket.OPEN || (this.ws && this.ws.readyState === WebSocket.OPEN);
  if (!isConnected) {
    this.showCallToast("Connexion requise");
    return;
  }

  // On marque imm\u00E9diatement la r\u00E9union comme live c\u00F4t\u00E9 client pour emp\u00EAcher toute
  // rebasculer automatiquement en 1-\u00E0-1 tant que la confirmation serveur n'est pas revenue.
  this.groupIsMeeting = true;
  this.waitingMusicStoppedForMeeting = true;
  this.stopWaitingMusicLocally();
  this.groupDowngradingToOneToOne = false;
  this.meetingPendingCode = cleanCode;
  this.sendSignal({
    type: "meeting-force-start",
    code: cleanCode,
  });

  console.log("\uD83D\uDCC5 [MEETING] Demande de d\u00E9marrage forc\u00E9 pour:", cleanCode);
};

/**
 * showMeetingJoinView(prefillCode) - Affiche l'ecran de saisie du code pour rejoindre une reunion.
 * Si this.meetingJoinView existe, le re-active et pre-remplit #meeting-code-input avec
 * prefillCode. Sinon insere la vue #meeting-join-view : champ code (uppercase, caracteres
 * [A-Z0-9-] seulement, max 11, filtre en direct via oninput) et bouton "Rejoindre"
 * (confirmJoinMeeting). Focus automatique du champ apres 100 ms.
 */
Meetings.prototype.showMeetingJoinView = function(prefillCode) {
  if (this.meetingJoinView) {
    this.meetingJoinView.classList.add("active");
    if (prefillCode) {
      const input = document.getElementById("meeting-code-input");
      if (input) input.value = prefillCode;
    }
    return;
  }

  const html = `
    <div class="view-container meeting-join-view" id="meeting-join-view">
      <div class="app-container">
        <div class="header">
          <button class="icon-btn-top" onclick="window.closeMeetingJoinView()">
            <i class="fa-solid fa-arrow-left"></i>
          </button>
          <div class="contact-info">
            <div class="contact-name">Rejoindre une r\u00E9union</div>
          </div>
          <div style="width: 40px;"></div>
        </div>

        <div style="flex: 1; width: 100%; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 30px; padding: 0 16px;">
          <div style="width: 120px; height: 120px; border-radius: 50%; background: linear-gradient(145deg, #2a3942, #1f2c33);
                     display: flex; align-items: center; justify-content: center;">
            <i class="fa-solid fa-key" style="font-size: 50px; color: #8696a0;"></i>
          </div>

          <div style="width: 100%;">
            <label style="color: #8696a0; font-size: 13px; margin-bottom: 8px; display: block;">Code de la r\u00E9union</label>
            <input type="text" id="meeting-code-input" placeholder="ABC-123-XYZ" maxlength="11"
                   style="width: 100%; padding: 16px; background: #222d34; border: 1px solid #374045;
                          border-radius: 12px; color: white; font-size: 20px; font-weight: 500; text-align: center;
                          letter-spacing: 2px; text-transform: uppercase; outline: none;"
                   oninput="this.value = this.value.toUpperCase().replace(/[^A-Z0-9-]/g, '')"
                   value="${window.escapeHtml(prefillCode || '')}">
          </div>

          <div style="width: 100%;">
            <button onclick="window.confirmJoinMeeting()"
                    style="width: 100%; padding: 14px; background: #00a884; border: none; border-radius: 24px;
                           color: white; font-size: 16px; font-weight: 500; cursor: pointer;">
              Rejoindre
            </button>
          </div>
        </div>
      </div>
    </div>
  `;

  document.body.insertAdjacentHTML("beforeend", html);
  this.meetingJoinView = document.getElementById("meeting-join-view");
  this.meetingJoinView.classList.add("active");

  setTimeout(() => {
    const input = document.getElementById("meeting-code-input");
    if (input) input.focus();
  }, 100);
};

/**
 * closeMeetingJoinView() - Ferme l'ecran de saisie du code.
 * Retire la classe "active" de this.meetingJoinView puis, apres 300 ms (animation CSS),
 * supprime l'element du DOM et remet this.meetingJoinView a null. Aucun effet si absent.
 */
Meetings.prototype.closeMeetingJoinView = function() {
  if (this.meetingJoinView) {
    this.meetingJoinView.classList.remove("active");
    setTimeout(() => {
      if (this.meetingJoinView) {
        this.meetingJoinView.remove();
        this.meetingJoinView = null;
      }
    }, 300);
  }
};

// ===== \u00C9CRAN DE PR\u00C9VISUALISATION (NOUVEAU) =====

/**
 * showMeetingPreviewView(code, meetingIsVideo) - Affiche l'apercu camera/micro avant d'entrer dans la reunion.
 * Passe la phase a PREVIEW (_setMeetingPhase), re-active la vue si elle existe deja, sinon
 * insere #meeting-preview-view : video #preview-video, boutons #preview-mic-btn/#preview-cam-btn,
 * selecteurs camera/micro (selectCamera/selectMicrophone), carte code (copie -> copyMeetingText)
 * et bouton "Rejoindre" -> confirmJoinMeetingFromPreview. Ajoute "meeting-ui-active" au body,
 * initialise meetingMediaAdapter, met previewMicEnabled et previewCamEnabled a true puis lance
 * startPreview() puis loadPreviewDevices(). Charge aussi titre/organisateur via
 * meetingService.loadMeetingByCode et complete previewMeetingIsVideo (stockee) si
 * meetingIsVideo n'est pas un booleen.
 */
Meetings.prototype.showMeetingPreviewView = async function(code, meetingIsVideo) {
  this._setMeetingPhase(Meetings.MEETING_PHASES.PREVIEW);
  if (this.meetingPreviewView) {
    this.meetingPreviewView.classList.add("active");
    return;
  }
  this.previewMeetingIsVideo = typeof meetingIsVideo === "boolean" ? meetingIsVideo : null;

  // Initialiser l'adaptateur m\u00E9dia
  if (window.meetingMediaAdapter && window.callManager) {
    meetingMediaAdapter.initialize(window.callManager);
  }

  const html = `
    <div class="view-container meeting-preview-view" id="meeting-preview-view">
      <div class="app-container">
        <div class="header">
          <button class="icon-btn-top" onclick="window.closeMeetingPreviewView()">
            <i class="fa-solid fa-arrow-left"></i>
          </button>
          <div class="contact-info">
            <div class="contact-name">Pr\u00E9visualisation</div>
          </div>
          <div style="width: 40px;"></div>
        </div>

        <div class="preview-container">
          <div class="meeting-preview-info">
            <h2 id="preview-meeting-title">Chargement...</h2>
            <div class="organizer" id="preview-meeting-organizer">
              <i class="fa-solid fa-user"></i>
              <span>Organisateur: --</span>
            </div>
          </div>

          <div class="preview-video" id="preview-video-container">
            <video id="preview-video" autoplay muted playsinline></video>
            <div class="avatar" id="preview-avatar" style="display: none;">
              <i class="fa-solid fa-user"></i>
            </div>
          </div>

          <div class="preview-controls">
            <button class="preview-control-btn active" id="preview-mic-btn" onclick="window.togglePreviewMic()">
              <i class="fa-solid fa-microphone"></i>
            </button>
            <button class="preview-control-btn active" id="preview-cam-btn" onclick="window.togglePreviewCam()">
              <i class="fa-solid fa-video"></i>
            </button>
          </div>

          <div class="device-selector" id="camera-selector-container" style="display: none;">
            <label style="color: #8696a0; font-size: 13px; margin-bottom: 8px; display: block;">Cam\u00E9ra</label>
            <select id="camera-select" onchange="window.selectCamera(this.value)">
              <option value="">Cam\u00E9ra par d\u00E9faut</option>
            </select>
          </div>

          <div class="device-selector" id="mic-selector-container" style="display: none;">
            <label style="color: #8696a0; font-size: 13px; margin-bottom: 8px; display: block;">Microphone</label>
            <select id="mic-select" onchange="window.selectMicrophone(this.value)">
              <option value="">Microphone par d\u00E9faut</option>
            </select>
          </div>
          <div class="meeting-code-card">
            <div>
              <span>Code de la r\u00E9union</span>
              <strong>${window.escapeHtml(code)}</strong>
            </div>
            <button class="meeting-code-copy" data-action="copy-meeting-code" aria-label="Copier le code de la r\u00E9union">
              <i class="fa-solid fa-copy"></i>
            </button>
          </div>
        </div>
        <button class="join-button" id="join-meeting-btn" data-action="join-meeting-code">
          Rejoindre la r\u00E9union
        </button>
      </div>
    </div>
  `;

  document.body.insertAdjacentHTML("beforeend", html);
  this.meetingPreviewView = document.getElementById("meeting-preview-view");
  this.meetingPreviewView.classList.add("active");
  document.body.classList.add("meeting-ui-active");
  this.meetingPreviewView.addEventListener("click", (event) => {
    if (event.target.closest("[data-action=copy-meeting-code]")) this.copyMeetingText(code, "Code");
    if (event.target.closest("[data-action=join-meeting-code]")) this.confirmJoinMeetingFromPreview(code);
  });

  // Afficher la pr\u00E9visualisation sans attendre la requ\u00EAte r\u00E9seau des d\u00E9tails.
  this.previewMicEnabled = true;
  this.previewCamEnabled = true;
  this.previewStream = null;
  this.startPreview().then(() => this.loadPreviewDevices());

  // Charger les infos de la r\u00E9union
  try {
    if (window.meetingService) {
      const meeting = await meetingService.loadMeetingByCode(code);
      if (typeof meetingIsVideo !== "boolean" && typeof meeting?.isVideo === "boolean") {
        this.previewMeetingIsVideo = meeting.isVideo;
      }
      const titleEl = document.getElementById("preview-meeting-title");
      const orgEl = document.getElementById("preview-meeting-organizer");
      if (titleEl) titleEl.textContent = (meeting && meeting.title) || "R\u00E9union";
      if (orgEl) orgEl.innerHTML = `
        <i class="fa-solid fa-user"></i>
        <span>Organisateur: ${window.escapeHtml((meeting && meeting.createdBy) || "Inconnu")}</span>
      `;
    }
  } catch (error) {
    console.error("Erreur chargement r\u00E9union:", error);
  }

};

/**
 * closeMeetingPreviewView() - Ferme l'apercu camera/micro et libere le flux media.
 * Appelle stopPreview() (stop des pistes de this.previewStream + meetingMediaAdapter.stopPreview),
 * retire "meeting-ui-active" du body, puis retire la classe "active" de this.meetingPreviewView
 * et, apres 300 ms (animation CSS), supprime l'element du DOM et remet this.meetingPreviewView
 * a null.
 */
Meetings.prototype.closeMeetingPreviewView = function() {
  this.stopPreview();
  document.body.classList.remove("meeting-ui-active");

  if (this.meetingPreviewView) {
    this.meetingPreviewView.classList.remove("active");
    setTimeout(() => {
      if (this.meetingPreviewView) {
        this.meetingPreviewView.remove();
        this.meetingPreviewView = null;
      }
    }, 300);
  }
};

/**
 * loadPreviewDevices() - Remplit les menus camera/micro de l'apercu depuis enumerateDevices.
 * Attend meetingMediaAdapter.getDevices(). Si plus d'une camera (resp. micro), affiche
 * #camera-selector-container (resp. #mic-selector-container) et ajoute une <option> par
 * peripherique dans #camera-select (resp. #mic-select), valeur = deviceId, texte = label
 * du peripherique ou un libelle par defaut. En cas d'erreur : console.error uniquement.
 */
Meetings.prototype.loadPreviewDevices = async function() {
  try {
    const devices = await meetingMediaAdapter.getDevices();

    const cameraSelect = document.getElementById("camera-select");
    const micSelect = document.getElementById("mic-select");
    const camContainer = document.getElementById("camera-selector-container");
    const micContainer = document.getElementById("mic-selector-container");

    if (cameraSelect && camContainer && devices.cameras && devices.cameras.length > 1) {
      camContainer.style.display = "block";
      devices.cameras.forEach(device => {
        const option = document.createElement("option");
        option.value = device.deviceId;
        option.textContent = device.label || `Cam\u00E9ra ${device.deviceId.slice(0, 8)}`;
        cameraSelect.appendChild(option);
      });
    }

    if (micSelect && micContainer && devices.microphones && devices.microphones.length > 1) {
      micContainer.style.display = "block";
      devices.microphones.forEach(device => {
        const option = document.createElement("option");
        option.value = device.deviceId;
        option.textContent = device.label || `Microphone ${device.deviceId.slice(0, 8)}`;
        micSelect.appendChild(option);
      });
    }
  } catch (error) {
    console.error("Erreur chargement p\u00E9riph\u00E9riques:", error);
  }
};

/**
 * startPreview() - Ouvre le flux camera/micro de l'apercu et l'affiche dans la vignette.
 * Stoppe le flux precedent, demande sous Cordova les permissions natives camera (si
 * this.previewCamEnabled) et micro, puis recupere le flux via meetingMediaAdapter.preparePreview()
 * dans this.previewStream. Si video et pistes video presentes : source de #preview-video, avatar
 * masque, classe "audio-only" retiree de #preview-video-container ; sinon video masquee, avatar
 * affiche, "audio-only" ajoutee. En cas d'echec (camera occupee, refus) : bascule audio-only,
 * this.previewCamEnabled = false et toast "Camera indisponible - mode audio".
 */
Meetings.prototype.startPreview = async function() {
  try {
    this.stopPreview();

    // Sur Android, obtenir les autorisations natives avant l'appel WebRTC \u00E9vite
    // que la WebView rejette la cam\u00E9ra alors que l'appareil l'a d\u00E9j\u00E0 autoris\u00E9e.
    if (window.cordova && cordova.plugins && cordova.plugins.permissions) {
      const cameraGranted = !this.previewCamEnabled || await this.requestCameraPermission();
      const microphoneGranted = await this.requestMicrophonePermission();
      if (!cameraGranted || !microphoneGranted) {
        throw new Error("Autorisation cam\u00E9ra ou microphone refus\u00E9e");
      }
    }

    const isVideo = this.previewCamEnabled;
    this.previewStream = await meetingMediaAdapter.preparePreview(isVideo, this.previewMicEnabled);

    const videoElement = document.getElementById("preview-video");
    const avatarElement = document.getElementById("preview-avatar");
    const container = document.getElementById("preview-video-container");
    if (!videoElement || !container) return;

    if (isVideo && this.previewStream && this.previewStream.getVideoTracks().length > 0) {
      videoElement.srcObject = this.previewStream;
      videoElement.style.display = "block";
      if (avatarElement) avatarElement.style.display = "none";
      container.classList.remove("audio-only");
    } else {
      videoElement.style.display = "none";
      if (avatarElement) avatarElement.style.display = "flex";
      container.classList.add("audio-only");
    }
  } catch (error) {
    console.error("Erreur d\u00E9marrage pr\u00E9visualisation:", error);
    // Cam\u00E9ra d\u00E9j\u00E0 utilis\u00E9e ailleurs : bascule audio-only sans planter
    const videoElement = document.getElementById("preview-video");
    const avatarElement = document.getElementById("preview-avatar");
    const container = document.getElementById("preview-video-container");
    if (videoElement) videoElement.style.display = "none";
    if (avatarElement) avatarElement.style.display = "flex";
    if (container) container.classList.add("audio-only");
    this.previewCamEnabled = false;
    this.showCallToast("Cam\u00E9ra indisponible \u2014 mode audio");
  }
};

/**
 * stopPreview() - Coupe definitivement le flux de l'apercu.
 * Stoppe chaque piste (track.stop()) de this.previewStream puis met cette propriete a null,
 * et appelle meetingMediaAdapter.stopPreview(). Ne fait rien si aucun flux n'existe.
 */
Meetings.prototype.stopPreview = function() {
  if (this.previewStream) {
    this.previewStream.getTracks().forEach(track => track.stop());
    this.previewStream = null;
  }
  meetingMediaAdapter.stopPreview();
};

/**
 * togglePreviewMic() - Inverse l'etat du micro de l'apercu avant d'entrer dans la reunion.
 * Bascule this.previewMicEnabled et met a jour #preview-mic-btn (classes active/inactive,
 * icone fa-microphone ou fa-microphone-slash). Passe track.enabled sur les pistes audio de
 * this.previewStream ou meetingMediaAdapter.preparedMedia. Si reactivation alors qu'aucune
 * piste audio n'existe, relance startPreview() pour rouvrir un flux.
 */
Meetings.prototype.togglePreviewMic = function() {
  this.previewMicEnabled = !this.previewMicEnabled;

  const btn = document.getElementById("preview-mic-btn");
  if (this.previewMicEnabled) {
    btn.classList.remove("inactive");
    btn.classList.add("active");
    btn.innerHTML = '<i class="fa-solid fa-microphone"></i>';
  } else {
    btn.classList.remove("active");
    btn.classList.add("inactive");
    btn.innerHTML = '<i class="fa-solid fa-microphone-slash"></i>';
  }

  const stream = this.previewStream || meetingMediaAdapter.preparedMedia;
  const audioTracks = stream?.getAudioTracks?.() || [];
  audioTracks.forEach(track => { track.enabled = this.previewMicEnabled; });
  if (this.previewMicEnabled && audioTracks.length === 0) this.startPreview();
};

/**
 * togglePreviewCam() - Inverse l'etat de la camera de l'apercu avant d'entrer dans la reunion.
 * Bascule this.previewCamEnabled et met a jour #preview-cam-btn (classes active/inactive,
 * icone fa-video ou fa-video-slash). Passe track.enabled sur les pistes video de this.previewStream
 * ou meetingMediaAdapter.preparedMedia, puis bascule l'affichage #preview-video / #preview-avatar
 * et la classe "audio-only" sur #preview-video-container. Si reactivation sans piste video
 * disponible, relance startPreview().
 */
Meetings.prototype.togglePreviewCam = function() {
  this.previewCamEnabled = !this.previewCamEnabled;

  const btn = document.getElementById("preview-cam-btn");
  if (this.previewCamEnabled) {
    btn.classList.remove("inactive");
    btn.classList.add("active");
    btn.innerHTML = '<i class="fa-solid fa-video"></i>';
  } else {
    btn.classList.remove("active");
    btn.classList.add("inactive");
    btn.innerHTML = '<i class="fa-solid fa-video-slash"></i>';
  }

  const videoElement = document.getElementById("preview-video");
  const avatarElement = document.getElementById("preview-avatar");
  const container = document.getElementById("preview-video-container");
  const stream = this.previewStream || meetingMediaAdapter.preparedMedia;
  const videoTracks = stream?.getVideoTracks?.() || [];
  videoTracks.forEach(track => { track.enabled = this.previewCamEnabled; });
  if (videoElement) videoElement.style.display = this.previewCamEnabled && videoTracks.length ? "block" : "none";
  if (avatarElement) avatarElement.style.display = this.previewCamEnabled && videoTracks.length ? "none" : "flex";
  if (container) container.classList.toggle("audio-only", !this.previewCamEnabled || !videoTracks.length);
  if (this.previewCamEnabled && videoTracks.length === 0) this.startPreview();
};

/**
 * selectCamera(deviceId) - Change la camera utilisee pour l'apercu.
 * Transmet le deviceId a meetingMediaAdapter.selectCamera() puis relance startPreview(),
 * qui stoppe l'ancien flux et en rouvre un nouveau avec la camera choisie.
 */
Meetings.prototype.selectCamera = function(deviceId) {
  meetingMediaAdapter.selectCamera(deviceId);
  this.startPreview();
};

/**
 * selectMicrophone(deviceId) - Change le micro utilise pour l'apercu.
 * Transmet le deviceId a meetingMediaAdapter.selectMicrophone() puis relance startPreview(),
 * qui stoppe l'ancien flux et en rouvre un nouveau avec le micro choisi.
 */
Meetings.prototype.selectMicrophone = function(deviceId) {
  meetingMediaAdapter.selectMicrophone(deviceId);
  this.startPreview();
};

/**
 * confirmJoinMeetingFromPreview(code) - Depuis l'apercu, lance la connexion a la reunion.
 * Desactive #join-meeting-btn (texte "Connexion..."), construit this.pendingMeetingMediaPreferences
 * = { microphoneEnabled: this.previewMicEnabled, cameraEnabled: meetingIsVideo && this.previewCamEnabled }
 * ou meetingIsVideo vient de this.previewMeetingIsVideo, meetingService.currentMeeting?.isVideo ou
 * this.previewCamEnabled. Appelle ensuite this.joinMeeting(code) puis closeMeetingPreviewView().
 * En cas d'erreur : toast "Erreur lors de la connexion", bouton reactive et startPreview() relance.
 */
Meetings.prototype.confirmJoinMeetingFromPreview = async function(code) {
  const btn = document.getElementById("join-meeting-btn");
  btn.disabled = true;
  btn.textContent = "Connexion...";

  try {
    const meetingIsVideo = this.previewMeetingIsVideo ?? meetingService.currentMeeting?.isVideo ?? this.previewCamEnabled;
    this.pendingMeetingMediaPreferences = {
      microphoneEnabled: this.previewMicEnabled,
      cameraEnabled: meetingIsVideo && this.previewCamEnabled,
    };
    // Rejoindre la r\u00E9union
    this.joinMeeting(code);
    this.closeMeetingPreviewView();
  } catch (error) {
    console.error("Erreur rejoindre r\u00E9union:", error);
    this.showCallToast("Erreur lors de la connexion");
    btn.disabled = false;
    btn.textContent = "Rejoindre la r\u00E9union";
    this.startPreview();
  }
};

/**
 * confirmJoinMeeting() - Valide le code saisi dans l'ecran de rejoindre et ouvre l'apercu.
 * Lit #meeting-code-input et normalise via normalizeMeetingCode() ; si le code est vide,
 * toast "Veuillez entrer un code" et sortie. Sinon ferme l'ecran de join (closeMeetingJoinView)
 * et ouvre la previsualisation avec showMeetingPreviewView(code).
 */
Meetings.prototype.confirmJoinMeeting = function() {
  const rawCode = document.getElementById("meeting-code-input").value;
  const code = this.normalizeMeetingCode(rawCode);
  if (!code) {
    this.showCallToast("Veuillez entrer un code");
    return;
  }
  this.closeMeetingJoinView();
  this.showMeetingPreviewView(code);
};

/**
 * showMeetingWaitingView(data) - Affiche la salle d'attente (#meeting-waiting-view) avec compte a rebours et musique d'attente.
 * Stocke this.meetingPendingCode, this.meetingPendingMeetingId, this.waitingMusicStoppedForMeeting ;
 * isCreator = (data.createdBy === this.myId). Si la vue existe deja : rajoute la classe "active",
 * relance _updateMeetingCountdown(data) et _updateWaitingRoomStatus() puis retour. Sinon insere le
 * HTML (titre, code copiable, compte a rebours #meeting-countdown, grille des participants en
 * attente #meeting-waiting-grid si !isCreator && data.waitingRoomId, boutons #waiting-mic-btn /
 * #waiting-cam-btn, section musique d'attente avec volume et playlist pour l'hote, bouton Demarrer
 * pour l'hote), lie les clics (startMeeting, copyMeetingText, selectWaitingMusic,
 * toggleWaitingMusicLocally, unlockWaitingMusic, stopWaitingMusicForEveryone/Locally,
 * setWaitingMusicVolume), reconduit les preferences de l'apercu via
 * _applyPendingMeetingMediaPreferences(), appelle _updateWaitingRoomStatus,
 * updateMeetingParticipantCount, renderWaitingMusicPlaylist, joue la musique localement si l'hote
 * a des morceaux, puis arme le compte a rebours via _updateMeetingCountdown(data).
 */
Meetings.prototype.showMeetingWaitingView = function(data) {
  this.meetingPendingCode = data.code;
  this.meetingPendingMeetingId = data.meetingId;
  this.waitingMusicStoppedForMeeting = false;
  const isCreator = data.createdBy === this.myId;
  const escape = window.escapeHtml;
  const meetingTitle = data.title || "R\u00E9union";
  const meetingCode = data.code ? this.normalizeMeetingCode(data.code) : "";
  const scheduledAt = data.startsAt || data.opensAt || data.scheduledAt;
  const scheduledStr = scheduledAt
    ? new Date(scheduledAt).toLocaleString("fr-FR", { weekday: "long", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" })
    : "Heure de d\u00E9marrage pr\u00E9vue";

  if (this.meetingWaitingView) {
    this.meetingWaitingView.classList.add("active");
    this._updateMeetingCountdown(data);
    this._updateWaitingRoomStatus();
    return;
  }

  const html = `
    <div class="view-container meeting-waiting-view active" id="meeting-waiting-view">
      <div class="app-container waiting-room-shell">
        <div class="header waiting-room-header">
          <button class="icon-btn-top" onclick="window.closeMeetingWaitingView()" aria-label="Quitter la salle d'attente">
            <i class="fa-solid fa-arrow-left"></i>
          </button>
          <div class="contact-info">
            <div class="contact-name">${isCreator ? "Vous &ecirc;tes l&rsquo;h&ocirc;te" : "Salle d'attente"}</div>
          </div>
          <span class="waiting-room-conn" id="waiting-room-conn" title="\u00C9tat de la connexion au serveur">
            <span class="conn-dot"></span>
            <span id="waiting-room-conn-text">Connexion\u2026</span>
          </span>
        </div>

        <main class="waiting-room-content${isCreator ? " is-host" : ""}">
          <section class="waiting-room-stage" aria-live="polite">
            <div class="waiting-room-stage-label"><span class="waiting-room-stage-icon"><i class="fa-regular fa-clock"></i></span> ${isCreator ? "R&Eacute;UNION PROGRAMM&Eacute;E" : "&Eacute;CRAN DE L&rsquo;H&Ocirc;TE"}</div>
            <div class="waiting-room-meeting-name" id="waiting-room-meeting-name">${escape(meetingTitle)}</div>
            <div class="waiting-room-code-chip">
              <i class="fa-solid fa-hashtag"></i>
              <span id="waiting-room-code">${escape(meetingCode)}</span>
              <button type="button" class="waiting-room-code-copy" id="waiting-room-code-copy" aria-label="Copier le code de la r\u00E9union">
                <i class="fa-regular fa-copy"></i>
              </button>
            </div>
            <p class="waiting-room-stage-title">${isCreator ? "Votre r&eacute;union commence dans" : "La r&eacute;union commence dans"}</p>
            <div class="waiting-room-countdown" id="meeting-countdown">--:--:--</div>
            <p class="waiting-room-stage-note">${escape(scheduledStr)}</p>
            <div class="waiting-room-media-note" id="waiting-room-media-note"></div>
          </section>

          ${!isCreator && data.waitingRoomId ? `<section class="waiting-room-participants">
            <div class="waiting-room-participants-heading">
              <div>
                <h2>Les participants</h2>
                <p>Vid&eacute;o et audio actifs entre vous en attendant l&rsquo;h&ocirc;te.</p>
              </div>
              <span class="waiting-room-live"><i class="fa-solid fa-circle"></i> EN ATTENTE \u00B7 <span id="waiting-participant-count">1</span></span>
            </div>
            <div id="meeting-waiting-grid" class="video-grid waiting-room-grid"></div>
            <div class="waiting-room-self-controls">
              <button class="waiting-room-self-btn active" id="waiting-mic-btn" type="button" aria-label="Activer ou couper mon micro">
                <i class="fa-solid fa-microphone"></i><span>Micro</span>
              </button>
              <button class="waiting-room-self-btn active" id="waiting-cam-btn" type="button" aria-label="Activer ou couper ma cam\u00E9ra">
                <i class="fa-solid fa-video"></i><span>Cam\u00E9ra</span>
              </button>
            </div>
          </section>` : ""}

          <div class="waiting-room-actions">
            ${isCreator ? `<button class="waiting-room-start" data-meeting-code="${escape(data.code)}"><i class="fa-solid fa-play"></i> D&eacute;marrer la r&eacute;union maintenant</button>` : ""}

            <section class="waiting-music-controls" aria-label="Musique d'attente">
              <div class="waiting-music-head">
                <strong>Musique d'attente</strong>
                <span class="waiting-music-track-pos" id="waiting-music-track-pos"></span>
              </div>
              <span class="waiting-music-title" id="meeting-waiting-music-title">Aucune musique s\u00E9lectionn\u00E9e</span>
              <span class="waiting-music-status" id="waiting-music-status"></span>
              <div class="waiting-music-progress">
                <span class="waiting-music-time" id="waiting-music-current-time">0:00</span>
                <div class="waiting-music-progress-track"><div class="waiting-music-progress-fill" id="waiting-music-progress-fill"></div></div>
                <span class="waiting-music-time" id="waiting-music-total-time">--:--</span>
              </div>
              <div class="waiting-music-buttons">
                <button id="waiting-music-unlock" type="button" class="waiting-music-unlock" style="display:none">
                  <i class="fa-solid fa-play"></i> Activer la musique
                </button>
                <button id="meeting-waiting-music-toggle" type="button" class="waiting-music-toggle" disabled>\u00C9couter la musique</button>
                ${isCreator ? `
                  <button id="meeting-waiting-music-stop-local" type="button" class="waiting-music-stop-all" disabled title="Arr\u00EAte la musique uniquement sur VOTRE \u00E9cran \u2014 les participants continuent de l'entendre">
                    <i class="fa-solid fa-stop"></i> Stop (chez moi)
                  </button>
                  <button id="meeting-waiting-music-stop-all" type="button" class="waiting-music-stop-all" disabled><i class="fa-solid fa-stop"></i> Arr\u00EAter chez tout le monde</button>` : ""}
              </div>
              <div class="waiting-music-volume-row" id="waiting-music-volume-row" style="display:none">
                <i class="fa-solid fa-volume-low"></i>
                <input type="range" id="waiting-music-volume" min="0" max="1" step="0.05" value="1" aria-label="Volume de la musique">
                <i class="fa-solid fa-volume-high"></i>
              </div>
              ${isCreator ? `
                <ul id="waiting-music-playlist" class="waiting-music-playlist"></ul>
                <label class="waiting-music-choose" for="waiting-music-file"><i class="fa-solid fa-music"></i> Ajouter des morceaux
                  <input id="waiting-music-file" type="file" accept="audio/*" multiple hidden>
                </label>` : ""}
            </section>

            <button class="waiting-room-leave" onclick="window.closeMeetingWaitingView()">Quitter la salle d'attente</button>
          </div>
        </main>
      </div>
    </div>
  `;

  document.body.insertAdjacentHTML("beforeend", html);
  this.meetingWaitingView = document.getElementById("meeting-waiting-view");
  this.meetingWaitingView.classList.add("active");

  // --- Actions ---
  const startButton = this.meetingWaitingView.querySelector("[data-meeting-code]");
  if (startButton) startButton.addEventListener("click", () => this.startMeeting(startButton.dataset.meetingCode));
  const copyButton = this.meetingWaitingView.querySelector("#waiting-room-code-copy");
  if (copyButton) copyButton.addEventListener("click", () => this.copyMeetingText(meetingCode, "Code"));

  // --- Lecteur musique d'attente ---
  const musicFile = this.meetingWaitingView.querySelector("#waiting-music-file");
  if (musicFile) musicFile.addEventListener("change", () => this.selectWaitingMusic(musicFile.files));
  const musicToggle = this.meetingWaitingView.querySelector("#meeting-waiting-music-toggle");
  if (musicToggle) musicToggle.addEventListener("click", () => this.toggleWaitingMusicLocally());
  const musicUnlock = this.meetingWaitingView.querySelector("#waiting-music-unlock");
  if (musicUnlock) musicUnlock.addEventListener("click", () => this.unlockWaitingMusic());
  const stopAll = this.meetingWaitingView.querySelector("#meeting-waiting-music-stop-all");
  if (stopAll) stopAll.addEventListener("click", () => this.stopWaitingMusicForEveryone());
  // Stop LOCAL de l'h\u00F4te : coupe la musique chez lui uniquement \u2014
  // les participants en salle d'attente continuent de l'entendre.
  const stopLocal = this.meetingWaitingView.querySelector("#meeting-waiting-music-stop-local");
  if (stopLocal) {
    stopLocal.addEventListener("click", () => {
      this.stopWaitingMusicLocally();
      this.showCallToast("\u23F9 Musique arr\u00EAt\u00E9e chez vous \u2014 les participants l'entendent toujours");
    });
  }
  const volume = this.meetingWaitingView.querySelector("#waiting-music-volume");
  if (volume) {
    volume.addEventListener("input", () => this.setWaitingMusicVolume(volume.value));
    const volumeRow = this.meetingWaitingView.querySelector("#waiting-music-volume-row");
    if (volumeRow) volumeRow.style.display = "flex";
  }
  const playlist = this.meetingWaitingView.querySelector("#waiting-music-playlist");
  if (playlist) this._bindWaitingMusicPlaylist(playlist);

  // --- Contr\u00F4les micro/cam\u00E9ra de la salle d'attente (participants attendus) ---
  const micBtn = this.meetingWaitingView.querySelector("#waiting-mic-btn");
  if (micBtn) {
    micBtn.classList.toggle("active", !this.groupIsMuted);
    micBtn.addEventListener("click", () => {
      if (!this.groupLocalStream) return;
      if (typeof this.toggleGroupMic === "function") this.toggleGroupMic();
      const muted = !!this.groupIsMuted;
      micBtn.classList.toggle("active", !muted);
      micBtn.innerHTML = muted
        ? '<i class="fa-solid fa-microphone-slash"></i><span>Micro coup\u00E9</span>'
        : '<i class="fa-solid fa-microphone"></i><span>Micro</span>';
    });
  }
  const camBtn = this.meetingWaitingView.querySelector("#waiting-cam-btn");
  if (camBtn) {
    camBtn.classList.toggle("active", !this.groupIsCamOff);
    camBtn.addEventListener("click", async () => {
      if (!this.groupLocalStream) return;
      if (typeof this.toggleGroupCamera === "function") await this.toggleGroupCamera();
      const camOff = !!this.groupIsCamOff;
      camBtn.classList.toggle("active", !camOff);
      camBtn.innerHTML = camOff
        ? '<i class="fa-solid fa-video-slash"></i><span>Cam\u00E9ra coup\u00E9e</span>'
        : '<i class="fa-solid fa-video"></i><span>Cam\u00E9ra</span>';
      this.renderGroupGrid();
    });
  }

  // Reconduire les pr\u00E9f\u00E9rences choisies dans la pr\u00E9visualisation (attendre sans
  // violer les autorisations : micro/cam\u00E9ra restent dans l'\u00E9tat choisi).
  this._applyPendingMeetingMediaPreferences();
  if (!this.groupLocalStream && !isCreator) {
    const note = this.meetingWaitingView.querySelector("#waiting-room-media-note");
    if (note) {
      note.textContent = "Cam\u00E9ra/micro indisponibles \u2014 vous pouvez attendre ici sans vos p\u00E9riph\u00E9riques.";
      note.classList.add("visible");
    }
  }

  this._updateWaitingRoomStatus();
  this.updateMeetingParticipantCount();
  this.renderWaitingMusicPlaylist();
  if (isCreator && this.waitingMusicTracks?.length) {
    this.playWaitingMusicLocally(0);
  }

  this._updateMeetingCountdown(data);
};

// Indicateur de connexion dans la salle d'attente
/**
 * _updateWaitingRoomStatus() - Rafraichit l'indicateur de connexion affiche en salle d'attente.
 * Sort si #waiting-room-conn-text n'existe pas. Calcule connected via this.wsReadyState ===
 * WebSocket.OPEN ou this.ws.readyState === WebSocket.OPEN, applique la classe "connected" sur
 * #waiting-room-conn et ecrit "Connecte" ou "Reconnexion..." dans le texte.
 */
Meetings.prototype._updateWaitingRoomStatus = function() {
  const dot = document.querySelector("#waiting-room-conn");
  const text = document.getElementById("waiting-room-conn-text");
  if (!text) return;
  const connected = this.wsReadyState === WebSocket.OPEN || (this.ws && this.ws.readyState === WebSocket.OPEN);
  if (dot) dot.classList.toggle("connected", connected);
  text.textContent = connected ? "Connect\u00E9" : "Reconnexion\u2026";
};

// Compteur de participants de la salle d'attente (lorsque la liste est visible)
/**
 * _updateWaitingRoomParticipantCount() - Met a jour le compteur de participants en salle d'attente.
 * Sort si #waiting-participant-count n'existe pas. Compte les entrees de this.groupRoster dont
 * state vaut "JOINED" et ecrit ce nombre (minimum 1) dans l'element.
 */
Meetings.prototype._updateWaitingRoomParticipantCount = function() {
  const el = document.getElementById("waiting-participant-count");
  if (!el) return;
  const waitingCount = (this.groupRoster || []).filter((r) => r && r.state === "JOINED").length;
  el.textContent = String(waitingCount || 1);
};

/**
 * _updateMeetingCountdown(data) - Arme le compte a rebours jusqu'a l'heure d'ouverture de la reunion (tick chaque seconde).
 * Clear l'ancien this.meetingTimer, lit startsAt = data.startsAt || data.opensAt ||
 * data.scheduledAt, puis arme setInterval(update, 1000) dans this.meetingTimer. Chaque tick :
 * rafraichit statut de connexion et compteur de participants, calcule le restant avec
 * Date.now() + this.clockOffset (heure serveur) et ecrit HH:MM:SS dans #meeting-countdown.
 * Quand le restant atteint 0 : clearInterval(this.meetingTimer) et this.meetingTimer = null ;
 * si this.meetingApprovalPending, aucune action (pas d'auto-join pendant une demande
 * d'approbation), sinon si this.meetingPendingCode est defini, il est remis a null et
 * this.joinMeeting(code) est lance (auto-join a l'heure prevue).
 */
Meetings.prototype._updateMeetingCountdown = function(data) {
  if (this.meetingTimer) {
    clearInterval(this.meetingTimer);
  }

  const startsAt = data.startsAt || data.opensAt || data.scheduledAt;

  const update = () => {
    // Indicateurs temps r\u00E9el de la salle d'attente
    this._updateWaitingRoomStatus();
    this._updateWaitingRoomParticipantCount();

    const now = this.clockOffset ? Date.now() + this.clockOffset : Date.now();
    const remaining = Math.max(0, startsAt - now);

    if (remaining <= 0) {
      if (this.meetingTimer) {
        clearInterval(this.meetingTimer);
        this.meetingTimer = null;
      }

      // Pas d'auto-join pendant qu'une demande d'approbation est en cours
      if (this.meetingApprovalPending) {
        console.log("\uD83D\uDCC5 [MEETING] Heure atteinte mais approbation en attente \u2014 pas d'auto-join");
        return;
      }

      // Reunion instantanee : ne JAMAIS auto-rejoindre a 0. scheduledAt vaut
      // creation + 3 s : sans ce garde-fou, le premier invite approuve ouvrait
      // la salle live tout seul, avant que l'hote n'ait demarre. Le serveur
      // admettra l'invite quand l'hote entrera (handoffWaitingUsers) ou
      // forcera le demarrage (meeting-host-started -> handleMeetingHostStarted).
      if (this.meetingIsInstant || this.meetingWaitForHost) {
        console.log("\uD83D\uDCC5 [MEETING] Attente du demarrage de l'hote (pas d'auto-join)");
        const countdownInstant = document.getElementById("meeting-countdown");
        if (countdownInstant) countdownInstant.textContent = "--:--:--";
        return;
      }

      if (this.meetingPendingCode) {
        console.log("\uD83D\uDCC5 [MEETING] Heure de d\u00E9marrage atteinte, auto-join...");
        const autoCode = this.meetingPendingCode;
        this.meetingPendingCode = null;
        this.joinMeeting(autoCode);
      }
      return;
    }

    const totalSeconds = Math.ceil(remaining / 1000);
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;

    const countdownEl = document.getElementById("meeting-countdown");
    if (countdownEl) {
      countdownEl.textContent = `${hours.toString().padStart(2, '0')}:${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}`;
    }
  };

  update();
  this.meetingTimer = setInterval(update, 1000);
};

/**
 * closeMeetingWaitingView() - Quitte la salle d'attente : libere la musique, le timer, le flux et signale le depart.
 * Stoppe la musique locale (stopWaitingMusicLocally, _destroyWaitingMusicNode) ; pour un invite
 * (!this.isMeetingHost) vide waitingMusicTracks / waitingMusicTrackIndex / waitingMusicLastSyncAt ;
 * reinitialise waitingMusicLocallyEnabled / LocallyPaused / Blocked. Retire this.meetingApprovalView
 * si presente, clear this.meetingTimer, puis retire la vue #meeting-waiting-view du DOM apres
 * 300 ms (reference capturee pour ne pas detruire une vue recreee entre-temps). Si
 * this.meetingWaitingRoomId : envoie les signaux WebSocket "meeting-waiting-leave" (avec
 * meetingPendingMeetingId) et "group-leave", reinitialise meetingWaitingRoomId / groupIsMeeting /
 * groupRoomId / groupRoster, ferme tous les peers de groupe (closeAllGroupPeers) et stoppe chaque
 * piste de this.groupLocalStream.
 */
Meetings.prototype.closeMeetingWaitingView = function() {
  this.stopWaitingMusicLocally();
  // Lib\u00E9rer compl\u00E8tement les ressources audio : aucun son ne doit persister
  // en arri\u00E8re-plan ou se relancer lors d'une prochaine r\u00E9union.
  this._destroyWaitingMusicNode();
  if (!this.isMeetingHost) {
    // Les invit\u00E9s repartent de z\u00E9ro : la prochaine playlist viendra du serveur
    this.waitingMusicTracks = [];
    this.waitingMusicTrackIndex = 0;
    this.waitingMusicLastSyncAt = null;
  }
  this.waitingMusicLocallyEnabled = false;
  this.waitingMusicLocallyPaused = false;
  this.waitingMusicBlocked = false;

  if (this.meetingApprovalView) {
    // \u00C9cran "En attente d'approbation" \u00E9galement pr\u00E9sent
    this.meetingApprovalView.remove();
    this.meetingApprovalView = null;
  }

  if (this.meetingTimer) {
    clearInterval(this.meetingTimer);
    this.meetingTimer = null;
  }

  if (this.meetingWaitingView) {
    this.meetingWaitingView.classList.remove("active");
    const viewRef = this.meetingWaitingView;
    this.meetingWaitingView = null;
    setTimeout(() => {
      // Nettoyage de l'\u00E9l\u00E9ment pr\u00E9cis captur\u00E9 (pas de la propri\u00E9t\u00E9 actuelle) :
      // \u00E9vite qu'un timer de 300 ms supprime une vue recr\u00E9\u00E9e entre-temps.
      if (viewRef && viewRef.isConnected) viewRef.remove();
    }, 300);
  }
  if (this.meetingWaitingRoomId) {
    if (this.meetingPendingMeetingId) this.sendSignal({ type: "meeting-waiting-leave", meetingId: this.meetingPendingMeetingId });
    this.sendSignal({ type: "group-leave", roomId: this.meetingWaitingRoomId });
    this.meetingWaitingRoomId = null;
    this.groupIsMeeting = false;
    this.groupRoomId = null;
    this.groupRoster = [];
    if (this.closeAllGroupPeers) this.closeAllGroupPeers();
    if (this.groupLocalStream) {
      this.groupLocalStream.getTracks().forEach((track) => track.stop());
      this.groupLocalStream = null;
    }
  }
};

/**
 * extractMeetingCodeFromURL() - Extrait un code de reunion de l'URL de lancement ou du deep link.
 * Utilise cordova.plugins.launcher.getLaunchUrl() si disponible, sinon window.location.href.
 * Cherche d'abord /join/CODE dans le chemin (9 a 11 caracteres A-Z0-9-), sinon le parametre ?code ;
 * supprime les caracteres autres que A-Z0-9-, reformate un code de 9 caracteres sans tiret en
 * XXX-XXX-XXX. Retourne le code en majuscules, ou null si rien trouve ou URL invalide (try/catch).
 */
Meetings.prototype.extractMeetingCodeFromURL = function() {
  try {
    let urlStr = window.location.href;

    if (window.cordova && window.cordova.plugins && window.cordova.plugins.launcher) {
      const launchUrl = window.cordova.plugins.launcher.getLaunchUrl();
      if (launchUrl) {
        urlStr = launchUrl;
      }
    }

    const url = new URL(urlStr);
    let code = null;

    const pathMatch = url.pathname.match(/\/join\/([A-Z0-9-]{9,11})/i);
    if (pathMatch) {
      code = pathMatch[1].toUpperCase();
    }

    if (!code) {
      code = url.searchParams.get('code');
      if (code) {
        code = code.toUpperCase();
      }
    }

    if (code) {
      code = code.replace(/[^A-Z0-9-]/g, '');
      if (code.length === 9 && !code.includes('-')) {
        code = code.slice(0, 3) + '-' + code.slice(3, 6) + '-' + code.slice(6);
      }
    }

    if (code) {
      console.log("\uD83D\uDCC5 [MEETING] Code extrait de l'URL:", code);
      return code;
    }

    return null;
  } catch (e) {
    console.error("\u274C Erreur extraction code URL:", e);
    return null;
  }
};

/**
 * handleDeepLink() - Ouvre l'ecran de rejoindre a partir d'un lien d'invitation recu au lancement.
 * Extrait le code via extractMeetingCodeFromURL() ; si un code existe, attend 500 ms puis verifie
 * que le WebSocket est ouvert (this.ws.readyState === WebSocket.OPEN) et this.myId defini avant
 * d'appeler showMeetingJoinView(code). Sinon retente toutes les 1 s (compteur this.deepLinkRetries,
 * maximum 10 essais) puis abandonne avec un warning en console.
 */
Meetings.prototype.handleDeepLink = function() {
  const code = this.extractMeetingCodeFromURL();
  if (code) {
    const checkAndJoin = () => {
      if (this.ws && this.ws.readyState === WebSocket.OPEN && this.myId) {
        this.showMeetingJoinView(code);
      } else {
        if (!this.deepLinkRetries) this.deepLinkRetries = 0;
        this.deepLinkRetries++;
        if (this.deepLinkRetries < 10) {
          setTimeout(checkAndJoin, 1000);
        } else {
          console.warn("\u26A0\uFE0F [MEETING] Impossible de rejoindre automatiquement: connexion non \u00E9tablie");
        }
      }
    };

    setTimeout(checkAndJoin, 500);
  }
};

// ===== INITIALISATION DES PROPRI\u00C9T\u00C9S =====
// Initialiser les propri\u00E9t\u00E9s pour les r\u00E9unions sur l'instance existante
if (window.callManager) {
  window.callManager.meetingCreateView = null;
  window.callManager.meetingJoinView = null;
  window.callManager.meetingWaitingView = null;
  window.callManager.meetingCreatedView = null;
  window.callManager.meetingPreviewView = null;
  window.callManager.meetingTimer = null;
  window.callManager.meetingPendingCode = null;
  window.callManager.deepLinkRetries = 0;
  window.callManager.previewMicEnabled = true;
  window.callManager.previewCamEnabled = true;
  window.callManager.previewStream = null;
  window.callManager.pendingRequestDialog = null;
  window.callManager.waitingMusicTracks = [];
  window.callManager.waitingMusicTrackIndex = 0;
  window.callManager.waitingMusicVolume = 1;
  window.callManager.waitingMusicLocallyEnabled = false;
  window.callManager.waitingMusicLocallyPaused = false;
  window.callManager.waitingMusicBlocked = false;
  window.callManager.waitingMusicStoppedForMeeting = false;
  window.callManager.waitingMusicLastSyncAt = null;
  window.callManager.waitingMusicPendingSeekSec = 0;
  window.callManager.waitingMusicAudio = null;
  window.callManager.meetingApprovalPending = false;
}

// ===== EXPORTS GLOBAUX =====
window.showMeetingCreateView = function(meetingId) { window.callManager.showMeetingCreateView(meetingId); };
window.closeMeetingCreateView = function() { window.callManager.closeMeetingCreateView(); };
window.selectMeetingType = function(type) { window.callManager.selectMeetingType(type); };
window.selectMeetingMode = function(mode) { window.callManager.selectMeetingMode(mode); };
window.selectAccessPolicy = function(policy) { window.callManager.selectAccessPolicy(policy); };
window.confirmCreateMeeting = function() { window.callManager.confirmCreateMeeting(); };
window.cancelMeeting = function() { window.callManager.cancelMeeting(); };
window.showMeetingJoinView = function(code) { window.callManager.showMeetingJoinView(code); };
window.closeMeetingJoinView = function() { window.callManager.closeMeetingJoinView(); };
window.confirmJoinMeeting = function() { window.callManager.confirmJoinMeeting(); };
window.closeMeetingWaitingView = function() { window.callManager.closeMeetingWaitingView(); };
window.closeMeetingCreatedView = function() { window.callManager.closeMeetingCreatedView(); };
window.copyMeetingCode = function(code) { window.callManager.copyMeetingCode(code); };
window.closePendingRequestDialog = function() { window.callManager.closePendingRequestDialog(); };
window.approveMeetingRequest = function(meetingId, userId) { window.callManager.approveMeetingRequest(meetingId, userId); };
window.rejectMeetingRequest = function(meetingId, userId) { window.callManager.rejectMeetingRequest(meetingId, userId); };
// Bouton "quitter" : quitte directement (style WhatsApp). La confirmation
// d\u00E9taill\u00E9e reste disponible via leaveMeetingWithConfirm pour le Web.
window.leaveMeeting = function() { window.callManager.leaveMeeting ? window.callManager.leaveMeeting() : window.callManager.leaveMeetingWithConfirm(); };
window.endMeetingForEveryone = function() { window.callManager.endMeetingForEveryone(); };
window.toggleMeetingMic = function() { window.callManager.toggleMeetingMic(); };
window.toggleMeetingCam = function() { window.callManager.toggleMeetingCam(); };
window.toggleMeetingHand = function() { window.callManager.toggleMeetingHand(); };
window.showMeetingReactions = function() { window.callManager.showMeetingReactions(); };
window.sendMeetingReaction = function(emoji) { window.callManager.sendMeetingReaction(emoji); };
window.toggleMeetingScreenShare = function() { window.callManager.toggleMeetingScreenShare(); };
window.hostMuteParticipant = function(uid, media, muted) { window.callManager.hostMuteParticipant(uid, media, muted); };
window.shareMeetingLink = function(link) { window.callManager.shareMeetingLink(link); };
window.startMeetingFromCreated = function(code) { window.callManager.startMeetingFromCreated(code); };
window.showMeetingListView = function() { window.callManager.listMeetings(); };
window.closeMeetingListView = function() { window.callManager.closeMeetingListView(); };
window.createMeetingFromList = function() { window.callManager.createMeetingFromList(); };
window.startMeetingFromList = function(code) { window.callManager.startMeetingFromList(code); };
// Exports pour l'\u00E9cran de pr\u00E9visualisation
window.closeMeetingPreviewView = function() { window.callManager.closeMeetingPreviewView(); };
window.togglePreviewMic = function() { window.callManager.togglePreviewMic(); };
window.togglePreviewCam = function() { window.callManager.togglePreviewCam(); };
window.selectCamera = function(deviceId) { window.callManager.selectCamera(deviceId); };
window.selectMicrophone = function(deviceId) { window.callManager.selectMicrophone(deviceId); };
window.confirmJoinMeetingFromPreview = function(code) { window.callManager.confirmJoinMeetingFromPreview(code); };
window.startInstantMeeting = function() { window.callManager.startInstantMeeting(); };
window.openMeetingDetails = function(meetingId) { window.callManager.openMeetingDetails(meetingId); };

// ===== HANDLE DEEP LINK AU D\u00C9MARRAGE =====
if (document.readyState === 'complete') {
  window.callManager.handleDeepLink();
} else {
  document.addEventListener('DOMContentLoaded', () => {
    window.callManager.handleDeepLink();
  });
}


// ============================================================================
// MODULE MEETINGS : services internes, m\u00E9dias, participants et chat.
// Les instances globales ci-dessous gardent les points d'entr\u00E9e utilis\u00E9s par
// CallManager et les boutons HTML existants.
// ============================================================================


// Une classe unique regroupe les composants internes du meeting.

  // --- SERVICE ET \u00C9TAT DES R\u00C9UNIONS ---

/**
 * ============================================
 *  MEETING SERVICE - SERVICE ISOL\u00C9 POUR LES R\u00C9UNIONS
 * ============================================
 *
 * Ce service g\u00E8re toute la logique m\u00E9tier des r\u00E9unions planifi\u00E9es,
 * ind\u00E9pendamment du syst\u00E8me d'appel classique (CallManager).
 *
 * RESPONSABILIT\u00C9S:
 * - Gestion de l'\u00E9tat des r\u00E9unions
 * - Interface avec Firebase Firestore
 * - Gestion des participants
 * - Chat de r\u00E9union
 * - Permissions
 * - Notifications de r\u00E9union
 *
 * PRINCIPE: Ne pas modifier CallManager, utiliser MeetingMediaAdapter
 * pour l'int\u00E9gration avec le syst\u00E8me d'appel de groupe existant.
 */

Meetings.MeetingService = class MeetingService {
  constructor() {
    // \u00C9tat local du service
    this.currentMeeting = null;
    this.meetingParticipants = new Map();
    this.meetingChatMessages = [];
    this.meetingPermissions = new Map();
    this.subscribers = new Map();
  }

  /**
   * Abonnement aux changements d'\u00E9tat
   */
  subscribe(event, callback) {
    if (!this.subscribers.has(event)) {
      this.subscribers.set(event, []);
    }
    this.subscribers.get(event).push(callback);
  }

  unsubscribe(event, callback) {
    if (this.subscribers.has(event)) {
      const callbacks = this.subscribers.get(event);
      const index = callbacks.indexOf(callback);
      if (index > -1) {
        callbacks.splice(index, 1);
      }
    }
  }

  emit(event, data) {
    if (this.subscribers.has(event)) {
      this.subscribers.get(event).forEach(callback => callback(data));
    }
  }

  /**
   * Charger une r\u00E9union par code
   */
  async loadMeetingByCode(code) {
    try {
      const response = await fetch(`${CallManager.HTTP_SERVER_URL}/api/meeting/by-code/${code}`);
      if (!response.ok) throw new Error('R\u00E9union introuvable');
      const meeting = await response.json();
      this.currentMeeting = meeting;
      this.emit('meeting-loaded', meeting);
      return meeting;
    } catch (error) {
      console.error('\u274C [MeetingService] Erreur chargement r\u00E9union:', error);
      throw error;
    }
  }

  /**
   * Charger une r\u00E9union par ID
   */
  async loadMeetingById(meetingId) {
    try {
      const response = await fetch(`${CallManager.HTTP_SERVER_URL}/api/meeting/${meetingId}`);
      if (!response.ok) throw new Error('R\u00E9union introuvable');
      const meeting = await response.json();
      this.currentMeeting = meeting;
      this.emit('meeting-loaded', meeting);
      return meeting;
    } catch (error) {
      console.error('\u274C [MeetingService] Erreur chargement r\u00E9union:', error);
      throw error;
    }
  }

  /**
   * Modifier une r\u00E9union
   */
  async updateMeeting(meetingId, updates) {
    try {
      const response = await fetch(`${CallManager.HTTP_SERVER_URL}/api/meeting/${meetingId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(updates)
      });
      if (!response.ok) throw new Error('\u00C9chec de la modification');
      const updated = await response.json();
      this.currentMeeting = updated;
      this.emit('meeting-updated', updated);
      return updated;
    } catch (error) {
      console.error('\u274C [MeetingService] Erreur modification r\u00E9union:', error);
      throw error;
    }
  }

  /**
   * Charger les participants d'une r\u00E9union
   */
  async loadParticipants(meetingId) {
    try {
      const response = await fetch(`${CallManager.HTTP_SERVER_URL}/api/meeting/${meetingId}/participants`);
      if (!response.ok) throw new Error('\u00C9chec du chargement des participants');
      const participants = await response.json();
      this.meetingParticipants.clear();
      participants.forEach(p => this.meetingParticipants.set(p.userId, p));
      this.emit('participants-loaded', participants);
      return participants;
    } catch (error) {
      console.error('\u274C [MeetingService] Erreur chargement participants:', error);
      throw error;
    }
  }

  /**
   * Ajouter un participant \u00E0 la r\u00E9union
   */
  async addParticipant(meetingId, userId) {
    try {
      const response = await fetch(`${CallManager.HTTP_SERVER_URL}/api/meeting/${meetingId}/participants`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId })
      });
      if (!response.ok) throw new Error('\u00C9chec de l\'ajout');
      const participant = await response.json();
      this.meetingParticipants.set(userId, participant);
      this.emit('participant-added', participant);
      return participant;
    } catch (error) {
      console.error('\u274C [MeetingService] Erreur ajout participant:', error);
      throw error;
    }
  }

  /**
   * Retirer un participant de la r\u00E9union
   */
  async removeParticipant(meetingId, userId) {
    try {
      const response = await fetch(`${CallManager.HTTP_SERVER_URL}/api/meeting/${meetingId}/participants/${userId}`, {
        method: 'DELETE'
      });
      if (!response.ok) throw new Error('\u00C9chec du retrait');
      this.meetingParticipants.delete(userId);
      this.emit('participant-removed', userId);
      return true;
    } catch (error) {
      console.error('\u274C [MeetingService] Erreur retrait participant:', error);
      throw error;
    }
  }

  /**
   * Envoyer un message de chat
   */
  async sendChatMessage(meetingId, message) {
    try {
      const response = await fetch(`${CallManager.HTTP_SERVER_URL}/api/meeting/${meetingId}/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message,
          userId: window.callManager?.myId,
          timestamp: Date.now()
        })
      });
      if (!response.ok) throw new Error('\u00C9chec de l\'envoi');
      const chatMessage = await response.json();
      this.meetingChatMessages.push(chatMessage);
      this.emit('chat-message-sent', chatMessage);
      return chatMessage;
    } catch (error) {
      console.error('\u274C [MeetingService] Erreur envoi message:', error);
      throw error;
    }
  }

  /**
   * Charger l'historique du chat
   */
  async loadChatHistory(meetingId) {
    try {
      const response = await fetch(`${CallManager.HTTP_SERVER_URL}/api/meeting/${meetingId}/chat`);
      if (!response.ok) throw new Error('\u00C9chec du chargement');
      const messages = await response.json();
      this.meetingChatMessages = messages;
      this.emit('chat-history-loaded', messages);
      return messages;
    } catch (error) {
      console.error('\u274C [MeetingService] Erreur chargement chat:', error);
      throw error;
    }
  }

  /**
   * Lever la main
   */
  async raiseHand(meetingId) {
    try {
      const response = await fetch(`${CallManager.HTTP_SERVER_URL}/api/meeting/${meetingId}/raise-hand`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: window.callManager?.myId })
      });
      if (!response.ok) throw new Error('\u00C9chec');
      this.emit('hand-raised', { userId: window.callManager?.myId });
      return true;
    } catch (error) {
      console.error('\u274C [MeetingService] Erreur lever main:', error);
      throw error;
    }
  }

  /**
   * Baisser la main
   */
  async lowerHand(meetingId) {
    try {
      const response = await fetch(`${CallManager.HTTP_SERVER_URL}/api/meeting/${meetingId}/lower-hand`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: window.callManager?.myId })
      });
      if (!response.ok) throw new Error('\u00C9chec');
      this.emit('hand-lowered', { userId: window.callManager?.myId });
      return true;
    } catch (error) {
      console.error('\u274C [MeetingService] Erreur baisser main:', error);
      throw error;
    }
  }

  /**
   * Envoyer une r\u00E9action
   */
  async sendReaction(meetingId, reaction) {
    try {
      const response = await fetch(`${CallManager.HTTP_SERVER_URL}/api/meeting/${meetingId}/reaction`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          userId: window.callManager?.myId,
          reaction,
          timestamp: Date.now()
        })
      });
      if (!response.ok) throw new Error('\u00C9chec');
      this.emit('reaction-sent', { userId: window.callManager?.myId, reaction });
      return true;
    } catch (error) {
      console.error('\u274C [MeetingService] Erreur r\u00E9action:', error);
      throw error;
    }
  }

  /**
   * Obtenir les permissions d'un utilisateur
   */
  async getPermissions(meetingId, userId) {
    try {
      const response = await fetch(`${CallManager.HTTP_SERVER_URL}/api/meeting/${meetingId}/permissions/${userId}`);
      if (!response.ok) throw new Error('\u00C9chec');
      const permissions = await response.json();
      this.meetingPermissions.set(userId, permissions);
      return permissions;
    } catch (error) {
      console.error('\u274C [MeetingService] Erreur permissions:', error);
      throw error;
    }
  }

  /**
   * Mettre \u00E0 jour les permissions d'un utilisateur
   */
  async updatePermissions(meetingId, userId, permissions) {
    try {
      const response = await fetch(`${CallManager.HTTP_SERVER_URL}/api/meeting/${meetingId}/permissions/${userId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(permissions)
      });
      if (!response.ok) throw new Error('\u00C9chec');
      const updated = await response.json();
      this.meetingPermissions.set(userId, updated);
      this.emit('permissions-updated', { userId, permissions: updated });
      return updated;
    } catch (error) {
      console.error('\u274C [MeetingService] Erreur mise \u00E0 jour permissions:', error);
      throw error;
    }
  }

  /**
   * R\u00E9initialiser l'\u00E9tat du service
   */
  reset() {
    this.currentMeeting = null;
    this.meetingParticipants.clear();
    this.meetingChatMessages = [];
    this.meetingPermissions.clear();
    this.emit('reset');
  }
  };


// --- M\u00C9DIAS ET P\u00C9RIPH\u00C9RIQUES ---

/**
 * ============================================
 *  MEETING MEDIA ADAPTER
 * ============================================
 *
 * Ce fichier sert d'interface entre le module Meeting et le syst\u00E8me d'appel
 * de groupe existant (CallManager).
 *
 * RESPONSABILIT\u00C9S:
 * - Adapter les meetings aux appels de groupe existants
 * - G\u00E9rer la transition meeting \u2192 salle live
 * - G\u00E9rer les m\u00E9dias (cam\u00E9ra/micro) pour les meetings
 * - Ne PAS modifier CallManager.js
 *
 * PRINCIPE: Utiliser les interfaces existantes de CallManager pour les appels
 * de groupe, mais isoler la logique sp\u00E9cifique aux meetings.
 */

Meetings.MeetingMediaAdapter = class MeetingMediaAdapter {
  constructor() {
    this.callManager = null;
    this.preparedMedia = null;
    this.selectedCamera = null;
    this.selectedMicrophone = null;
    this.selectedSpeaker = null;
  }

  /**
   * Initialiser l'adaptateur avec CallManager
   */
  initialize(callManager) {
    this.callManager = callManager;
  }

  /**
   * Obtenir la liste des p\u00E9riph\u00E9riques disponibles
   */
  async getDevices() {
    try {
      // enumerateDevices n'a pas besoin d'ouvrir le micro ni la cam\u00E9ra. Ouvrir
      // un flux ici puis un second pour l'aper\u00E7u fait \u00E9chouer la cam\u00E9ra sur Android.
      const devices = await navigator.mediaDevices.enumerateDevices();
      return {
        cameras: devices.filter(d => d.kind === 'videoinput'),
        microphones: devices.filter(d => d.kind === 'audioinput'),
        speakers: devices.filter(d => d.kind === 'audiooutput')
      };
    } catch (error) {
      console.error('\u274C [MeetingMediaAdapter] Erreur obtention p\u00E9riph\u00E9riques:', error);
      throw error;
    }
  }

  /**
   * S\u00E9lectionner une cam\u00E9ra
   */
  selectCamera(deviceId) {
    this.selectedCamera = deviceId;
  }

  /**
   * S\u00E9lectionner un microphone
   */
  selectMicrophone(deviceId) {
    this.selectedMicrophone = deviceId;
  }

  /**
   * S\u00E9lectionner un haut-parleur
   */
  selectSpeaker(deviceId) {
    this.selectedSpeaker = deviceId;
  }

  /**
   * Pr\u00E9parer les m\u00E9dias pour un aper\u00E7u
   */
  async preparePreview(isVideo = true, isAudio = true) {
    try {
      const constraints = {
        video: isVideo ? {
          deviceId: this.selectedCamera ? { exact: this.selectedCamera } : undefined,
          width: { ideal: 1280 },
          height: { ideal: 720 }
        } : false,
        audio: isAudio ? {
          deviceId: this.selectedMicrophone ? { exact: this.selectedMicrophone } : undefined
        } : false
      };

      const stream = await navigator.mediaDevices.getUserMedia(constraints);
      this.preparedMedia = stream;
      return stream;
    } catch (error) {
      console.error('\u274C [MeetingMediaAdapter] Erreur pr\u00E9paration m\u00E9dia:', error);
      throw error;
    }
  }

  /**
   * Arr\u00EAter l'aper\u00E7u
   */
  stopPreview() {
    if (this.preparedMedia) {
      this.preparedMedia.getTracks().forEach(track => track.stop());
      this.preparedMedia = null;
    }
  }

  /**
   * Obtenir le niveau audio du microphone
   */
  async getAudioLevel(stream) {
    return new Promise((resolve, reject) => {
      try {
        const audioContext = new (window.AudioContext || window.webkitAudioContext)();
        const analyser = audioContext.createAnalyser();
        const source = audioContext.createMediaStreamSource(stream);
        source.connect(analyser);

        analyser.fftSize = 256;
        const dataArray = new Uint8Array(analyser.frequencyBinCount);

        const checkLevel = () => {
          analyser.getByteFrequencyData(dataArray);
          const sum = dataArray.reduce((a, b) => a + b, 0);
          const average = sum / dataArray.length;
          resolve(average);
        };

        checkLevel();
      } catch (error) {
        reject(error);
      }
    });
  }

  /**
   * Transf\u00E9rer les m\u00E9dias pr\u00E9par\u00E9s \u00E0 CallManager pour rejoindre une r\u00E9union
   */
  async transferMediaToCallManager(isVideo) {
    if (!this.callManager) {
      throw new Error('CallManager non initialis\u00E9');
    }

    if (!this.preparedMedia) {
      // Si pas de m\u00E9dia pr\u00E9par\u00E9, en acqu\u00E9rir un
      const wantsVideo = isVideo ?? meetingService.currentMeeting?.isVideo ?? true;
      await this.preparePreview(wantsVideo);
    }

    // CallManager utilise d\u00E9j\u00E0 acquireGroupMedia, on peut l'utiliser
    // mais on s'assure d'utiliser les p\u00E9riph\u00E9riques s\u00E9lectionn\u00E9s
    const wantsVideo = isVideo ?? meetingService.currentMeeting?.isVideo ?? true;
    // Lib\u00E9rer l'aper\u00E7u avant d'ouvrir la cam\u00E9ra d'appel : Android n'autorise
    // souvent qu'une seule capture simultan\u00E9e dans la WebView.
    if (this.callManager.stopPreview) {
      this.callManager.stopPreview();
    } else {
      this.stopPreview();
    }
    await this.callManager.acquireGroupMedia(wantsVideo);
  }

  /**
   * Basculer la cam\u00E9ra (on/off)
   */
  async toggleCamera(enabled) {
    if (!this.callManager) return;

    if (enabled) {
      await this.callManager.enableGroupCamera();
    } else {
      this.callManager.disableGroupCamera();
    }
  }

  /**
   * Basculer le microphone (on/off)
   */
  async toggleMicrophone(enabled) {
    if (!this.callManager) return;

    if (enabled) {
      await this.callManager.enableGroupMicrophone();
    } else {
      this.callManager.disableGroupMicrophone();
    }
  }

  /**
   * Rejoindre une r\u00E9union via CallManager
   */
  async joinMeeting(code) {
    if (!this.callManager) {
      throw new Error('CallManager non initialis\u00E9');
    }

    // Utiliser la m\u00E9thode existante de CallManager pour rejoindre
    return this.callManager.joinMeeting(code);
  }

  /**
   * D\u00E9marrer une r\u00E9union via CallManager
   */
  async startMeeting(code) {
    if (!this.callManager) {
      throw new Error('CallManager non initialis\u00E9');
    }

    // Utiliser la m\u00E9thode existante de CallManager pour d\u00E9marrer
    return this.callManager.startMeeting(code);
  }

  /**
   * Quitter la r\u00E9union via CallManager
   */
  async leaveMeeting() {
    if (!this.callManager) return;

    // Utiliser la m\u00E9thode existante de CallManager pour quitter
    this.callManager.endGroupCall();
  }

  /**
   * R\u00E9initialiser l'adaptateur
   */
  reset() {
    this.stopPreview();
    this.selectedCamera = null;
    this.selectedMicrophone = null;
    this.selectedSpeaker = null;
  }
  };


// --- PANNEAU DES PARTICIPANTS ---

/**
 * ============================================
 *  MEETING PARTICIPANTS - GESTION DES PARTICIPANTS
 * ============================================
 *
 * Ce fichier g\u00E8re l'affichage et la gestion des participants
 * pendant une r\u00E9union en cours.
 */

Meetings.MeetingParticipants = class MeetingParticipants {
  constructor() {
    this.panel = null;
    this.participants = new Map();
    this.currentMeetingId = null;
    this.currentRoomId = null;
    this.isHost = false;
  }

  /**
   * Afficher le panneau des participants
   */
  show(meetingId, roomId, isHost = false) {
    this.currentMeetingId = meetingId;
    this.currentRoomId = roomId;
    this.isHost = isHost;

    if (this.panel) {
      this.panel.classList.add("open");
      this.loadParticipants();
      return;
    }

    const html = `
      <div class="meeting-participants-panel" id="meeting-participants-panel">
        <div class="chat-header">
          <button class="icon-btn-top" onclick="window.meetingParticipants.close()">
            <i class="fa-solid fa-arrow-left"></i>
          </button>
          <div class="chat-title">Participants</div>
          <div style="width: 40px;"></div>
        </div>

        <div class="participants-list" id="participants-list">
          <div class="loading-spinner"></div>
        </div>
      </div>
    `;

    document.body.insertAdjacentHTML("beforeend", html);
    this.panel = document.getElementById("meeting-participants-panel");
    this.panel.classList.add("open");

    this.loadParticipants();
  }

  /**
   * Fermer le panneau
   */
  close() {
    if (this.panel) {
      this.panel.classList.remove("open");
    }
  }

  /**
   * Charger les participants
   */
  async loadParticipants() {
    try {
      const listContainer = document.getElementById("participants-list");
      if (!listContainer) return;

      // Priorit\u00E9 au roster live (WebRTC) \u2014 source de v\u00E9rit\u00E9 pendant la r\u00E9union
      if (window.callManager && Array.isArray(window.callManager.groupRoster) && window.callManager.groupRoster.length) {
        const roster = window.callManager.groupRoster.map(r => {
          const st = window.callManager.groupPeerStates?.get(r.userId) || {};
          const isSelf = r.userId === window.callManager.myId;
          return {
            userId: r.userId,
            name: r.name || null,
            state: r.state || "JOINED",
            micEnabled: isSelf ? !window.callManager.groupIsMuted : !st.micMuted,
            camEnabled: isSelf ? !window.callManager.groupIsCamOff : !st.camOff,
          };
        });
        this.renderParticipants(roster);
        return;
      }

      if (window.meetingService) {
        const participants = await meetingService.loadParticipants(this.currentMeetingId);
        this.renderParticipants(participants);
      }
    } catch (error) {
      console.error("Erreur chargement participants:", error);
    }
  }

  /**
   * Afficher les participants
   */
  renderParticipants(participants) {
    const listContainer = document.getElementById("participants-list");
    if (!listContainer) return;

    if (!participants || participants.length === 0) {
      listContainer.innerHTML = `
        <div class="empty-state">
          <i class="fa-solid fa-users"></i>
          <div class="empty-state-text">Aucun participant</div>
        </div>
      `;
      return;
    }

    const hostId = window.callManager?.meetingCreatedBy || null;
    const myId = window.callManager?.myId;
    let html = "";
    participants.forEach(p => {
      const userId = p.userId || p.id;
      const state = p.state || "JOINED";
      const isOrganizer = hostId && userId === hostId;
      const isSelf = userId === myId;
      // Les \u00E9tats m\u00E9dia sont soit port\u00E9s par l'\u00E9v\u00E9nement, soit relus depuis
      // l'\u00E9tat WebRTC live \u2014 sinon on n'invente pas de valeur par d\u00E9faut.
      const liveState = window.callManager?.groupPeerStates?.get(userId) || {};
      const micEnabled = typeof p.micEnabled === "boolean" ? p.micEnabled : !liveState.micMuted;
      const camEnabled = typeof p.camEnabled === "boolean" ? p.camEnabled : !liveState.camOff;

      html += `
        <div class="participant-item" data-user-id="${window.escapeHtml(userId)}">
          <div class="participant-avatar">
            ${p.name ? window.escapeHtml(String(p.name).slice(0, 2).toUpperCase()) : window.escapeHtml(String(userId).slice(-2).toUpperCase())}
          </div>
          <div class="participant-info">
            <div class="participant-name">
              ${isSelf ? "Vous" : window.escapeHtml(p.displayName || p.name || userId)}
              ${isOrganizer ? '<span style="color: #00a884; font-size: 11px; margin-left: 4px;">(Organisateur)</span>' : ''}
            </div>
            <div class="participant-role">${window.escapeHtml(state)}</div>
          </div>
          <div class="participant-media-status">
            <span class="media-status ${micEnabled ? 'enabled' : 'disabled'}" title="Microphone">
              <i class="fa-solid ${micEnabled ? 'fa-microphone' : 'fa-microphone-slash'}"></i>
            </span>
            <span class="media-status ${camEnabled ? 'enabled' : 'disabled'}" title="Cam\u00E9ra">
              <i class="fa-solid ${camEnabled ? 'fa-video' : 'fa-video-slash'}"></i>
            </span>
          </div>
          ${this.isHost && !isSelf ? `
            <div class="participant-actions">
              <button class="participant-action-btn" data-participant-action="mic" title="Couper le micro">
                <i class="fa-solid fa-microphone-slash"></i>
              </button>
              <button class="participant-action-btn" data-participant-action="cam" title="Couper la cam\u00E9ra">
                <i class="fa-solid fa-video-slash"></i>
              </button>
              <button class="participant-action-btn" data-participant-action="remove" title="Retirer">
                <i class="fa-solid fa-user-minus"></i>
              </button>
            </div>
          ` : ''}
        </div>
      `;
    });

    listContainer.innerHTML = html;
    listContainer.onclick = (event) => {
      const btn = event.target.closest("[data-participant-action]"); if (!btn) return;
      const userId = btn.closest("[data-user-id]")?.dataset.userId; if (!userId) return;
      if (btn.dataset.participantAction === "mic") window.hostMuteParticipant(userId, "mic", true);
      if (btn.dataset.participantAction === "cam") window.hostMuteParticipant(userId, "cam", true);
      if (btn.dataset.participantAction === "remove") this.removeParticipant(userId);
    };
  }

  /**
   * Retirer un participant
   */
  async removeParticipant(userId) {
    // this.participants est une Map : `?.[userId]` ne marchait jamais
    const displayName = this.participants.get(userId)?.displayName || userId;
    if (!await window.callManager.confirmMeetingAction("Retirer un participant", `Retirer ${displayName} de la r\u00e9union ?`)) return;

    const toast = (msg) => {
      if (window.callManager && typeof window.callManager.showCallToast === "function") {
        window.callManager.showCallToast(msg);
      }
    };

    try {
      // Priorit\u00E9 WebSocket (\u00E9vite CORS DELETE)
      if (window.callManager && window.callManager.groupRoomId) {
        window.callManager.sendSignal({
          type: "meeting-kick",
          meetingId: this.currentMeetingId || window.callManager.currentMeetingId,
          roomId: this.currentRoomId || window.callManager.groupRoomId,
          targetUserId: userId,
        });
        toast("Participant retir\u00E9");
        setTimeout(() => this.loadParticipants(), 400);
        return;
      }

      if (window.meetingService) {
        await meetingService.removeParticipant(this.currentMeetingId, userId);
        toast("Participant retir\u00E9");
        this.loadParticipants();
      }
    } catch (error) {
      console.error("Erreur retrait participant:", error);
      toast("Erreur lors du retrait");
    }
  }

  /**
   * Mettre \u00E0 jour en temps r\u00E9el
   */
  updateParticipant(userId, state) {
    const existing = this.participants.get(userId) || { userId };
    this.participants.set(userId, { ...existing, state });
    this.renderParticipants(Array.from(this.participants.values()));
  }

  /**
   * Mettre \u00E0 jour l'\u00E9tat m\u00E9dia d'un participant
   */
  updateParticipantMedia(userId, mediaState) {
    const existing = this.participants.get(userId) || { userId };
    this.participants.set(userId, { ...existing, ...mediaState });
    this.renderParticipants(Array.from(this.participants.values()));
  }

  /**
   * R\u00E9initialiser
   */
  reset() {
    this.close();
    this.participants.clear();
    this.currentMeetingId = null;
    this.currentRoomId = null;
    this.isHost = false;
  }
  };

// --- CHAT EN TEMPS R\u00C9EL ---

/**
 * ============================================
 *  MEETING CHAT - CHAT INT\u00C9GR\u00C9 AUX R\u00C9UNIONS
 * ============================================
 *
 * Ce fichier g\u00E8re le chat de r\u00E9union avec envoi/r\u00E9ception
 * de messages en temps r\u00E9el.
 */

Meetings.MeetingChat = class MeetingChat {
  constructor() {
    this.panel = null;
    this.messages = [];
    this.currentMeetingId = null;
    this.currentRoomId = null;
    this.pendingSend = null;
    this.pendingSendTimeout = null;
    this.uploading = false; // true pendant un televersement de fichier (anti double-envoi)
  }

  /**
   * Afficher le panneau de chat
   */
  show(meetingId, roomId) {
    if (this.currentMeetingId !== meetingId) {
      this.messages = this.messages.filter(message => message.meetingId === meetingId);
    }
    this.currentMeetingId = meetingId;
    this.currentRoomId = roomId;

    if (this.panel) {
      this.panel.classList.add("open");
      this.loadHistory();
      return;
    }

    const html = `
      <div class="meeting-chat-panel" id="meeting-chat-panel">
        <div class="chat-header">
          <button class="icon-btn-top" onclick="window.meetingChat.close()">
            <i class="fa-solid fa-arrow-left"></i>
          </button>
          <div class="chat-title">Chat</div>
          <div style="width: 40px;"></div>
        </div>

        <div class="chat-messages" id="chat-messages">
          <div class="loading-spinner"></div>
        </div>

        <div class="chat-upload-status" id="chat-upload-status" style="display:none">
          <i class="fa-solid fa-circle-notch fa-spin"></i>
          <span class="chat-upload-text" id="chat-upload-text"></span>
          <div class="chat-upload-bar"><div class="chat-upload-bar-fill" id="chat-upload-bar-fill"></div></div>
        </div>
        <div class="chat-input-container">
          <input type="file" id="chat-file-input" style="display:none">
          <button type="button" class="chat-file-btn" onclick="window.meetingChat.pickFile()" title="Partager un fichier" aria-label="Partager un fichier">
            <i class="fa-solid fa-paperclip"></i>
          </button>
          <input type="text" id="chat-input" class="chat-input" maxlength="1000" placeholder="\u00C9crire un message..."
                 onkeypress="if(event.key === 'Enter') window.meetingChat.sendMessage()">
          <button class="chat-send-btn" onclick="window.meetingChat.sendMessage()">
            <i class="fa-solid fa-paper-plane"></i>
          </button>
        </div>
      </div>
    `;

    document.body.insertAdjacentHTML("beforeend", html);
    this.panel = document.getElementById("meeting-chat-panel");
    this.panel.classList.add("open");

    this.loadHistory();
  }

  /**
   * Fermer le panneau
   */
  close() {
    if (this.panel) {
      this.panel.classList.remove("open");
    }
  }

  /**
   * Charger l'historique des messages
   */
  async loadHistory() {
    const requestedMeetingId = this.currentMeetingId;
    try {
      const messagesContainer = document.getElementById("chat-messages");
      if (!messagesContainer) return;

      if (window.meetingService) {
        const history = await meetingService.loadChatHistory(requestedMeetingId);
        if (requestedMeetingId !== this.currentMeetingId) return;
        // Les messages WebSocket re\u00E7us pendant le chargement ne doivent pas
        // dispara\u00EEtre lorsque l'historique REST revient.
        this.messages = this.mergeMessages(history, this.messages);
        this.renderMessages();
      }
    } catch (error) {
      console.error("Erreur chargement historique:", error);
      if (requestedMeetingId === this.currentMeetingId && this.messages.length === 0) {
        const messagesContainer = document.getElementById("chat-messages");
        if (messagesContainer) {
          messagesContainer.innerHTML = '<div class="empty-state"><div class="empty-state-text">Historique indisponible. Vous pouvez toujours envoyer un message.</div></div>';
        }
      }
    }
  }

  /**
   * Afficher les messages
   */
  renderMessages() {
    const messagesContainer = document.getElementById("chat-messages");
    if (!messagesContainer) return;

    if (!this.messages || this.messages.length === 0) {
      messagesContainer.innerHTML = `
        <div class="empty-state">
          <i class="fa-solid fa-comments"></i>
          <div class="empty-state-text">Aucun message</div>
        </div>
      `;
      return;
    }

    let html = "";
    this.messages.forEach((msg, index) => {
      const isOwn = msg.userId === window.callManager?.myId;
      const time = new Date(Number(msg.timestamp) || Date.now()).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });

      // Piece jointe (partage de fichier) : bulle dediee sous le texte,
      // cliquable pour telecharger via l'URL tokenisee du serveur.
      const attachmentBlock = msg.attachment ? `
        <div class="chat-attachment" data-msg-index="${index}" title="T\u00E9l\u00E9charger">
          <i class="fa-solid fa-file"></i>
          <span class="chat-attachment-info">
            <span class="chat-attachment-name">${this.escapeHtml(msg.attachment.name || "fichier")}</span>
            <span class="chat-attachment-size">${this.formatFileSize(msg.attachment.size || 0)}</span>
          </span>
          <i class="fa-solid fa-download"></i>
        </div>` : "";

      html += `
        <div class="chat-message ${isOwn ? 'own' : 'other'}">
          <div class="chat-message-content">${this.escapeHtml(msg.message)}${attachmentBlock}</div>
          <div class="chat-message-meta">
            ${!isOwn ? `${this.escapeHtml(msg.displayName || msg.userId || 'Participant')} \u2022 ` : ''}${time}
          </div>
        </div>
      `;
    });

    messagesContainer.innerHTML = html;
    messagesContainer.scrollTop = messagesContainer.scrollHeight;

    // Liaison des clics sur les pieces jointes (delegation par index de message)
    messagesContainer.querySelectorAll(".chat-attachment").forEach((element) => {
      element.addEventListener("click", () => {
        const message = this.messages[Number(element.dataset.msgIndex)];
        if (message) this.downloadAttachment(message);
      });
    });
  }

  /**
   * Envoyer un message
   */
  async sendMessage() {
    const input = document.getElementById("chat-input");
    if (!input) return;

    const message = input.value.trim();
    if (!message) return;

    // Essayer d'envoyer via WebSocket en premier
    if (window.callManager && window.callManager.groupRoomId) {
      if (this.pendingSend) return;
      const payload = {
        type: "meeting-chat-message",
        roomId: this.currentRoomId || window.callManager.groupRoomId,
        meetingId: this.currentMeetingId || window.callManager.currentMeetingId,
        message,
        clientMessageId: `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`,
      };
      this.pendingSend = { id: payload.clientMessageId, text: message };
      input.disabled = true;
      const sendButton = document.querySelector("#meeting-chat-panel .chat-send-btn");
      if (sendButton) sendButton.disabled = true;
      const sent = window.callManager.sendSignal(payload);
      if (!sent) {
        window.callManager.showCallToast("Connexion en cours, message en attente\u2026");
      }
      clearTimeout(this.pendingSendTimeout);
      this.pendingSendTimeout = setTimeout(() => {
        if (!this.pendingSend) return;
        input.disabled = false;
        input.value = this.pendingSend.text;
        if (sendButton) sendButton.disabled = false;
        this.pendingSend = null;
        this.pendingSendTimeout = null;
        window.callManager?.showCallToast("Message non confirm\u00E9. Vous pouvez r\u00E9essayer.");
      }, 12000);
      return;
    }

    // Fallback REST
    try {
      if (window.meetingService) {
        const sent = await meetingService.sendChatMessage(this.currentMeetingId, message);
        this.receiveMessage(sent);
        input.value = "";
      }
    } catch (error) {
      console.error("Erreur envoi message:", error);
      window.callManager?.showCallToast("Erreur lors de l'envoi");
    }
  }

  // ============================================================
  // PARTAGE DE FICHIERS DANS LE CHAT DE REUNION
  // Modele de la musique d'attente : le binaire part en HTTP (jamais en
  // WebSocket), puis un message WS LEGER annonce l'URL tokenisee.
  // ============================================================

  /**
   * pickFile() - Ouvre le selecteur de fichiers du systeme puis lance le partage.
   * Reinitialise l'input (sinon reselectionner le meme fichier ne declenche
   * pas "change") et branche onchange -> shareFile(File).
   */
  pickFile() {
    const input = document.getElementById("chat-file-input");
    if (!input) return;
    input.value = "";
    input.onchange = () => {
      const file = input.files && input.files[0];
      if (file) this.showFilePreview(file);
    };
    input.click();
  }

  /**
   * showFilePreview(file) - Affiche un aper\u00E7u du fichier choisi AVANT l'envoi.
   * Modale bloquante (mt-modal-backdrop, memes styles que confirmMeetingAction) :
   * vignette de l'image si le fichier est une image (objectURL local, revoke a la
   * fermeture), sinon icone generique ; nom, taille et type MIME affiches.
   * "Annuler" / Echap / clic sur le fond = fermeture sans envoi ; "Envoyer" =
   * shareFile(file). Aucun televersement tant que l'utilisateur n'a pas confirme.
   */
  showFilePreview(file) {
    const isImage = /^image\//.test(file.type || "");
    const objectUrl = isImage ? URL.createObjectURL(file) : null;
    const overlay = document.createElement("div");
    overlay.className = "mt-modal-backdrop";
    overlay.innerHTML = `
      <section class="mt-modal" role="dialog" aria-modal="true" aria-labelledby="chat-file-modal-title">
        <h2 id="chat-file-modal-title">Envoyer un fichier</h2>
        <div class="chat-file-preview">
          ${objectUrl
            ? '<img class="chat-file-thumb" alt="Aper\u00E7u">'
            : '<i class="fa-solid fa-file chat-file-icon"></i>'}
          <div class="chat-file-meta">
            <span class="chat-file-name">${this.escapeHtml(file.name || "fichier")}</span>
            <span class="chat-file-sub">${this.formatFileSize(file.size)}${file.type ? " \u2022 " + this.escapeHtml(file.type) : ""}</span>
          </div>
        </div>
        <div class="mt-modal-actions">
          <button type="button" class="btn btn-secondary" data-choice="cancel">Annuler</button>
          <button type="button" class="btn btn-primary" data-choice="send">Envoyer</button>
        </div>
      </section>`;
    const finish = (send) => {
      document.removeEventListener("keydown", onKey);
      // Liberer l'objectURL dans tous les cas (sinon fuite memoire de l'image).
      if (objectUrl) { try { URL.revokeObjectURL(objectUrl); } catch (e) { /* ignore */ } }
      overlay.remove();
      if (send) this.shareFile(file);
    };
    const onKey = (event) => { if (event.key === "Escape") finish(false); };
    overlay.querySelector('[data-choice="cancel"]').addEventListener("click", () => finish(false));
    overlay.querySelector('[data-choice="send"]').addEventListener("click", () => finish(true));
    overlay.addEventListener("click", (event) => { if (event.target === overlay) finish(false); });
    document.addEventListener("keydown", onKey);
    document.body.appendChild(overlay);
    // Vignette posee apres insertion dans le DOM.
    if (objectUrl) overlay.querySelector(".chat-file-thumb").src = objectUrl;
    overlay.querySelector('[data-choice="send"]').focus();
  }

  /**
   * showUploadStatus(fileName) - Affiche la barre de progression d'envoi DANS le panneau chat.
   * Reinitialise la barre a 0% et rend visible #chat-upload-status (au-dessus de la
   * zone de saisie) : le retour est visible meme si les toasts passent inapercus.
   */
  showUploadStatus(fileName) {
    const status = document.getElementById("chat-upload-status");
    const text = document.getElementById("chat-upload-text");
    const fill = document.getElementById("chat-upload-bar-fill");
    if (text) text.textContent = `Envoi de \u00AB ${fileName || "fichier"} \u00BB...`;
    if (fill) fill.style.width = "0%";
    if (status) status.style.display = "flex";
  }

  /**
   * updateUploadProgress(ratio) - Met a jour la barre de progression (ratio 0..1).
   */
  updateUploadProgress(ratio) {
    const fill = document.getElementById("chat-upload-bar-fill");
    if (fill) fill.style.width = `${Math.min(100, Math.max(0, Math.round(ratio * 100)))}%`;
  }

  /**
   * hideUploadStatus() - Masque la barre de progression apres un court delai
   * (l'utilisateur doit voir le 100% avant la disparition).
   */
  hideUploadStatus() {
    setTimeout(() => {
      const status = document.getElementById("chat-upload-status");
      if (status) status.style.display = "none";
    }, 700);
  }

  /**
   * readFileBytes(file) - Lit un File en ArrayBuffer avec repli FileReader.
   * file.arrayBuffer() n'existe pas sur toutes les WebView Cordova (versions
   * anterieures a Chrome 76) : meme strategie que selectWaitingMusic, on passe
   * par FileReader dans ce cas au lieu de planter silencieusement.
   */
  readFileBytes(file) {
    if (typeof file.arrayBuffer === "function") return file.arrayBuffer();
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(new Error("lecture du fichier impossible"));
      reader.readAsArrayBuffer(file);
    });
  }

  /**
   * uploadFileBytes(url, bytes) - POST binaire via XMLHttpRequest pour suivre la progression.
   * fetch() ne donne aucun evenement de progression en upload ; XHR oui. Resout le
   * JSON du serveur ({ ok, idx, size }), rejette avec le message d'erreur serveur sinon.
   */
  uploadFileBytes(url, bytes) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open("POST", url, true);
      xhr.setRequestHeader("Content-Type", "application/octet-stream");
      xhr.upload.onprogress = (event) => {
        if (event.lengthComputable) this.updateUploadProgress(event.loaded / event.total);
      };
      xhr.onload = () => {
        let payload = {};
        try { payload = JSON.parse(xhr.responseText || "{}"); } catch (e) { /* reponse non JSON */ }
        if (xhr.status >= 200 && xhr.status < 300) resolve(payload);
        else reject(new Error(payload.error || `HTTP ${xhr.status}`));
      };
      xhr.onerror = () => reject(new Error("reseau indisponible"));
      xhr.send(bytes);
    });
  }

  /**
   * shareFile(file) - Televerse un fichier en HTTP puis l'annonce dans le chat via WS.
   * Etapes : (1) validations (taille max Meetings.MeetingChat.MAX_FILE_BYTES, reunion ouverte) ;
   * (2) POST binaire vers /api/meeting/{meetingId}/file-upload (query userId, token, name, mime)
   * qui repond { ok, idx, size } ; (3) signal WS "meeting-chat-message" avec
   * attachment = { idx, name, mime, size } : le serveur verifie que l'upload existe et
   * appartient bien a l'expediteur, construit l'URL tokenisee et diffuse le message a la
   * salle (echo inclus, comme un texte). L'affichage final vient de l'echo serveur.
   * Echecs : toast explicite, jamais bloquant pour la reunion.
   */
  async shareFile(file) {
    if (!file) return;
    if (this.uploading) {
      window.callManager?.showCallToast("Un envoi est d\u00E9j\u00E0 en cours");
      return;
    }
    const cm = window.callManager;
    if (!cm) return;
    if (file.size > Meetings.MeetingChat.MAX_FILE_BYTES) {
      cm.showCallToast("Fichier trop volumineux (max 25 Mo)");
      return;
    }
    const meetingId = this.currentMeetingId || cm.currentMeetingId;
    const roomId = this.currentRoomId || cm.groupRoomId;
    if (!meetingId || !roomId) {
      cm.showCallToast("Le partage de fichiers fonctionne pendant la r\u00E9union");
      return;
    }
    const base = (CallManager.HTTP_SERVER_URL || "").replace(/\/$/, "");
    this.uploading = true; // verrou anti double-envoi (libere dans le finally)
    // Retour visible DANS le panneau chat (barre de progression) a la place
    // du toast ephemere, qui disparait avant la fin de l'envoi.
    this.showUploadStatus(file.name);
    try {
      // readFileBytes : file.arrayBuffer() est absent sur les anciennes WebView
      // Cordova -> repli FileReader (corrigeait un echec silencieux de l'envoi).
      const bytes = await this.readFileBytes(file);
      const query = new URLSearchParams({
        userId: cm.myId || "",
        token: cm.authToken || "",
        name: file.name || "fichier",
        mime: file.type || "application/octet-stream",
      });
      // uploadFileBytes : XHR au lieu de fetch pour obtenir onprogress et
      // alimenter la barre de progression affichee au-dessus de la zone de saisie.
      const result = await this.uploadFileBytes(
        `${base}/api/meeting/${encodeURIComponent(meetingId)}/file-upload?${query.toString()}`,
        bytes,
      );
      // Annonce legere en WS (jamais le binaire). Le texte du message porte le
      // nom du fichier (la validation serveur exige un message non vide).
      const sent = cm.sendSignal({
        type: "meeting-chat-message",
        roomId,
        meetingId,
        message: file.name || "Fichier partag\u00E9",
        attachment: { idx: result.idx, name: file.name, mime: file.type || "application/octet-stream", size: file.size },
        clientMessageId: `file_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`,
      });
      cm.showCallToast(sent ? "Fichier envoy\u00E9" : "Fichier t\u00E9l\u00E9vers\u00E9 \u2014 annonce en attente de connexion");
    } catch (error) {
      console.error("[MEETING CHAT] Partage de fichier impossible :", error);
      cm.showCallToast(error && error.message ? `Envoi impossible : ${error.message}` : "Envoi du fichier impossible");
    } finally {
      // Dans tous les cas (succes ou echec) : liberer le verrou anti double-envoi
      // et masquer la barre de progression (avec un court delai pour la lisibilite).
      this.uploading = false;
      this.hideUploadStatus();
    }
  }

  /**
   * downloadAttachment(message) - Telecharge une piece jointe via son URL tokenisee.
   * Resout l'URL relative du message contre HTTP_SERVER_URL, recupere le blob
   * (fetch : CORS autorise vers notre propre serveur) et declenche un clic sur
   * un <a download> programme. Echec (hors ligne, token expire) : repli sur
   * l'ouverture de l'URL + toast. L'URL est symboliquement "perimee" si le
   * serveur a redemarre (stockage en RAM) : le message reste visible mais le
   * telechargement echouera proprement.
   */
  async downloadAttachment(message) {
    const cm = window.callManager;
    const attachment = message && message.attachment;
    if (!attachment || !attachment.url || !cm) return;
    const base = (CallManager.HTTP_SERVER_URL || "").replace(/\/$/, "");
    const url = /^(https?:)?\/\//.test(attachment.url)
      ? attachment.url
      : `${base}${attachment.url.startsWith("/") ? "" : "/"}${attachment.url}`;
    cm.showCallToast("T\u00E9l\u00E9chargement en cours...");
    try {
      const response = await fetch(url);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const blob = await response.blob();
      const objectUrl = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = objectUrl;
      link.download = attachment.name || "fichier";
      document.body.appendChild(link);
      link.click();
      link.remove();
      // Le blob reste vivant 30 s : le temps que le telechargement demarre.
      setTimeout(() => URL.revokeObjectURL(objectUrl), 30000);
    } catch (error) {
      console.error("[MEETING CHAT] Telechargement impossible :", error);
      cm.showCallToast("T\u00E9l\u00E9chargement impossible \u2014 le fichier n'est plus disponible");
    }
  }

  /**
   * formatFileSize(bytes) - Taille lisible ("842 o", "12,5 Ko", "3,2 Mo").
   */
  formatFileSize(bytes) {
    const size = Number(bytes) || 0;
    if (size < 1024) return `${size} o`;
    if (size < 1024 * 1024) return `${(size / 1024).toFixed(1).replace(".", ",")} Ko`;
    return `${(size / (1024 * 1024)).toFixed(1).replace(".", ",")} Mo`;
  }

  /**
   * Recevoir un message (via WebSocket)
   */
  receiveMessage(message) {
    if (!message) return;
    const normalized = message.message && typeof message.message === "object"
      ? message.message
      : message;
    if (normalized.meetingId && this.currentMeetingId && normalized.meetingId !== this.currentMeetingId) return;
    if (this.pendingSend && normalized.clientMessageId === this.pendingSend.id) {
      clearTimeout(this.pendingSendTimeout);
      this.pendingSendTimeout = null;
      this.pendingSend = null;
      const input = document.getElementById("chat-input");
      const sendButton = document.querySelector("#meeting-chat-panel .chat-send-btn");
      if (input) {
        input.value = "";
        input.disabled = false;
        input.focus();
      }
      if (sendButton) sendButton.disabled = false;
    }
    this.messages = this.mergeMessages(this.messages, [normalized]);
    this.renderMessages();
  }

  handleSendError(error) {
    if (!this.pendingSend || (error.clientMessageId && error.clientMessageId !== this.pendingSend.id)) return;
    clearTimeout(this.pendingSendTimeout);
    this.pendingSendTimeout = null;
    const input = document.getElementById("chat-input");
    const sendButton = document.querySelector("#meeting-chat-panel .chat-send-btn");
    if (input) {
      input.value = this.pendingSend.text;
      input.disabled = false;
    }
    if (sendButton) sendButton.disabled = false;
    this.pendingSend = null;
  }

  mergeMessages(...groups) {
    const byKey = new Map();
    groups.flat().forEach(message => {
      if (!message || typeof message.message !== "string") return;
      const key = message.id || message.clientMessageId ||
        `${message.userId || ""}|${message.timestamp || 0}|${message.message}`;
      byKey.set(key, { ...byKey.get(key), ...message });
    });
    return [...byKey.values()].sort((a, b) => (Number(a.timestamp) || 0) - (Number(b.timestamp) || 0));
  }

  /**
   * \u00C9chapper le HTML pour \u00E9viter XSS
   */
  escapeHtml(text) {
    const div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML;
  }

  /**
   * R\u00E9initialiser
   */
  reset() {
    this.close();
    clearTimeout(this.pendingSendTimeout);
    this.pendingSendTimeout = null;
    this.pendingSend = null;
    this.messages = [];
    this.currentMeetingId = null;
    this.currentRoomId = null;
  }
};

// Taille max d'un fichier partage dans le chat de reunion (25 Mo) :
// aligne sur MEETING_FILE_MAX_BYTES du serveur (serveur.js).
Meetings.MeetingChat.MAX_FILE_BYTES = 25 * 1024 * 1024;

// Instances utilis\u00E9es par les fonctions CallManager et l'interface.
const meetingService = new Meetings.MeetingService();
const meetingMediaAdapter = new Meetings.MeetingMediaAdapter();
const meetingParticipants = new Meetings.MeetingParticipants();
const meetingChat = new Meetings.MeetingChat();
window.meetingService = meetingService;
window.meetingMediaAdapter = meetingMediaAdapter;
window.meetingParticipants = meetingParticipants;
window.meetingChat = meetingChat;
