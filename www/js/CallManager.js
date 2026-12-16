/* =========================================================
   CallManager \u2014 une seule classe : HTML + CSS + WebRTC + UI
========================================================= */

class CallManager {
  // static SIGNALING_SERVER_URL = 'wss://api.furthermarket.com:8088';
  static SIGNALING_SERVER_URL = "wss://app-appel.onrender.com";
  static HTTP_SERVER_URL = "https://app-appel.onrender.com";
  static RECONNECT_DELAY = 5000;

  static RTC_CONFIG = {
    // iceServers seront r\u00E9cup\u00E9r\u00E9s dynamiquement depuis le serveur (message "get-ice-servers")
    // pour \u00E9viter d'exposer les credentials TURN en clair dans le client
    iceServers: [
      { urls: "stun:stun.l.google.com:19302" }, // STUN public fallback
    ],
    // PAS de iceTransportPolicy "relay" ici. Forcer "relay" oblige TOUT le
    // media a passer par le serveur TURN de l'entreprise : s'il tombe (cas
    // observe : coturn hors service), plus aucun appel ne peut se connecter,
    // meme entre deux appareils capables de se joindre directement. Sans cette
    // politique, WebRTC tente d'abord la connexion directe (P2P), puis le
    // relais TURN seulement en dernier recours.
    bundlePolicy: "max-bundle"
  };

  // Contraintes vidéo pour les appels 1-1 (PAS les réunions) : demander du
  // 720p/30 "ideal" (le navigateur s'adapte si la caméra ou le réseau
  // ne suivent pas).
  static VIDEO_CONSTRAINTS_1_1 = {
    facingMode: "user",
    width: { ideal: 1280 },
    height: { ideal: 720 },
    frameRate: { ideal: 30 },
  };

  
// ajouter ic\u00F4nes et labels pour les routes audio (\u00E9couteur, haut-parleur, bluetooth)
 static ROUTE_LABELS = {
  earpiece: "\u00C9couteur",         // son bas (comme WhatsApp)
  speaker: "Haut-parleur",      // main libre (son fort)
  bluetooth: "Bluetooth",
};

static ROUTE_ICONS = {
  earpiece: "fa-solid fa-mobile-screen-button",  // ic\u00F4ne t\u00E9l\u00E9phone
  speaker: "fa-solid fa-volume-high",            // haut-parleur
  bluetooth: "fa-brands fa-bluetooth-b",
};
// fin

  static get CSS() {
    return `* {
    margin: 0;
    padding: 0;
    box-sizing: border-box;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
}


/* STYLE DE CONSOLE */

#log-debug-box {
    position: fixed;
    bottom: 10px;
    left: 10px;
    right: 10px;
    max-height: 35vh;
    overflow-y: auto;
    background: rgba(0, 0, 0, 0.85);
    color: #0f0;
    font-size: 12px;
    font-family: monospace;
    padding: 8px;
    border-radius: 8px;
    z-index: 9999;
    white-space: pre-wrap;
    display: none;
}
#log-debug-box.show { display: block; }
#log-toggle-btn {
    position: fixed;
    top: 10px;
    right: 10px;
    z-index: 10000;
    width: 40px;
    height: 40px;
    border-radius: 50%;
    background: rgba(17, 27, 33, 0.9);
    color: #0f0;
    border: 1px solid rgba(0, 255, 0, 0.4);
    font-size: 16px;
    display: flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
}


/* Barre de s\u00E9lection des interfaces */
.switcher-bar {
    background-color: #111b21;
    padding: 10px;
    display: flex;
    justify-content: center;
    gap: 10px;
    z-index: 100;
    border-bottom: 1px solid rgba(255, 255, 255, 0.1);
}

.switch-btn {
    background-color: #222d34;
    color: #8696a0;
    border: none;
    padding: 8px 16px;
    border-radius: 20px;
    font-size: 13px;
    font-weight: 500;
    cursor: pointer;
    transition: all 0.2s;
}

.switch-btn.active {
    background-color: #00a884;
    color: #ffffff;
}

/* Modal Overlay fixe pour chaque vue */
.view-container {   
    position: fixed;
    top: 0;
    left: 0;
    width: 100vw;
    height: 100vh;
    background: rgba(11, 20, 26, 0.95);
    display: none;
    align-items: center;
    justify-content: center;
    z-index: 999;
    padding: 0;
}

.view-container.active {
    display: flex;
}

/* Application Container */
.app-container {
    width: 100%;
    max-width: 480px;
    height: 100%;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    align-items: center;
    padding: max(20px, 4vh) 16px 20px 16px;
    background-color: #0b141a;
    color: #ffffff;
}

/* En-t\u00EAtes */
.header {
    width: 100%;
    display: flex;
    justify-content: space-between;
    align-items: center;
    padding: 0 5px;
    z-index: 10;
}

.icon-btn-top {
    flex: initial;
    background: none;
    border: none;
    color: #ffffff;
    font-size: 20px;
    cursor: pointer;
    padding: 8px;
}

.contact-info {
    display: flex;
    flex-direction: column;
    align-items: center;
    text-align: center;
    flex-grow: 1;
}

.contact-name {
    font-size: clamp(16px, 4.5vw, 20px);
    font-weight: 500;
}

.encryption-status, .phone-number, .call-status {
    font-size: clamp(11px, 3vw, 13px);
    color: #8696a0;
    display: flex;
    align-items: center;
    gap: 5px;
    margin-top: 2px;
}

/* Centre Avatar */
.center-avatar {
    display: flex;
    justify-content: center;
    align-items: center;
    flex-grow: 1;
    width: 100%;
    padding: 20px 0;
}

.avatar-container {
    width: clamp(160px, 45vw, 240px);
    height: clamp(160px, 45vw, 240px);
    border-radius: 50%;
    overflow: hidden;
    background: linear-gradient(160deg, #2a3942, #1f2c33);
    display: flex;
    justify-content: center;
    align-items: center;
    box-shadow: 0 10px 30px rgba(0, 0, 0, 0.5);
}

/* Panels & Boutons d'Appel */
.control-panel {
    background-color: #111b21;
    width: 100%;
    border-radius: 28px;
    padding: clamp(20px, 4vh, 28px) 15px;
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    gap: clamp(12px, 3vh, 20px) 10px;
    justify-items: center;
    align-items: center;
    box-shadow: 0 10px 25px rgba(0, 0, 0, 0.4);
}

.btn-wrapper {
    display: flex;
    flex-direction: column;
    align-items: center;
    width: 100%;
}

.control-btn {
    flex: initial;
    background-color: #222d34;
    border: none;
    width: clamp(50px, 14vw, 64px);
    height: clamp(50px, 14vw, 64px);
    border-radius: 50%;
    color: #ffffff;
    font-size: clamp(18px, 5vw, 22px);
    display: flex;
    justify-content: center;
    align-items: center;
    cursor: pointer;
    transition: background-color 0.2s, transform 0.1s;
}

.control-btn:active {
    transform: scale(0.95);
}

.control-btn.hangup {
    background-color: #ea0038;
    color: #ffffff;
}

.btn-label {
    font-size: clamp(10px, 2.8vw, 12px);
    color: #8696a0;
    margin-top: 6px;
    text-align: center;
    width: 100%;
}

.incoming-actions {
    width: 100%;
    display: flex;
    justify-content: space-around;
    align-items: center;
    padding: 10px 0;
}

.incoming-btn-wrapper {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 10px;
    position: relative;
}

.incoming-btn {
    border: none;
    width: 64px;
    height: 64px;
    border-radius: 50%;
    color: #ffffff;
    font-size: 22px;
    display: flex;
    justify-content: center;
    align-items: center;
    cursor: pointer;
    box-shadow: 0 5px 15px rgba(0,0,0,0.3);
}

.incoming-btn.refuse {
    background-color: #ea0038;
}

.incoming-btn.accept {
    background-color: #00a884;
    position: relative;
    z-index: 5;
    touch-action: none; /* Emp\u00EAche le d\u00E9filement tactile pendant le swipe */
    transition: transform 0.3s ease;
}

.incoming-btn.accept:active {
    cursor: grabbing;
}

.incoming-btn.message {
    background-color: #222d34;
    color: #8696a0;
}

.incoming-label {
    font-size: 12px;
    color: #8696a0;
    text-align: center;
    max-width: 100px;
}

/* Fl\u00E8ches de swipe vers le haut */
.swipe-arrows {
    position: absolute;
    top: -55px;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 3px;
    pointer-events: none;
}

.swipe-arrows i {
    font-size: 13px;
    color: #00a884;
    opacity: 0;
    animation: slideUpArrows 1.5s infinite ease-in-out;
}

.swipe-arrows i:nth-child(1) { animation-delay: 0s; }
.swipe-arrows i:nth-child(2) { animation-delay: 0.3s; }
.swipe-arrows i:nth-child(3) { animation-delay: 0.6s; }

/* Animations */
@keyframes slideUpArrows {
    0% { transform: translateY(12px); opacity: 0; }
    50% { opacity: 1; }
    100% { transform: translateY(-12px); opacity: 0; }
}

@keyframes vibrate {
    0% { transform: translate(0, 0) rotate(0deg); }
    20% { transform: translate(-3px, 2px) rotate(-1deg); }
    40% { transform: translate(3px, -2px) rotate(1deg); }
    60% { transform: translate(-2px, -2px) rotate(0deg); }
    80% { transform: translate(2px, 3px) rotate(1deg); }
    100% { transform: translate(0, 0) rotate(0deg); }
}

.vibrating {
    animation: vibrate 0.3s infinite ease-in-out;
}

/* =========================================================
   INTERFACE 3 : APPEL VIDEO
========================================================= */
/* =========================================================
   INTERFACE APPEL VIDEO
========================================================= */

.video-call-view {
    background: #000;
    padding: 0;
    z-index: 2000;
}

.video-call-container {
    position: relative;
    width: 100%;
    height: 100%;
    max-width: 900px;
    background: #000;
    overflow: hidden;
}

/* =========================================================
   \u00C9TATS DU CONTAINER D'APPEL VID\u00C9O
========================================================= */

/* \u00C9tat calling : selfie pas en plein \u00E9cran, afficher avatar centr\u00E9 */
.video-call-container.calling .remote-video {
    display: none;
}

.video-call-container.calling .local-video-wrapper {
    position: absolute;
    top: 75px;
    right: 15px;
    width: clamp(110px, 28vw, 180px);
    height: clamp(150px, 35vw, 240px);
    border-radius: 15px;
    border: 2px solid rgba(255,255,255,.8);
    z-index: 5;
    touch-action: none; /* pas de drag en \u00E9tat calling */
}

.video-call-container.calling .local-video {
    transform: scaleX(-1); /* effet miroir pour cam\u00E9ra frontale */
}

/* \u00C9tat calling : afficher le placeholder (avatar) */
.video-call-container.calling .remote-video-placeholder {
    display: flex;
    z-index: 3;
}

/* \u00C9tat calling : header et panel visibles pour les contr\u00F4les */
.video-call-container.calling .video-header {
    opacity: 1;
    pointer-events: auto;
    z-index: 10; /* Au-dessus de la vid\u00E9o */
}

.video-call-container.calling .video-control-panel {
    opacity: 1;
    pointer-events: auto;
    z-index: 10; /* Au-dessus de la vid\u00E9o */
}

/* \u00C9tat incoming : placeholder avatar centr\u00E9 (comme WhatsApp) */
.video-call-container.incoming .local-video-wrapper {
    position: absolute;
    top: 75px;
    right: 15px;
    width: clamp(110px, 28vw, 180px);
    height: clamp(150px, 35vw, 240px);
    border-radius: 15px;
    border: 2px solid rgba(255,255,255,.8);
    z-index: 5;
}

.video-call-container.incoming .local-video {
    transform: scaleX(-1);
}

.video-call-container.incoming .remote-video-placeholder {
    display: flex; /* Afficher l'avatar au centre */
    z-index: 3;
}

/* \u00C9tat incoming : boutons Accepter/Refuser et toggle cam\u00E9ra */
.video-call-container.incoming .video-incoming-actions {
    display: flex;
    z-index: 30; /* Au-dessus de tout */
}

.video-call-container.incoming .video-incoming-camera-toggle {
    display: block;
    z-index: 30; /* Au-dessus de tout */
}

.video-call-container.incoming .video-control-panel {
    display: none;
}

/* \u00C9tat incoming : header visible pour montrer le nom de l'appelant */
.video-call-container.incoming .video-header {
    opacity: 1;
    pointer-events: auto;
    z-index: 20; /* Au-dessus du placeholder */
}

/* Overlay sombre pendant calling/incoming pour am\u00E9liorer la lisibilit\u00E9 */
.video-call-container.calling::before,
.video-call-container.incoming::before {
    content: "";
    position: absolute;
    inset: 0;
    background: rgba(0, 0, 0, 0.3);
    z-index: 2;
    pointer-events: none;
}

/* \u00C9tat controls-hidden : header et panel masqu\u00E9s en fondu */
.video-call-container.controls-hidden .video-header {
    opacity: 0;
    pointer-events: none;
    transition: opacity 0.3s ease;
}

.video-call-container.controls-hidden .video-control-panel {
    opacity: 0;
    pointer-events: none;
    transition: opacity 0.3s ease;
}

.video-call-container:not(.controls-hidden) .video-header {
    opacity: 1;
    pointer-events: auto;
    transition: opacity 0.3s ease;
}

.video-call-container:not(.controls-hidden) .video-control-panel {
    opacity: 1;
    pointer-events: auto;
    transition: opacity 0.3s ease;
}

/* =========================================================
   BOUTONS ACCEPTER/REFUSER (\u00C9TAT INCOMING)
========================================================= */

.video-incoming-actions {
    position: absolute;
    bottom: 40px;
    left: 50%;
    transform: translateX(-50%);
    display: none;
    gap: 40px;
    z-index: 40;
}

.video-incoming-btn {
    width: 70px;
    height: 70px;
    border-radius: 50%;
    border: none;
    color: white;
    font-size: 24px;
    display: flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    box-shadow: 0 5px 20px rgba(0, 0, 0, 0.5);
}

.video-incoming-btn.accept {
    background: #00a884;
}

.video-incoming-btn.refuse {
    background: #ea0038;
}

/* =========================================================
   TOGGLE CAM\u00C9RA (\u00C9TAT INCOMING)
========================================================= */

.video-incoming-camera-toggle {
    position: absolute;
    bottom: 130px;
    left: 50%;
    transform: translateX(-50%);
    display: none;
    z-index: 40;
}

.video-incoming-camera-toggle button {
    background: rgba(17, 27, 33, 0.9);
    border: none;
    border-radius: 20px;
    padding: 10px 20px;
    color: white;
    font-size: 14px;
    display: flex;
    align-items: center;
    gap: 8px;
    cursor: pointer;
    backdrop-filter: blur(10px);
}

.video-incoming-camera-toggle button i {
    font-size: 16px;
}


/* =========================================================
   VIDEO DISTANTE
========================================================= */

.remote-video {
    position: absolute;
    inset: 0;

    width: 100%;
    height: 100%;

    object-fit: cover;

    background: #111;

    z-index: 4; /* Au-dessus du placeholder pour s'afficher quand la vid\u00E9o arrive */
}


/* =========================================================
   PLACEHOLDER VIDEO DISTANTE
========================================================= */

.remote-video-placeholder {
    position: absolute;
    inset: 0;

    z-index: 6; /* Au-dessus de la vid\u00E9o mais sous les contr\u00F4les */

    display: none; /* Cach\u00E9 par d\u00E9faut */

    flex-direction: column;

    justify-content: center;
    align-items: center;

    background:
        radial-gradient(
            circle at center,
            #26343d 0%,
            #111b21 45%,
            #05090c 100%
        );

    color: white;
}

.remote-video-placeholder.hidden {
    display: none;
}

/* \u00C9tat incoming : afficher le placeholder (avatar) */
.video-call-container.incoming .remote-video-placeholder {
    display: flex;
}

/* \u00C9tat calling : afficher le placeholder (avatar) */
.video-call-container.calling .remote-video-placeholder {
    display: flex;
}

.video-avatar {
    width: 140px;
    height: 140px;

    border-radius: 50%;

    background: linear-gradient(
        145deg,
        #354650,
        #1f2c33
    );

    display: flex;
    justify-content: center;
    align-items: center;

    box-shadow:
        0 10px 40px rgba(0, 0, 0, .5);
}

.video-avatar span {
    font-size: 60px;
    font-weight: 600;
    color: #d8e0e4;
}

.video-contact-name {
    margin-top: 25px;

    font-size: 22px;
    font-weight: 500;
}

.video-call-status {
    margin-top: 8px;

    color: #aebbc2;
    font-size: 14px;
}


/* =========================================================
   HEADER
========================================================= */

.video-header {
    position: absolute;

    top: 0;
    left: 0;
    right: 0;

    z-index: 15; /* Au-dessus de la vid\u00E9o et du placeholder */

    display: flex;
    align-items: center;

    padding: 18px 15px 35px;

    background: linear-gradient(
        to bottom,
        rgba(0, 0, 0, .75),
        transparent
    );
}

/* Overlay transparent pour capturer les clics sur la vid\u00E9o */
.video-click-overlay {
    position: absolute;
    inset: 0;
    z-index: 5;
    pointer-events: auto;
}

.video-header-btn {
    width: 42px;
    height: 42px;

    flex: none;

    border: none;
    border-radius: 50%;

    background: rgba(0, 0, 0, .4);

    color: white;

    display: flex;
    align-items: center;
    justify-content: center;

    font-size: 18px;

    cursor: pointer;
}

.video-header-info {
    margin-left: 12px;
}

.video-header-name {
    color: white;

    font-size: 17px;
    font-weight: 600;
}

.video-header-status {
    margin-top: 3px;

    color: #d2d9dd;

    font-size: 12px;
}


/* =========================================================
   MA VIDEO
========================================================= */

.local-video-wrapper {
    position: absolute;

    top: 75px;
    right: 15px;

    width: clamp(110px, 28vw, 180px);
    height: clamp(150px, 35vw, 240px);

    z-index: 20;

    border-radius: 15px;

    overflow: hidden;

    background: #1a242a;

    border: 2px solid rgba(255,255,255,.8);

    box-shadow:
        0 5px 20px rgba(0,0,0,.5);
}

.local-video {
    width: 100%;
    height: 100%;

    object-fit: cover;

    background: #111;
}

.local-video-placeholder {
    position: absolute;

    inset: 0;

    display: none;

    align-items: center;
    justify-content: center;

    background: #26343d;

    color: #d5dde1;

    font-size: 35px;
}

.local-video-placeholder.active {
    display: flex;
}


/* =========================================================
   INFORMATIONS APPEL
========================================================= */

.video-call-info {
    position: absolute;

    top: 125px;
    left: 0;
    right: 0;

    z-index: 5;

    text-align: center;

    pointer-events: none;
}

#video-timer {
    display: inline-block;

    padding: 6px 12px;

    border-radius: 15px;

    background: rgba(0,0,0,.45);

    color: white;

    font-size: 13px;
}


/* =========================================================
   PANNEAU DE CONTROLE
========================================================= */

.video-control-panel {
    position: absolute;

    left: 50%;
    bottom: 20px;

    transform: translateX(-50%);

    z-index: 25; /* Au-dessus de la vid\u00E9o et du placeholder */

    width: calc(100% - 25px);

    max-width: 560px;

    padding: 15px 10px;

    border-radius: 28px;

    background: rgba(17,27,33,.92);

    backdrop-filter: blur(12px);

    display: grid;

    grid-template-columns:
        repeat(3, 1fr);

    gap: 15px 8px;

    justify-items: center;

    box-shadow:
        0 10px 35px rgba(0,0,0,.5);
}

.video-control-wrapper {
    display: flex;

    flex-direction: column;

    align-items: center;

    gap: 5px;
}

.video-control-wrapper span {
    color: #c6d0d5;

    font-size: 10px;

    text-align: center;
}

.video-control-btn {
    width: 52px;
    height: 52px;

    border: none;

    border-radius: 50%;

    background: #26343b;

    color: white;

    display: flex;

    align-items: center;
    justify-content: center;

    font-size: 19px;

    cursor: pointer;

    transition:
        transform .15s,
        background-color .2s;
}

.video-control-btn:active {
    transform: scale(.92);
}

.video-control-btn.active {
    background: #00a884;
}

.video-control-btn.disabled {
    background: #59666d;
}

.video-hangup {
    background: #ea0038;
}

.video-hangup:hover {
    background: #ff174f;
}


/* =========================================================
   R\u00C9UNIONS PLANIFI\u00C9ES - MEETING UI
========================================================= */

/* Boutons de type de r\u00E9union (audio/vid\u00E9o) */
.meeting-type-btn {
  flex: 1;
  padding: 16px;
  background: #222d34;
  border: 2px solid transparent;
  border-radius: 12px;
  color: #8696a0;
  font-size: 14px;
  cursor: pointer;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  transition: all 0.2s;
}

.meeting-type-btn i {
  font-size: 24px;
}

.meeting-type-btn.active {
  background: rgba(0, 168, 132, 0.15);
  border-color: #00a884;
  color: #00a884;
}

.meeting-type-btn:active {
  transform: scale(0.95);
}

/* Input datetime-local style */
input[type="datetime-local"]::-webkit-calendar-picker-indicator {
  filter: invert(1);
  cursor: pointer;
}

input[type="datetime-local"]::-webkit-calendar-picker-indicator:hover {
  filter: invert(1) brightness(1.2);
}

/* =========================================================
   MODE PAYSAGE
========================================================= */

@media (orientation: landscape) {

    .local-video-wrapper {
        top: 70px;
        right: 18px;

        width: 150px;
        height: 100px;
    }

    .video-control-panel {
        bottom: 10px;

        grid-template-columns:
            repeat(6, 1fr);

        max-width: 650px;

        padding: 10px;
    }

    .video-control-btn {
        width: 48px;
        height: 48px;
    }

    .video-call-info {
        top: 75px;
    }
}


/* =========================================================
   PETITS ECRANS
========================================================= */

@media (max-width: 380px) {

    .local-video-wrapper {
        width: 105px;
        height: 145px;

        top: 70px;
        right: 10px;
    }

    .video-control-panel {
        gap: 10px 4px;
        padding: 12px 6px;
    }

    .video-control-btn {
        width: 46px;
        height: 46px;

        font-size: 17px;
    }

    .video-control-wrapper span {
        font-size: 9px;
    }

    .video-avatar {
        width: 110px;
        height: 110px;
    }

    .video-avatar span {
        font-size: 48px;
    }
}

html, body {
    width: 100%;
    height: 100%;
    overflow: hidden;
    background: #0b141a;
    color: #ffffff;
}
button, [role="button"] { cursor: pointer; }
.remote-status-row {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    justify-content: center;
    margin-top: 6px;
}
.remote-status-badge {
    display: none;
    align-items: center;
    gap: 6px;
    margin-top: 6px;
    padding: 4px 10px;
    border-radius: 999px;
    background: rgba(234, 0, 56, 0.18);
    color: #ff8da3;
    font-size: 11px;
    font-weight: 600;
}
.remote-status-badge.show { display: inline-flex; }

/* =========================================================
   PARTAGE D'\u00C9CRAN \u2014 comportement type WhatsApp
   - R\u00E9cepteur : l'\u00E9cran partag\u00E9 s'affiche en entier (contain) + bandeau \u00AB X partage son \u00E9cran \u00BB
   - \u00C9metteur  : plus d'aper\u00E7u de sa propre capture, bandeau \u00AB Vous partagez votre \u00E9cran \u00BB + Arr\u00EAter
========================================================= */
.share-banner {
    position: absolute;
    left: 50%;
    transform: translateX(-50%);
    top: calc(env(safe-area-inset-top, 0px) + 75px);
    z-index: 30;
    display: none;
    align-items: center;
    gap: 10px;
    max-width: 92%;
    padding: 7px 8px 7px 14px;
    border-radius: 999px;
    background: rgba(17, 27, 33, 0.92);
    color: #fff;
    font-size: 13px;
    font-weight: 600;
    box-shadow: 0 4px 16px rgba(0, 0, 0, .45);
}
.share-banner.show { display: flex; }
.share-banner > i { color: #25d366; }
.share-banner .share-banner-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
/* R\u00E9cepteur 1-\u00E0-1 : bandeau \u00E0 gauche pour ne pas passer sous la miniature locale */
.share-banner.left {
    left: 15px;
    transform: none;
    max-width: calc(100% - clamp(110px, 28vw, 180px) - 45px);
}
.share-banner-btn {
    border: 0;
    border-radius: 999px;
    padding: 7px 14px;
    font-size: 12px;
    font-weight: 700;
    color: #fff;
    background: #ea0038;
    flex-shrink: 0;
}
.share-banner-btn.ghost { background: rgba(255, 255, 255, .18); padding: 7px 10px; }

/* R\u00E9cepteur 1-\u00E0-1 : \u00E9cran partag\u00E9 en entier, fond noir */
.video-call-container.remote-sharing .remote-video { object-fit: contain; background: #000; }
.video-call-container.remote-sharing.share-fill .remote-video { object-fit: cover; }
.video-call-container.remote-sharing .js-remote-camera-badge { display: none !important; }
/* \u00C9metteur 1-\u00E0-1 : on ne montre pas sa propre capture (effet miroir infini) */
.video-call-container.local-sharing .local-video-wrapper { display: none; }

/* Groupe : bandeau sous l'en-t\u00EAte + grand cadre en \u00AB contain \u00BB pour le r\u00E9cepteur */
.group-share-banner {
    display: none;
    align-items: center;
    justify-content: center;
    gap: 12px;
    padding: 8px 14px;
    background: #1f2c34;
    color: #fff;
    font-size: 13px;
    font-weight: 600;
}
.group-share-banner.show { display: flex; }
.group-share-banner > i { color: #25d366; }
.group-grid.screen-share-mode .group-tile:first-child .group-video { object-fit: contain; transform: none; background: #000; }
#call-toast {
    position: fixed;
    left: 50%;
    bottom: 110px;
    transform: translateX(-50%) translateY(12px);
    z-index: 4000;
    padding: 10px 16px;
    border-radius: 999px;
    background: rgba(17, 27, 33, 0.94);
    color: #fff;
    font-size: 13px;
    font-weight: 600;
    opacity: 0;
    pointer-events: none;
    transition: opacity 0.2s ease, transform 0.2s ease;
}
#call-toast.show {
    opacity: 1;
    transform: translateX(-50%) translateY(0);
}
.control-btn.active-mute,
.video-control-btn.active-mute { background-color: #ea0038; }
.control-btn:disabled,
.video-control-btn:disabled { opacity: 0.45; pointer-events: none; }

/* Bouton Audio actif (speaker / bluetooth) \u2014 style WhatsApp */
.control-btn.audio-active {
    background-color: #ffffff !important;
    color: #111b21 !important;
}
.control-btn.audio-active i {
    color: #111b21 !important;
}

/* Menu routes audio \u2014 style WhatsApp */
.audio-route-menu {
    display: none;
    position: absolute;
    bottom: 100px;
    left: 16px;
    min-width: 200px;
    background: #1f2c34;
    border-radius: 16px;
    padding: 6px;
    z-index: 50;
    box-shadow: 0 8px 24px rgba(0,0,0,0.45);
}
.audio-route-menu.open { display: block; }
.audio-route-item {
    display: flex;
    align-items: center;
    gap: 14px;
    padding: 12px 14px;
    color: #fff;
    border-radius: 12px;
    font-size: 15px;
    cursor: pointer;
    transition: background 0.15s;
}
.audio-route-item:active { background: rgba(255,255,255,0.08); }
.audio-route-item i:first-child {
    width: 22px;
    text-align: center;
    font-size: 18px;
    color: #e9edef;
}
.audio-route-item .route-check {
    margin-left: auto;
    color: #00a884;
    font-size: 14px;
}
/* PAS de fond vert sur l'item actif \u2014 uniquement la coche (comme WhatsApp) */
.audio-route-item.active { background: transparent; }

/* =========================================================
   APPEL DE GROUPE \u2014 STYLES (interface-4)
   Pr\u00E9fixe "group-" : aucun risque de conflit avec le 1-\u00E0-1.
   R\u00E9utilise .video-control-btn / .video-control-wrapper existants.
========================================================= */

/* ----- \u00C9cran plein format (m\u00EAme niveau que l'appel vid\u00E9o) ----- */
.group-call-view {
    background: #0b141a;
    padding: 0;
    z-index: 2000;
}

.group-call-container {
    position: relative;
    width: 100%;
    height: 100%;
    max-width: 900px;
    display: flex;
    flex-direction: column;
    background: #0b141a;
    overflow: hidden;
}

/* ----- Zone 1 : en-t\u00EAte ----- */
.group-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 14px 16px 8px;
    color: #fff;
}
.group-title { font-size: 18px; font-weight: 600; }
.group-header-sub { margin-top: 2px; font-size: 13px; color: #aebbc2; }
.group-dot { margin: 0 4px; }
.group-header-btn {
    width: 42px; height: 42px;
    border: none; border-radius: 50%;
    background: #1f2c34; color: #fff;
    font-size: 17px; cursor: pointer;
}
.group-header-btn:active { transform: scale(.92); }

/* ----- Zone 2 : grille adaptative selon le nombre de tuiles -----
   1 = plein \u00E9cran | 2 = 2 lignes | 3-4 = 2x2 | 5-6 = 2 colonnes x 3 lignes */
.group-grid {
    flex: 1;
    min-height: 0;
    display: grid;
    gap: 6px;
    padding: 6px;
    grid-template-columns: 1fr;
    grid-auto-rows: 1fr;
}
.group-grid.count-2 { grid-template-rows: 1fr 1fr; }
.group-grid.count-3,
.group-grid.count-4 { grid-template-columns: 1fr 1fr; grid-template-rows: 1fr 1fr; }
.group-grid.count-5,
.group-grid.count-6 { grid-template-columns: 1fr 1fr; grid-template-rows: 1fr 1fr 1fr; }
/* Tuile impaire en derni\u00E8re position : occupe toute la largeur */
.group-grid.count-3 .group-tile:last-child,
.group-grid.count-5 .group-tile:last-child { grid-column: span 2; }

/* ----- Mode partage d'\u00E9cran (style WhatsApp) -----
   Le premier participant (celui qui partage) prend le grand cadre en haut (80%)
   Les autres participants s'affichent en petits carreaux en bas (20%) */
.group-grid.screen-share-mode {
    /* Ligne 1 = tout l'espace restant ; ligne 2 = bande de vignettes \u00E0 hauteur fixe
       (les pourcentages ne se r\u00E9solvaient pas : la tuile restait petite et le reste noir) */
    grid-template-rows: minmax(0, 1fr) clamp(96px, 17vh, 150px) !important;
    grid-auto-rows: clamp(96px, 17vh, 150px) !important;
    grid-template-columns: 1fr !important;
    display: grid !important;
}
/* Le partage d'\u00E9cran occupe TOUTE la largeur de la premi\u00E8re ligne (toutes les colonnes) */
.group-grid.screen-share-mode .group-tile:first-child {
    grid-row: 1 !important;
    grid-column: 1 / -1 !important;
    width: 100%;
    height: 100%;
}
/* Les autres participants partagent la deuxi\u00E8me ligne */
.group-grid.screen-share-mode .group-tile:not(:first-child) {
    grid-row: 2 !important;
}
/* Reset des r\u00E8gles de span pour le mode partage d'\u00E9cran */
.group-grid.screen-share-mode .group-tile:last-child {
    grid-column: auto !important;
}
/* Layout horizontal des participants en bas selon le nombre */
.group-grid.screen-share-mode.count-2 { grid-template-columns: 1fr !important; }
.group-grid.screen-share-mode.count-3 { grid-template-columns: 1fr 1fr !important; }
.group-grid.screen-share-mode.count-4 { grid-template-columns: 1fr 1fr 1fr !important; }
.group-grid.screen-share-mode.count-5 { grid-template-columns: 1fr 1fr 1fr 1fr !important; }
.group-grid.screen-share-mode.count-6 { grid-template-columns: 1fr 1fr 1fr 1fr 1fr !important; }

/* ----- Tuile d'un participant ----- */
.group-tile {
    position: relative;
    min-height: 0;
    overflow: hidden;
    border-radius: 14px;
    background: #1f2c34;
    border: 3px solid transparent;
    transition: border-color .2s, opacity .3s;
}
.group-video {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: none;
    background: #000;
}
.group-tile.has-video .group-video { display: block; }
.group-tile.is-self .group-video { transform: scaleX(-1); } /* effet miroir pour soi */

/* Avatar (initiale) quand il n'y a pas de vid\u00E9o */
.group-avatar {
    position: absolute;
    inset: 0;
    display: flex;
    align-items: center;
    justify-content: center;
}
.group-avatar::before {
    content: "";
    position: absolute;
    width: 84px; height: 84px;
    border-radius: 50%;
    background: #374248;
}
.group-initial {
    position: relative;
    font-size: 36px;
    font-weight: 600;
    color: #d8e0e4;
}
.group-tile.has-video .group-avatar { display: none; }

/* Texte en bas \u00E0 gauche : nom + statut */
.group-tile-info {
    position: absolute;
    left: 8px; bottom: 8px; right: 8px;
    display: flex;
    flex-direction: column;
    gap: 2px;
    color: #fff;
    text-shadow: 0 1px 3px rgba(0,0,0,.7);
}
.group-tile-name { font-size: 13px; font-weight: 600; }
.group-tile-status { font-size: 11px; color: #d0d8dc; }

/* Pastille "micro coup\u00E9" en haut \u00E0 droite */
.group-badge-mute {
    position: absolute;
    top: 8px; right: 8px;
    width: 26px; height: 26px;
    border-radius: 50%;
    background: rgba(17, 27, 33, 0.85);
    color: #fff;
    font-size: 12px;
    display: none;
    align-items: center;
    justify-content: center;
}
.group-tile.is-muted .group-badge-mute { display: flex; }

/* \u00C9tats d'un participant */
.group-tile.is-ringing { opacity: .75; }
.group-tile.is-ringing .group-avatar::before { animation: groupPulse 1.4s ease-in-out infinite; }
.group-tile.is-speaking { border-color: #00a884; } /* orateur actif */
.group-tile.is-screen-sharing { border-color: #25d366; } /* partage d'\u00E9cran actif */

@keyframes groupPulse {
    0%, 100% { transform: scale(1); }
    50% { transform: scale(1.12); }
}

/* ----- Zone 3 : barre de contr\u00F4les ----- */
.group-controls {
    display: flex;
    justify-content: center;
    align-items: flex-start;
    gap: 8px;
    padding: 10px 8px 22px;
}
/* Les boutons cam\u00E9ra sont maintenant toujours visibles (peut activer cam\u00E9ra m\u00EAme en appel audio) */

/* ----- Zone 4 : feuille d'ajout de participants ----- */
.group-sheet-overlay {
    position: fixed;
    inset: 0;
    display: none;
    align-items: flex-end;
    background: rgba(0, 0, 0, 0.55);
    z-index: 3000; /* au-dessus des \u00E9crans d'appel (999 / 2000) */
}
.group-sheet-overlay.show { display: flex; }
.group-sheet {
    width: 100%;
    padding: 18px 16px 24px;
    border-radius: 18px 18px 0 0;
    background: #1f2c34;
    color: #fff;
}
.group-sheet-title { font-size: 16px; font-weight: 600; margin-bottom: 12px; }
.group-sheet-row { display: flex; gap: 8px; }
.group-sheet-row input {
    flex: 1;
    min-width: 0;
    padding: 12px;
    border: none;
    border-radius: 10px;
    background: #2a3942;
    color: #fff;
    font-size: 15px;
}
.group-sheet-plus {
    width: 46px;
    border: none;
    border-radius: 10px;
    background: #00a884;
    color: #fff;
    font-size: 16px;
}
.group-chips { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 10px; }
.group-chip {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 6px 10px;
    border-radius: 999px;
    background: #2a3942;
    font-size: 13px;
}
.group-chip button { border: none; background: none; color: #aebbc2; font-size: 14px; }
.group-sheet-hint { min-height: 18px; margin-top: 8px; font-size: 12px; color: #f2b84b; }
.group-sheet-actions { display: flex; gap: 10px; margin-top: 8px; }
.group-sheet-cancel,
.group-sheet-confirm {
    flex: 1;
    padding: 12px;
    border: none;
    border-radius: 10px;
    font-size: 15px;
    font-weight: 600;
}
.group-sheet-cancel { background: #2a3942; color: #fff; }
.group-sheet-confirm { background: #00a884; color: #fff; }

/* Bouton Like flottant sur l'\u00E9cran (style TikTok) */
.group-float-like {
  position: absolute;
  bottom: 120px;
  right: 20px;
  width: 60px;
  height: 60px;
  border: none;
  border-radius: 50%;
  background: rgba(255, 255, 255, 0.15);
  backdrop-filter: blur(10px);
  color: #fff;
  font-size: 24px;
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  transition: transform 0.2s, background 0.2s;
  z-index: 50;
}
.group-float-like:active {
  transform: scale(0.9);
}
.group-float-like.liked {
  background: #ea0038;
}
`;
  }

  static get HTML() {
    return `<div class="container" id="call-manager-root">
  <audio id="remoteAudio" autoplay playsinline webkit-playsinline></audio>
  <audio id="remote-audio" autoplay playsinline webkit-playsinline></audio>
  <div id="call-toast"></div>

  <button id="log-toggle-btn" type="button" onclick="toggleScreenLog()" aria-label="Logs">\uD83D\uDC1E</button>
  <div id="log-debug-box"></div>

  <div id="interface-1" class="view-container">
    <div class="app-container">
      <div class="header">
        <button class="icon-btn-top" type="button" onclick="closeInterface()" aria-label="Retour">
          <i class="fa-solid fa-arrow-left"></i>
        </button>
        <div class="contact-info">
          <span class="contact-name js-contact-name">GHOMSI</span>
          <div class="status-bar">Hors ligne</div>
          <div class="remote-status-badge js-remote-mute-badge">
            <i class="fa-solid fa-microphone-slash"></i> Micro coup\u00E9
          </div>
        </div>
        <button class="icon-btn-top" type="button" onclick="openGroupAddSheet()" aria-label="Ajouter un participant">
          <i class="fa-solid fa-user-plus"></i>
        </button>
      </div>
      <div class="center" id="timer">00:00:00</div>
      <div class="center-avatar">
        <div class="avatar-container">
          <span class="js-contact-initial" style="font-size: 80px; color: #8696a0; font-weight: 600">G</span>
        </div>
      </div>
      <div class="control-panel">
        <div class="btn-wrapper">
          <button class="control-btn" type="button" id="btn-audio-route" onclick="toggleAudioRouteMenu()">
            <i class="fa-brands fa-bluetooth-b" id="audio-route-icon"></i>
          </button>
          <span class="btn-label">Audio</span>
        </div>
        <div class="btn-wrapper">
          <button class="control-btn" type="button" onclick="upgradeToVideo()">
            <i class="fa-solid fa-video"></i>
          </button>
          <span class="btn-label">Vid\u00E9o</span>
        </div>
        <div class="btn-wrapper">
          <button class="control-btn js-mic-btn" type="button" onclick="toggleMicrophone()" aria-label="Micro">
            <i class="fa-solid fa-microphone js-mic-icon"></i>
          </button>
          <span class="btn-label js-mic-label">D\u00E9sactiver le micro</span>
        </div>
        <div class="btn-wrapper">
          <button class="control-btn" type="button" id="btn-screen-share-audio" onclick="toggleScreenShare()">
            <i class="fa-solid fa-desktop" id="screen-share-icon-audio"></i>
          </button>
          <span class="btn-label" id="screen-share-label-audio">\u00C9cran</span>
        </div>
        <div class="btn-wrapper">
          <button class="control-btn" type="button">
            <i class="fa-solid fa-ellipsis"></i>
          </button>
          <span class="btn-label">Plus</span>
        </div>
        <div class="btn-wrapper">
          <button class="control-btn" type="button">
            <i class="fa-solid fa-arrow-up-from-bracket"></i>
          </button>
          <span class="btn-label">Partager</span>
        </div>
        <div class="btn-wrapper">
          <button class="control-btn hangup" type="button" onclick="hangUp()">
            <i class="fa-solid fa-phone-slash"></i>
          </button>
          <span class="btn-label">Terminer</span>
        </div>
      </div>
      <div id="audio-route-menu" class="audio-route-menu"></div>
    </div>
  </div>

  <div id="interface-2" class="view-container">
    <div class="app-container">
      <div class="header" style="justify-content: center">
        <div class="contact-info">
          <span class="contact-name js-contact-name">GHOMSI</span>
          <div class="status-bar">Hors ligne</div>
        </div>
      </div>
      <div class="center-avatar">
        <div class="avatar-container">
          <span class="js-contact-initial" style="font-size: 80px; color: #8696a0; font-weight: 600">G</span>
        </div>
      </div>
      <div class="incoming-actions">
        <div class="incoming-btn-wrapper">
          <button class="incoming-btn refuse" type="button" onclick="rejectCall()">
            <i class="fa-solid fa-phone-slash"></i>
          </button>
          <span class="incoming-label">Refuser</span>
        </div>
        <div class="incoming-btn-wrapper">
          <div class="swipe-arrows">
            <i class="fa-solid fa-chevron-up"></i>
            <i class="fa-solid fa-chevron-up"></i>
            <i class="fa-solid fa-chevron-up"></i>
          </div>
          <button class="incoming-btn accept" type="button" id="swipeAcceptBtn">
            <i class="fa-solid fa-phone"></i>
          </button>
          <span class="incoming-label">Balayer vers le haut pour accepter</span>
        </div>
        <div class="incoming-btn-wrapper">
          <button class="incoming-btn message" type="button">
            <i class="fa-solid fa-message"></i>
          </button>
          <span class="incoming-label">Message</span>
        </div>
      </div>
    </div>
  </div>

  <div id="interface-3" class="view-container video-call-view">
    <div class="video-call-container">
      <video id="remote-video" class="remote-video" autoplay playsinline webkit-playsinline muted disablePictureInPicture disableRemotePlayback controlsList="nofullscreen nodownload noremoteplayback noplaybackrate"></video>
      <div class="remote-video-placeholder">
        <div class="video-avatar">
          <span class="js-contact-initial">G</span>
        </div>
        <div class="video-contact-name js-contact-name">GHOMSI</div>
        <div class="video-call-status status-bar">Appel vid\u00E9o...</div>
      </div>
      <div class="video-click-overlay"></div>
      <!-- Partage d'\u00E9cran : bandeau c\u00F4t\u00E9 r\u00E9cepteur (mode plein \u00E9cran/ajust\u00E9) et c\u00F4t\u00E9 \u00E9metteur -->
      <div id="remote-share-banner" class="share-banner left">
        <i class="fa-solid fa-desktop"></i>
        <span class="share-banner-text js-remote-share-text">Partage d'\u00E9cran</span>
        <button class="share-banner-btn ghost" type="button" onclick="toggleShareFit()" aria-label="Agrandir / ajuster l'\u00E9cran partag\u00E9">
          <i class="fa-solid fa-expand" id="share-fit-icon"></i>
        </button>
      </div>
      <div id="local-share-banner" class="share-banner">
        <i class="fa-solid fa-desktop"></i>
        <span class="share-banner-text">Vous partagez votre \u00E9cran</span>
        <button class="share-banner-btn" type="button" onclick="toggleScreenShare()">Arr\u00EAter</button>
      </div>
      <div class="video-header">
        <div class="video-header-info">
          <div class="video-header-name js-contact-name">GHOMSI</div>
          <div class="video-header-status status-bar">Connexion...</div>
          <div class="remote-status-row">
            <span class="remote-status-badge js-remote-mute-badge"><i class="fa-solid fa-microphone-slash"></i> Micro coup\u00E9</span>
            <span class="remote-status-badge js-remote-camera-badge"><i class="fa-solid fa-video-slash"></i> Cam\u00E9ra coup\u00E9e</span>
          </div>
        </div>
        <!-- Ajouter un participant : transforme l'appel 1-\u00E0-1 en appel de groupe -->
        <button class="video-header-btn" type="button" style="margin-left:auto" onclick="openGroupAddSheet()" aria-label="Ajouter un participant">
          <i class="fa-solid fa-user-plus"></i>
        </button>
      </div>
      <div class="video-call-info">
        <span id="timer-video">00:00:00</span>
      </div>
      <div class="local-video-wrapper">
        <video id="local-video" class="local-video" autoplay playsinline webkit-playsinline muted disablePictureInPicture disableRemotePlayback controlsList="nofullscreen nodownload noremoteplayback noplaybackrate"></video>
        <div id="local-video-placeholder" class="local-video-placeholder">
          <i class="fa-solid fa-video-slash"></i>
        </div>
      </div>
      <!-- Boutons Accepter/Refuser pour \u00E9tat incoming -->
      <div class="video-incoming-actions">
        <button class="video-incoming-btn refuse" type="button" onclick="rejectCall()">
          <i class="fa-solid fa-phone-slash"></i>
        </button>
        <button class="video-incoming-btn accept" type="button" onclick="acceptCall()">
          <i class="fa-solid fa-phone"></i>
        </button>
      </div>
      <!-- Bouton toggle cam\u00E9ra pour \u00E9tat incoming -->
      <div class="video-incoming-camera-toggle">
        <button id="btn-incoming-camera-toggle" type="button" onclick="toggleIncomingCamera()">
          <i class="fa-solid fa-video" id="incoming-camera-icon"></i>
          <span id="incoming-camera-text">D\u00E9sactiver votre vid\u00E9o</span>
        </button>
      </div>
      <div class="video-control-panel">
        <div class="video-control-wrapper">
          <button class="video-control-btn" type="button" id="btn-toggle-camera" onclick="toggleCamera()">
            <i class="fa-solid fa-video" id="camera-icon"></i>
          </button>
          <span>Cam\u00E9ra</span>
        </div>
        <div class="video-control-wrapper">
          <button class="video-control-btn" type="button" id="btn-switch-camera" onclick="switchCamera()" aria-label="Changer de cam\u00E9ra">
            <i class="fa-solid fa-camera-rotate"></i>
          </button>
          <span>Retourner</span>
        </div>
        <div class="video-control-wrapper">
          <button class="video-control-btn" type="button" id="btn-toggle-speaker" onclick="toggleSpeaker()">
            <i class="fa-solid fa-volume-high" id="speaker-icon"></i>
          </button>
          <span>Haut-parleur</span>
        </div>
        <div class="video-control-wrapper">
          <button class="video-control-btn js-mic-btn" type="button" id="btn-toggle-mic" onclick="toggleMicrophone()" aria-label="Micro">
            <i class="fa-solid fa-microphone js-mic-icon"></i>
          </button>
          <span class="js-mic-label" data-label-on="Micro" data-label-muted="Muet">Micro</span>
        </div>
        <div class="video-control-wrapper">
          <button class="video-control-btn btn-like" type="button" id="btn-like" onclick="sendVideoLike()" aria-label="Like">
            <i class="fa-solid fa-heart"></i>
          </button>
          <span>Like</span>
        </div>
        <div class="video-control-wrapper">
          <button class="video-control-btn" type="button" id="btn-screen-share" onclick="toggleScreenShare()">
            <i class="fa-solid fa-desktop" id="screen-share-icon"></i>
          </button>
          <span id="screen-share-label">\u00C9cran</span>
        </div>
        <div class="video-control-wrapper">
          <button class="video-control-btn" type="button" id="btn-objets-3d" onclick="ouvrirObjets3D()" aria-label="Objets 3D">
            <i class="fa-solid fa-hat-wizard" id="objets-3d-icon"></i>
          </button>
          <span>Objets</span>
        </div>
        <div class="video-control-wrapper">
          <button class="video-control-btn video-hangup" type="button" onclick="hangUp(true)">
            <i class="fa-solid fa-phone-slash"></i>
          </button>
          <span>Terminer</span>
        </div>
      </div>
    </div>
  </div>

  <!-- =========================================================
       APPEL DE GROUPE \u2014 \u00C9CRAN PRINCIPAL (interface-4)
       Style WhatsApp : en-t\u00EAte, grille de tuiles, barre de contr\u00F4les.
       - La grille #group-grid est remplie par renderGroupGrid() (JS).
       - data-video="true|false" sert \u00E0 masquer les boutons cam\u00E9ra
         (classe .group-only-video) quand l'appel est audio seulement.
       - Les ids/classes sont pr\u00E9fix\u00E9s "group-" pour ne JAMAIS entrer en
         conflit avec les \u00E9crans 1-\u00E0-1 (interface-1/2/3).
       ========================================================= -->
  <div id="interface-4" class="view-container group-call-view" data-video="false">
    <div class="group-call-container">

      <!-- ===== ZONE 1 : EN-T\u00CATE (titre, statut, chrono, bouton Ajouter) ===== -->
      <div class="group-header">
        <div class="group-header-info">
          <div id="group-title" class="group-title">Appel de groupe</div>
          <div class="group-header-sub">
            <span id="group-status" class="group-status">Connexion...</span>
            <span class="group-dot">\u00B7</span>
            <span id="timer-group">00:00:00</span>
          </div>
        </div>
        <!-- Ouvre la feuille "Ajouter des participants" -->
        <button class="group-header-btn" type="button" onclick="openGroupAddSheet()" aria-label="Ajouter un participant">
          <i class="fa-solid fa-user-plus"></i>
        </button>
        <button class="group-header-btn group-only-video" type="button" onclick="ouvrirObjets3D()" aria-label="Objets 3D">
          <i class="fa-solid fa-hat-wizard"></i>
        </button>
      </div>

      <!-- Bandeau de partage d'\u00E9cran (rempli par applyScreenShareUI) -->
      <div id="group-share-banner" class="group-share-banner">
        <i class="fa-solid fa-desktop"></i>
        <span id="group-share-text">Partage d'\u00E9cran</span>
        <button id="group-share-stop" class="share-banner-btn" type="button" onclick="toggleScreenShare()" style="display:none">Arr\u00EAter</button>
      </div>

      <!-- ===== ZONE 2 : GRILLE DES PARTICIPANTS (tuiles cr\u00E9\u00E9es en JS) ===== -->
      <div id="group-grid" class="group-grid count-1"></div>

      <!-- Conteneur invisible : un <audio> par participant distant (le son
           passe par ces \u00E9l\u00E9ments, les <video> des tuiles restent muets) -->
      <div id="group-audio-container" style="display:none"></div>

      <!-- ===== ZONE 3 : BARRE DE CONTR\u00D4LES ===== -->
      <div class="group-controls">
        <div class="video-control-wrapper">
          <button class="video-control-btn js-group-speaker-btn" type="button" onclick="toggleGroupSpeaker()" aria-label="Haut-parleur">
            <i class="fa-solid fa-volume-high js-group-speaker-icon"></i>
          </button>
          <span>Haut-parleur</span>
        </div>
        <div class="video-control-wrapper">
          <button class="video-control-btn js-group-cam-btn" type="button" onclick="toggleGroupCamera()" aria-label="Cam\u00E9ra">
            <i class="fa-solid fa-video js-group-cam-icon"></i>
          </button>
          <span>Cam\u00E9ra</span>
        </div>
        <div class="video-control-wrapper">
          <button class="video-control-btn" type="button" onclick="switchGroupCamera()" aria-label="Changer de cam\u00E9ra">
            <i class="fa-solid fa-camera-rotate"></i>
          </button>
          <span>Retourner</span>
        </div>
        <div class="video-control-wrapper">
          <button class="video-control-btn js-group-screen-btn" id="btn-screen-share-group" type="button" onclick="toggleScreenShare()" aria-label="Partager l'\u00E9cran">
            <i class="fa-solid fa-desktop"></i>
          </button>
          <span>\u00C9cran</span>
        </div>
        <div class="video-control-wrapper">
          <button class="video-control-btn js-group-mic-btn" type="button" onclick="toggleGroupMic()" aria-label="Micro">
            <i class="fa-solid fa-microphone js-group-mic-icon"></i>
          </button>
          <span>Micro</span>
        </div>
        <div class="video-control-wrapper">
          <button class="video-control-btn video-hangup" type="button" onclick="leaveGroupCall()" aria-label="Quitter l'appel">
            <i class="fa-solid fa-phone-slash"></i>
          </button>
          <span>Quitter</span>
        </div>
      </div>

      <!-- Bouton Like flottant sur l'\u00E9cran (style TikTok) -->
      <button class="group-float-like" type="button" id="btn-group-like" onclick="sendGroupLike()" aria-label="Like">
        <i class="fa-solid fa-heart"></i>
      </button>
      </div>

    </div>
  </div>

  <!-- ===== ZONE 4 : FEUILLE "AJOUTER DES PARTICIPANTS" =====
       (n'est PAS un .view-container : showInterface() ne la masque pas) -->
  <div id="group-add-sheet" class="group-sheet-overlay" onclick="if (event.target === this) closeGroupAddSheet()">
    <div class="group-sheet">
      <div class="group-sheet-title">Ajouter des participants</div>
      <div class="group-sheet-row">
        <input id="group-add-input" type="text" placeholder="ID du contact (ex: ID-482910)" autocomplete="off" autocapitalize="off" autocorrect="off" />
        <button class="group-sheet-plus" type="button" onclick="addGroupInviteeFromInput()" aria-label="Ajouter \u00E0 la liste">
          <i class="fa-solid fa-plus"></i>
        </button>
      </div>
      <div id="group-chips" class="group-chips"></div>
      <div id="group-sheet-hint" class="group-sheet-hint"></div>
      <div class="group-sheet-actions">
        <button class="group-sheet-cancel" type="button" onclick="closeGroupAddSheet()">Annuler</button>
        <button class="group-sheet-confirm" type="button" onclick="confirmGroupAdd()">Appeler</button>
      </div>
    </div>
  </div>
</div>`;
  }

  constructor() {
    this.myId = null;
    this.authToken = null; // Token d'authentification pour register-user
    this.reservedBoutiqueIds = new Set(["BOUTIQUE-SOLEIL"]);
    fetch(`${CallManager.HTTP_SERVER_URL}/api/boutiques`, { cache: "no-store" })
      .then((response) => response.ok ? response.json() : {})
      .then((boutiques) => {
        // Le catalogue peut etre un tableau (boutiques.json) ou un objet indexe par id
        const catalog = Array.isArray(boutiques) ? boutiques : Object.values(boutiques);
        catalog.forEach((boutique) => {
          if (boutique?.id) this.reservedBoutiqueIds.add(String(boutique.id).trim().toUpperCase());
        });
      })
      .catch((error) => console.warn("Chargement des boutiques réservées impossible:", error));
    this.targetUserId = null;
    // R\u00E9f\u00E9rence de connexion cordova-plugin-advanced-websocket (remplace
    // l'ancien objet natif WebSocket de cordova-plugin-websocket). Le plugin
    // n'exposant pas de .readyState, on le suit nous-m\u00EAmes dans wsReadyState
    // en r\u00E9utilisant les constantes standard WebSocket.OPEN/CONNECTING/CLOSED
    // (toujours disponibles nativement dans la WebView, ind\u00E9pendamment du plugin).
    this.wsId = null;
    this.ws = null; // WebSocket natif pour le navigateur (fallback)
    this.wsReadyState = WebSocket.CLOSED;
    this.reconnectTimer = null;
    this._wsConnectWatchdog = null; // Garde-fou connexion bloqu\u00E9e en CONNECTING
    this._networkListenersInstalled = false; // \u00C9couteurs online/offline pos\u00E9s ?
    this._lastNetworkDiag = 0; // Horodatage du dernier diagnostic r\u00E9seau
    this.heartbeatTimer = null;
    this.manuallyClosed = false;
    this.deviceToken = null;
    this.voipToken = null;
    this.push = null;
    this.peerConnection = null;
    this.localStream = null;
    this.nativeCallMediaActive = false;
    this.nativeCallAudioOnly = false;
    this.nativeCallMediaStarting = null;
    this.nativeCallMediaGeneration = 0;
    this.nativeCallPreviewActive = false;
    this.nativeCallPreviewStarting = null;
    this.objet3DActif = null;
    this.pendingCandidates = [];
    this.pendingOffer = null;
    this.currentCallId = null;
    this.currentNotId = null;
    this.autoAcceptOnOffer = false;
    this.activeRTC = null;
    this.isMuted = false;
    this.remoteMicMuted = false;
    this.remoteCameraOff = false;
    this.isRestartingIce = false;
    this.timerInterval = null;
    this.vibrationTimer = null;
    this.isVibrating = false;
    this.isVideoCall = false;
    this.isCameraOff = false;
    this.isFrontCamera = true;
    this.isSwitchingCamera = false;
    this.isSpeakerOn = false; // Par d\u00E9faut: \u00E9couteur (comme WhatsApp)
    this.isRenegotiating = false;
    this.appReady = false;
    this.pendingNativeCall = null;
    this.callToastTimer = null;
    this.currentAudioRoute = "earpiece";
    this.isScreenSharing = false;
    this.screenStream = null;
    this._cameraTrackBackup = null;
      // Swap PiP : sources stables (\u00E9vite m\u00E9lange cam\u00E9ra locale / remote)
    this.remoteStreamRef = null;   // MediaStream distant re\u00E7u via ontrack
    this.videosSwapped = false;    // true si PiP a \u00E9chang\u00E9 local/remote
    this.wasSwappedBeforeShare = false; // swap m\u00E9moris\u00E9 pendant screen share
    this._groupScreenTrack = null;
    this._groupScreenBackups = new Map();
    this._pendingCameraRestore = false; // cam\u00E9ra \u00E0 remettre au prochain \u00AB resume \u00BB
    this.remoteScreenSharing = false; // l'interlocuteur (1-\u00E0-1) partage son \u00E9cran
    this.shareFillMode = false;       // r\u00E9cepteur : false = \u00E9cran entier (contain), true = remplir (cover)

    this.mountUI();
    this.interfaceReceiver = document.getElementById("interface-2");
    this.interfaceSender = document.getElementById("interface-1");
    this.interfaceVideo = document.getElementById("interface-3");

    document.addEventListener("deviceready", this.onDeviceReady, false);

    // \u00C9couter les deep links (Android & iOS)
    document.addEventListener("deviceready", () => {
      this.setupDeepLinkListeners();
    }, false);

    // \u00C9cran noir au retour au premier plan (\u00E9cran verrouill\u00E9/d\u00E9verrouill\u00E9 pendant un appel) :
    // le WebView Android peut garder une frame vid\u00E9o fig\u00E9e (surface mat\u00E9rielle) tant qu'aucun
    // repaint n'est forc\u00E9 apr\u00E8s une pause. On force ce repaint + on relance la lecture des
    // <video> d\u00E8s la reprise de l'app.
    document.addEventListener("resume", this.onAppResume, false);

    // iOS : initialisation sp\u00E9cifique (iosrtc)
    document.addEventListener(
      "deviceready",
      () => {
        // iOS: Configuration iosrtc
        if (this.isIOS() && cordova.plugins && cordova.plugins.iosrtc) {
          cordova.plugins.iosrtc.registerGlobals();
          console.log("\u2705 [iOS] iosrtc activ\u00E9 - WebRTC natif iOS");
        } else if (this.isIOS()) {
          console.error("\u274C [iOS] iosrtc non disponible");
        }
      },
      false,
    );

    // Active le glisser-d\u00E9poser de la mini-vid\u00E9o locale (appel vid\u00E9o)
    this.setupDraggableVideo();
  }

  /* =========================================================
     HTML + CSS : mont\u00E9s par la classe
  ========================================================= */

  mountUI = () => {
    this.ensureFontAwesome();
    this.injectStyles();
    this.injectMarkup();
    this.bindIncomingSwipe();
  };

  ensureFontAwesome = () => {
    if (document.getElementById("call-manager-fa")) return;
    const link = document.createElement("link");
    link.id = "call-manager-fa";
    link.rel = "stylesheet";
    link.href = "https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.4.0/css/all.min.css";
    document.head.appendChild(link);
  };

  injectStyles = () => {
    if (document.getElementById("call-manager-styles")) return;
    const style = document.createElement("style");
    style.id = "call-manager-styles";
    style.textContent = CallManager.CSS;
    document.head.appendChild(style);
  };

  injectMarkup = () => {
    if (document.getElementById("call-manager-root") || document.getElementById("interface-2")) {
      if (!document.getElementById("call-toast")) {
        const toast = document.createElement("div");
        toast.id = "call-toast";
        document.body.appendChild(toast);
      }
      // S'assurer que interface-3 existe m\u00EAme si le HTML complet n'est pas r\u00E9inject\u00E9
      if (!document.getElementById("interface-3")) {
        console.log("\u26A0\uFE0F interface-3 manquant, r\u00E9injection partielle...");
        const host = document.createElement("div");
        host.innerHTML = CallManager.HTML;
        const interface3 = host.querySelector("#interface-3");
        if (interface3) {
          document.body.appendChild(interface3);
        }
      }
      this.injectLogPanel();
      return;
    }
    const host = document.createElement("div");
    host.innerHTML = CallManager.HTML;
    document.body.appendChild(host.firstElementChild);
    this.injectLogPanel();
  };

  // Ajoute le bouton \uD83D\uDC1E + le panneau de logs ind\u00E9pendamment du reste du
  // markup (utile si l'HTML de la page est statique et que injectMarkup
  // s'arr\u00EAte plus haut avant d'ins\u00E9rer CallManager.HTML).
  injectLogPanel = () => {
    if (!document.getElementById("log-toggle-btn")) {
      const btn = document.createElement("button");
      btn.id = "log-toggle-btn";
      btn.type = "button";
      btn.setAttribute("aria-label", "Logs");
      btn.textContent = "\uD83D\uDC1E";
      btn.onclick = () => this.toggleScreenLog();
      document.body.appendChild(btn);
    }
    if (!document.getElementById("log-debug-box")) {
      const box = document.createElement("div");
      box.id = "log-debug-box";
      document.body.appendChild(box);
    }
    this.setupConsoleCapture();
  };

  setContactName = (name) => {
    const label = name || "GHOMSI";
    document.querySelectorAll(".js-contact-name").forEach((el) => {
      el.textContent = label;
    });
    const initial = label.trim().charAt(0).toUpperCase() || "J";
    document.querySelectorAll(".js-contact-initial").forEach((el) => {
      el.textContent = initial;
    });
  };

  bindIncomingSwipe = () => {
    const acceptBtn = document.getElementById("swipeAcceptBtn");
    if (!acceptBtn || acceptBtn.dataset.swipeBound === "1") return;
    acceptBtn.dataset.swipeBound = "1";

    // Animation visuelle uniquement (swipe) \u2014 une seule porte d'entr\u00E9e r\u00E9elle :
    // le click. Sur WebView Android, un touchend synth\u00E9tise souvent un click
    // juste apr\u00E8s ; si endDrag appelait aussi acceptCall(), on d\u00E9crochait 2x
    // \u2192 2e answer-call \u2192 setRemoteDescription \u00E9choue c\u00F4t\u00E9 appelant \u2192 hangUp.
    let startY = 0;
    let currentY = 0;
    let isDragging = false;
    const threshold = -80;

    const startDrag = (y) => {
      isDragging = true;
      startY = y;
      acceptBtn.style.transition = "none";
    };
    const moveDrag = (y) => {
      if (!isDragging) return;
      currentY = y - startY;
      if (currentY > 10) currentY = 10;
      if (currentY < -150) currentY = -150;
      acceptBtn.style.transform = "translateY(" + currentY + "px)";
    };
    const endDrag = () => {
      if (!isDragging) return;
      isDragging = false;
      acceptBtn.style.transition = "transform 0.3s ease";
      acceptBtn.style.transform = "translateY(0px)";
      // Si le seuil est atteint, on d\u00E9clenche un click programmatique unique
      // (\u00E9vite le double acceptCall swipe + click synth\u00E9tique).
      if (currentY <= threshold) {
        acceptBtn.click();
      }
      currentY = 0;
    };

    acceptBtn.addEventListener("touchstart", (e) => startDrag(e.touches[0].clientY), { passive: true });
    window.addEventListener("touchmove", (e) => { if (isDragging) moveDrag(e.touches[0].clientY); }, { passive: true });
    window.addEventListener("touchend", endDrag);
    // Pas de listeners mouse : inutiles sur mobile et source de doublons.

    acceptBtn.addEventListener("click", (e) => {
      e.preventDefault();
      this.acceptCall();
    });
  };


  getPlatform = () => {
    if (!window.cordova) return "web";
    return cordova.platformId || "web";
  };

  isIOS = () => {
    return this.getPlatform() === "ios";
  };

  isAndroid = () => {
    return this.getPlatform() === "android";
  };

  /* =========================================================
   INITIALISATION ET AUTORISATIONS
========================================================= */

  onDeviceReady = async () => {
    console.log("\uD83D\uDE80 Initialisation de l'application WebRTC...");
    console.log("\uD83D\uDCF1 Plateforme d\u00E9tect\u00E9e:", this.getPlatform());
    console.log("\uD83D\uDD0D isIOS():", this.isIOS());
    console.log("\uD83D\uDD0D isAndroid():", this.isAndroid());

    try {
      // Permissions communes
      await this.requestMicrophonePermission();
      await this.requestCameraPermission();

      // Permissions sp\u00E9cifiques Android
      if (this.isAndroid()) {
        await this.requestBluetoothPermission();
        await this.requestNotificationPermission();
  // \u2B07\uFE0F AJOUTE CETTE LIGNE ICI

        this.startAudioRouteListening();
      }

      // Permissions sp\u00E9cifiques iOS
      if (this.isIOS()) {
        await this.ensureMediaAuthorizedIOS();
      }

      // Identifiant local + push (comme index1.js). Sur certaines builds Cordova
      // l'ID / le token peuvent \u00EAtre fournis par le native \u2014 on initialise quand m\u00EAme
      // si myId n'est pas d\u00E9j\u00E0 d\u00E9fini.
      if (!this.myId) this.initializeUserId();
      this.initPushNotifications();

      const idElement = document.getElementById("my-id-display");
      if (idElement) idElement.innerText = this.myId;

      await this.connectWebSocket();

      // Gestion des deep links pour les r\u00E9unions
      this.handleDeepLinks();

      this.appReady = true;
      if (this.pendingNativeCall) {
        const call = this.pendingNativeCall;
        this.pendingNativeCall = null;
        this.processIncomingCall(
          call.callId,
          call.from,
          call.isVideo,
          call.autoAnswer,
        );
      }
    } catch (error) {
      console.error("\u274C Erreur au d\u00E9marrage :", error);
      this.updateStatus("Erreur d'initialisation");
    }
  };

  // Appel\u00E9 \u00E0 chaque retour au premier plan (d\u00E9verrouillage de l'\u00E9cran, retour depuis une
  // autre app...). Corrige le "\u00E9cran noir au raccrochage quand l'\u00E9cran \u00E9tait \u00E9teint" : sans
  // repaint forc\u00E9, le WebView Android peut rester fig\u00E9 sur la derni\u00E8re frame vid\u00E9o (surface
  // mat\u00E9rielle) m\u00EAme apr\u00E8s que le DOM a \u00E9t\u00E9 correctement nettoy\u00E9 c\u00F4t\u00E9 JS.
  onAppResume = () => {
    console.log("\uD83D\uDD04 onAppResume() \u2014 repaint forc\u00E9 du WebView");

    // Partage arr\u00EAt\u00E9 pendant que l'app \u00E9tait en arri\u00E8re-plan (ex. bouton \u00AB Arr\u00EAter \u00BB de la notification) :
    // la cam\u00E9ra n'avait pas pu \u00EAtre rouverte, on la remet maintenant que l'app est au premier plan.
    if (this._pendingCameraRestore) {
      this._pendingCameraRestore = false;
      setTimeout(() => {
        this._restoreCameraAfterShare().then((ok) => {
          if (!ok) this._pendingCameraRestore = true;
        });
      }, 300);
    }

    // 1) Relancer la lecture des <video> encore actives (cas : appel toujours en cours)
    ["local-video", "remote-video"].forEach((id) => {
      const v = document.getElementById(id);
      if (v && v.srcObject) {
        v.play().catch((e) => console.warn("\u26A0\uFE0F re-play vid\u00E9o au resume :", e));
      }
    });

    // 2) Forcer un reflow/repaint complet (contourne la frame fig\u00E9e noire)
    requestAnimationFrame(() => {
      document.body.style.display = "none";
      // Lire une propri\u00E9t\u00E9 layout force le navigateur \u00E0 appliquer le changement
      // avant de le d\u00E9faire \u2014 sans ce "void", le double changement de style
      // pourrait \u00EAtre fusionn\u00E9/ignor\u00E9 par le moteur de rendu.
      void document.body.offsetHeight;
      document.body.style.display = "";
    });

    // 3) Le reset du hardware layer c\u00F4t\u00E9 natif (MainActivity.onResume()) se d\u00E9clenche
    // automatiquement via le cycle de vie de l'Activity Android \u2014 rien \u00E0 appeler ici.
  };

  // Gestion des deep links pour les r\u00E9unions
  handleDeepLinks = () => {
    console.log("\uD83D\uDD17 V\u00E9rification des deep links...");

    // V\u00E9rifier l'URL courante pour les deep links HTTP
    const url = new URL(window.location.href);
    const pathParts = url.pathname.split('/').filter(part => part);

    // Format: /join/ABC-123-XYZ
    if (pathParts[0] === 'join' && pathParts[1]) {
      const code = pathParts[1];
      console.log("\uD83D\uDD17 Deep link d\u00E9tect\u00E9 pour rejoindre une r\u00E9union:", code);

      // Attendre que l'app soit pr\u00EAte avant d'ouvrir l'\u00E9cran
      setTimeout(() => {
        if (window.callManager && window.callManager.showMeetingJoinView) {
          window.callManager.showMeetingJoinView(code);
        }
      }, 1000);
    }
  };

  // Configuration des \u00E9couteurs de deep links (Android & iOS)
  setupDeepLinkListeners = () => {
    console.log("\uD83D\uDD17 Configuration des \u00E9couteurs de deep links...");

    // Plugin customurlscheme pour Android & iOS
    if (window.cordova && window.cordova.plugins && window.cordova.plugins.customurlscheme) {
      console.log("\uD83D\uDD17 Plugin customurlscheme d\u00E9tect\u00E9");

      // \u00C9couter les deep links quand l'app est ouverte
      window.cordova.plugins.customurlscheme.onNewIntent(
        (url) => {
          console.log("\uD83D\uDD17 Deep link re\u00E7u (onNewIntent):", url);
          this.processDeepLink(url);
        },
        (error) => {
          console.error("\u274C Erreur onNewIntent:", error);
        }
      );

      // V\u00E9rifier si l'app a \u00E9t\u00E9 ouverte via un deep link
      window.cordova.plugins.customurlscheme.getIntent(
        (url) => {
          if (url) {
            console.log("\uD83D\uDD17 Deep link initial (getIntent):", url);
            this.processDeepLink(url);
          }
        },
        (error) => {
          console.log("\uD83D\uDD17 Pas de deep link initial:", error);
        }
      );
    }

    // Fallback: handleOpenURL (ancienne m\u00E9thode)
    if (window.handleOpenURL) {
      console.log("\uD83D\uDD17 handleOpenURL d\u00E9tect\u00E9 (fallback)");
      window.handleOpenURL = (url) => {
        console.log("\uD83D\uDD17 handleOpenURL appel\u00E9 avec:", url);
        this.processDeepLink(url);
      };
    }
  };

  // Traiter un deep link
  processDeepLink = (url) => {
    console.log("\uD83D\uDD17 Traitement du deep link:", url);

    try {
      const urlObj = new URL(url);
      const pathParts = urlObj.pathname.split('/').filter(part => part);

      // Format: callapp://join/ABC-123-XYZ ou https://app-appel.onrender.com/join/ABC-123-XYZ
      if (pathParts[0] === 'join' && pathParts[1]) {
        const code = pathParts[1];
        console.log("\uD83D\uDD17 Code de r\u00E9union extrait:", code);

        // Attendre que l'app soit pr\u00EAte
        setTimeout(() => {
          if (window.callManager && window.callManager.showMeetingJoinView) {
            window.callManager.showMeetingJoinView(code);
          }
        }, 500);
      }
    } catch (error) {
      console.error("\u274C Erreur traitement deep link:", error);
    }
  };

  // Permissions Android
  requestCameraPermission = () => {
    return new Promise((resolve) => {
      if (window.cordova && cordova.plugins && cordova.plugins.permissions) {
        const permissions = cordova.plugins.permissions;
        permissions.requestPermission(
          permissions.CAMERA,
          (status) => resolve(!!status?.hasPermission),
          () => resolve(false),
        );
      } else {
        resolve();
      }
    });
  };

  requestNotificationPermission = () => {
    return new Promise((resolve) => {
      if (window.cordova && cordova.plugins && cordova.plugins.permissions) {
        const permissions = cordova.plugins.permissions;
        const perm =
          permissions.POST_NOTIFICATIONS ||
          "android.permission.POST_NOTIFICATIONS";
        permissions.requestPermission(
          perm,
          () => resolve(),
          () => resolve(),
        );
      } else {
        resolve();
      }
    });
  };

  requestMicrophonePermission = () => {
    return new Promise((resolve) => {
      if (window.cordova && cordova.plugins && cordova.plugins.permissions) {
        const permissions = cordova.plugins.permissions;
        permissions.requestPermission(
          permissions.RECORD_AUDIO,
          (status) => resolve(!!status?.hasPermission),
          () => resolve(false),
        );
      } else {
        resolve();
      }
    });
  };

  requestBluetoothPermission = () => {
    return new Promise((resolve) => {
      if (window.cordova && cordova.plugins && cordova.plugins.permissions) {
        const permissions = cordova.plugins.permissions;
        const perm =
          permissions.BLUETOOTH_CONNECT ||
          "android.permission.BLUETOOTH_CONNECT";
        permissions.requestPermission(
          perm,
          () => resolve(),
          () => resolve(),
        );
      } else {
        resolve();
      }
    });
  };

  // Permissions iOS sp\u00E9cifiques
  waitForAppActive = () => {
    return new Promise((resolve) => {
      if (document.visibilityState === "visible" && !document.hidden) {
        resolve();
        return;
      }

      let resolved = false;
      const finish = () => {
        if (resolved) return;
        resolved = true;
        document.removeEventListener("visibilitychange", onVisibilityChange);
        document.removeEventListener("resume", finish);
        resolve();
      };
      const onVisibilityChange = () => {
        if (document.visibilityState === "visible") finish();
      };

      document.addEventListener("visibilitychange", onVisibilityChange);
      document.addEventListener("resume", finish, false);
      setTimeout(finish, 3000);
    });
  };

  ensureMediaAuthorizedIOS = () => {
    if (
      !this.isIOS() ||
      !(window.cordova && cordova.plugins && cordova.plugins.diagnostic)
    ) {
      return Promise.resolve();
    }
    const diagnostic = cordova.plugins.diagnostic;

    function ensureAuthorized(getStatus, requestAuth, label) {
      return new Promise((resolve) => {
        getStatus(
          async (status) => {
            console.log(`\uD83D\uDD0E [iOS] Statut ${label} :`, status);

            if (status !== diagnostic.permissionStatus.NOT_REQUESTED) {
              resolve();
              return;
            }

            console.log(
              `\u23F3 [iOS] ${label} jamais demand\u00E9, attente du premier plan...`,
            );
            await this.waitForAppActive();

            requestAuth(
              (newStatus) => {
                console.log(`\u2705 [iOS] ${label} ->`, newStatus);
                resolve();
              },
              (error) => {
                console.warn(`\u26A0\uFE0F [iOS] Erreur demande ${label} :`, error);
                resolve();
              },
            );
          },
          (error) => {
            console.warn(`\u26A0\uFE0F [iOS] Erreur lecture statut ${label} :`, error);
            resolve();
          },
        );
      });
    }

    return Promise.all([
      ensureAuthorized(
        diagnostic.getMicrophoneAuthorizationStatus,
        diagnostic.requestMicrophoneAuthorization,
        "microphone",
      ),
      ensureAuthorized(
        diagnostic.getCameraAuthorizationStatus,
        diagnostic.requestCameraAuthorization,
        "cam\u00E9ra",
      ),
    ]);
  };

  initializeUserId = () => {
    this.myId = localStorage.getItem("app_user_id");
    if (!this.myId) {
      this.myId = "ID-" + Math.floor(100000 + Math.random() * 900000);
      localStorage.setItem("app_user_id", this.myId);
    }
    
    // Charger le token d'authentification existant
    this.authToken = localStorage.getItem("app_auth_token");
    
    console.log("\uD83D\uDC64 Mon ID local :", this.myId);
    console.log("\uD83D\uDD10 Token d'authentification :", this.authToken ? "existant" : "aucun");
  };

  /* =========================================================
   GESTION PUSH NOTIFICATIONS
========================================================= */

  initPushNotifications = () => {
    console.log("\uD83D\uDD14 ===== INITIALISATION PUSH =====");

    if (typeof PushNotification === "undefined") {
      console.error("\u274C PushNotification est undefined");
      return;
    }

    try {
      this.push = PushNotification.init({
        android: {
          channelDescription: "Notifications d'appels",
          forceShow: true,
        },
        ios: {
          alert: "true",
          badge: "true",
          sound: "true",
          void: "true",
        },
      });

      // \u2705 FIX CRITIQUE : arrow functions pour conserver this \u2192 CallManager
      this.push.on("registration", (data) => {
        console.log("\u2705 ENREGISTREMENT PUSH R\u00C9USSI :", data.registrationId);
        this.deviceToken = data.registrationId;

        if (this.wsReadyState === WebSocket.OPEN) {
          this.sendSignal({
            action: "register-push-token",
            userId: this.myId,
            pushToken: this.deviceToken,
          });
        }
      });

      // Action: Accepter depuis notification
      this.push.on("accept", async (data) => {
        console.log("\uD83D\uDCDE ACCEPTER DEPUIS PUSH");
        const additionalData = data.additionalData || {};

        // GROUPE : notification d'invitation de groupe
        if (additionalData.type === "group-invite") {
          await this.handleGroupPush(additionalData, "accept");
          return;
        }

        this.extractPushData(additionalData);
        this.autoAcceptOnOffer = true;

        if (this.peerConnection) {
          console.log("Appel d\u00E9j\u00E0 en cours, acceptation ignor\u00E9e");
          return;
        }
        this.showInterface(
          this.isVideoCall ? this.interfaceVideo : this.interfaceSender,
        );
        this.updateStatus("Connexion \u00E0 l'appel...");

        if (this.isVideoCall) {
          this.setCallingState(true);
          this.startIncomingVideoPreview();
        }

        await this.ensureConnectedAndFetchOffer();
      });

      // Action: Refuser
      this.push.on("reject", async (data) => {
        console.log("\uD83D\uDCF5 REFUSER APPEL");
        const additionalData = data.additionalData || {};

        // GROUPE : refus d'une invitation de groupe depuis la notification
        if (additionalData.type === "group-invite") {
          await this.handleGroupPush(additionalData, "reject");
          return;
        }

        this.extractPushData(additionalData);

        await this.ensureSocketReady();
        this.rejectCall();

        if (this.push && additionalData.notId) {
          this.push.finish(() =>
            console.log("\u2705 Notification refus\u00E9e termin\u00E9e"),
          );
        }
      });

      // Action: Clic sur notification
      this.push.on("notification", async (data) => {
        console.log("\uD83D\uDD14 Notification cliqu\u00E9e :", JSON.stringify(data));
        const additionalData = data.additionalData || {};

        if (additionalData.type === "group-invite") {
          // GROUPE : clic sur la notification -> \u00E9cran d'appel entrant de groupe
          await this.handleGroupPush(additionalData, "open");
        } else if (additionalData.type === "incoming-call") {
          this.extractPushData(additionalData);
          this.autoAcceptOnOffer = false;

          if (this.isVideoCall) {
            this.showInterface(this.interfaceVideo);
            this.setCallingState(true);
            this.setIncomingVideoState(true);
            this.startIncomingVideoPreview();
            this.updateStatus("Appel vid\u00E9o entrant...");
            this.startVibration();
          } else {
            this.showInterface(this.interfaceReceiver);
            this.updateStatus("Appel entrant...");
            this.startVibration();
          }

          await this.ensureConnectedAndFetchOffer();
        }

        this.push.finish(() => console.log("\u2705 Notification termin\u00E9e"));
      });

      this.push.on("error", (error) =>
        console.error("\u274C ERREUR PUSH :", error),
      );
    } catch (error) {
      console.error("\u274C Exception Push :", error);
    }
  };

  extractPushData = (data) => {
    if (data.callerId) this.targetUserId = data.callerId;
    if (data.callId) {
      this.currentCallId = data.callId;
      localStorage.setItem("pending_call_id", data.callId);
    }
    if (data.isVideo !== undefined) {
      this.isVideoCall = data.isVideo === "true" || data.isVideo === true;
    }
    if (data.notId) this.currentNotId = data.notId;
  };

  ensureConnectedAndFetchOffer = async () => {
    if (!this.currentCallId) {
      this.currentCallId = localStorage.getItem("pending_call_id");
    }

    await this.ensureSocketReady();

    if (this.currentCallId) {
      console.log(
        "\uD83D\uDCE9 Demande de l'offre SDP pour callId :",
        this.currentCallId,
      );
      this.sendSignal({
        type: "get-offer",
        callId: this.currentCallId,
      });
    }
  };

  ensureSocketReady = () => {
    return new Promise((resolve) => {
      const enregistrerEtValider = () => {
        this.sendRegistration();
        if (this.isIOS() && this.voipToken) {
          this.sendSignal({
            type: "register-voip-token",
            userId: this.myId,
            voipToken: this.voipToken,
          });
        }
        setTimeout(resolve, 400);
      };

      if (this.wsReadyState === WebSocket.OPEN) {
        enregistrerEtValider();
        return;
      }

      this.connectWebSocket().then(() => {
        let settled = false;
        const checkInterval = setInterval(() => {
          if (this.wsReadyState === WebSocket.OPEN) {
            if (settled) return;
            settled = true;
            clearInterval(checkInterval);
            enregistrerEtValider();
          }
        }, 100);
        setTimeout(() => {
          if (settled) return;
          settled = true;
          clearInterval(checkInterval);
          resolve();
        }, 10000);
      });
    });
  };

  /* =========================================================
   SIGNALISATION WEBSOCKET
========================================================= */

  // Diagnostic r\u00E9seau en cas d'\u00E9chec de connexion : distingue
  // 1) "aucun acc\u00E8s internet" (donn\u00E9es mobiles d\u00E9sactiv\u00E9es, APN, cr\u00E9dit) ;
  // 2) "internet OK mais serveur injoignable" (DNS, blocage op\u00E9rateur,
  //    Render endormi \u2014 d\u00E9marrage \u00E0 froid jusqu'\u00E0 ~60 s) ;
  // 3) "serveur HTTP OK mais WebSocket bloqu\u00E9" (proxy/op\u00E9rateur).
  // Limit\u00E9 \u00E0 une ex\u00E9cution par minute pour ne pas spammer les logs.
  _diagnoseNetworkFailure = async () => {
    if (this._lastNetworkDiag && Date.now() - this._lastNetworkDiag < 60000) return;
    this._lastNetworkDiag = Date.now();
    console.log("\uD83D\uDD2C [DIAG] Connexion \u00E9chou\u00E9e \u2014 d\u00E9but diagnostic r\u00E9seau...");
    const withTimeout = (url, ms) => {
      const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
      const t = ctrl ? setTimeout(() => ctrl.abort(), ms) : null;
      // mode "no-cors" INDISPENSABLE dans la WebView Cordova (origine
      // https://localhost) : sans lui, toute r\u00E9ponse sans en-t\u00EAtes CORS
      // (Google, Render...) renvoyait "Failed to fetch" m\u00EAme quand le
      // r\u00E9seau fonctionnait, d'o\u00F9 le faux diagnostic \u00AB aucune connexion
      // internet \u00BB. En no-cors, la promesse r\u00E9ussit d\u00E8s que la requ\u00EAte
      // r\u00E9seau aboutit (r\u00E9ponse opaque, statut non lisible \u2014 suffisant).
      return fetch(url, { method: "GET", mode: "no-cors", cache: "no-cache", ...(ctrl ? { signal: ctrl.signal } : {}) })
        .then(() => { if (t) clearTimeout(t); return { ok: true, status: "r\u00E9seau OK" }; })
        .catch((err) => {
          if (t) clearTimeout(t);
          return { ok: false, error: err && err.name === "AbortError" ? `timeout ${ms} ms` : (err && (err.message || String(err))) };
        });
    };
    const [internet, server] = await Promise.all([
      withTimeout("https://www.google.com/generate_204", 8000),
      withTimeout(CallManager.HTTP_SERVER_URL, 20000),
    ]);
    console.log("\uD83D\uDD2C [DIAG] Internet g\u00E9n\u00E9ral (google generate_204) :", JSON.stringify(internet));
    console.log("\uD83D\uDD2C [DIAG] Serveur Render (HTTP) :", JSON.stringify(server));
    if (!internet.ok) {
      console.warn("\uD83D\uDD2C [DIAG] CONCLUSION : aucune connexion internet \u2014 v\u00E9rifie les donn\u00E9es mobiles / APN / cr\u00E9dit Orange");
      this.updateStatus("Pas d'internet \u2014 v\u00E9rifie tes donn\u00E9es mobiles");
    } else if (!server.ok) {
      console.warn("\uD83D\uDD2C [DIAG] CONCLUSION : internet OK mais " + CallManager.HTTP_SERVER_URL + " injoignable \u2014 DNS/blocage op\u00E9rateur ou Render endormi (d\u00E9marrage \u00E0 froid ~60 s, les tentatives continuent)");
      this.updateStatus("Serveur injoignable \u2014 nouvelle tentative...");
    } else {
      console.warn("\uD83D\uDD2C [DIAG] CONCLUSION : le serveur r\u00E9pond en HTTP \u2014 seul le WebSocket est bloqu\u00E9 (proxy ou filtre op\u00E9rateur)");
      this.updateStatus("Connexion WebSocket bloqu\u00E9e \u2014 nouvelle tentative...");
    }
  };

  // \u00C9couteurs de changement de r\u00E9seau (Cordova + navigateur). Quand on passe
  // du WiFi aux donn\u00E9es mobiles (ou l'inverse), l'ancienne connexion TCP meurt
  // souvent en silence : sans ces \u00E9couteurs, l'application restait d\u00E9connect\u00E9e
  // jusqu'au prochain cycle de reconnexion, voire pour toujours.
  setupNetworkListeners = () => {
    if (this._networkListenersInstalled) return;
    this._networkListenersInstalled = true;

    const onBackOnline = () => {
      console.log("\uD83D\uDCE1 R\u00E9seau disponible \u00E0 nouveau \u2014 reconnexion imm\u00E9diate");
      this.reconnectAttempts = 0;
      // Tuer l'ancienne socket si elle tra\u00EEne : apr\u00E8s un changement de r\u00E9seau
      // elle est mort en silence et bloque une nouvelle tentative.
      if (this.wsId != null) {
        try {
          CordovaWebsocketPlugin.wsClose(this.wsId, 4000, "Network change");
        } catch (e) {}
        this.wsId = null;
      }
      if (this.wsReadyState !== WebSocket.OPEN) {
        this.wsReadyState = WebSocket.CLOSED;
        clearTimeout(this.reconnectTimer);
        this.connectWebSocket();
      }
    };
    const onOffline = () => {
      console.log("\uD83D\uDCE1 R\u00E9seau perdu \u2014 mise en attente de reconnexion");
      this.updateStatus("R\u00E9seau indisponible");
    };

    // Cordova (Android/iOS) : \u00E9v\u00E9nements r\u00E9seau natifs du plugin
    document.addEventListener("online", onBackOnline, false);
    document.addEventListener("offline", onOffline, false);
    // Navigateur : \u00E9v\u00E9nements standard de la WebView
    window.addEventListener("online", onBackOnline);
    window.addEventListener("offline", onOffline);
  };

  connectWebSocket = async () => {
    this.setupNetworkListeners();

    if (
      this.wsReadyState === WebSocket.OPEN ||
      this.wsReadyState === WebSocket.CONNECTING
    ) {
      return;
    }

    this.manuallyClosed = false;
    this.updateStatus("Connexion au serveur...");

    // D\u00E9bogage : v\u00E9rifier si le plugin est disponible
    console.log("\uD83D\uDD0D V\u00E9rification plugin WebSocket :");
    console.log("  - window.cordova:", !!window.cordova);
    console.log("  - window.CordovaWebsocketPlugin:", !!window.CordovaWebsocketPlugin);
    console.log("  - cordova.plugins:", !!cordova?.plugins);
    console.log("  - cordova.plugins.CordovaWebsocketPlugin:", !!cordova?.plugins?.CordovaWebsocketPlugin);

    // Ping HTTP de diagnostic : ne doit JAMAIS bloquer la connexion WebSocket.
    // Sur donn\u00E9es mobiles (ex: Orange) ou quand Render est endormi (d\u00E9marrage
    // \u00E0 froid ~30-60 s), ce fetch sans d\u00E9lai pouvait suspendre ind\u00E9finiment
    // connectWebSocket avant m\u00EAme de tenter le WebSocket. On le lance donc en
    // parall\u00E8le avec un timeout de 8 s, sans attendre son r\u00E9sultat.
    try {
      const pingController = typeof AbortController !== "undefined" ? new AbortController() : null;
      const pingTimeout = pingController ? setTimeout(() => pingController.abort(), 8000) : null;
      fetch(CallManager.HTTP_SERVER_URL, { method: "GET", cache: "no-cache", ...(pingController ? { signal: pingController.signal } : {}) })
        .then(() => console.log("\u2705 HTTP Ping r\u00E9ussi"))
        .catch((err) => console.warn("\u26A0\uFE0F HTTP Ping \u00E9chou\u00E9 :", err && err.name === "AbortError" ? "timeout 8 s" : err))
        .finally(() => { if (pingTimeout) clearTimeout(pingTimeout); });
    } catch (err) {
      console.warn("\u26A0\uFE0F HTTP Ping \u00E9chou\u00E9 :", err);
    }

    return new Promise((resolve) => {
      let settled = false;
      const settleOnce = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      setTimeout(settleOnce, 15000);
      this.createWebSocket(settleOnce);
    });
  };

  createWebSocket = (onSettle) => {
    // Fallback pour le navigateur : utiliser WebSocket natif
    const wsPlugin = window.CordovaWebsocketPlugin || cordova?.plugins?.CordovaWebsocketPlugin;
    if (!window.cordova || !wsPlugin) {
      console.log("\uD83C\uDF10 Mode navigateur : utilisation du WebSocket natif");
      console.log("  - window.CordovaWebsocketPlugin:", !!window.CordovaWebsocketPlugin);
      console.log("  - cordova.plugins.CordovaWebsocketPlugin:", !!cordova?.plugins?.CordovaWebsocketPlugin);
      this.createNativeWebSocket(onSettle);
      return;
    }

    if (this.wsId != null) {
      try {
        CordovaWebsocketPlugin.wsClose(this.wsId, 1000, "Reconnecting");
      } catch (e) {}
      this.wsId = null;
    }
    this.wsReadyState = WebSocket.CONNECTING;

    const wsOptions = {
      url: CallManager.SIGNALING_SERVER_URL,
      // ReadTimeout OkHttp : sans lui, un handshake qui pend (r\u00E9seau mobile
      // lent, DNS bloqu\u00E9) restait suspendu ind\u00E9finiment jusqu'au garde-fou.
      // 15 s => \u00E9chec rapide puis relance automatique.
      timeout: 15000,
      // Ping/pong au niveau protocole (OkHttp/SocketRocket) pour d\u00E9tecter une
      // connexion morte m\u00EAme quand aucune frame de fermeture n'est re\u00E7ue \u2014
      // en plus du ping/pong applicatif JSON d\u00E9j\u00E0 g\u00E9r\u00E9 par handleSignalMessage.
      pingInterval: 30000,
    };

    // receiveCallback : appel\u00E9 pour chaque message re\u00E7u, et aussi \u00E0 la
    // fermeture/\u00E9chec de la connexion (diff\u00E9renci\u00E9 par callbackMethod).
    const onReceive = (recvEvent) => {
      switch (recvEvent.callbackMethod) {
        case "onMessage":
          this.handleSignalMessage(recvEvent.message);
          break;

        case "onClose":
          console.log(
            "\uD83D\uDD0C WebSocket ferm\u00E9 :",
            recvEvent.reason || recvEvent.exception || recvEvent.code,
          );
          if (this._wsConnectWatchdog) { clearTimeout(this._wsConnectWatchdog); this._wsConnectWatchdog = null; }
          this.stopHeartbeat();
          this.wsId = null;
          this.wsReadyState = WebSocket.CLOSED;
          // \u2705 Annuler le timer de requ\u00EAte de groupe pour \u00E9viter le timeout faux positif
          if (this.groupCreating || this.groupJoinPending) {
            console.log("\u23F1\uFE0F [GROUPE] WebSocket ferm\u00E9 pendant la cr\u00E9ation/jonction - timer annul\u00E9, r\u00E9essai apr\u00E8s reconnexion");
            this._groupRequestRetryNeeded = true;
            this._groupRequestRetryData = {
              creating: this.groupCreating,
              roomId: this.groupRoomId,
              isVideo: this.groupIsVideo,
              invitees: this.groupRoster.filter(r => r.state === "RINGING").map(r => r.userId),
            };
          }
          clearTimeout(this.groupRequestTimer);
          if (!this.manuallyClosed) {
            this.updateStatus("Hors ligne");
            this.scheduleReconnect();
          }
          break;

        case "onFail":
          console.error(
            "\u274C Erreur WebSocket :",
            recvEvent.exception || recvEvent.reason,
          );
          if (this._wsConnectWatchdog) { clearTimeout(this._wsConnectWatchdog); this._wsConnectWatchdog = null; }
          this.updateStatus("Erreur r\u00E9seau WebSocket");
          this.stopHeartbeat();
          this.wsId = null;
          this.wsReadyState = WebSocket.CLOSED;
          // \u2705 Annuler le timer de requ\u00EAte de groupe pour \u00E9viter le timeout faux positif
          if (this.groupCreating || this.groupJoinPending) {
            console.log("\u23F1\uFE0F [GROUPE] WebSocket en erreur pendant la cr\u00E9ation/jonction - timer annul\u00E9, r\u00E9essai apr\u00E8s reconnexion");
            this._groupRequestRetryNeeded = true;
            this._groupRequestRetryData = {
              creating: this.groupCreating,
              roomId: this.groupRoomId,
              isVideo: this.groupIsVideo,
              invitees: this.groupRoster.filter(r => r.state === "RINGING").map(r => r.userId),
            };
          }
          clearTimeout(this.groupRequestTimer);
          if (!this.manuallyClosed) {
            this.scheduleReconnect();
            this._diagnoseNetworkFailure().catch(() => {});
          }
          break;
      }
    };

    // successCallback : connexion \u00E9tablie
    const onSuccess = (success) => {
      console.log("\u2705 WebSocket Connect\u00E9");
      if (this._wsConnectWatchdog) { clearTimeout(this._wsConnectWatchdog); this._wsConnectWatchdog = null; }
      this.wsId = success.webSocketId;
      // Le transport natif \u00E9tait bien connect\u00E9, mais son \u00E9tat restait
      // CONNECTING : les \u00E9crans de r\u00E9union refusaient alors d'envoyer leurs messages.
      this.wsReadyState = WebSocket.OPEN;
      this.reconnectAttempts = 0; // R\u00E9initialiser les tentatives de reconnexion

      // Le serveur coupe la connexion apr\u00E8s ~30 s d'inactivit\u00E9 \u2192 ping JSON
      // toutes les 20 s.
      this.startHeartbeat();
      this.sendRegistration();

      if (this.isIOS() && this.voipToken) {
        this.sendSignal({
          type: "register-voip-token",
          userId: this.myId,
          voipToken: this.voipToken,
        });
      }
      if (typeof onSettle === "function") onSettle();
    };

    // failureCallback : \u00E9chec de la connexion initiale
    const onFailure = (error) => {
      console.error("\u274C Erreur cr\u00E9ation WebSocket :", error, JSON.stringify(error || {}));
      if (this._wsConnectWatchdog) { clearTimeout(this._wsConnectWatchdog); this._wsConnectWatchdog = null; }
      this.stopHeartbeat();
      this.wsId = null;
      this.wsReadyState = WebSocket.CLOSED;
      if (!this.manuallyClosed) {
        this.scheduleReconnect();
        this._diagnoseNetworkFailure().catch(() => {});
      }
      if (typeof onSettle === "function") onSettle();
    };

    try {
      wsPlugin.wsConnect(wsOptions, onReceive, onSuccess, onFailure);
    } catch (error) {
      onFailure(error);
    }

    // Garde-fou : si le plugin ne rappelle ni onSuccess, ni onFailure, ni
    // onClose (typique apr\u00E8s un changement de r\u00E9seau WiFi <-> donn\u00E9es mobiles
    // o\u00F9 l'ancienne connexion TCP meurt en silence), l'\u00E9tat restait CONNECTING
    // et connectWebSocket refusait toute nouvelle tentative -> plus jamais
    // connect\u00E9. Au bout de 25 s sans r\u00E9ponse, on force la fermeture et on
    // relance une tentative.
    if (this._wsConnectWatchdog) clearTimeout(this._wsConnectWatchdog);
    this._wsConnectWatchdog = setTimeout(() => {
      this._wsConnectWatchdog = null;
      if (this.wsReadyState !== WebSocket.CONNECTING) return;
      console.warn("\u23F1\uFE0F WebSocket toujours CONNECTING apr\u00E8s 25 s \u2014 connexion consid\u00E9r\u00E9e morte, nouvelle tentative");
      if (this.wsId != null) {
        try {
          CordovaWebsocketPlugin.wsClose(this.wsId, 4000, "Watchdog");
        } catch (e) {}
        this.wsId = null;
      }
      this.wsReadyState = WebSocket.CLOSED;
      if (!this.manuallyClosed) this.scheduleReconnect();
    }, 25000);
  };

  // WebSocket natif pour le navigateur (fallback)
  createNativeWebSocket = (onSettle) => {
    try {
      this.ws = new WebSocket(CallManager.SIGNALING_SERVER_URL);
      this.wsReadyState = WebSocket.CONNECTING;

      this.ws.onopen = () => {
        console.log("\u2705 WebSocket natif connect\u00E9");
        this.wsReadyState = WebSocket.OPEN;
        this.reconnectAttempts = 0; // R\u00E9initialiser les tentatives de reconnexion
        this.startHeartbeat();
        this.sendRegistration();
        if (typeof onSettle === "function") onSettle();
      };

      this.ws.onmessage = (event) => {
        this.handleSignalMessage(event.data);
      };

      this.ws.onerror = (error) => {
        console.error("\u274C Erreur WebSocket natif :", error);
        this.updateStatus("Erreur r\u00E9seau WebSocket");
        this.wsReadyState = WebSocket.CLOSED;
        this.stopHeartbeat();
        if (!this.manuallyClosed) {
          this.scheduleReconnect();
        }
        if (typeof onSettle === "function") onSettle();
      };

      this.ws.onclose = () => {
        console.log("\uD83D\uDD0C WebSocket natif ferm\u00E9");
        this.wsReadyState = WebSocket.CLOSED;
        this.stopHeartbeat();
        if (!this.manuallyClosed) {
          this.updateStatus("Hors ligne");
          this.scheduleReconnect();
        }
      };
    } catch (error) {
      console.error("\u274C Erreur cr\u00E9ation WebSocket natif :", error);
      this.wsReadyState = WebSocket.CLOSED;
      if (!this.manuallyClosed) {
        this.scheduleReconnect();
      }
      if (typeof onSettle === "function") onSettle();
    }
  };

  // ---
  sendRegistration = () => {
    let sessionKey = window.localStorage.getItem("mySessionKey");
    let userId = window.localStorage.getItem("myUserID");
    let holderName = window.localStorage.getItem("myHoldername");

    if (!sessionKey) {
      sessionKey =
        "sess-" + Math.random().toString(36).slice(2) + Date.now().toString(36);
      window.localStorage.setItem("mySessionKey", sessionKey);
    }
    if (!userId) {
      userId = this.myId;
      window.localStorage.setItem("myUserID", userId);
    }
    if (!holderName) {
      holderName = this.myId;
      window.localStorage.setItem("myHoldername", holderName);
    }

    console.log("\uD83D\uDCDD Inscription :", { sessionKey, userId, holderName });

    const wsPlugin = window.CordovaWebsocketPlugin || cordova?.plugins?.CordovaWebsocketPlugin;

    // Fallback pour le navigateur
    if (!window.cordova || !wsPlugin) {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.ws.send(JSON.stringify({
          type: "register-user",
          userId: userId,
          pushToken: "browser",
          displayName: holderName,
          authToken: this.authToken || null,
        }));
      }
    } else {
      // Utiliser le plugin Cordova
      if (this.wsId != null) {
        // Format compatible avec le serveur Render
        wsPlugin.wsSend(
          this.wsId,
          JSON.stringify({
            type: "register-user",
            userId: userId,
            pushToken: this.deviceToken || "android",
            displayName: holderName,
            authToken: this.authToken || null,
          }),
        );
      }
    }
  };

  startHeartbeat = () => {
    this.stopHeartbeat();
    const wsPlugin = window.CordovaWebsocketPlugin || cordova?.plugins?.CordovaWebsocketPlugin;

    this.heartbeatTimer = setInterval(() => {
      // Fallback pour le navigateur
      if (!window.cordova || !wsPlugin) {
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
          this.ws.send(JSON.stringify({ action: "ping" }));
        }
      } else {
        // Utiliser le plugin Cordova
        if (this.wsId != null) {
          wsPlugin.wsSend(
            this.wsId,
            JSON.stringify({ action: "ping" }),
          );
        }
      }
    }, 20000);
  };

  stopHeartbeat = () => {
    clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
  };

  requestIceServers = () => {
    const wsPlugin = window.CordovaWebsocketPlugin || cordova?.plugins?.CordovaWebsocketPlugin;
    
    if (!window.cordova || !wsPlugin) {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.ws.send(JSON.stringify({ type: "get-ice-servers" }));
      }
    } else {
      if (this.wsId != null) {
        wsPlugin.wsSend(this.wsId, JSON.stringify({ type: "get-ice-servers" }));
      }
    }
  };

  handleIceServers = (data) => {
    if (data.iceServers && Array.isArray(data.iceServers)) {
      CallManager.RTC_CONFIG.iceServers = data.iceServers;
      this.iceServersRecus = true;
      // Cache local (24 h) : réutilisé si le serveur tarde à répondre.
      try {
        localStorage.setItem("iceServersCache", JSON.stringify({
          iceServers: data.iceServers,
          date: Date.now(),
        }));
      } catch (e) { /* localStorage indisponible */ }
      console.log("\uD83E\uDDCA IceServers TURN re\u00E7us et configur\u00E9s :", data.iceServers.length, "serveurs");
      if (this.iceServersEnAttente) {
        const finir = this.iceServersEnAttente;
        this.iceServersEnAttente = null;
        finir();
      }
    }
  };

  // Attend les iceServers du serveur (message "ice-servers") AVANT de créer
  // une RTCPeerConnection : sinon on part avec le STUN Google seul et les
  // identifiants TURN n'arrivent qu'après l'inscription. Attente bornée
  // (~1,5 s) + cache localStorage (24 h) réutilisé si le réseau tarde.
  // Ne rejette jamais : à la limite on continue sur le STUN par défaut.
  ensureIceServers = (delaiMs = 1500) => {
    const CLE = "iceServersCache";
    return new Promise((resolve) => {
      // Déjà reçus dans cette session → prêt immédiatement.
      if (this.iceServersRecus) {
        resolve(CallManager.RTC_CONFIG.iceServers);
        return;
      }
      let fini = false;
      const finir = (source) => {
        if (fini) return;
        fini = true;
        clearTimeout(timer);
        this.iceServersEnAttente = null;
        console.log("\uD83E\uDDCA iceServers pr\u00EAts (" + source + ") :", CallManager.RTC_CONFIG.iceServers.length);
        resolve(CallManager.RTC_CONFIG.iceServers);
      };
      // Cache frais → on part dessus sans attendre le réseau ; la réponse
      // du serveur rafraîchira le cache en arrière-plan.
      try {
        const cache = JSON.parse(localStorage.getItem(CLE) || "null");
        if (cache && Array.isArray(cache.iceServers) && cache.iceServers.length
            && Date.now() - cache.date < 24 * 3600 * 1000) {
          CallManager.RTC_CONFIG.iceServers = cache.iceServers;
          this.requestIceServers(); // rafraîchissement en arrière-plan
          finir("cache");
          return;
        }
      } catch (e) { /* pas de cache exploitable */ }
      const timer = setTimeout(() => finir("timeout " + delaiMs + "ms"), delaiMs);
      this.iceServersEnAttente = () => finir("serveur");
      this.requestIceServers();
    });
  };

  handleRegistered = (data) => {
    const status = (data && data.status) || "";
    if (status.startsWith("failed")) {
      console.error("\u274C Inscription refus\u00E9e par le serveur :", data);
      this.updateStatus("Inscription refus\u00E9e par le serveur");
      return;
    }
    
    // Stocker le token d'authentification re\u00E7u du serveur
    if (data.authToken) {
      this.authToken = data.authToken;
      localStorage.setItem("app_auth_token", data.authToken);
      console.log("\uD83D\uDD10 Token d'authentification stock\u00E9");
    }

    // Inscription r\u00E9ussie : r\u00E9armer la retentative automatique anti-boucle
    this._registerRetryDone = false;
    
    this.wsReadyState = WebSocket.OPEN;
    this.updateStatus("En ligne");
    console.log("\u2705 Inscription accept\u00E9e :", data);
    
    // Demander les iceServers TURN s\u00E9curis\u00E9s au serveur
    this.requestIceServers();
    
    // Pour le navigateur, on marque comme connect\u00E9 imm\u00E9diatement
    if (!window.cordova || !window.CordovaWebsocketPlugin) {
      console.log("\uD83C\uDF10 Mode navigateur : inscription r\u00E9ussie");
    }
  };

  // Traite un message JSON re\u00E7u du serveur de signalisation (extrait de
  // createWebSocket pour \u00EAtre appelable depuis le receiveCallback du plugin).
  handleSignalMessage = (rawMessage) => {
    let data;
    try {
      data = JSON.parse(rawMessage);
    } catch (e) {
      return;
    }

    const action = data.action || data.type;

    if (action === "ping") {
      this.sendSignal(data.action ? { action: "pong" } : { type: "pong" });
      console.log("\uD83C\uDFD3 Pong envoy\u00E9");
      return;
    }

    console.log("\uD83D\uDCE6 Signal re\u00E7u :", action);

    switch (action) {
      case "registered":
        this._registerRetryDone = false;
        this._registerRetryCount = 0;
        this.handleRegistered(data);
        this.onGroupSocketRegistered(); // GROUPE : re-jonction \u00E9ventuelle de la salle
        // R\u00C9UNION : rejouer une demande de cr\u00E9ation perdue par une coupure
        // WebSocket juste apr\u00E8s l'envoi (no-op si rien en attente).
        if (typeof this._retryPendingMeetingCreate === "function") {
          this._retryPendingMeetingCreate();
        }
        break;

      case "registration-error":
        console.error("\u274C Erreur d'inscription :", data.reason);
        this.showCallToast("Erreur d'inscription: " + data.reason);
        // Auto-r\u00E9paration : si le serveur refuse \u00E0 cause du token (p\u00E9rim\u00E9,
        // inconnu, apr\u00E8s red\u00E9ploiement du serveur...), on efface le token
        // local et on retente. Le serveur r\u00E9-\u00E9met un token neuf si aucune
        // session vivante n'existe pour ce compte ; un socket fant\u00F4me peut
        // rester r\u00E9f\u00E9renc\u00E9 jusqu'\u00E0 ~60 s (2 contr\u00F4les de heartbeat), d'o\u00F9
        // plusieurs tentatives \u00E0 d\u00E9lai croissant. Garde anti-boucle :
        // 5 retentatives max, compteur remis \u00E0 z\u00E9ro \u00E0 chaque succ\u00E8s.
        const MAX_REGISTER_RETRIES = 5;
        const RETRY_DELAYS_MS = [1500, 4000, 9000, 15000, 30000];
        if (
          /token/i.test(data.reason || "") &&
          (this._registerRetryCount || 0) < MAX_REGISTER_RETRIES
        ) {
          const attempt = this._registerRetryCount || 0;
          this._registerRetryCount = attempt + 1;
          this.authToken = null;
          try {
            localStorage.removeItem("app_auth_token");
          } catch (e) { /* stockage indisponible : ignorer */ }
          const delay = RETRY_DELAYS_MS[Math.min(attempt, RETRY_DELAYS_MS.length - 1)];
          console.warn(`\uD83D\uDD01 Token local effac\u00E9, tentative ${attempt + 2}/${MAX_REGISTER_RETRIES + 1} d'inscription dans ${delay / 1000} s...`);
          setTimeout(() => {
            this.sendRegistration();
          }, delay);
        }
        break;

      case "ice-servers":
        this.handleIceServers(data);
        break;

      case "incoming-call":
        this.handleIncomingCall(data);
        break;

      case "call-offer-details":
        this.handleCallOfferDetails(data);
        break;

      case "call-expired":
        alert("L'appel a expir\u00E9 ou a \u00E9t\u00E9 annul\u00E9.");
        this.hangUp(false);
        break;

      case "restart-offer":
        console.log("\uD83D\uDCF9 restart-offer re\u00E7u - isVideoUpgrade:", data.isVideoUpgrade, "isVideo:", data.isVideo);
        if (data.isVideoUpgrade) {
          this.handleVideoUpgradeOffer(data);
        } else {
          this.handleRestartOffer(data);
        }
        break;

      case "call-answered":
        this.handleCallAnswered(data);
        break;

      case "ice-candidate":
        this.handleNewICECandidate(data);
        break;

      case "peer-mic-state":
        this.handleRemoteMicState(data);
        break;

      case "peer-camera-state":
        this.handleRemoteCameraState(data);
        break;

      case "screen-share-state":
        this.handleRemoteScreenShare(data);
        break;

      case "call-like":
        this.handleCallLike(data);
        break;

      case "call-refused":
      case "call-end":
        // GROUPE : un message 1-\u00E0-1 ne doit jamais fermer un appel de groupe
        if (this.groupRoomId || this.groupCreating || this.groupPendingInvite) break;
        this.hangUp(false);
        break;

      // ===== APPEL DE GROUPE : tous les messages "group-*" du serveur =====
      case "group-created":
      case "group-invite":
      case "group-info":
      case "group-joined":
      case "group-roster":
      case "group-signal":
      case "group-ended":
      case "group-error":
      case "group-busy":
      case "group-like":
        this.handleGroupMessage(action, data);
        break;

      // ===== R\u00C9UNIONS PLANIFI\u00C9ES : tous les messages "meeting-*" du serveur =====
      case "meeting-created":
        this.handleMeetingCreated(data);
        break;

      case "meeting-joined":
        this.handleMeetingJoined(data);
        break;

      case "meeting-waiting":
        this.handleMeetingWaiting(data);
        break;

      case "meeting-waiting-music-set":
      case "meeting-waiting-music-stop":
        if (window.callManager && window.callManager.handleWaitingMusicMessage) {
          window.callManager.handleWaitingMusicMessage(data);
        }
        break;

      case "meeting-error":
        this.handleMeetingError(data);
        break;

      case "meeting-cancelled":
        this.handleMeetingCancelled(data);
        break;

      case "meeting-ended":
        this.handleMeetingEnded(data);
        break;

      case "meeting-host-started":
        // Handler d\u00E9fini dans Meetings.js
        if (window.callManager && window.callManager.handleMeetingHostStarted) {
          window.callManager.handleMeetingHostStarted(data);
        }
        break;

      case "meeting-sfu-switch":
        // Bascule mesh -> SFU LiveKit (handler d\u00E9fini dans Meetings.js)
        if (window.callManager && window.callManager.handleMeetingSfuSwitch) {
          window.callManager.handleMeetingSfuSwitch(data);
        }
        break;

      case "meeting-pending-requests":
        // Rattrapage : toutes les demandes stock\u00E9es pendant l'absence de l'h\u00F4te
        if (window.callManager && window.callManager.handleMeetingPendingRequestsList) {
          window.callManager.handleMeetingPendingRequestsList(data);
        }
        break;

      case "meeting-list":
        this.handleMeetingList(data);
        break;

      case "meeting-participant-joined":
        if (window.callManager && window.callManager.handleMeetingParticipantJoined) {
          window.callManager.handleMeetingParticipantJoined(data);
        }
        break;

      case "meeting-participant-left":
        if (window.callManager && window.callManager.handleMeetingParticipantLeft) {
          window.callManager.handleMeetingParticipantLeft(data);
        }
        break;

      case "meeting-participant-state":
        if (window.callManager && window.callManager.handleMeetingParticipantState) {
          window.callManager.handleMeetingParticipantState(data);
        }
        break;

      case "meeting-pending-request":
        if (window.callManager && window.callManager.handleMeetingPendingRequest) {
          window.callManager.handleMeetingPendingRequest(data);
        }
        break;

      case "meeting-kicked":
        if (window.callManager && window.callManager.handleMeetingKicked) {
          window.callManager.handleMeetingKicked(data);
        }
        break;

      case "meeting-approval-granted":
        if (window.callManager && window.callManager.handleMeetingApprovalGranted) {
          window.callManager.handleMeetingApprovalGranted(data);
        }
        break;

      case "meeting-approval-denied":
        if (window.callManager && window.callManager.handleMeetingApprovalDenied) {
          window.callManager.handleMeetingApprovalDenied(data);
        }
        break;

      case "meeting-hand-raised":
        if (window.callManager && window.callManager.handleMeetingHandRaised) {
          window.callManager.handleMeetingHandRaised(data);
        }
        break;

      case "meeting-hand-lowered":
        if (window.callManager && window.callManager.handleMeetingHandLowered) {
          window.callManager.handleMeetingHandLowered(data);
        }
        break;

      case "meeting-reaction":
        if (window.callManager && window.callManager.handleMeetingReaction) {
          window.callManager.handleMeetingReaction(data);
        }
        break;

      case "meeting-force-mute":
        if (window.callManager && window.callManager.handleMeetingForceMute) {
          window.callManager.handleMeetingForceMute(data);
        }
        break;

      case "meeting-lock-state":
        // Verrou / deverrouillage de la salle par l'hote (handler defini dans Meetings.js)
        if (window.callManager && window.callManager.handleMeetingLockState) {
          window.callManager.handleMeetingLockState(data);
        }
        break;

      case "meeting-chat-message":
        if (window.callManager && window.callManager.handleMeetingChatMessage) {
          window.callManager.handleMeetingChatMessage(data);
        }
        break;

      case "meeting-chat":
        if (window.meetingChat && data.message) {
          window.meetingChat.receiveMessage({
            ...data.message,
            meetingId: data.meetingId,
          });
        }
        break;

      case "meeting-chat-error":
        window.meetingChat?.handleSendError(data);
        this.showCallToast(data.reason || "Le message n'a pas pu \u00EAtre envoy\u00E9.");
        break;

      case "meeting-pending-approval":
        if (window.callManager && window.callManager.handleMeetingPendingApproval) {
          window.callManager.handleMeetingPendingApproval(data);
        }
        break;

      case "meeting-reconnect":
        if (window.callManager && window.callManager.handleMeetingReconnect) {
          window.callManager.handleMeetingReconnect(data);
        }
        break;
      case "video-upgrade-offer":
        this.handleVideoUpgradeOffer(data);
        break;

      case "video-upgrade-request":
        this.handleVideoUpgradeRequest(data);
        break;

      case "video-upgrade-response":
        this.handleVideoUpgradeResponse(data);
        break;

      case "boutique:missed-call-updated":
        window.dispatchEvent(
          new CustomEvent("boutique:missed-call-updated", { detail: data })
        );
        break;
    }
  };

  scheduleReconnect = () => {
    clearTimeout(this.reconnectTimer);

    // Backoff exponentiel: 1s, 2s, 4s, 8s, 16s, max 30s
    if (!this.reconnectAttempts) {
      this.reconnectAttempts = 0;
    }
    this.reconnectAttempts++;

    const delay = Math.min(
      Math.pow(2, this.reconnectAttempts - 1) * 1000,
      15000
    );

    console.log(`\uD83D\uDD04 Reconnexion WebSocket dans ${delay}ms (tentative ${this.reconnectAttempts})`);

    // Render dort \u00E0 froid (d\u00E9marrage 30-60 s) : apr\u00E8s deux tentatives
    // rat\u00E9es, on affiche un message plus parlant qu'un simple compteur.
    this.updateStatus(
      this.reconnectAttempts >= 2
        ? "R\u00E9veil du serveur..."
        : `Reconnexion en cours... (${this.reconnectAttempts})`
    );

    this.reconnectTimer = setTimeout(
      () => this.connectWebSocket(),
      delay,
    );
  };

  sendSignal = (data, _retries = 0) => {
    const wsPlugin = window.CordovaWebsocketPlugin || cordova?.plugins?.CordovaWebsocketPlugin;

    // Fallback pour le navigateur : utiliser WebSocket natif
    if (!window.cordova || !wsPlugin) {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.ws.send(JSON.stringify(data));
        return true;
      }
      // \u2705 FIX : limite \u00E0 10 tentatives (5s max) pour \u00E9viter la boucle infinie
      if (_retries >= 10) {
        console.warn("\u26A0\uFE0F sendSignal abandonn\u00E9 apr\u00E8s 10 tentatives :", data.type);
        return false;
      }
      console.warn(
        `\u26A0\uFE0F WebSocket natif non pr\u00EAt, tentative ${_retries + 1}/10 dans 500ms :`,
        data.type,
      );
      setTimeout(() => this.sendSignal(data, _retries + 1), 500);
      return false;
    }

    // Utiliser le plugin Cordova
    if (this.wsReadyState === WebSocket.OPEN && this.wsId != null) {
      wsPlugin.wsSend(this.wsId, JSON.stringify(data));
      return true;
    }
    // \u2705 FIX : limite \u00E0 10 tentatives (5s max) pour \u00E9viter la boucle infinie
    if (_retries >= 10) {
      console.warn("\u26A0\uFE0F sendSignal abandonn\u00E9 apr\u00E8s 10 tentatives :", data.type);
      return false;
    }
    console.warn(
      `\u26A0\uFE0F Socket non pr\u00EAt, tentative ${_retries + 1}/10 dans 500ms :`,
      data.type,
    );
    setTimeout(() => this.sendSignal(data, _retries + 1), 500);
    return false;
  };

  /* =========================================================
   1. PARTIE \u00C9METTEUR (OUTGOING CALL)
========================================================= */

  makeCall = async (video = false) => {
    if (this.wsReadyState !== WebSocket.OPEN) {
      alert("Vous n'\u00EAtes pas connect\u00E9 au serveur.");
      return;
    }

    const input = document.getElementById("target-id-input");
    const targetId = input ? input.value.trim() : "";

    // GROUPE : d\u00E9j\u00E0 dans un appel de groupe ?
    if (this.groupRoomId || this.groupPendingInvite || this.groupCreating) {
      alert("Un appel de groupe est d\u00E9j\u00E0 en cours.");
      return;
    }
    // GROUPE : plusieurs IDs saisis (s\u00E9par\u00E9s par virgule/espace) -> appel de groupe
    const groupIds = this.parseGroupIds(targetId);
    if (groupIds.length > 1) {
      return this.startGroupCall(groupIds, video);
    }

    if (!targetId || targetId === this.myId) {
      alert("Veuillez saisir un ID valide.");
      return;
    }

    // Voix boutique : les identifiants réservés (BOUTIQUE-*) déclenchent
    // l'assistante vocale (TTS) EN PLUS de l'appel classique — le signal
    // call-user part aussi, donc ça sonne chez le terminal identifié
    // comme la boutique ; sa décrochage bascule sur l'humain via le hook
    // dans handleCallAnswered.
    const normalizedTargetId = targetId.trim().toUpperCase();
    const isReservedBoutique = !video && this.reservedBoutiqueIds.has(normalizedTargetId);
    if (isReservedBoutique && typeof window.startBoutiqueCall === "function") {
      window.startBoutiqueCall(normalizedTargetId);
    }

    this.cleanCallState();
    this.targetUserId = isReservedBoutique ? normalizedTargetId : targetId;
    this.isVideoCall = video;

    this.updateStatus("Initialisation m\u00E9dia...");

    try {
      await this.initMediaAndPeer();

      console.log("\uD83D\uDCDE Cr\u00E9ation de l'offer - isVideoCall:", this.isVideoCall);
      const offer = await this.peerConnection.createOffer({
        offerToReceiveAudio: true,
        offerToReceiveVideo: this.isVideoCall,
      });
      console.log("\u2705 Offer cr\u00E9\u00E9e avec offerToReceiveVideo:", this.isVideoCall);
      await this.peerConnection.setLocalDescription(offer);

      this.sendSignal({
        type: "call-user",
        targetId: this.targetUserId,
        offer: offer,
        isVideo: this.isVideoCall,
      });

      this.updateStatus("Appel en cours...");
      this.toggleCallButtons(true);
      this.toggleCallControlButtons(false);
      this.showInterface(
        this.isVideoCall ? this.interfaceVideo : this.interfaceSender,
      );

      if (this.isVideoCall) {
        this.setCallingState(true);
        // Afficher les contr\u00F4les d\u00E8s le d\u00E9but de l'appel (pas seulement quand la vid\u00E9o distante arrive)
        this.showControls();
      }
    } catch (error) {
      console.error("\u274C Erreur lancement appel :", error);
      this.hangUp(false);
    }
  };

  makeVideoCall = () => {
    this.makeCall(true);
  };

  handleCallAnswered = async (data) => {
    // Prise en main humaine : si l'assistante vocale boutique est active,
    // l'arrêter proprement avant de basculer sur l'appel réel.
    if (
      window.__boutiqueCallActive &&
      typeof window.stopBoutiqueForHumanTakeover === "function"
    ) {
      await window.stopBoutiqueForHumanTakeover();
    }
    console.log("\uD83D\uDCDE Appel accept\u00E9 par le destinataire - signalingState:", this.peerConnection?.signalingState);
    if (!this.peerConnection) return;
    if (!data.answer) {
      console.error("\u274C Erreur : data.answer est manquant !");
      this.hangUp(false);
      return;
    }

    // Ignorer une 2e r\u00E9ponse (answer dupliqu\u00E9e) si on a d\u00E9j\u00E0 quitt\u00E9
    // Pour les ren\u00E9gociations, l'\u00E9tat sera "have-remote-offer" ou "stable"
    const isRenegotiation = this.peerConnection.signalingState === "have-remote-offer" ||
                            this.peerConnection.signalingState === "stable";

    if (!isRenegotiation && this.peerConnection.signalingState !== "have-local-offer") {
      console.warn(
        "\u26A0\uFE0F call-answered ignor\u00E9 (\u00E9tat d\u00E9j\u00E0 avanc\u00E9) :",
        this.peerConnection.signalingState,
      );
      return;
    }

    try {
      const SessionDescription = this.activeRTC
        ? this.activeRTC.SessionDescription
        : RTCSessionDescription;
      await this.peerConnection.setRemoteDescription(
        new SessionDescription(data.answer),
      );
      console.log("\u2705 setRemoteDescription(answer) OK");
      await this.processPendingCandidates();

      if (isRenegotiation) {
        console.log("\uD83D\uDCF9 R\u00E9ponse de ren\u00E9gociation trait\u00E9e");
        // Pour les ren\u00E9gociations, s'assurer que l'interface vid\u00E9o est active
        if (this.isVideoCall) {
          this.showInterface(this.interfaceVideo);
          const localVideo = document.getElementById("local-video");
          const remoteVideo = document.getElementById("remote-video");

          // R\u00E9attacher selon le swap (ne force pas toujours local=cam\u00E9ra)
          this.applyVideoLayout(this.videosSwapped);
          console.log("\u2705 Layout vid\u00E9o r\u00E9appliqu\u00E9 apr\u00E8s ren\u00E9gociation (swapped="+this.videosSwapped+")");

          // S'assurer que l'\u00E9l\u00E9ment vid\u00E9o distante est pr\u00EAt (la vid\u00E9o arrive via ontrack)
          if (remoteVideo) {
            console.log("\u2705 \u00C9l\u00E9ment vid\u00E9o distante pr\u00EAt apr\u00E8s ren\u00E9gociation");
          }
        }
        return;
      }

      // R\u00E9ponse initiale
      this.startTimer();
      this.updateStatus("Appel connect\u00E9");
      this.toggleCallControlButtons(true);

      // Basculer l'appelant vers l'interface d'appel en cours
      this.showInterface(
        this.isVideoCall ? this.interfaceVideo : this.interfaceSender,
      );
      this.setContactName(this.targetUserId);

      // IMPORTANT : Pour les appels vid\u00E9o, s'assurer que les vid\u00E9os sont correctement attach\u00E9es
      if (this.isVideoCall) {
        const localVideo = document.getElementById("local-video");
        const remoteVideo = document.getElementById("remote-video");

        console.log("\uD83D\uDCF9 Configuration vid\u00E9os apr\u00E8s answer - localStream:", !!this.localStream);

        // Attacher selon le swap
        this.applyVideoLayout(this.videosSwapped);
        console.log("\u2705 Layout vid\u00E9o apr\u00E8s answer (swapped="+this.videosSwapped+")");

        // La vid\u00E9o distante sera attach\u00E9e via ontrack, mais on s'assure que l'\u00E9l\u00E9ment est pr\u00EAt
        if (remoteVideo) {
          console.log("\u2705 \u00C9l\u00E9ment vid\u00E9o distante pr\u00EAt, en attente du stream via ontrack");
        }

        // Sortir de l'\u00E9tat calling
        this.setCallingState(false);
        this.setIncomingVideoState(false);
        this.placePipAtBottomRight();
        this.showControls();

        // Masquer le placeholder
        const placeholder = document.querySelector(".remote-video-placeholder");
        if (placeholder) placeholder.classList.add("hidden");
      }
    } catch (error) {
      console.error("\u274C Erreur r\u00E9ponse :", error);
      this.hangUp(false);
    } finally {
      this.isRenegotiating = false;
    }
  };

  /* =========================================================
   TRANSFORMER UN APPEL AUDIO EN APPEL VID\u00C9O
========================================================= */

  upgradeToVideo = async () => {
    if (!this.peerConnection || !this.localStream || this.isVideoCall) {
      console.log("\u26D4 upgradeToVideo() annul\u00E9");
      return;
    }

    const confirmed = window.confirm("Voulez-vous passer en appel vid\u00E9o ?");
    if (!confirmed) {
      console.log("\uD83D\uDCF9 Passage en vid\u00E9o annul\u00E9 par l'appelant");
      return;
    }

    console.log("\uD83D\uDCF9 upgradeToVideo() d\u00E9marr\u00E9");

    try {
      // MÉDIA NATIF AUDIO SEUL : upgrade vidéo non supporté (connexion native
      // ouverte sans transceiver vidéo, caméra native non démarrée).
      if (this.nativeCallMediaActive && this.nativeCallAudioOnly) {
        this.showCallToast("Caméra indisponible pendant un appel audio");
        return;
      }

      const videoStream = await navigator.mediaDevices.getUserMedia({
        video: CallManager.VIDEO_CONSTRAINTS_1_1,
      });
      const videoTrack = videoStream.getVideoTracks()[0];
      if (!videoTrack) return;

      this.isRenegotiating = true;

      // R\u00E9utiliser un sender/transceiver vid\u00E9o existant \u00E9vite les pistes dupliqu\u00E9es.
      const existingVideoSender = this.peerConnection.getSenders().find(
        (sender) => sender.track && sender.track.kind === "video"
      );
      if (existingVideoSender) {
        await existingVideoSender.replaceTrack(videoTrack);
      } else {
        const videoTransceiver = this.peerConnection.getTransceivers().find(
          (transceiver) => transceiver.receiver && transceiver.receiver.track && transceiver.receiver.track.kind === "video"
        );
        if (videoTransceiver) {
          await videoTransceiver.sender.replaceTrack(videoTrack);
          videoTransceiver.direction = "sendrecv";
        } else {
          this.peerConnection.addTrack(videoTrack, this.localStream);
        }
      }
      if (!this.localStream.getVideoTracks().includes(videoTrack)) this.localStream.addTrack(videoTrack);

      this.isVideoCall = true;

      this.applyVideoLayout(this.videosSwapped);
      this.showInterface(this.interfaceVideo);
      this.showLocalVideoPlaceholder(false);

      const offer = await this.peerConnection.createOffer();
      await this.peerConnection.setLocalDescription(offer);

      this.sendSignal({
        type: "restart-offer",
        targetId: this.targetUserId,
        offer: offer,
        isVideo: true,
        isVideoUpgrade: true,
      });
      console.log("\uD83D\uDCF9 upgradeToVideo: Message restart-offer envoy\u00E9 avec isVideoUpgrade: true");
      this.updateStatus("Passage en appel vid\u00E9o...");
    } catch (error) {
      this.isRenegotiating = false;
      console.error("\u274C Erreur passage en vid\u00E9o :", error);
    }
  };

  performVideoUpgrade = async () => {
    try {
      // MÉDIA NATIF AUDIO SEUL : upgrade vidéo non supporté (connexion native
      // ouverte sans transceiver vidéo, caméra native non démarrée).
      if (this.nativeCallMediaActive && this.nativeCallAudioOnly) {
        this.showCallToast("Caméra indisponible pendant un appel audio");
        return;
      }

      const videoStream = await navigator.mediaDevices.getUserMedia({
        video: CallManager.VIDEO_CONSTRAINTS_1_1,
      });
      const videoTrack = videoStream.getVideoTracks()[0];
      if (!videoTrack) return;

      this.isRenegotiating = true;

      // R\u00E9utiliser un sender/transceiver vid\u00E9o existant \u00E9vite les pistes dupliqu\u00E9es.
      const existingVideoSender = this.peerConnection.getSenders().find(
        (sender) => sender.track && sender.track.kind === "video"
      );
      if (existingVideoSender) {
        await existingVideoSender.replaceTrack(videoTrack);
      } else {
        const videoTransceiver = this.peerConnection.getTransceivers().find(
          (transceiver) => transceiver.receiver && transceiver.receiver.track && transceiver.receiver.track.kind === "video"
        );
        if (videoTransceiver) {
          await videoTransceiver.sender.replaceTrack(videoTrack);
          videoTransceiver.direction = "sendrecv";
        } else {
          this.peerConnection.addTrack(videoTrack, this.localStream);
        }
      }
      if (!this.localStream.getVideoTracks().includes(videoTrack)) this.localStream.addTrack(videoTrack);

      this.isVideoCall = true;

      this.applyVideoLayout(this.videosSwapped);
      this.showInterface(this.interfaceVideo);
      this.showLocalVideoPlaceholder(false);

      const offer = await this.peerConnection.createOffer();
      await this.peerConnection.setLocalDescription(offer);

      this.sendSignal({
        type: "restart-offer",
        targetId: this.targetUserId,
        offer: offer,
        isVideo: true,
        isVideoUpgrade: true,
      });
      this.updateStatus("Passage en appel vid\u00E9o...");
    } catch (error) {
      this.isRenegotiating = false;
      console.error("\u274C Erreur passage en vid\u00E9o :", error);
    }
  };

  handleVideoUpgradeRequest = (data) => {
    console.log("\uD83D\uDCF9 Demande de passage en vid\u00E9o re\u00E7ue de :", data.from);

    const accept = window.confirm("Voulez-vous passer en appel vid\u00E9o ?");

    this.sendSignal({
      type: "video-upgrade-response",
      targetId: this.targetUserId,
      accepted: accept,
    });

    if (!accept) {
      console.log("\uD83D\uDCF9 Passage en vid\u00E9o refus\u00E9");
    }
  };

  handleVideoUpgradeResponse = (data) => {
    if (data.accepted) {
      console.log("\uD83D\uDCF9 Passage en vid\u00E9o accept\u00E9 par le destinataire");
      this.performVideoUpgrade();
    } else {
      console.log("\uD83D\uDCF9 Passage en vid\u00E9o refus\u00E9 par le destinataire");
      this.updateStatus("Appel connect\u00E9");
      alert("L'autre personne a refus\u00E9 de passer en appel vid\u00E9o.");
    }
  };

  handleVideoUpgradeOffer = async (data) => {
    if (!this.peerConnection) {
      console.log(
        "\u26D4 handleVideoUpgradeOffer() ignor\u00E9 \u2014 pas de peerConnection",
      );
      return;
    }
    console.log(
      "\uD83D\uDCF9 handleVideoUpgradeOffer() re\u00E7u \u2014 isVideoCall avant:",
      this.isVideoCall,
    );
    this.isRenegotiating = true;

    try {
      if (!this.isVideoCall) {
        this.isVideoCall = true;
        console.log("\uD83D\uDCF9 Passage en mode vid\u00E9o - changement d'interface");
        this.showInterface(this.interfaceVideo);
        console.log("\uD83D\uDCF9 Interface vid\u00E9o affich\u00E9e");
        this.showLocalVideoPlaceholder(true);
        this.isCameraOff = true;
        this.updateCameraIcon();
        this.sendCameraState();

        // Pr\u00E9parer les \u00E9l\u00E9ments vid\u00E9o
        const localVideo = document.getElementById("local-video");
        const remoteVideo = document.getElementById("remote-video");
        if (localVideo) {
          console.log("\uD83D\uDCF9 \u00C9l\u00E9ment local-video pr\u00EAt");
        }
        if (remoteVideo) {
          console.log("\uD83D\uDCF9 \u00C9l\u00E9ment remote-video pr\u00EAt");
        }
      } else {
        console.log("\uD83D\uDCF9 D\u00E9j\u00E0 en mode vid\u00E9o - pas de changement d'interface");
      }

      const SessionDescription = this.activeRTC
        ? this.activeRTC.SessionDescription
        : RTCSessionDescription;
      await this.peerConnection.setRemoteDescription(
        new SessionDescription(data.offer),
      );
      console.log("\uD83D\uDCF9 setRemoteDescription(offer) OK, signalingState:", this.peerConnection.signalingState);
      await this.processPendingCandidates();

      const videoTransceiver = this.peerConnection
        .getTransceivers()
        .find(
          (t) =>
            t.receiver && t.receiver.track && t.receiver.track.kind === "video",
        );

      // IMPORTANT : Toujours utiliser sendrecv pour permettre au r\u00E9cepteur d'activer sa cam\u00E9ra plus tard
      // Style WhatsApp : les deux participants peuvent activer/d\u00E9sactiver leur cam\u00E9ra librement
      if (videoTransceiver) {
        videoTransceiver.direction = "sendrecv";
        console.log("\uD83D\uDCF9 Transceiver direction fix\u00E9e \u00E0 sendrecv (style WhatsApp)");
      }

      const answer = await this.peerConnection.createAnswer();
      await this.peerConnection.setLocalDescription(answer);
      console.log("\uD83D\uDCF9 R\u00E9ponse cr\u00E9\u00E9e avec sendrecv, signalingState:", this.peerConnection.signalingState);

      this.sendSignal({
        type: "answer-call",
        targetId: this.targetUserId,
        answer: answer,
      });
      console.log("\uD83D\uDCF9 R\u00E9ponse envoy\u00E9e \u00E0 l'\u00E9metteur");
      this.updateStatus("Appel vid\u00E9o connect\u00E9");
    } catch (error) {
      console.error("\u274C Erreur r\u00E9ception passage vid\u00E9o :", error);
    } finally {
      this.isRenegotiating = false;
    }
  };

  /* =========================================================
   2. PARTIE R\u00C9CEPTEUR (INCOMING CALL)
========================================================= */

  handleIncomingCall = (data) => {
    console.log("\uD83D\uDCDE Appel entrant re\u00E7u de :", data.from);

    // GROUPE : d\u00E9j\u00E0 dans un appel de groupe -> on refuse l'appel 1-\u00E0-1
    if (this.groupRoomId || this.groupCreating || this.groupPendingInvite) {
      this.sendSignal({ type: "call-refused", targetId: data.from });
      return;
    }

    this.cleanCallState();
    this.targetUserId = data.from;
    this.pendingOffer = data.offer;
    this.currentCallId = data.callId;
    this.isVideoCall = data.isVideo === "true" || data.isVideo === true;
    if (data.notId) this.currentNotId = data.notId;

    // \u2705 FIX : afficher le nom de l'appelant dans toutes les interfaces
    this.setContactName(data.from);

    this.updateStatus(
      this.isVideoCall ? "Appel vid\u00E9o entrant..." : "Appel entrant...",
    );

    if (this.isVideoCall) {
      console.log("\uD83C\uDFAC Appel vid\u00E9o entrant - interfaceVideo:", this.interfaceVideo);
      this.showInterface(this.interfaceVideo);
      this.setCallingState(true);
      this.setIncomingVideoState(true);
      this.startIncomingVideoPreview();
      this.startVibration();
      // Afficher les contr\u00F4les pendant l'\u00E9tat incoming (boutons accepter/refuser)
      this.showControls();
    } else {
      this.showInterface(this.interfaceReceiver);
      this.startVibration();
    }
  };

  handleCallOfferDetails = async (data) => {
    console.log("\uD83D\uDCE6 Offre SDP re\u00E7ue du serveur pour :", data.callId);

    this.targetUserId = data.from;
    this.pendingOffer = data.offer;
    this.isVideoCall = data.isVideo === "true" || data.isVideo === true;

    if (this.autoAcceptOnOffer && this.pendingOffer) {
      this.autoAcceptOnOffer = false;
      await this.acceptCall();
    }
  };

  acceptCall = async () => {
    // GROUPE : invitation de groupe en attente -> on rejoint la salle
    if (this.groupPendingInvite) return this.acceptGroupInvite();

    // Anti double-d\u00E9croche (swipe + click synth\u00E9tique WebView, ou 2 taps rapides)
    if (this.peerConnection) {
      console.warn("\u26A0\uFE0F acceptCall() ignor\u00E9 \u2014 appel d\u00E9j\u00E0 en cours de traitement");
      return;
    }
    if (this._acceptInProgress) {
      console.warn("\u26A0\uFE0F acceptCall() ignor\u00E9 \u2014 acceptation d\u00E9j\u00E0 en cours");
      return;
    }
    this._acceptInProgress = true;

    // iOS: r\u00E9ponse forc\u00E9e via CallKit
    if (this.isIOS()) {
      console.log("\u2139\uFE0F [iOS] R\u00E9ponse forc\u00E9e via l'\u00E9cran d'appel natif CallKit.");
      this.updateStatus("D\u00E9crochez depuis l'\u00E9cran d'appel");
      this._acceptInProgress = false;
      return this.answerIncomingCall();
    }

    this.stopVibration();

    if (!this.pendingOffer) {
      if (this.currentCallId) {
        this.autoAcceptOnOffer = true;
        this._acceptInProgress = false;
        await this.ensureConnectedAndFetchOffer();
        return;
      }
      console.warn("\u26A0\uFE0F Aucune offre SDP disponible pour r\u00E9pondre.");
      this._acceptInProgress = false;
      return;
    }

    const acceptStartedAt = performance.now();
    try {
      this.updateStatus("Connexion \u00E0 l'appel...");

      console.log("\uD83D\uDCDE acceptCall - isVideoCall:", this.isVideoCall, "localStream existe:", !!this.localStream);

      // Pour les appels vid\u00E9o, TOUJOURS cr\u00E9er un nouveau stream avec vid\u00E9o
      // pour \u00E9viter les probl\u00E8mes de r\u00E9utilisation de stream sans piste vid\u00E9o
      if (this.isVideoCall) {
        // Forcer la cr\u00E9ation d'un nouveau stream vid\u00E9o
        if (this.localStream && !this.localStream._lhNative) {
          this.localStream.getTracks().forEach((track) => track.stop());
          this.localStream = null;
        }
        await this.initMediaAndPeer(true); // true: cr\u00E9er un nouveau stream avec vid\u00E9o
      } else {
        await this.initMediaAndPeer();
      }

      const SessionDescription = this.activeRTC
        ? this.activeRTC.SessionDescription
        : RTCSessionDescription;
      await this.peerConnection.setRemoteDescription(
        new SessionDescription(this.pendingOffer),
      );
      await this.processPendingCandidates();

      console.log("\uD83D\uDCDE Cr\u00E9ation de l'answer - isVideoCall:", this.isVideoCall);
      const answer = await this.peerConnection.createAnswer({
        offerToReceiveAudio: true,
        offerToReceiveVideo: this.isVideoCall,
      });
      console.log("\u2705 Answer cr\u00E9\u00E9e avec offerToReceiveVideo:", this.isVideoCall);
      await this.peerConnection.setLocalDescription(answer);

      this.sendSignal({
        type: "answer-call",
        targetId: this.targetUserId,
        answer: answer,
      });
      console.info(
        `[APPEL] Réponse vidéo préparée en ${Math.round(performance.now() - acceptStartedAt)} ms`,
      );

      this.startTimer();
      this.pendingOffer = null;

      this.showInterface(
        this.isVideoCall ? this.interfaceVideo : this.interfaceSender,
      );
      this.updateStatus("Appel connect\u00E9");

      // Pour les appels vid\u00E9o, on reste en \u00E9tat calling jusqu'\u00E0 l'arriv\u00E9e de la vid\u00E9o distante
      if (this.isVideoCall) {
        this.setIncomingVideoState(false);
        // calling state est d\u00E9j\u00E0 true, on le garde
      }
    } catch (error) {
      console.error("\u274C Erreur acceptation appel :", error);
      this.hangUp(); // pr\u00E9venir l'appelant, sinon il continue de sonner
    } finally {
      this._acceptInProgress = false;
    }
  };

  // iOS: Version sp\u00E9cifique pour answerIncomingCall
  answerIncomingCall = async () => {
    console.log("\uD83D\uDE80 [iOS] answerIncomingCall() d\u00E9marre");
    this.stopVibration();

    if (!this.pendingOffer) {
      if (this.currentCallId) {
        console.log("\u23F3 [iOS] Pas encore d'offre \u2014 nouvelle demande get-offer");
        this.autoAcceptOnOffer = true;
        await this.ensureConnectedAndFetchOffer();
        return;
      }
      console.warn("\u26A0\uFE0F [iOS] Aucune offre SDP disponible");
      return;
    }

    try {
      this.updateStatus("Connexion \u00E0 l'appel...");

      // iOS: Activation audio AVANT getUserMedia
      if (this.isIOS() && cordova.plugins && cordova.plugins.CordovaCall) {
        console.log("\uD83D\uDD0A [iOS] activateAudio() natif d\u00E9marre...");
        await new Promise((resolve) => {
          try {
            cordova.plugins.CordovaCall.activateAudio(
              () => {
                console.log("\u2705 [iOS] AVAudioSession activ\u00E9e.");
                resolve();
              },
              (err) => {
                console.warn("\u26A0\uFE0F [iOS] activateAudio erreur:", err);
                resolve();
              },
            );
          } catch (e) {
            console.warn("\u26A0\uFE0F [iOS] activateAudio exception:", e);
            resolve();
          }
        });
      }

      // Pour les appels vid\u00E9o, TOUJOURS cr\u00E9er un nouveau stream avec vid\u00E9o
      // pour \u00E9viter les probl\u00E8mes de r\u00E9utilisation de stream sans piste vid\u00E9o
      if (this.isVideoCall) {
        console.log("\uD83D\uDCDE [iOS] answerIncomingCall - isVideoCall:", this.isVideoCall, "localStream existe:", !!this.localStream);
        // Forcer la cr\u00E9ation d'un nouveau stream vid\u00E9o
        if (this.localStream && !this.localStream._lhNative) {
          this.localStream.getTracks().forEach((track) => track.stop());
          this.localStream = null;
        }
        await this.initMediaAndPeer(true); // true: cr\u00E9er un nouveau stream avec vid\u00E9o
      } else {
        await this.initMediaAndPeer(false); // false: attacher pistes apr\u00E8s setRemoteDescription
      }

      if (this.isVideoCall) {
        this.showInterface(this.interfaceVideo);
        this.setCallingState(true);
      }

      const SessionDescription = this.activeRTC
        ? this.activeRTC.SessionDescription
        : RTCSessionDescription;
      await this.peerConnection.setRemoteDescription(
        new SessionDescription(this.pendingOffer),
      );

      this.attachLocalTracksToPeer();

      await this.processPendingCandidates();

      console.log("\uD83D\uDCDE [iOS] Cr\u00E9ation de l'answer - isVideoCall:", this.isVideoCall);
      const answer = await this.peerConnection.createAnswer({
        offerToReceiveAudio: true,
        offerToReceiveVideo: this.isVideoCall,
      });
      console.log("\u2705 [iOS] Answer cr\u00E9\u00E9e avec offerToReceiveVideo:", this.isVideoCall);
      await this.peerConnection.setLocalDescription(answer);

      this.sendSignal({
        type: "answer-call",
        targetId: this.targetUserId,
        answer: answer,
      });

      this.startTimer();
      this.pendingOffer = null;

      this.showInterface(
        this.isVideoCall ? this.interfaceVideo : this.interfaceSender,
      );
      this.updateStatus("Appel connect\u00E9");

      // Pour les appels vid\u00E9o, on reste en \u00E9tat calling jusqu'\u00E0 l'arriv\u00E9e de la vid\u00E9o distante
      if (this.isVideoCall) {
        // calling state est d\u00E9j\u00E0 true, on le garde
      }
    } catch (error) {
      console.error("\u274C [iOS] Erreur acceptation appel :", error);
      this.hangUp(); // pr\u00E9venir l'appelant, sinon il continue de sonner
    }
  };

  rejectCall = () => {
    // GROUPE : invitation de groupe en attente -> refus de groupe
    if (this.groupPendingInvite) return this.declineGroupInvite();

    // iOS: Terminer appel CallKit
    if (this.isIOS() && cordova.plugins && cordova.plugins.CordovaCall) {
      try {
        cordova.plugins.CordovaCall.endCall();
      } catch (e) {}
    }

    if (this.targetUserId) {
      this.sendSignal({
        type: "call-refused",
        targetId: this.targetUserId,
      });
    }
    this.stopVibration();
    this.cleanCallState();
    this.closeInterfaces();
    this.updateStatus("En ligne");
    this.closeNativeIncomingCallScreenIfNeeded();
  };

  // \u2705 FIX \u00E9cran noir : quand l'appel entrant s'affiche par-dessus l'\u00E9cran de
  // verrouillage (IncomingCallActivity, voir CallMessagingService/appel_entrant.html),
  // le natif applique FLAG_SHOW_WHEN_LOCKED / FLAG_TURN_SCREEN_ON / FLAG_KEEP_SCREEN_ON
  // \u00E0 la cr\u00E9ation de l'Activity et ne les retire QUE via le pont JS "AndroidCall"
  // (voir IncomingCallActivity.JsBridge.closeCallScreen()). Comme rien ne l'appelait
  // jamais depuis CallManager.js, l'Activity restait fig\u00E9e par-dessus le verrouillage
  // (WebView vide, fond sombre) apr\u00E8s un raccroch\u00E9 ou un refus depuis cette \u00E9cran-l\u00E0 \u2014
  // d'o\u00F9 l'"\u00E9cran noir" constat\u00E9. window.AndroidCall n'existe que dans ce contexte
  // pr\u00E9cis (absent dans MainActivity) : l'appel est donc sans effet ailleurs.
  closeNativeIncomingCallScreenIfNeeded = () => {
    if (window.AndroidCall && typeof AndroidCall.closeCallScreen === "function") {
      try {
        AndroidCall.closeCallScreen();
      } catch (e) {
        console.warn("\u26A0\uFE0F AndroidCall.closeCallScreen() a \u00E9chou\u00E9 :", e);
      }
    }
  };

  /* =========================================================
   3. FLUX MEDIA & WEBRTC
========================================================= */

    nativeCallMediaSupported = () => {
      const platform = window.cordova && window.cordova.platformId;
      const host = window.cordova && window.cordova.plugins && window.cordova.plugins.liveHost;
      return (
        (platform === "android" || platform === "ios") &&
        !!host &&
        typeof host.startPreview === "function" &&
        typeof host.stopPreview === "function" &&
        typeof host.callStart === "function" &&
        typeof host.callStop === "function" &&
        typeof host.msTrack === "function" &&
        typeof host.msBindVideo === "function" &&
        typeof window.LHMsPeerConnection === "function" &&
        typeof window.LHMsStream === "function"
      );
    };

    setNativeCallMediaUi = (active) => {
      const styleId = "native-call-media-styles";
      let style = document.getElementById(styleId);
      if (active) {
        if (!style) {
          style = document.createElement("style");
          style.id = styleId;
          style.textContent = `
            html.native-call-media-active,
            body.native-call-media-active,
            body.native-call-media-active #interface-3,
            body.native-call-media-active #interface-4,
            body.native-call-media-active .group-call-view,
            body.native-call-media-active .group-call-container,
            body.native-call-media-active .video-call-container,
            body.native-call-media-active .video-call-view,
            body.native-call-media-active #group-grid,
            body.native-call-media-active .remote-video-placeholder {
              background: transparent !important;
            }
            body.native-call-media-active > .home-shell {
              display: none !important;
            }
            body.native-call-media-active .local-video-wrapper {
              opacity: 0 !important;
            }
            body.native-call-media-active .video-call-container.calling .local-video-wrapper {
              pointer-events: none !important;
            }
            body.native-call-media-active .video-call-container.calling .remote-video-placeholder {
              display: none !important;
            }
            body.native-call-media-active #local-video,
            body.native-call-media-active #remote-video,
            body.native-call-media-active .group-tile video {
              opacity: 0 !important;
            }
            body.native-call-media-active .group-tile {
              background: transparent !important;
            }
          `;
          document.head.appendChild(style);
        }
        document.documentElement.classList.add("native-call-media-active");
        document.body.classList.add("native-call-media-active");
        return;
      }

      document.documentElement.classList.remove("native-call-media-active");
      document.body.classList.remove("native-call-media-active");
      if (style) style.remove();
    };

    startNativeCallPreview = async () => {
      if (!this.nativeCallMediaSupported()) {
        throw new Error("L’aperçu caméra natif n’est pas disponible sur cet appareil.");
      }
      if (this.nativeCallMediaActive || this.nativeCallPreviewActive) return;
      if (this.nativeCallPreviewStarting) return this.nativeCallPreviewStarting;

      let previewPromise;
      previewPromise = Promise.resolve()
        .then(async () => {
          const host = window.cordova.plugins.liveHost;
          await new Promise((resolve, reject) => {
            host.startPreview(this.isFrontCamera ? "user" : "environment", resolve, reject);
          });
          this.nativeCallPreviewActive = true;
          this.setNativeCallMediaUi(true);
          this.showLocalVideoPlaceholder(false);
        })
        .finally(() => {
          if (this.nativeCallPreviewStarting === previewPromise) {
            this.nativeCallPreviewStarting = null;
          }
        });
      this.nativeCallPreviewStarting = previewPromise;
      return previewPromise;
    };

    // audioOnly = true : micro seul (appel audio) — la caméra n'est PAS démarrée,
    // l'UI reste dans la WebView (le natif ne rend que l'audio).
    startNativeCallMedia = async (audioOnly = false) => {
      if (!this.nativeCallMediaSupported()) {
        throw new Error("Le moteur vidéo natif n'est pas disponible sur cet appareil.");
      }
      if (this.nativeCallMediaActive) return this.localStream;
      if (this.nativeCallMediaStarting) return this.nativeCallMediaStarting;

      const generation = ++this.nativeCallMediaGeneration;
      let startPromise;
      startPromise = Promise.resolve().then(async () => {
        const host = window.cordova.plugins.liveHost;
        if (this.localStream && !this.localStream._lhNative) {
          this.localStream.getTracks().forEach((track) => track.stop());
          this.localStream = null;
        }

        let previewStarted = false;
        let callStarted = false;
        const ensureCurrent = () => {
          if (generation !== this.nativeCallMediaGeneration) {
            const error = new Error("Initialisation du média natif annulée.");
            error.name = "AbortError";
            throw error;
          }
        };
        try {
          ensureCurrent();
          if (!audioOnly) {
            if (this.nativeCallPreviewStarting) {
              await this.nativeCallPreviewStarting;
              ensureCurrent();
            }
            await new Promise((resolve, reject) => {
              host.startPreview(this.isFrontCamera ? "user" : "environment", resolve, reject);
            });
            previewStarted = true;
            ensureCurrent();
          }
          await new Promise((resolve, reject) =>
            host.callStart(audioOnly ? { audioOnly: true } : undefined, resolve, reject),
          );
          callStarted = true;
          this.nativeCallPreviewActive = false;
          ensureCurrent();

          const tracks = audioOnly
            ? [host.msTrack("audio")]
            : [host.msTrack("audio"), host.msTrack("video")];
          this.localStream = new window.LHMsStream(tracks);
          this.localStream._lhNative = true;
          if (!audioOnly && this.objet3DActif) {
            await new Promise((resolve, reject) => {
              host.face3d({ model: this.objet3DActif }, resolve, reject);
            });
          }
          ensureCurrent();
          this.nativeCallMediaActive = true;
          this.nativeCallAudioOnly = !!audioOnly;
          if (!audioOnly) {
            this.setNativeCallMediaUi(true);
            this.updateNativeCallRoom();
          }
          return this.localStream;
        } catch (error) {
          const cancelled = generation !== this.nativeCallMediaGeneration;
          if (callStarted) {
            try {
              await new Promise((resolve, reject) => host.callStop(resolve, reject));
            } catch (stopError) {
              console.error("Échec de l’arrêt de l’appel natif :", stopError);
            }
          }
          if (previewStarted) {
            try {
              await new Promise((resolve, reject) => host.stopPreview(resolve, reject));
            } catch (stopError) {
              console.error("Échec du nettoyage de l'aperçu natif :", stopError);
            }
            this.nativeCallPreviewActive = false;
          }
          this.nativeCallMediaActive = false;
          this.localStream = null;
          if (!audioOnly) this.setNativeCallMediaUi(false);
          if (cancelled) {
            const cancellation = new Error("Initialisation du média natif annulée.");
            cancellation.name = "AbortError";
            throw cancellation;
          }
          throw error;
        } finally {
          if (this.nativeCallMediaStarting === startPromise) {
            this.nativeCallMediaStarting = null;
          }
        }
      });
      this.nativeCallMediaStarting = startPromise;
      return startPromise;
    };

    stopNativeCallMedia = async () => {
      const starting = this.nativeCallMediaStarting;
      const previewStarting = this.nativeCallPreviewStarting;
      this.nativeCallMediaGeneration += 1;
      this.nativeCallMediaStarting = null;
      const host = window.cordova.plugins.liveHost;
      if (!this.nativeCallMediaActive) {
        if (starting) {
          try {
            await starting;
          } catch (error) {
            if (error.name !== "AbortError") throw error;
          }
        }
        if (previewStarting) {
          try {
            await previewStarting;
          } catch (error) {
            console.error("Échec du préchauffage caméra natif :", error);
          }
        }
        this.setNativeCallMediaUi(false);
        if (this.nativeCallPreviewActive) {
          this.nativeCallPreviewActive = false;
          await new Promise((resolve, reject) => host.stopPreview(resolve, reject));
        }
        return;
      }

      this.nativeCallMediaActive = false;
      const wasAudioOnly = !!this.nativeCallAudioOnly;
      this.nativeCallAudioOnly = false;
      this.nativeCallPreviewActive = false;
      if (!wasAudioOnly) this.setNativeCallMediaUi(false);
      let cleanupError = null;
      try {
        await new Promise((resolve, reject) => host.callStop(resolve, reject));
      } catch (error) {
        cleanupError = error;
      }
      // Audio seul : aucun aperçu n'a été démarré, ne pas appeler stopPreview
      if (!wasAudioOnly) {
        try {
          await new Promise((resolve, reject) => host.stopPreview(resolve, reject));
        } catch (error) {
          if (cleanupError) {
            console.error("Échec de l’arrêt de l’aperçu natif :", error);
          } else {
            cleanupError = error;
          }
        }
      }
      if (cleanupError) throw cleanupError;
    };

    updateNativeCallRoom = () => {
      if (!this.nativeCallMediaActive) return;
      // Audio seul : pas de grille native (l'UI reste dans la WebView)
      if (this.nativeCallAudioOnly) return;
      const host = window.cordova.plugins.liveHost;
      if (this.groupRoomId && !this.groupIsMeeting && !this.groupDowngradingToOneToOne) {
        const bounds = (element) => {
          if (!element) return undefined;
          const rect = element.getBoundingClientRect();
          return [
            Math.round((rect.left / Math.max(1, window.innerWidth)) * 480),
            Math.round((rect.top / Math.max(1, window.innerHeight)) * 854),
            Math.round((rect.width / Math.max(1, window.innerWidth)) * 480),
            Math.round((rect.height / Math.max(1, window.innerHeight)) * 854),
          ];
        };
        const ids = Array.from(this.groupTiles.keys());
        const rosterIds = this.groupRoster
          .filter((item) => item.userId === this.myId || item.state === "JOINED")
          .map((item) => item.userId);
        const visibleIds = ids.length ? ids : rosterIds;
        const participants = visibleIds.slice(0, 6).map((id) => {
          const local = id === this.myId;
          const roster = this.groupRoster.find((item) => item.userId === id);
          const state = this.groupPeerStates.get(id) || {};
          const participant = {
            id,
            name: local ? "Vous" : (roster && roster.name) || id,
            cam: local ? !this.groupIsCamOff : !state.camOff,
            mic: local ? !this.groupIsMuted : !state.micMuted,
          };
          const rect = bounds(this.groupTiles.get(id));
          if (rect) participant.rect = rect;
          return participant;
        });
        host.callRoom(participants.slice(0, 6), this.myId || "local");
        return;
      }

      if (!this.targetUserId) return;
      const bounds = (element, fallback) => {
        if (!element) return fallback;
        const rect = element.getBoundingClientRect();
        if (rect.width < 2 || rect.height < 2) return fallback;
        const width = Math.max(1, window.innerWidth);
        const height = Math.max(1, window.innerHeight);
        return [
          Math.round((rect.left / width) * 480),
          Math.round((rect.top / height) * 854),
          Math.round((rect.width / width) * 480),
          Math.round((rect.height / height) * 854),
        ];
      };
      const remoteVideo = document.getElementById("remote-video");
      const localVideo = document.getElementById("local-video");
      const localContainer = localVideo && (localVideo.closest(".local-video-wrapper") || localVideo.parentElement);
      const fullRect = [0, 0, 480, 854];
      const pipRect = [350, 24, 110, 196];
      const localRect = bounds(this.videosSwapped ? remoteVideo : localContainer, this.videosSwapped ? fullRect : pipRect);
      const remoteRect = bounds(this.videosSwapped ? localContainer : remoteVideo, this.videosSwapped ? pipRect : fullRect);
      host.callRoom([
        {
          id: this.targetUserId,
          name: this.targetUserId,
          cam: !this.remoteCameraOff,
          mic: !this.remoteMicMuted,
          rect: remoteRect,
        },
        { id: this.myId || "local", name: "Vous", cam: !this.isCameraOff, mic: !this.isMuted, rect: localRect },
      ], this.myId || "local");
    };

  attachLocalTracksToPeer = () => {
    if (!this.peerConnection || !this.localStream) return;
    // Idempotent : re-ajouter une piste d\u00E9j\u00E0 envoy\u00E9e l\u00E8ve InvalidAccessError (WebKit/iOS),
    // ce qui faisait raccrocher les appels vid\u00E9o entrants sur iOS.
    const sentTracks = this.peerConnection.getSenders().map((s) => s.track).filter(Boolean);
    this.localStream.getTracks().forEach((track) => {
      if (sentTracks.includes(track)) return;
      this.peerConnection.addTrack(track, this.localStream);
    });
    console.log("\u2705 Pistes locales attach\u00E9es au peerConnection");
  };

  initMediaAndPeer = async (attachTracksNow = true) => {
    try {
      // TOUT appel sur mobile passe par le moteur natif : vidéo (caméra) ET
      // audio seul (micro via callStart({ audioOnly }) — la caméra n'est pas
      // ouverte). Les appels audio ne passent plus par le WebRTC du navigateur.
      const mobileCall =
        window.cordova &&
        (window.cordova.platformId === "android" ||
          window.cordova.platformId === "ios");
      if (mobileCall && !this.nativeCallMediaSupported()) {
        throw new Error("Le moteur média natif est indisponible sur cet appareil.");
      }
      const useNativeMedia =
        this.nativeCallMediaActive ||
        mobileCall;
      // Configuration de l'impl\u00E9mentation WebRTC
      this.activeRTC = {
        getUserMedia: (c) => navigator.mediaDevices.getUserMedia(c),
        PeerConnection: useNativeMedia
          ? window.LHMsPeerConnection
          : window.RTCPeerConnection,
        SessionDescription: useNativeMedia
          ? function (description) {
              return { type: description.type, sdp: description.sdp };
            }
          : window.RTCSessionDescription,
        IceCandidate: window.RTCIceCandidate,
      };

      // iOS: V\u00E9rifier autorisations m\u00E9dias
      if (this.isIOS()) {
        await this.ensureMediaAuthorizedIOS();
      }

      // R\u00E9utiliser localStream s'il existe d\u00E9j\u00E0 (cr\u00E9\u00E9 par startLocalPreview)
      if (useNativeMedia) {
        await this.startNativeCallMedia(!this.isVideoCall);
        if (!this.nativeCallMediaActive) {
          throw new Error("Initialisation du média natif annulée.");
        }
      }

      if (!this.localStream) {
        this.localStream = await this.activeRTC.getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          },
          video: this.isVideoCall ? CallManager.VIDEO_CONSTRAINTS_1_1 : false,
        });
      }

      if (this.isVideoCall) {
        this.applyVideoLayout(this.videosSwapped);
        if (
          !useNativeMedia &&
          window.Objets3D &&
          typeof window.Objets3D.precharger === "function"
        ) {
          window.Objets3D.precharger();
        }
      }

      // iOS: Activer haut-parleur par d\u00E9faut
      if (this.isIOS() && typeof activerAudioSessionIOS === "function") {
        activerAudioSessionIOS(this.isSpeakerOn ? "speaker" : "receiver");
      }

      // Android: Toujours forcer l'\u00E9couteur par d\u00E9faut (comme WhatsApp).
      // Route audio lanc\u00E9e EN ARRI\u00C8RE-PLAN : elle ne doit pas retarder la
      // cr\u00E9ation de l'offer ni l'envoi de l'appel (latence per\u00E7ue).
      if (this.isAndroid()) {
        (async () => {
          try {
            const initialRoute = await this.setAudioRoute("earpiece");
            // setAudioRoute met d\u00E9j\u00E0 \u00E0 jour currentAudioRoute avec la route r\u00E9elle
            this.isSpeakerOn = this.currentAudioRoute === "speaker";
            this.updateAudioRouteIcon();
            console.log("\uD83D\uDD0A Route audio initialis\u00E9e: " + this.currentAudioRoute + " (\u00E9couteur par d\u00E9faut)");
          } catch (audioError) {
            console.warn("\u26A0\uFE0F Erreur initialisation route audio (poursuite quand m\u00EAme):", audioError);
            // Valeurs par d\u00E9faut si le plugin \u00E9choue
            this.currentAudioRoute = "earpiece";
            this.isSpeakerOn = false;
          }
        })();
      }

      // Attendre les iceServers (TURN) du serveur, born\u00E9 \u00E0 ~1,5 s (cache
      // localStorage si le r\u00E9seau tarde) avant de cr\u00E9er la connexion.
      await this.ensureIceServers();

      this.peerConnection = new this.activeRTC.PeerConnection(CallManager.RTC_CONFIG);

      if (attachTracksNow) {
        this.attachLocalTracksToPeer();
      }

      this.peerConnection.onicecandidate = (event) => {
      if (event.candidate && this.targetUserId) {
        this.logToScreen(`\uD83E\uDDCA ICE envoy\u00E9: ${event.candidate.type ?? "?"} ${event.candidate.protocol ?? ""}`);
        this.sendSignal({
          type: "ice-candidate",
          targetId: this.targetUserId,
          candidate: event.candidate,
        });
      } else if (!event.candidate) {
        this.logToScreen("\uD83E\uDDCA Fin de collecte ICE locale");
      }
    };

      // Gestion des erreurs de connexion ICE
      this.peerConnection.oniceconnectionstatechange = () => {
        const state = this.peerConnection.iceConnectionState;
        console.log(`\uD83E\uDDCA ICE connection state: ${state}`);
        this.logToScreen(`\uD83E\uDDCA ICE state: ${state}`);

        if (state === "failed" || state === "disconnected") {
          console.error(`\u274C ICE connection ${state}`);
          this.updateStatus(`Connexion ICE ${state}`);
          this.logToScreen(`\u274C ICE ${state} - tentative de ren\u00E9gociation`);

          // Tenter de ren\u00E9gocier la connexion
          if (state === "failed" && !this.isRestartingIce) {
            this.isRestartingIce = true;
            this.restartIceSession().catch((error) => {
              console.error("\u274C \u00C9chec du restart ICE:", error);
              this.isRestartingIce = false;
              // Proposer de quitter si la ren\u00E9gociation \u00E9choue
              if (confirm("Connexion r\u00E9seau d\u00E9faillante. Voulez-vous quitter l'appel ?")) {
                this.hangUp(false);
              }
            });
          }
        } else if (state === "connected" || state === "completed") {
          console.log("\u2705 ICE connection \u00E9tablie");
          this.updateStatus("Connect\u00E9");
          this.isRestartingIce = false;
        }
      };

      // Gestion des erreurs de connexion globale
      this.peerConnection.onconnectionstatechange = () => {
        const state = this.peerConnection.connectionState;
        console.log(`\uD83D\uDD17 Connection state: ${state}`);
        this.logToScreen(`\uD83D\uDD17 Connection state: ${state}`);

        if (state === "failed") {
          console.error("\u274C Connection failed");
          this.updateStatus("Connexion \u00E9chou\u00E9e");
          this.logToScreen("\u274C Connection failed");
          if (confirm("La connexion a \u00E9chou\u00E9. Voulez-vous quitter ?")) {
            this.hangUp(false);
          }
        } else if (state === "connected") {
          console.log("\u2705 Connection \u00E9tablie");
          this.updateStatus("Connect\u00E9");
        }
      };

      this.peerConnection.ontrack = async (event) => {
        console.log("\uD83D\uDD0A/\uD83D\uDCF9 ontrack d\u00E9clench\u00E9 \u2014 kind:", event.track.kind);

        if (this.nativeCallMediaActive) {
          if (event.track.kind === "video" && this.targetUserId) {
            await window.cordova.plugins.liveHost.msBindVideo(
              event.track,
              this.targetUserId,
            );
            this.updateNativeCallRoom();
            this.setCallingState(false);
            this.setIncomingVideoState(false);
            this.showControls();
            this.resetIncomingCameraToggleUI();
            const placeholder = document.querySelector(".remote-video-placeholder");
            if (placeholder) placeholder.classList.add("hidden");
          }
          return;
        }

        const stream =
          event.streams && event.streams[0]
            ? event.streams[0]
            : new MediaStream([event.track]);

        const playRemoteAudio = (audioStream) => {
          const remoteAudio =
            document.getElementById("remoteAudio") ||
            document.getElementById("remote-audio");
          if (!remoteAudio) {
            console.error("\u274C #remoteAudio introuvable");
            return;
          }
          remoteAudio.muted = false;
          remoteAudio.volume = 1;
          if (remoteAudio.srcObject !== audioStream) {
            remoteAudio.srcObject = audioStream;
          }
          audioStream.getAudioTracks().forEach((t) => {
            t.enabled = true;
            console.log(
              "\uD83D\uDD0A piste audio:",
              t.id,
              "enabled=",
              t.enabled,
              "muted=",
              t.muted,
              "readyState=",
              t.readyState,
            );
          });
          const tryPlay = (n) => {
            remoteAudio
              .play()
              .then(() => console.log("\u2705 remoteAudio.play() OK"))
              .catch((e) => {
                console.warn("\u26A0\uFE0F remoteAudio.play() try", n, e);
                if (n < 3) setTimeout(() => tryPlay(n + 1), 400 * (n + 1));
              });
          };
          tryPlay(0);
        };

        if (event.track.kind === "video") {
          const remoteVideo = document.getElementById("remote-video");
          const localVideo = document.getElementById("local-video");

          console.log("\uD83D\uDCF9 Track vid\u00E9o re\u00E7u - remoteVideo element:", !!remoteVideo, "stream:", !!stream, "video tracks:", stream.getVideoTracks().length);

          if (remoteVideo) {
            // IMPORTANT : Ne pas d\u00E9tacher le stream si on arr\u00EAte le partage d'\u00E9cran
            // V\u00E9rifier si le stream contient r\u00E9ellement une piste vid\u00E9o active
            const hasActiveVideoTrack = stream.getVideoTracks().some(track => track.readyState === "live" && track.enabled);

            if (hasActiveVideoTrack) {
              remoteVideo.muted = true;

              // Attacher le stream distant directement (sans nettoyage forc\u00E9)
              // M\u00E9moriser le flux distant (source de v\u00E9rit\u00E9 pour le swap)
              this.remoteStreamRef = stream;

              // Appliquer selon l'\u00E9tat swap (ne force PAS toujours local=cam\u00E9ra)
              this.applyVideoLayout(this.videosSwapped);

              try {
                await remoteVideo.play();
                console.log("\u2705 Vid\u00E9o distante jou\u00E9e correctement");
              } catch (e) {
                console.error("\u274C Erreur play remote-video :", e);
              }
              if (localVideo) {
                localVideo.play().catch(e => console.warn("\u26A0\uFE0F Erreur play local-video:", e));
              }

              // Sortir de l'\u00E9tat calling quand la vid\u00E9o distante arrive
              this.setCallingState(false);
              this.setIncomingVideoState(false);
              this.placePipAtBottomRight();
              this.showControls(); // Afficher les contr\u00F4les
              this.resetIncomingCameraToggleUI();

              // Masquer le placeholder de la vid\u00E9o distante
              const placeholder = document.querySelector(".remote-video-placeholder");
              if (placeholder) placeholder.classList.add("hidden");
            } else {
              console.log("\uD83D\uDCF9 Track vid\u00E9o re\u00E7u mais inactive/ended - pas d'attachement");
              // Ne pas d\u00E9tacher le stream existant si la piste n'est pas active
              // Cela \u00E9vite l'\u00E9cran noir quand on arr\u00EAte le partage d'application
            }
          }
          if (stream.getAudioTracks().length > 0) {
            playRemoteAudio(stream);
          }
        } else {
          playRemoteAudio(stream);
        }
      };

      // iOS: Utiliser oniceconnectionstatechange au lieu de onconnectionstatechange
      const stateChangeEvent = this.isIOS()
        ? "oniceconnectionstatechange"
        : "onconnectionstatechange";
      const stateProperty = this.isIOS()
        ? "iceConnectionState"
        : "connectionState";

      this.peerConnection[stateChangeEvent] = async () => {
        const state = this.peerConnection[stateProperty];
        console.log("\uD83D\uDD17 \u00C9tat WebRTC :", state);

        if (
          (state === "failed" || state === "disconnected") &&
          !this.isRestartingIce &&
          !this.isRenegotiating
        ) {
          console.warn("\u26A0\uFE0F D\u00E9clenchement restartIceSession() - \u00C9tat:", state);
          this.showCallToast("Probl\u00E8me de connexion, tentative de reconnexion...");
          this.restartIceSession();
        }

        if (state === "connected" || state === "completed") {
          this.isRestartingIce = false;
          this.updateStatus("Appel connect\u00E9");

          // iOS: Activer haut-parleur \u00E0 la connexion
          if (this.isIOS() && typeof activerAudioSessionIOS === "function") {
            activerAudioSessionIOS(this.isSpeakerOn ? "speaker" : "receiver");
          }

          // Android: R\u00E9appliquer la route audio actuelle (ne pas changer automatiquement)
          if (this.isAndroid()) {
            try {
              const confirmedRoute = await this.setAudioRoute(this.currentAudioRoute);
              console.log("\uD83D\uDD0A [WEBRTC] Route r\u00E9appliqu\u00E9e apr\u00E8s connexion: " + confirmedRoute);
              this.updateAudioRouteIcon();
            } catch (audioError) {
              console.warn("\u26A0\uFE0F Erreur r\u00E9application route audio (poursuite quand m\u00EAme):", audioError);
            }
          }

          // Re-play audio distant (autoplay parfois bloqu\u00E9 au 1er ontrack)
          const remoteAudio =
            document.getElementById("remoteAudio") ||
            document.getElementById("remote-audio");
          if (remoteAudio && remoteAudio.srcObject) {
            remoteAudio.muted = false;
            remoteAudio.volume = 1;
            remoteAudio.play().catch((e) =>
              console.warn("\u26A0\uFE0F re-play remoteAudio:", e),
            );
          }
        }
      };
    } catch (error) {
      console.error("\u274C Erreur dans initMediaAndPeer() :", error);
      throw error; // \u2705 FIX : propager l'erreur pour que l'appelant (makeCall, acceptCall) annule proprement
    }
  };


  /* =========================================================
   ZONE DE LOG \u00C9CRAN \u2014 ICE + erreurs + localStorage
========================================================= */

// Ajoute une ligne dans le panneau (toujours en m\u00E9moire, visible seulement si
// le bouton \uD83D\uDC1E a \u00E9t\u00E9 activ\u00E9 \u2014 voir toggleScreenLog).
logToScreen = (message) => {
  const box = document.getElementById("log-debug-box");
  if (!box) return;
  const line = document.createElement("div");
  line.textContent = `[${new Date().toLocaleTimeString()}] ${message}`;
  box.appendChild(line);
  box.scrollTop = box.scrollHeight;
};

// Bouton \uD83D\uDC1E : bascule l'affichage du panneau, sans jamais effacer son contenu.
toggleScreenLog = () => {
  const box = document.getElementById("log-debug-box");
  if (!box) return;
  box.classList.toggle("show");
};

clearScreenLog = () => {
  const box = document.getElementById("log-debug-box");
  if (!box) return;
  box.innerHTML = "";
  box.classList.remove("show");
};

// Capture tous les console.log/warn/error de l'app (une seule fois) et les
// r\u00E9percute dans le panneau, en plus de la console habituelle du navigateur.
setupConsoleCapture = () => {
  if (CallManager._consoleCaptured) return;
  CallManager._consoleCaptured = true;

  const format = (args) =>
    args
      .map((a) => {
        if (typeof a === "string") return a;
        try {
          return JSON.stringify(a);
        } catch (e) {
          return String(a);
        }
      })
      .join(" ");

  ["log", "warn", "error"].forEach((level) => {
    const original = console[level].bind(console);
    const prefix = { log: "", warn: "\u26A0\uFE0F ", error: "\u274C " }[level];
    console[level] = (...args) => {
      original(...args);
      this.logToScreen(`${prefix}${format(args)}`);
    };
  });
};

serializeError = (error) => {
  const data = {};
  Object.getOwnPropertyNames(error).forEach((key) => { data[key] = error[key]; });
  data.name = data.name ?? error.name;
  data.message = data.message ?? error.message;
  data.code = data.code ?? error.code;
  return data;
};

showLocalStorageOnScreen = () => {
  const keys = [];
  for (let i = 0; i < localStorage.length; i++) keys.push(localStorage.key(i));
  if (keys.length === 0) {
    this.logToScreen("\uD83D\uDCE6 localStorage: (vide)");
    return;
  }
  keys.forEach((key) => this.logToScreen(`\uD83D\uDCE6 ${key} = ${localStorage.getItem(key)}`));
};



  handleNewICECandidate = async (data) => {
    if (!data.candidate) return;

    this.logToScreen(`\uD83E\uDDCA ICE re\u00E7u: ${data.candidate.candidate ?? "?"}`);

    if (!this.peerConnection || !this.peerConnection.remoteDescription) {
      this.pendingCandidates.push(data.candidate);
      return;
    }

    try {
      const IceCandidate = this.activeRTC ? this.activeRTC.IceCandidate : RTCIceCandidate;
      const candidate = this.nativeCallMediaActive
        ? data.candidate
        : new IceCandidate(data.candidate);
      await this.peerConnection.addIceCandidate(candidate);
    } catch (error) {
      const errData = this.serializeError(error);
      this.logToScreen(`\u274C ${errData.name} (code:${errData.code}) \u2014 ${errData.message}`);
    }
  };

  processPendingCandidates = async () => {
    if (this.pendingCandidates.length > 0) {
      const IceCandidate = this.activeRTC
        ? this.activeRTC.IceCandidate
        : RTCIceCandidate;
      for (const candidate of this.pendingCandidates) {
        try {
          await this.peerConnection.addIceCandidate(
            this.nativeCallMediaActive ? candidate : new IceCandidate(candidate),
          );
        } catch (e) {}
      }
      this.pendingCandidates = [];
    }
  };


    /* =========================================================
   DEBUG \u2014 Affichage du localStorage \u00E0 l'\u00E9cran
========================================================= */

  showLocalStorageOnScreen = () => {
    // 1. R\u00E9cup\u00E9ration de toutes les donn\u00E9es du localStorage
    const data = {};
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      data[key] = localStorage.getItem(key);
    }

    // 2. Cr\u00E9ation du panneau d'affichage s'il n'existe pas d\u00E9j\u00E0
    let box = document.getElementById("storage-debug-box");
    if (!box) {
      box = document.createElement("div");
      box.id = "storage-debug-box";
      box.style.cssText =
        "position:fixed;bottom:10px;left:10px;right:10px;max-height:35vh;overflow-y:auto;" +
        "background:rgba(0,0,0,0.85);color:#0f0;font-size:12px;font-family:monospace;" +
        "padding:8px;border-radius:8px;z-index:9999;white-space:pre-wrap;";
      document.body.appendChild(box);
    }

    // 3. Construction du texte \u00E0 afficher
    let text = `\uD83D\uDCE6 localStorage [${new Date().toLocaleTimeString()}]\n`;
    const keys = Object.keys(data);
    if (keys.length === 0) {
      text += "(vide)";
    } else {
      keys.forEach((key) => {
        text += `${key} = ${data[key]}\n`;
      });
    }

    box.textContent = text; // remplace le contenu \u00E0 chaque appel
  };

  /* =========================================================
   4. RECONNEXION ICE
========================================================= */

  restartIceSession = async () => {
    if (!this.peerConnection || !this.targetUserId) return;

    try {
      this.isRestartingIce = true;
      if (typeof this.peerConnection.restartIce === "function") {
        this.peerConnection.restartIce();
      }

      const offer = await this.peerConnection.createOffer({ iceRestart: true });
      await this.peerConnection.setLocalDescription(offer);

      this.sendSignal({
        type: "restart-offer",
        targetId: this.targetUserId,
        offer: offer,
      });
    } catch (error) {
      this.isRestartingIce = false;
    }
  };

  handleRestartOffer = async (data) => {
    if (!this.peerConnection) return;

    try {
      const SessionDescription = this.activeRTC
        ? this.activeRTC.SessionDescription
        : RTCSessionDescription;
      await this.peerConnection.setRemoteDescription(
        new SessionDescription(data.offer),
      );
      await this.processPendingCandidates();

      const answer = await this.peerConnection.createAnswer();
      await this.peerConnection.setLocalDescription(answer);

      this.sendSignal({
        type: "answer-call",
        targetId: this.targetUserId,
        answer: answer,
      });
    } catch (e) {}
  };

  /* =========================================================
   5. NETTOYAGE
========================================================= */

  clearNativeCallNotification = () => {
    if (!this.currentNotId) return;
    if (!(
      this.isIOS() &&
      this.push &&
      typeof this.push.clearNotification === "function"
    )) {
      return;
    }
    const notIdToClear = this.currentNotId;
    this.push.clearNotification(
      Number(notIdToClear),
      () => console.log("\u2705 Notification native supprim\u00E9e"),
      (err) => console.warn("\u26A0\uFE0F \u00C9chec suppression notification native :", err),
    );
  };

  hangUp = (sendSignalToPeer = true) => {
    // iOS: Terminer appel CallKit (auparavant seulement dans this.rejectCall,
    // ce qui laissait l'interface native ouverte quand on raccrochait
    // un appel d\u00E9j\u00E0 accept\u00E9 au lieu de le refuser)
    if (this.isIOS() && cordova.plugins && cordova.plugins.CordovaCall) {
      try {
        cordova.plugins.CordovaCall.endCall();
      } catch (e) {}
    }

    // IMPORTANT : Si on est dans un appel de groupe bascul\u00E9 vers 1-\u00E0-1,
    // il faut quitter l'appel de groupe proprement pour nettoyer tous les \u00E9tats
    if (this.groupRoomId && this.groupDowngradingToOneToOne) {
      console.log("\uD83D\uDD04 [HANGUP] Appel de groupe bascul\u00E9 vers 1-\u00E0-1 : quitter l'appel de groupe");
      this.groupDowngradingToOneToOne = false;
      this.leaveGroupCall("Appel termin\u00E9");
      return;
    }

    // Arr\u00EAter le partage d'\u00E9cran avant de nettoyer
    if (this.isScreenSharing) {
      console.log("[SCREEN] hangUp: arr\u00EAt du partage d'\u00E9cran");
      if (this.screenStream) {
        this.screenStream.getTracks().forEach((track) => track.stop());
        this.screenStream = null;
      }
      this.isScreenSharing = false;
      this._cameraTrackBackup = null;
    }

    if (sendSignalToPeer && this.targetUserId) {
      this.sendSignal({
        type: "call-end",
        targetId: this.targetUserId,
      });
    }

    // Android: Lib\u00E9rer le p\u00E9riph\u00E9rique audio de communication
    if (this.isAndroid() && window.cordova && cordova.exec) {
      cordova.exec(
        () => console.log("\u2705 [HANGUP] clearRoute OK"),
        (err) => console.warn("\u26A0\uFE0F [HANGUP] clearRoute error:", err),
        "AudioRoutePlugin",
        "clearRoute",
        [],
      );
    }

    // Masquer l'UI d'abord (\u00E9vite flash / \u00E9cran noir), puis lib\u00E9rer les m\u00E9dias
    this.closeInterfaces();
    this.cleanCallState();
    
    // IMPORTANT : S'assurer que le bouton d'appel est d\u00E9sactiv\u00E9
    this.toggleCallButtons(false);
    this.targetUserId = null;
    this.peerConnection = null;
    this.localStream = null;
    this.isVideoCall = false;
    this.toggleCallButtons(false);
    this.updateStatus("En ligne");
    this.closeNativeIncomingCallScreenIfNeeded();
  };

  // Alias attendu par le bouton fl\u00E8che-retour de interface-1 :
  // pendant un appel, "retour" doit raccrocher, pas juste masquer l'\u00E9cran.
  closeInterface = () => {
    this.hangUp();
  };

  cleanCallState = () => {
    this.clearNativeCallNotification();

    if (window.Objets3D && window.Objets3D.estActif()) {
      const sourceTrack = window.Objets3D.pisteSource();
      window.Objets3D.desactiver();
      if (sourceTrack && !this.localStream?.getTracks().includes(sourceTrack)) {
        sourceTrack.stop();
      }
    }
    this.objet3DActif = null;

    if (this.localStream) {
      this.localStream.getTracks().forEach((track) => track.stop());
      this.localStream = null;
    }
    if (
      this.nativeCallMediaActive ||
      this.nativeCallMediaStarting ||
      this.nativeCallPreviewActive ||
      this.nativeCallPreviewStarting
    ) {
      this.stopNativeCallMedia().catch((error) => {
        console.error("Échec de l’arrêt du média natif :", error);
      });
    } else {
      this.setNativeCallMediaUi(false);
    }

    const localVideo = document.getElementById("local-video");
    const remoteVideo = document.getElementById("remote-video");
    if (localVideo) localVideo.srcObject = null;
    if (remoteVideo) remoteVideo.srcObject = null;
    this.remoteStreamRef = null;
    this.videosSwapped = false;
    this.wasSwappedBeforeShare = false;
    ["remoteAudio", "remote-audio"].forEach((id) => {
      const el = document.getElementById(id);
      if (el) {
        try {
          el.pause();
        } catch (e) {}
        el.srcObject = null;
      }
    });

    if (this.peerConnection) {
      try {
        this.peerConnection.close();
      } catch (e) {}
      this.peerConnection = null;
    }
    // Nettoyer aussi l'ancien peerConnection de transition s'il existe
    if (this._oldPeerConnection) {
      this.closePeerConnectionSilently(this._oldPeerConnection);
      this._oldPeerConnection = null;
    }
    this.activeRTC = null;

    this.stopTimer();
    this.stopVibration();

    this.pendingOffer = null;
    this.currentCallId = null;
    this.currentNotId = null;
    this.targetUserId = null;
    this.pendingCandidates = [];
    this.autoAcceptOnOffer = false;
    this._acceptInProgress = false;
    this.isRestartingIce = false;
    this.isVideoCall = false;
    this.isCameraOff = false;
    this.isMuted = false;
    this.remoteMicMuted = false;
    this.remoteCameraOff = false;
    this.isScreenSharing = false;
    this.screenStream = null;
    this._cameraTrackBackup = null;
    this.remoteScreenSharing = false;
    this.shareFillMode = false;
    this.applyScreenShareUI();
    this.updateMicUI();
    document
      .querySelectorAll(".js-remote-mute-badge")
      .forEach((badge) => badge.classList.remove("show"));
    document
      .querySelectorAll(".js-remote-camera-badge")
      .forEach((badge) => badge.classList.remove("show"));

    // Reset video call states
    this.setCallingState(false);
    this.setIncomingVideoState(false);
    this.resetControlsVisibility();
    this.resetPipPosition();
    this.resetIncomingCameraToggleUI();
    this.cancelControlsAutoHide();

    // R\u00E9afficher le placeholder de la vid\u00E9o distante
    const placeholder = document.querySelector(".remote-video-placeholder");
    if (placeholder) placeholder.classList.remove("hidden");
    this.hideCallToast();
    this.isFrontCamera = true;
    this.isSwitchingCamera = false;
    this.isRenegotiating = false;
    this.isSpeakerOn = true;
    this.toggleCallControlButtons(true);

    const switchCameraBtn = document.getElementById("btn-switch-camera");
    if (switchCameraBtn) switchCameraBtn.disabled = false;

    localStorage.removeItem("pending_call_id");
  };

  // Confirmation locale br\u00E8ve d'une action sur SON PROPRE micro/cam\u00E9ra (ex: "Micro coup\u00E9") \u2014
  // \u00E0 ne pas confondre avec les badges .remote-status-badge, qui signalent l'\u00E9tat du
  // CORRESPONDANT. R\u00E9initialis\u00E9 un appel plus t\u00F4t, un d\u00E9clenchement rapproch\u00E9 (ex: micro puis
  // cam\u00E9ra coup\u00E9s coup sur coup) remplace simplement le message affich\u00E9.
  showCallToast = (message) => {
    const toast = document.getElementById("call-toast");
    if (!toast) return;
    toast.textContent = message;
    toast.classList.add("show");
    clearTimeout(this.callToastTimer);
    this.callToastTimer = setTimeout(
      () => toast.classList.remove("show"),
      1800,
    );
  };

  hideCallToast = () => {
    clearTimeout(this.callToastTimer);
    const toast = document.getElementById("call-toast");
    if (toast) toast.classList.remove("show");
  };

  toggleMicrophone = () => {
    if (!this.localStream) return;
    const audioTrack = this.localStream.getAudioTracks()[0];
    if (!audioTrack) return;

    this.isMuted = !this.isMuted;
    audioTrack.enabled = !this.isMuted;
    this.updateMicUI();
    if (this.isMuted) this.showCallToast("Micro coup\u00E9");

    if (this.targetUserId) {
      this.sendSignal({
        type: "peer-mic-state",
        targetId: this.targetUserId,
        muted: this.isMuted,
      });
    }
  };

  // Avertit l'autre partie d'une coupure/r\u00E9activation du micro (relais "peer-mic-state" c\u00F4t\u00E9
  // serveur, voir serveurios.js). Chaque camp affiche un badge quand SON correspondant est
  // coup\u00E9 \u2014 ind\u00E9pendant de son propre \u00E9tat de micro.
  handleRemoteMicState = (data) => {
    this.remoteMicMuted = !!data.muted;
    document.querySelectorAll(".js-remote-mute-badge").forEach((badge) => {
      badge.classList.toggle("show", !!data.muted);
    });
    this.updateNativeCallRoom();
  };

  handleRemoteCameraState = (data) => {
    this.remoteCameraOff = !!data.cameraOff;
    document.querySelectorAll(".js-remote-camera-badge").forEach((badge) => {
      badge.classList.toggle("show", !!data.cameraOff);
    });
    this.updateNativeCallRoom();
  };

  // Avertit l'autre partie d'une coupure/r\u00E9activation de SA cam\u00E9ra (m\u00EAme m\u00E9canisme que
  // sendCameraState -> peer-camera-state, sym\u00E9trique de peer-mic-state pour le micro).
  sendCameraState = () => {
    if (this.targetUserId) {
      this.sendSignal({
        type: "peer-camera-state",
        targetId: this.targetUserId,
        cameraOff: this.isCameraOff,
      });
    }
  };

  // Le micro existe dans deux interfaces (appel audio et appel vid\u00E9o) : on met \u00E0 jour toutes
  // les copies (un id HTML ne peut d\u00E9signer qu'un seul \u00E9l\u00E9ment, d'o\u00F9 les classes js-mic-*).
  updateMicUI = () => {
    document
      .querySelectorAll(".js-mic-btn")
      .forEach((btn) => btn.classList.toggle("active-mute", this.isMuted));
    document.querySelectorAll(".js-mic-icon").forEach((icon) => {
      icon.className = this.isMuted
        ? "fa-solid fa-microphone-slash js-mic-icon"
        : "fa-solid fa-microphone js-mic-icon";
    });
    document.querySelectorAll(".js-mic-label").forEach((label) => {
      label.textContent = this.isMuted
        ? label.dataset.labelMuted || "Activer le micro"
        : label.dataset.labelOn || "D\u00E9sactiver le micro";
    });
  };

  // Android: Gestion AudioRoute

  // =========================================================
// Android: Gestion AudioRoute (style WhatsApp)
// =========================================================

  getAudioRoutes = () => {
    return new Promise((resolve) => {
      if (!window.cordova || !cordova.exec) {
        console.warn("\u26A0\uFE0F getAudioRoutes: pas de cordova");
        resolve({ routes: ["earpiece", "speaker"], current: this.currentAudioRoute || "earpiece" });
        return;
      }
      cordova.exec(
        (result) => {
          console.log("\u2705 getAudioRoutes:", result);
          resolve(result);
        },
        (err) => {
          console.error("\u274C getAudioRoutes FAILED (plugin non charg\u00E9?):", err);
          resolve({ routes: ["earpiece", "speaker"], current: this.currentAudioRoute || "earpiece" });
        },
        "AudioRoutePlugin",
        "getRoutes",
        [],
      );
    });
  };

  setAudioRoute = (route) => {
    return new Promise((resolve) => {
      console.log("\uD83D\uDD0A [JS] setAudioRoute demand\u00E9:", route);
      if (!window.cordova || !cordova.exec) {
        // Mode navigateur : simuler le changement
        this.currentAudioRoute = route;
        this.isSpeakerOn = route === "speaker";
        this.updateAudioRouteIcon();
        resolve(route);
        return;
      }

      // V\u00E9rifier si le plugin existe
      if (!cordova.plugins || !cordova.plugins.AudioRoutePlugin) {
        console.warn("\u26A0\uFE0F [JS] AudioRoutePlugin non disponible, simulation locale");
        this.currentAudioRoute = route;
        this.isSpeakerOn = route === "speaker";
        this.updateAudioRouteIcon();
        resolve(route);
        return;
      }

      cordova.exec(
        (realRoute) => {
          // Android retourne la route R\u00C9ELLEMENT active (pas la route demand\u00E9e)
          console.log("\u2705 [JS] setAudioRoute - route r\u00E9elle confirm\u00E9e par Android:", realRoute);
          this.currentAudioRoute = realRoute || route;
          this.isSpeakerOn = this.currentAudioRoute === "speaker";
          this.updateAudioRouteIcon();

          // Si la route demand\u00E9e != route r\u00E9elle, c'est un probl\u00E8me
          if (realRoute !== route) {
            console.warn("\u26A0\uFE0F [JS] Incoh\u00E9rence: demand\u00E9=" + route + " r\u00E9el=" + realRoute);
          }

          resolve(realRoute);
        },
        (err) => {
          console.error("\u274C [JS] setAudioRoute FAILED:", err);
          // En cas d'erreur, on continue quand m\u00EAme avec une simulation locale
          console.warn("\u26A0\uFE0F [JS] Utilisation de fallback local pour la route audio");
          this.currentAudioRoute = route;
          this.isSpeakerOn = route === "speaker";
          this.updateAudioRouteIcon();
          resolve(route);
        },
        "AudioRoutePlugin",
        "setRoute",
        [route],
      );
    });
  };

  // \u00C9coute les changements automatiques (Bluetooth connect\u00E9/d\u00E9connect\u00E9)
  startAudioRouteListening = () => {
    if (!window.cordova || !cordova.exec) {
      console.warn("\u26A0\uFE0F AudioRoute: cordova.exec indisponible");
      return;
    }

    console.log("\uD83C\uDFA7 D\u00E9marrage \u00E9coute AudioRoutePlugin...");
    cordova.exec(
      (data) => {
        // data = { route, bluetoothAvailable, event }
        console.log("\uD83D\uDD04 AudioRoute event:", data);
        if (!data) return;

        if (data.route) {
          this.currentAudioRoute = data.route;
          this.isSpeakerOn = data.route === "speaker";
          this.updateAudioRouteIcon();
        }

        // Si le menu est ouvert et que Bluetooth appara\u00EEt/dispara\u00EEt \u2192 rafra\u00EEchir la liste
        const menu = document.getElementById("audio-route-menu");
        if (
          menu &&
          menu.classList.contains("open") &&
          (data.event === "bluetooth_added" || data.event === "bluetooth_removed")
        ) {
          menu.classList.remove("open");
          this.toggleAudioRouteMenu();
        }
      },
      (err) => console.warn("\u26A0\uFE0F AudioRoute listening error:", err),
      "AudioRoutePlugin",
      "startListening",
      [],
    );
  };

  

  // Ferme le menu audio si on clique ailleurs
  _closeAudioRouteMenuOnOutside = (e) => {
    const menu = document.getElementById("audio-route-menu");
    const btn = document.getElementById("btn-audio-route");
    if (!menu || !menu.classList.contains("open")) return;
    if (menu.contains(e.target) || (btn && btn.contains(e.target))) return;
    menu.classList.remove("open");
    document.removeEventListener("click", this._closeAudioRouteMenuOnOutside, true);
  };

  toggleAudioRouteMenu = async () => {
    const menu = document.getElementById("audio-route-menu");
    if (!menu) return;

    // Si d\u00E9j\u00E0 ouvert \u2192 fermer
    if (menu.classList.contains("open")) {
      menu.classList.remove("open");
      document.removeEventListener("click", this._closeAudioRouteMenuOnOutside, true);
      return;
    }

    const { routes, current } = await this.getAudioRoutes();
    this.currentAudioRoute = current || "earpiece";
    this.updateAudioRouteIcon();

    menu.innerHTML = "";

    (routes || ["earpiece", "speaker"]).forEach((route) => {
      const item = document.createElement("div");
      const isActive = route === this.currentAudioRoute;
      item.className = "audio-route-item" + (isActive ? " active" : "");

      item.innerHTML = `
        <i class="${CallManager.ROUTE_ICONS[route] || "fa-solid fa-volume-high"}"></i>
        <span>${CallManager.ROUTE_LABELS[route] || route}</span>
        ${isActive ? '<i class="fa-solid fa-check route-check"></i>' : ""}
      `;

      item.onclick = async (ev) => {
        ev.stopPropagation();
        const realRoute = await this.setAudioRoute(route);
        // this.currentAudioRoute est d\u00E9j\u00E0 mis \u00E0 jour par setAudioRoute avec la route r\u00E9elle
        this.isSpeakerOn = this.currentAudioRoute === "speaker";
        this.updateAudioRouteIcon();
        menu.classList.remove("open");
        document.removeEventListener("click", this._closeAudioRouteMenuOnOutside, true);
      };

      menu.appendChild(item);
    });

    menu.classList.add("open");

    // Fermer au clic ext\u00E9rieur (apr\u00E8s un micro-d\u00E9lai pour ne pas fermer imm\u00E9diatement)
    setTimeout(() => {
      document.addEventListener("click", this._closeAudioRouteMenuOnOutside, true);
    }, 50);
  };

  updateAudioRouteIcon = () => {
    const icon = document.getElementById("audio-route-icon");
    const btn = document.getElementById("btn-audio-route");
    const route = this.currentAudioRoute || "earpiece";

    if (icon) {
      icon.className =
        CallManager.ROUTE_ICONS[route] || "fa-brands fa-bluetooth-b";
    }

    // Style WhatsApp : bouton blanc quand ce n'est pas l'\u00E9couteur
    if (btn) {
      if (route === "earpiece") {
        btn.classList.remove("audio-active");
      } else {
        btn.classList.add("audio-active");
      }
    }
  };

  // Gestion haut-parleur (Android + iOS)
  toggleSpeaker = async () => {
    this.isSpeakerOn = !this.isSpeakerOn;

    if (this.isAndroid()) {
      // Android: Utiliser AudioRoutePlugin
      const newRoute = this.isSpeakerOn ? "speaker" : "earpiece";
      await this.setAudioRoute(newRoute);
      this.currentAudioRoute = newRoute;
    } else if (this.isIOS() && typeof activerAudioSessionIOS === "function") {
      // iOS: Utiliser activerAudioSessionIOS
      activerAudioSessionIOS(this.isSpeakerOn ? "speaker" : "receiver");
    }

    const speakerIcon = document.getElementById("speaker-icon");
    const btn = document.getElementById("btn-toggle-speaker");

    if (this.isSpeakerOn) {
      if (speakerIcon) speakerIcon.className = "fa-solid fa-volume-high";
      if (btn) btn.classList.remove("disabled");
    } else {
      if (speakerIcon) speakerIcon.className = "fa-solid fa-volume-low";
      if (btn) btn.classList.add("disabled");
    }
  };

  /* =========================================================
   6. UI & TIMERS
========================================================= */

  updateStatus = (message) => {
    const statusElement = document.querySelectorAll(".status-bar");
    for (let i = 0; i < statusElement.length; i++) {
      statusElement[i].innerText = message;
    }
    const homeStatus = document.getElementById("status");
    if (homeStatus) {
      const label = homeStatus.querySelector(".status-label");
      if (label) label.textContent = message;
      homeStatus.classList.toggle("is-connected", /^(en ligne|connect\u00E9)$/i.test(message.trim()));
    }
  };

  // Active/d\u00E9sactive les boutons de contr\u00F4le d'appel (micro, cam\u00E9ra, switch cam\u00E9ra,
  // haut-parleur) c\u00F4t\u00E9 appelant. Utilis\u00E9 pour les garder d\u00E9sactiv\u00E9s tant que
  // l'appel\u00E9 n'a pas encore accept\u00E9 l'appel (bouton raccrocher non concern\u00E9,
  // il doit rester utilisable pour annuler l'appel en cours).
  toggleCallControlButtons = (enabled) => {
    // Boutons vid\u00E9o (ids stables dans interface-3)
    const ids = [
      "btn-toggle-mic",
      "btn-toggle-camera",
      "btn-switch-camera",
      "btn-toggle-speaker",
    ];
    ids.forEach((id) => {
      const btn = document.getElementById(id);
      if (!btn) return;
      btn.disabled = !enabled;
      if (enabled) {
        btn.classList.remove("disabled");
      } else {
        btn.classList.add("disabled");
      }
    });

    // Tous les boutons micro (classes js-mic-btn : audio + vid\u00E9o)
    document.querySelectorAll(".js-mic-btn").forEach((btn) => {
      btn.disabled = !enabled;
      if (enabled) {
        btn.classList.remove("disabled");
      } else {
        btn.classList.add("disabled");
      }
    });

    // Interface d'appel audio (interface-1) : les boutons "Audio", "Vid\u00E9o",
    // "Plus" et "Partager" n'ont pas d'id dans le HTML de r\u00E9f\u00E9rence (qu'on ne
    // modifie pas), donc on les cible par leur position dans le panneau de
    // contr\u00F4le. Le bouton "Terminer" (classe .hangup) est explicitement exclu
    // pour rester utilisable et permettre d'annuler l'appel en cours.
    if (this.interfaceSender) {
      const audioPanelButtons = this.interfaceSender.querySelectorAll(
        ".control-panel button:not(.hangup)",
      );
      audioPanelButtons.forEach((btn) => {
        btn.disabled = !enabled;
        if (enabled) {
          btn.classList.remove("disabled");
        } else {
          btn.classList.add("disabled");
        }
      });
    }
  };

  toggleCallButtons = (inCall) => {
    const callButton = document.getElementById("btn-call");
    if (callButton) callButton.disabled = inCall;

    const hangupButton = document.getElementById("btn-hangup");
    if (hangupButton) hangupButton.disabled = !inCall;
  };

  // Emp\u00EAche l'\u00E9cran de se verrouiller le temps d'un appel (audio ou vid\u00E9o), via
  // cordova-plugin-insomnia (fonctionne sur iOS et Android). Activ\u00E9/d\u00E9sactiv\u00E9 depuis
  // showInterface()/closeInterfaces(), seuls points de passage communs \u00E0 l'ouverture et \u00E0 la
  // fermeture de toute interface d'appel (entrant, sortant, audio, vid\u00E9o).
  setScreenKeptAwake = (enabled) => {
    const insomnia = window.plugins && window.plugins.insomnia;
    if (!insomnia) return;

    const onError = (err) =>
      console.warn("\u26A0\uFE0F [setScreenKeptAwake] erreur:", err);
    if (enabled) {
      insomnia.keepAwake(() => {}, onError);
    } else {
      insomnia.allowSleepAgain(() => {}, onError);
    }
  };

  showInterface = (activeInterface) => {
    // \u2705 FIX "aucune image ne s'affiche" : on ne bascule QUE l'affichage des
    // \u00E9crans ici (hideAllInterfaces), on ne touche plus aux <video>. Avant ce
    // correctif, showInterface() appelait closeInterfaces() \u2014 qui remet
    // syst\u00E9matiquement local-video/remote-video.srcObject \u00E0 null et les passe
    // en display:none \u2014 \u00C0 CHAQUE changement d'\u00E9cran, y compris celui qui bascule
    // VERS l'appel vid\u00E9o lui-m\u00EAme. R\u00E9sultat : initMediaAndPeer() attachait bien
    // le flux cam\u00E9ra local \u00E0 <video id="local-video">, mais l'appel \u00E0
    // showInterface(this.interfaceVideo) qui suit imm\u00E9diatement (dans makeCall,
    // acceptCall, handleCallAnswered...) l'effa\u00E7ait aussit\u00F4t. closeInterfaces()
    // reste utilis\u00E9 tel quel \u2014 mais uniquement au raccrochage (hangUp/rejectCall),
    // o\u00F9 ce nettoyage complet des flux est r\u00E9ellement voulu.
    this.hideAllInterfaces();
    if (activeInterface) activeInterface.classList.add("active");
    this.setScreenKeptAwake(!!activeInterface);

    if (activeInterface === this.interfaceVideo) {
      const localV = document.getElementById("local-video");
      const remoteV = document.getElementById("remote-video");
      if (localV) localV.style.display = "";
      if (remoteV) remoteV.style.display = "";
      document.body.classList.add("video-call-active");

      // fixed uniquement pendant l'appel vid\u00E9o (\u00E9vite rectangle noir apr\u00E8s hangUp)
      const localWrap = document.querySelector(".local-video-wrapper");
      if (localWrap) {
        localWrap.style.position = "fixed";
        localWrap.style.zIndex = "9999";
        localWrap.style.touchAction = "none";
      }

      // Initialiser le toggle des contr\u00F4les pour l'appel vid\u00E9o
      this.initControlsToggle();
    } else {
      document.body.classList.remove("video-call-active");
      // Repart d'un style propre si jamais on quitte l'\u00E9cran vid\u00E9o sans
      // raccrocher (closeInterfaces() ne le fait plus pour nous ici).
      const localWrap = document.querySelector(".local-video-wrapper");
      if (localWrap) localWrap.style.cssText = "";
    }

    if (
      activeInterface === this.interfaceVideo &&
      this.isIOS() &&
      cordova.plugins &&
      cordova.plugins.iosrtc
    ) {
      cordova.plugins.iosrtc.refreshVideos();
      setTimeout(() => cordova.plugins.iosrtc.refreshVideos(), 300);
    }
  };

  // Ferme uniquement les \u00E9crans (retire .active) \u2014 sans toucher aux flux vid\u00E9o.
  // Utilis\u00E9 par showInterface() \u00E0 chaque changement d'\u00E9cran normal.
  hideAllInterfaces = () => {
    document.querySelectorAll(".view-container").forEach((el) => {
      el.classList.remove("active");
    });
  };

  // Nettoyage COMPLET (\u00E9crans + flux vid\u00E9o) : r\u00E9serv\u00E9 \u00E0 la fin d'appel r\u00E9elle
  // (hangUp/rejectCall) \u2014 ne plus appeler depuis showInterface().

  closeInterfaces = () => {
    this.interfaceReceiver =
      this.interfaceReceiver || document.getElementById("interface-2");
    this.interfaceSender =
      this.interfaceSender || document.getElementById("interface-1");
    this.interfaceVideo =
      this.interfaceVideo || document.getElementById("interface-3");

    // 1) Masquer les <video> AVANT de retirer .active (iosrtc + flash noir)
    ["local-video", "remote-video"].forEach((id) => {
      const v = document.getElementById(id);
      if (!v) return;
      try {
        v.pause();
      } catch (e) {}
      v.srcObject = null;
      v.removeAttribute("src");
      v.style.display = "none";
      try {
        v.load();
      } catch (e) {}
    });

    // 2) Reset complet des styles inline de la mini-vid\u00E9o (fixed / z-index)
    const localWrap = document.querySelector(".local-video-wrapper");
    if (localWrap) {
      localWrap.style.cssText = "";
    }

    // 3) Fermer tous les overlays
    document.querySelectorAll(".view-container").forEach((el) => {
      el.classList.remove("active");
    });
    document.body.classList.remove("video-call-active");
    this.setScreenKeptAwake(false);

    // 4) iosrtc : refresh apr\u00E8s masquage
    if (
      this.isIOS() &&
      window.cordova &&
      cordova.plugins &&
      cordova.plugins.iosrtc
    ) {
      try {
        cordova.plugins.iosrtc.refreshVideos();
      } catch (e) {}
      setTimeout(() => {
        try {
          cordova.plugins.iosrtc.refreshVideos();
        } catch (e) {}
      }, 120);
    }
  };

  startTimer = () => {
    let secondes = 0;
    if (this.timerInterval) return;

    this.timerInterval = setInterval(() => {
      secondes++;
      const h = String(Math.floor(secondes / 3600)).padStart(2, "0");
      const m = String(Math.floor((secondes % 3600) / 60)).padStart(2, "0");
      const s = String(secondes % 60).padStart(2, "0");

      const timerElement = document.getElementById("timer");
      const timerVideo = document.getElementById("timer-video");
      if (timerElement) timerElement.textContent = `${h}:${m}:${s}`;
      if (timerVideo) timerVideo.textContent = `${h}:${m}:${s}`;
    }, 1000);
  };

  stopTimer = () => {
    clearInterval(this.timerInterval);
    this.timerInterval = null;
    const timerElement = document.getElementById("timer");
    const timerVideo = document.getElementById("timer-video");
    if (timerElement) timerElement.textContent = "00:00:00";
    if (timerVideo) timerVideo.textContent = "00:00:00";
  };

  toggleCamera = async () => {
    // Cas 1: on a d\u00E9j\u00E0 une piste vid\u00E9o locale
    if (this.localStream && this.localStream.getVideoTracks().length > 0) {
      const videoTrack = this.localStream.getVideoTracks()[0];
      this.isCameraOff = !this.isCameraOff;
      videoTrack.enabled = !this.isCameraOff;
      this.updateCameraIcon();
      this.sendCameraState();
      if (this.isCameraOff) this.showCallToast("Cam\u00E9ra coup\u00E9e");

      // \u26A0\uFE0F Contrairement \u00E0 Android/Chromium, iosrtc n'affiche pas d'\u00E9cran noir sur une piste
      // vid\u00E9o d\u00E9sactiv\u00E9e (track.enabled = false) : la vue native continue de peindre la
      // derni\u00E8re image re\u00E7ue, fig\u00E9e. On d\u00E9tache/r\u00E9attache donc le flux de la miniature locale
      // pour forcer l'\u00E9quivalent \u2014 \u00E7a n'a aucun effet sur ce qui est envoy\u00E9 \u00E0 l'interlocuteur
      // (la piste r\u00E9ellement transmise reste celle du this.peerConnection, g\u00E9r\u00E9e s\u00E9par\u00E9ment).
      this.applyVideoLayout(this.videosSwapped);
      this.showLocalVideoPlaceholder(this.isCameraOff);
      return;
    }

    // Cas 2: pas encore de cam\u00E9ra locale
    if (!this.peerConnection || !this.localStream) return;

    // MÉDIA NATIF AUDIO SEUL : l'upgrade audio -> vidéo pendant l'appel
    // demanderait de démarrer la caméra native et de renégocier une connexion
    // native ouverte sans transceiver vidéo. Non supporté : l'appel reste audio.
    if (this.nativeCallMediaActive && this.nativeCallAudioOnly) {
      this.showCallToast("Caméra indisponible pendant un appel audio");
      return;
    }

    try {
      const videoStream = await navigator.mediaDevices.getUserMedia({
        video: CallManager.VIDEO_CONSTRAINTS_1_1,
      });
      const videoTrack = videoStream.getVideoTracks()[0];
      if (!videoTrack) return;

      console.log("\uD83D\uDCF9 Piste vid\u00E9o obtenue, readyState:", videoTrack.readyState);

      this.localStream.addTrack(videoTrack);

      const videoTransceiver = this.peerConnection
        .getTransceivers()
        .find(
          (t) =>
            t.receiver && t.receiver.track && t.receiver.track.kind === "video",
        );

      if (videoTransceiver) {
        await videoTransceiver.sender.replaceTrack(videoTrack);
        // IMPORTANT : passer la direction \u00E0 sendrecv pour envoyer aussi la vid\u00E9o
        videoTransceiver.direction = "sendrecv";
        console.log("\uD83D\uDCF9 Transceiver direction chang\u00E9e en sendrecv");
      } else {
        this.peerConnection.addTrack(videoTrack, this.localStream);
        console.log("\uD83D\uDCF9 Piste vid\u00E9o ajout\u00E9e au peerConnection");
      }

      this.applyVideoLayout(this.videosSwapped);

      this.showLocalVideoPlaceholder(false);
      this.isRenegotiating = true;
      const offer = await this.peerConnection.createOffer();
      await this.peerConnection.setLocalDescription(offer);
      console.log("\uD83D\uDCF9 Offre cr\u00E9\u00E9e avec piste vid\u00E9o, signalingState:", this.peerConnection.signalingState);
      this.sendSignal({
        type: "restart-offer",
        targetId: this.targetUserId,
        offer: offer,
        isVideo: true,
        isVideoUpgrade: true,
      });
      console.log("\uD83D\uDCF9 Cam\u00E9ra activ\u00E9e manuellement, ren\u00E9gociation envoy\u00E9e");

      this.isCameraOff = false;
      this.isVideoCall = true; // S'assurer que isVideoCall est true
      this.updateCameraIcon();
      this.sendCameraState();
    } catch (error) {
      console.error("\u274C Erreur activation cam\u00E9ra :", error);
      this.isRenegotiating = false;
    }
  };

  // Bascule cam\u00E9ra avant <-> arri\u00E8re. Le capteur pr\u00E9c\u00E9dent est lib\u00E9r\u00E9 AVANT d'ouvrir le
  // suivant (Android n'autorise pas deux cam\u00E9ras ouvertes), puis la piste envoy\u00E9e \u00E0
  // l'interlocuteur est remplac\u00E9e \u00E0 chaud (replaceTrack) : pas de ren\u00E9gociation SDP.
  switchCamera = async () => {
    if (this.isSwitchingCamera || !this.localStream) return;
    const button = document.getElementById("btn-switch-camera");
    this.isSwitchingCamera = true;
    if (button) button.disabled = true;

    if (this.nativeCallMediaActive) {
      try {
        const facing = await new Promise((resolve, reject) => {
          window.cordova.plugins.liveHost.flip(resolve, reject);
        });
        this.isFrontCamera = facing === "user";
        this.updateNativeCallRoom();
      } catch (error) {
        console.error("Échec du changement de caméra natif :", error);
        this.showCallToast("Impossible de changer de caméra");
      } finally {
        this.isSwitchingCamera = false;
        if (button) button.disabled = false;
      }
      return;
    }

    const objetARetablir = this.objet3DActif;
    if (objetARetablir) {
      try {
        await this.appliquerObjet3D(null);
      } catch (error) {
        console.warn("[OBJETS3D] Retrait avant bascule caméra impossible", error);
        this.showCallToast("Impossible de retirer l’objet 3D");
        this.isSwitchingCamera = false;
        if (button) button.disabled = false;
        return;
      }
    }
    const oldTrack = this.localStream.getVideoTracks()[0];
    if (!oldTrack) {
      this.isSwitchingCamera = false;
      if (button) button.disabled = false;
      return;
    }

    const openCamera = async (front) => {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { exact: front ? "user" : "environment" } },
      });
      return stream.getVideoTracks()[0];
    };

    const wasFront = this.isFrontCamera;
    const videoSender = this.peerConnection
      ? this.peerConnection
          .getSenders()
          .find((s) => s.track && s.track.kind === "video")
      : null;
    oldTrack.stop();
    this.localStream.removeTrack(oldTrack);

    let newTrack = null;
    try {
      newTrack = await openCamera(!wasFront);
      this.isFrontCamera = !wasFront;
    } catch (error) {
      console.error(
        "\u274C Cam\u00E9ra " + (wasFront ? "arri\u00E8re" : "avant") + " indisponible :",
        error,
      );
      try {
        newTrack = await openCamera(wasFront);
      } catch (restoreError) {
        console.error(
          "\u274C Impossible de rouvrir la cam\u00E9ra d'origine :",
          restoreError,
        );
      }
    }

    try {
      if (newTrack) {
        newTrack.enabled = !this.isCameraOff;
        this.localStream.addTrack(newTrack);

        if (videoSender) await videoSender.replaceTrack(newTrack);
      }
    } catch (error) {
      console.error("\u274C Erreur remplacement piste vid\u00E9o :", error);
    }

    this.applyVideoLayout(this.videosSwapped);
    const localVideo = document.getElementById("local-video");
    if (localVideo) {
      localVideo.play().catch(() => {});
    }
    if (this.isIOS() && cordova.plugins && cordova.plugins.iosrtc) {
      cordova.plugins.iosrtc.refreshVideos();
    }

    if (objetARetablir && newTrack) {
      try {
        await this.appliquerObjet3D(objetARetablir);
      } catch (error) {
        console.warn("[OBJETS3D] Réapplication après bascule caméra impossible", error);
      }
    }
    this.isSwitchingCamera = false;
    if (button) button.disabled = false;
  };

  ouvrirObjets3D = () => {
    if (!window.Objets3D) {
      this.showCallToast("Objets 3D indisponibles");
      return;
    }
    window.Objets3D.afficherSelection(this.objet3DActif, (choix) => {
      this.appliquerObjet3D(choix).catch((error) => {
        console.error("[OBJETS3D] Erreur d’activation", error);
        this.showCallToast("Impossible de charger l’objet 3D");
      });
    });
  };

  appliquerObjet3D = async (nomObjet) => {
    if (!this.localStream) return;
    if (this.nativeCallMediaActive) {
      const groupVideoActive =
        !!this.groupRoomId &&
        this.groupIsVideo &&
        !this.groupDowngradingToOneToOne;
      const videoCallActive = this.isVideoCall || groupVideoActive;
      const cameraOff = groupVideoActive ? this.groupIsCamOff : this.isCameraOff;
      if (nomObjet && (!videoCallActive || cameraOff || this.isScreenSharing)) {
        this.showCallToast(
          !videoCallActive
            ? "Disponible en appel vidéo"
            : cameraOff
              ? "Activez la caméra d’abord"
              : "Désactivez le partage d’écran d’abord",
        );
        return;
      }
      await new Promise((resolve, reject) => {
        window.cordova.plugins.liveHost.face3d(
          { model: nomObjet || "" },
          resolve,
          reject,
        );
      });
      this.objet3DActif = nomObjet || null;
      this.showCallToast(nomObjet ? "Objet 3D activé" : "Objet retiré");
      return;
    }
    if (!window.Objets3D) return;
    const videoSender = this.peerConnection
      ? this.peerConnection.getSenders().find((sender) => sender.track && sender.track.kind === "video")
      : null;

    if (!nomObjet) {
      if (!window.Objets3D.estActif()) {
        this.objet3DActif = null;
        return;
      }
      const cameraTrack = window.Objets3D.pisteSource();
      const processedTrack = this.localStream.getVideoTracks()[0] || null;
      if (videoSender && cameraTrack) await videoSender.replaceTrack(cameraTrack);
      if (processedTrack) this.localStream.removeTrack(processedTrack);
      window.Objets3D.desactiver();
      if (cameraTrack) this.localStream.addTrack(cameraTrack);
      this.objet3DActif = null;
      this.applyVideoLayout(this.videosSwapped);
      this.showCallToast("Objet retiré");
      return;
    }

    if (!this.isVideoCall) {
      this.showCallToast("Disponible en appel vidéo");
      return;
    }
    if (this.isScreenSharing) {
      this.showCallToast("Désactivez le partage d’écran d’abord");
      return;
    }
    if (this.isCameraOff) {
      this.showCallToast("Activez la caméra d’abord");
      return;
    }

    let cameraTrack = this.localStream.getVideoTracks()[0] || null;
    if (window.Objets3D.estActif()) cameraTrack = window.Objets3D.pisteSource() || cameraTrack;
    if (!cameraTrack) {
      this.showCallToast("Caméra indisponible");
      return;
    }

    this.showCallToast("Préparation de l’objet…");
    const processedTrack = await window.Objets3D.appliquer(cameraTrack, nomObjet);
    if (!this.localStream || cameraTrack.readyState !== "live") {
      window.Objets3D.desactiver();
      return;
    }
    const previousTrack = this.localStream.getVideoTracks()[0] || null;
    if (videoSender && videoSender.track !== processedTrack) {
      await videoSender.replaceTrack(processedTrack);
    }
    if (previousTrack && previousTrack !== processedTrack) this.localStream.removeTrack(previousTrack);
    if (!this.localStream.getVideoTracks().includes(processedTrack)) {
      this.localStream.addTrack(processedTrack);
    }
    this.objet3DActif = nomObjet;
    this.applyVideoLayout(this.videosSwapped);
    this.showCallToast("Objet activé");
  };

  updateCameraIcon = () => {
    const cameraIcon = document.getElementById("camera-icon");
    const btn = document.getElementById("btn-toggle-camera");

    if (this.isCameraOff) {
      if (cameraIcon) cameraIcon.className = "fa-solid fa-video-slash";
      if (btn) btn.classList.add("disabled");
    } else {
      if (cameraIcon) cameraIcon.className = "fa-solid fa-video";
      if (btn) btn.classList.remove("disabled");
    }
  };

  showLocalVideoPlaceholder = (show) => {
    const placeholder = document.getElementById("local-video-placeholder");
    if (placeholder) placeholder.style.display = show ? "flex" : "none";
  };

  /* =========================================================
     PARTAGE D'\u00C9CRAN (1-\u00E0-1 et groupe)
  ========================================================= */

  isScreenShareSupported = () => {
    const hasGetDisplayMedia =
      !!(navigator.mediaDevices && typeof navigator.mediaDevices.getDisplayMedia === "function");
    // Android Cordova : getDisplayMedia absent dans la WebView -> plugin natif MediaProjection
    // iOS Cordova : m\u00EAme principe avec ReplayKit
    const hasNativePlugin =
      !!(window.ScreenShareLive &&
         window.cordova &&
         (window.cordova.platformId === "android" || window.cordova.platformId === "ios"));
    console.log("[SCREEN] getDisplayMedia =", hasGetDisplayMedia, "| plugin natif =", hasNativePlugin);
    return hasGetDisplayMedia || hasNativePlugin;
  };

  /**
   * ==========================================================================
   * _useNativeScreenShare - D\u00E9termine si on doit utiliser le plugin natif
   * ==========================================================================
   *
   * V\u00E9rifie si l'application tourne sur Android ou iOS avec le plugin ScreenShareLive.
   *
   * POURQUOI PAS UTILISER getDisplayMedia ?
   * ----------------------------------------
   * \u2022 ANDROID : La WebView Cordova n'expose pas getDisplayMedia (API navigateur)
   * \u2022 iOS : WKWebView peut exposer getDisplayMedia mais le rejette (restriction Apple)
   * \u2022 Le plugin natif est donc n\u00E9cessaire sur mobile
   *
   * @returns {boolean} true si on doit utiliser le plugin natif
   */
  _useNativeScreenShare = () =>
    !!(window.ScreenShareLive &&
       window.cordova &&
       (window.cordova.platformId === "android" || window.cordova.platformId === "ios"));

  /**
   * ==========================================================================
   * _startNativeScreenCapture - D\u00E9marre la capture d'\u00E9cran native
   * ==========================================================================
   *
   * D\u00E9marre la capture d'\u00E9cran via le plugin natif (Android MediaProjection ou iOS ReplayKit)
   * et renvoie un MediaStream pr\u00EAt pour WebRTC.
   *
   * PROCESSUS :
   * ----------
   * 1. Cr\u00E9er un canvas stream via ScreenShareLive.createCanvasStream()
   * 2. D\u00E9marrer la capture native via ScreenShareLive.start()
   * 3. Attendre le message "started" (iOS : apr\u00E8s choix dans le s\u00E9lecteur syst\u00E8me)
   * 4. Chaque frame JPEG re\u00E7ue est dessin\u00E9e sur le canvas
   * 5. Le canvas captureStream cr\u00E9e un MediaStream
   * 6. Renvoyer le MediaStream pour WebRTC replaceTrack()
   *
   * GESTION DES MESSAGES :
   * ---------------------
   * \u2022 "started" - La capture a d\u00E9marr\u00E9 (r\u00E9soudre la Promise)
   * \u2022 "stopped" - La capture a \u00E9t\u00E9 arr\u00EAt\u00E9e (appeler stopScreenShare)
   * \u2022 {type: "frame", jpeg: "..."} - Nouvelle frame disponible (dessiner sur canvas)
   *
   * SP\u00C9CIFICIT\u00C9S iOS :
   * -----------------
   * \u2022 "started" n'arrive qu'\u00E0 la PREMI\u00C8RE frame de l'extension Broadcast
   * \u2022 Cela se produit APR\u00C8S que l'utilisateur a choisi dans le s\u00E9lecteur syst\u00E8me
   * \u2022 Timeout de 60 secondes si aucune frame n'est re\u00E7ue (utilisateur a annul\u00E9)
   * \u2022 Message toast guide l'utilisateur ("Choisissez CallApp Screen Share...")
   *
   * CONFIGURATION :
   * --------------
   * \u2022 maxWidth: 720 - R\u00E9duire la r\u00E9solution pour r\u00E9duire la bande passante
   * \u2022 maxFps: 10 - Limiter \u00E0 10 FPS pour r\u00E9duire la charge CPU
   * \u2022 jpegQuality: 60 - Qualit\u00E9 JPEG 60% (bon compromis qualit\u00E9/taille)
   *
   * @returns {Promise<MediaStream>} MediaStream aliment\u00E9 par les frames d'\u00E9cran
   * @throws {Error} Si la capture \u00E9choue ou est annul\u00E9e
   */
  _startNativeScreenCapture = async () => {
    // Cr\u00E9er un canvas stream (10 FPS)
    const cs = ScreenShareLive.createCanvasStream(10);
    this._screenCanvasStream = cs;

    // iOS : guider l'utilisateur dans le s\u00E9lecteur syst\u00E8me
    if (window.cordova.platformId === "ios") {
      this.showCallToast("Choisissez \u00AB CallApp Screen Share \u00BB puis \u00AB D\u00E9marrer la diffusion \u00BB");
    }

    try {
      // D\u00E9marrer la capture native et attendre "started"
      await new Promise((resolve, reject) => {
        let started = false;

        // Fonction d'annulation (timeout ou erreur)
        const cancel = (reason) => {
          clearTimeout(timer);
          try { ScreenShareLive.stop(() => {}, () => {}); } catch (e) {}
          const err = new Error(reason);
          err.name = "NotAllowedError";
          reject(err);
        };

        // Timeout de 60 secondes (iOS : utilisateur n'a pas choisi dans le s\u00E9lecteur)
        const timer = setTimeout(() => {
          if (!started) cancel("Aucune diffusion d\u00E9marr\u00E9e");
        }, 60000);

        // D\u00E9marrer la capture native
        ScreenShareLive.start(
          { maxWidth: 720, maxFps: 10, jpegQuality: 60 }, // Configuration
          (msg) => {
            // Callback pour les messages du plugin natif
            if (msg === "started") {
              started = true;
              clearTimeout(timer);
              resolve();  // La capture a d\u00E9marr\u00E9 avec succ\u00E8s
              return;
            }
            if (msg === "stopped") {
              // La capture a \u00E9t\u00E9 arr\u00EAt\u00E9e (par l'utilisateur ou le syst\u00E8me)
              if (!started) {
                cancel("Diffusion arr\u00EAt\u00E9e avant d\u00E9marrage");
                return;
              }
              if (this.isScreenSharing) {
                this.stopScreenShare();  // Arr\u00EAt depuis la notification/barre rouge
              }
              return;
            }
            if (msg && msg.type === "frame") {
              // Nouvelle frame disponible : dessiner sur le canvas
              cs.pushJpegBase64(msg.jpeg);
            }
          },
          (err) => {
            // Erreur du plugin natif
            if (!started) {
              clearTimeout(timer);
              reject(err);
            }
          }
        );
      });
    } catch (error) {
      // En cas d'erreur, nettoyer le canvas stream
      try { cs.destroy(); } catch (e) {}
      this._screenCanvasStream = null;
      throw error;
    }

    // Renvoyer le MediaStream pour WebRTC
    return cs.stream;
  };

  canStartScreenShare = () => {
    if (this.groupRoomId || this.groupCreating) {
      if (!this.groupPeers || this.groupPeers.size === 0) {
        this.showCallToast("Aucun participant connect\u00E9 dans le groupe");
        return false;
      }
      if (this.isScreenSharing) {
        this.showCallToast("Partage d'\u00E9cran d\u00E9j\u00E0 actif");
        return false;
      }
      if (!this.isScreenShareSupported()) {
        this.showCallToast("Partage d'\u00E9cran non support\u00E9 sur cet appareil");
        return false;
      }
      return true;
    }
    if (!this.peerConnection) {
      this.showCallToast("Aucun appel en cours");
      return false;
    }
    if (this.isScreenSharing) {
      this.showCallToast("Partage d'\u00E9cran d\u00E9j\u00E0 actif");
      return false;
    }
    if (!this.isScreenShareSupported()) {
      this.showCallToast("Partage d'\u00E9cran non support\u00E9 sur cet appareil");
      return false;
    }
    return true;
  };

  ensureVideoBeforeScreenShare = async () => {
    console.log("[SCREEN] ensureVideoBeforeScreenShare()");
    // MÉDIA NATIF AUDIO SEUL : pas d'upgrade caméra possible (moteur natif
    // démarré sans caméra) — le partage d'écran est refusé dans ce cas.
    if (this.nativeCallMediaActive && this.nativeCallAudioOnly) {
      this.showCallToast("Partage d'écran indisponible pendant un appel audio");
      return false;
    }
    if (this.isVideoCall && this.localStream && this.localStream.getVideoTracks().length > 0) {
      console.log("[SCREEN] Cam\u00E9ra d\u00E9j\u00E0 active, pas besoin d'upgrade");
      return true;
    }

    try {
      console.log("[SCREEN] Upgrade audio vers vid\u00E9o pour partage d'\u00E9cran");
      this.showCallToast("Activation de la cam\u00E9ra...");
      const videoStream = await navigator.mediaDevices.getUserMedia({
        video: CallManager.VIDEO_CONSTRAINTS_1_1,
      });
      const videoTrack = videoStream.getVideoTracks()[0];
      if (!videoTrack) {
        this.showCallToast("Impossible d'activer la cam\u00E9ra");
        return false;
      }

      const videoTransceiver = this.peerConnection.getTransceivers().find(
        (t) => t.receiver && t.receiver.track && t.receiver.track.kind === "video"
      );
      const videoSender = this.peerConnection.getSenders().find(
        (sender) => sender.track && sender.track.kind === "video"
      );
      if (videoSender) {
        await videoSender.replaceTrack(videoTrack);
      } else if (videoTransceiver) {
        await videoTransceiver.sender.replaceTrack(videoTrack);
        videoTransceiver.direction = "sendrecv";
      } else {
        this.peerConnection.addTrack(videoTrack, this.localStream);
      }
      if (!this.localStream.getVideoTracks().includes(videoTrack)) this.localStream.addTrack(videoTrack);

      this.applyVideoLayout(this.videosSwapped);

      this.showLocalVideoPlaceholder(false);
      this.isRenegotiating = true;
      const offer = await this.peerConnection.createOffer();
      await this.peerConnection.setLocalDescription(offer);
      this.sendSignal({
        type: "restart-offer",
        targetId: this.targetUserId,
        offer: offer,
        isVideo: true,
        isVideoUpgrade: true,
      });

      this.isCameraOff = false;
      this.isVideoCall = true;
      this.updateCameraIcon();
      this.sendCameraState();

      await new Promise((resolve) => setTimeout(resolve, 500));
      this.isRenegotiating = false;
      console.log("[SCREEN] Upgrade vid\u00E9o termin\u00E9 avec succ\u00E8s");
      return true;
    } catch (error) {
      console.error("[SCREEN] Erreur activation cam\u00E9ra pour partage :", error);
      this.showCallToast("Cam\u00E9ra refus\u00E9e ou indisponible");
      this.isRenegotiating = false;
      return false;
    }
  };

  startGroupScreenShare = async () => {
    if (this.nativeCallMediaActive) {
      this.showCallToast("Partage d’écran indisponible avec le flux natif");
      return;
    }
    if (!this.canStartScreenShare()) return;
    try {
      // Le passage audio -> vid\u00E9o est explicite : demander la cam\u00E9ra avant le partage.
      if (!this.groupLocalStream || !this.groupLocalStream.getVideoTracks().length) {
        const confirmed = window.confirm("Pour partager votre \u00E9cran, souhaitez-vous aussi activer votre cam\u00E9ra ?");
        if (!confirmed) return;
        await this.toggleGroupCamera();
        if (!this.groupLocalStream || !this.groupLocalStream.getVideoTracks().length) {
          this.showCallToast("La cam\u00E9ra doit \u00EAtre activ\u00E9e avant le partage");
          return;
        }
      }
      let stream = null;
      if (this._useNativeScreenShare()) {
        const available = await new Promise((resolve) => ScreenShareLive.isAvailable(resolve, () => resolve(false)));
        if (!available) {
          this.showCallToast("Partage d'\u00E9cran non support\u00E9 sur cet appareil");
          return;
        }
        stream = await this._startNativeScreenCapture();
      } else if (navigator.mediaDevices && typeof navigator.mediaDevices.getDisplayMedia === "function") {
        stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
      } else {
        throw new Error("Capture d'\u00E9cran indisponible");
      }
      const track = stream && stream.getVideoTracks()[0];
      if (!track) { if (stream) stream.getTracks().forEach((t) => t.stop()); this.showCallToast("Aucune piste d'\u00E9cran disponible"); return; }
      this._groupScreenBackups.clear();
      for (const [peerId, peer] of this.groupPeers.entries()) {
        if (!peer || !peer.pc) continue;
        let sender = peer.pc.getSenders().find((item) => item.track && item.track.kind === "video");
        if (!sender) sender = peer.pc.getSenders().find((item) => item.track === null && item.kind === "video");
        if (sender) {
          this._groupScreenBackups.set(peerId, sender.track || null);
          await sender.replaceTrack(track);
        } else {
          sender = peer.pc.addTrack(track, stream);
          this._groupScreenBackups.set(peerId, null);
          await this.renegotiateWithPeer(peerId);
        }
      }
      this.screenStream = stream;
      this._groupScreenTrack = track;
      this.isScreenSharing = true;
        // Pendant le partage : disposition canonique (m\u00E9moriser le swap pour la restauration)
        this.wasSwappedBeforeShare = this.videosSwapped;
        this.applyVideoLayout(false);
      // Mettre \u00E0 jour mon propre \u00E9tat de partage d'\u00E9cran
      this.groupPeerStates.set(this.myId, {
        micMuted: this.groupIsMuted,
        camOff: this.groupIsCamOff,
        screenSharing: true
      });
      this.sendGroupSignalToAll({ kind: "state", micMuted: this.groupIsMuted, camOff: this.groupIsCamOff, screenSharing: true });
      this.updateScreenShareUI(true);
      this.renderGroupGrid(); // Recharger la grille pour appliquer le layout
      this.showCallToast("Partage d'\u00E9cran de groupe activ\u00E9");
      track.onended = () => this.stopScreenShare();
    } catch (error) {
      console.error("[SCREEN][GROUP] Erreur partage d'\u00E9cran :", error);
      this.showCallToast(error && error.name === "NotAllowedError" ? "Partage d'\u00E9cran annul\u00E9" : "Impossible de partager l'\u00E9cran en groupe");
    }
  };

  startScreenShare = async () => {
    console.log("[SCREEN] startScreenShare()");
    if (this.groupRoomId || this.groupCreating) return this.startGroupScreenShare();
    if (!this.canStartScreenShare()) return;

    // ====================================================================
    // CHEMIN 1 : NAVIGATEUR (getDisplayMedia natif)
    // ====================================================================
    // Sur PC Chrome/Firefox/Edge, getDisplayMedia fonctionne nativement
    // On utilise le chemin standard sans plugin
    if (!this._useNativeScreenShare() && navigator.mediaDevices && typeof navigator.mediaDevices.getDisplayMedia === "function") {
      console.log("[SCREEN] path=browser (getDisplayMedia natif)");

      const videoReady = await this.ensureVideoBeforeScreenShare();
      if (!videoReady) return;

      try {
        console.log("[SCREEN] Appel getDisplayMedia...");
        this.screenStream = await navigator.mediaDevices.getDisplayMedia({
          video: true,
          audio: false,
        });

        const screenTrack = this.screenStream.getVideoTracks()[0];
        if (!screenTrack) {
          this.showCallToast("Aucune piste vid\u00E9o d'\u00E9cran");
          return;
        }

        const videoSender = this.peerConnection
          .getSenders()
          .find((s) => s.track && s.track.kind === "video");

        if (videoSender && videoSender.track) {
          this._cameraTrackBackup = videoSender.track;
          await videoSender.replaceTrack(screenTrack);
          console.log("[SCREEN] replaceTrack OK");
        } else {
          this.peerConnection.addTrack(screenTrack, this.screenStream);
          console.log("[SCREEN] addTrack OK (pas de sender vid\u00E9o existant)");
        }

        this.isScreenSharing = true;
        // Pendant le partage : disposition canonique (m\u00E9moriser le swap pour la restauration)
        this.wasSwappedBeforeShare = this.videosSwapped;
        this.applyVideoLayout(false);
        // Pas d'aper\u00E7u de sa propre capture (comme WhatsApp) : bandeau \u00AB Vous partagez \u00BB via applyScreenShareUI.

        this.sendScreenShareState(true);
        this.updateScreenShareUI(true);
        this.showCallToast("Partage d'\u00E9cran activ\u00E9");

        screenTrack.onended = () => {
          console.log("[SCREEN] Track \u00E9cran termin\u00E9e (OS) - isScreenSharing:", this.isScreenSharing);
          // D\u00E9lai pour \u00E9viter les conflits si stopScreenShare est d\u00E9j\u00E0 en cours
          if (this.isScreenSharing) {
            console.log("[SCREEN] Appel de stopScreenShare depuis onended");
            this.stopScreenShare();
          } else {
            console.log("[SCREEN] Partage d\u00E9j\u00E0 arr\u00EAt\u00E9, on ignore");
          }
        };

        // \u00C9couter aussi les changements d'\u00E9tat de la track (readyState)
        const checkTrackState = () => {
          if (screenTrack.readyState === 'ended' && this.isScreenSharing) {
            console.log("[SCREEN] Track ended d\u00E9tect\u00E9 via readyState check");
            this.stopScreenShare();
          }
        };

        // Polling pour d\u00E9tecter l'arr\u00EAt du partage ( Chrome ne d\u00E9clenche pas toujours onended )
        const stateCheckInterval = setInterval(() => {
          if (!this.isScreenSharing) {
            clearInterval(stateCheckInterval);
            return;
          }
          if (screenTrack.readyState === 'ended') {
            console.log("[SCREEN] Track ended d\u00E9tect\u00E9 via polling");
            clearInterval(stateCheckInterval);
            this.stopScreenShare();
          }
        }, 500);
      } catch (error) {
        console.error("[SCREEN] getDisplayMedia error:", error.name, error.message);
        if (error.name === "NotAllowedError" || error.name === "abort") {
          this.showCallToast("Partage d'\u00E9cran annul\u00E9");
        } else if (error.name === "NotSupportedError" || !this.isScreenShareSupported()) {
          this.showCallToast("Non support\u00E9 sur cet appareil");
        } else {
          this.showCallToast("Impossible de partager l'\u00E9cran");
        }
      }
      return;
    }

    // ====================================================================
    // CHEMIN 2 : ANDROID/iOS CORDOVA (plugin natif ScreenShareLive)
    // ====================================================================
    // Sur Android Cordova, getDisplayMedia est absent dans la WebView
    // Sur iOS Cordova, ReplayKit n\u00E9cessite un plugin natif
    // On utilise le plugin cordova-plugin-screenshare-live (MediaProjection Android / ReplayKit iOS)
    console.log("[SCREEN] DEBUG: window.cordova =", !!window.cordova);
    console.log("[SCREEN] DEBUG: window.ScreenShareLive =", !!window.ScreenShareLive);
    console.log("[SCREEN] DEBUG: cordova.platformId =", window.cordova ? window.cordova.platformId : 'N/A');

    if (window.ScreenShareLive) {
      console.log("[SCREEN] path=native (plugin ScreenShareLive -", window.cordova.platformId, ")");

      // V\u00E9rifier la disponibilit\u00E9 du plugin
      const pluginAvailable = await new Promise((resolve) => {
        ScreenShareLive.isAvailable(
          (isAvailable) => resolve(isAvailable),
          () => resolve(false)
        );
      });

      if (!pluginAvailable) {
        console.log("[SCREEN] Plugin non disponible sur cet appareil");
        this.showCallToast("Partage d'\u00E9cran non support\u00E9 sur cet appareil");
        return;
      }

      // ensureVideoBeforeScreenShare (logique existante : audio \u2192 cam\u00E9ra d'abord)
      const videoReady = await this.ensureVideoBeforeScreenShare();
      if (!videoReady) return;

      try {
        console.log("[SCREEN] D\u00E9marrage capture natif...");

        // MediaStream WebRTC issu du canvas aliment\u00E9 par les frames natives
        const screenStream = await this._startNativeScreenCapture();
        console.log("[SCREEN] Capture natif d\u00E9marr\u00E9e");
        const screenTrack = screenStream.getVideoTracks()[0];

        if (!screenTrack) {
          this.showCallToast("Aucune piste vid\u00E9o d'\u00E9cran");
          return;
        }

        console.log("[SCREEN] MediaStream cr\u00E9\u00E9 depuis canvas - track enabled:", screenTrack.enabled, "readyState:", screenTrack.readyState);

        // Attendre que la piste soit pr\u00EAte (readyState = 'live')
        if (screenTrack.readyState !== 'live') {
          console.log("[SCREEN] Attente que la piste soit live...");
          await new Promise((resolve) => {
            const checkInterval = setInterval(() => {
              if (screenTrack.readyState === 'live') {
                clearInterval(checkInterval);
                resolve();
              }
            }, 50);
            // Timeout apr\u00E8s 2 secondes
            setTimeout(() => {
              clearInterval(checkInterval);
              resolve();
            }, 2000);
          });
          console.log("[SCREEN] Piste readyState apr\u00E8s attente:", screenTrack.readyState);
        }

        // replaceTrack (logique existante)
        const videoSender = this.peerConnection
          .getSenders()
          .find((s) => s.track && s.track.kind === "video");

        if (videoSender && videoSender.track) {
          this._cameraTrackBackup = videoSender.track;
          await videoSender.replaceTrack(screenTrack);
          console.log("[SCREEN] replaceTrack OK (chemin natif)");
        } else {
          this.peerConnection.addTrack(screenTrack, screenStream);
          console.log("[SCREEN] addTrack OK (pas de sender vid\u00E9o existant)");
        }

        this.isScreenSharing = true;
        // Pendant le partage : disposition canonique (m\u00E9moriser le swap pour la restauration)
        this.wasSwappedBeforeShare = this.videosSwapped;
        this.applyVideoLayout(false);
        this.screenStream = screenStream;

        // Pas d'aper\u00E7u de sa propre capture (comme WhatsApp) : bandeau \u00AB Vous partagez \u00BB via applyScreenShareUI.

        this.sendScreenShareState(true);
        this.updateScreenShareUI(true);
        this.showCallToast("Partage d'\u00E9cran activ\u00E9");

        screenTrack.onended = () => {
          console.log("[SCREEN] Track \u00E9cran termin\u00E9e (OS ou natif)");
          this.stopScreenShare();
        };

      } catch (error) {
        console.error("[SCREEN] Erreur chemin natif:", error);
        this.showCallToast(error && error.name === "NotAllowedError" ? "Partage d'\u00E9cran annul\u00E9" : "Impossible de partager l'\u00E9cran");
      }
      return;
    }

    // ====================================================================
    // CHEMIN 3 : NON SUPPORT\u00C9
    // ====================================================================
    // Ni getDisplayMedia ni plugin natif disponibles
    console.log("[SCREEN] path=unsupported");
    this.showCallToast("Partage d'\u00E9cran non support\u00E9 sur cet appareil");
  };

  // Apr\u00E8s un partage d'une AUTRE application, notre app est pass\u00E9e en arri\u00E8re-plan : Android
  // coupe alors la cam\u00E9ra (la piste devient \u00AB ended \u00BB ou reste \u00AB muted \u00BB). Au retour, la
  // piste de sauvegarde est donc morte et replaceTrack(piste morte) laisse l'envoi en noir.
  // Cette fonction renvoie une piste cam\u00E9ra vivante dans `stream` (en la rouvrant si besoin).
  _ensureLiveCameraTrack = async (stream, { camOff = false } = {}) => {
    if (!stream) return null;
    const isUsable = (t) => t && t.readyState === "live" && !t.muted;

    let track = stream.getVideoTracks()[0] || null;

    // Une piste \u00AB muted \u00BB peut se r\u00E9veiller toute seule juste apr\u00E8s le retour au premier plan.
    if (track && track.readyState === "live" && track.muted) {
      await new Promise((resolve) => {
        const done = () => { track.removeEventListener("unmute", done); resolve(); };
        track.addEventListener("unmute", done);
        setTimeout(done, 800);
      });
    }
    if (isUsable(track)) {
      track.enabled = !camOff;
      return track;
    }

    // Piste morte \u2192 on rouvre la cam\u00E9ra (2 essais : l'app peut ne pas \u00EAtre encore au premier plan).
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const cam = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: this.isFrontCamera === false ? "environment" : "user" },
        });
        const fresh = cam.getVideoTracks()[0];
        if (!fresh) continue;
        stream.getVideoTracks().forEach((t) => { try { t.stop(); } catch (e) {} stream.removeTrack(t); });
        fresh.enabled = !camOff;
        stream.addTrack(fresh);
        console.log("[SCREEN] Cam\u00E9ra rouverte apr\u00E8s partage (piste pr\u00E9c\u00E9dente morte)");
        return fresh;
      } catch (err) {
        console.warn("[SCREEN] R\u00E9ouverture cam\u00E9ra \u00E9chou\u00E9e (essai " + (attempt + 1) + ") :", err);
        await new Promise((r) => setTimeout(r, 500));
      }
    }
    return null;
  };

  // Remet la cam\u00E9ra dans l'appel apr\u00E8s un partage d'\u00E9cran (1-\u00E0-1 ou groupe). Renvoie false si la
  // cam\u00E9ra n'a pas pu \u00EAtre rouverte (ex. l'app est encore en arri\u00E8re-plan) : on r\u00E9essaiera au \u00AB resume \u00BB.
  _restoreCameraAfterShare = async () => {
    const inGroup = !!(this.groupRoomId || this.groupCreating);

    if (inGroup) {
      const cam = await this._ensureLiveCameraTrack(this.groupLocalStream, { camOff: !!this.groupIsCamOff });
      if (!cam) return false;
      for (const [peerId, peer] of this.groupPeers.entries()) {
        const sender = peer && peer.pc ? this._getVideoSender(peer.pc) : null;
        if (!sender) continue;
        try { await sender.replaceTrack(cam); } catch (e) { console.warn("[SCREEN][GROUP] Restauration cam\u00E9ra impossible", peerId, e); }
      }
      this.renderGroupGrid();
      return true;
    }

    const cameraTrack = await this._ensureLiveCameraTrack(this.localStream, { camOff: !!this.isCameraOff });
    const videoSender = this._getVideoSender(this.peerConnection);
    if (!cameraTrack || !videoSender) {
      console.warn("[SCREEN] Impossible de restaurer la cam\u00E9ra (sender:", !!videoSender, "piste:", !!cameraTrack, ")");
      return false;
    }
    try {
      await videoSender.replaceTrack(cameraTrack);
      console.log("[SCREEN] replaceTrack cam\u00E9ra restaur\u00E9e");
    } catch (e) {
      console.error("[SCREEN] replaceTrack cam\u00E9ra a \u00E9chou\u00E9 :", e);
      return false;
    }

    const localVideo = document.getElementById("local-video");
    // Respecte le swap ; r\u00E9-attache pour sortir du noir fig\u00E9
    if (localVideo && this.localStream) {
      this.applyVideoLayout(this.videosSwapped); // r\u00E9-attache selon swap
      localVideo.play().catch(() => {});
    }
    this.showLocalVideoPlaceholder(!!this.isCameraOff);
    if (this.isIOS() && window.cordova && cordova.plugins && cordova.plugins.iosrtc) {
      cordova.plugins.iosrtc.refreshVideos();
    }
    return true;
  };

  // Sender vid\u00E9o m\u00EAme si sa piste actuelle est null/termin\u00E9e.
  _getVideoSender = (pc) => {
    if (!pc) return null;
    const t = pc.getTransceivers().find(
      (tr) =>
        (tr.sender && tr.sender.track && tr.sender.track.kind === "video") ||
        (tr.receiver && tr.receiver.track && tr.receiver.track.kind === "video"),
    );
    return t ? t.sender : null;
  };

  stopScreenShare = async () => {
    console.log("[SCREEN] stopScreenShare() - isScreenSharing:", this.isScreenSharing);
    if (!this.isScreenSharing) {
      console.log("[SCREEN] stopScreenShare() - Partage non actif, retour");
      return;
    }

    // Arr\u00EAt sp\u00E9cifique au maillage de groupe : restaurer la piste vid\u00E9o de chaque pair.
    if (this.groupRoomId || this.groupCreating) {
      // isScreenSharing \u00E0 false d'abord : le bandeau dispara\u00EEt tout de suite et un \u00AB stopped \u00BB natif ne relance rien.
      this.isScreenSharing = false;
      this.applyScreenShareUI();
      if (window.ScreenShareLive && this._screenCanvasStream) {
        try { ScreenShareLive.stop(() => {}, () => {}); } catch (e) {}
        try { this._screenCanvasStream.destroy(); } catch (e) {}
        this._screenCanvasStream = null;
      }
      if (this.screenStream) this.screenStream.getTracks().forEach((track) => track.stop());
      this.screenStream = null;
      // Cam\u00E9ra vivante remise dans l'appel (rouverte si Android l'a coup\u00E9e pendant l'arri\u00E8re-plan)
      if (!(await this._restoreCameraAfterShare())) this._pendingCameraRestore = true;
      this._groupScreenTrack = null;
      this._groupScreenBackups.clear();
      this.isScreenSharing = false;
      // Restaurer le swap \u00E9ventuel d'avant le partage (localStream / remoteStreamRef)
      this.applyVideoLayout(this.wasSwappedBeforeShare);
      this.wasSwappedBeforeShare = false;
      // Mettre \u00E0 jour mon propre \u00E9tat de partage d'\u00E9cran
      this.groupPeerStates.set(this.myId, {
        micMuted: this.groupIsMuted,
        camOff: this.groupIsCamOff,
        screenSharing: false
      });
      this.sendGroupSignalToAll({ kind: "state", micMuted: this.groupIsMuted, camOff: this.groupIsCamOff, screenSharing: false });
      this.updateScreenShareUI(false);
      this.renderGroupGrid(); // Recharger la grille pour revenir au layout normal
      this.showCallToast("Partage d'\u00E9cran de groupe arr\u00EAt\u00E9");
      return;
    }

    // ====================================================================
    // Arr\u00EAter le plugin natif si actif (chemin Android Cordova)
    // ====================================================================
    if (window.ScreenShareLive) {
      console.log("[SCREEN] Arr\u00EAt plugin natif...");
      ScreenShareLive.stop(
        () => console.log("[SCREEN] Plugin natif arr\u00EAt\u00E9 avec succ\u00E8s"),
        (err) => console.error("[SCREEN] Erreur arr\u00EAt plugin natif:", err)
      );
      if (this._screenCanvasStream) {
        this._screenCanvasStream.destroy();
        this._screenCanvasStream = null;
      }
    }

    // ====================================================================
    // Arr\u00EAter les tracks du stream (chemin navigateur ou natif)
    // ====================================================================
    if (this.screenStream) {
      this.screenStream.getTracks().forEach((track) => track.stop());
      this.screenStream = null;
    }

    // ====================================================================
    // Restaurer la cam\u00E9ra (piste vivante, replaceTrack, aper\u00E7u local)
    // ====================================================================
    // isScreenSharing passe \u00E0 false d'abord (\u00E9vite qu'un onended / \u00AB stopped \u00BB natif relance l'arr\u00EAt).
    this.isScreenSharing = false;
    this.applyScreenShareUI(); // le bandeau \u00AB Vous partagez \u00BB dispara\u00EEt tout de suite
    if (!(await this._restoreCameraAfterShare())) this._pendingCameraRestore = true;
    this._cameraTrackBackup = null;

    // Restaurer le swap \u00E9ventuel d'avant le partage (localStream / remoteStreamRef)
    this.applyVideoLayout(this.wasSwappedBeforeShare);
    this.wasSwappedBeforeShare = false;

    // ====================================================================
    // Restaurer l'affichage de la vid\u00E9o distante
    // ====================================================================
    const remoteVideo = document.getElementById("remote-video");
    const placeholder = document.querySelector(".remote-video-placeholder");
    if (remoteVideo) {
      // S'assurer que la vid\u00E9o distante est visible
      remoteVideo.style.display = "";
      // Si la vid\u00E9o distante avait un stream, s'assurer qu'il est toujours attach\u00E9
      // (le stream distant ne change pas, mais on v\u00E9rifie qu'il est toujours l\u00E0)
      if (remoteVideo.srcObject) {
        remoteVideo.play().catch(() => {});
        // La <video> distante reste souvent noire/fig\u00E9e apr\u00E8s le passage en arri\u00E8re-plan : on la relance aussi un peu plus tard.
        setTimeout(() => {
          const rv = document.getElementById("remote-video");
          if (rv && rv.srcObject) rv.play().catch(() => {});
          if (this.isIOS() && window.cordova && cordova.plugins && cordova.plugins.iosrtc) {
            cordova.plugins.iosrtc.refreshVideos();
          }
        }, 400);
      }
    }
    // Masquer le placeholder si la vid\u00E9o distante est active
    if (placeholder && remoteVideo && remoteVideo.srcObject) {
      placeholder.classList.add("hidden");
    } else if (placeholder) {
      placeholder.classList.remove("hidden");
    }

    this.sendScreenShareState(false);
    this.updateScreenShareUI(false);
    this.showCallToast("Partage d'\u00E9cran arr\u00EAt\u00E9");
  };

  toggleScreenShare = () => {
    if (this.nativeCallMediaActive) {
      this.showCallToast("Partage d’écran indisponible avec le flux natif");
      return;
    }
    if (this.isScreenSharing) {
      this.stopScreenShare();
    } else {
      this.startScreenShare();
    }
  };

  sendScreenShareState = (active) => {
    if (this.targetUserId) {
      this.sendSignal({
        type: "screen-share-state",
        targetId: this.targetUserId,
        active: !!active,
      });
    }
  };

  updateScreenShareUI = (active) => {
    const btn = document.getElementById("btn-screen-share");
    const icon = document.getElementById("screen-share-icon");
    const label = document.getElementById("screen-share-label");

    const btnAudio = document.getElementById("btn-screen-share-audio");
    const iconAudio = document.getElementById("screen-share-icon-audio");
    const labelAudio = document.getElementById("screen-share-label-audio");
    const btnGroup = document.getElementById("btn-screen-share-group");

    if (active) {
      if (btnGroup) btnGroup.classList.add("active");
      if (btn) btn.classList.add("active");
      if (icon) icon.className = "fa-solid fa-desktop";
      if (label) label.textContent = "Arr\u00EAter";
      if (btnAudio) btnAudio.classList.add("active");
      if (iconAudio) iconAudio.className = "fa-solid fa-desktop";
      if (labelAudio) labelAudio.textContent = "Arr\u00EAter";
    } else {
      if (btnGroup) btnGroup.classList.remove("active");
      if (btn) btn.classList.remove("active");
      if (icon) icon.className = "fa-solid fa-desktop";
      if (label) label.textContent = "\u00C9cran";
      if (btnAudio) btnAudio.classList.remove("active");
      if (iconAudio) iconAudio.className = "fa-solid fa-desktop";
      if (labelAudio) labelAudio.textContent = "\u00C9cran";
    }
    this.applyScreenShareUI();
  };

  // Centralise l'affichage du partage d'\u00E9cran (1-\u00E0-1 et groupe) selon l'\u00E9tat courant.
  applyScreenShareUI = () => {
    const inGroup = !!(this.groupRoomId || this.groupCreating);
    const localSharing = !!this.isScreenSharing;
    const remoteSharing = !inGroup && !!this.remoteScreenSharing;

    // ----- 1-\u00E0-1 -----
    const container = document.querySelector(".video-call-container");
    if (container) {
      container.classList.toggle("remote-sharing", remoteSharing);
      container.classList.toggle("share-fill", remoteSharing && !!this.shareFillMode);
      container.classList.toggle("local-sharing", !inGroup && localSharing);
    }
    const remoteBanner = document.getElementById("remote-share-banner");
    if (remoteBanner) {
      remoteBanner.classList.toggle("show", remoteSharing);
      const nameEl = document.querySelector(".js-contact-name");
      const name = (nameEl && nameEl.textContent.trim()) || "Votre interlocuteur";
      const txt = remoteBanner.querySelector(".js-remote-share-text");
      if (txt) txt.textContent = `${name} partage son \u00E9cran`;
    }
    const fitIcon = document.getElementById("share-fit-icon");
    if (fitIcon) fitIcon.className = this.shareFillMode ? "fa-solid fa-compress" : "fa-solid fa-expand";
    const localBanner = document.getElementById("local-share-banner");
    if (localBanner) localBanner.classList.toggle("show", !inGroup && localSharing);

    // ----- Groupe -----
    const groupBanner = document.getElementById("group-share-banner");
    if (groupBanner) {
      let sharerId = null;
      if (inGroup) {
        if (localSharing) {
          sharerId = this.myId;
        } else {
          const visible = this.getGroupDisplayIds ? this.getGroupDisplayIds() : [];
          sharerId = visible.find((id) => id !== this.myId && (this.groupPeerStates.get(id) || {}).screenSharing) || null;
        }
      }
      groupBanner.classList.toggle("show", !!sharerId);
      const text = document.getElementById("group-share-text");
      if (text && sharerId) text.textContent = sharerId === this.myId ? "Vous partagez votre \u00E9cran" : `${sharerId} partage son \u00E9cran`;
      const stopBtn = document.getElementById("group-share-stop");
      if (stopBtn) stopBtn.style.display = sharerId && sharerId === this.myId ? "" : "none";
    }
  };

  // R\u00E9cepteur : alterne entre \u00AB \u00E9cran entier \u00BB (contain) et \u00AB remplir \u00BB (cover).
  toggleShareFit = () => {
    this.shareFillMode = !this.shareFillMode;
    this.applyScreenShareUI();
  };

  handleRemoteScreenShare = (data) => {
    this.remoteScreenSharing = !!data.active;
    if (!data.active) this.shareFillMode = false;
    this.applyScreenShareUI();

    const remoteVideo = document.getElementById("remote-video");
    const placeholder = document.querySelector(".remote-video-placeholder");
    if (remoteVideo) {
      remoteVideo.style.display = "";
      if (remoteVideo.srcObject) {
        remoteVideo.play().catch(() => {});
        // Le changement de piste (cam\u00E9ra <-> \u00E9cran) peut laisser la <video> fig\u00E9e : on relance un peu plus tard.
        setTimeout(() => {
          const rv = document.getElementById("remote-video");
          if (rv && rv.srcObject) rv.play().catch(() => {});
        }, 400);
      }
    }
    // L'\u00E9cran partag\u00E9 remplace l'avatar \u00AB cam\u00E9ra coup\u00E9e \u00BB
    if (placeholder && remoteVideo && remoteVideo.srcObject) {
      placeholder.classList.add("hidden");
    }
  };

  /* =========================================================
   GESTION DES \u00C9TATS D'APPEL VID\u00C9O
========================================================= */

  static CONTROLS_AUTO_HIDE_DELAY = 5000;

  setCallingState = (isCalling) => {
    const container = document.querySelector(".video-call-container");
    if (container) {
      container.classList.toggle("calling", isCalling);
    }
    this.updateNativeCallRoom();
  };

  setIncomingVideoState = (isIncoming) => {
    const container = document.querySelector(".video-call-container");
    console.log("\uD83C\uDFAC setIncomingVideoState:", isIncoming, "container trouv\u00E9:", !!container);
    if (container) {
      container.classList.toggle("incoming", isIncoming);
      console.log("\uD83C\uDFAC Classes apr\u00E8s toggle:", container.className);
    }
  };

  startIncomingVideoPreview = async () => {
    const previewStartedAt = performance.now();
    try {
      if (this.nativeCallMediaSupported()) {
        this.isCameraOff = false;
        this.updateCameraIcon();
        this.updateIncomingCameraToggleUI(true);
        await this.startNativeCallPreview();
        console.info(
          `[APPEL] Aperçu caméra natif prêt en ${Math.round(performance.now() - previewStartedAt)} ms`,
        );
        return;
      }
      await this.startLocalPreview(true);
    } catch (error) {
      console.error("Échec du démarrage de l’aperçu vidéo entrant :", error);
      this.showLocalVideoPlaceholder(true);
    }
  };

  startLocalPreview = async (withVideo) => {
    try {
      this.localStream = await navigator.mediaDevices.getUserMedia({
        audio: true,
        video: withVideo ? CallManager.VIDEO_CONSTRAINTS_1_1 : false,
      });

      // Preview local avant appel : layout non swapp\u00E9
      if (withVideo) {
        this.applyVideoLayout(false);
      }
      const localVideo = document.getElementById("local-video");
      if (localVideo && withVideo) {
        localVideo.play().catch(() => {});
      }

      this.isCameraOff = !withVideo;
      this.updateCameraIcon();
      this.showLocalVideoPlaceholder(!withVideo);
    } catch (error) {
      console.error("\u274C Erreur startLocalPreview :", error);
      throw error;
    }
  };

  setLocalCameraEnabled = (enabled) => {
    if (!this.localStream) return;

    const videoTrack = this.localStream.getVideoTracks()[0];
    if (videoTrack) {
      videoTrack.enabled = enabled;
      this.isCameraOff = !enabled;
      this.updateCameraIcon();
      this.showLocalVideoPlaceholder(!enabled);

      // Respecte le swap PiP
      this.applyVideoLayout(this.videosSwapped);
    }
  };

  toggleIncomingCamera = () => {
    if (this.nativeCallPreviewActive) {
      const enabled = this.isCameraOff;
      this.isCameraOff = !enabled;
      window.cordova.plugins.liveHost.setCameraEnabled(enabled);
      this.updateIncomingCameraToggleUI(enabled);
      this.showLocalVideoPlaceholder(!enabled);
      return;
    }
    if (!this.localStream) return;

    const videoTrack = this.localStream.getVideoTracks()[0];
    if (videoTrack) {
      const newState = !videoTrack.enabled;
      this.setLocalCameraEnabled(newState);
      this.updateIncomingCameraToggleUI(newState);
    }
  };

  updateIncomingCameraToggleUI = (isEnabled) => {
    const icon = document.getElementById("incoming-camera-icon");
    const text = document.getElementById("incoming-camera-text");

    if (icon) {
      icon.className = isEnabled ? "fa-solid fa-video" : "fa-solid fa-video-slash";
    }
    if (text) {
      text.textContent = isEnabled ? "D\u00E9sactiver votre vid\u00E9o" : "Activer votre vid\u00E9o";
    }
  };

  resetIncomingCameraToggleUI = () => {
    const icon = document.getElementById("incoming-camera-icon");
    const text = document.getElementById("incoming-camera-text");

    if (icon) icon.className = "fa-solid fa-video";
    if (text) text.textContent = "D\u00E9sactiver votre vid\u00E9o";
  };

  /* =========================================================
   GESTION DE LA VISIBILIT\u00C9 DES CONTR\u00D4LES
========================================================= */

  initControlsToggle = () => {
    const container = document.querySelector(".video-call-container");
    if (!container) return;

    // Cr\u00E9er l'overlay si n'existe pas
    let overlay = container.querySelector(".video-click-overlay");
    if (!overlay) {
      overlay = document.createElement("div");
      overlay.className = "video-click-overlay";
      container.appendChild(overlay);
    }

    // IMPORTANT : Supprimer les anciens event listeners pour \u00E9viter les doublons
    // En clonant l'\u00E9l\u00E9ment, on supprime tous les event listeners
    const newOverlay = overlay.cloneNode(true);
    overlay.parentNode.replaceChild(newOverlay, overlay);
    overlay = newOverlay;

    // Tap sur l'overlay = toggle contr\u00F4les
    overlay.addEventListener("click", (e) => {
      console.log("\uD83D\uDC46 Tap sur overlay d\u00E9tect\u00E9");
      if (this.isControlsHiddenLocked) return;
      this.toggleControls();
    });

    // Tap sur le fond (hors boutons, panel, local-video-wrapper) = toggle contr\u00F4les
    // Utiliser pointerdown pour meilleure r\u00E9activit\u00E9 sur mobile
    container.addEventListener("pointerdown", (e) => {
      if (this.isControlsHiddenLocked) return;

      const isButton = e.target.closest("button") || e.target.closest(".video-control-btn");
      const isPanel = e.target.closest(".video-control-panel");
      const isLocalWrapper = e.target.closest(".local-video-wrapper");
      const isOverlay = e.target.closest(".video-click-overlay");

      console.log("\uD83D\uDC46 Tap sur container d\u00E9tect\u00E9, target:", e.target.className);
      
      if (!isButton && !isPanel && !isLocalWrapper && !isOverlay) {
        this.toggleControls();
      }
    });

    // Tout pointerdown sur un bouton r\u00E9affiche + relance le timer
    const buttons = container.querySelectorAll("button");
    buttons.forEach((btn) => {
      btn.addEventListener("pointerdown", () => {
        this.showControls();
        this.startControlsAutoHide();
      });
    });
    
    console.log("\u2705 initControlsToggle() termin\u00E9");
  };

  showControls = () => {
    const container = document.querySelector(".video-call-container");
    if (container) {
      container.classList.remove("controls-hidden");
      this.snapPipToNearestCorner();
    }
  };

  hideControls = () => {
    const container = document.querySelector(".video-call-container");
    if (container) {
      container.classList.add("controls-hidden");
      this.snapPipToNearestCorner();
    }
  };

  toggleControls = () => {
    const container = document.querySelector(".video-call-container");
    if (container) {
      if (container.classList.contains("controls-hidden")) {
        this.showControls();
        this.startControlsAutoHide();
      } else {
        this.hideControls();
        this.cancelControlsAutoHide();
      }
    }
  };

  startControlsAutoHide = () => {
    this.cancelControlsAutoHide();
    this.controlsAutoHideTimer = setTimeout(() => {
      this.hideControls();
    }, CallManager.CONTROLS_AUTO_HIDE_DELAY);
  };

  cancelControlsAutoHide = () => {
    if (this.controlsAutoHideTimer) {
      clearTimeout(this.controlsAutoHideTimer);
      this.controlsAutoHideTimer = null;
    }
  };

  resetControlsVisibility = () => {
    this.cancelControlsAutoHide();
    this.showControls();
    this.isControlsHiddenLocked = false;
  };

  /* =========================================================
   POSITIONNEMENT PIP (PICTURE-IN-PICTURE)
========================================================= */

  placePipAtBottomRight = () => {
    const wrapper = document.querySelector(".local-video-wrapper");
    const panel = document.querySelector(".video-control-panel");
    if (!wrapper) return;

    const panelHeight = panel ? panel.offsetHeight : 0;
    const clearance = 20 + panelHeight + 12;
    const margin = 12;

    wrapper.style.transition = "left 0.3s ease, top 0.3s ease";
    wrapper.style.left = "auto";
    wrapper.style.top = "auto";
    wrapper.style.right = margin + "px";
    wrapper.style.bottom = clearance + "px";

    // iOS: refresh native video after positioning
    if (this.isIOS() && window.cordova && cordova.plugins && cordova.plugins.iosrtc) {
      setTimeout(() => cordova.plugins.iosrtc.refreshVideos(), 350);
    }
    this.updateNativeCallRoom();
  };

  resetPipPosition = () => {
    const wrapper = document.querySelector(".local-video-wrapper");
    if (!wrapper) return;

    wrapper.style.left = "";
    wrapper.style.top = "";
    wrapper.style.right = "";
    wrapper.style.bottom = "";
    wrapper.style.transition = "";
  };

  snapPipToNearestCorner = () => {
    const wrapper = document.querySelector(".local-video-wrapper");
    if (!wrapper) return;

    const container = document.querySelector(".video-call-container");
    const isControlsHidden = container && container.classList.contains("controls-hidden");

    const header = document.querySelector(".video-header");
    const panel = document.querySelector(".video-control-panel");

    const headerHeight = header ? header.offsetHeight : 0;
    const panelHeight = panel ? panel.offsetHeight : 0;

    const margin = 12;
    const headerClearance = isControlsHidden ? margin : headerHeight + margin;
    const panelClearance = isControlsHidden ? margin : panelHeight + margin;

    const rect = wrapper.getBoundingClientRect();
    const centerX = rect.left + rect.width / 2;
    const centerY = rect.top + rect.height / 2;

    const snapLeft = centerX < window.innerWidth / 2;
    const snapTop = centerY < window.innerHeight / 2;

    wrapper.style.transition = "left 0.3s ease, top 0.3s ease";

    if (snapLeft && snapTop) {
      wrapper.style.left = margin + "px";
      wrapper.style.top = headerClearance + "px";
      wrapper.style.right = "auto";
      wrapper.style.bottom = "auto";
    } else if (!snapLeft && snapTop) {
      wrapper.style.left = "auto";
      wrapper.style.top = headerClearance + "px";
      wrapper.style.right = margin + "px";
      wrapper.style.bottom = "auto";
    } else if (snapLeft && !snapTop) {
      wrapper.style.left = margin + "px";
      wrapper.style.top = "auto";
      wrapper.style.right = "auto";
      wrapper.style.bottom = panelClearance + "px";
    } else {
      wrapper.style.left = "auto";
      wrapper.style.top = "auto";
      wrapper.style.right = margin + "px";
      wrapper.style.bottom = panelClearance + "px";
    }

    // iOS: refresh native video after positioning
    if (this.isIOS() && window.cordova && cordova.plugins && cordova.plugins.iosrtc) {
      setTimeout(() => cordova.plugins.iosrtc.refreshVideos(), 350);
    }
  };

  /* =========================================================
   APPEL ENTRANT D\u00C9CLENCH\u00C9 NATIVEMENT
========================================================= */

  onNativeIncomingCall = (callId, from, isVideo, autoAnswer = false) => {
    console.log(
      "\uD83D\uDCF2 Appel entrant natif :",
      callId,
      from,
      isVideo,
      "autoAnswer:",
      autoAnswer,
    );

    if (!this.appReady) {
      console.log("\u23F3 App pas encore pr\u00EAte, appel natif mis en attente");
      this.pendingNativeCall = { callId, from, isVideo, autoAnswer };
      return;
    }

    this.processIncomingCall(callId, from, isVideo, autoAnswer);
  };

  processIncomingCall = (callId, from, isVideo, autoAnswer = false) => {
    if (this.peerConnection) {
      console.log("Appel d\u00E9j\u00E0 en cours, appel natif ignor\u00E9");
      return;
    }

    if (!this.interfaceReceiver)
      this.interfaceReceiver = document.getElementById("interface-2");
    if (!this.interfaceSender)
      this.interfaceSender = document.getElementById("interface-1");
    if (!this.interfaceVideo)
      this.interfaceVideo = document.getElementById("interface-3");

    this.currentCallId = callId;
    this.targetUserId = from;
    this.isVideoCall = !!isVideo;
    this.autoAcceptOnOffer = !!autoAnswer;

    if (this.autoAcceptOnOffer) {
      this.showInterface(
        this.isVideoCall ? this.interfaceVideo : this.interfaceSender,
      );
      this.updateStatus("Connexion \u00E0 l'appel...");
      if (this.isVideoCall) {
        this.setCallingState(true);
        this.startLocalPreview(true);
      }
    } else {
      if (this.isVideoCall) {
        this.showInterface(this.interfaceVideo);
        this.setCallingState(true);
        this.setIncomingVideoState(true);
        this.startLocalPreview(true);
        this.updateStatus("Appel vid\u00E9o entrant...");
        this.startVibration();
      } else {
        this.showInterface(this.interfaceReceiver);
        this.updateStatus("Appel entrant...");
        this.startVibration();
      }
    }

    this.ensureConnectedAndFetchOffer();
  };

  /* =========================================================
   VIBRATION
    =========================================================
 */

  startVibration = () => {
    if (!("vibrate" in navigator)) return;

    this.isVibrating = true;
    const triggerContinuousVibration = () => {
      if (!this.isVibrating) return;
      navigator.vibrate([1000, 1000]);
      this.vibrationTimer = setTimeout(triggerContinuousVibration, 2000);
    };
    triggerContinuousVibration();
  };

  stopVibration = () => {
    this.isVibrating = false;
    if (this.vibrationTimer) {
      clearTimeout(this.vibrationTimer);
      this.vibrationTimer = null;
    }
    if ("vibrate" in navigator) {
      navigator.vibrate(0);
    }
  };

  /* =========================================================
   OPTION INTERFACE APPEL (VID\u00C9O D\u00C9PLA\u00C7ABLE)
========================================================= */

  /**
   * Place les bons MediaStream sur #local-video et #remote-video.
   * @param {boolean} swapped
   *   false (d\u00E9faut) : #local-video \u2190 localStream,  #remote-video \u2190 remoteStreamRef
   *   true  (tap PiP) : #local-video \u2190 remoteStreamRef, #remote-video \u2190 localStream
   * \u00C9vite le m\u00E9lange cam\u00E9ra locale / flux distant apr\u00E8s screen share ou ontrack.
   */
  applyVideoLayout = (swapped) => {
    this.videosSwapped = !!swapped;
    if (this.nativeCallMediaActive) {
      this.updateNativeCallRoom();
      return;
    }

    const localVideo = document.getElementById("local-video");
    const remoteVideo = document.getElementById("remote-video");
    const local = this.localStream || null;
    const remote = this.remoteStreamRef || null;

    if (swapped) {
      // #local-video \u2190 remoteStreamRef | #remote-video \u2190 localStream
      if (localVideo) {
        localVideo.srcObject = remote;
        // Pas de miroir : c'est le flux distant dans la PiP
        localVideo.style.transform = "none";
        if (remote) localVideo.play().catch(() => {});
      }
      if (remoteVideo) {
        // Cam\u00E9ra locale en grand : miroir si frontale
        remoteVideo.srcObject = local;
        if (local && this.isFrontCamera && !this.isCameraOff) {
          remoteVideo.style.transform = "scaleX(-1)";
        } else {
          remoteVideo.style.transform = "none";
        }
        if (local) remoteVideo.play().catch(() => {});
      }
    } else {
      if (localVideo) {
        // Cam\u00E9ra coup\u00E9e : pas de flux sur la PiP (placeholder local g\u00E9r\u00E9 ailleurs)
        if (this.isCameraOff && !this.isScreenSharing) {
          localVideo.srcObject = null;
        } else {
          localVideo.srcObject = local;
          if (local) localVideo.play().catch(() => {});
        }
        // Miroir uniquement pour la cam\u00E9ra frontale locale
        if (this.isFrontCamera && !this.isCameraOff) {
          localVideo.style.transform = "scaleX(-1)";
        } else {
          localVideo.style.transform = "none";
        }
      }
      if (remoteVideo) {
        remoteVideo.srcObject = remote;
        remoteVideo.style.transform = "none";
        if (remote) remoteVideo.play().catch(() => {});
      }
    }

    console.log("[LAYOUT] applyVideoLayout(swapped=" + !!swapped + ") local=", !!local, "remote=", !!remote);

    // iosrtc : recalcul position native apr\u00E8s changement de srcObject
    if (this.isIOS() && window.cordova && cordova.plugins && cordova.plugins.iosrtc) {
      try {
        cordova.plugins.iosrtc.refreshVideos();
      } catch (e) {}
    }
  };

  setupDraggableVideo = () => {
    const self = this; // pour swapVideos / applyVideoLayout
    const wrapper = document.querySelector(".local-video-wrapper");
    const localVideo = document.getElementById("local-video");
    const remoteVideo = document.getElementById("remote-video");
    if (!wrapper) return;

    // position:fixed uniquement dans showInterface(vid\u00E9o) \u2014 pas au load
    // sinon rectangle / \u00E9cran noir apr\u00E8s hangUp
    wrapper.style.touchAction = "none";

    // \u26A0\uFE0F iosrtc rend <video> via une vue native plac\u00E9e par-dessus/derri\u00E8re la WebView, dont la
    // position/taille ne sont recalcul\u00E9es QUE sur appel explicite \u00E0 refreshVideos() (aucun
    // observateur interne ne suit un d\u00E9placement du wrapper par simple style.left/top \u2014 voir
    // this.showInterface() plus haut). Sans \u00E7a, ce bloc ne fait bouger que le fond/la bordure CSS du
    // wrapper : la vid\u00E9o elle-m\u00EAme reste fig\u00E9e \u00E0 sa position d'origine.
    let refreshScheduled = false;
    // \u2705 FIX : arrow function pour que this \u2192 CallManager (function classique = this \u2192 window \u2192 crash)
    const refreshLocalVideoNative = () => {
      if (this.nativeCallMediaActive) {
        this.updateNativeCallRoom();
      }
      if (
        this.isIOS() &&
        window.cordova &&
        cordova.plugins &&
        cordova.plugins.iosrtc
      ) {
        cordova.plugins.iosrtc.refreshVideos();
      }
    };
    const scheduleNativeRefresh = () => {
      if (refreshScheduled) return;
      refreshScheduled = true;
      requestAnimationFrame(() => {
        refreshScheduled = false;
        refreshLocalVideoNative();
      });
    };

    let offsetX = 0,
      offsetY = 0,
      isDragging = false;
    let startX = 0,
      startY = 0,
      moved = 0,
      startTime = 0;
    let activePointerId = null;

    function start(x, y) {
      isDragging = true;
      moved = 0;
      startTime = Date.now();
      startX = x;
      startY = y;
      const rect = wrapper.getBoundingClientRect();
      offsetX = x - rect.left;
      offsetY = y - rect.top;
      wrapper.style.transition = "none";
    }

    function move(x, y) {
      if (!isDragging) return;
      moved += Math.abs(x - startX) + Math.abs(y - startY);
      startX = x;
      startY = y;

      let newX = x - offsetX;
      let newY = y - offsetY;
      const maxX = window.innerWidth - wrapper.offsetWidth;
      const maxY = window.innerHeight - wrapper.offsetHeight;
      newX = Math.max(0, Math.min(newX, maxX));
      newY = Math.max(0, Math.min(newY, maxY));

      wrapper.style.left = newX + "px";
      wrapper.style.top = newY + "px";
      wrapper.style.right = "auto";
      wrapper.style.bottom = "auto";

      scheduleNativeRefresh();
    }

    function end() {
      if (!isDragging) return;
      isDragging = false;
      wrapper.style.transition = "left 0.2s ease, top 0.2s ease";

      const elapsed = Date.now() - startTime;

      if (moved < 15 && elapsed < 300) {
        swapVideos();
        return;
      }

      const container = document.querySelector(".video-call-container");
      const isControlsHidden = container && container.classList.contains("controls-hidden");

      const header = document.querySelector(".video-header");
      const panel = document.querySelector(".video-control-panel");

      const headerHeight = header ? header.offsetHeight : 0;
      const panelHeight = panel ? panel.offsetHeight : 0;

      const margin = 12;
      const headerClearance = isControlsHidden ? margin : headerHeight + margin;
      const panelClearance = isControlsHidden ? margin : panelHeight + margin;

      const rect = wrapper.getBoundingClientRect();
      const centerX = rect.left + rect.width / 2;
      const centerY = rect.top + rect.height / 2;

      const snapLeft = centerX < window.innerWidth / 2;
      const snapTop = centerY < window.innerHeight / 2;

      // Snap au coin le plus proche (4 coins)
      if (snapLeft && snapTop) {
        // Coin haut-gauche
        wrapper.style.left = margin + "px";
        wrapper.style.top = headerClearance + "px";
        wrapper.style.right = "auto";
        wrapper.style.bottom = "auto";
      } else if (!snapLeft && snapTop) {
        // Coin haut-droite
        wrapper.style.left = "auto";
        wrapper.style.top = headerClearance + "px";
        wrapper.style.right = margin + "px";
        wrapper.style.bottom = "auto";
      } else if (snapLeft && !snapTop) {
        // Coin bas-gauche
        wrapper.style.left = margin + "px";
        wrapper.style.top = "auto";
        wrapper.style.right = "auto";
        wrapper.style.bottom = panelClearance + "px";
      } else {
        // Coin bas-droite
        wrapper.style.left = "auto";
        wrapper.style.top = "auto";
        wrapper.style.right = margin + "px";
        wrapper.style.bottom = panelClearance + "px";
      }

      // Le snap est anim\u00E9 (transition CSS) : la vid\u00E9o native doit suivre \u00E0 l'arriv\u00E9e, pas au
      // point de d\u00E9part. transitionend est le signal fiable ; le setTimeout couvre le cas o\u00F9 il
      // ne se d\u00E9clenche pas (ex. prefers-reduced-motion).
      wrapper.addEventListener("transitionend", refreshLocalVideoNative, {
        once: true,
      });
      setTimeout(refreshLocalVideoNative, 250);
    }

    function swapVideos() {
      // Interdit pendant le partage d'\u00E9cran (layout fixe)
      if (self.isScreenSharing || self.remoteScreenSharing) return;
      // Cam\u00E9ra locale coup\u00E9e : pas de swap (\u00E9viter null sur le grand \u00E9cran)
      if (!localVideo || !remoteVideo) return;
      if (self.isCameraOff && !self.videosSwapped) return;
      // Bascule via applyVideoLayout (sources = localStream / remoteStreamRef)
      self.applyVideoLayout(!self.videosSwapped);
      refreshLocalVideoNative();
    }

    wrapper.addEventListener("pointerdown", (e) => {
      activePointerId = e.pointerId;
      wrapper.setPointerCapture(e.pointerId);
      start(e.clientX, e.clientY);
    });

    wrapper.addEventListener("pointermove", (e) => {
      if (e.pointerId !== activePointerId) return;
      move(e.clientX, e.clientY);
    });

    wrapper.addEventListener("pointerup", (e) => {
      if (e.pointerId !== activePointerId) return;
      activePointerId = null;
      end();
    });

    wrapper.addEventListener("pointercancel", (e) => {
      if (e.pointerId !== activePointerId) return;
      activePointerId = null;
      isDragging = false;
    });
  };

  /* #########################################################################
     #                                                                       #
     #   APPEL DE GROUPE (style WhatsApp, maillage WebRTC)                   #
     #                                                                       #
     #   PRINCIPE ARCHITECTURAL :                                           #
     #   - Pas d'h\u00F4te : l'appel vit tant qu'une personne est dedans.         #
     #   - Tous les invit\u00E9s sonnent en m\u00EAme temps (\u00E9tats du serveur :        #
     #     RINGING / JOINED / DECLINED / MISSED / LEFT).                     #
     #   - Maillage WebRTC : chaque participant a UNE connexion directe     #
     #     avec chacun des autres (max 6 personnes, vous inclus).            #
     #   - Pas de serveur de m\u00E9dias : les flux circulent directement entre    #
     #     pairs (peer-to-peer).                                             #
     #   - Signalisation via serveur : tous les messages WebRTC passent     #
     #     par le message "group-signal" { roomId, targetId, payload }.     #
     #   - Le payload contient : offer | answer | candidate | state         #
     #     (micro/cam\u00E9ra).                                                   #
     #   - Code isol\u00E9 : aucune modification du code 1-\u00E0-1, hormis quelques    #
     #     gardes (acceptCall, rejectCall, makeCall, handleIncomingCall,      #
     #     handleSignalMessage, notifications push).                         #
     #                                                                       #
     ######################################################################## */

  /* =========================================================
     GROUPE \u2014 SECTION 1 : CONSTANTES
  ========================================================= 
     
     D\u00E9finit les constantes utilis\u00E9es pour la gestion des appels de groupe.
     Ces valeurs doivent correspondre \u00E0 celles du serveur pour un bon
     fonctionnement.  
  ========================================================= */

  static GROUP_MAX_PARTICIPANTS = 6; // Maximum de participants (vous inclus) - limite du maillage WebRTC
  static GROUP_INVITE_TIMEOUT_MS = 45000; // D\u00E9lai d'expiration d'une invitation (45s) - identique au serveur
  static GROUP_ALONE_GRACE_MS = 6000; // D\u00E9lai de gr\u00E2ce avant de quitter un appel o\u00F9 l'on est seul (6s)
  static GROUP_REQUEST_TIMEOUT_MS = 12000; // D\u00E9lai maximum pour cr\u00E9er ou rejoindre une salle (12s)

  // Libell\u00E9s affich\u00E9s sous le nom, selon l'\u00E9tat du participant
  static GROUP_STATE_LABELS = {
    RINGING: "Sonne\u2026",
    DECLINED: "A refus\u00E9",
    MISSED: "Sans r\u00E9ponse",
    LEFT: "A quitt\u00E9",
    JOINED: "",
  };

  /* =========================================================
     GROUPE \u2014 SECTION 2 : \u00C9TAT (propri\u00E9t\u00E9s de classe)
     
     IMPORTANT : Tout l'\u00E9tat de groupe est s\u00E9par\u00E9 de l'\u00E9tat 1-\u00E0-1
     (peerConnection / localStream / targetUserId ne sont jamais utilis\u00E9s ici).
     
     Chaque propri\u00E9t\u00E9 g\u00E8re un aspect sp\u00E9cifique de l'appel de groupe.
  ========================================================= */

  groupRoomId = null; // Identifiant unique de la salle en cours (null = pas en appel de groupe)
  groupIsVideo = false; // Type d'appel : true = vid\u00E9o, false = audio uniquement
  groupRoster = []; // Liste officielle des participants envoy\u00E9e par le serveur : [{ userId, state }]
  groupPeers = new Map(); // Connexions WebRTC : userId -> { pc, stream, pendingCandidates, remoteSet, connState, audioEl, isInitiator }
  groupPeerCreations = new Map();
  groupPeerStates = new Map(); // \u00C9tats annonc\u00E9s par les autres participants : userId -> { micMuted, camOff }
  groupRetryCount = new Map(); // Compteur de tentatives de reconnexion : userId -> nombre de relances
  _groupPeerWatchdogs = new Map(); // Filet de s\u00E9curit\u00E9 : userId -> timer (offre de secours si pair toujours pas connect\u00E9)
  groupTiles = new Map(); // \u00C9l\u00E9ments DOM de l'interface : userId -> \u00E9l\u00E9ment <div> de la tuile
  groupLocalStream = null; // MON flux m\u00E9dia (micro + cam\u00E9ra) partag\u00E9 avec tous les pairs
  groupPendingInvite = null; // Invitation re\u00E7ue en attente de r\u00E9ponse : { roomId, from, isVideo, roster }
  groupSelectedIds = []; // IDs choisis dans la feuille "Ajouter des participants"
  groupIsMuted = false; // Mon micro est coup\u00E9
  groupIsCamOff = false; // Ma cam\u00E9ra est coup\u00E9e
  groupIsFrontCamera = true; // Cam\u00E9ra avant activ\u00E9e (true) ou arri\u00E8re (false)
  groupSpeakerOn = false; // Haut-parleur activ\u00E9
  groupActiveSpeakerId = null; // ID du participant qui parle en ce moment (d\u00E9tection d'orateur)
  groupCreating = false; // true entre l'envoi de group-create et la r\u00E9ception de group-created
  groupRejoining = false; // true pendant une reconnexion \u00E0 la salle apr\u00E8s une d\u00E9connexion
  groupEverHadPeer = false; // Quelqu'un d'autre a-t-il d\u00E9j\u00E0 rejoint l'appel ?
  groupAcceptInProgress = false; // Anti double-clic sur le bouton "Accepter"
  groupJoinPending = false; // true entre l'envoi de group-join et la r\u00E9ception de group-joined
  groupMigratingIds = new Set(); // IDs des personnes d\u00E9j\u00E0 en ligne avant transformation 1-\u00E0-1 -> groupe
  groupMigrateTimer = null; // Timer pour l'affichage "Connexion\u2026" des personnes en migration
  groupIsLeaving = false; // true quand l'utilisateur est en train de quitter l'appel
  groupDowngradingToOneToOne = false; // true pendant la bascule automatique vers interface 1-\u00E0-1
  groupIsMeeting = false; // true quand la salle vient d'une r\u00E9union planifi\u00E9e ; on ne doit pas descendre en 1-\u00E0-1

  // Minuteries (toutes nettoy\u00E9es dans cleanGroupState)
  groupTimerInterval = null; // chrono de l'appel
  groupAloneTimer = null; // quitte l'appel si on reste seul
  groupInviteTimer = null; // expiration d'une invitation re\u00E7ue
  groupRequestTimer = null; // surveille la cr\u00E9ation / l'arriv\u00E9e dans la salle
  groupSpeakerTimer = null; // d\u00E9tection de l'orateur actif
  groupAudioCtx = null; // AudioContext pour mesurer le volume
  groupAnalysers = new Map(); // userId -> { analyser, stream, buffer }

  // Raccourci vers l'\u00E9cran de groupe (interface-4)
  get interfaceGroup() {
    return document.getElementById("interface-4");
  }

  /* =========================================================
     GROUPE \u2014 SECTION 3 : OUTILS
  ========================================================= */

  // D\u00E9coupe un texte "ID-1, ID-2 ID-3" en tableau d'IDs uniques.
  parseGroupIds = (text) => {
    const ids = String(text || "")
      .split(/[\s,;]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    return Array.from(new Set(ids));
  };

  // R\u00E8gle anti-collision : pour chaque paire, SEUL l'ID le plus petit envoie l'offre.
  // Les deux t\u00E9l\u00E9phones appliquent la m\u00EAme r\u00E8gle -> jamais deux offres crois\u00E9es.
  isGroupInitiator = (peerId) => String(this.myId) < String(peerId);

  // Nombre de personnes "actives" (qui sont dans l'appel ou qui sonnent).
  countActiveGroupMembers = () =>
    this.groupRoster.filter((r) => r.state === "JOINED" || r.state === "RINGING").length;

  // Envoie un message de signalisation WebRTC \u00E0 UN participant de la salle.
  sendGroupSignal = (targetId, payload) => {
    if (!this.groupRoomId) return;
    this.sendSignal({
      type: "group-signal",
      roomId: this.groupRoomId,
      targetId,
      payload,
    });
  };

  // Envoie \u00E0 tous les participants d\u00E9j\u00E0 dans l'appel (JOINED).
  sendGroupSignalToAll = (payload) => {
    this.groupRoster.forEach((r) => {
      if (r.userId !== this.myId && r.state === "JOINED") {
        this.sendGroupSignal(r.userId, payload);
      }
    });
  };

  /* =========================================================
     GROUPE \u2014 SECTION 4 : M\u00C9DIA LOCAL (micro / cam\u00E9ra / audio)
  ========================================================= */

  // Ouvre le micro (et la cam\u00E9ra si appel vid\u00E9o). R\u00E9solution volontairement
  // modeste (640x480, 24 fps) : en maillage, chaque flux est envoy\u00E9 N-1 fois.
  // `options` (optionnel, module Meeting) : { cameraDeviceId, microphoneDeviceId }
  // permet d'ouvrir les p\u00E9riph\u00E9riques choisis dans l'\u00E9cran de pr\u00E9visualisation.
  // Sans options, le comportement historique (facingMode "user") est conserv\u00E9.
  acquireGroupMedia = async (video, options = {}) => {
    if (this.isIOS()) {
      await this.ensureMediaAuthorizedIOS();
    }

    const cameraDeviceId = options.cameraDeviceId || null;
    const microphoneDeviceId = options.microphoneDeviceId || null;

    // Groupe sur mobile : moteur natif (vidéo, et audio seul via
    // callStart({ audioOnly }) — la caméra n'est pas ouverte).
    // Les réunions (groupIsMeeting) restent sur le chemin navigateur : elles
    // passent par le SFU LiveKit (SDK web) et le plugin n'a pas de client
    // LiveKit natif — un participant natif en mesh natif y serait isolé.
    const mobileGroup =
      window.cordova &&
      (window.cordova.platformId === "android" ||
        window.cordova.platformId === "ios");
    const nativeGroupEligible =
      mobileGroup &&
      !this.groupIsMeeting &&
      !cameraDeviceId &&
      !microphoneDeviceId;
    if (nativeGroupEligible && !this.nativeCallMediaSupported()) {
      throw new Error("Le moteur média natif est indisponible pour l’appel de groupe.");
    }
    const useNativeMedia = nativeGroupEligible;
    if (useNativeMedia) {
      await this.startNativeCallMedia(!video);
      if (!this.nativeCallMediaActive) {
        throw new Error("Initialisation du média natif annulée.");
      }
      this.groupLocalStream = this.localStream;
      this.activeRTC = {
        getUserMedia: (c) => navigator.mediaDevices.getUserMedia(c),
        PeerConnection: window.LHMsPeerConnection,
        SessionDescription: function (description) {
          return { type: description.type, sdp: description.sdp };
        },
        IceCandidate: window.RTCIceCandidate,
      };
    } else {
      this.groupLocalStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          ...(microphoneDeviceId ? { deviceId: { exact: microphoneDeviceId } } : {}),
        },
        video: video
          ? {
              ...(cameraDeviceId
                ? { deviceId: { exact: cameraDeviceId } }
                : { facingMode: "user" }),
              width: { ideal: 640 },
              height: { ideal: 480 },
              frameRate: { ideal: 24 },
            }
          : false,
      });
    }

    this.groupIsMuted = false;
    this.groupIsCamOff = false;
    this.groupIsFrontCamera = true;
    this.isScreenSharing = false;

    // Initialiser mon propre \u00E9tat de partage d'\u00E9cran
    this.groupPeerStates.set(this.myId, {
      micMuted: this.groupIsMuted,
      camOff: this.groupIsCamOff,
      screenSharing: false
    });

    // Route audio par d\u00E9faut : haut-parleur en vid\u00E9o, \u00E9couteur en audio.
    if (this.isAndroid()) {
      try {
        await this.setAudioRoute(video ? "speaker" : "earpiece");
        this.groupSpeakerOn = this.currentAudioRoute === "speaker";
      } catch (audioError) {
        console.warn("\u26A0\uFE0F Erreur initialisation route audio groupe (poursuite quand m\u00EAme):", audioError);
        this.groupSpeakerOn = !!video;
        this.currentAudioRoute = video ? "speaker" : "earpiece";
      }
    } else {
      this.groupSpeakerOn = !!video;
      if (this.isIOS() && typeof activerAudioSessionIOS === "function") {
        activerAudioSessionIOS(this.groupSpeakerOn ? "speaker" : "receiver");
      }
    }
  };

  // Coupe / r\u00E9active MON micro et pr\u00E9vient les autres.
  toggleGroupMic = () => {
    if (!this.groupLocalStream) return;
    const track = this.groupLocalStream.getAudioTracks()[0];
    if (!track) return;

    this.groupIsMuted = !this.groupIsMuted;
    track.enabled = !this.groupIsMuted;
    this.updateGroupMicUI();
    this.updateGroupTile(this.myId);
    if (this.groupIsMuted) this.showCallToast("Micro coup\u00E9");
    this.sendGroupSignalToAll({
      kind: "state",
      micMuted: this.groupIsMuted,
      camOff: this.groupIsCamOff,
    });
  };

  // Coupe / r\u00E9active MA cam\u00E9ra et pr\u00E9vient les autres.
  // Permet maintenant d'activer la cam\u00E9ra m\u00EAme dans un appel audio.
  toggleGroupCamera = async () => {
    if (!this.groupLocalStream) return;

    // MÉDIA NATIF AUDIO SEUL : pas d'upgrade caméra en cours d'appel audio
    // natif (la caméra native n'est pas démarrée, renégociation non supportée).
    if (this.nativeCallMediaActive && this.nativeCallAudioOnly) {
      this.showCallToast("Caméra indisponible pendant un appel audio");
      return;
    }

    const videoTrack = this.groupLocalStream.getVideoTracks()[0];

    // Si pas de piste vid\u00E9o (appel audio), l'ajouter
    if (!videoTrack) {
      try {
        if (this.isIOS()) {
          await this.ensureMediaAuthorizedIOS();
        }

        console.log("\uD83D\uDCF9 [GROUPE] Activation cam\u00E9ra - Obtention du stream vid\u00E9o...");
        const videoStream = await navigator.mediaDevices.getUserMedia({
          video: {
            facingMode: this.groupIsFrontCamera ? "user" : "environment",
            width: { ideal: 640 },
            height: { ideal: 480 },
          },
        });

        const newVideoTrack = videoStream.getVideoTracks()[0];
        newVideoTrack.enabled = true;
        console.log("\uD83D\uDCF9 [GROUPE] Nouvelle piste vid\u00E9o cr\u00E9\u00E9e:", newVideoTrack.id);

        // Ajouter la piste vid\u00E9o au stream existant
        this.groupLocalStream.addTrack(newVideoTrack);
        console.log("\uD83D\uDCF9 [GROUPE] Piste vid\u00E9o ajout\u00E9e au groupLocalStream");

        // Ajouter la piste \u00E0 toutes les connexions WebRTC existantes et ren\u00E9gocier
        console.log(`\uD83D\uDCF9 [GROUPE] Ren\u00E9gociation avec ${this.groupPeers.size} pairs...`);
        for (const [peerId, peer] of this.groupPeers.entries()) {
          if (peer.pc) {
            console.log(`\uD83D\uDCF9 [GROUPE] Ajout piste vid\u00E9o \u00E0 ${peerId}...`);
            peer.pc.addTrack(newVideoTrack, this.groupLocalStream);
            // Ren\u00E9gocier pour que l'autre c\u00F4t\u00E9 re\u00E7oive la nouvelle piste vid\u00E9o
            await this.renegotiateWithPeer(peerId);
            console.log(`\uD83D\uDCF9 [GROUPE] Ren\u00E9gociation termin\u00E9e avec ${peerId}`);
          }
        }

        // Marquer comme vid\u00E9o activ\u00E9e
        this.groupIsVideo = true;
        this.groupIsCamOff = false;

        // Mettre \u00E0 jour l'interface
        const ui = this.interfaceGroup;
        if (ui) ui.dataset.video = "true";

        this.updateGroupCamUI();
        this.updateGroupTile(this.myId);
        this.sendGroupSignalToAll({
          kind: "state",
          micMuted: this.groupIsMuted,
          camOff: this.groupIsCamOff,
        });

        this.showCallToast("Cam\u00E9ra activ\u00E9e");
        console.log("\u2705 [GROUPE] Cam\u00E9ra activ\u00E9e avec succ\u00E8s");
      } catch (error) {
        console.error("\u274C [GROUPE] Erreur activation cam\u00E9ra :", error);
        this.showCallToast("Impossible d'activer la cam\u00E9ra");
      }
      return;
    }

    // Cam\u00E9ra d\u00E9j\u00E0 pr\u00E9sente : toggle on/off
    this.groupIsCamOff = !this.groupIsCamOff;
    videoTrack.enabled = !this.groupIsCamOff;

    // Si on active la cam\u00E9ra et groupIsVideo \u00E9tait false, le mettre \u00E0 true
    if (!this.groupIsCamOff && !this.groupIsVideo) {
      this.groupIsVideo = true;
      const ui = this.interfaceGroup;
      if (ui) ui.dataset.video = "true";
    }

    this.updateGroupCamUI();
    this.updateGroupTile(this.myId);
    this.sendGroupSignalToAll({
      kind: "state",
      micMuted: this.groupIsMuted,
      camOff: this.groupIsCamOff,
    });
  };

  // Bascule cam\u00E9ra avant / arri\u00E8re : la nouvelle piste remplace l'ancienne
  // dans CHAQUE connexion (replaceTrack), sans ren\u00E9gociation.
  switchGroupCamera = async () => {
    if (!this.groupLocalStream || this._groupSwitching) return;

    if (this.nativeCallMediaActive) {
      this._groupSwitching = true;
      try {
        const facing = await new Promise((resolve, reject) => {
          window.cordova.plugins.liveHost.flip(resolve, reject);
        });
        this.groupIsFrontCamera = facing === "user";
        this.updateNativeCallRoom();
      } catch (error) {
        console.error("Échec du changement de caméra natif du groupe :", error);
        this.showCallToast("Impossible de changer de caméra");
      } finally {
        this._groupSwitching = false;
      }
      return;
    }

    // Si pas de piste vid\u00E9o, activer d'abord la cam\u00E9ra
    const oldTrack = this.groupLocalStream.getVideoTracks()[0];
    if (!oldTrack) {
      await this.toggleGroupCamera();
      return;
    }

    this._groupSwitching = true;
    const nextFacing = this.groupIsFrontCamera ? "environment" : "user";

    try {
      // Android : il faut lib\u00E9rer l'ancienne cam\u00E9ra avant d'ouvrir l'autre.
      oldTrack.stop();

      const newStream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: nextFacing },
          width: { ideal: 640 },
          height: { ideal: 480 },
          frameRate: { ideal: 24 },
        },
      });
      const newTrack = newStream.getVideoTracks()[0];
      newTrack.enabled = !this.groupIsCamOff;

      for (const peer of this.groupPeers.values()) {
        const sender = peer.pc.getSenders().find((s) => s.track && s.track.kind === "video");
        if (sender) await sender.replaceTrack(newTrack);
      }

      this.groupLocalStream.removeTrack(oldTrack);
      this.groupLocalStream.addTrack(newTrack);
      this.groupIsFrontCamera = !this.groupIsFrontCamera;
      this.updateGroupTile(this.myId);
    } catch (e) {
      console.error("\u274C [GROUPE] switchGroupCamera :", e);
      this.showCallToast("Impossible de changer de cam\u00E9ra");
    } finally {
      this._groupSwitching = false;
    }
  };

  // Haut-parleur <-> \u00E9couteur.
  toggleGroupSpeaker = async () => {
    this.groupSpeakerOn = !this.groupSpeakerOn;
    if (this.isAndroid()) {
      await this.setAudioRoute(this.groupSpeakerOn ? "speaker" : "earpiece");
      this.groupSpeakerOn = this.currentAudioRoute === "speaker";
    } else if (this.isIOS() && typeof activerAudioSessionIOS === "function") {
      activerAudioSessionIOS(this.groupSpeakerOn ? "speaker" : "receiver");
    }
    this.updateGroupSpeakerUI();
  };

  // ===== SYST\u00C8ME DE LIKE =====
  // Envoyer un like \u00E0 tous les participants de l'appel de groupe
  sendGroupLike = () => {
    if (!this.groupRoomId) return;
    const likeEmoji = "\u2764\uFE0F";
    this.sendSignal({
      type: "group-like",
      roomId: this.groupRoomId,
      emoji: likeEmoji,
      userId: this.myId,
    });
    // Animation locale sur notre propre tuile
    this.showLikeAnimation(this.myId, likeEmoji);
  };

  // Envoyer un like pour l'appel vid\u00E9o 1-\u00E0-1
  sendVideoLike = () => {
    if (!this.targetUserId) {
      console.warn("\u26A0\uFE0F [LIKE-1TO1] targetUserId est null, impossible d'envoyer le like");
      return;
    }
    const likeEmoji = "\u2764\uFE0F";
    this.sendSignal({
      type: "call-like",
      targetId: this.targetUserId,
      emoji: likeEmoji,
      userId: this.myId,
    });
    // Animation locale
    this.showVideoLikeAnimation("local", likeEmoji);
  };

  // Animation de like sur la tuile d'un participant (groupe)
  // NB : les tuiles sont stock\u00E9es dans this.groupTiles (Map), elles n'ont pas d'id DOM.
  showLikeAnimation = (userId, emoji) => {
    const tile = this.groupTiles && this.groupTiles.get(userId);
    if (!tile) {
      console.warn(`\u26A0\uFE0F [LIKE] Tuile non trouv\u00E9e pour ${userId}`);
      return;
    }
    const like = document.createElement("div");
    like.className = "like-animation";
    like.textContent = emoji;
    tile.appendChild(like);
    setTimeout(() => like.remove(), 3000);
  };

  // Animation de like sur la vid\u00E9o (1-\u00E0-1) : "local" ou "remote"
  showVideoLikeAnimation = (videoType, emoji) => {
    const videoElement = document.getElementById(videoType === "local" ? "local-video" : "remote-video");
    const host = videoElement && videoElement.closest(".video-call-container");
    if (!host) {
      console.warn(`\u26A0\uFE0F [LIKE-1TO1] Conteneur vid\u00E9o non trouv\u00E9 pour ${videoType}`);
      return;
    }
    const like = document.createElement("div");
    like.className = "like-animation like-animation-video";
    like.textContent = emoji;
    host.appendChild(like);
    setTimeout(() => like.remove(), 3000);
  };

  // R\u00E9ception d'un like (groupe)
  handleGroupLike = (data) => {
    if (!data.userId || !data.emoji) return;
    this.showLikeAnimation(data.userId, data.emoji);
  };

  // R\u00E9ception d'un like (1-\u00E0-1)
  handleCallLike = (data) => {
    if (!data.userId || !data.emoji) return;
    this.showVideoLikeAnimation("remote", data.emoji);
  };

  // --- Mises \u00E0 jour visuelles des boutons de la barre de contr\u00F4les ---
  updateGroupMicUI = () => {
    document
      .querySelectorAll(".js-group-mic-btn")
      .forEach((b) => b.classList.toggle("active-mute", this.groupIsMuted));
    document.querySelectorAll(".js-group-mic-icon").forEach((i) => {
      i.className = this.groupIsMuted
        ? "fa-solid fa-microphone-slash js-group-mic-icon"
        : "fa-solid fa-microphone js-group-mic-icon";
    });
  };

  updateGroupCamUI = () => {
    document
      .querySelectorAll(".js-group-cam-btn")
      .forEach((b) => b.classList.toggle("active-mute", this.groupIsCamOff));
    document.querySelectorAll(".js-group-cam-icon").forEach((i) => {
      i.className = this.groupIsCamOff
        ? "fa-solid fa-video-slash js-group-cam-icon"
        : "fa-solid fa-video js-group-cam-icon";
    });
  };

  updateGroupSpeakerUI = () => {
    document
      .querySelectorAll(".js-group-speaker-btn")
      .forEach((b) => b.classList.toggle("active", this.groupSpeakerOn));
    document.querySelectorAll(".js-group-speaker-icon").forEach((i) => {
      i.className = this.groupSpeakerOn
        ? "fa-solid fa-volume-high js-group-speaker-icon"
        : "fa-solid fa-phone-volume js-group-speaker-icon";
    });
  };

  /* =========================================================
     GROUPE \u2014 SECTION 5 : LANCER UN APPEL DE GROUPE
     D\u00E9clench\u00E9 depuis l'accueil quand le champ ID contient
     plusieurs identifiants (voir makeCall).
  ========================================================= */

  startGroupCall = async (ids, video = false) => {
    if (this.wsReadyState !== WebSocket.OPEN) {
      alert("Vous n'\u00EAtes pas connect\u00E9 au serveur.");
      return;
    }
    if (this.peerConnection || this.groupRoomId || this.groupPendingInvite || this.groupCreating) {
      alert("Un appel est d\u00E9j\u00E0 en cours.");
      return;
    }

    const invitees = (ids || []).filter((id) => id && id !== this.myId);
    if (invitees.length < 1) {
      alert("Veuillez saisir au moins un ID valide.");
      return;
    }
    if (invitees.length + 1 > CallManager.GROUP_MAX_PARTICIPANTS) {
      alert(`Maximum ${CallManager.GROUP_MAX_PARTICIPANTS} participants (vous inclus).`);
      return;
    }

    this.groupIsVideo = !!video;
    this.groupIsMeeting = false;
    this.groupCreating = true;
    this.groupIsLeaving = false;
    this.updateStatus("Initialisation m\u00E9dia...");

    try {
      // 1) M\u00E9dia pr\u00EAt AVANT d'annoncer quoi que ce soit au serveur :
      //    ainsi une offre WebRTC re\u00E7ue tr\u00E8s t\u00F4t trouve d\u00E9j\u00E0 mon flux.
      await this.acquireGroupMedia(this.groupIsVideo);

      // 2) \u00C9cran de groupe + cr\u00E9ation de la salle (voir sendGroupCreate).
      this.sendGroupCreate(invitees);
    } catch (error) {
      console.error("\u274C [GROUPE] startGroupCall :", error);
      alert("Impossible de d\u00E9marrer l'appel de groupe (micro/cam\u00E9ra ?).");
      this.finishGroupCall();
    }
  };

  // Partie commune "cr\u00E9er la salle" : utilis\u00E9e par startGroupCall (nouvel appel)
  // ET par convertCallToGroup (transformation d'un appel 1-\u00E0-1).
  // Pr\u00E9requis : groupLocalStream et groupIsVideo sont d\u00E9j\u00E0 renseign\u00E9s.
  //   invitees       : IDs \u00E0 faire sonner / \u00E0 rappeler dans la salle
  //   elapsedSeconds : temps d\u00E9j\u00E0 \u00E9coul\u00E9 (on garde le chrono d'un appel 1-\u00E0-1)
  sendGroupCreate = (invitees, elapsedSeconds = 0) => {
    // 1) V\u00E9rifier wsReadyState === OPEN et myId d\u00E9fini
    if (this.wsReadyState !== WebSocket.OPEN) {
      console.error("[GROUPE] WebSocket non connect\u00E9, impossible d'envoyer group-create");
      this.finishGroupCall("Pas de connexion serveur");
      return;
    }

    if (!this.myId) {
      console.error("[GROUPE] myId non d\u00E9fini, impossible d'envoyer group-create");
      this.finishGroupCall("Identifiant utilisateur manquant");
      return;
    }

    // 2) Log explicite
    console.log("[GROUPE] envoi group-create", { invitedIds: invitees, isVideo: this.groupIsVideo, myId: this.myId });

    this.groupCreating = true;

    // Liste provisoire (le vrai roster arrive du serveur juste apr\u00E8s).
    this.groupRoster = [
      { userId: this.myId, state: "JOINED" },
      ...invitees.map((id) => ({ userId: id, state: "RINGING" })),
    ];
    this.showGroupScreen(elapsedSeconds);

    // Cr\u00E9ation de la salle : le serveur fait sonner tout le monde.
    const sent = this.sendSignal({
      type: "group-create",
      isVideo: this.groupIsVideo,
      invitedIds: invitees,
    });

    // 3) Si sendSignal retourne false \u2192 finishGroupCall imm\u00E9diatement
    if (!sent) {
      console.error("[GROUPE] sendSignal a \u00E9chou\u00E9, impossible d'envoyer group-create");
      this.finishGroupCall("Pas de connexion serveur");
      return;
    }

    // Garde-fou : si le serveur ne r\u00E9pond pas, on annule proprement.
    clearTimeout(this.groupRequestTimer);
    this.groupRequestTimer = setTimeout(() => {
      if (this.groupCreating) {
        console.error("[GROUPE] TIMEOUT group-created non re\u00E7u \u2014 v\u00E9rifier serveur / r\u00E9seau / register-user");
        console.error("[GROUPE] SIGNALING_SERVER_URL utilis\u00E9 :", CallManager.SIGNALING_SERVER_URL);
        this.finishGroupCall("Impossible de cr\u00E9er l'appel de groupe");
      }
    }, CallManager.GROUP_REQUEST_TIMEOUT_MS);
  };

  /* =========================================================
     GROUPE \u2014 SECTION 6 : APPEL ENTRANT DE GROUPE
     (r\u00E9utilise l'\u00E9cran interface-2 ; acceptCall / rejectCall
      redirigent ici quand groupPendingInvite existe)
  ========================================================= */

  // Le serveur nous invite : on affiche l'\u00E9cran d'appel entrant.
  handleGroupInvite = (data) => {
    // 1-\u00E0-1 -> groupe : la personne avec qui JE SUIS EN APPEL m'ajoute \u00E0 sa salle.
    // Pas de sonnerie : on bascule automatiquement (voir joinGroupFromCall).
    // FIX: Accepter m\u00EAme si l'\u00E9tat de connexion est transient (disconnected, connecting, etc.)
    // tant qu'on a un peerConnection actif avec l'appelant
    if (this.peerConnection && this.targetUserId === data.from && !this.groupRoomId) {
      console.log("\uD83D\uDD00 [GROUPE] Transformation automatique - peerConnection existe avec", data.from, ", \u00E9tat:", this.peerConnection.connectionState || this.peerConnection.iceConnectionState);
      this.joinGroupFromCall(data);
      return;
    }

    // D\u00E9j\u00E0 occup\u00E9 (appel 1-\u00E0-1 ou autre salle) -> refus automatique.
    if (this.peerConnection || (this.groupRoomId && this.groupRoomId !== data.roomId)) {
      this.sendSignal({ type: "group-decline", roomId: data.roomId });
      return;
    }

    // Si on a le m\u00EAme groupRoomId mais qu'on a d\u00E9j\u00E0 quitt\u00E9 (pas de localStream ni de peers), accepter la r\u00E9invitation
    if (this.groupRoomId === data.roomId) {
      if (!this.groupLocalStream && this.groupPeers.size === 0) {
        console.log(`\uD83D\uDD04 [GROUPE] R\u00E9invitation accept\u00E9e pour la salle ${data.roomId} (avions quitt\u00E9)`);
        // Nettoyer l'ancien roomId pour accepter comme nouvelle invitation
        this.groupRoomId = null;
      } else {
        return; // d\u00E9j\u00E0 actif dans cette salle
      }
    }

    this.groupPendingInvite = {
      roomId: data.roomId,
      from: data.from,
      isVideo: data.isVideo === true || data.isVideo === "true",
      roster: Array.isArray(data.roster) ? data.roster : [],
    };
    this.showGroupIncoming();

    // Si personne ne r\u00E9pond, l'invitation dispara\u00EEt (le serveur la marque MISSED).
    clearTimeout(this.groupInviteTimer);
    this.groupInviteTimer = setTimeout(
      () => this.dismissGroupInvite("Appel de groupe manqu\u00E9"),
      CallManager.GROUP_INVITE_TIMEOUT_MS + 2000,
    );
  };

  // Affiche "X vous appelle avec Y, Z" sur l'\u00E9cran d'appel entrant.
  showGroupIncoming = () => {
    const inv = this.groupPendingInvite;
    if (!inv) return;

    // Compter le nombre de participants JOINED (d\u00E9j\u00E0 dans l'appel)
    const joinedCount = inv.roster.filter((r) => r.state === "JOINED").length;
    const type = inv.isVideo ? "vid\u00E9o" : "audio";
    
    // Afficher le nombre de participants comme WhatsApp
    // Ex: "Appel de groupe vid\u00E9o (3 participants)" ou "Appel de groupe audio"
    const participantText = joinedCount > 1 ? ` (${joinedCount} participants)` : "";

    this.setContactName(inv.from);
    this.updateStatus(`Appel de groupe ${type}${participantText}`);
    this.showInterface(this.interfaceReceiver);
    this.startVibration();
  };

  // L'utilisateur accepte (bouton vert ou notification) : on rejoint la salle.
  acceptGroupInvite = async () => {
    const inv = this.groupPendingInvite;
    if (!inv || this.groupAcceptInProgress) return;
    this.groupAcceptInProgress = true;

    this.stopVibration();
    clearTimeout(this.groupInviteTimer);

    try {
      this.updateStatus("Connexion \u00E0 l'appel...");
      this.groupRoomId = inv.roomId;
      this.groupIsVideo = inv.isVideo;
      this.groupIsLeaving = false;

      // M\u00E9dia pr\u00EAt AVANT de rejoindre (voir startGroupCall).
      await this.acquireGroupMedia(this.groupIsVideo);

      // Liste provisoire : moi + ce que l'invitation contenait.
      const known = inv.roster.filter((r) => r.userId !== this.myId);
      if (!known.some((r) => r.userId === inv.from)) {
        known.unshift({ userId: inv.from, state: "JOINED" });
      }
      this.groupRoster = [{ userId: this.myId, state: "JOINED" }, ...known];
      this.groupPendingInvite = null;

      this.showGroupScreen();
      this.sendSignal({ type: "group-join", roomId: inv.roomId });

      // Garde-fou : si le serveur ne confirme pas, on abandonne.
      this.groupJoinPending = true;
      clearTimeout(this.groupRequestTimer);
      this.groupRequestTimer = setTimeout(() => {
        if (this.groupJoinPending) {
          this.finishGroupCall("Impossible de rejoindre l'appel");
        }
      }, CallManager.GROUP_REQUEST_TIMEOUT_MS);
    } catch (error) {
      console.error("\u274C [GROUPE] acceptGroupInvite :", error);
      this.sendSignal({ type: "group-decline", roomId: inv.roomId });
      this.groupPendingInvite = null;
      this.finishGroupCall("Impossible de rejoindre l'appel");
    } finally {
      this.groupAcceptInProgress = false;
    }
  };

  // L'utilisateur refuse : le serveur passe son \u00E9tat \u00E0 DECLINED.
  declineGroupInvite = () => {
    const inv = this.groupPendingInvite;
    if (inv) this.sendSignal({ type: "group-decline", roomId: inv.roomId });
    this.dismissGroupInvite();
  };

  // Ferme l'\u00E9cran d'appel entrant de groupe (refus, expiration, salle ferm\u00E9e).
  dismissGroupInvite = (message) => {
    clearTimeout(this.groupInviteTimer);
    this.groupPendingInvite = null;
    this.stopVibration();
    this.closeInterfaces();
    this.updateStatus("En ligne");
    this.closeNativeIncomingCallScreenIfNeeded();
    if (message) this.showCallToast(message);
  };

  // Notification push (application ferm\u00E9e / en arri\u00E8re-plan).
  // action : "accept" | "reject" | "open" (clic sur la notification).
  handleGroupPush = async (data, action) => {
    const roomId = data.roomId;
    if (!roomId) return;

    if (action === "reject") {
      await this.ensureSocketReady();
      this.sendSignal({ type: "group-decline", roomId });
      return;
    }
    if (this.groupRoomId || this.peerConnection) return;

    this.groupPendingInvite = {
      roomId,
      from: data.from || data.callerId || "Inconnu",
      isVideo: data.isVideo === true || data.isVideo === "true",
      roster: [],
    };
    await this.ensureSocketReady();

    if (action === "accept") {
      await this.acceptGroupInvite();
    } else {
      this.showGroupIncoming();
      // On v\u00E9rifie que la salle existe encore (r\u00E9ponse : group-info / group-ended).
      this.sendSignal({ type: "group-get-info", roomId });
    }
  };

  /* =========================================================
     GROUPE \u2014 SECTION 7 : MESSAGES RE\u00C7US DU SERVEUR
     (aiguill\u00E9s depuis handleSignalMessage)
  ========================================================= */

  handleGroupMessage = (action, data) => {
    switch (action) {
      // Le serveur confirme la cr\u00E9ation de la salle (nous = cr\u00E9ateur).
      case "group-created":
        console.log("[GROUPE] group-created re\u00E7u", data);
        if (!this.groupCreating) {
          // Annul\u00E9 entre-temps : on quitte la salle fant\u00F4me.
          this.sendSignal({ type: "group-leave", roomId: data.roomId });
          return;
        }
        this.groupCreating = false;
        this.groupRoomId = data.roomId;
        clearTimeout(this.groupRequestTimer);

        // \u2705 Appliquer le roster re\u00E7u s'il est un tableau non vide
        if (Array.isArray(data.roster) && data.roster.length > 0) {
          console.log("[GROUPE] Application du roster re\u00E7u dans group-created :", data.roster);
          this.applyGroupRoster(data.roster, true);
        }

        // \u2705 Fermer l'ancien peerConnection 1-\u00E0-1 maintenant que le groupe est cr\u00E9\u00E9
        // Cela permet une transition fluide sans coupure
        this.closePeerConnectionSilently(this._oldPeerConnection);
        this._oldPeerConnection = null;
        break;

      // On nous invite.
      case "group-invite":
        this.handleGroupInvite(data);
        break;

      // R\u00E9ponse \u00E0 group-get-info (ouverture via notification).
      case "group-info":
        if (this.groupPendingInvite && this.groupPendingInvite.roomId === data.roomId) {
          this.groupPendingInvite.isVideo = data.isVideo === true || data.isVideo === "true";
          this.groupPendingInvite.roster = data.roster || [];
          this.showGroupIncoming();
        }
        break;

      // Le serveur confirme que nous avons rejoint la salle.
      case "group-joined":
        if (data.roomId !== this.groupRoomId) return;
        this.groupJoinPending = false;
        clearTimeout(this.groupRequestTimer);
        if (this.groupRejoining) {
          // Reconnexion : on repart de connexions WebRTC neuves.
          this.groupRejoining = false;
          this.closeAllGroupPeers();
        }
        this.applyGroupRoster(data.roster, true);
        break;

      // Liste des participants mise \u00E0 jour (diffus\u00E9e \u00E0 chaque changement).
      case "group-roster":
        if (data.roomId !== this.groupRoomId) return;
        this.groupJoinPending = false;
        clearTimeout(this.groupRequestTimer);
        // Pendant une reconnexion on attend "group-joined" pour toucher aux pairs.
        this.applyGroupRoster(data.roster, !this.groupRejoining);
        break;

      // Signalisation WebRTC d'un autre participant.
      case "group-signal":
        this.handleGroupSignal(data);
        break;

      // La salle est ferm\u00E9e (plus personne dedans).
      case "group-ended":
        if (this.groupPendingInvite && this.groupPendingInvite.roomId === data.roomId) {
          this.dismissGroupInvite("Appel de groupe termin\u00E9");
        } else if (data.roomId === this.groupRoomId) {
          this.finishGroupCall("Appel de groupe termin\u00E9");
        }
        break;

      // Erreur (salle pleine, introuvable, non autoris\u00E9...).
      case "group-error":
        console.warn("\u26A0\uFE0F [GROUPE] erreur serveur :", data.reason);
        if (this.groupPendingInvite && this.groupPendingInvite.roomId === data.roomId) {
          this.dismissGroupInvite(data.reason || "Appel de groupe indisponible");
        } else if (data.roomId === this.groupRoomId && (this.groupJoinPending || this.groupCreating)) {
          // Sur r\u00E9ception group-error pendant groupCreating : finishGroupCall imm\u00E9diatement
          this.finishGroupCall(data.reason || "Impossible de rejoindre l'appel");
        } else if (
          // AUTO-R\u00C9PARATION salle d'attente : salle introuvable apr\u00E8s un
          // red\u00E9marrage serveur, pr\u00E9sence obsol\u00E8te, coupure pendant le join\u2026
          // On rejoue meeting-join : le serveur renvoie meeting-waiting, qui
          // relance proprement le group-join (et l'\u00E9change WebRTC).
          data.roomId && data.roomId === this.meetingWaitingRoomId
          && this.meetingPendingCode
          && typeof this.handleMeetingWaiting === "function"
          && Date.now() - (this._waitingRejoinLastAttempt || 0) > 15000
        ) {
          this._waitingRejoinLastAttempt = Date.now();
          console.log("\uD83D\uDCC5 [MEETING] Salle d'attente perdue \u2014 rejoue meeting-join :", this.meetingPendingCode);
          this.sendSignal({ type: "meeting-join", code: this.meetingPendingCode });
        } else {
          this.showCallToast(data.reason || "Erreur d'appel de groupe");
        }
        break;

      // Un invit\u00E9 est d\u00E9j\u00E0 dans un autre appel.
      case "group-busy":
        console.log(`[GROUPE] group-busy re\u00E7u : ${data.userId} est d\u00E9j\u00E0 en appel`);
        this.showCallToast(`${data.userId} est d\u00E9j\u00E0 en appel`);
        // NE PAS annuler toute la cr\u00E9ation si d'autres invit\u00E9s sont OK (la salle existe d\u00E9j\u00E0)
        break;

      // ===== SYST\u00C8ME DE LIKE =====
      case "group-like":
        this.handleGroupLike(data);
        break;
    }
  };

  // Apr\u00E8s une (re)connexion WebSocket : si on est dans une salle, on la rejoint
  // \u00E0 nouveau (le serveur nous avait marqu\u00E9 LEFT \u00E0 la coupure).
  onGroupSocketRegistered = () => {
    // \u2705 R\u00E9essayer la cr\u00E9ation/jonction de groupe si elle \u00E9tait en cours
    if (this._groupRequestRetryNeeded && this._groupRequestRetryData) {
      console.log("\uD83D\uDD04 [GROUPE] R\u00E9essai de la cr\u00E9ation/jonction apr\u00E8s reconnexion");
      const retryData = this._groupRequestRetryData;
      this._groupRequestRetryNeeded = false;
      this._groupRequestRetryData = null;

      if (retryData.creating) {
        // R\u00E9essayer la cr\u00E9ation
        this.groupCreating = true;
        this.groupIsVideo = retryData.isVideo;
        this.sendGroupCreate(retryData.invitees);
      } else if (retryData.roomId) {
        // R\u00E9essayer la jonction
        this.groupJoinPending = true;
        this.groupRoomId = retryData.roomId;
        this.groupIsVideo = retryData.isVideo;
        this.sendSignal({ type: "group-join", roomId: retryData.roomId });
      }
      return;
    }

    if (!this.groupRoomId || this.groupCreating || this.groupIsLeaving || !this.groupLocalStream) return;
    console.log("\uD83D\uDD04 [GROUPE] re-jonction de la salle apr\u00E8s reconnexion");
    this.groupRejoining = true;
    this.sendSignal({ type: "group-join", roomId: this.groupRoomId });
  };

  // Applique la liste officielle du serveur : met \u00E0 jour les pairs WebRTC et la grille.
  // syncPeers = false : on met seulement l'affichage \u00E0 jour (reconnexion en cours).
    // Nom \u00E0 afficher pour un participant (nom envoy\u00E9 par le serveur, sinon l'identifiant)
  getGroupDisplayName = (userId) => {
    if (userId === this.myId) return "Vous";
    const r = Array.isArray(this.groupRoster)
      ? this.groupRoster.find((x) => x.userId === userId)
      : null;
    return (r && r.name) || userId;
  };
  applyGroupRoster = (roster, syncPeers = true) => {
    if (!Array.isArray(roster)) return;
    this.groupRoster = roster;

    console.log(`\uD83D\uDCCB [GROUPE] Roster re\u00E7u:`, roster.map(r => `${r.userId}(${r.state})`).join(", "));

    // D\u00E8s que le serveur ne la voit plus "RINGING", la personne n'est plus "en migration".
    this.groupMigratingIds.forEach((id) => {
      const r = roster.find((x) => x.userId === id);
      if (!r || r.state !== "RINGING") this.groupMigratingIds.delete(id);
    });

    const me = roster.find((r) => r.userId === this.myId);
    if (syncPeers && me && me.state === "JOINED" && this.groupLocalStream) {
      const joinedOthers = roster
        .filter((r) => r.userId !== this.myId && r.state === "JOINED")
        .map((r) => r.userId);

      if (joinedOthers.length) this.groupEverHadPeer = true;

      // 1) Ceux qui ne sont plus dans l'appel : on ferme leur connexion.
      Array.from(this.groupPeers.keys()).forEach((id) => {
        if (!joinedOthers.includes(id)) {
          console.log(`\uD83D\uDD0C [GROUPE] Fermeture connexion avec: ${id}`);
          this.closeGroupPeer(id);
          this.groupPeerStates.delete(id);
          this.groupRetryCount.delete(id);
        }
      });

      // 2) Identifier les nouveaux participants AVANT de cr\u00E9er les connexions
      const existingPeersBefore = Array.from(this.groupPeers.keys());
      const newParticipants = joinedOthers.filter(id => !existingPeersBefore.includes(id));

      // 3) Nouveaux arrivants : SEUL l'initiateur (ID le plus petit) cr\u00E9e la
      //    connexion et envoie l'offre ; l'autre attend l'offre (handleGroupOffer).
      joinedOthers.forEach((id) => {
        if (!this.groupPeers.has(id) && this.isGroupInitiator(id)) {
          console.log(`\uD83D\uDD17 [GROUPE] Nouveau participant ${id} - cr\u00E9ation de connexion`);
          this.createGroupPeer(id)
            .then(() => this.sendGroupOffer(id))
            .catch((error) => console.error(`Erreur de connexion avec ${id}:`, error));
        }
      });

      // 3bis) Filet de s\u00E9curit\u00E9 : si un participant JOINED du roster n'a
      //    toujours aucune connexion avec nous apr\u00E8s un d\u00E9lai, cr\u00E9er l'offre
      //    quand m\u00EAme (d\u00E9lai d\u00E9synchronis\u00E9 pour \u00E9viter le conflit d'offres
      //    simultan\u00E9es). Couvre le cas des offres initiales perdues : ex. le
      //    serveur a fait basculer les invit\u00E9s en salle live avant que le
      //    client de l'h\u00F4te n'ait re\u00E7u son meeting-joined (groupRoomId pas
      //    encore fix\u00E9 -> signaux jet\u00E9s, h\u00F4te jamais connect\u00E9).
      joinedOthers.forEach((id) => {
        if (this.groupPeers.has(id)) return;
        const previous = this._groupPeerWatchdogs.get(id);
        if (previous) clearTimeout(previous);
        const delayMs = 6000 + Math.floor(Math.random() * 5000); // 6-11 s
        const timer = setTimeout(() => {
          this._groupPeerWatchdogs.delete(id);
          const rosterNow = (this.groupRoster || []).find((r) => r.userId === id);
          if (!rosterNow || rosterNow.state !== "JOINED") return;
          if (this.groupPeers.has(id)) return;
          if (!this.groupLocalStream) return;
          console.log(`\uD83D\uDEE1\uFE0F [GROUPE] Filet de s\u00E9curit\u00E9 : offre de secours vers ${id}`);
          try {
            this.createGroupPeer(id).then(() => this.sendGroupOffer(id)).catch((err) => {
              console.warn(`\u26A0\uFE0F [GROUPE] Offre de secours \u00E9chou\u00E9e vers ${id}:`, err);
            });
          } catch (err) {
            console.warn(`\u26A0\uFE0F [GROUPE] Filet de s\u00E9curit\u00E9 erreur ${id}:`, err);
          }
        }, delayMs);
        this._groupPeerWatchdogs.set(id, timer);
      });

      // 4) NOTE IMPORTANTE : PAS de ren\u00E9gociation pour les nouveaux
      //    participants. L'ancien code relan\u00E7ait renegotiateWithPeer()
      //    ~100 ms apr\u00E8s la cr\u00E9ation d'un pair TOUT NEUF : \u00E0 100 ms l'offre
      //    initiale n'avait pas encore re\u00E7ue de r\u00E9ponse (have-local-offer),
      //    la 2e offre \u00E9crasait la 1re et la r\u00E9ponse arrivant pour l'offre 1
      //    \u00E9tait rejet\u00E9e (SDP incoh\u00E9rent) -> paire WebRTC morte. Sympt\u00F4me
      //    historique : un nouvel arrivant (ou un invit\u00E9 revenu) connect\u00E9
      //    uniquement avec certains participants (ex. l'h\u00F4te) et pas les
      //    autres. L'offre initiale contient d'ores et d\u00E9j\u00E0 TOUTES les pistes
      //    actives (createGroupPeer ajoute screen/cam/mic avant l'offre), et
      //    l'activation ult\u00E9rieure de cam\u00E9ra/partage passe par la
      //    ren\u00E9gociation d\u00E9di\u00E9e du toggle correspondant. Seuls les pairs d\u00E9j\u00E0
      //    CONNECT\u00C9S \u00E0 qui une piste a \u00E9t\u00E9 ajout\u00E9e entre-temps doivent \u00EAtre
      //    ren\u00E9goci\u00E9s (g\u00E9r\u00E9 par toggleGroupCamera/partage d'\u00E9cran).
      if (newParticipants.length > 0 && existingPeersBefore.length > 0) {
        console.log(`\uD83D\uDCF9 [GROUPE] Nouveaux participants: ${newParticipants.join(", ")} - envoi de l'\u00E9tat actuel (pas de ren\u00E9gociation, l'offre initiale porte d\u00E9j\u00E0 les pistes)`);

        // 5) Envoi de l'\u00E9tat actuel (micro, cam\u00E9ra, partage d'\u00E9cran) aux nouveaux participants
        //    pour qu'ils soient synchronis\u00E9s imm\u00E9diatement
        const myState = this.groupPeerStates.get(this.myId) || {
          micMuted: this.groupIsMuted,
          camOff: this.groupIsCamOff,
          screenSharing: this.isScreenSharing
        };
        console.log(`\uD83D\uDCE4 [GROUPE] Envoi de MON \u00E9tat aux nouveaux participants:`, myState);
        newParticipants.forEach((newId) => {
          this.sendGroupSignal(newId, {
            kind: "state",
            micMuted: myState.micMuted,
            camOff: myState.camOff,
            screenSharing: myState.screenSharing
          });
        });

        // 6) CRITIQUE : Demander aux participants existants d'envoyer leur \u00E9tat aux nouveaux
        //    afin que le nouveau participant sache QUI partage son \u00E9cran
        console.log(`\uD83D\uDD04 [GROUPE] Demande aux participants existants d'envoyer leur \u00E9tat aux nouveaux`);
        existingPeersBefore.forEach((existingId) => {
          const existingState = this.groupPeerStates.get(existingId);
          if (existingState) {
            console.log(`\uD83D\uDCE4 [GROUPE] Participant ${existingId} partage son \u00E9cran: ${existingState.screenSharing}`);
            // Envoyer un message de demande de mise \u00E0 jour d'\u00E9tat au participant existant
            // Le participant recevra ce message et renverra son \u00E9tat aux nouveaux
            this.sendGroupSignal(existingId, {
              kind: "request-state-broadcast",
              targetIds: newParticipants
            });
          }
        });
      }
    }

    this.renderGroupGrid();
    this.checkGroupAlone();
    if (this.groupIsMeeting && typeof this.updateMeetingParticipantCount === "function") {
      this.updateMeetingParticipantCount();
    }
    if (this.groupIsMeeting && typeof this.maybeStartMeetingTimer === "function") {
      this.maybeStartMeetingTimer();
    }
  };

  // Si on est le dernier dans l'appel (plus personne ne sonne), on quitte
  // apr\u00E8s un court d\u00E9lai, comme WhatsApp.
  checkGroupAlone = () => {
    const others = this.groupRoster.filter(
      (r) => r.userId !== this.myId && (r.state === "JOINED" || r.state === "RINGING"),
    );
    if (this.groupRoomId && this.groupRoster.length && others.length === 0 && !this.groupIsMeeting) {
      if (!this.groupAloneTimer) {
        this.groupAloneTimer = setTimeout(() => {
          this.groupAloneTimer = null;
          this.leaveGroupCall(
            this.groupEverHadPeer ? "Appel de groupe termin\u00E9" : "Personne n'a r\u00E9pondu",
          );
        }, CallManager.GROUP_ALONE_GRACE_MS);
      }
    } else if (this.groupAloneTimer) {
      clearTimeout(this.groupAloneTimer);
      this.groupAloneTimer = null;
    }

    // Si on passe de 3+ participants \u00E0 2 participants (moi + 1 autre),
    // basculer vers l'interface 1-\u00E0-1 normale (audio ou vid\u00E9o selon le type d'appel)
    if (this.groupRoomId && others.length === 1 && !this.groupIsMeeting) {
      const otherId = others[0].userId;
      if (!this.groupDowngradingToOneToOne) {
        this.groupDowngradingToOneToOne = true;
        console.log(`\uD83D\uDD04 [GROUPE] Bascule vers appel 1-\u00E0-1 ${this.groupIsVideo ? 'vid\u00E9o' : 'audio'} avec ${otherId}`);
        this.downgradeGroupToOneToOne(otherId);
      }
    }

    // Si on passe de 2 participants \u00E0 3+ participants,
    // rebasculer vers l'interface de groupe
    if (this.groupRoomId && others.length >= 2) {
      if (this.groupDowngradingToOneToOne) {
        this.groupDowngradingToOneToOne = false;
        console.log(`\uD83D\uDD04 [GROUPE] Bascule vers appel de groupe (${others.length} autres participants)`);
        this.upgradeToGroupInterface();
      }
    }
  };

  // Bascule de l'interface de groupe vers l'interface 1-\u00E0-1 (audio ou vid\u00E9o)
  downgradeGroupToOneToOne = (otherId) => {
    if (this.groupIsMeeting) {
      console.log("\uD83D\uDCC5 [MEETING] Bascule 1-\u00E0-1 d\u00E9sactiv\u00E9e dans une r\u00E9union planifi\u00E9e");
      this.groupDowngradingToOneToOne = false;
      return;
    }

    try {
      // R\u00E9cup\u00E9rer le peer WebRTC existant avec l'autre participant
      const peer = this.groupPeers.get(otherId);
      if (!peer || !peer.stream) {
        console.warn("\u26A0\uFE0F Pas de connexion avec l'autre participant, reste en mode groupe");
        this.groupDowngradingToOneToOne = false;
        return;
      }

      // D\u00E9terminer l'interface \u00E0 afficher selon le type d'appel
      const targetInterface = this.groupIsVideo ? this.interfaceVideo : this.interfaceSender;
      
      // Afficher l'interface 1-\u00E0-1 appropri\u00E9e
      this.showInterface(targetInterface);
      
      // Pour les appels vid\u00E9o : g\u00E9rer les \u00E9tats vid\u00E9o
      if (this.groupIsVideo) {
        this.setCallingState(false);
        this.setIncomingVideoState(false);

        // Attacher la vid\u00E9o distante au <video> remote-video
        const remoteVideo = document.getElementById("remote-video");
        if (!this.nativeCallMediaActive && remoteVideo && peer.stream) {
          remoteVideo.srcObject = peer.stream;
          remoteVideo.play().catch(e => console.warn("\u26A0\uFE0F Erreur play remote-video:", e));
        }

        // Afficher la vid\u00E9o locale
        const localVideo = document.getElementById("local-video");
        if (!this.nativeCallMediaActive && localVideo && this.groupLocalStream) {
          localVideo.srcObject = this.groupLocalStream;
          localVideo.play().catch(e => console.warn("\u26A0\uFE0F Erreur play local-video:", e));
        }

        // Masquer le placeholder
        const placeholder = document.querySelector(".remote-video-placeholder");
        if (placeholder) placeholder.classList.add("hidden");

        // Afficher les contr\u00F4les vid\u00E9o
        this.showControls();
        this.startControlsAutoHide();

        // Positionner la vid\u00E9o locale en bas \u00E0 droite
        this.placePipAtBottomRight();
      } else {
        // Pour les appels audio : afficher les contr\u00F4les audio
        this.toggleCallButtons(true);
        // S'assurer que les boutons de l'interface audio sont activ\u00E9s
        this.toggleCallControlButtons(true);
      }

      // Mettre \u00E0 jour le nom du contact
      this.setContactName(otherId);

      // IMPORTANT : Maintenir la connexion WebRTC active pour le raccrochage
      // Ne pas fermer le peer, car on doit continuer \u00E0 communiquer
      this.targetUserId = otherId;
      this.peerConnection = peer.pc;
      this.localStream = this.groupLocalStream;
      
      // Mettre \u00E0 jour le type d'appel pour le 1-\u00E0-1
      this.isVideoCall = this.groupIsVideo;
      this.updateNativeCallRoom();

      console.log(`\u2705 Bascule vers interface 1-\u00E0-1 ${this.groupIsVideo ? 'vid\u00E9o' : 'audio'} r\u00E9ussie`);
    } catch (error) {
      console.error("\u274C Erreur bascule vers 1-\u00E0-1:", error);
      this.groupDowngradingToOneToOne = false;
    }
  };

  // Bascule de l'interface 1-\u00E0-1 vers l'interface de groupe
  upgradeToGroupInterface = () => {
    try {
      // R\u00E9afficher l'interface de groupe
      this.showInterface(this.interfaceGroup);
      this.interfaceGroup.dataset.video = String(this.groupIsVideo);

      // R\u00E9initialiser la grille de groupe
      this.renderGroupGrid();

      // Mettre \u00E0 jour les contr\u00F4les de groupe
      this.updateGroupMicUI();
      this.updateGroupCamUI();
      this.updateGroupSpeakerUI();

      // D\u00E9marrer/continuer le timer de groupe
      if (!this.groupTimerInterval) {
        this.startGroupTimer();
      }

      // D\u00E9marrer/continuer la d\u00E9tection de l'orateur
      this.startGroupSpeakerDetection();

      console.log("\u2705 Bascule vers interface de groupe r\u00E9ussie");
    } catch (error) {
      console.error("\u274C Erreur bascule vers groupe:", error);
    }
  };

  /* =========================================================
     GROUPE \u2014 SECTION 8 : CONNEXIONS WEBRTC (UNE PAR PARTICIPANT)
  ========================================================= */

  // Ren\u00E9gocie avec un participant (quand on ajoute une piste vid\u00E9o)
  renegotiateWithPeer = async (peerId) => {
    const peer = this.groupPeers.get(peerId);
    if (!peer || !peer.pc) {
      console.warn(`\u26A0\uFE0F [GROUPE] renegotiateWithPeer - peer ou pc introuvable pour ${peerId}`);
      return;
    }

    try {
      console.log(`\uD83D\uDD04 [GROUPE] D\u00E9but ren\u00E9gociation avec ${peerId}...`);
      console.log(`\uD83D\uDD04 [GROUPE] \u00C9tat signaling avant: ${peer.pc.signalingState}`);

      // GARDE ANTI-\u00C9CRASEMENT : si une offre est d\u00E9j\u00E0 en attente de r\u00E9ponse
      // (offre initiale ou ren\u00E9gociation pr\u00E9c\u00E9dente), attendre qu'elle se
      // termine avant d'en cr\u00E9er une nouvelle \u2014 sinon la 2e offre \u00E9crase la
      // 1re dans setLocalDescription et la r\u00E9ponse (pour l'offre 1) est
      // rejet\u00E9e, laissant une paire morte (sympt\u00F4me : connect\u00E9 seulement \u00E0
      // certains participants).
      let waited = 0;
      while (peer.pc.signalingState === "have-local-offer" && waited < 5000) {
        await new Promise((resolve) => setTimeout(resolve, 200));
        waited += 200;
        if (this.groupPeers.get(peerId) !== peer) {
          console.warn(`\u26A0\uFE0F [GROUPE] renegotiateWithPeer - pair ${peerId} remplac\u00E9 pendant l'attente, abandon`);
          return;
        }
      }
      if (peer.pc.signalingState === "have-local-offer") {
        console.warn(`\u26A0\uFE0F [GROUPE] renegotiateWithPeer - offre d\u00E9j\u00E0 en attente pour ${peerId} apr\u00E8s 5s, ren\u00E9gociation abandonn\u00E9e`);
        return;
      }

      // Cr\u00E9er une nouvelle offre avec la nouvelle piste vid\u00E9o
      const offer = await peer.pc.createOffer({
        offerToReceiveAudio: true,
        offerToReceiveVideo: true,
      });
      console.log(`\uD83D\uDD04 [GROUPE] Offre cr\u00E9\u00E9e pour ${peerId}, tracks: ${offer.sdp.match(/m=/g)?.length || 0}`);

      await peer.pc.setLocalDescription(offer);
      console.log(`\uD83D\uDD04 [GROUPE] setLocalDescription OK pour ${peerId}`);

      // Envoyer l'offre au participant
      this.sendGroupSignal(peerId, {
        kind: "offer",
        sdp: { type: offer.type, sdp: offer.sdp },
      });

      console.log(`\uD83D\uDD04 [GROUPE] Ren\u00E9gociation envoy\u00E9e \u00E0 ${peerId} (ajout piste vid\u00E9o)`);
    } catch (error) {
      console.error("\u274C [GROUPE] Erreur ren\u00E9gociation avec", peerId, error);
    }
  };

  // Cr\u00E9e la connexion WebRTC avec UN participant et y branche mes pistes.
  // Async : on attend d'abord les iceServers (TURN), born\u00E9 ~1,5 s.
  createGroupPeer = (peerId) => {
    if (this.groupPeers.has(peerId)) {
      return Promise.resolve(this.groupPeers.get(peerId));
    }
    const pending = this.groupPeerCreations.get(peerId);
    if (pending) return pending;

    const creation = this.createGroupPeerAfterIce(peerId);
    this.groupPeerCreations.set(peerId, creation);
    return creation.finally(() => {
      if (this.groupPeerCreations.get(peerId) === creation) {
        this.groupPeerCreations.delete(peerId);
      }
    });
  };

  createGroupPeerAfterIce = async (peerId) => {
    await this.ensureIceServers();
    if (this.groupIsLeaving || !this.groupLocalStream) return null;
    if (this.groupPeers.has(peerId)) return this.groupPeers.get(peerId);
    const PeerConnection = this.nativeCallMediaActive
      ? window.LHMsPeerConnection
      : window.RTCPeerConnection;
    const pc = new PeerConnection(CallManager.RTC_CONFIG);
    const peer = {
      pc,
      stream: null, // flux re\u00E7u de ce participant
      pendingCandidates: [], // candidats ICE re\u00E7us avant setRemoteDescription
      remoteSet: false,
      connState: "new",
      audioEl: null,
      isInitiator: this.isGroupInitiator(peerId),
    };
    this.groupPeers.set(peerId, peer);

    // Mes pistes (micro, cam\u00E9ra) vers ce participant. Si je partage mon \u00E9cran, le nouveau
    // venu re\u00E7oit directement l'\u00E9cran \u00E0 la place de la cam\u00E9ra (restaur\u00E9e \u00E0 l'arr\u00EAt du partage
    // par _restoreCameraAfterShare, comme pour les autres participants).
    const screenTrack = this.isScreenSharing && this._groupScreenTrack && this._groupScreenTrack.readyState === "live"
      ? this._groupScreenTrack
      : null;
    this.groupLocalStream.getTracks().forEach((t) => {
      pc.addTrack(screenTrack && t.kind === "video" ? screenTrack : t, this.groupLocalStream);
    });
    if (screenTrack && !this.groupLocalStream.getVideoTracks().length) {
      pc.addTrack(screenTrack, this.groupLocalStream);
    }

    // Mes candidats ICE -> ce participant (via le serveur).
    pc.onicecandidate = (event) => {
      if (event.candidate && this.groupPeers.get(peerId) === peer) {
        this.sendGroupSignal(peerId, { kind: "candidate", candidate: event.candidate });
      }
    };

    // Flux re\u00E7u de ce participant.
    pc.ontrack = (event) => this.handleGroupTrack(peerId, event);

    // Suivi de l'\u00E9tat (iOS : iceConnectionState, comme le 1-\u00E0-1).
    const stateEvent = this.isIOS() ? "oniceconnectionstatechange" : "onconnectionstatechange";
    pc[stateEvent] = () => {
      if (this.groupPeers.get(peerId) === peer) this.handleGroupPeerState(peerId, peer);
    };

    return peer;
  };

  // Initiateur : cr\u00E9e l'offre SDP et l'envoie au participant.
  sendGroupOffer = async (peerId) => {
    const peer = this.groupPeers.get(peerId);
    if (!peer) return;
    try {
      console.log(`\uD83D\uDCE1 [GROUPE] Cr\u00E9ation offre pour ${peerId} - groupIsVideo: ${this.groupIsVideo}`);
      const offer = await peer.pc.createOffer({
        offerToReceiveAudio: true,
        offerToReceiveVideo: true, // TOUJOURS accepter vid\u00E9o (peut venir plus tard)
      });
      await peer.pc.setLocalDescription(offer);
      this.sendGroupSignal(peerId, {
        kind: "offer",
        sdp: { type: offer.type, sdp: offer.sdp },
      });
      this.capGroupVideoBitrate(peer.pc);
      console.log(`\u2705 [GROUPE] Offre envoy\u00E9e \u00E0 ${peerId}`);
    } catch (error) {
      console.error("\u274C [GROUPE] sendGroupOffer :", peerId, error);
    }
  };

  // R\u00E9ception d'une offre : nouvelle connexion OU ren\u00E9gociation (ajout piste vid\u00E9o).
  handleGroupOffer = async (from, sdp) => {
    if (!this.groupLocalStream) return; // pas encore pr\u00EAt

    let existingPeer = this.groupPeers.get(from);

    // Conflit d'offres (glare) : nos deux clients ont cr\u00E9\u00E9 une offre en m\u00EAme
    // temps (ex. filet de s\u00E9curit\u00E9 + offre initiale retard\u00E9e) et l'autre
    // c\u00F4t\u00E9 n'a jamais r\u00E9pondu. On repart d'une connexion neuve plut\u00F4t que de
    // laisser setRemoteDescription \u00E9chouer en "have-local-offer".
    if (existingPeer && existingPeer.pc.signalingState === "have-local-offer" && !existingPeer.remoteSet) {
      console.warn(`\u26A0\uFE0F [GROUPE] Offres simultan\u00E9es avec ${from} \u2014 reprise sur connexion neuve`);
      this.closeGroupPeer(from);
      existingPeer = null;
    }


    // D\u00E9tecter si l'offre contient de la vid\u00E9o (m=video dans le SDP)
    const offerHasVideo = sdp.sdp && sdp.sdp.includes('m=video');
    console.log(`\uD83D\uDCE1 [GROUPE] Offre re\u00E7ue de ${from} - contient vid\u00E9o: ${offerHasVideo}, groupIsVideo: ${this.groupIsVideo}`);

    // NE PAS activer groupIsVideo automatiquement si l'offre contient de la vid\u00E9o
    // Si l'appel a d\u00E9marr\u00E9 en audio, il doit rester en audio
    // L'utilisateur peut activer la vid\u00E9o manuellement via le bouton cam\u00E9ra

    // Si pas de connexion existante : nouvelle connexion
    if (!existingPeer) {
      console.log(`\uD83D\uDD17 [GROUPE] Nouvelle connexion avec ${from}`);
      // Cr\u00E9ation synchrone : les candidats ICE qui suivent seront mis en file d'attente.
      const peer = await this.createGroupPeer(from);
      try {
        await peer.pc.setRemoteDescription(
          new (this.activeRTC ? this.activeRTC.SessionDescription : RTCSessionDescription)(sdp),
        );
        peer.remoteSet = true;
        await this.flushGroupCandidates(peer);

        const answer = await peer.pc.createAnswer({
          offerToReceiveAudio: true,
          offerToReceiveVideo: true, // TOUJOURS accepter vid\u00E9o (peut venir plus tard)
        });
        await peer.pc.setLocalDescription(answer);
        this.sendGroupSignal(from, {
          kind: "answer",
          sdp: { type: answer.type, sdp: answer.sdp },
        });
        this.capGroupVideoBitrate(peer.pc);
        console.log(`\u2705 [GROUPE] Nouvelle connexion r\u00E9ussie avec ${from}`);
      } catch (error) {
        console.error("\u274C [GROUPE] handleGroupOffer (nouvelle connexion) :", from, error);
        this.closeGroupPeer(from);
      }
      return;
    }

    // Ren\u00E9gociation : connexion existe d\u00E9j\u00E0 (ajout de piste vid\u00E9o par exemple)
    console.log(`\uD83D\uDD04 [GROUPE] Ren\u00E9gociation re\u00E7ue de ${from}`);
    try {
      await existingPeer.pc.setRemoteDescription(
        new (this.activeRTC ? this.activeRTC.SessionDescription : RTCSessionDescription)(sdp),
      );
      existingPeer.remoteSet = true;
      await this.flushGroupCandidates(existingPeer);

      const answer = await existingPeer.pc.createAnswer({
        offerToReceiveAudio: true,
        offerToReceiveVideo: true, // TOUJOURS accepter vid\u00E9o
      });
      await existingPeer.pc.setLocalDescription(answer);
      this.sendGroupSignal(from, {
        kind: "answer",
        sdp: { type: answer.type, sdp: answer.sdp },
      });
      this.capGroupVideoBitrate(existingPeer.pc);

      console.log(`\u2705 [GROUPE] Ren\u00E9gociation r\u00E9ussie avec ${from}`);
    } catch (error) {
      console.error("\u274C [GROUPE] handleGroupOffer (ren\u00E9gociation) :", from, error);
    }
  };

  // R\u00E9ception de la r\u00E9ponse SDP (nous = initiateur).
  handleGroupAnswer = async (from, sdp) => {
    const peer = this.groupPeers.get(from);
    if (!peer || peer.pc.signalingState !== "have-local-offer") return;
    try {
      await peer.pc.setRemoteDescription(
        new (this.activeRTC ? this.activeRTC.SessionDescription : RTCSessionDescription)(sdp),
      );
      peer.remoteSet = true;
      await this.flushGroupCandidates(peer);
    } catch (error) {
      console.error("\u274C [GROUPE] handleGroupAnswer :", from, error);
    }
  };

  // R\u00E9ception d'un candidat ICE : appliqu\u00E9 tout de suite, ou mis en attente.
  handleGroupCandidate = async (from, candidate) => {
    const peer = this.groupPeers.get(from);
    if (!peer || !candidate) return;
    if (!peer.remoteSet) {
      peer.pendingCandidates.push(candidate);
      return;
    }
    try {
      await peer.pc.addIceCandidate(
        this.nativeCallMediaActive ? candidate : new RTCIceCandidate(candidate),
      );
    } catch (e) {
      /* candidat p\u00E9rim\u00E9 : sans gravit\u00E9 */
    }
  };

  // Applique les candidats arriv\u00E9s avant la description distante.
  flushGroupCandidates = async (peer) => {
    const list = peer.pendingCandidates;
    peer.pendingCandidates = [];
    for (const c of list) {
      try {
        await peer.pc.addIceCandidate(
          this.nativeCallMediaActive ? c : new RTCIceCandidate(c),
        );
      } catch (e) {
        /* ignor\u00E9 */
      }
    }
  };

  // Aiguille un "group-signal" selon son type (offer / answer / candidate / state).
  handleGroupSignal = (data) => {
    if (data.roomId !== this.groupRoomId || !data.payload) return;
    const from = data.from;
    const p = data.payload;

    switch (p.kind) {
      case "offer":
        this.handleGroupOffer(from, p.sdp);
        break;
      case "answer":
        this.handleGroupAnswer(from, p.sdp);
        break;
      case "candidate":
        this.handleGroupCandidate(from, p.candidate);
        break;
      case "state":
        // Micro / cam\u00E9ra coup\u00E9s chez l'autre : badge + avatar sur sa tuile.
        const oldState = this.groupPeerStates.get(from) || {};
        const newCamOff = !!p.camOff;
        const newScreenSharing = !!p.screenSharing;
        this.groupPeerStates.set(from, { micMuted: !!p.micMuted, camOff: newCamOff, screenSharing: newScreenSharing });
        this.updateGroupTile(from);

        // Si la cam\u00E9ra vient d'\u00EAtre activ\u00E9e (camOff passe de true \u00E0 false),
        // demander une ren\u00E9gociation pour recevoir la vid\u00E9o
        if (oldState.camOff === true && newCamOff === false) {
          console.log(`\uD83D\uDCF9 [GROUPE] Cam\u00E9ra activ\u00E9e par ${from} - demande de ren\u00E9gociation`);
          const peer = this.groupPeers.get(from);
          if (peer && peer.pc) {
            this.renegotiateWithPeer(from).catch(err => {
              console.warn(`\u26A0\uFE0F [GROUPE] Erreur ren\u00E9gociation avec ${from}:`, err);
            });
          }
        }

        // Si le partage d'\u00E9cran change, recharger la grille pour appliquer le layout WhatsApp
        if (oldState.screenSharing !== newScreenSharing) {
          console.log(`\uD83D\uDDA5\uFE0F [GROUPE] Partage d'\u00E9cran ${newScreenSharing ? 'activ\u00E9' : 'd\u00E9sactiv\u00E9'} par ${from}`);
          this.renderGroupGrid();
        }
        break;
      case "request-state-broadcast":
        // Demande d'envoyer mon \u00E9tat aux nouveaux participants
        if (p.targetIds && Array.isArray(p.targetIds)) {
          console.log(`\uD83D\uDCE2 [GROUPE] Demande d'envoi d'\u00E9tat aux participants: ${p.targetIds.join(", ")}`);
          const myState = this.groupPeerStates.get(this.myId) || {
            micMuted: this.groupIsMuted,
            camOff: this.groupIsCamOff,
            screenSharing: this.isScreenSharing
          };
          p.targetIds.forEach((targetId) => {
            this.sendGroupSignal(targetId, {
              kind: "state",
              micMuted: myState.micMuted,
              camOff: myState.camOff,
              screenSharing: myState.screenSharing
            });
          });
        }
        break;
    }
  };

  // Un flux (audio ou vid\u00E9o) arrive d'un participant.
  handleGroupTrack = (peerId, event) => {
    const peer = this.groupPeers.get(peerId);
    if (!peer) {
      console.warn(`\u26A0\uFE0F [GROUPE] handleGroupTrack - peer introuvable pour ${peerId}`);
      return;
    }

    console.log(`\uD83D\uDCF9/\uD83D\uDD0A [GROUPE] Track re\u00E7u de ${peerId} - kind: ${event.track.kind}, id: ${event.track.id}`);

    // Un seul MediaStream par participant (audio + vid\u00E9o ensemble).
    if (this.nativeCallMediaActive) {
      if (!peer.stream) peer.stream = new window.LHMsStream();
      peer.stream.addTrack(event.track);
      if (event.track.kind === "video") {
        window.cordova.plugins.liveHost.msBindVideo(event.track, peerId)
          .then(() => this.updateNativeCallRoom())
          .catch((error) => console.error(`Échec de l’affichage vidéo de ${peerId}:`, error));
      }
      this.updateGroupTile(peerId);
      this.updateNativeCallRoom();
      return;
    }

    if (event.streams && event.streams[0]) {
      peer.stream = event.streams[0];
      console.log(`\u2705 [GROUPE] Stream attach\u00E9 pour ${peerId} - audio: ${peer.stream.getAudioTracks().length}, video: ${peer.stream.getVideoTracks().length}`);
    } else {
      if (!peer.stream) peer.stream = new MediaStream();
      peer.stream.addTrack(event.track);
      console.log(`\u2705 [GROUPE] Track ajout\u00E9 au stream existant pour ${peerId}`);
    }

    // Le son passe par un <audio> d\u00E9di\u00E9 ; l'image par le <video> (muet) de la tuile.
    if (event.track.kind === "audio") this.attachGroupAudio(peerId, peer);
    this.updateGroupTile(peerId);
  };

  // Branche le son d'un participant sur un \u00E9l\u00E9ment <audio> cach\u00E9.
  attachGroupAudio = (peerId, peer) => {
    // Le conteneur existe dans l'\u00E9cran d'appel de groupe, mais PAS dans la
    // salle d'attente des r\u00E9unions : le cr\u00E9er \u00E0 la vol\u00E9e pour que les
    // participants en attente s'entendent aussi (et pas seulement se voient).
    let container = document.getElementById("group-audio-container");
    if (!container) {
      container = document.createElement("div");
      container.id = "group-audio-container";
      container.style.display = "none";
      document.body.appendChild(container);
    }
    if (!peer.stream) return;

    if (!peer.audioEl) {
      peer.audioEl = document.createElement("audio");
      peer.audioEl.autoplay = true;
      peer.audioEl.setAttribute("playsinline", "");
      container.appendChild(peer.audioEl);
    }
    peer.audioEl.muted = false;
    peer.audioEl.volume = 1;
    if (peer.audioEl.srcObject !== peer.stream) peer.audioEl.srcObject = peer.stream;

    const tryPlay = (n) => {
      peer.audioEl.play().catch((e) => {
        console.warn("\u26A0\uFE0F [GROUPE] audio.play() tentative", n, e);
        if (n < 3) setTimeout(() => tryPlay(n + 1), 400 * (n + 1));
      });
    };
    tryPlay(0);
  };

  // Suivi de l'\u00E9tat de la connexion avec un participant.
  handleGroupPeerState = (peerId, peer) => {
    const raw = this.isIOS() ? peer.pc.iceConnectionState : peer.pc.connectionState;
    peer.connState = raw === "completed" ? "connected" : raw;
    console.log(`\uD83D\uDCE1 [GROUPE] ${peerId} -> ${peer.connState}`);

    if (peer.connState === "connected") {
      this.groupRetryCount.set(peerId, 0);
      // Offre de secours plus n\u00E9cessaire : la connexion est \u00E9tablie.
      const watchdogTimer = this._groupPeerWatchdogs.get(peerId);
      if (watchdogTimer) {
        clearTimeout(watchdogTimer);
        this._groupPeerWatchdogs.delete(peerId);
      }
      // On annonce notre \u00E9tat micro/cam\u00E9ra/partage au nouveau venu (sinon il affiche
      // notre \u00E9cran partag\u00E9 comme une simple tuile cam\u00E9ra, voire masqu\u00E9e si camOff).
      this.sendGroupSignal(peerId, {
        kind: "state",
        micMuted: this.groupIsMuted,
        camOff: this.groupIsCamOff,
        screenSharing: !!this.isScreenSharing,
      });
      this.capGroupVideoBitrate(peer.pc);
      if (this.groupIsMeeting && typeof this.maybeStartMeetingTimer === "function") {
        this.maybeStartMeetingTimer();
      }
    } else if (peer.connState === "failed" || peer.connState === "disconnected") {
      console.warn(`\u26A0\uFE0F [GROUPE] Connexion \u00E9chou\u00E9e avec ${peerId}: ${peer.connState}`);
      this.retryGroupPeer(peerId);
    }
    this.updateGroupTile(peerId);
  };

  // Connexion en \u00E9chec : l'initiateur recr\u00E9e la connexion (2 essais max).
  retryGroupPeer = (peerId) => {
    const peer = this.groupPeers.get(peerId);
    if (!peer || !peer.isInitiator) return; // l'autre c\u00F4t\u00E9 attend notre nouvelle offre
    const tries = this.groupRetryCount.get(peerId) || 0;
    if (tries >= 2) {
      console.warn("\u26A0\uFE0F [GROUPE] abandon de la connexion avec", peerId);
      this.showCallToast(`Impossible de se connecter \u00E0 ${peerId}`);
      return;
    }
    console.log(`\uD83D\uDD04 [GROUPE] Retry connexion avec ${peerId} (tentative ${tries + 1}/2)`);
    this.groupRetryCount.set(peerId, tries + 1);
    this.closeGroupPeer(peerId);
    this.createGroupPeer(peerId)
      .then(() => this.sendGroupOffer(peerId))
      .catch((error) => console.warn(`Échec de la reconnexion avec ${peerId}:`, error));
  };

  // En maillage, la bande passante montante est partag\u00E9e entre tous les pairs :
  // on plafonne le d\u00E9bit vid\u00E9o envoy\u00E9 \u00E0 chacun (ex. 1 pair = 800 kb/s, 5 pairs = 240 kb/s).
  capGroupVideoBitrate = (pc) => {
    if (!this.groupIsVideo) return;
    const bitrate = Math.min(800000, Math.floor(1200000 / Math.max(1, this.groupPeers.size)));
    pc.getSenders().forEach((sender) => {
      if (!sender.track || sender.track.kind !== "video") return;
      try {
        const params = sender.getParameters();
        if (!params.encodings || !params.encodings.length) params.encodings = [{}];
        params.encodings[0].maxBitrate = bitrate;
        sender.setParameters(params).catch(() => {});
      } catch (e) {
        /* non support\u00E9 : sans gravit\u00E9 */
      }
    });
  };

  // Ferme la connexion avec UN participant et lib\u00E8re son son.
  closeGroupPeer = (peerId) => {
    const peer = this.groupPeers.get(peerId);
    if (!peer) return;
    this.groupPeers.delete(peerId);
    const watchdogTimer = this._groupPeerWatchdogs?.get(peerId);
    if (watchdogTimer) {
      clearTimeout(watchdogTimer);
      this._groupPeerWatchdogs.delete(peerId);
    }

    peer.pc.onicecandidate = null;
    peer.pc.ontrack = null;
    peer.pc.onconnectionstatechange = null;
    peer.pc.oniceconnectionstatechange = null;
    try {
      peer.pc.close();
    } catch (e) {}

    if (peer.audioEl) {
      try {
        peer.audioEl.pause();
      } catch (e) {}
      peer.audioEl.srcObject = null;
      peer.audioEl.remove();
    }
    this.groupAnalysers.delete(peerId);
    // NE PAS appeler updateGroupTile ici : la tuile sera supprim\u00E9e par renderGroupGrid()
    // si le participant n'est plus dans le roster
  };

  // Ferme toutes les connexions (fin d'appel ou reconnexion).
  closeAllGroupPeers = () => {
    Array.from(this.groupPeers.keys()).forEach((id) => this.closeGroupPeer(id));
    // Annuler les filets de s\u00E9curit\u00E9 restants (pairs jamais cr\u00E9\u00E9s)
    this._groupPeerWatchdogs.forEach((timer) => {
      try { clearTimeout(timer); } catch (e) {}
    });
    this._groupPeerWatchdogs.clear();
  };

  /* =========================================================
     GROUPE \u2014 SECTION 9 : INTERFACE (grille de tuiles)
  ========================================================= */

  // Affiche l'\u00E9cran de groupe et d\u00E9marre chrono + d\u00E9tection de l'orateur.
  showGroupScreen = (elapsedSeconds = 0) => {
    const ui = this.interfaceGroup;
    if (!ui) return;
    ui.dataset.video = String(this.groupIsVideo);
    this.showInterface(ui);
    this.updateGroupMicUI();
    this.updateGroupCamUI();
    this.updateGroupSpeakerUI();
    this.renderGroupGrid();
    this.startGroupTimer(elapsedSeconds);
    this.startGroupSpeakerDetection();
  };

  // Liste des participants \u00E0 afficher : celui qui partage son \u00E9cran en premier, puis les autres
  // IMPORTANT : Affiche UNIQUEMENT JOINED (pas RINGING)
  // Les participants en RINGING ne doivent pas appara\u00EEtre dans la grille
  // Style WhatsApp : d\u00E8s qu'un participant quitte, sa tuile dispara\u00EEt
  // Style WhatsApp partage d'\u00E9cran : celui qui partage prend le grand cadre en haut
  getGroupDisplayIds = () => {
    const joined = this.groupRoster
      .filter(
        (r) => r.state === "JOINED", // Uniquement JOINED, pas RINGING
      )
      .map((r) => r.userId);

    // Si je ne suis pas dans la liste, m'ajouter (pour mon propre affichage)
    if (!joined.includes(this.myId)) {
      joined.push(this.myId);
    }

    // Trouver celui qui partage son \u00E9cran
    let screenSharerId = null;
    for (const userId of joined) {
      const state = this.groupPeerStates.get(userId);
      if (state && state.screenSharing) {
        screenSharerId = userId;
        break;
      }
    }

    // Si quelqu'un partage son \u00E9cran, le mettre en premier
    if (screenSharerId) {
      const others = joined.filter(id => id !== screenSharerId);
      return [screenSharerId, ...others].slice(0, CallManager.GROUP_MAX_PARTICIPANTS);
    }

    // Sinon, ordre normal : moi d'abord, puis les autres
    const others = joined.filter(id => id !== this.myId);
    return [this.myId, ...others].slice(0, CallManager.GROUP_MAX_PARTICIPANTS);
  };

  // (Re)construit la grille : cr\u00E9e les tuiles manquantes, retire les obsol\u00E8tes,
  // garde les <video> existantes pour ne pas couper un flux qui joue.
  renderGroupGrid = () => {
    // En r\u00E9union planifi\u00E9e, la grille visible est #meeting-video-grid (UI Google Meet).
    // En salle d'attente de r\u00E9union, la grille d\u00E9di\u00E9e est #meeting-waiting-grid
    // (ID unique : \u00E9vite la collision historique avec #meeting-video-grid).
    // Sinon on utilise la grille d'appel de groupe classique.
    const gridId = this.groupIsMeeting ? "meeting-video-grid" : "group-grid";
    const grid = document.getElementById(gridId)
      || (this.groupIsMeeting ? document.getElementById("meeting-waiting-grid") : null);
    if (!grid) return;
    if (this.groupIsMeeting) {
      for (let n = 1; n <= 6; n++) grid.classList.remove(`count-${n}`);
      grid.classList.add(`count-${Math.max(1, Math.min(this.getGroupDisplayIds().length, 6))}`);
      grid.classList.toggle("has-screen-share", Array.from(this.groupPeerStates.values()).some((state) => state && state.screenSharing));
    }
    if (this.groupIsMeeting && !grid.dataset.featuredTileHandler) {
      grid.dataset.featuredTileHandler = "1";
      grid.addEventListener("click", (event) => {
        // En mode SFU la grille est geree par MeetingSfu (tuiles sfu-tile) :
        // re-rendre la grille mesh ecraserait les flux LiveKit.
        if (window.MeetingSfu && typeof window.MeetingSfu.isConnected === "function" && window.MeetingSfu.isConnected()) return;
        const tile = event.target.closest(".video-tile");
        if (!tile || !grid.contains(tile)) return;
        const selectedId = Array.from(this.groupTiles.entries()).find(([, element]) => element === tile)?.[0];
        if (!selectedId) return;
        // Clic sur la tuile epinglee = desepingler (retour au spotlight auto).
        // Clic sur une autre tuile = l'epingler en grand a la place de l'hote.
        this.meetingUserPinnedId = selectedId === this.meetingUserPinnedId ? null : selectedId;
        this.renderGroupGrid();
      });
    }
    let ids = this.getGroupDisplayIds();
    if (this.groupIsMeeting) {
      // Priorite : epingle explicite de l'utilisateur, sinon l'hote (spotlight auto).
      const featuredId = ids.includes(this.meetingUserPinnedId)
        ? this.meetingUserPinnedId
        : ids.includes(this.meetingCreatedBy) ? this.meetingCreatedBy : ids[0];
      this.meetingPinnedParticipantId = featuredId;
      ids = ids.slice().sort((left, right) => left === featuredId ? -1 : right === featuredId ? 1 : 0);
    }

    console.log(`\uD83D\uDD27 [GROUPE] renderGroupGrid - Tuiles \u00E0 afficher: [${ids.join(", ")}]`);

    // D\u00E9terminer si quelqu'un partage son \u00E9cran
    let screenSharerId = null;
    // (seulement les AUTRES : celui qui partage ne se voit pas en grand, il voit un bandeau \u00AB Vous partagez \u00BB)
    for (const userId of ids) {
      if (userId === this.myId) continue;
      const state = this.groupPeerStates.get(userId);
      if (state && state.screenSharing) {
        screenSharerId = userId;
        break;
      }
    }

    // Appliquer la classe de layout selon le partage d'\u00E9cran / nombre de participants
    const count = Math.max(1, Math.min(ids.length, 6));
    if (this.groupIsMeeting) {
      // Ne pas \u00E9craser la classe d\u00E9di\u00E9e de la grille d'attente (styles salle d'attente).
      const baseClass = grid.id === "meeting-waiting-grid"
        ? "video-grid waiting-room-grid"
        : "video-grid";
      grid.className = `${baseClass} count-${count}` + (screenSharerId && ids.length > 1 ? " screen-share-mode" : "");
    } else if (screenSharerId && ids.length > 1) {
      grid.className = `group-grid count-${count} screen-share-mode`;
    } else {
      grid.className = `group-grid count-${count}`;
    }

    // Tuiles qui ne doivent plus exister
    Array.from(this.groupTiles.keys()).forEach((id) => {
      if (!ids.includes(id)) {
        console.log(`\uD83D\uDDD1\uFE0F [GROUPE] Suppression tuile: ${id}`);
        // Ne pas garder une epingle sur un participant parti : retour au
        // spotlight automatique (hote) a la prochaine generation.
        if (id === this.meetingUserPinnedId) this.meetingUserPinnedId = null;
        const tile = this.groupTiles.get(id);
        const v = tile.querySelector("video");
        if (v) v.srcObject = null;
        tile.remove();
        this.groupTiles.delete(id);
      }
    });

    // Cr\u00E9ation / ordre / mise \u00E0 jour
    ids.forEach((id, index) => {
      let tile = this.groupTiles.get(id);
      if (!tile) {
        tile = this.createGroupTile(id);
        this.groupTiles.set(id, tile);
      }
      if (grid.children[index] !== tile) {
        grid.insertBefore(tile, grid.children[index] || null);
      }
      tile.classList.toggle("meeting-featured-tile", this.groupIsMeeting && index === 0);
      if (this.groupIsMeeting) {
        // Badge punaise : visible uniquement sur la tuile \u00E9pingl\u00E9e explicitement.
        tile.classList.toggle("meeting-user-pinned", id === this.meetingUserPinnedId);
        if (!tile.querySelector(".meeting-pin-badge")) {
          const pinBadge = document.createElement("span");
          pinBadge.className = "meeting-pin-badge";
          pinBadge.innerHTML = '<i class="fa-solid fa-thumbtack"></i>';
          tile.appendChild(pinBadge);
        }
      }
      this.updateGroupTile(id);
    });

    this.updateGroupHeader();
    this.applyScreenShareUI();
  };

  // Cr\u00E9e l'\u00E9l\u00E9ment DOM d'une tuile (le contenu texte est pos\u00E9 par updateGroupTile).
  createGroupTile = (userId) => {
    const tile = document.createElement("div");
    // Classes duales : compatible grille groupe ET grille r\u00E9union (meeting.css .video-tile)
    tile.className = this.groupIsMeeting ? "video-tile group-tile" : "group-tile";
    if (userId === this.myId) {
      tile.classList.add("is-self");
      tile.classList.add("self");
    }
    tile.innerHTML = `
      <video class="group-video" autoplay playsinline webkit-playsinline muted></video>
      <div class="group-avatar"><span class="group-initial"></span></div>
      <i class="fa-solid fa-microphone-slash group-badge-mute"></i>
      <div class="group-tile-info video-tile-info">
        <span class="group-tile-name user-name"></span>
        <span class="group-tile-status"></span>
      </div>`;
    return tile;
  };

  // Met \u00E0 jour UNE tuile (nom, statut, vid\u00E9o/avatar, micro coup\u00E9, orateur).
  updateGroupTile = (userId) => {
    const tile = this.groupTiles.get(userId);
    if (!tile) return;

    const isSelf = userId === this.myId;
    const entry = this.groupRoster.find((r) => r.userId === userId);
    let state = isSelf ? "JOINED" : entry ? entry.state : "RINGING";
    // Personne d\u00E9j\u00E0 en ligne avec nous avant la transformation 1-\u00E0-1 -> groupe :
    // le serveur la voit "RINGING" environ 1 s, on affiche "Connexion\u2026" (pas "Sonne\u2026").
    if (state === "RINGING" && this.groupMigratingIds.has(userId)) state = "JOINED";
    const peer = this.groupPeers.get(userId);
    const remoteState = this.groupPeerStates.get(userId) || {};

    const stream = isSelf ? this.groupLocalStream : peer && peer.stream;
    const micMuted = isSelf ? this.groupIsMuted : !!remoteState.micMuted;
    const camOff = isSelf ? this.groupIsCamOff : !!remoteState.camOff;
    const screenSharing = isSelf ? this.isScreenSharing : !!remoteState.screenSharing;
    const hasVideoTrack = !!stream && stream.getVideoTracks().length > 0;
    // Afficher la vid\u00E9o si : JOINED + piste vid\u00E9o pr\u00E9sente + cam\u00E9ra non coup\u00E9e
    // Ind\u00E9pendamment de groupIsVideo (pour permettre r\u00E9ception vid\u00E9o m\u00EAme si appel d\u00E9marr\u00E9 en audio)
    // Un participant qui partage son \u00E9cran est toujours affich\u00E9 (m\u00EAme cam\u00E9ra coup\u00E9e) : sa piste porte l'\u00E9cran.
    const showVideo = state === "JOINED" && hasVideoTrack && (!camOff || (screenSharing && !isSelf));

    // Textes (textContent : jamais d'HTML venant d'un autre utilisateur)
    const isMeetingHostUser = this.groupIsMeeting && (
      (isSelf && this.isMeetingHost) ||
      (!isSelf && this.meetingCreatedBy && userId === this.meetingCreatedBy)
    );
    tile.querySelector(".group-tile-name").textContent = isSelf ? "Vous" : this.getGroupDisplayName(userId);

    // Badge organisateur uniquement pour le vrai h\u00F4te
    let statusEl = tile.querySelector(".group-tile-status");
    if (this.groupIsMeeting) {
      tile.dataset.isHost = isMeetingHostUser ? "1" : "0";
      tile.classList.toggle("meeting-host-tile", isMeetingHostUser);
    }
    tile.querySelector(".group-initial").textContent = String(userId).charAt(0).toUpperCase();

    let statusText = CallManager.GROUP_STATE_LABELS[state] || "";
    if (state === "JOINED" && !isSelf && (!peer || peer.connState !== "connected")) {
      statusText = "Connexion\u2026";
    }
    if (screenSharing) {
      statusText = "Partage d'\u00E9cran";
    }
    tile.querySelector(".group-tile-status").textContent = statusText;

    // Classes d'\u00E9tat
    tile.classList.toggle("is-ringing", state === "RINGING");
    tile.classList.toggle("is-muted", state === "JOINED" && micMuted);
    tile.classList.toggle("is-speaking", this.groupActiveSpeakerId === userId);
    tile.classList.toggle("has-video", showVideo);
    tile.classList.toggle("is-screen-sharing", screenSharing);
    if (this.nativeCallMediaActive) {
      this.updateNativeCallRoom();
      return;
    }

    // Vid\u00E9o (toujours muette : le son passe par les <audio>)
    const video = tile.querySelector("video");
    if (showVideo) {
      video.muted = true;
      if (video.srcObject !== stream) {
        console.log(`\uD83D\uDCF9 [GROUPE] Attachement vid\u00E9o pour ${userId} - showVideo: ${showVideo}, hasVideoTrack: ${hasVideoTrack}`);
        video.srcObject = stream;
      }
      const p = video.play();
      if (p && p.catch) {
        p.catch((e) => {
          // AbortError = play() interrompu par un re-rendu de la grille ou une
          // tuile recreee (roster qui bouge). Sans relance, l'element reste en
          // pause : tuile noire alors que le flux circule. On retente jusqu'a
          // 3 fois (400 ms d'ecart) tant que le flux est attache.
          if (e && e.name === "AbortError") {
            let tries = 0;
            const retry = () => {
              if (!video.isConnected || !video.srcObject || tries >= 3) return;
              tries++;
              const q = video.play();
              if (q && q.catch) q.catch(() => setTimeout(retry, 400));
            };
            setTimeout(retry, 400);
          } else {
            console.warn(`\u26A0\uFE0F [GROUPE] Erreur play vid\u00E9o pour ${userId}:`, e);
          }
        });
      }
    } else if (video.srcObject) {
      video.srcObject = null;
    }
  };

  // Titre + nombre de personnes dans l'en-t\u00EAte.
  updateGroupHeader = () => {
    const title = document.getElementById("group-title");
    const status = document.getElementById("group-status");
    if (title) title.textContent = this.groupIsVideo ? "Appel de groupe vid\u00E9o" : "Appel de groupe";
    if (!status) return;

    const joined = this.groupRoster.filter((r) => r.state === "JOINED").length;
    const ringing = this.groupRoster.filter((r) => r.state === "RINGING").length;
    status.textContent =
      ringing > 0 && joined <= 1
        ? "Appel en cours\u2026"
        : `${joined} participant${joined > 1 ? "s" : ""}`;
  };

  // Surligne la tuile de celui qui parle.
  setActiveSpeaker = (userId) => {
    if (this.groupActiveSpeakerId === userId) return;
    this.groupActiveSpeakerId = userId;
    this.groupTiles.forEach((tile, id) => tile.classList.toggle("is-speaking", id === userId));
  };

  // Chrono de l'appel de groupe.
  // initialSeconds : temps d\u00E9j\u00E0 \u00E9coul\u00E9 (appel 1-\u00E0-1 transform\u00E9 en groupe).
  startGroupTimer = (initialSeconds = 0) => {
    if (this.groupTimerInterval) return;
    let seconds = Math.max(0, Math.floor(initialSeconds));
    const render = () => {
      const h = String(Math.floor(seconds / 3600)).padStart(2, "0");
      const m = String(Math.floor((seconds % 3600) / 60)).padStart(2, "0");
      const s = String(seconds % 60).padStart(2, "0");
      const el = document.getElementById("timer-group");
      if (el) el.textContent = `${h}:${m}:${s}`;
    };
    render(); // affiche tout de suite le temps d\u00E9j\u00E0 \u00E9coul\u00E9
    this.groupTimerInterval = setInterval(() => {
      seconds++;
      render();
    }, 1000);
  };

  stopGroupTimer = () => {
    clearInterval(this.groupTimerInterval);
    this.groupTimerInterval = null;
    const el = document.getElementById("timer-group");
    if (el) el.textContent = "00:00:00";
  };

  // D\u00E9tection de l'orateur actif : toutes les 400 ms on mesure le volume de
  // chaque flux audio (AnalyserNode) et on surligne le plus fort.
  startGroupSpeakerDetection = () => {
    if (this.nativeCallMediaActive) return;
    if (this.groupSpeakerTimer) return;
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      this.groupAudioCtx = this.groupAudioCtx || new AC();
      if (this.groupAudioCtx.state === "suspended") this.groupAudioCtx.resume().catch(() => {});
    } catch (e) {
      return; // fonction d\u00E9corative : on ignore si indisponible
    }
    this.groupSpeakerTimer = setInterval(this.pollGroupSpeaker, 400);
  };

  pollGroupSpeaker = () => {
    const ctx = this.groupAudioCtx;
    if (!ctx) return;

    // Liste des flux \u00E0 mesurer : le mien (si micro actif) + ceux des pairs.
    const sources = [];
    if (this.groupLocalStream && !this.groupIsMuted) sources.push([this.myId, this.groupLocalStream]);
    this.groupPeers.forEach((peer, id) => {
      if (peer.stream) sources.push([id, peer.stream]);
    });

    let loudestId = null;
    let loudest = 0.03; // seuil de silence
    sources.forEach(([id, stream]) => {
      if (!stream.getAudioTracks().length) return;
      let node = this.groupAnalysers.get(id);
      if (!node || node.stream !== stream) {
        try {
          const analyser = ctx.createAnalyser();
          analyser.fftSize = 256;
          ctx.createMediaStreamSource(stream).connect(analyser); // pas reli\u00E9 aux haut-parleurs
          node = { analyser, stream, buffer: new Uint8Array(analyser.fftSize) };
          this.groupAnalysers.set(id, node);
        } catch (e) {
          return;
        }
      }
      node.analyser.getByteTimeDomainData(node.buffer);
      let sum = 0;
      for (let i = 0; i < node.buffer.length; i++) {
        const v = (node.buffer[i] - 128) / 128;
        sum += v * v;
      }
      const rms = Math.sqrt(sum / node.buffer.length);
      if (rms > loudest) {
        loudest = rms;
        loudestId = id;
      }
    });
    this.setActiveSpeaker(loudestId);
  };

  stopGroupSpeakerDetection = () => {
    clearInterval(this.groupSpeakerTimer);
    this.groupSpeakerTimer = null;
    this.groupAnalysers.clear();
    if (this.groupAudioCtx) {
      try {
        this.groupAudioCtx.close();
      } catch (e) {}
      this.groupAudioCtx = null;
    }
    this.groupActiveSpeakerId = null;
  };

  /* =========================================================
     GROUPE \u2014 SECTION 10 : AJOUTER DES PARTICIPANTS PENDANT L'APPEL
  ========================================================= */

  openGroupAddSheet = () => {
    console.log("\uD83D\uDD27 openGroupAddSheet appel\u00E9");
    console.log("  - groupRoomId:", this.groupRoomId);
    console.log("  - targetUserId:", this.targetUserId);
    console.log("  - \u00C9l\u00E9ments avec 'group' dans le DOM:", document.querySelectorAll('[id*="group"]').length);
    // Autoris\u00E9 : pendant un appel de groupe OU pendant un appel 1-\u00E0-1 (connect\u00E9 ou en cours de connexion)
    // (dans ce second cas, l'appel sera transform\u00E9 en groupe \u00E0 la validation).
    if (!this.groupRoomId && !this.targetUserId) {
      this.showCallToast("Aucun appel en cours");
      return;
    }
    this.groupSelectedIds = [];
    this.renderGroupInviteeChips();
    this.setGroupSheetHint("");
    const sheet = document.getElementById("group-add-sheet");
    console.log("  - sheet trouv\u00E9:", !!sheet);
    if (!sheet) {
      console.log("  - \u26A0\uFE0F \u00C9l\u00E9ment group-add-sheet introuvable, tentative de r\u00E9injection...");
      const host = document.createElement("div");
      host.innerHTML = CallManager.HTML;
      const sheetFromHost = host.querySelector("#group-add-sheet");
      if (sheetFromHost) {
        document.body.appendChild(sheetFromHost);
        console.log("  - \u2705 Sheet r\u00E9inject\u00E9 avec succ\u00E8s");
      } else {
        console.log("  - \u274C Sheet introuvable m\u00EAme dans le HTML template");
      }
    }
    const sheet2 = document.getElementById("group-add-sheet");
    if (sheet2) sheet2.classList.add("show");
    setTimeout(() => {
      const input = document.getElementById("group-add-input");
      if (input) input.focus();
    }, 150);
  };

  closeGroupAddSheet = () => {
    const sheet = document.getElementById("group-add-sheet");
    if (sheet) sheet.classList.remove("show");
    const input = document.getElementById("group-add-input");
    if (input) {
      input.value = "";
      input.blur();
    }
  };

  setGroupSheetHint = (text) => {
    const el = document.getElementById("group-sheet-hint");
    if (el) el.textContent = text || "";
  };

  // Ajoute l'ID saisi (ou plusieurs IDs s\u00E9par\u00E9s par des virgules) \u00E0 la liste.
  addGroupInviteeFromInput = () => {
    const input = document.getElementById("group-add-input");
    if (!input) return;
    const ids = this.parseGroupIds(input.value);
    if (!ids.length) return;

    let hint = "";
    for (const id of ids) {
      const inCall =
        id === this.targetUserId || // mon interlocuteur 1-\u00E0-1 est d\u00E9j\u00E0 dans l'appel
        this.groupRoster.some(
          (r) => r.userId === id && (r.state === "JOINED" || r.state === "RINGING"),
        );
      if (id === this.myId) hint = "C'est votre propre ID.";
      else if (inCall) hint = `${id} est d\u00E9j\u00E0 dans l'appel.`;
      else if (this.groupSelectedIds.includes(id)) hint = `${id} est d\u00E9j\u00E0 dans la liste.`;
      else if (this.getActiveMembersCount() + this.groupSelectedIds.length + 1 > CallManager.GROUP_MAX_PARTICIPANTS) {
        hint = `Maximum ${CallManager.GROUP_MAX_PARTICIPANTS} participants.`;
        break;
      } else this.groupSelectedIds.push(id);
    }
    input.value = "";
    this.setGroupSheetHint(hint);
    this.renderGroupInviteeChips();
  };

  removeGroupInvitee = (userId) => {
    this.groupSelectedIds = this.groupSelectedIds.filter((id) => id !== userId);
    this.setGroupSheetHint("");
    this.renderGroupInviteeChips();
  };

  // Dessine les pastilles (chips) des IDs choisis.
  renderGroupInviteeChips = () => {
    const box = document.getElementById("group-chips");
    if (!box) return;
    box.innerHTML = "";
    this.groupSelectedIds.forEach((id) => {
      const chip = document.createElement("span");
      chip.className = "group-chip";
      const label = document.createElement("span");
      label.textContent = id; // textContent : pas d'injection HTML
      const remove = document.createElement("button");
      remove.type = "button";
      remove.innerHTML = '<i class="fa-solid fa-xmark"></i>';
      remove.addEventListener("click", () => this.removeGroupInvitee(id));
      chip.appendChild(label);
      chip.appendChild(remove);
      box.appendChild(chip);
    });
  };

  // Valide : le serveur fait sonner les nouveaux invit\u00E9s (message group-add).
  confirmGroupAdd = () => {
    // Prend aussi en compte un ID tap\u00E9 mais pas encore ajout\u00E9 avec "+"
    this.addGroupInviteeFromInput();
    if (!this.groupSelectedIds.length) {
      this.setGroupSheetHint("Ajoutez au moins un ID.");
      return;
    }
    // Appel 1-\u00E0-1 en cours (pas encore de salle) : on le transforme en groupe.
    if (!this.groupRoomId) {
      const ids = this.groupSelectedIds.slice();
      this.groupSelectedIds = [];
      this.closeGroupAddSheet();
      this.convertCallToGroup(ids);
      return;
    }

    this.sendSignal({
      type: "group-add",
      roomId: this.groupRoomId,
      invitedIds: this.groupSelectedIds,
    });
    this.showCallToast("Invitation envoy\u00E9e");
    this.groupSelectedIds = [];
    this.closeGroupAddSheet();
  };

  /* =========================================================
     GROUPE \u2014 SECTION 11 : QUITTER / NETTOYER
  ========================================================= */

  // Quitter l'appel : on sort, les autres continuent (comme WhatsApp).
  leaveGroupCall = (message) => {
    this.groupIsLeaving = true;
    if (this.groupRoomId) {
      this.sendSignal({ type: "group-leave", roomId: this.groupRoomId });
    }
    this.finishGroupCall(typeof message === "string" ? message : undefined);
  };

  // Fin d'appel c\u00F4t\u00E9 \u00E9cran : nettoie l'\u00E9tat, ferme les \u00E9crans, lib\u00E8re l'audio.
  finishGroupCall = (message) => {
    this.cleanGroupState();
    this.closeInterfaces();
    this.updateStatus("En ligne");

    // IMPORTANT : Nettoyer l'\u00E9tat de l'appel 1-\u00E0-1 pour d\u00E9sactiver le bouton d'appel
    this.targetUserId = null;
    this.peerConnection = null;
    this.localStream = null;
    this.isVideoCall = false;
    this.toggleCallButtons(false);

    // Android : lib\u00E8re le p\u00E9riph\u00E9rique audio de communication
    if (this.isAndroid() && window.cordova && cordova.exec) {
      cordova.exec(() => {}, () => {}, "AudioRoutePlugin", "clearRoute", []);
    }
    if (message) this.showCallToast(message);
  };

  // Remet \u00E0 z\u00E9ro TOUT l'\u00E9tat de groupe (aucune minuterie ne reste active).
  cleanGroupState = () => {
    [
      "groupAloneTimer",
      "groupInviteTimer",
      "groupRequestTimer",
      "groupMigrateTimer",
    ].forEach((name) => {
      clearTimeout(this[name]);
      this[name] = null;
    });
    this.groupDowngradingToOneToOne = false;
    this.groupPeerCreations.clear();
    this.stopGroupTimer();
    this.stopGroupSpeakerDetection();
    this.closeAllGroupPeers();

    // SFU LiveKit : quitter la session SFU si la r\u00E9union y \u00E9tait connect\u00E9e
    if (window.MeetingSfu?.leave) {
      try { window.MeetingSfu.leave(); } catch (e) { /* ignore */ }
    }

    if (this.groupLocalStream) {
      this.groupLocalStream.getTracks().forEach((t) => t.stop());
      this.groupLocalStream = null;
    }
    if (this.nativeCallMediaActive || this.nativeCallMediaStarting) {
      this.stopNativeCallMedia().catch((error) => {
        console.error("Échec de l’arrêt du média natif du groupe :", error);
      });
    } else {
      this.setNativeCallMediaUi(false);
    }

    // Grille et tuiles
    this.groupTiles.forEach((tile) => {
      const v = tile.querySelector("video");
      if (v) v.srcObject = null;
      tile.remove();
    });
    this.groupTiles.clear();
    const grid = document.getElementById("group-grid");
    if (grid) grid.innerHTML = "";
    const meetingGrid = document.getElementById("meeting-video-grid");
    if (meetingGrid) meetingGrid.innerHTML = "";
    const waitingGrid = document.getElementById("meeting-waiting-grid");
    if (waitingGrid) waitingGrid.innerHTML = "";
    const audioBox = document.getElementById("group-audio-container");
    if (audioBox) audioBox.innerHTML = "";
    this.closeGroupAddSheet();

    this.groupRoomId = null;
    this.groupIsVideo = false;
    this.groupIsMeeting = false;
    this.groupRoster = [];
    this.groupPeerStates.clear();
    this.groupMigratingIds.clear();
    this.groupRetryCount.clear();
    this.groupPendingInvite = null;
    this.groupSelectedIds = [];
    this.groupIsMuted = false;
    this.groupIsCamOff = false;
    this.groupIsFrontCamera = true;
    this.groupSpeakerOn = false;
    this.groupCreating = false;
    this.groupJoinPending = false;
    this.groupRejoining = false;
    this.groupEverHadPeer = false;
    this.groupIsMeeting = false;
    this.groupAcceptInProgress = false;
    this._groupSwitching = false;
    this.stopVibration();
  };

  /* =========================================================
     GROUPE \u2014 SECTION 12 : TRANSFORMER UN APPEL 1-\u00C0-1 EN APPEL DE GROUPE
     Sc\u00E9nario (comme WhatsApp) : A est en appel avec B et appuie sur \uD83D\uDC64+ pour
     ajouter C.
       A : convertCallToGroup([C])
           -> r\u00E9cup\u00E8re son micro/cam\u00E9ra (aucune r\u00E9ouverture, pas de coupure),
              ferme la connexion 1-\u00E0-1 SANS envoyer "call-end",
              cr\u00E9e la salle avec B et C ("group-create").
       B : re\u00E7oit "group-invite" de A, alors qu'il est en appel avec A
           -> handleGroupInvite d\u00E9tecte le cas et appelle joinGroupFromCall :
              bascule AUTOMATIQUEMENT (aucune sonnerie) et rejoint la salle.
       C : re\u00E7oit un appel entrant de groupe normal (il sonne).
     Aucune modification du serveur n'est n\u00E9cessaire.
  ========================================================= */

  // Vrai si un appel 1-\u00E0-1 est \u00E9tabli (connect\u00E9) en ce moment.
  isOneToOneConnected = () => {
    const pc = this.peerConnection;
    if (!pc || !this.targetUserId || this.groupRoomId) return false;
    const state = this.isIOS() ? pc.iceConnectionState : pc.connectionState || pc.iceConnectionState;
    return state === "connected" || state === "completed";
  };

  // Nombre de personnes actuellement dans l'appel (moi inclus), 1-\u00E0-1 ou groupe.
  getActiveMembersCount = () => {
    if (this.groupRoomId) return this.countActiveGroupMembers();
    return this.isOneToOneConnected() ? 2 : 0;
  };

  // Temps \u00E9coul\u00E9 de l'appel 1-\u00E0-1 (lu sur le chrono affich\u00E9), pour le conserver.
  getOneToOneElapsedSeconds = () => {
    const read = (id) => {
      const el = document.getElementById(id);
      const m = el && /^(\d+):(\d+):(\d+)$/.exec((el.textContent || "").trim());
      return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : 0;
    };
    return Math.max(read("timer"), read("timer-video"));
  };

  // Sort de l'appel 1-\u00E0-1 SANS le raccrocher c\u00F4t\u00E9 interlocuteur :
  //  - le flux micro/cam\u00E9ra est conserv\u00E9 (transmis au groupe),
  //  - la connexion WebRTC 1-\u00E0-1 est MAINTENUE TEMPORAIREMENT (pour \u00E9viter la coupure),
  //  - aucun "call-end" n'est envoy\u00E9,
  //  - tout l'\u00E9tat 1-\u00E0-1 est remis \u00E0 z\u00E9ro (SAUF peerConnection).
  // Retourne ce qu'il faut pour continuer en groupe.
  handOverCallToGroup = () => {
    const stream = this.localStream;
    const carry = {
      stream,
      isVideo: this.isVideoCall && !this.isCameraOff, // Utiliser isVideoCall + cam\u00E9ra activ\u00E9e (pas juste pr\u00E9sence de pistes)
      isMuted: this.isMuted,
      isCameraOff: this.isCameraOff,
      isFrontCamera: this.isFrontCamera,
      speakerOn: this.currentAudioRoute === "speaker" || this.isSpeakerOn === true,
      elapsed: this.getOneToOneElapsedSeconds(),
      peerConnection: this.peerConnection, // \u2705 Garder le peerConnection actif
      targetUserId: this.targetUserId,     // \u2705 Garder l'ID de l'interlocuteur
    };

    // 1) Le flux local passe au groupe : on le d\u00E9tache
    this.localStream = null;

    // 2) Neutraliser la connexion 1-\u00E0-1 : plus aucun \u00E9v\u00E9nement (ni red\u00E9marrage ICE).
    //    MAIS ON NE FERME PAS LA CONNEXION (pour \u00E9viter la coupure audio/vid\u00E9o)
    const pc = this.peerConnection;
    if (pc) {
      pc.onicecandidate = null;
      pc.ontrack = null;
      pc.onconnectionstatechange = null;
      pc.oniceconnectionstatechange = null;
    }

    // 3) Nettoyage PARTIEL (sans fermer le peerConnection ni envoyer de signal)
    this.targetUserId = null;
    this.pendingOffer = null;
    this.currentCallId = null;
    this.currentNotId = null;
    this.pendingCandidates = [];
    this.autoAcceptOnOffer = false;
    this._acceptInProgress = false;
    this.isRestartingIce = false;
    this.isVideoCall = false;
    this.peerConnection = null; // \u2705 Important : retirer la r\u00E9f\u00E9rence pour que cleanCallState ne le ferme pas
    // On garde this.isMuted, this.isCameraOff, etc. pour adoptCarriedMedia

    return carry;
  };

  // Ferme proprement un peerConnection sans envoyer de signal "call-end"
  closePeerConnectionSilently = (pc) => {
    if (!pc) return;
    try {
      pc.onicecandidate = null;
      pc.ontrack = null;
      pc.onconnectionstatechange = null;
      pc.oniceconnectionstatechange = null;
      pc.close();
    } catch (e) {
      console.error("\u274C Erreur fermeture silencieuse peerConnection :", e);
    }
  };

  // Le groupe reprend le micro / la cam\u00E9ra de l'appel 1-\u00E0-1.
  adoptCarriedMedia = (carry) => {
    this.groupLocalStream = carry.stream;
    this.groupIsVideo = carry.isVideo;
    this.groupIsMuted = carry.isMuted;
    this.groupIsCamOff = carry.isCameraOff;
    this.groupIsFrontCamera = carry.isFrontCamera;
    this.groupSpeakerOn = carry.speakerOn;
    this.groupIsLeaving = false;
  };

  // C\u00D4T\u00C9 QUI AJOUTE (A) : transforme l'appel 1-\u00E0-1 en groupe en invitant newIds.
  // Retourne true si la transformation a d\u00E9marr\u00E9.
  convertCallToGroup = (newIds) => {
    if (!this.isOneToOneConnected()) {
      this.showCallToast("Attendez que l'appel soit connect\u00E9");
      return false;
    }
    const peerId = this.targetUserId;
    const extra = (newIds || []).filter((id) => id && id !== this.myId && id !== peerId);
    if (!extra.length) return false;
    if (extra.length + 2 > CallManager.GROUP_MAX_PARTICIPANTS) {
      this.showCallToast(`Maximum ${CallManager.GROUP_MAX_PARTICIPANTS} participants`);
      return false;
    }

    console.log("\uD83D\uDD00 [GROUPE] transformation de l'appel 1-\u00E0-1 avec", peerId, "en groupe, + ", extra.join(", "));
    const carry = this.handOverCallToGroup();
    this.adoptCarriedMedia(carry);

    // \u2705 Sauvegarder l'ancien peerConnection pour le fermer plus tard (quand le groupe est cr\u00E9\u00E9)
    this._oldPeerConnection = carry.peerConnection;

    // Mon interlocuteur est d\u00E9j\u00E0 en ligne : il bascule tout seul (pas de sonnerie).
    // En attendant sa jonction on affiche "Connexion\u2026" au lieu de "Sonne\u2026".
    this.groupMigratingIds = new Set([peerId]);
    clearTimeout(this.groupMigrateTimer);
    this.groupMigrateTimer = setTimeout(() => {
      this.groupMigratingIds.clear();
      this.renderGroupGrid();
    }, 8000);

    // On invite l'interlocuteur ET les nouveaux : le serveur diffuse "group-invite".
    this.sendGroupCreate([peerId, ...extra], carry.elapsed);
    return true;
  };

  // C\u00D4T\u00C9 ADDITIONN\u00C9 (B) : mon interlocuteur 1-\u00E0-1 (data.from) vient de cr\u00E9er une
  // salle de groupe -> je quitte l'appel 1-\u00E0-1 et je rejoins la salle, sans sonnerie.
  joinGroupFromCall = (data) => {
    console.log("\uD83D\uDD00 [GROUPE] bascule automatique de l'appel 1-\u00E0-1 vers la salle", data.roomId);
    const from = data.from;
    const carry = this.handOverCallToGroup();
    this.adoptCarriedMedia(carry);

    this.groupRoomId = data.roomId;
    this.groupIsVideo = data.isVideo === true || data.isVideo === "true";

    // Liste provisoire : moi + l'appelant (d\u00E9j\u00E0 dans l'appel) + ce que l'invitation contient.
    const others = (Array.isArray(data.roster) ? data.roster : []).filter(
      (r) => r.userId !== this.myId && r.userId !== from,
    );
    this.groupRoster = [
      { userId: this.myId, state: "JOINED" },
      { userId: from, state: "JOINED" },
      ...others,
    ];
    this.showGroupScreen(carry.elapsed);
    this.sendSignal({ type: "group-join", roomId: data.roomId });

    // \u2705 Fermer l'ancien peerConnection 1-\u00E0-1 maintenant que le groupe est rejoint
    // Cela permet une transition fluide sans coupure (le peerConnection reste actif pendant la transition)
    this.closePeerConnectionSilently(carry.peerConnection);

    // Garde-fou : si le serveur ne confirme pas, on abandonne.
    this.groupJoinPending = true;
    clearTimeout(this.groupRequestTimer);
    this.groupRequestTimer = setTimeout(() => {
      if (this.groupJoinPending) {
        this.finishGroupCall("Impossible de rejoindre l'appel de groupe");
      }
    }, CallManager.GROUP_REQUEST_TIMEOUT_MS);
  };
}

/* =========================================================
   INSTANCIATION ET EXPOSITIONS GLOBALES
   (compatibilit\u00E9 avec les attributs onclick="..." du HTML)
========================================================= */

const callManager = new CallManager();
window.callManager = callManager;

window.makeCall = callManager.makeCall;
window.acceptCall = callManager.acceptCall;
window.rejectCall = callManager.rejectCall;
window.hangUp = callManager.hangUp;
window.closeInterfaces = callManager.closeInterface;

window.connectWebSocket = callManager.connectWebSocket;
window.toggleMicrophone = callManager.toggleMicrophone;
window.makeVideoCall = callManager.makeVideoCall;
window.sendVideoLike = callManager.sendVideoLike;
window.sendGroupLike = callManager.sendGroupLike;
window.ouvrirObjets3D = callManager.ouvrirObjets3D;

// ===== APPEL DE GROUPE : fonctions appel\u00E9es par les onclick du HTML =====
window.startGroupCall = callManager.startGroupCall;
window.leaveGroupCall = callManager.leaveGroupCall;
window.toggleGroupMic = callManager.toggleGroupMic;
window.toggleGroupCamera = callManager.toggleGroupCamera;
window.switchGroupCamera = callManager.switchGroupCamera;
window.toggleGroupSpeaker = callManager.toggleGroupSpeaker;
window.openGroupAddSheet = callManager.openGroupAddSheet;
window.closeGroupAddSheet = callManager.closeGroupAddSheet;
window.addGroupInviteeFromInput = callManager.addGroupInviteeFromInput;
window.confirmGroupAdd = callManager.confirmGroupAdd;
window.toggleCamera = callManager.toggleCamera;
window.switchCamera = callManager.switchCamera;
window.onNativeIncomingCall = callManager.onNativeIncomingCall;
window.upgradeToVideo = callManager.upgradeToVideo;
window.toggleAudioRouteMenu = callManager.toggleAudioRouteMenu;
window.toggleSpeaker = callManager.toggleSpeaker;
window.toggleScreenLog = callManager.toggleScreenLog;
window.clearScreenLog = callManager.clearScreenLog;
window.showLocalStorageOnScreen = callManager.showLocalStorageOnScreen;
window.toggleIncomingCamera = callManager.toggleIncomingCamera;
window.toggleScreenShare = callManager.toggleScreenShare;
window.toggleShareFit = callManager.toggleShareFit;

// Helpers \u00E9cran d'accueil (index.html)
window.copyMyId = () => {
  const id = (window.callManager && callManager.myId) || localStorage.getItem("app_user_id") || "";
  if (!id) {
    alert("ID non encore g\u00E9n\u00E9r\u00E9.");
    return;
  }
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(id).then(
      () => alert("ID copi\u00E9 : " + id),
      () => prompt("Copiez votre ID :", id),
    );
  } else {
    prompt("Copiez votre ID :", id);
  }
};

window.disconnectWebSocket = () => {
  if (!window.callManager) return;
  callManager.manuallyClosed = true;
  callManager.stopHeartbeat();
  clearTimeout(callManager.reconnectTimer);

  const wsPlugin = window.CordovaWebsocketPlugin ||
    (typeof cordova !== "undefined" ? cordova?.plugins?.CordovaWebsocketPlugin : undefined);

  // Fallback pour le navigateur
  if (!window.cordova || !wsPlugin) {
    if (callManager.ws) {
      callManager.ws.close();
      callManager.ws = null;
    }
  } else {
    // Utiliser le plugin Cordova
    if (callManager.wsId != null) {
      try {
        wsPlugin.wsClose(callManager.wsId, 1000, "Manual disconnect");
      } catch (e) {}
      callManager.wsId = null;
    }
  }

  callManager.wsReadyState = WebSocket.CLOSED;
  callManager.updateStatus("Hors ligne");
};