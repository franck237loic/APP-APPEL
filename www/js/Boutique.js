"use strict";

/**
 * Boutique.js — tout le module "boutique" en une seule classe.
 *
 * Deux modes, choisis au chargement selon la page :
 *  - CLIENT  (index.html / Cordova)  : ecran d'appel, avis serveur, LiveKit cote
 *    appelant, reconnaissance vocale, hote de la voix (iframe ou popup).
 *  - AGENT   (boutique-agent.html)   : la "voix de la boutique" — rejoint la room
 *    LiveKit et diffuse les fichiers audio de reponse.
 *
 * Exports de compatibilite : window.BOUTIQUES, window.startBoutiqueCall,
 * window.stopBoutiqueForHumanTakeover.
 */

const BOUTIQUE_DATA = {
  soleil: {
    id: "boutique-soleil",
    nom: "Boutique Soleil",
    horaires: "lundi au samedi, 8 h à 18 h",
    adresse: "marché central",
    agentHumain: "Amina",
    roleAgent: "commandes",
    script: "Bonjour, vous appelez la boutique Soleil. Nous sommes ouverts du lundi au samedi, de 8 h à 18 h, au marché central. La personne à contacter est Amina, elle s'occupe des commandes."
  }
};

class Boutique {
  static BOUTIQUES = BOUTIQUE_DATA;

  constructor() {
    // ---- etat partagé ----
    this.livekit = null;

    // ---- etat CLIENT ----
    this.agentWindow = null;
    this.agentFrame = null;
    this.callId = null;
    this.noticeStarted = false;
    this.noticeEnded = false;
    this.answerChannel = null;
    this.recognition = null;
    this.aminaAnswered = false;
    this.currentBoutiqueId = "BOUTIQUE-SOLEIL";
    this.timerInterval = null;
    this.callSeconds = 0;
    this.screenHideTimer = null;
    this.callCancelled = false;
    this.noticePollInterval = null;

    // ---- etat AGENT ----
    this.room = null;
    this.audioContext = null;
    this.agentAnswerChannel = null;
    this.noticePoll = null;
    this.activePlayback = null;
    this.inactivityTimer = null;
    this.responseGeneration = 0;
    this.isAnswered = false;
    this.isFinished = false;
  }

  // =========================================================
  // MODE CLIENT — page principale (index.html / Cordova)
  // =========================================================

  initCaller() {
    this.button = document.getElementById("btn-call");
    this.contact = document.getElementById("boutique-contact");
    this.remoteAudio = document.getElementById("remoteAudio");
    this.callScreen = document.getElementById("boutique-call-screen");
    this.screenName = document.getElementById("boutique-screen-name");
    this.screenBadge = document.getElementById("boutique-screen-badge");
    this.callTimer = document.getElementById("boutique-call-timer");
    this.interactiveZone = document.getElementById("boutique-interactive-zone");
    this.hangupButton = document.getElementById("btn-boutique-hangup");
    this.keypad = document.getElementById("boutique-keypad");
    this.speakButton = document.getElementById("btn-boutique-speak");
    this.apiBaseUrl =
      (typeof CallManager !== "undefined" && CallManager.HTTP_SERVER_URL) ||
      "https://app-appel.onrender.com";

    window.addEventListener("pagehide", () => {
      if (this.noticeStarted && !this.noticeEnded) {
        this.noticeEnded = true;
        this.updateNotice("ended", true).catch((error) => console.error(error));
      }
      this.stopRecognition();
      this.stopNoticePolling();
      if (this.answerChannel) this.answerChannel.close();
      this.closeAgentHost();
    });

    this.hangupButton.addEventListener("click", () => this.hangup());
    this.speakButton.addEventListener("click", () => this.startQuestionRecognition());

    this.keypad.addEventListener("click", (event) => {
      const target = event.target.closest("button[data-response]");
      if (!target || this.noticeEnded || this.aminaAnswered || !this.answerChannel) return;
      this.stopRecognition();
      this.updateSpeakButton();
      this.contact.textContent = target.dataset.label;
      this.contact.hidden = false;
      this.answerChannel.postMessage({
        type: "question-result",
        response: target.dataset.response,
        callId: this.callId,
      });
    });

    window.startBoutiqueCall = (boutiqueId) => this.startCall(boutiqueId);
    window.stopBoutiqueForHumanTakeover = () => this.stopForHumanTakeover();
  }

