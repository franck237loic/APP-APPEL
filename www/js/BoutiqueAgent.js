(async function () {
  "use strict";

  const status = document.getElementById("boutique-agent-status");
  const callId = new URLSearchParams(window.location.search).get("callId");
  const boutiqueId = (new URLSearchParams(window.location.search).get("boutiqueId") || "BOUTIQUE-SOLEIL")
    .trim()
    .toUpperCase();
  const userId = localStorage.getItem("myUserID");
  const authToken = localStorage.getItem("app_auth_token");
  const apiBaseUrl =
    (typeof CallManager !== "undefined" && CallManager.HTTP_SERVER_URL) ||
    "https://app-appel.onrender.com";
  let livekit = null;
  let room = null;
  let audioContext = null;
  let answerChannel = null;
  let noticePoll = null;
  let activePlayback = null;
  let inactivityTimer = null;
  let responseGeneration = 0;
  let isAnswered = false;
  let isFinished = false;
  const defaultAudioFiles = {
    salutation: "audio/boutique-salutation.wav",
    horaires: "audio/boutique-horaires.wav",
    adresse: "audio/boutique-adresse.wav",
    repli: "audio/boutique-repli.wav",
  };
  let audioFiles = { ...defaultAudioFiles };
  const audioBufferCache = new Map();

  try {
    if (!callId || !userId || !authToken) {
      throw new Error("Connexion locale absente ou identifiant d'appel manquant.");
    }

    audioContext = new (window.AudioContext || window.webkitAudioContext)();
    const boutiquePromise = fetchBoutique(boutiqueId);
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
    audioFiles = { ...defaultAudioFiles, ...(boutique.audios || {}) };
    const salutationPromise = preloadAudio("salutation");
    if (!tokenResponse.ok) {
      const error = await tokenResponse.json().catch(() => ({}));
      throw new Error(error.error || `HTTP ${tokenResponse.status}`);
    }

    const tokenData = await tokenResponse.json();
    livekit = new window.LiveKitManager();
    const [joinedRoom, salutationBuffer] = await Promise.all([
      livekit.join({
        url: tokenData.url,
        token: tokenData.token,
        video: false,
        audio: false,
      }),
      salutationPromise,
    ]);
    room = joinedRoom;

    answerChannel = new BroadcastChannel(`boutique-${callId}`);
    answerChannel.onmessage = (event) => {
      if (event.data?.callId !== callId) return;
      if (event.data.type === "answer") {
        isAnswered = true;
        stopInactivityTimer();
        stopNoticePolling();
        stopActivePlayback().catch((error) => console.error("Arrêt de la voix impossible:", error));
        status.textContent = "Amina décroche…";
      } else if (event.data.type === "hangup") {
        finishCall().catch(failCall);
      } else if (
        event.data.type === "question-result" &&
        !isAnswered &&
        !isFinished &&
        ["hours", "address", "fallback", "salutation"].includes(event.data.response)
      ) {
        startResponse(event.data.response).catch(failCall);
      }
    };

    noticePoll = window.setInterval(async () => {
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
          isAnswered = true;
          stopInactivityTimer();
          stopNoticePolling();
          await stopActivePlayback();
          status.textContent = noticeStatus === "answered" ? "Amina est en ligne" : "Amina décroche…";
        } else if (noticeStatus === "ended") {
          await finishCall();
        }
      } catch (error) {
        console.error("Lecture de l’avis boutique impossible:", error);
      }
    }, 1000);

    await playAudio("salutation", () => {
      status.textContent = "En attente de la question.";
      answerChannel.postMessage({ type: "salutation-ended", callId });
      startInactivityTimer();
    }, responseGeneration, salutationBuffer);
  } catch (error) {
    await failCall(error);
  }

  async function playAudio(type, onEnded, generation, predecodedBuffer) {
    if (isAnswered || isFinished) return;

    const audioBuffer = predecodedBuffer || await decodeAudio(type);
    if (isAnswered || isFinished || (generation !== undefined && generation !== responseGeneration)) return;

    const source = audioContext.createBufferSource();
    const destination = audioContext.createMediaStreamDestination();
    source.buffer = audioBuffer;
    source.connect(destination);

    const playback = {
      source,
      destination,
      track: destination.stream.getAudioTracks()[0],
      onEnded,
    };
    activePlayback = playback;

    const { Track } = window.LivekitClient || window.LiveKit;
    await room.localParticipant.publishTrack(playback.track, {
      name: "boutique-soleil",
      source: Track.Source.Microphone,
    });
    if (activePlayback !== playback || isAnswered || isFinished) {
      await stopPlayback(playback);
      return;
    }

    source.onended = () => {
      completePlayback(playback).catch((error) => console.error("Fin de la phrase audio impossible:", error));
    };
    source.start(0);
    status.textContent = type === "salutation" ? "La voix boutique salue." : "La voix boutique répond.";
  }

  async function startResponse(response) {
    if (isAnswered || isFinished) return;
    stopInactivityTimer();
    await stopActivePlayback();

    const generation = ++responseGeneration;
    const type = response === "hours"
      ? "horaires"
      : response === "address"
        ? "adresse"
        : response === "salutation"
          ? "salutation"
          : "repli";
    await playAudio(type, startInactivityTimer, generation);
  }

  async function fetchBoutique(id) {
    try {
      const response = await fetch(`${apiBaseUrl}/api/boutiques`, { cache: "no-store" });
      if (!response.ok) throw new Error(`Catalogue boutiques impossible (HTTP ${response.status})`);
      const catalog = await response.json();
      const boutiques = Array.isArray(catalog) ? catalog : Object.values(catalog);
      return boutiques.find((boutique) =>
        String(boutique?.id || "").trim().toUpperCase() === id
      ) || {};
    } catch (error) {
      console.warn("Chargement de la fiche boutique impossible:", error);
      return {};
    }
  }

  async function preloadAudio(type) {
    return decodeAudio(type);
  }

  async function decodeAudio(type) {
    if (audioBufferCache.has(type)) return audioBufferCache.get(type);

    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 5000);
    try {
      const response = await fetch(
        `${apiBaseUrl}/api/boutique-tts?boutiqueId=${encodeURIComponent(boutiqueId)}&type=${encodeURIComponent(type)}`,
        { signal: controller.signal },
      );
      if (!response.ok) throw new Error(`TTS HTTP ${response.status}`);
      const audioBuffer = await audioContext.decodeAudioData(await response.arrayBuffer());
      audioBufferCache.set(type, audioBuffer);
      return audioBuffer;
    } catch (error) {
      console.warn(`TTS boutique indisponible pour ${type}, repli WAV:`, error);
      const fallbackFile = audioFiles[type] || `audio/boutique-${type}.wav`;
      const response = await fetch(fallbackFile);
      if (!response.ok) throw new Error(`Lecture du fichier audio impossible (HTTP ${response.status})`);
      const audioBuffer = await audioContext.decodeAudioData(await response.arrayBuffer());
      audioBufferCache.set(type, audioBuffer);
      return audioBuffer;
    } finally {
      window.clearTimeout(timeout);
    }
  }

  async function completePlayback(playback) {
    if (activePlayback !== playback) return;
    activePlayback = null;
    await releasePlayback(playback, true);
    if (!isAnswered && !isFinished && typeof playback.onEnded === "function") {
      await playback.onEnded();
    }
  }

  async function stopActivePlayback() {
    const playback = activePlayback;
    if (!playback) return;
    activePlayback = null;
    await stopPlayback(playback);
  }

  async function stopPlayback(playback) {
    if (playback.source && audioContext && audioContext.state !== "closed") {
      try {
        playback.source.stop();
      } catch (error) {
        if (error.name !== "InvalidStateError") throw error;
      }
    }
    await releasePlayback(playback, true);
  }

  async function releasePlayback(playback, unpublish) {
    if (unpublish && room && playback.track) {
      await room.localParticipant.unpublishTrack(playback.track);
    }
    playback.destination.stream.getTracks().forEach((track) => track.stop());
  }

  function startInactivityTimer() {
    stopInactivityTimer();
    inactivityTimer = window.setTimeout(async () => {
      inactivityTimer = null;
      if (isAnswered || isFinished) return;
      try {
        await updateNoticeEnded();
        await finishCall();
      } catch (error) {
        await failCall(error);
      }
    }, 60000);
  }

  function stopInactivityTimer() {
    if (inactivityTimer !== null) {
      window.clearTimeout(inactivityTimer);
      inactivityTimer = null;
    }
  }

  async function updateNoticeEnded() {
    const response = await fetch(`${apiBaseUrl}/api/boutique-notice`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${authToken}`,
        "X-User-Id": userId,
      },
      body: JSON.stringify({ callId, status: "ended", boutiqueId }),
    });
    if (!response.ok) throw new Error(`Fin de l’avis boutique refusée (HTTP ${response.status})`);
  }

  async function finishCall() {
    if (isFinished) return;
    isFinished = true;
    stopInactivityTimer();
    stopNoticePolling();
    if (answerChannel) {
      answerChannel.close();
      answerChannel = null;
    }
    await stopActivePlayback();
    if (livekit) await livekit.leave();
    livekit = null;
    if (audioContext && audioContext.state !== "closed") await audioContext.close();
    status.textContent = "Appel terminé";
  }

  async function failCall(error) {
    console.error("Voix boutique impossible:", error);
    status.textContent = error.message;
    stopInactivityTimer();
    if (callId && userId && authToken) {
      await fetch(`${apiBaseUrl}/api/boutique-notice`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${authToken}`,
          "X-User-Id": userId,
        },
        body: JSON.stringify({ callId, status: "ended", boutiqueId }),
      }).catch((updateError) => console.error(updateError));
    }
    stopNoticePolling();
    if (answerChannel) answerChannel.close();
    await stopActivePlayback().catch((stopError) => console.error(stopError));
    if (livekit) await livekit.leave().catch((leaveError) => console.error(leaveError));
    if (audioContext && audioContext.state !== "closed") {
      await audioContext.close().catch((closeError) => console.error(closeError));
    }
  }

  function stopNoticePolling() {
    if (noticePoll !== null) {
      window.clearInterval(noticePoll);
      noticePoll = null;
    }
  }
})();
