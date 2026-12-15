"use strict";

/**
 * Boutique.js — tout le module "boutique" en une seule classe.
 *
 * Deux modes, choisis au chargement selon la page :
 *  - CLIENT  (index.html / Cordova)  : ecran d'appel, TTS hybride (voix native
 *    Android via cordova-plugin-tts-advanced, sinon agent LiveKit), catalogue
 *    multi-boutiques via GET /api/boutiques, reconnaissance vocale, hote de la
 *    voix (iframe ou popup).
 *  - AGENT   (boutique-agent.html)   : la "voix de la boutique" — rejoint la
 *    room LiveKit et diffuse les reponses : TTS serveur (msedge-tts) avec
 *    repli sur les fichiers WAV locaux.
 *
 * Exports de compatibilite : window.BOUTIQUES, window.Boutique,
 * window.startBoutiqueCall, window.stopBoutiqueForHumanTakeover.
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

// Textes de secours du TTS natif si le catalogue serveur est indisponible.
const BOUTIQUE_TTS_FALLBACK = {
  "BOUTIQUE-SOLEIL": {
    nom: "Boutique Soleil",
    textes: {
      salutation: "Bonjour, vous appelez la boutique Soleil.",
      horaires: "Nous sommes ouverts du lundi au samedi, de 8 h à 18 h.",
      adresse: "Nous sommes situés au marché central.",
      repli: "Je peux uniquement vous renseigner sur les horaires d'ouverture et l'adresse de la boutique.",
    },
  },
  "BOUTIQUE-LUNE": {
    nom: "Boutique Lune",
    textes: {
      salutation: "Bonjour, vous appelez la boutique Lune.",
      horaires: "Nous sommes ouverts du lundi au samedi, de 9 h à 19 h.",
      adresse: "Nous sommes situés avenue de l'Indépendance.",
      repli: "Je peux uniquement vous renseigner sur les horaires d'ouverture et l'adresse de la boutique.",
    },
  },
};

class Boutique {
  static BOUTIQUES = BOUTIQUE_DATA;

  constructor() {
    // ---- etat partagé ----
    this.livekit = null;
    this.apiBaseUrl =
      (typeof CallManager !== "undefined" && CallManager.HTTP_SERVER_URL) ||
      "https://app-appel.onrender.com";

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
    this.nativeMode = false;
    this.nativeTexts = null;
    this.nativeInactivityTimer = null;
    this.nativeVoicesLogged = false;
    this.faqChips = null;
    this.currentFaq = [];
    this.askedQuestions = [];
    this.reportedMissedCallIds = new Set();
    this.isClosingUnavailable = false;
    this.unavailableAckResolver = null;
    this.callerInactivityTimer = null;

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
    this.unavailableNotified = false;
    this.agentCallId = null;
    this.agentBoutiqueId = null;
    this.agentUserId = null;
    this.agentAuthToken = null;
    this.agentAudioFiles = {
      salutation: "audio/boutique-salutation.wav",
      horaires: "audio/boutique-horaires.wav",
      adresse: "audio/boutique-adresse.wav",
      repli: "audio/boutique-repli.wav",
    };
    this.agentAudioCache = new Map();
    this.statusEl = null;
  }

  // =========================================================
  // COMMUN — catalogue multi-boutiques
  // =========================================================

  async fetchBoutique(boutiqueId) {
    try {
      const response = await fetch(`${this.apiBaseUrl}/api/boutiques`, { cache: "no-store" });
      if (!response.ok) throw new Error(`Catalogue boutiques impossible (HTTP ${response.status})`);
      const catalog = await response.json();
      const boutiques = Array.isArray(catalog) ? catalog : Object.values(catalog);
      return boutiques.find((boutique) =>
        String(boutique?.id || "").trim().toUpperCase() === boutiqueId
      ) || window.BOUTIQUES?.soleil || {};
    } catch (error) {
      console.warn("Chargement de la fiche boutique impossible:", error);
      return BOUTIQUE_TTS_FALLBACK[boutiqueId] || BOUTIQUE_TTS_FALLBACK["BOUTIQUE-SOLEIL"];
    }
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

    this.faqChips = document.getElementById("boutique-faq-chips");
    if (this.faqChips) {
      this.faqChips.addEventListener("click", (event) => {
        const chip = event.target.closest("button[data-faq-id]");
        if (!chip || this.noticeEnded || this.aminaAnswered || this.isClosingUnavailable) return;
        const faqItem = this.currentFaq.find((item) => item.id === chip.dataset.faqId);
        if (faqItem) this.respondWithFaq(faqItem, faqItem.label || chip.textContent);
      });
    }

    this.initMissedCallsJournal();

    this.keypad.addEventListener("click", (event) => {
      const target = event.target.closest("button[data-response]");
      if (!target || this.noticeEnded || this.aminaAnswered) return;
      if (this.nativeMode) {
        const type = target.dataset.response === "hours"
          ? "horaires"
          : target.dataset.response === "address"
            ? "adresse"
            : target.dataset.response === "salutation"
              ? "salutation"
              : "repli";
        this.contact.textContent = target.dataset.label;
        this.contact.hidden = false;
        this.stopNativeInactivityTimer();
        this.speakLocalTts(this.nativeTexts[type]).finally(() => this.startNativeInactivityTimer());
        return;
      }
      if (!this.answerChannel) return;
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

    this.initBoutiqueEditor();
  }

  // ---- Editeur des textes : visible uniquement pour un terminal BOUTIQUE-* ----

  currentBoutiqueTerminalId() {
    return String(
      (typeof callManager !== "undefined" && callManager.myId) ||
      localStorage.getItem("myUserID") || ""
    ).trim().toUpperCase();
  }

  initBoutiqueEditor() {
    this.editorCard = document.getElementById("boutique-editor-card");
    if (!this.editorCard) return;
    this.editorFields = {
      salutation: document.getElementById("boutique-texte-salutation"),
      horaires: document.getElementById("boutique-texte-horaires"),
      adresse: document.getElementById("boutique-texte-adresse"),
      repli: document.getElementById("boutique-texte-repli"),
      indisponible: document.getElementById("boutique-texte-indisponible"),
    };
    this.editorVoix = document.getElementById("boutique-voix-select");
    this.editorStatus = document.getElementById("boutique-config-status");
    this.editorFaqList = document.getElementById("boutique-faq-list");
    this.editorFaqAdd = document.getElementById("boutique-faq-add");
    this.editorLoadedFor = null;
    this.editorFaq = [];
    document.getElementById("btn-boutique-config-save")
      .addEventListener("click", () => this.saveBoutiqueTextes());

    this.editorCard.querySelectorAll("[data-editor-preview]").forEach((button) => {
      button.addEventListener("click", () => {
        const key = button.getAttribute("data-editor-preview");
        const field = this.editorFields[key];
        this.previewEditorText(field ? field.value : "", key);
      });
    });
    if (this.editorFaqAdd) {
      this.editorFaqAdd.addEventListener("click", () => {
        if (this.editorFaq.length >= 5) return;
        this.editorFaq.push({ id: "", label: "", motsClesText: "", reponse: "" });
        this.renderEditorFaq();
      });
    }

    // Surveillance legere de l'identifiant connecte : la carte n'apparait que
    // pour un identifiant BOUTIQUE-* et charge ses textes une seule fois.
    this.editorVisibilityTimer = window.setInterval(async () => {
      const myId = this.currentBoutiqueTerminalId();
      const visible = /^BOUTIQUE-/.test(myId);
      this.editorCard.hidden = !visible;
      if (visible && this.editorLoadedFor !== myId) {
        this.editorLoadedFor = myId;
        await this.loadBoutiqueTextes(myId);
      }
      if (this.missedModal) await this.refreshMissedCallsVisibility();
    }, 2000);
  }

  async loadBoutiqueTextes(boutiqueId) {
    try {
      const boutique = await this.fetchBoutique(boutiqueId);
      const textes = boutique.textes || BOUTIQUE_TTS_FALLBACK[boutiqueId]?.textes || {};
      for (const [type, field] of Object.entries(this.editorFields)) {
        field.value = textes[type] || "";
      }
      if (this.editorVoix) {
        this.editorVoix.value =
          ["fr-FR-DeniseNeural", "fr-FR-HenriNeural"].includes(boutique.voix)
            ? boutique.voix
            : "fr-FR-DeniseNeural";
      }
      this.editorFaq = this.normalizeBoutiqueFaqList(boutique.faq).map((item) => ({
        id: item.id,
        label: item.label,
        motsClesText: (item.motsCles || []).join(", "),
        reponse: item.reponse,
      }));
      this.renderEditorFaq();
      if (this.editorStatus) this.editorStatus.textContent = "";
    } catch (error) {
      console.warn("Chargement des textes boutique impossible:", error);
      if (this.editorStatus) this.editorStatus.textContent = "Chargement des textes impossible.";
    }
  }

  renderEditorFaq() {
    if (!this.editorFaqList) return;
    this.editorFaqList.replaceChildren();
    this.editorFaq.forEach((entry, index) => {
      const card = document.createElement("div");
      card.className = "boutique-editor-faq-item";

      const head = document.createElement("div");
      head.className = "boutique-editor-faq-head";
      const title = document.createElement("strong");
      title.textContent = `Question ${index + 1}`;
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "boutique-editor-faq-remove";
      remove.textContent = "Supprimer";
      remove.addEventListener("click", () => {
        this.editorFaq.splice(index, 1);
        this.renderEditorFaq();
      });
      head.append(title, remove);

      const labelField = document.createElement("input");
      labelField.type = "text";
      labelField.maxLength = 40;
      labelField.placeholder = "Bouton / titre (ex. Livraison)";
      labelField.value = entry.label;
      labelField.addEventListener("input", () => { entry.label = labelField.value; });

      const keywordsField = document.createElement("input");
      keywordsField.type = "text";
      keywordsField.placeholder = "Mots-clés séparés par des virgules";
      keywordsField.value = entry.motsClesText;
      keywordsField.addEventListener("input", () => { entry.motsClesText = keywordsField.value; });

      const answerField = document.createElement("textarea");
      answerField.rows = 2;
      answerField.maxLength = 300;
      answerField.placeholder = "Réponse lue à voix haute";
      answerField.value = entry.reponse;
      answerField.addEventListener("input", () => { entry.reponse = answerField.value; });

      const actions = document.createElement("div");
      actions.className = "boutique-editor-faq-actions";
      const listen = document.createElement("button");
      listen.type = "button";
      listen.className = "btn btn-secondary";
      listen.textContent = "Écouter";
      listen.addEventListener("click", () => this.previewEditorText(entry.reponse, "faq"));
      actions.appendChild(listen);

      card.append(head, labelField, keywordsField, answerField, actions);
      this.editorFaqList.appendChild(card);
    });
    if (this.editorFaqAdd) this.editorFaqAdd.disabled = this.editorFaq.length >= 5;
  }

  async previewEditorText(rawText, label) {
    const text = String(rawText || "").trim();
    if (!text) {
      if (this.editorStatus) this.editorStatus.textContent = "Saisissez un texte avant d'écouter.";
      return;
    }
    const voix = this.editorVoix ? this.editorVoix.value : "fr-FR-DeniseNeural";
    if (this.hasNativeTts()) {
      try {
        await window.TTS.speak({ text, locale: "fr-FR", rate: 1.0, cancel: true });
      } catch (error) {
        console.warn("Aperçu TTS natif impossible:", error);
        if (this.editorStatus) this.editorStatus.textContent = "Lecture audio impossible sur cet appareil.";
      }
      return;
    }
    if (!window.callManager || !callManager.myId || !callManager.authToken) {
      if (this.editorStatus) this.editorStatus.textContent = "Connectez-vous avant d'écouter.";
      return;
    }
    if (this.editorStatus) this.editorStatus.textContent = "Génération de l'aperçu…";
    try {
      const response = await fetch(`${this.apiBaseUrl}/api/boutique-tts/preview`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${callManager.authToken}`,
          "X-User-Id": callManager.myId,
        },
        body: JSON.stringify({ text, voix }),
      });
      if (!response.ok) {
        const error = await response.json().catch(() => ({}));
        throw new Error(error.error || `HTTP ${response.status}`);
      }
      const blob = await response.blob();
      const audio = new Audio(URL.createObjectURL(blob));
      audio.onended = () => {
        if (this.editorStatus) this.editorStatus.textContent = "";
        try { URL.revokeObjectURL(audio.src); } catch (_) {}
      };
      audio.onerror = () => {
        if (this.editorStatus) this.editorStatus.textContent = "Lecture de l'aperçu impossible.";
      };
      await audio.play();
      if (this.editorStatus) this.editorStatus.textContent = "Lecture en cours…";
    } catch (error) {
      console.warn("Aperçu TTS impossible:", error);
      if (this.editorStatus) this.editorStatus.textContent = `Aperçu impossible : ${error.message}`;
    }
  }

  buildEditorFaqPayload() {
    const faq = [];
    for (const [index, entry] of this.editorFaq.entries()) {
      const label = String(entry.label || "").trim();
      const reponse = String(entry.reponse || "").trim();
      const motsCles = String(entry.motsClesText || "")
        .split(",")
        .map((keyword) => keyword.trim())
        .filter(Boolean);
      if (!label || !reponse || motsCles.length === 0) {
        return { ok: false, error: `Question ${index + 1} : titre, mots-clés et réponse sont requis.` };
      }
      const item = { label, motsCles, reponse };
      if (entry.id) item.id = entry.id;
      faq.push(item);
    }
    return { ok: true, faq };
  }

  async saveBoutiqueTextes() {
    const boutiqueId = this.currentBoutiqueTerminalId();
    if (!/^BOUTIQUE-/.test(boutiqueId)) return;
    if (!window.callManager || !callManager.myId || !callManager.authToken) {
      if (this.editorStatus) this.editorStatus.textContent = "Connectez-vous avant d'enregistrer.";
      return;
    }

    const textes = {};
    for (const [type, field] of Object.entries(this.editorFields)) {
      const value = field.value.trim();
      if (value) textes[type] = value;
    }
    const voix = this.editorVoix ? this.editorVoix.value : null;
    const faqResult = this.buildEditorFaqPayload();
    if (!faqResult.ok) {
      if (this.editorStatus) this.editorStatus.textContent = faqResult.error;
      return;
    }
    if (Object.keys(textes).length === 0 && !voix && !faqResult.faq.length) {
      if (this.editorStatus) this.editorStatus.textContent = "Aucune modification à enregistrer.";
      return;
    }

    const saveButton = document.getElementById("btn-boutique-config-save");
    saveButton.disabled = true;
    if (this.editorStatus) this.editorStatus.textContent = "Enregistrement...";
    try {
      const response = await fetch(`${this.apiBaseUrl}/api/boutique-config`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${callManager.authToken}`,
          "X-User-Id": callManager.myId,
        },
        body: JSON.stringify({
          textes,
          ...(voix ? { voix } : {}),
          faq: faqResult.faq,
        }),
      });
      if (!response.ok) {
        const error = await response.json().catch(() => ({}));
        throw new Error(error.error || `HTTP ${response.status}`);
      }
      if (this.editorStatus) this.editorStatus.textContent = "Enregistré. La voix boutique lira ces textes dès le prochain appel.";
    } catch (error) {
      console.error("Enregistrement des textes boutique impossible:", error);
      if (this.editorStatus) this.editorStatus.textContent = `Échec : ${error.message}`;
    } finally {
      saveButton.disabled = false;
    }
  }

  // ---- FAQ dynamique, indisponibilité, appels manqués ----

  normalizeBoutiqueFaqList(rawFaq) {
    if (!Array.isArray(rawFaq)) return [];
    return rawFaq
      .map((item) => {
        if (!item || typeof item !== "object") return null;
        const id = String(item.id || "").trim();
        const reponse = String(item.reponse || "").trim();
        if (!id || !reponse) return null;
        const label = String(item.label || id).trim().slice(0, 40) || id;
        const motsCles = Array.isArray(item.motsCles)
          ? item.motsCles.map((keyword) => String(keyword || "").trim()).filter(Boolean)
          : [];
        return { id, label, motsCles, reponse };
      })
      .filter(Boolean)
      .slice(0, 5);
  }

  normalizeSearchText(text) {
    return String(text || "")
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "");
  }

  findFaqMatch(text) {
    const normalized = this.normalizeSearchText(text);
    if (!normalized) return null;
    for (const item of this.currentFaq) {
      const matched = (item.motsCles || []).some((keyword) => {
        const cleaned = this.normalizeSearchText(keyword).trim();
        return Boolean(cleaned) && normalized.includes(cleaned);
      });
      if (matched) return item;
    }
    return null;
  }

  renderFaqChips() {
    if (!this.faqChips) return;
    this.faqChips.replaceChildren();
    this.currentFaq.forEach((item) => {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = "boutique-faq-chip";
      chip.dataset.faqId = item.id;
      chip.textContent = item.label || item.id;
      this.faqChips.appendChild(chip);
    });
    this.faqChips.hidden = this.faqChips.children.length === 0;
  }

  recordAskedQuestion(value) {
    const text = String(value || "").replace(/\s+/g, " ").trim().slice(0, 80);
    if (!text) return;
    if (this.askedQuestions.length >= 10) this.askedQuestions.shift();
    this.askedQuestions.push(text);
  }

  async reportMissedCallOnce(reason) {
    if (!this.callId || this.aminaAnswered) return;
    if (this.reportedMissedCallIds.has(this.callId)) return;
    const token = (typeof callManager !== "undefined" && callManager.authToken) ||
      localStorage.getItem("app_auth_token") || "";
    const callerId = (typeof callManager !== "undefined" && callManager.myId) ||
      localStorage.getItem("myUserID") || "";
    if (!token || !callerId) {
      console.warn("Signalement de l'appel manqué impossible : jeton absent");
      return;
    }
    this.reportedMissedCallIds.add(this.callId);
    try {
      const response = await fetch(
        `${this.apiBaseUrl}/api/boutiques/${encodeURIComponent(this.currentBoutiqueId)}/missed-calls`,
        {
          method: "POST",
          keepalive: true,
          headers: {
            "Content-Type": "application/json",
            "Authorization": `Bearer ${token}`,
            "X-User-Id": callerId,
          },
          body: JSON.stringify({
            callId: this.callId,
            reason,
            questions: this.askedQuestions.slice(0, 10),
          }),
        },
      );
      if (!response.ok) {
        console.warn(`Signalement de l'appel manqué refusé (HTTP ${response.status})`);
      }
    } catch (error) {
      console.warn("Signalement de l'appel manqué impossible:", error);
    }
  }

  respondWithFaq(faqItem, displayLabel) {
    if (!faqItem || !faqItem.reponse) return;
    if (this.aminaAnswered || this.noticeEnded || this.isClosingUnavailable) return;
    this.recordAskedQuestion(faqItem.label || displayLabel || faqItem.id);
    this.contact.textContent = displayLabel || faqItem.label || "Question";
    this.contact.hidden = false;
    this.stopCallerInactivityTimer();
    this.stopNativeInactivityTimer();
    if (this.nativeMode) {
      this.stopRecognition();
      this.disableSpeakButton();
      this.speakLocalTts(faqItem.reponse).finally(() => this.startNativeInactivityTimer());
      return;
    }
    this.stopRecognition();
    this.updateSpeakButton();
    if (this.answerChannel) {
      this.answerChannel.postMessage({ type: "play-faq", faqId: faqItem.id, callId: this.callId });
      this.startCallerInactivityTimer();
    }
  }

  startCallerInactivityTimer() {
    this.stopCallerInactivityTimer();
    this.callerInactivityTimer = window.setTimeout(() => {
      this.callerInactivityTimer = null;
      if (this.isClosingUnavailable || this.noticeEnded || this.aminaAnswered || this.callCancelled) return;
      this.reportMissedCallOnce("inactivity_60s");
      this.triggerUnavailableClosure().catch((error) =>
        console.error("Clôture pour indisponibilité impossible:", error));
    }, 60000);
  }

  stopCallerInactivityTimer() {
    if (this.callerInactivityTimer !== null) {
      window.clearTimeout(this.callerInactivityTimer);
      this.callerInactivityTimer = null;
    }
  }

  async triggerUnavailableClosure() {
    if (this.isClosingUnavailable || this.noticeEnded || this.aminaAnswered) return;
    this.isClosingUnavailable = true;
    this.stopCallerInactivityTimer();
    this.stopNativeInactivityTimer();
    this.stopRecognition();
    this.disableSpeakButton();
    this.screenBadge.textContent = "Correspondant indisponible";
    const unavailableText = this.nativeTexts?.indisponible ||
      "Votre correspondant est totalement indisponible pour le moment. Il vous rappellera dès que possible. Au revoir.";
    this.contact.textContent = "Correspondant indisponible — fin de l'appel...";
    this.contact.hidden = false;

    // Stopper la sonnerie 1-1 côté boutique sans fermer l'écran boutique.
    if (typeof window.hangUp === "function") {
      try {
        window.hangUp(true);
      } catch (error) {
        console.warn("Arrêt de la sonnerie boutique impossible:", error);
      }
    }

    try {
      if (this.nativeMode) {
        this.stopLocalTts();
        try {
          await window.TTS.speak({ text: unavailableText, locale: "fr-FR", rate: 1.0, cancel: true });
        } catch (_) {}
      } else {
        await this.playUnavailableInBrowser();
      }
    } finally {
      await this.closeUnavailableCall();
    }
  }

  playUnavailableInBrowser() {
    return new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        if (this.unavailableAckResolver === finish) this.unavailableAckResolver = null;
        window.clearTimeout(safetyTimer);
        resolve();
      };
      const safetyTimer = window.setTimeout(finish, 12000);
      this.unavailableAckResolver = finish;
      try {
        this.answerChannel.postMessage({ type: "play-unavailable", callId: this.callId });
      } catch (error) {
        console.warn("Commande de lecture d'indisponibilité impossible:", error);
        finish();
      }
    });
  }

  async closeUnavailableCall() {
    this.noticeEnded = true;
    this.callCancelled = true;
    this.stopCallerInactivityTimer();
    this.stopNativeInactivityTimer();
    this.stopRecognition();
    this.stopCallTimer();

    if (this.noticeStarted) {
      await this.updateNotice("ended", true).catch((error) =>
        console.error("Fin de l'avis boutique impossible:", error));
    }

    if (this.nativeMode) {
      this.stopLocalTts();
    } else {
      if (this.answerChannel) {
        try {
          this.answerChannel.postMessage({ type: "hangup", callId: this.callId });
        } catch (_) {}
        try {
          this.answerChannel.close();
        } catch (_) {}
        this.answerChannel = null;
      }
      this.closeAgentHost();
      const activeLiveKit = this.livekit;
      this.livekit = null;
      if (activeLiveKit) {
        await activeLiveKit.leave().catch((error) =>
          console.error("Déconnexion LiveKit après indisponibilité impossible:", error));
      }
    }

    this.isClosingUnavailable = false;
    this.hideControls();
  }

  // ---- Journal des appels manqués (terminal BOUTIQUE-*) ----

  initMissedCallsJournal() {
    this.missedButton = document.getElementById("btn-boutique-missed-calls");
    this.missedBadge = document.getElementById("badge-missed-calls");
    this.missedModal = document.getElementById("boutique-missed-calls-modal");
    if (!this.missedButton || !this.missedModal) return;
    this.missedList = document.getElementById("boutique-missed-list");
    this.missedStatus = document.getElementById("boutique-missed-status");
    this.missedBoutiqueId = null;
    this.missedCalls = [];

    this.missedButton.addEventListener("click", () => {
      this.openMissedCallsModal().catch((error) => {
        console.warn("Ouverture des appels manqués impossible:", error);
        if (this.missedStatus) this.missedStatus.textContent = "Impossible d'ouvrir les appels manqués.";
      });
    });
    this.missedModal.querySelectorAll("[data-boutique-missed-close]").forEach((element) => {
      element.addEventListener("click", () => this.closeMissedCallsModal());
    });
    const refresh = document.getElementById("btn-boutique-missed-refresh");
    if (refresh) {
      refresh.addEventListener("click", () => this.loadMissedCallsList({ markSeen: false }));
    }
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && !this.missedModal.hidden) this.closeMissedCallsModal();
    });
    window.addEventListener("boutique:missed-call-updated", (event) => {
      const boutiqueId = this.missedBoutiqueId;
      if (!boutiqueId) return;
      const detail = event.detail || {};
      if (detail.boutiqueId && String(detail.boutiqueId).toUpperCase() !== boutiqueId) return;
      if (!this.missedModal.hidden) {
        this.loadMissedCallsList({ markSeen: true, showStatus: false });
      } else {
        this.loadMissedCallsCount(boutiqueId);
      }
    });
  }

  missedCallHeaders() {
    const token = (typeof callManager !== "undefined" && callManager.authToken) ||
      localStorage.getItem("app_auth_token") || "";
    return {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${token}`,
      "X-User-Id": this.missedBoutiqueId || "",
    };
  }

  async refreshMissedCallsVisibility() {
    const myId = this.currentBoutiqueTerminalId();
    if (!/^BOUTIQUE-/.test(myId)) {
      this.missedBoutiqueId = null;
      this.missedCalls = [];
      this.missedButton.hidden = true;
      this.setMissedBadge(0);
      this.closeMissedCallsModal();
      return;
    }
    if (this.missedBoutiqueId !== myId) {
      this.missedBoutiqueId = myId;
      this.missedCalls = [];
      this.closeMissedCallsModal();
      this.setMissedBadge(0);
    }
    this.missedButton.hidden = false;
    await this.loadMissedCallsCount(myId);
  }

  async loadMissedCallsCount(boutiqueId) {
    try {
      const data = await this.fetchMissedCalls(boutiqueId);
      if (this.missedBoutiqueId !== boutiqueId) return;
      this.setMissedBadge(data.unseenCount);
    } catch (error) {
      console.warn("Chargement du compteur d'appels manqués impossible:", error);
    }
  }

  async fetchMissedCalls(boutiqueId) {
    const response = await fetch(
      `${this.apiBaseUrl}/api/boutiques/${encodeURIComponent(boutiqueId)}/missed-calls?_=${Date.now()}`,
      { cache: "no-store", headers: this.missedCallHeaders() },
    );
    const data = await response.json().catch(() => null);
    if (!response.ok) throw new Error((data && data.error) || `HTTP ${response.status}`);
    return {
      missedCalls: Array.isArray(data?.missedCalls) ? data.missedCalls : [],
      unseenCount: typeof data?.unseenCount === "number"
        ? data.unseenCount
        : (data?.missedCalls || []).filter((record) => record.seen === false).length,
    };
  }

  async patchMissedCalls(boutiqueId, payload) {
    const response = await fetch(
      `${this.apiBaseUrl}/api/boutiques/${encodeURIComponent(boutiqueId)}/missed-calls`,
      {
        method: "PATCH",
        cache: "no-store",
        headers: this.missedCallHeaders(),
        body: JSON.stringify(payload || {}),
      },
    );
    const data = await response.json().catch(() => null);
    if (!response.ok) throw new Error((data && data.error) || `HTTP ${response.status}`);
    return data || {};
  }

  setMissedBadge(count) {
    if (!this.missedBadge) return;
    const value = Math.max(0, Math.floor(Number(count) || 0));
    if (value <= 0) {
      this.missedBadge.hidden = true;
      this.missedBadge.textContent = "0";
      return;
    }
    this.missedBadge.hidden = false;
    this.missedBadge.textContent = value > 99 ? "99+" : String(value);
  }

  async openMissedCallsModal() {
    if (this.missedModal.hidden === false || !this.missedBoutiqueId) return;
    this.missedModal.hidden = false;
    this.missedModal.setAttribute("aria-hidden", "false");
    await this.loadMissedCallsList({ markSeen: true });
  }

  closeMissedCallsModal() {
    if (!this.missedModal || this.missedModal.hidden) return;
    this.missedModal.hidden = true;
    this.missedModal.setAttribute("aria-hidden", "true");
  }

  async loadMissedCallsList(options = {}) {
    const boutiqueId = this.missedBoutiqueId;
    if (!boutiqueId) return;
    if (options.showStatus !== false && this.missedStatus) {
      this.missedStatus.textContent = "Chargement des appels manqués…";
    }
    try {
      const data = await this.fetchMissedCalls(boutiqueId);
      if (this.missedBoutiqueId !== boutiqueId) return;
      this.missedCalls = data.missedCalls;
      this.renderMissedCallsList(this.missedCalls);

      let unseen = data.unseenCount;
      if (options.markSeen) {
        try {
          await this.patchMissedCalls(boutiqueId, { action: "mark-all-seen" });
          this.missedCalls = this.missedCalls.map((record) => ({ ...record, seen: true }));
          unseen = 0;
        } catch (error) {
          console.warn("Marquage des appels manqués impossible:", error);
        }
      }
      this.setMissedBadge(unseen);
      if (this.missedStatus) {
        this.missedStatus.textContent = this.missedCalls.length === 0
          ? "Aucun appel manqué pour le moment."
          : "";
      }
    } catch (error) {
      console.warn("Chargement des appels manqués impossible:", error);
      if (this.missedStatus) this.missedStatus.textContent = "Impossible de charger les appels manqués.";
    }
  }

  missedCallReasonLabel(reason) {
    switch (reason) {
      case "inactivity_60s": return "Indisponible après 60 s";
      case "caller_hangup": return "Raccroché avant réponse";
      case "boutique_refused": return "Refusé par la boutique";
      case "boutique_offline": return "Boutique hors ligne";
      default: return "Appel non abouti";
    }
  }

  renderMissedCallsList(records) {
    if (!this.missedList) return;
    this.missedList.replaceChildren();
    const items = Array.isArray(records) ? records : [];
    if (items.length === 0) {
      const empty = document.createElement("p");
      empty.className = "boutique-missed-empty";
      empty.textContent = "Aucun appel manqué pour le moment.";
      this.missedList.appendChild(empty);
      return;
    }
    items.forEach((record) => this.missedList.appendChild(this.createMissedCallItem(record)));
  }

  createMissedCallItem(record) {
    const item = document.createElement("article");
    item.className = "boutique-missed-item";

    const meta = document.createElement("div");
    meta.className = "boutique-missed-meta";
    const caller = document.createElement("span");
    caller.className = "boutique-missed-caller";
    caller.textContent = `ID appelant : ${record.callerId || "Inconnu"}`;
    const date = document.createElement("span");
    date.textContent = record.createdAt
      ? new Date(record.createdAt).toLocaleString("fr-FR")
      : "Date inconnue";
    meta.append(caller, date);

    const reason = document.createElement("div");
    reason.className = "boutique-missed-reason";
    reason.textContent = `Motif : ${this.missedCallReasonLabel(record.reason)}`;
    item.append(meta, reason);

    const questions = (Array.isArray(record.questions) ? record.questions : [])
      .filter((question) => typeof question === "string" && question.trim());
    if (questions.length > 0) {
      const questionsLabel = document.createElement("div");
      questionsLabel.className = "boutique-missed-reason";
      questionsLabel.textContent = "Questions posées :";
      const questionsList = document.createElement("ul");
      questionsList.className = "boutique-missed-questions";
      questions.slice(0, 10).forEach((question) => {
        const li = document.createElement("li");
        li.textContent = question.trim();
        questionsList.appendChild(li);
      });
      item.append(questionsLabel, questionsList);
    }

    const foot = document.createElement("div");
    foot.className = "boutique-missed-item-foot";
    const status = document.createElement("span");
    status.className = `boutique-missed-status ${record.calledBack ? "is-called-back" : "is-pending"}`;
    status.textContent = record.calledBack ? "Rappelé" : "À rappeler";

    const callbackButton = document.createElement("button");
    callbackButton.type = "button";
    callbackButton.className = "btn btn-primary boutique-missed-callback";
    callbackButton.textContent = "Rappeler";
    callbackButton.disabled = !record.callId || !record.callerId;
    callbackButton.addEventListener("click", () => this.handleMissedCallCallback(record));
    foot.append(status, callbackButton);
    item.appendChild(foot);
    return item;
  }

  async handleMissedCallCallback(record) {
    if (!record || !record.callId || !record.callerId) return;
    const boutiqueId = this.missedBoutiqueId;
    if (!boutiqueId) return;
    const patchPromise = this.patchMissedCalls(boutiqueId, {
      action: "mark-called-back",
      callId: record.callId,
    }).catch((error) => {
      console.warn("Mise à jour de l'appel rappelé impossible:", error);
    });

    this.closeMissedCallsModal();
    const input = document.getElementById("target-id-input");
    if (input) {
      input.value = record.callerId;
      try {
        input.dispatchEvent(new Event("input", { bubbles: true }));
      } catch (_) {}
    }
    const manager = window.callManager;
    if (manager && typeof manager.makeCall === "function") {
      Promise.resolve(manager.makeCall(false)).catch((error) =>
        console.error("Rappel de l'appel manqué impossible:", error));
    } else if (typeof window.makeCall === "function") {
      Promise.resolve(window.makeCall(false)).catch((error) =>
        console.error("Rappel de l'appel manqué impossible:", error));
    }

    await patchPromise;
    this.missedCalls = this.missedCalls.map((item) =>
      item.callId === record.callId ? { ...item, seen: true, calledBack: true } : item);
    this.loadMissedCallsCount(boutiqueId);
  }

  hasNativeTts() {
    return Boolean(window.TTS && typeof window.TTS.speak === "function");
  }

  async logFrenchTtsVoices() {
    if (this.nativeVoicesLogged || typeof window.TTS.getVoices !== "function") return;
    this.nativeVoicesLogged = true;
    try {
      const voices = await window.TTS.getVoices();
      console.log("Voix françaises TTS:", (voices || []).filter((voice) =>
        String(voice?.locale || voice?.language || voice?.id || "").toLowerCase().includes("fr")
      ));
    } catch (error) {
      console.warn("Liste des voix TTS indisponible:", error);
    }
  }

  async speakLocalTts(text) {
    if (!this.nativeMode || !text) return;
    this.stopRecognition();
    try {
      await window.TTS.speak({
        text,
        locale: "fr-FR",
        rate: 1.0,
        cancel: true,
      });
    } catch (error) {
      console.warn("Lecture TTS native impossible:", error);
    } finally {
      if (!this.noticeEnded && !this.callCancelled) {
        this.startQuestionRecognition();
      }
    }
  }

  stopLocalTts() {
    if (!this.nativeMode || !window.TTS || typeof window.TTS.stop !== "function") return;
    try {
      window.TTS.stop();
    } catch (_) {}
  }

  startNativeInactivityTimer() {
    this.stopNativeInactivityTimer();
    this.nativeInactivityTimer = window.setTimeout(() => {
      this.nativeInactivityTimer = null;
      if (this.isClosingUnavailable || this.noticeEnded || this.aminaAnswered || this.callCancelled) return;
      this.reportMissedCallOnce("inactivity_60s");
      this.triggerUnavailableClosure().catch((error) =>
        console.error("Clôture pour indisponibilité impossible:", error));
    }, 60000);
  }

  stopNativeInactivityTimer() {
    if (this.nativeInactivityTimer !== null) {
      window.clearTimeout(this.nativeInactivityTimer);
      this.nativeInactivityTimer = null;
    }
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
    this.isClosingUnavailable = false;
    this.askedQuestions = [];
    this.nativeMode = this.hasNativeTts();
    this.callId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

    try {
      const boutique = await this.fetchBoutique(normalizedBoutiqueId);
      this.showScreen(boutique);
      this.hangupButton.hidden = false;
      this.currentFaq = this.normalizeBoutiqueFaqList(boutique.faq);
      this.renderFaqChips();
      const fallbackTexts = BOUTIQUE_TTS_FALLBACK[normalizedBoutiqueId]?.textes || {};
      this.nativeTexts = {
        ...fallbackTexts,
        ...(boutique.textes || {}),
      };
      if (this.nativeMode) {
        this.logFrenchTtsVoices();
        this.showInteractive();
        await this.speakLocalTts(this.nativeTexts.salutation);
        this.startNativeInactivityTimer();
        return;
      }
      if (!(window.SpeechRecognition || window.webkitSpeechRecognition)) {
        throw new Error("La reconnaissance vocale fr-FR est absente de ce navigateur.");
      }

      if (!window.callManager || !callManager.myId || !callManager.authToken) {
        throw new Error("Connectez-vous au serveur local avant l'appel boutique.");
      }

      this.openAgentHost();
      this.answerChannel = new BroadcastChannel(`boutique-${this.callId}`);
      this.answerChannel.onmessage = (event) => {
        if (event.data?.callId !== this.callId) return;
        if (event.data.type === "salutation-ended") {
          this.showSpeakButton();
          this.startCallerInactivityTimer();
        } else if (event.data.type === "response-ended") {
          this.startCallerInactivityTimer();
        } else if (event.data.type === "unavailable-ended") {
          if (this.unavailableAckResolver) {
            const resolver = this.unavailableAckResolver;
            this.unavailableAckResolver = null;
            resolver();
          }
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
    if (this.isClosingUnavailable) return;
    if (!this.aminaAnswered) {
      this.reportMissedCallOnce("caller_hangup");
    }
    this.callCancelled = true;
    this.noticeEnded = true;
    this.stopCallerInactivityTimer();
    this.stopRecognition();
    this.updateSpeakButton();
    if (this.nativeMode) {
      this.stopLocalTts();
      this.stopNativeInactivityTimer();
      this.hideControls();
      if (typeof window.hangUp === "function") window.hangUp(true);
      return;
    }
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
    this.stopCallerInactivityTimer();
    this.interactiveZone.hidden = true;
    this.hangupButton.hidden = true;
    this.keypad.hidden = true;
    this.speakButton.hidden = true;
    this.contact.hidden = true;
    this.stopNativeInactivityTimer();
    window.__boutiqueCallActive = false;
    this.button.disabled = false;
    this.hideScreen();
  }

  startNoticePolling() {
    this.stopNoticePolling();
    this.noticePollInterval = window.setInterval(async () => {
      try {
        const response = await fetch(`${this.apiBaseUrl}/api/boutique-notice?callId=${encodeURIComponent(this.callId)}`, {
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
    this.stopCallerInactivityTimer();
    if (this.nativeMode) {
      this.stopLocalTts();
      this.stopNativeInactivityTimer();
      this.stopRecognition();
      this.hideControls();
      return;
    }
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
    if (this.aminaAnswered || this.noticeEnded || this.isClosingUnavailable) return;
    this.disableSpeakButton();
    this.contact.textContent = phrase;
    this.contact.hidden = false;

    const faqItem = this.findFaqMatch(phrase);
    if (faqItem) {
      this.stopRecognition();
      this.updateSpeakButton();
      this.respondWithFaq(faqItem, phrase);
      return;
    }
    this.recordAskedQuestion(phrase);

    const normalized = this.normalizeSearchText(phrase);
    const response = ["ouvert", "horaire", "heure"].some((keyword) => normalized.includes(keyword))
      ? "hours"
      : normalized.includes("adresse") || /\bou\b/.test(normalized)
        ? "address"
        : "fallback";
    if (this.nativeMode) {
      const type = response === "hours"
        ? "horaires"
        : response === "address"
          ? "adresse"
          : "repli";
      this.stopNativeInactivityTimer();
      this.speakLocalTts(this.nativeTexts[type]).finally(() => this.startNativeInactivityTimer());
    } else if (this.answerChannel) {
      this.answerChannel.postMessage({ type: "question-result", response, callId: this.callId });
      this.startCallerInactivityTimer();
    }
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
    const boutiqueId = (params.get("boutiqueId") || "BOUTIQUE-SOLEIL").trim().toUpperCase();
    const userId = localStorage.getItem("myUserID");
    const authToken = localStorage.getItem("app_auth_token");
    const apiBaseUrl = (params.get("server") || this.apiBaseUrl).replace(/\/+$/, "");
    const status = document.getElementById("boutique-agent-status");
    this.agentCallId = callId;
    this.agentBoutiqueId = boutiqueId;
    this.agentUserId = userId;
    this.agentAuthToken = authToken;
    this.apiBaseUrl = apiBaseUrl;
    this.statusEl = status;

    try {
      if (!callId || !userId || !authToken) {
        throw new Error("Connexion locale absente ou identifiant d'appel manquant.");
      }

      this.audioContext = new (window.AudioContext || window.webkitAudioContext)();
      const boutiquePromise = this.fetchBoutique(boutiqueId);
      const tokenResponsePromise = fetch(`${apiBaseUrl}/api/boutique-token`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${authToken}`,
          "X-User-Id": userId,
        },
        body: JSON.stringify({ callId, role: "agent" }),
      });
      const [boutique, tokenResponse] = await Promise.all([
        boutiquePromise,
        tokenResponsePromise,
      ]);
      this.agentAudioFiles = { ...this.agentAudioFiles, ...(boutique.audios || {}) };
      const salutationPromise = this.preloadAudio("salutation");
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
        } else if (event.data.type === "play-unavailable") {
          this.playUnavailable().catch((error) => {
            console.error("Lecture du message d'indisponibilité impossible:", error);
            this.notifyUnavailableEnded();
          });
        } else if (event.data.type === "play-faq" && !this.isAnswered && !this.isFinished) {
          this.startFaqResponse(String(event.data.faqId || "")).catch((error) => {
            console.error("Lecture FAQ impossible:", error);
            this.notifyResponseEnded();
          });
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
          const response = await fetch(`${apiBaseUrl}/api/boutique-notice?callId=${encodeURIComponent(callId)}`, {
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

      await this.playAudio("salutation", () => {
        status.textContent = "En attente de la question.";
        this.agentAnswerChannel.postMessage({ type: "salutation-ended", callId });
        this.startInactivityTimer();
      }, this.responseGeneration, salutationBuffer);
    } catch (error) {
      await this.failAgentCall(error);
    }
  }

  async playAudio(type, onEnded, generation, predecodedBuffer, options = {}) {
    if (!options.force && (this.isAnswered || this.isFinished)) return;

    const audioBuffer = predecodedBuffer || await this.decodeAudio(type, options.faqId);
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
      force: options.force === true,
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
    this.statusEl.textContent = type === "salutation" ? "La voix boutique salue." : "La voix boutique répond.";
  }

  async startFaqResponse(faqId) {
    if (this.isAnswered || this.isFinished || !faqId) return;
    this.stopInactivityTimer();
    await this.stopActivePlayback();

    const generation = ++this.responseGeneration;
    let audioBuffer = null;
    try {
      audioBuffer = await this.decodeAudio("faq", faqId);
    } catch (error) {
      // FAQ sans voix disponible : repli non bloquant.
      console.warn(`FAQ ${faqId} indisponible (repli non bloquant):`, error);
      this.notifyResponseEnded();
      return;
    }
    await this.playAudio("faq", () => this.notifyResponseEnded(), generation, audioBuffer);
  }

  notifyResponseEnded() {
    if (!this.agentAnswerChannel) return;
    try {
      this.agentAnswerChannel.postMessage({ type: "response-ended", callId: this.agentCallId });
    } catch (_) {}
  }

  notifyUnavailableEnded() {
    if (this.unavailableNotified) return;
    this.unavailableNotified = true;
    if (!this.agentAnswerChannel) return;
    try {
      this.agentAnswerChannel.postMessage({ type: "unavailable-ended", callId: this.agentCallId });
    } catch (_) {}
  }

  async playUnavailable() {
    if (this.isFinished) return;
    this.unavailableNotified = false;
    this.isAnswered = true;
    this.stopInactivityTimer();
    this.stopAgentNoticePolling();
    await this.stopActivePlayback();

    const generation = ++this.responseGeneration;
    let audioBuffer = null;
    try {
      audioBuffer = await this.decodeAudio("indisponible");
    } catch (error) {
      // TTS 503 + WAV de repli absent : on ne bloque pas la clôture.
      console.warn("Aucune voix disponible pour le message d'indisponibilité:", error);
      this.notifyUnavailableEnded();
      return;
    }

    if (this.isFinished || !audioBuffer) {
      this.notifyUnavailableEnded();
      return;
    }

    await this.playAudio("indisponible", () => this.notifyUnavailableEnded(), generation, audioBuffer, {
      force: true,
    });
  }

  async startResponse(response) {
    if (this.isAnswered || this.isFinished) return;
    this.stopInactivityTimer();
    await this.stopActivePlayback();

    const generation = ++this.responseGeneration;
    const type = response === "hours"
      ? "horaires"
      : response === "address"
        ? "adresse"
        : response === "salutation"
          ? "salutation"
          : "repli";
    await this.playAudio(type, () => {
      this.notifyResponseEnded();
      this.startInactivityTimer();
    }, generation);
  }

  async preloadAudio(type) {
    return this.decodeAudio(type);
  }

  async decodeAudio(type, faqId) {
    const cacheKey = type === "faq" ? `faq:${faqId}` : type;
    if (this.agentAudioCache.has(cacheKey)) return this.agentAudioCache.get(cacheKey);

    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 5000);
    try {
      const faqQuery = type === "faq" ? `&faqId=${encodeURIComponent(faqId || "")}` : "";
      const response = await fetch(
        `${this.apiBaseUrl}/api/boutique-tts?boutiqueId=${encodeURIComponent(this.agentBoutiqueId)}&type=${encodeURIComponent(type)}${faqQuery}`,
        { signal: controller.signal },
      );
      if (!response.ok) throw new Error(`TTS HTTP ${response.status}`);
      const audioBuffer = await this.audioContext.decodeAudioData(await response.arrayBuffer());
      this.agentAudioCache.set(cacheKey, audioBuffer);
      return audioBuffer;
    } catch (error) {
      console.warn(`TTS boutique indisponible pour ${type}, repli WAV:`, error);
      if (type === "faq") throw error;
      const fallbackFile = this.agentAudioFiles[type] || `audio/boutique-${type}.wav`;
      const response = await fetch(fallbackFile);
      if (!response.ok) throw new Error(`Lecture du fichier audio impossible (HTTP ${response.status})`);
      const audioBuffer = await this.audioContext.decodeAudioData(await response.arrayBuffer());
      this.agentAudioCache.set(cacheKey, audioBuffer);
      return audioBuffer;
    } finally {
      window.clearTimeout(timeout);
    }
  }

  async completePlayback(playback) {
    if (this.activePlayback !== playback) return;
    this.activePlayback = null;
    await this.releasePlayback(playback, true);
    if ((!this.isAnswered || playback.force) && !this.isFinished && typeof playback.onEnded === "function") {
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
    // Filet de sécurité : l'appelant pilote la clôture à 60 s (message
    // play-unavailable) ; l'agent ne coupe qu'après, si l'appelant a disparu.
    this.inactivityTimer = window.setTimeout(async () => {
      this.inactivityTimer = null;
      if (this.isAnswered || this.isFinished) return;
      try {
        await this.updateNoticeEnded();
        await this.finishAgentCall();
      } catch (error) {
        await this.failAgentCall(error);
      }
    }, 75000);
  }

  stopInactivityTimer() {
    if (this.inactivityTimer !== null) {
      window.clearTimeout(this.inactivityTimer);
      this.inactivityTimer = null;
    }
  }

  async updateNoticeEnded() {
    const response = await fetch(`${this.apiBaseUrl}/api/boutique-notice`, {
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
      await fetch(`${this.apiBaseUrl}/api/boutique-notice`, {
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