  async updateNotice(state, keepalive) {
    const response = await fetch(`${this.apiBaseUrl}/api/boutique-notice`, {
      method: "POST",
      keepalive: !!keepalive,
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${callManager.authToken}`,
        "X-User-Id": callManager.myId,
      },
      body: JSON.stringify({
        callId: this.callId,
        status: state,
        boutiqueId: this.currentBoutiqueId,
      }),
    });
    if (!response.ok) throw new Error(`Impossible de mettre à jour l’avis boutique (HTTP ${response.status})`);
  }

  async finishCall() {
    if (!this.livekit) {
      this.hideControls();
      return;
    }
    this.noticeEnded = true;
    this.stopRecognition();
    this.disableSpeakButton();
    if (this.answerChannel) {
      this.answerChannel.close();
      this.answerChannel = null;
    }
    this.contact.textContent = "Appel terminé";
    this.contact.hidden = false;
    const activeLiveKit = this.livekit;
    this.livekit = null;
    this.hideControls();
    this.button.disabled = false;
    await activeLiveKit.leave();
  }

  async startCall(boutiqueId) {
    const normalizedBoutiqueId = String(boutiqueId || "BOUTIQUE-SOLEIL").trim().toUpperCase();
    this.currentBoutiqueId = normalizedBoutiqueId;
    if (this.button.disabled) return;
    window.__boutiqueCallActive = true;
    this.button.disabled = true;
    this.noticeStarted = false;
    this.noticeEnded = false;
    this.aminaAnswered = false;
    this.callCancelled = false;
    const boutique = window.BOUTIQUES?.soleil || {};
    this.showScreen(boutique);
    this.hangupButton.hidden = false;

    try {
      if (!(window.SpeechRecognition || window.webkitSpeechRecognition)) {
        throw new Error("La reconnaissance vocale fr-FR est absente de ce navigateur.");
      }

      if (!window.callManager || !callManager.myId || !callManager.authToken) {
        throw new Error("Connectez-vous au serveur local avant l'appel boutique.");
      }

      this.callId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
      this.openAgentHost();
      this.answerChannel = new BroadcastChannel(`boutique-${this.callId}`);
      this.answerChannel.onmessage = (event) => {
        if (event.data?.callId !== this.callId) return;
        if (event.data.type === "salutation-ended") {
          this.showSpeakButton();
        } else if (event.data.type === "answer") {
          this.transitionToHuman().catch((error) => console.error("Bascule vers Amina impossible:", error));
        }
      };

      const response = await fetch(`${this.apiBaseUrl}/api/boutique-token`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${callManager.authToken}`,
          "X-User-Id": callManager.myId,
        },
        body: JSON.stringify({ callId: this.callId, role: "caller" }),
      });
      if (!response.ok) {
        const error = await response.json().catch(() => ({}));
        throw new Error(error.error || `HTTP ${response.status}`);
      }

