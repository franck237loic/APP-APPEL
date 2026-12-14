(function () {
  "use strict";

  const button = document.getElementById("btn-call");
  const contact = document.getElementById("boutique-contact");
  const remoteAudio = document.getElementById("remoteAudio");
  const callScreen = document.getElementById("boutique-call-screen");
  const screenName = document.getElementById("boutique-screen-name");
  const screenBadge = document.getElementById("boutique-screen-badge");
  const callTimer = document.getElementById("boutique-call-timer");
  const interactiveZone = document.getElementById("boutique-interactive-zone");
  const hangupButton = document.getElementById("btn-boutique-hangup");
  const keypad = document.getElementById("boutique-keypad");
  const speakButton = document.getElementById("btn-boutique-speak");
  const apiBaseUrl =
    (typeof CallManager !== "undefined" && CallManager.HTTP_SERVER_URL) ||
    "https://app-appel.onrender.com";
  let livekit = null;
  let agentWindow = null;
  let agentFrame = null;
  let callId = null;
  let noticeStarted = false;
  let noticeEnded = false;
  let answerChannel = null;
  let recognition = null;
  let aminaAnswered = false;
  let currentBoutiqueId = "BOUTIQUE-SOLEIL";
  let timerInterval = null;
  let callSeconds = 0;
  let screenHideTimer = null;
  let callCancelled = false;
  let noticePollInterval = null;
  let nativeMode = false;
  let nativeTexts = null;
  let nativeInactivityTimer = null;
  let nativeVoicesLogged = false;

  const hasNativeTts = () =>
    typeof window !== "undefined" &&
    Boolean(window.TTS && typeof window.TTS.speak === "function");

  const fallbackNativeBoutiques = {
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

  async function updateNotice(state, keepalive) {
    const response = await fetch(`${apiBaseUrl}/api/boutique-notice`, {
      method: "POST",
      keepalive: !!keepalive,
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${callManager.authToken}`,
        "X-User-Id": callManager.myId,
      },
      body: JSON.stringify({
        callId,
        status: state,
        boutiqueId: currentBoutiqueId,
      }),
    });
    if (!response.ok) throw new Error(`Impossible de mettre à jour l’avis boutique (HTTP ${response.status})`);
  }

  async function fetchBoutique(boutiqueId) {
    try {
      const response = await fetch(`${apiBaseUrl}/api/boutiques`, { cache: "no-store" });
      if (!response.ok) throw new Error(`Catalogue boutiques impossible (HTTP ${response.status})`);
      const catalog = await response.json();
      const boutiques = Array.isArray(catalog) ? catalog : Object.values(catalog);
      return boutiques.find((boutique) =>
        String(boutique?.id || "").trim().toUpperCase() === boutiqueId
      ) || window.BOUTIQUES?.soleil || {};
    } catch (error) {
      console.warn("Chargement de la fiche boutique impossible:", error);
      return fallbackNativeBoutiques[boutiqueId] || fallbackNativeBoutiques["BOUTIQUE-SOLEIL"];
    }
  }

  async function logFrenchTtsVoices() {
      if (nativeVoicesLogged || typeof window.TTS.getVoices !== "function") return;
      nativeVoicesLogged = true;
      try {
        const voices = await window.TTS.getVoices();
        console.log("Voix françaises TTS:", (voices || []).filter((voice) =>
          String(voice?.locale || voice?.language || voice?.id || "").toLowerCase().includes("fr")
        ));
      } catch (error) {
        console.warn("Liste des voix TTS indisponible:", error);
      }
    }

  async function speakLocalTts(text) {
      if (!nativeMode || !text) return;
      stopRecognition();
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
        if (!noticeEnded && !callCancelled) {
          startQuestionRecognition();
        }
      }
    }

  function stopLocalTts() {
      if (!nativeMode || !window.TTS || typeof window.TTS.stop !== "function") return;
      try {
        window.TTS.stop();
      } catch (_) {}
    }

  function startNativeInactivityTimer() {
      stopNativeInactivityTimer();
      nativeInactivityTimer = window.setTimeout(() => {
        nativeInactivityTimer = null;
        stopLocalTts();
        stopRecognition();
        stopCallTimer();
        hideBoutiqueControls();
      }, 60000);
    }

  function stopNativeInactivityTimer() {
      if (nativeInactivityTimer !== null) {
        window.clearTimeout(nativeInactivityTimer);
        nativeInactivityTimer = null;
    }
  }

  async function finishCall() {
    if (!livekit) {
      hideBoutiqueControls();
      return;
    }
    noticeEnded = true;
    stopRecognition();
    disableSpeakButton();
    if (answerChannel) {
      answerChannel.close();
      answerChannel = null;
    }
    contact.textContent = "Appel terminé";
    contact.hidden = false;
    const activeLiveKit = livekit;
    livekit = null;
    hideBoutiqueControls();
    button.disabled = false;
    await activeLiveKit.leave();
  }

  window.addEventListener("pagehide", () => {
    if (noticeStarted && !noticeEnded) {
      noticeEnded = true;
      updateNotice("ended", true).catch((error) => console.error(error));
    }
    stopRecognition();
    stopBoutiqueNoticePolling();
    if (answerChannel) answerChannel.close();
    closeAgentHost();
  });

  async function startBoutiqueCall(boutiqueId) {
    const normalizedBoutiqueId = String(boutiqueId || "BOUTIQUE-SOLEIL").trim().toUpperCase();
    currentBoutiqueId = normalizedBoutiqueId;
    if (button.disabled) return;
    window.__boutiqueCallActive = true;
    button.disabled = true;
    noticeStarted = false;
    noticeEnded = false;
    aminaAnswered = false;
    callCancelled = false;
    nativeMode = hasNativeTts();

    try {
      const boutique = await fetchBoutique(normalizedBoutiqueId);
      showBoutiqueScreen(boutique);
      hangupButton.hidden = false;
      const fallbackTexts = fallbackNativeBoutiques[normalizedBoutiqueId]?.textes || {};
      nativeTexts = {
        ...fallbackTexts,
        ...(boutique.textes || {}),
      };
      if (nativeMode) {
        logFrenchTtsVoices();
        showBoutiqueInteractive();
        await speakLocalTts(nativeTexts.salutation);
        startNativeInactivityTimer();
        return;
      }
      if (!(window.SpeechRecognition || window.webkitSpeechRecognition)) {
        throw new Error("La reconnaissance vocale fr-FR est absente de ce navigateur.");
      }

      if (!window.callManager || !callManager.myId || !callManager.authToken) {
        throw new Error("Connectez-vous au serveur local avant l'appel boutique.");
      }

      callId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
      openAgentHost();
      answerChannel = new BroadcastChannel(`boutique-${callId}`);
      answerChannel.onmessage = (event) => {
        if (event.data?.callId !== callId) return;
        if (event.data.type === "salutation-ended") {
          showSpeakButton();
        } else if (event.data.type === "answer") {
          transitionToAminaOneToOne().catch((error) => console.error("Bascule vers Amina impossible:", error));
        }
      };

      const response = await fetch(`${apiBaseUrl}/api/boutique-token`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${callManager.authToken}`,
          "X-User-Id": callManager.myId,
        },
        body: JSON.stringify({ callId, role: "caller" }),
      });
      if (!response.ok) {
        const error = await response.json().catch(() => ({}));
        throw new Error(error.error || `HTTP ${response.status}`);
      }

      const tokenData = await response.json();
      if (callCancelled) return;
      await updateNotice("listening");
      if (callCancelled) return;
      noticeStarted = true;
      startBoutiqueNoticePolling();
      livekit = new window.LiveKitManager({
        onTrackSubscribed: ({ track }) => {
          if (track.kind === "audio") {
            startCallTimer();
            track.attach(remoteAudio);
            remoteAudio.muted = false;
            remoteAudio.volume = 1;
            remoteAudio.play().catch((error) => console.error("Lecture de la piste distante bloquée:", error));
          }
        },
        onParticipantJoined: ({ identity }) => {
          if (identity === `Amina-${callId}`) {
            transitionToAminaOneToOne().catch((error) => console.error("Bascule vers Amina impossible:", error));
          }
        },
        onParticipantLeft: ({ identity }) => {
          if (identity === `boutique-soleil-${callId}` || identity === `Amina-${callId}`) {
            finishCall().catch((error) => console.error("Fin de l'appel boutique impossible:", error));
          }
        },
        onError: (error) => console.error("Erreur LiveKit boutique:", error),
        onConnectionStateChanged: (state) => {
          if (state === "disconnected" && noticeStarted && !noticeEnded) {
            noticeEnded = true;
            updateNotice("ended").catch((error) => console.error(error));
            finishCall().catch((error) => console.error("Fin de l'appel boutique impossible:", error));
          }
        },
      });
      const activeLiveKit = livekit;
      const joinPromise = activeLiveKit.join({
        url: tokenData.url,
        token: tokenData.token,
        video: false,
        audio: false,
      });
      const agentUrl = `boutique-agent.html?callId=${encodeURIComponent(callId)}&boutiqueId=${encodeURIComponent(normalizedBoutiqueId)}`;
      if (agentFrame) {
        agentFrame.src = agentUrl;
      } else {
        agentWindow.location.href = agentUrl;
      }
      await joinPromise;
      if (callCancelled) {
        await activeLiveKit.leave().catch((error) => console.error("Déconnexion LiveKit annulée impossible:", error));
        livekit = null;
        return;
      }

      contact.textContent = `Personne à contacter : ${boutique.agentHumain} — ${boutique.roleAgent}`;
      contact.hidden = false;
    } catch (error) {
      console.error("Appel boutique impossible:", error);
      contact.textContent = error.message;
      contact.hidden = false;
      if (noticeStarted && !noticeEnded) {
        noticeEnded = true;
        await updateNotice("ended").catch((updateError) => console.error(updateError));
      }
      stopRecognition();
      if (answerChannel) {
        answerChannel.close();
        answerChannel = null;
      }
      if (livekit) await livekit.leave().catch((leaveError) => console.error(leaveError));
      closeAgentHost();
      hideBoutiqueControls();
      button.disabled = false;
    }
  }

  window.startBoutiqueCall = startBoutiqueCall;

  hangupButton.addEventListener("click", hangupBoutique);
  speakButton.addEventListener("click", startQuestionRecognition);

  keypad.addEventListener("click", (event) => {
    const target = event.target.closest("button[data-response]");
    if (!target || noticeEnded || aminaAnswered) return;
    if (nativeMode) {
      const type = target.dataset.response === "hours"
        ? "horaires"
        : target.dataset.response === "address"
          ? "adresse"
          : target.dataset.response === "salutation"
            ? "salutation"
            : "repli";
      contact.textContent = target.dataset.label;
      contact.hidden = false;
      stopNativeInactivityTimer();
      speakLocalTts(nativeTexts[type]).finally(startNativeInactivityTimer);
      return;
    }
    if (!answerChannel) return;
    stopRecognition();
    updateSpeakButton();
    contact.textContent = target.dataset.label;
    contact.hidden = false;
    answerChannel.postMessage({
      type: "question-result",
      response: target.dataset.response,
      callId,
    });
  });

  async function hangupBoutique() {
    callCancelled = true;
    noticeEnded = true;
    stopRecognition();
    updateSpeakButton();
    if (nativeMode) {
      stopLocalTts();
      stopNativeInactivityTimer();
      hideBoutiqueControls();
      if (typeof window.hangUp === "function") window.hangUp(true);
      return;
    }
    if (answerChannel) {
      answerChannel.postMessage({ type: "hangup", callId });
      answerChannel.close();
      answerChannel = null;
    }
    closeAgentHost();

    const activeLiveKit = livekit;
    livekit = null;
    if (activeLiveKit) {
      await activeLiveKit.toggleMute(true).catch((error) => console.error("Coupe du micro appelant impossible:", error));
      await activeLiveKit.leave().catch((error) => console.error("Déconnexion LiveKit appelant impossible:", error));
    }

    await updateNotice("ended", true).catch((error) => console.error("Fin de l'avis boutique impossible:", error));
    hideBoutiqueControls();
    if (typeof window.hangUp === "function") window.hangUp(true);
    button.disabled = false;
    contact.textContent = "Appel terminé";
    contact.hidden = false;
  }

  function hideBoutiqueControls() {
    stopCallTimer();
    stopBoutiqueNoticePolling();
    interactiveZone.hidden = true;
    hangupButton.hidden = true;
    keypad.hidden = true;
    speakButton.hidden = true;
    contact.hidden = true;
    stopNativeInactivityTimer();
    window.__boutiqueCallActive = false;
    button.disabled = false;
    hideBoutiqueScreen();
  }

  function startBoutiqueNoticePolling() {
    stopBoutiqueNoticePolling();
    noticePollInterval = window.setInterval(async () => {
      try {
        const response = await fetch(`${apiBaseUrl}/api/boutique-notice?callId=${encodeURIComponent(callId)}`, {
          cache: "no-store",
        });
        if (!response.ok) return;
        const data = await response.json();
        const notice = data.notice;
        if (notice?.callId !== callId) return;
        if (notice.status === "answered" || notice.state === "answered") {
          await transitionToAminaOneToOne();
        } else if (notice.status === "ended" || notice.state === "ended") {
          await finishCall();
        }
      } catch (error) {
        console.error("Lecture de l'avis boutique impossible:", error);
      }
    }, 300);
  }

  function stopBoutiqueNoticePolling() {
    if (noticePollInterval !== null) {
      window.clearInterval(noticePollInterval);
      noticePollInterval = null;
    }
  }

  async function transitionToAminaOneToOne() {
    await stopBoutiqueForHumanTakeover();
  }

  async function stopBoutiqueForHumanTakeover() {
    if (noticeEnded) return;
    noticeEnded = true;
    callCancelled = true;
    if (nativeMode) {
      stopLocalTts();
      stopNativeInactivityTimer();
      stopRecognition();
      hideBoutiqueControls();
      return;
    }
    stopRecognition();
    stopBoutiqueNoticePolling();
    if (answerChannel) {
      answerChannel.postMessage({ type: "answer", callId });
      answerChannel.close();
      answerChannel = null;
    }
    closeAgentHost();

    const activeLiveKit = livekit;
    livekit = null;
    if (activeLiveKit) {
      await activeLiveKit.leave().catch((error) => console.error("Déconnexion LiveKit boutique impossible:", error));
    }

    await updateNotice("answered", true).catch((error) => console.error("Mise à jour de l'avis boutique impossible:", error));
    hideBoutiqueControls();
  }

  window.stopBoutiqueForHumanTakeover = stopBoutiqueForHumanTakeover;

  function showBoutiqueScreen(boutique) {
    if (screenHideTimer) {
      window.clearTimeout(screenHideTimer);
      screenHideTimer = null;
    }
    screenName.textContent = boutique.nom || "Boutique Soleil";
    screenBadge.textContent = "Assistante vocale";
    contact.textContent = "Connexion à la boutique...";
    contact.hidden = false;
    interactiveZone.hidden = true;
    keypad.hidden = true;
    speakButton.hidden = true;
    callScreen.hidden = false;
    callScreen.setAttribute("aria-hidden", "false");
    window.requestAnimationFrame(() => callScreen.classList.add("is-visible"));
    callTimer.textContent = "Connexion...";
    callTimer.dateTime = "PT0S";
  }

  function hideBoutiqueScreen() {
    callScreen.classList.remove("is-visible");
    callScreen.setAttribute("aria-hidden", "true");
    if (screenHideTimer) window.clearTimeout(screenHideTimer);
    screenHideTimer = window.setTimeout(() => {
      callScreen.hidden = true;
      screenHideTimer = null;
    }, 180);
  }

  function startCallTimer() {
    if (timerInterval !== null) return;
    stopCallTimer();
    callSeconds = 0;
    updateCallTimer();
    timerInterval = window.setInterval(() => {
      callSeconds += 1;
      updateCallTimer();
    }, 1000);
  }

  function stopCallTimer() {
    if (timerInterval !== null) {
      window.clearInterval(timerInterval);
      timerInterval = null;
    }
  }

  function updateCallTimer() {
    const minutes = String(Math.floor(callSeconds / 60)).padStart(2, "0");
    const seconds = String(callSeconds % 60).padStart(2, "0");
    callTimer.textContent = `${minutes}:${seconds}`;
    callTimer.dateTime = `PT${minutes}M${seconds}S`;
  }

  function showBoutiqueInteractive() {
    interactiveZone.hidden = false;
    keypad.hidden = false;
    speakButton.hidden = false;
    updateSpeakButton();
  }

  function showAminaOnline() {
    aminaAnswered = true;
    stopRecognition();
    disableSpeakButton();
    interactiveZone.hidden = true;
    keypad.hidden = true;
    speakButton.hidden = true;
    screenBadge.textContent = "Amina est en ligne";
    startCallTimer();
    contact.textContent = "Amina est en ligne";
    contact.hidden = false;
  }

  function openAgentHost() {
    if (window.cordova) {
      agentFrame = document.createElement("iframe");
      agentFrame.title = "Voix de la boutique";
      agentFrame.tabIndex = -1;
      agentFrame.setAttribute("aria-hidden", "true");
      agentFrame.setAttribute("allow", "autoplay; microphone");
      agentFrame.style.position = "fixed";
      agentFrame.style.width = "1px";
      agentFrame.style.height = "1px";
      agentFrame.style.left = "-10000px";
      agentFrame.style.border = "0";
      document.body.appendChild(agentFrame);
      return;
    }

    agentWindow = window.open("about:blank", "boutique-agent-test", "popup,width=420,height=240");
    if (!agentWindow) {
      throw new Error("La fenêtre de la voix boutique a été bloquée par le navigateur.");
    }
  }

  function closeAgentHost() {
    if (agentFrame) {
      agentFrame.remove();
      agentFrame = null;
    }
    if (agentWindow && !agentWindow.closed) agentWindow.close();
    agentWindow = null;
  }

  function startQuestionRecognition() {
    if (noticeEnded || aminaAnswered || recognition) return;
    disableSpeakButton();
    startRecognitionAttempt();
  }

  function startRecognitionAttempt() {
    if (noticeEnded || aminaAnswered) return;
    const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!Recognition) {
      contact.textContent = "La reconnaissance vocale fr-FR est absente de ce navigateur.";
      contact.hidden = false;
      updateSpeakButton();
      return;
    }

    let transcript = "";
    let errorCode = "";
    let activeRecognition;
    try {
      activeRecognition = new Recognition();
    } catch (error) {
      showNoTranscript(error.name);
      updateSpeakButton();
      return;
    }
    recognition = activeRecognition;
    activeRecognition.lang = "fr-FR";
    activeRecognition.continuous = false;
    activeRecognition.interimResults = false;
    activeRecognition.maxAlternatives = 1;
    activeRecognition.onresult = (event) => {
      transcript = (event.results?.[0]?.[0]?.transcript || "").trim();
      if (!transcript) {
        showNoTranscript();
        return;
      }
      sendResponse(transcript);
    };
    activeRecognition.onerror = (event) => {
      errorCode = event.error || "";
      console.error("Erreur de reconnaissance vocale:", errorCode);
      showNoTranscript(errorCode);
    };
    activeRecognition.onend = () => {
      if (recognition !== activeRecognition) return;
      recognition = null;
      if (!transcript && !noticeEnded && !aminaAnswered) {
        showNoTranscript(errorCode);
      }
      updateSpeakButton();
    };

    try {
      activeRecognition.start();
    } catch (error) {
      recognition = null;
      console.error("Démarrage de la reconnaissance vocale impossible:", error);
      showNoTranscript(error.name || error.message);
      updateSpeakButton();
    }
  }

  function showSpeakButton() {
    showBoutiqueInteractive();
  }

  function showNoTranscript(errorCode) {
    contact.textContent = errorCode ? `Rien entendu (${errorCode})` : "Rien entendu";
    contact.hidden = false;
  }

  function updateSpeakButton() {
    if (speakButton) {
      speakButton.disabled =
        !!recognition || noticeEnded || aminaAnswered;
    }
  }

  function disableSpeakButton() {
    if (speakButton) speakButton.disabled = true;
  }

  function sendResponse(transcript) {
    const phrase = transcript.trim();
    if (!phrase) {
      showNoTranscript();
      return;
    }
    if (aminaAnswered || noticeEnded) return;
    disableSpeakButton();
    contact.textContent = phrase;
    contact.hidden = false;

    const normalized = phrase
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "");
    const response = ["ouvert", "horaire", "heure"].some((keyword) => normalized.includes(keyword))
      ? "hours"
      : normalized.includes("adresse") || /\bou\b/.test(normalized)
        ? "address"
        : "fallback";
    if (nativeMode) {
      const type = response === "hours"
        ? "horaires"
        : response === "address"
          ? "adresse"
          : "repli";
      stopNativeInactivityTimer();
      speakLocalTts(nativeTexts[type]).finally(startNativeInactivityTimer);
    } else if (answerChannel) {
      answerChannel.postMessage({ type: "question-result", response, callId });
    }
    stopRecognition();
    updateSpeakButton();
  }

  function stopRecognition() {
    if (!recognition) return;
    const activeRecognition = recognition;
    recognition = null;
    activeRecognition.onend = null;
    activeRecognition.onerror = null;
    try {
      activeRecognition.abort();
    } catch (error) {
      if (error.name !== "InvalidStateError") console.error("Arrêt de la reconnaissance vocale impossible:", error);
    }
  }
})();