      const tokenData = await response.json();
      if (this.callCancelled) return;
      await this.updateNotice("listening");
      if (this.callCancelled) return;
      this.noticeStarted = true;
      this.startNoticePolling();
      this.livekit = new window.LiveKitManager({
        onTrackSubscribed: ({ track }) => {
          if (track.kind === "audio") {
            this.startCallTimer();
            track.attach(this.remoteAudio);
            this.remoteAudio.muted = false;
            this.remoteAudio.volume = 1;
            this.remoteAudio.play().catch((error) => console.error("Lecture de la piste distante bloquée:", error));
          }
        },
        onParticipantJoined: ({ identity }) => {
          if (identity === `Amina-${this.callId}`) {
            this.transitionToHuman().catch((error) => console.error("Bascule vers Amina impossible:", error));
          }
        },
        onParticipantLeft: ({ identity }) => {
          if (identity === `boutique-soleil-${this.callId}` || identity === `Amina-${this.callId}`) {
            this.finishCall().catch((error) => console.error("Fin de l'appel boutique impossible:", error));
          }
        },
        onError: (error) => console.error("Erreur LiveKit boutique:", error),
        onConnectionStateChanged: (state) => {
          if (state === "disconnected" && this.noticeStarted && !this.noticeEnded) {
            this.noticeEnded = true;
            this.updateNotice("ended").catch((error) => console.error(error));
            this.finishCall().catch((error) => console.error("Fin de l'appel boutique impossible:", error));
          }
        },
      });
      const activeLiveKit = this.livekit;
      const joinPromise = activeLiveKit.join({
        url: tokenData.url,
        token: tokenData.token,
        video: false,
        audio: false,
      });
      const agentUrl = `boutique-agent.html?callId=${encodeURIComponent(this.callId)}&boutiqueId=${encodeURIComponent(normalizedBoutiqueId)}&server=${encodeURIComponent(this.apiBaseUrl)}`;
      if (this.agentFrame) {
        this.agentFrame.src = agentUrl;
      } else {
        this.agentWindow.location.href = agentUrl;
      }
      await joinPromise;
      if (this.callCancelled) {
        await activeLiveKit.leave().catch((error) => console.error("Déconnexion LiveKit annulée impossible:", error));
        this.livekit = null;
        return;
      }

      this.contact.textContent = `Personne à contacter : ${boutique.agentHumain} — ${boutique.roleAgent}`;
      this.contact.hidden = false;
    } catch (error) {
      console.error("Appel boutique impossible:", error);
      this.contact.textContent = error.message;
      this.contact.hidden = false;
      if (this.noticeStarted && !this.noticeEnded) {
        this.noticeEnded = true;
        await this.updateNotice("ended").catch((updateError) => console.error(updateError));
      }
      this.stopRecognition();
      if (this.answerChannel) {
        this.answerChannel.close();
        this.answerChannel = null;
      }
      if (this.livekit) await this.livekit.leave().catch((leaveError) => console.error(leaveError));
      this.closeAgentHost();
      this.hideControls();
      this.button.disabled = false;
    }
  }

  async hangup() {
    this.callCancelled = true;
    this.noticeEnded = true;
    this.stopRecognition();
    this.updateSpeakButton();
    if (this.answerChannel) {
      this.answerChannel.postMessage({ type: "hangup", callId: this.callId });
      this.answerChannel.close();
      this.answerChannel = null;
    }
    this.closeAgentHost();

    const activeLiveKit = this.livekit;
    this.livekit = null;
    if (activeLiveKit) {
      await activeLiveKit.toggleMute(true).catch((error) => console.error("Coupe du micro appelant impossible:", error));
      await activeLiveKit.leave().catch((error) => console.error("Déconnexion LiveKit appelant impossible:", error));
    }

    await this.updateNotice("ended", true).catch((error) => console.error("Fin de l'avis boutique impossible:", error));
    this.hideControls();
    if (typeof window.hangUp === "function") window.hangUp(true);
    this.button.disabled = false;
    this.contact.textContent = "Appel terminé";
    this.contact.hidden = false;
  }

  hideControls() {
    this.stopCallTimer();
    this.stopNoticePolling();
    this.interactiveZone.hidden = true;
    this.hangupButton.hidden = true;
    this.keypad.hidden = true;
    this.speakButton.hidden = true;
    this.contact.hidden = true;
    window.__boutiqueCallActive = false;
    this.button.disabled = false;
    this.hideScreen();
  }

  startNoticePolling() {
    this.stopNoticePolling();
    this.noticePollInterval = window.setInterval(async () => {
      try {
        const response = await fetch(`${this.apiBaseUrl}/api/boutique-notice?boutiqueId=${encodeURIComponent(this.currentBoutiqueId)}`, {
          cache: "no-store",
        });
        if (!response.ok) return;
        const data = await response.json();
        const notice = data.notice;
        if (notice?.callId !== this.callId) return;
        if (notice.status === "answered" || notice.state === "answered") {
          await this.transitionToHuman();
        } else if (notice.status === "ended" || notice.state === "ended") {
          await this.finishCall();
        }
      } catch (error) {
        console.error("Lecture de l'avis boutique impossible:", error);
      }
    }, 300);
  }

  stopNoticePolling() {
    if (this.noticePollInterval !== null) {
      window.clearInterval(this.noticePollInterval);
      this.noticePollInterval = null;
    }
  }

  async transitionToHuman() {
    await this.stopForHumanTakeover();
  }

  async stopForHumanTakeover() {
    if (this.noticeEnded) return;
    this.noticeEnded = true;
    this.callCancelled = true;
    this.stopRecognition();
    this.stopNoticePolling();
    if (this.answerChannel) {
      this.answerChannel.postMessage({ type: "answer", callId: this.callId });
      this.answerChannel.close();
      this.answerChannel = null;
    }
    this.closeAgentHost();

    const activeLiveKit = this.livekit;
    this.livekit = null;
    if (activeLiveKit) {
      await activeLiveKit.leave().catch((error) => console.error("Déconnexion LiveKit boutique impossible:", error));
    }

    await this.updateNotice("answered", true).catch((error) => console.error("Mise à jour de l'avis boutique impossible:", error));
    this.hideControls();
  }

  showScreen(boutique) {
    if (this.screenHideTimer) {
      window.clearTimeout(this.screenHideTimer);
      this.screenHideTimer = null;
    }
    this.screenName.textContent = boutique.nom || "Boutique Soleil";
    this.screenBadge.textContent = "Assistante vocale";
    this.contact.textContent = "Connexion à la boutique...";
    this.contact.hidden = false;
    this.interactiveZone.hidden = true;
    this.keypad.hidden = true;
    this.speakButton.hidden = true;
    this.callScreen.hidden = false;
    this.callScreen.setAttribute("aria-hidden", "false");
    window.requestAnimationFrame(() => this.callScreen.classList.add("is-visible"));
    this.callTimer.textContent = "Connexion...";
    this.callTimer.dateTime = "PT0S";
  }

  hideScreen() {
    this.callScreen.classList.remove("is-visible");
    this.callScreen.setAttribute("aria-hidden", "true");
    if (this.screenHideTimer) window.clearTimeout(this.screenHideTimer);
    this.screenHideTimer = window.setTimeout(() => {
      this.callScreen.hidden = true;
      this.screenHideTimer = null;
    }, 180);
  }

  startCallTimer() {
    if (this.timerInterval !== null) return;
    this.stopCallTimer();
    this.callSeconds = 0;
    this.updateCallTimer();
    this.timerInterval = window.setInterval(() => {
      this.callSeconds += 1;
      this.updateCallTimer();
    }, 1000);
  }

  stopCallTimer() {
    if (this.timerInterval !== null) {
      window.clearInterval(this.timerInterval);
      this.timerInterval = null;
    }
  }

  updateCallTimer() {
    const minutes = String(Math.floor(this.callSeconds / 60)).padStart(2, "0");
    const seconds = String(this.callSeconds % 60).padStart(2, "0");
    this.callTimer.textContent = `${minutes}:${seconds}`;
    this.callTimer.dateTime = `PT${minutes}M${seconds}S`;
  }

  showInteractive() {
    this.interactiveZone.hidden = false;
    this.keypad.hidden = false;
    this.speakButton.hidden = false;
    this.updateSpeakButton();
  }

  showAminaOnline() {
    this.aminaAnswered = true;
    this.stopRecognition();
    this.disableSpeakButton();
    this.interactiveZone.hidden = true;
    this.keypad.hidden = true;
    this.speakButton.hidden = true;
    this.screenBadge.textContent = "Amina est en ligne";
    this.startCallTimer();
    this.contact.textContent = "Amina est en ligne";
    this.contact.hidden = false;
  }

  openAgentHost() {
    if (window.cordova) {
      this.agentFrame = document.createElement("iframe");
      this.agentFrame.title = "Voix de la boutique";
      this.agentFrame.tabIndex = -1;
      this.agentFrame.setAttribute("aria-hidden", "true");
      this.agentFrame.setAttribute("allow", "autoplay; microphone");
      this.agentFrame.style.position = "fixed";
      this.agentFrame.style.width = "1px";
      this.agentFrame.style.height = "1px";
      this.agentFrame.style.left = "-10000px";
      this.agentFrame.style.border = "0";
      document.body.appendChild(this.agentFrame);
      return;
    }

    this.agentWindow = window.open("about:blank", "boutique-agent-test", "popup,width=420,height=240");
    if (!this.agentWindow) {
      throw new Error("La fenêtre de la voix boutique a été bloquée par le navigateur.");
    }
  }

  closeAgentHost() {
    if (this.agentFrame) {
      this.agentFrame.remove();
      this.agentFrame = null;
    }
    if (this.agentWindow && !this.agentWindow.closed) this.agentWindow.close();
    this.agentWindow = null;
  }

  startQuestionRecognition() {
    if (this.noticeEnded || this.aminaAnswered || this.recognition) return;
    this.disableSpeakButton();
    this.startRecognitionAttempt();
  }

  startRecognitionAttempt() {
    if (this.noticeEnded || this.aminaAnswered) return;
    const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!Recognition) {
      this.contact.textContent = "La reconnaissance vocale fr-FR est absente de ce navigateur.";
      this.contact.hidden = false;
      this.updateSpeakButton();
      return;
    }

    let transcript = "";
    let errorCode = "";
    let activeRecognition;
    try {
      activeRecognition = new Recognition();
    } catch (error) {
      this.showNoTranscript(error.name);
      this.updateSpeakButton();
      return;
    }
    this.recognition = activeRecognition;
    activeRecognition.lang = "fr-FR";
    activeRecognition.continuous = false;
    activeRecognition.interimResults = false;
    activeRecognition.maxAlternatives = 1;
    activeRecognition.onresult = (event) => {
      transcript = (event.results?.[0]?.[0]?.transcript || "").trim();
      if (!transcript) {
        this.showNoTranscript();
        return;
      }
      this.sendResponse(transcript);
    };
    activeRecognition.onerror = (event) => {
      errorCode = event.error || "";
      console.error("Erreur de reconnaissance vocale:", errorCode);
      this.showNoTranscript(errorCode);
    };
    activeRecognition.onend = () => {
      if (this.recognition !== activeRecognition) return;
      this.recognition = null;
      if (!transcript && !this.noticeEnded && !this.aminaAnswered) {
        this.showNoTranscript(errorCode);
      }
      this.updateSpeakButton();
    };

    try {
      activeRecognition.start();
    } catch (error) {
      this.recognition = null;
      console.error("Démarrage de la reconnaissance vocale impossible:", error);
      this.showNoTranscript(error.name || error.message);
      this.updateSpeakButton();
    }
  }

  showSpeakButton() {
    this.showInteractive();
  }

  showNoTranscript(errorCode) {
    this.contact.textContent = errorCode ? `Rien entendu (${errorCode})` : "Rien entendu";
    this.contact.hidden = false;
  }

  updateSpeakButton() {
    if (this.speakButton) {
      this.speakButton.disabled =
        !!this.recognition || this.noticeEnded || this.aminaAnswered;
    }
  }

  disableSpeakButton() {
    if (this.speakButton) this.speakButton.disabled = true;
  }

  sendResponse(transcript) {
    const phrase = transcript.trim();
    if (!phrase) {
      this.showNoTranscript();
      return;
    }
    if (this.aminaAnswered || this.noticeEnded || !this.answerChannel) return;
    this.disableSpeakButton();
    this.contact.textContent = phrase;
    this.contact.hidden = false;

    const normalized = phrase
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "");
    const response = ["ouvert", "horaire", "heure"].some((keyword) => normalized.includes(keyword))
      ? "hours"
      : normalized.includes("adresse") || /\bou\b/.test(normalized)
        ? "address"
        : "fallback";
    this.answerChannel.postMessage({ type: "question-result", response, callId: this.callId });
    this.stopRecognition();
    this.updateSpeakButton();
  }

  stopRecognition() {
    if (!this.recognition) return;
    const activeRecognition = this.recognition;
    this.recognition = null;
    activeRecognition.onend = null;
    activeRecognition.onerror = null;
    try {
      activeRecognition.abort();
    } catch (error) {
      if (error.name !== "InvalidStateError") console.error("Arrêt de la reconnaissance vocale impossible:", error);
    }
  }

  // =========================================================
  // MODE AGENT — la voix de la boutique (boutique-agent.html)
  // =========================================================

  async runAgent() {
    const params = new URLSearchParams(window.location.search);
    const callId = params.get("callId");
    const boutiqueId = params.get("boutiqueId") || "BOUTIQUE-SOLEIL";
    const userId = localStorage.getItem("myUserID");
    const authToken = localStorage.getItem("app_auth_token");
    const apiBaseUrl = (params.get("server") || "https://app-appel.onrender.com").replace(/\/+$/, "");
    const status = document.getElementById("boutique-agent-status");
    this.agentCallId = callId;
    this.agentBoutiqueId = boutiqueId;
    this.agentUserId = userId;
    this.agentAuthToken = authToken;
    this.agentApiBaseUrl = apiBaseUrl;
    this.statusEl = status;

    try {
      if (!callId || !userId || !authToken) {
        throw new Error("Connexion locale absente ou identifiant d'appel manquant.");
      }

      this.audioContext = new (window.AudioContext || window.webkitAudioContext)();
      const salutationPromise = this.decodeAudio("audio/boutique-salutation.wav");
      const tokenResponse = await fetch(`${apiBaseUrl}/api/boutique-token`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${authToken}`,
          "X-User-Id": userId,
        },
        body: JSON.stringify({ callId, role: "agent" }),
      });
      if (!tokenResponse.ok) {
        const error = await tokenResponse.json().catch(() => ({}));
        throw new Error(error.error || `HTTP ${tokenResponse.status}`);
      }

      const tokenData = await tokenResponse.json();
      this.livekit = new window.LiveKitManager();
      const [joinedRoom, salutationBuffer] = await Promise.all([
        this.livekit.join({
          url: tokenData.url,
          token: tokenData.token,
          video: false,
          audio: false,
        }),
        salutationPromise,
      ]);
      this.room = joinedRoom;

      this.agentAnswerChannel = new BroadcastChannel(`boutique-${callId}`);
      this.agentAnswerChannel.onmessage = (event) => {
        if (event.data?.callId !== callId) return;
        if (event.data.type === "answer") {
          this.isAnswered = true;
          this.stopInactivityTimer();
          this.stopAgentNoticePolling();
          this.stopActivePlayback().catch((error) => console.error("Arrêt de la voix impossible:", error));
          status.textContent = "Amina décroche…";
        } else if (event.data.type === "hangup") {
          this.finishAgentCall().catch((error) => this.failAgentCall(error));
        } else if (
          event.data.type === "question-result" &&
          !this.isAnswered &&
          !this.isFinished &&
          ["hours", "address", "fallback", "salutation"].includes(event.data.response)
        ) {
          this.startResponse(event.data.response).catch((error) => this.failAgentCall(error));
        }
      };

      this.noticePoll = window.setInterval(async () => {
        try {
          const response = await fetch(`${apiBaseUrl}/api/boutique-notice?boutiqueId=${encodeURIComponent(boutiqueId)}`, {
            cache: "no-store",
            headers: {
              "Authorization": `Bearer ${authToken}`,
              "X-User-Id": userId,
            },
          });
          if (!response.ok) throw new Error(`Lecture de l’avis impossible (HTTP ${response.status})`);
          const data = await response.json();
          if (data.notice?.callId !== callId) return;

          const noticeStatus = data.notice.status || data.notice.state;
          if (noticeStatus === "answering" || noticeStatus === "answered") {
            this.isAnswered = true;
            this.stopInactivityTimer();
            this.stopAgentNoticePolling();
            await this.stopActivePlayback();
            status.textContent = noticeStatus === "answered" ? "Amina est en ligne" : "Amina décroche…";
          } else if (noticeStatus === "ended") {
            await this.finishAgentCall();
          }
        } catch (error) {
          console.error("Lecture de l’avis boutique impossible:", error);
        }
      }, 1000);

      await this.playAudio("audio/boutique-salutation.wav", () => {
        status.textContent = "En attente de la question.";
        this.agentAnswerChannel.postMessage({ type: "salutation-ended", callId });
        this.startInactivityTimer();
      }, this.responseGeneration, salutationBuffer);
    } catch (error) {
      await this.failAgentCall(error);
    }
  }

  async playAudio(file, onEnded, generation, predecodedBuffer) {
    if (this.isAnswered || this.isFinished) return;

    const audioBuffer = predecodedBuffer || await this.decodeAudio(file);
    if (this.isAnswered || this.isFinished || (generation !== undefined && generation !== this.responseGeneration)) return;

    const source = this.audioContext.createBufferSource();
    const destination = this.audioContext.createMediaStreamDestination();
    source.buffer = audioBuffer;
    source.connect(destination);

    const playback = {
      source,
      destination,
      track: destination.stream.getAudioTracks()[0],
      onEnded,
    };
    this.activePlayback = playback;

    const { Track } = window.LivekitClient || window.LiveKit;
    await this.room.localParticipant.publishTrack(playback.track, {
      name: "boutique-soleil",
      source: Track.Source.Microphone,
    });
    if (this.activePlayback !== playback || this.isAnswered || this.isFinished) {
      await this.stopPlayback(playback);
      return;
    }

    source.onended = () => {
      this.completePlayback(playback).catch((error) => console.error("Fin de la phrase audio impossible:", error));
    };
    source.start(0);
    this.statusEl.textContent = file.endsWith("salutation.wav") ? "La voix boutique salue." : "La voix boutique répond.";
  }

  async startResponse(response) {
    if (this.isAnswered || this.isFinished) return;
    this.stopInactivityTimer();
    await this.stopActivePlayback();

    const generation = ++this.responseGeneration;
    const replyFile = response === "hours"
      ? "audio/boutique-horaires.wav"
      : response === "address"
        ? "audio/boutique-adresse.wav"
        : response === "salutation"
          ? "audio/boutique-salutation.wav"
          : "audio/boutique-repli.wav";
    await this.playAudio(replyFile, () => this.startInactivityTimer(), generation);
  }

  async decodeAudio(file) {
    const response = await fetch(file);
    if (!response.ok) throw new Error(`Lecture du fichier audio impossible (HTTP ${response.status})`);
    return this.audioContext.decodeAudioData(await response.arrayBuffer());
  }

  async completePlayback(playback) {
    if (this.activePlayback !== playback) return;
    this.activePlayback = null;
    await this.releasePlayback(playback, true);
    if (!this.isAnswered && !this.isFinished && typeof playback.onEnded === "function") {
      await playback.onEnded();
    }
  }

  async stopActivePlayback() {
    const playback = this.activePlayback;
    if (!playback) return;
    this.activePlayback = null;
    await this.stopPlayback(playback);
  }

  async stopPlayback(playback) {
    if (playback.source && this.audioContext && this.audioContext.state !== "closed") {
      try {
        playback.source.stop();
      } catch (error) {
        if (error.name !== "InvalidStateError") throw error;
      }
    }
    await this.releasePlayback(playback, true);
  }

  async releasePlayback(playback, unpublish) {
    if (unpublish && this.room && playback.track) {
      await this.room.localParticipant.unpublishTrack(playback.track);
    }
    playback.destination.stream.getTracks().forEach((track) => track.stop());
  }

  startInactivityTimer() {
    this.stopInactivityTimer();
    this.inactivityTimer = window.setTimeout(async () => {
      this.inactivityTimer = null;
      if (this.isAnswered || this.isFinished) return;
      try {
        await this.updateNoticeEnded();
        await this.finishAgentCall();
      } catch (error) {
        await this.failAgentCall(error);
      }
    }, 60000);
  }

  stopInactivityTimer() {
    if (this.inactivityTimer !== null) {
      window.clearTimeout(this.inactivityTimer);
      this.inactivityTimer = null;
    }
  }

  async updateNoticeEnded() {
    const response = await fetch(`${this.agentApiBaseUrl}/api/boutique-notice`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${this.agentAuthToken}`,
        "X-User-Id": this.agentUserId,
      },
      body: JSON.stringify({ callId: this.agentCallId, status: "ended", boutiqueId: this.agentBoutiqueId }),
    });
    if (!response.ok) throw new Error(`Fin de l’avis boutique refusée (HTTP ${response.status})`);
  }

  async finishAgentCall() {
    if (this.isFinished) return;
    this.isFinished = true;
    this.stopInactivityTimer();
    this.stopAgentNoticePolling();
    if (this.agentAnswerChannel) {
      this.agentAnswerChannel.close();
      this.agentAnswerChannel = null;
    }
    await this.stopActivePlayback();
    if (this.livekit) await this.livekit.leave();
    this.livekit = null;
    if (this.audioContext && this.audioContext.state !== "closed") await this.audioContext.close();
    this.statusEl.textContent = "Appel terminé";
  }

  async failAgentCall(error) {
    console.error("Voix boutique impossible:", error);
    if (this.statusEl) this.statusEl.textContent = error.message;
    this.stopInactivityTimer();
    if (this.agentCallId && this.agentUserId && this.agentAuthToken) {
      await fetch(`${this.agentApiBaseUrl}/api/boutique-notice`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${this.agentAuthToken}`,
          "X-User-Id": this.agentUserId,
        },
        body: JSON.stringify({ callId: this.agentCallId, status: "ended", boutiqueId: this.agentBoutiqueId }),
      }).catch((updateError) => console.error(updateError));
    }
    this.stopAgentNoticePolling();
    if (this.agentAnswerChannel) this.agentAnswerChannel.close();
    await this.stopActivePlayback().catch((stopError) => console.error(stopError));
    if (this.livekit) await this.livekit.leave().catch((leaveError) => console.error(leaveError));
    if (this.audioContext && this.audioContext.state !== "closed") {
      await this.audioContext.close().catch((closeError) => console.error(closeError));
    }
  }

  stopAgentNoticePolling() {
    if (this.noticePoll !== null) {
      window.clearInterval(this.noticePoll);
      this.noticePoll = null;
    }
  }
}

// ---- Amorçage : une instance, un mode selon la page ----
window.BOUTIQUES = Boutique.BOUTIQUES;
window.Boutique = Boutique;

const boutique = new Boutique();
if (document.getElementById("btn-call") && document.getElementById("boutique-call-screen")) {
  boutique.initCaller();
} else if (document.getElementById("boutique-agent-status")) {
  boutique.runAgent();
}
