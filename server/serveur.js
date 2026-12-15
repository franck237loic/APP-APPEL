// Chargeur .env minimal (sans d\u00E9pendance) : lit ../.env si pr\u00E9sent.
// Sur Render, utiliser les variables d'environnement du dashboard (prioritaires).
try {
  const fsEnv = require("fs");
  const pathEnv = require("path");
  const envPath = pathEnv.join(__dirname, "..", ".env");
  if (fsEnv.existsSync(envPath)) {
    for (const line of fsEnv.readFileSync(envPath, "utf8").split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
      if (m && process.env[m[1]] === undefined) {
        process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
      }
    }
  }
} catch (e) { /* .env optionnel */ }

const express = require("express");
const http = require("http");
const crypto = require("crypto");
const { WebSocketServer, WebSocket } = require("ws");

// IMPORTANT — Render : garder l'instance toujours active (plan payant ou
// ping externe de GET /health toutes les 5 min), sinon le démarrage à froid
// prend 30-60 s et les appels ratent leur fenêtre de signalisation.

// Imports Firebase Admin v10+ / v11+
const { initializeApp, cert } = require("firebase-admin/app");
const { getMessaging } = require("firebase-admin/messaging");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");

const MAX_TIMEOUT_MS = 2147483647;
function safeSetTimeout(fn, delay) {
  if (delay > MAX_TIMEOUT_MS) return setTimeout(() => safeSetTimeout(fn, delay - MAX_TIMEOUT_MS), MAX_TIMEOUT_MS);
  return setTimeout(fn, Math.max(0, delay));
}
// Configuration TURN — variables d'environnement UNIQUEMENT (aucun
// identifiant en dur). Schéma coturn "use-auth-secret" : si TURN_SECRET est
// défini, on génère des identifiants ÉPHÉMÈRES par session (username =
// expiration UNIX, credential = HMAC-SHA1(secret, username) en base64),
// à configurer côté coturn avec `use-auth-secret` + `static-auth-secret`.
// Sans TURN_SECRET, seuls les STUN sont renvoyés.
const nodeCrypto = require("crypto");
const TURN_SECRET = process.env.TURN_SECRET || "";
const TURN_URLS = [
  process.env.TURN_URL,
  process.env.TURN_URL_UDP,
  process.env.TURN_URL_TCP,
].filter(Boolean);
// PAS de iceTransportPolicy "relay" ici : ce n'est pas utilisé par le
// client (il fait du best-effort direct puis TURN en dernier recours).

function iceServersPourSession(dureeMs = 3600 * 1000) {
  const serveurs = [{ urls: "stun:stun.relay.metered.ca:80" }];
  if (!TURN_URLS.length || !TURN_SECRET) return serveurs;
  const expiration = Math.floor(Date.now() / 1000) + Math.floor(dureeMs / 1000);
  const username = String(expiration);
  const credential = nodeCrypto
    .createHmac("sha1", TURN_SECRET)
    .update(username)
    .digest("base64");
  for (const urls of TURN_URLS) {
    serveurs.push({ urls, username, credential });
  }
  return serveurs;
}

// Initialisation de Firebase
// Essayer de lire depuis une variable d'environnement (Render) ou depuis un fichier local
let serviceAccount;
if (process.env.FIREBASE_SERVICE_ACCOUNT) {
  // Pour Render : la cl\u00E9 est stock\u00E9e dans une variable d'environnement
  serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
} else {
  // Pour le d\u00E9veloppement local : lire depuis un fichier
  try {
    serviceAccount = require("../serviceAccountKey.json");
  } catch (error) {
    console.error("\u274C Erreur : Impossible de charger la cl\u00E9 Firebase. Veuillez d\u00E9finir la variable d'environnement FIREBASE_SERVICE_ACCOUNT ou placer un fichier serviceAccountKey.json");
    process.exit(1);
  }
}

initializeApp({
  credential: cert(serviceAccount),
});

// Initialisation de Firestore pour la persistance des r\u00E9unions
const db = getFirestore();

const app = express();

// Nettoie les sch\u00E9mas PATCH/POST REST (qui \u00E9taient cass\u00E9s : req.body undefined \u2192 500)
app.use(express.json({ limit: "2mb" }));

// Sonde de veille : r\u00E9pond 200 IMM\u00C9DIATEMENT, sans Firebase ni Firestore.
// \u00C0 pinger toutes les 5 min pour emp\u00EAcher Render de s'endormir.
app.get("/health", (req, res) => {
  res.status(200).json({ status: "ok", uptime: process.uptime() });
});

// Middleware CORS permissif pour wake-up Render + tests
app.use((req, res, next) => {
  res.header("Access-Control-Allow-Origin", "*");
  res.header("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
  res.header("Access-Control-Allow-Headers", "Content-Type, Authorization, X-User-Id");
  if (req.method === "OPTIONS") {
    return res.sendStatus(200);
  }
  next();
});

const server = http.createServer(app);
const wss = new WebSocketServer({ server });

// Carte globale persistante (RAM) pour conserver les utilisateurs et leurs tokens FCM
const users = new Map();
// Noms d'affichage (userId -> nom), aliment\u00E9s \u00E0 l'enregistrement
const userDisplayNames = new Map();
function getUserDisplayName(userId) {
  const n = userDisplayNames.get(userId);
  return n && n !== userId ? n : null;
}

// Carte des tokens d'authentification utilisateur (userId \u2192 {token, createdAt})
// Permet d'emp\u00EAcher l'usurpation d'identit\u00E9
const userAuthTokens = new Map();

// Dur\u00E9e de validit\u00E9 des tokens (24 heures)
const TOKEN_VALIDITY_MS = 24 * 60 * 60 * 1000;

/**
 * G\u00E9n\u00E8re un token d'authentification unique pour un utilisateur
 * Format s\u00E9curis\u00E9 : 32 caract\u00E8res hexad\u00E9cimaux
 */
function generateAuthToken(userId) {
  const timestamp = Date.now().toString(16);
  const random = Math.random().toString(16).substring(2, 10);
  const userHash = userId.split('').reduce((acc, char) => acc + char.charCodeAt(0).toString(16), '').substring(0, 16);
  return `${timestamp}-${random}-${userHash}`.substring(0, 32);
}

/**
 * V\u00E9rifie si un token est valide (existe et n'est pas expir\u00E9)
 */
function validateAuthToken(userId, token) {
  const stored = userAuthTokens.get(userId);
  if (!stored || stored.token !== token) {
    return false;
  }

  // V\u00E9rifier l'expiration
  const now = Date.now();
  if (now - stored.createdAt > TOKEN_VALIDITY_MS) {
    console.warn(`\u26A0\uFE0F Token expir\u00E9 pour ${userId}`);
    userAuthTokens.delete(userId);
    return false;
  }

  return true;
}

// Stockage temporaire en m\u00E9moire RAM pour les offres d'appel (\u00E9vite de surcharger FCM)
const pendingCalls = new Map();

// Rate limiter pour les tentatives de join de r\u00E9union (IP \u2192 {count, lastAttempt})
const meetingJoinRateLimiter = new Map();
const RATE_LIMIT_WINDOW = 60000; // 1 minute
const RATE_LIMIT_MAX_ATTEMPTS = 10; // 10 tentatives par minute

/**
 * V\u00E9rifie si une IP a d\u00E9pass\u00E9 la limite de tentatives de join
 * @param {string} ip - Adresse IP du client
 * @returns {boolean} true si autoris\u00E9, false si rate limit atteint
 */
function checkMeetingJoinRateLimit(ip) {
  const now = Date.now();
  const record = meetingJoinRateLimiter.get(ip);

  if (!record) {
    meetingJoinRateLimiter.set(ip, { count: 1, lastAttempt: now });
    return true;
  }

  // Si la fen\u00EAtre de temps est expir\u00E9e, r\u00E9initialiser
  if (now - record.lastAttempt > RATE_LIMIT_WINDOW) {
    meetingJoinRateLimiter.set(ip, { count: 1, lastAttempt: now });
    return true;
  }

  // V\u00E9rifier si la limite est atteinte
  if (record.count >= RATE_LIMIT_MAX_ATTEMPTS) {
    console.warn(`\u26A0\uFE0F Rate limit atteint pour IP ${ip}: ${record.count} tentatives`);
    return false;
  }

  // Incr\u00E9menter le compteur
  record.count++;
  record.lastAttempt = now;
  meetingJoinRateLimiter.set(ip, record);
  return true;
}

/**
 * Valide et sanitize une cha\u00EEne de caract\u00E8res
 * @param {string} str - Cha\u00EEne \u00E0 valider
 * @param {number} maxLength - Longueur maximale
 * @returns {string} Cha\u00EEne sanitiz\u00E9e
 */
function sanitizeString(str, maxLength = 1000) {
  if (typeof str !== 'string') return '';
  // Tronquer si trop long
  if (str.length > maxLength) str = str.substring(0, maxLength);
  // Supprimer les caract\u00E8res dangereux
  return str.replace(/[<>]/g, '');
}

/**
 * Valide les donn\u00E9es d'un message de r\u00E9union
 * @param {object} data - Donn\u00E9es du message
 * @param {string} type - Type de message
 * @returns {object} {valid: boolean, reason: string}
 */
function validateMeetingMessage(data, type) {
  if (!data || typeof data !== 'object') {
    return { valid: false, reason: 'Donn\u00E9es invalides' };
  }

  switch (type) {
    case 'meeting-create':
      if (!data.title || typeof data.title !== 'string' || data.title.length > 100) {
        return { valid: false, reason: 'Titre invalide (max 100 caract\u00E8res)' };
      }
      if (data.description && typeof data.description === 'string' && data.description.length > 500) {
        return { valid: false, reason: 'Description trop longue (max 500 caract\u00E8res)' };
      }
      if (data.scheduledAt && typeof data.scheduledAt !== 'number') {
        return { valid: false, reason: 'Date invalide' };
      }
      if (data.durationMin && (typeof data.durationMin !== 'number' || data.durationMin < 15 || data.durationMin > 480)) {
        return { valid: false, reason: 'Dur\u00E9e invalide (entre 15 et 480 minutes)' };
      }
      break;

    case 'meeting-join':
    case 'meeting-force-start':
      if (!data.code || typeof data.code !== 'string' || data.code.length > 20) {
        return { valid: false, reason: 'Code invalide' };
      }
      break;

    case 'meeting-cancel':
      if (!data.meetingId || typeof data.meetingId !== 'string' || data.meetingId.length > 100) {
        return { valid: false, reason: 'ID de r\u00E9union invalide' };
      }
      break;

    case 'meeting-approve':
    case 'meeting-reject':
      if (!data.meetingId || typeof data.meetingId !== 'string' || data.meetingId.length > 100) {
        return { valid: false, reason: 'ID de r\u00E9union invalide' };
      }
      if (!data.userId || typeof data.userId !== 'string' || data.userId.length > 100) {
        return { valid: false, reason: 'ID utilisateur invalide' };
      }
      break;

    case 'meeting-end':
      if (!data.meetingId || typeof data.meetingId !== 'string' || data.meetingId.length > 100) {
        return { valid: false, reason: 'ID de r\u00E9union invalide' };
      }
      break;

    case 'meeting-chat-message':
      if (!data.message || typeof data.message !== 'string' || data.message.length > 1000) {
        return { valid: false, reason: 'Message invalide (max 1000 caract\u00E8res)' };
      }
      if (!data.meetingId || typeof data.meetingId !== 'string' || data.meetingId.length > 100) {
        return { valid: false, reason: 'ID de r\u00E9union invalide' };
      }
      if (!data.roomId || typeof data.roomId !== 'string' || data.roomId.length > 100) {
        return { valid: false, reason: 'ID de salle invalide' };
      }
      break;

    case 'meeting-participant-state':
      if (!data.roomId || typeof data.roomId !== 'string' || data.roomId.length > 100) {
        return { valid: false, reason: 'ID de salle invalide' };
      }
      if (!data.userId || typeof data.userId !== 'string' || data.userId.length > 100) {
        return { valid: false, reason: 'ID utilisateur invalide' };
      }
      if (!data.state || typeof data.state !== 'object') {
        return { valid: false, reason: '\u00C9tat invalide' };
      }
      break;

    default:
      break;
  }

  return { valid: true };
}

/**
 * Sanitize une cha\u00EEne pour \u00E9viter les injections XSS
 * NB : il existait DEUX d\u00E9finitions de sanitizeString ; la seconde \u00E9crasait
 * la premi\u00E8re et rendait maxLength inop\u00E9rant. Fusionn\u00E9es ici.
 */
function escapeHtmlServer(str) {
  if (typeof str !== "string") return "";
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// =========================================================
// APPEL DE GROUPE \u2014 RoomManager (Style WhatsApp)
// =========================================================
/**
 * =========================================================
 *   GESTION DES APPELS DE GROUPE - SERVEUR
 * =========================================================
 * 
 * Classe RoomManager : G\u00E8re les salles d'appel de groupe en maillage (mesh)
 * 
 * ARCHITECTURE WEBRTC MESH :
 * - Chaque participant est connect\u00E9 directement \u00E0 tous les autres (maillage complet)
 * - Pas de serveur de m\u00E9dias central : les flux vid\u00E9o/audio circulent directement entre pairs
 * - Le serveur ne sert qu'\u00E0 la signalisation (\u00E9change des offres/r\u00E9ponses SDP et candidats ICE)
 * 
 * COMPORTEMENT STYLE WHATSAPP :
 * - Pas d'h\u00F4te : la salle vit tant qu'au moins 1 participant est JOINED
 * - Chaque invit\u00E9 accepte ou refuse ind\u00E9pendamment
 * - Les invit\u00E9s peuvent rejoindre m\u00EAme apr\u00E8s avoir refus\u00E9 (tant que la salle est active)
 * - Chaque invitation expire apr\u00E8s INVITE_TIMEOUT_MS (45 secondes)
 * 
 * \u00C9TATS D'UN PARTICIPANT :
 * - RINGING : L'utilisateur est invit\u00E9 et n'a pas encore r\u00E9pondu
 * - JOINED : L'utilisateur a accept\u00E9 et participe activement \u00E0 l'appel
 * - LEFT : L'utilisateur a quitt\u00E9 l'appel volontairement
 * - DECLINED : L'utilisateur a refus\u00E9 l'invitation
 * - MISSED : L'invitation a expir\u00E9 (l'utilisateur n'a pas r\u00E9pondu \u00E0 temps)
 * 
 * CYCLE DE VIE D'UN PARTICIPANT :
 * RINGING -> JOINED -> LEFT
 * RINGING -> DECLINED
 * RINGING -> MISSED (expiration du timer)
 * DECLINED/MISSED/LEFT -> JOINED (rejoindre possible)
 * 
 * CAPACIT\u00C9 :
 * - Maximum 6 participants simultan\u00E9s (JOINED + RINGING compt\u00E9s ensemble)
 * - WhatsApp limite \u00E0 8, mais 6 est raisonnable pour le maillage complet
 */
class RoomManager {
  constructor() {
    // Map globale de toutes les salles actives
    // Cl\u00E9 : roomId (identifiant unique de la salle)
    // Valeur : { roomId, creatorId, isVideo, createdAt, participants: Map<userId, {state, invitedBy, inviteTimer}>, isMeeting: boolean }
    this.rooms = new Map();
    
    // Maximum de participants par salle (JOINED + RINGING)
    // Align\u00E9 sur le client (CallManager.GROUP_MAX_PARTICIPANTS = 6)
    // Limite pratique du maillage WebRTC (mesh) pour garder de bonnes performances
    this.MAX_PARTICIPANTS = 6;
    
    // D\u00E9lai d'expiration d'une invitation (45 secondes comme WhatsApp)
    this.INVITE_TIMEOUT_MS = 45000;
    
    // D\u00E9lai de gr\u00E2ce avant de marquer un utilisateur LEFT lors d'une d\u00E9connexion (30 secondes)
    this.DISCONNECT_GRACE_MS = 30000;
    
    // Map des timers de gr\u00E2ce pour les d\u00E9connexions (userId \u2192 timer)
    this.disconnectGraceTimers = new Map();
  }

  /**
   * =========================================================
   *   CR\u00C9ATION DE SALLE
   * =========================================================
   * 
   * Cr\u00E9e une nouvelle salle d'appel de groupe
   * 
   * UTILISATION : Quand un utilisateur lance un appel de groupe
   * - Le cr\u00E9ateur est automatiquement ajout\u00E9 comme JOINED
   * - L'ID de salle est g\u00E9n\u00E9r\u00E9 : room_<timestamp>_<creatorId>
   * 
   * @param {string} creatorId - Identifiant unique du cr\u00E9ateur de la salle
   * @param {boolean} isVideo - Type d'appel (true = vid\u00E9o, false = audio uniquement)
   * @returns {object} La salle cr\u00E9\u00E9e avec tous ses d\u00E9tails
   */
  createRoom(creatorId, isVideo, isMeeting = false) {
    // G\u00E9n\u00E9ration d'un ID unique pour la salle
    const roomId = `room_${Date.now()}_${creatorId}`;
    
    // Cr\u00E9ation de l'objet salle
    const room = {
      roomId,           // Identifiant unique de la salle
      creatorId,        // ID de l'utilisateur qui a cr\u00E9\u00E9 la salle
      isVideo,          // true = appel vid\u00E9o, false = appel audio
      isMeeting,        // true = salle de r\u00E9union planifi\u00E9e (ne ferme pas quand vide)
      createdAt: Date.now(),  // Timestamp de cr\u00E9ation
      endsAt: null,     // Timestamp de fin (pour les r\u00E9unions)
      participants: new Map(), // Pour les r\u00E9unions, salle vide au d\u00E9part
    };
    
    // Pour les appels de groupe instantan\u00E9s, le cr\u00E9ateur est JOINED imm\u00E9diatement
    // Pour les r\u00E9unions, la salle est vide et chacun JOINED via group-join
    if (!isMeeting) {
      room.participants.set(creatorId, {
        state: "JOINED",
        invitedBy: creatorId,
        inviteTimer: null,
      });
    }
    
    // Ajout de la salle \u00E0 la Map globale
    this.rooms.set(roomId, room);
    console.log(`\uD83C\uDFE0 Salle cr\u00E9\u00E9e : ${roomId} par ${creatorId} (${isVideo ? "vid\u00E9o" : "audio"}) ${isMeeting ? "[R\u00C9UNION]" : "[GROUPE]"}`);
    return room;
  }

  /**
   * =========================================================
   *   INVITATION DE PARTICIPANTS
   * =========================================================
   * 
   * Invite des utilisateurs \u00E0 une salle existante
   * 
   * VALIDATIONS :
   * - L'inviteur doit \u00EAtre JOINED dans la salle
   * - L'invit\u00E9 ne doit pas d\u00E9j\u00E0 \u00EAtre JOINED ou RINGING dans cette salle
   * - L'invit\u00E9 ne doit pas \u00EAtre occup\u00E9 dans une autre salle
   * - La salle ne doit pas \u00EAtre pleine (max 6 participants)
   * 
   * R\u00C9INVITATION :
   * - Si un utilisateur a LEFT/DECLINED/MISSED, il peut \u00EAtre r\u00E9invit\u00E9
   * - Son timer est r\u00E9initialis\u00E9 et son \u00E9tat repasse \u00E0 RINGING
   * 
   * @param {string} roomId - Identifiant de la salle
   * @param {Array<string>} invitedIds - Liste des identifiants \u00E0 inviter
   * @param {string} inviterId - Identifiant de celui qui invite (doit \u00EAtre JOINED)
   * @returns {Array<{userId, success, reason}>} R\u00E9sultat pour chaque invitation
   */
  invite(roomId, invitedIds, inviterId) {
    const room = this.rooms.get(roomId);
    if (!room) {
      return [];
    }

    // Garde-fou : invitedIds doit \u00EAtre un tableau
    const ids = Array.isArray(invitedIds) ? invitedIds : [];
    const results = [];
    const inviterState = room.participants.get(inviterId);

    // V\u00E9rifier que l'inviteur est JOINED (autorisation)
    if (!inviterState || inviterState.state !== "JOINED") {
      return ids.map((id) => ({
        userId: id,
        success: false,
        reason: "Non autoris\u00E9",
      }));
    }

    // Traitement de chaque invitation
    for (const invitedId of ids) {
      // V\u00E9rifier que l'invit\u00E9 n'est pas d\u00E9j\u00E0 dans la salle (sauf LEFT/DECLINED/MISSED qu'on peut r\u00E9inviter)
      const existingParticipant = room.participants.get(invitedId);
      if (existingParticipant && (existingParticipant.state === "JOINED" || existingParticipant.state === "RINGING")) {
        results.push({
          userId: invitedId,
          success: false,
          reason: "D\u00E9j\u00E0 dans la salle",
        });
        continue;
      }

      // V\u00E9rifier que l'invit\u00E9 n'est pas d\u00E9j\u00E0 dans une autre salle (seulement JOINED/RINGING bloquent)
      if (this.isUserInAnyRoom(invitedId)) {
        results.push({
          userId: invitedId,
          success: false,
          reason: "Occup\u00E9",
        });
        continue;
      }

      // V\u00E9rifier la capacit\u00E9 maximale de la salle
      const totalParticipants = room.participants.size;
      if (totalParticipants >= this.MAX_PARTICIPANTS) {
        results.push({
          userId: invitedId,
          success: false,
          reason: "Salle pleine",
        });
        continue;
      }

      // Cas 1 : L'utilisateur existe d\u00E9j\u00E0 (LEFT/DECLINED/MISSED) -> r\u00E9inviter
      if (existingParticipant) {
        // Annuler l'ancien timer d'invitation s'il existe
        if (existingParticipant.inviteTimer) {
          clearTimeout(existingParticipant.inviteTimer);
        }

        // R\u00E9initialiser \u00E0 RINGING avec nouveau timer d'expiration
        const inviteTimer = setTimeout(() => {
          this.markMissed(roomId, invitedId);
        }, this.INVITE_TIMEOUT_MS);

        existingParticipant.state = "RINGING";
        existingParticipant.invitedBy = inviterId;
        existingParticipant.inviteTimer = inviteTimer;

        console.log(`\uD83D\uDCE9 ${invitedId} r\u00E9invit\u00E9 \u00E0 la salle ${roomId} par ${inviterId} (\u00E9tat pr\u00E9c\u00E9dent: ${existingParticipant.state})`);
        results.push({
          userId: invitedId,
          success: true,
        });
      } else {
        // Cas 2 : Nouvel invit\u00E9 -> ajouter avec \u00E9tat RINGING
        const inviteTimer = setTimeout(() => {
          this.markMissed(roomId, invitedId);
        }, this.INVITE_TIMEOUT_MS);

        room.participants.set(invitedId, {
          state: "RINGING",
          invitedBy: inviterId,
          inviteTimer,
        });

        console.log(`\uD83D\uDCE9 ${invitedId} invit\u00E9 \u00E0 la salle ${roomId} par ${inviterId}`);
        results.push({
          userId: invitedId,
          success: true,
        });
      }
    }

    // Diffuser le roster mis \u00E0 jour \u00E0 tous les participants JOINED
    this.broadcastRoster(roomId);

    return results;
  }

  /**
   * =========================================================
   *   REJOINDRE UNE SALLE
   * =========================================================
   * 
   * Un utilisateur rejoint une salle (accepte l'invitation ou rejoint apr\u00E8s avoir refus\u00E9)
   * 
   * VALIDATIONS :
   * - La salle doit exister
   * - Si l'utilisateur n'est pas dans la salle : v\u00E9rifier la capacit\u00E9
   * - Si l'utilisateur n'est pas dans la salle : v\u00E9rifier qu'il n'est pas dans une autre salle
   * 
   * EFFETS :
   * - L'\u00E9tat passe \u00E0 JOINED
   * - Le timer d'invitation est annul\u00E9
   * - Le roster est diffus\u00E9 \u00E0 tous les participants
   * 
   * @param {string} roomId - Identifiant de la salle
   * @param {string} userId - Identifiant de l'utilisateur
   * @returns {boolean} true si rejoint avec succ\u00E8s, false sinon
   */
  join(roomId, userId) {
    const room = this.rooms.get(roomId);
    if (!room) {
      return false;
    }

    const participant = room.participants.get(userId);

    // Cas 1 : L'utilisateur n'est pas encore dans la salle
    if (!participant) {
      // V\u00E9rifier la capacit\u00E9 maximale
      if (room.participants.size >= this.MAX_PARTICIPANTS) {
        return false;
      }

      // V\u00E9rifier qu'il n'est pas d\u00E9j\u00E0 dans une autre salle
      if (this.isUserInAnyRoom(userId)) {
        return false;
      }

      // Ajouter comme JOINED
      room.participants.set(userId, {
        state: "JOINED",
        invitedBy: userId,
        inviteTimer: null,
      });
      console.log(`\uD83D\uDC64 ${userId} a rejoint la salle ${roomId}`);
    } else {
      // Cas 2 : L'utilisateur est d\u00E9j\u00E0 dans la salle (LEFT/DECLINED/MISSED/RINGING)
      // Changer son \u00E9tat \u00E0 JOINED
      // Annuler le timer d'invitation s'il existe
      if (participant.inviteTimer) {
        clearTimeout(participant.inviteTimer);
        participant.inviteTimer = null;
      }

      participant.state = "JOINED";
      console.log(`\uD83D\uDC64 ${userId} a rejoint la salle ${roomId} (\u00E9tat mis \u00E0 jour)`);
    }

    // Diffuser le roster mis \u00E0 jour \u00E0 tous les participants JOINED
    this.broadcastRoster(roomId);

    return true;
  }

  /**
   * =========================================================
   *   REFUSER UNE INVITATION
   * =========================================================
   * 
   * Un utilisateur refuse une invitation d'appel de groupe
   * 
   * VALIDATIONS :
   * - La salle doit exister
   * - L'utilisateur doit \u00EAtre en \u00E9tat RINGING
   * 
   * EFFETS :
   * - L'\u00E9tat passe \u00E0 DECLINED
   * - Le timer d'invitation est annul\u00E9
   * - Le roster est diffus\u00E9 \u00E0 tous les participants
   * - La salle peut \u00EAtre ferm\u00E9e si plus personne n'est actif
   * 
   * NOTE : L'utilisateur peut \u00EAtre r\u00E9invit\u00E9 plus tard
   * 
   * @param {string} roomId - Identifiant de la salle
   * @param {string} userId - Identifiant de l'utilisateur
   * @returns {boolean} true si refus\u00E9 avec succ\u00E8s, false sinon
   */
  decline(roomId, userId) {
    const room = this.rooms.get(roomId);
    if (!room) {
      return false;
    }

    const participant = room.participants.get(userId);
    if (!participant || participant.state !== "RINGING") {
      return false;
    }

    // Annuler le timer d'invitation
    if (participant.inviteTimer) {
      clearTimeout(participant.inviteTimer);
      participant.inviteTimer = null;
    }

    participant.state = "DECLINED";
    console.log(`\uD83D\uDEAB ${userId} a refus\u00E9 l'invitation \u00E0 la salle ${roomId}`);

    // Diffuser le roster mis \u00E0 jour \u00E0 tous les participants JOINED
    this.broadcastRoster(roomId);

    // V\u00E9rifier si la salle doit \u00EAtre ferm\u00E9e (plus personne actif)
    this.checkRoomClosure(roomId);

    return true;
  }

  /**
   * =========================================================
   *   QUITTER UNE SALLE
   * =========================================================
   * 
   * Un utilisateur quitte volontairement une salle en cours d'appel
   * 
   * VALIDATIONS :
   * - La salle doit exister
   * - L'utilisateur doit \u00EAtre dans la salle
   * 
   * EFFETS :
   * - L'\u00E9tat passe \u00E0 LEFT
   * - Le timer d'invitation est annul\u00E9
   * - Le roster est diffus\u00E9 \u00E0 tous les participants
   * - La salle peut \u00EAtre ferm\u00E9e si plus personne n'est actif
   * 
   * NOTE : L'utilisateur peut \u00EAtre r\u00E9invit\u00E9 plus tard
   * 
   * @param {string} roomId - Identifiant de la salle
   * @param {string} userId - Identifiant de l'utilisateur
   * @returns {boolean} true si quitt\u00E9 avec succ\u00E8s, false sinon
   */
  leave(roomId, userId) {
    const room = this.rooms.get(roomId);
    if (!room) {
      return false;
    }

    const participant = room.participants.get(userId);
    if (!participant) {
      return false;
    }

    // Annuler le timer d'invitation s'il existe
    if (participant.inviteTimer) {
      clearTimeout(participant.inviteTimer);
      participant.inviteTimer = null;
    }

    participant.state = "LEFT";
    console.log(`\uD83D\uDC4B ${userId} a quitt\u00E9 la salle ${roomId}`);

    // Diffuser le roster mis \u00E0 jour \u00E0 tous les participants JOINED
    this.broadcastRoster(roomId);

    // V\u00E9rifier si la salle doit \u00EAtre ferm\u00E9e (plus personne actif)
    this.checkRoomClosure(roomId);

    return true;
  }

  /**
   * =========================================================
   *   MARQUER APPEL MANQU\u00C9
   * =========================================================
   * 
   * Marque un utilisateur comme MISSED quand son invitation expire
   * 
   * VALIDATIONS :
   * - La salle doit exister
   * - L'utilisateur doit \u00EAtre en \u00E9tat RINGING
   * 
   * EFFETS :
   * - L'\u00E9tat passe \u00E0 MISSED
   * - Le timer est supprim\u00E9
   * - Une notification FCM est envoy\u00E9e (appel manqu\u00E9)
   * - Le roster est diffus\u00E9 \u00E0 tous les participants
   * - La salle peut \u00EAtre ferm\u00E9e si plus personne n'est actif
   * 
   * @param {string} roomId - Identifiant de la salle
   * @param {string} userId - Identifiant de l'utilisateur
   */
  markMissed(roomId, userId) {
    const room = this.rooms.get(roomId);
    if (!room) {
      return;
    }

    const participant = room.participants.get(userId);
    if (!participant || participant.state !== "RINGING") {
      return;
    }

    participant.state = "MISSED";
    participant.inviteTimer = null;
    console.log(`\u23F0 Invitation expir\u00E9e pour ${userId} dans la salle ${roomId}`);

    // Envoyer notification FCM d'appel manqu\u00E9
    const user = users.get(userId);
    if (user?.pushToken) {
      envoyerNotificationAppelManque(
        user.pushToken,
        room.creatorId,
        room.isVideo,
        null, // Pas de notId sp\u00E9cifique pour les appels de groupe
      );
    }

    // Diffuser le roster mis \u00E0 jour \u00E0 tous les participants JOINED
    this.broadcastRoster(roomId);

    // V\u00E9rifier si la salle doit \u00EAtre ferm\u00E9e (plus personne actif)
    this.checkRoomClosure(roomId);
  }

  /**
   * =========================================================
   *   R\u00C9CUP\u00C9RER LE ROSTER
   * =========================================================
   * 
   * R\u00E9cup\u00E8re la liste de tous les participants avec leur \u00E9tat
   * 
   * @param {string} roomId - Identifiant de la salle
   * @returns {Array<{userId, state}>} Roster ou null si salle inexistante
   */
  getRoster(roomId) {
    const room = this.rooms.get(roomId);
    if (!room) {
      return null;
    }

    const roster = [];
    for (const [userId, data] of room.participants.entries()) {
        roster.push({
        userId,
        name: getUserDisplayName(userId),
        state: data.state,
      });
    }
    return roster;
  }

  /**
   * =========================================================
   *   COMPTER LES PARTICIPANTS ACTIFS
   * =========================================================
   * 
   * Compte le nombre de participants JOINED dans une salle
   * 
   * UTILISATION : Pour v\u00E9rifier si l'appel est en cours
   * 
   * @param {string} roomId - Identifiant de la salle
   * @returns {number} Nombre de participants JOINED
   */
  countJoined(roomId) {
    const room = this.rooms.get(roomId);
    if (!room) {
      return 0;
    }

    let count = 0;
    for (const participant of room.participants.values()) {
      if (participant.state === "JOINED") {
        count++;
      }
    }
    return count;
  }

  /**
   * =========================================================
   *   COMPTER LES PARTICIPANTS EN ATTENTE
   * =========================================================
   * 
   * Compte le nombre de participants RINGING dans une salle
   * 
   * UTILISATION : Pour v\u00E9rifier combien de personnes sont en train de sonner
   * 
   * @param {string} roomId - Identifiant de la salle
   * @returns {number} Nombre de participants RINGING
   */
  countRinging(roomId) {
    const room = this.rooms.get(roomId);
    if (!room) {
      return 0;
    }

    let count = 0;
    for (const participant of room.participants.values()) {
      if (participant.state === "RINGING") {
        count++;
      }
    }
    return count;
  }

  /**
   * =========================================================
   *   DIFFUSER LE ROSTER
   * =========================================================
   * 
   * Diffuse le roster \u00E0 tous les participants JOINED d'une salle
   * 
   * BUT : Informer tous les participants actifs des changements
   *       (quelqu'un a rejoint, quitt\u00E9, refus\u00E9, etc.)
   * 
   * MESSAGE : { type: "group-roster", roomId, roster }
   * 
   * IMPORTANT : 
   * - Seuls les participants JOINED re\u00E7oivent le message
   * - Le roster envoy\u00E9 ne contient QUE les participants JOINED
   *   (pas RINGING, LEFT, DECLINED, MISSED) pour \u00E9viter que les participants
   *   existants ne voient l'interface de ceux qui sonnent
   * 
   * @param {string} roomId - Identifiant de la salle
   */
  broadcastRoster(roomId) {
    const room = this.rooms.get(roomId);
    if (!room) {
      return;
    }

    // IMPORTANT : Filtrer le roster pour n'envoyer que les participants JOINED
    // Cela \u00E9vite que les participants existants ne voient ceux qui sonnent
    const joinedRoster = [];
    for (const [userId, data] of room.participants.entries()) {
      if (data.state === "JOINED") {
          joinedRoster.push({
          userId,
          name: getUserDisplayName(userId),
          state: data.state,
        });
      }
    }

    const message = {
      type: "group-roster",
      roomId,
      roster: joinedRoster,
    };

    // Envoyer uniquement aux participants JOINED
    for (const [userId, data] of room.participants.entries()) {
      if (data.state === "JOINED") {
        const user = users.get(userId);
        if (user?.ws && user.ws.readyState === WebSocket.OPEN) {
          user.ws.send(JSON.stringify(message));
        }
      }
    }
  }

  /**
   * =========================================================
   *   V\u00C9RIFIER LA FERMETURE DE SALLE
   * =========================================================
   * 
   * V\u00E9rifie si une salle doit \u00EAtre ferm\u00E9e et la ferme si n\u00E9cessaire
   * 
   * CONDITION DE FERMETURE :
   * - Pour les salles de groupe instantan\u00E9s : countJoined === 0 ET countRinging === 0
   * - Pour les salles de r\u00E9union : endsAt d\u00E9pass\u00E9
   * 
   * @param {string} roomId - Identifiant de la salle
   */
  checkRoomClosure(roomId) {
    const room = this.rooms.get(roomId);
    if (!room) {
      return;
    }

    const joinedCount = this.countJoined(roomId);
    const ringingCount = this.countRinging(roomId);
    const now = Date.now();

    // Pour les r\u00E9unions : fermer seulement si endsAt est d\u00E9pass\u00E9
    if (room.isMeeting) {
      if (room.endsAt && now > room.endsAt) {
        this.closeRoom(roomId, "Dur\u00E9e de r\u00E9union expir\u00E9e");
      }
      return;
    }

    // Pour les groupes instantan\u00E9s : fermer si vide
    if (joinedCount === 0 && ringingCount === 0) {
      this.closeRoom(roomId, "Plus aucun participant");
    }
  }

  /**
   * =========================================================
   *   FERMER UNE SALLE
   * =========================================================
   *
   * Ferme une salle et notifie tous les participants
   *
   * EFFETS :
   * - Annule tous les timers d'invitation
   * - Notifie tous les participants (y compris LEFT, DECLINED, MISSED)
   * - Supprime la salle de la Map globale
   * - Notifie le MeetingManager si c'est une salle de r\u00E9union
   *
   * MESSAGE : { type: "group-ended", roomId, reason }
   *
   * @param {string} roomId - Identifiant de la salle
   * @param {string} reason - Raison de la fermeture
   */
  closeRoom(roomId, reason) {
    const room = this.rooms.get(roomId);
    if (!room) {
      return;
    }

    console.log(`\uD83D\uDDD1\uFE0F Fermeture de la salle ${roomId} : ${reason}`);

    // Annuler tous les timers d'invitation en cours
    for (const participant of room.participants.values()) {
      if (participant.inviteTimer) {
        clearTimeout(participant.inviteTimer);
      }
    }

    // Notifier tous les participants (y compris LEFT, DECLINED, MISSED)
    const message = {
      type: "group-ended",
      roomId,
      reason,
    };

    for (const userId of room.participants.keys()) {
      const user = users.get(userId);
      if (user?.ws && user.ws.readyState === WebSocket.OPEN) {
        user.ws.send(JSON.stringify(message));
      }
    }

    // Supprimer la salle de la Map globale
    this.rooms.delete(roomId);

    // Notifier le MeetingManager si c'est une salle de r\u00E9union
    if (typeof meetingManager !== 'undefined') {
      meetingManager.markEndedByRoom(roomId);
    }
  }

  /**
   * =========================================================
   *   CR\u00C9ER UNE SALLE DE R\u00C9UNION (VIDE)
   * =========================================================
   * 
   * Cr\u00E9e une salle vide pour une r\u00E9union planifi\u00E9e
   * 
   * @param {string} meetingId - ID de la r\u00E9union
   * @param {boolean} isVideo - Type d'appel
   * @param {number} endsAt - Timestamp de fin
   * @returns {object} La salle cr\u00E9\u00E9e
   */
  createMeetingRoom(meetingId, isVideo, endsAt) {
    const roomId = `room_meeting_${meetingId}`;
    
    const room = {
      roomId,
      creatorId: null, // Pas de cr\u00E9ateur pour les r\u00E9unions
      isVideo,
      isMeeting: true,
      createdAt: Date.now(),
      endsAt,
      participants: new Map(), // Salle vide
    };
    
    this.rooms.set(roomId, room);
    console.log(`\uD83C\uDFE0 Salle de r\u00E9union cr\u00E9\u00E9e : ${roomId} (fin \u00E0 ${new Date(endsAt).toISOString()})`);
    return room;
  }

  /**
   * =========================================================
   *   V\u00C9RIFIER SI UTILISATEUR OCCUP\u00C9
   * =========================================================
   * 
   * V\u00E9rifie si un utilisateur est activement dans une salle
   * 
   * CONDITIONS :
   * - Retourne true si l'utilisateur est JOINED ou RINGING dans une salle
   * - LEFT / DECLINED / MISSED ne bloquent pas les nouvelles invitations
   * 
   * UTILISATION : Emp\u00EAcher un utilisateur d'\u00EAtre invit\u00E9 \u00E0 une autre salle
   *             alors qu'il est d\u00E9j\u00E0 occup\u00E9
   * 
  */
  // A deliberate meeting join moves the user out of any previous call room.
  leaveUserFromOtherRooms(userId, keepRoomId) {
    for (const [roomId, room] of this.rooms.entries()) {
      if (roomId === keepRoomId) continue;
      const participant = room.participants.get(userId);
      if (participant && (participant.state === "JOINED" || participant.state === "RINGING")) {
        this.leave(roomId, userId);
        console.log(`[MEETING] Moved ${userId} out of previous room ${roomId}`);
      }
    }
  }

  /**
   * @param {string} userId - Identifiant de l'utilisateur
   * @returns {boolean} true si l'utilisateur est JOINED ou RINGING dans une salle
   */
  isUserInAnyRoom(userId) {
    for (const room of this.rooms.values()) {
      const p = room.participants.get(userId);
      if (p && (p.state === "JOINED" || p.state === "RINGING")) {
        return true;
      }
    }
    return false;
  }

  /**
   * =========================================================
   *   V\u00C9RIFIER SI UTILISATEUR DANS SALLE SP\u00C9CIFIQUE
   * =========================================================
   * 
   * V\u00E9rifie si un utilisateur est dans une salle sp\u00E9cifique avec un \u00E9tat JOINED
   * 
   * @param {string} roomId - Identifiant de la salle
   * @param {string} userId - Identifiant de l'utilisateur
   * @returns {boolean} true si l'utilisateur est JOINED dans la salle
   */
  isJoinedInRoom(roomId, userId) {
    const room = this.rooms.get(roomId);
    if (!room) {
      return false;
    }
    const participant = room.participants.get(userId);
    return participant && participant.state === "JOINED";
  }

  /**
   * =========================================================
   *   R\u00C9CUP\u00C9RER LES SALLES D'UN UTILISATEUR
   * =========================================================
   * 
   * R\u00E9cup\u00E8re toutes les salles dans lesquelles un utilisateur participe
   * 
   * UTILISATION : Pour quitter toutes les salles lors d'une d\u00E9connexion
   * 
   * @param {string} userId - Identifiant de l'utilisateur
   * @returns {Array<string>} Liste des roomId des salles de l'utilisateur
   */
  getUserRooms(userId) {
    const userRooms = [];
    for (const [roomId, room] of this.rooms.entries()) {
      if (room.participants.has(userId)) {
        userRooms.push(roomId);
      }
    }
    return userRooms;
  }

  /**
   * =========================================================
   *   MARQUER UTILISATEUR PARTI TOUTES LES SALLES
   * =========================================================
   * 
   * Marque un utilisateur comme LEFT dans toutes ses salles AVEC un d\u00E9lai de gr\u00E2ce
   * 
   * UTILISATION : Appel\u00E9 automatiquement lors d'une d\u00E9connexion WebSocket
   *             pour nettoyer proprement l'\u00E9tat de l'utilisateur
   * 
   * @param {string} userId - Identifiant de l'utilisateur
   */
  markLeftInAllRooms(userId) {
    const userRooms = this.getUserRooms(userId);
    
    // Annuler le timer de gr\u00E2ce existant si pr\u00E9sent
    const existingTimer = this.disconnectGraceTimers.get(userId);
    if (existingTimer) {
      clearTimeout(existingTimer);
    }
    
    // D\u00E9marrer un nouveau timer de gr\u00E2ce
    const graceTimer = setTimeout(() => {
      console.log(`\u23F0 D\u00E9lai de gr\u00E2ce expir\u00E9 pour ${userId}, marquage LEFT dans toutes les salles`);
      for (const roomId of userRooms) {
        this.leave(roomId, userId);
      }
      this.disconnectGraceTimers.delete(userId);
    }, this.DISCONNECT_GRACE_MS);
    
    this.disconnectGraceTimers.set(userId, graceTimer);
    console.log(`\u23F0 D\u00E9lai de gr\u00E2ce de ${this.DISCONNECT_GRACE_MS / 1000}s d\u00E9marr\u00E9 pour ${userId}`);
  }

  /**
   * =========================================================
   *   ANNULER LE D\u00C9LAI DE GR\u00C2CE
   * =========================================================
   * 
   * Annule le timer de gr\u00E2ce si l'utilisateur se reconnecte
   * 
   * @param {string} userId - Identifiant de l'utilisateur
   */
  cancelGracePeriod(userId) {
    const timer = this.disconnectGraceTimers.get(userId);
    if (timer) {
      clearTimeout(timer);
      this.disconnectGraceTimers.delete(userId);
      console.log(`\u2705 D\u00E9lai de gr\u00E2ce annul\u00E9 pour ${userId} (reconnexion)`);
    }
  }
}

// =========================================================
// R\u00C9UNIONS PLANIFI\u00C9ES \u2014 MeetingManager
// =========================================================
/**
 * =========================================================
 *   GESTION DES R\u00C9UNIONS PLANIFI\u00C9ES - SERVEUR
 * =========================================================
 *
 * Classe MeetingManager : G\u00E8re les r\u00E9unions planifi\u00E9es (type Google Meet)
 *
 * ARCHITECTURE :
 * - Les r\u00E9unions sont persist\u00E9es dans Firebase Firestore (collection "meetings")
 * - \u00C0 l'heure programm\u00E9e, la r\u00E9union ouvre une salle live via RoomManager
 * - Les participants rejoignent via un code court unique (ex: ABC-123-XYZ)
 *
 * \u00C9TATS D'UNE R\u00C9UNION :
 * - scheduled : R\u00E9union programm\u00E9e, pas encore commenc\u00E9e
 * - live : R\u00E9union en cours (salle live ouverte)
 * - ended : R\u00E9union termin\u00E9e (tous partis ou time-out)
 * - cancelled : R\u00E9union annul\u00E9e par l'h\u00F4te
 *
 * R\u00C8GLES M\u00C9TIER :
 * - Fen\u00EAtre d'acc\u00E8s : 15 minutes avant scheduledAt jusqu'\u00E0 endsAt
 * - Host = cr\u00E9ateur (seul peut annuler)
 * - Code unique non devinable (9 caract\u00E8res alphanum\u00E9riques)
 * - MAX participants = 6 (align\u00E9 sur CallManager.GROUP_MAX_PARTICIPANTS, mesh WebRTC)
 * - Transition scheduled\u2192live automatique \u00E0 l'heure ou premier join
 */
class MeetingManager {
  constructor() {
    // Fen\u00EAtre d'acc\u00E8s avant l'heure programm\u00E9e (15 minutes)
    this.ACCESS_WINDOW_BEFORE_MS = 15 * 60 * 1000;

    // Code unique d\u00E9j\u00E0 utilis\u00E9s (\u00E9viter collisions)
    this.usedCodes = new Set();

    // Map en RAM pour les timers de transition scheduled\u2192live
    this.scheduleTimers = new Map();
  }

  normalizeCode(code) {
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
  }

  /**
   * =========================================================
   *   G\u00C9N\u00C9RER UN CODE COURT UNIQUE
   * =========================================================
   *
   * G\u00E9n\u00E8re un code court de 9 caract\u00E8res (format: XXX-XXX-XXX)
   * Utilise crypto.randomBytes (cryptographiquement s\u00E9curis\u00E9)
   * Caract\u00E8res sans ambigu\u00EFt\u00E9 : pas de 0/O/1/I
   *
   * @returns {string} Code unique (ex: "ABC-123-XYZ")
   */
  _generateCode() {
    const chars = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ"; // 32 caract\u00E8res, sans 0/O/1/I
    let code;
    let attempts = 0;
    const maxAttempts = 100;

    do {
      // 9 octets al\u00E9atoires cryptographiquement s\u00FBrs : 1 octet par caract\u00E8re
      const bytes = crypto.randomBytes(9);
      const parts = [];
      for (let i = 0; i < 3; i++) {
        let part = "";
        for (let j = 0; j < 3; j++) {
          // Modulo 32 : sans biais notable car 256 % 32 === 0
          part += chars.charAt(bytes[i * 3 + j] % chars.length);
        }
        parts.push(part);
      }
      code = parts.join("-");
      attempts++;
      
      // V\u00E9rifier dans le set local (optimisation)
      if (!this.usedCodes.has(code)) {
        this.usedCodes.add(code);
        return code;
      }
    } while (attempts < maxAttempts);

    throw new Error("Impossible de g\u00E9n\u00E9rer un code unique apr\u00E8s 100 tentatives");
  }

  /**
   * =========================================================
   *   CR\u00C9ER UNE R\u00C9UNION
   * =========================================================
   *
   * Cr\u00E9e une nouvelle r\u00E9union planifi\u00E9e et la persiste dans Firestore
   *
   * @param {object} params - Param\u00E8tres de la r\u00E9union
   * @param {string} params.title - Titre de la r\u00E9union
   * @param {number} params.scheduledAt - Timestamp de l'heure programm\u00E9e
   * @param {number} params.durationMin - Dur\u00E9e en minutes
   * @param {boolean} params.isVideo - true = vid\u00E9o, false = audio
   * @param {string} params.createdBy - ID du cr\u00E9ateur (host)
   * @param {Array<string>} params.participants - Liste des participants invit\u00E9s
   * @returns {Promise<object>} R\u00E9union cr\u00E9\u00E9e avec meetingId, code, link
   */
  async create({ title, description, scheduledAt, durationMin, isVideo, createdBy, participants, accessPolicy, isInstant }) {
    // Validation des param\u00E8tres
    if (!title || title.trim().length === 0) {
      return { success: false, reason: "Le titre est requis" };
    }

    if (title.length > 100) {
      return { success: false, reason: "Le titre ne peut pas d\u00E9passer 100 caract\u00E8res" };
    }

    if (description && description.length > 500) {
      return { success: false, reason: "La description ne peut pas d\u00E9passer 500 caract\u00E8res" };
    }

    // Validation de la date: doit \u00EAtre dans le futur OU dans les 5 derni\u00E8res secondes (r\u00E9union imm\u00E9diate)
    const now = Date.now();
    if (!scheduledAt || (scheduledAt <= now - 5000 && scheduledAt < now + 60000)) {
      return { success: false, reason: "L'heure doit \u00EAtre dans le futur (au moins 1 minute)" };
    }

    if (!durationMin || durationMin < 15 || durationMin > 480) {
      return { success: false, reason: "La dur\u00E9e doit \u00EAtre entre 15 et 480 minutes" };
    }

    if (participants && (!Array.isArray(participants) || participants.length > 14)) {
      return { success: false, reason: "Maximum 14 participants" };
    }
    
    const meetingId = `meeting_${Date.now()}_${createdBy}`;
    const code = await this._generateCode();
    const endsAt = scheduledAt + (durationMin * 60 * 1000);
    const link = `https://app-appel.onrender.com/join/${code}`;

    const meeting = {
      meetingId,
      code,
      title: title.trim(),
      description: description ? description.trim() : "",
      scheduledAt,
      durationMin,
      endsAt,
      isVideo: !!isVideo,
      createdBy,
      participants: participants || [],
      status: "scheduled",
      roomId: null,
      waitingUsers: [],
      accessPolicy: accessPolicy || "direct", // "direct" ou "approval"
      // Reunion instantanee : scheduledAt ne constitue PAS une heure d'ouverture
      // decidee par l'hote. Les invites approuves attendent le demarrage de
      // l'hote au lieu d'ouvrir eux-memes la salle live a scheduledAt.
      isInstant: !!isInstant,
      pendingRequests: [], // Demandes d'acc\u00E8s en attente
      approvedUsers: [], // Users d\u00E9j\u00E0 approuv\u00E9s (reconnexion)
      createdAt: Date.now(),
      link,
      success: true,
    };

    // Persister dans Firestore
    await db.collection("meetings").doc(meetingId).set(meeting);

    // Programmer les notifications de rappel
    this._scheduleMeetingNotifications(meetingId, scheduledAt, participants || []);

    console.log(`\uD83D\uDCC5 R\u00E9union cr\u00E9\u00E9e: ${meetingId} avec code ${code}`);

    return meeting;
  }

  /**
   * =========================================================
   *   PROGRAMMER LES NOTIFICATIONS DE RAPPEL
   * =========================================================
   */
  _scheduleMeetingNotifications(meetingId, scheduledAt, participants) {
    const reminderTime = scheduledAt - (10 * 60 * 1000); // 10 min avant
    const now = Date.now();
    
    // Rappel T-10 min
    if (reminderTime > now) {
      safeSetTimeout(async () => {
        try {
        const doc = await db.collection("meetings").doc(meetingId).get();
        if (doc.exists && doc.data().status === "scheduled") {
          const meeting = doc.data();
          const message = {
            type: "meeting-reminder",
            meetingId,
            code: meeting.code,
            title: meeting.title,
            scheduledAt: meeting.scheduledAt,
          };

          for (const userId of participants) {
            const user = users.get(userId);
            if (user?.pushToken) {
              await envoyerNotificationPush(
                user.pushToken,
                "Rappel de r\u00E9union",
                `${meeting.title} commence dans 10 minutes`,
                meeting.code,
                null,
                false,
                null,
                "meeting-reminder"
              );
            }
          }
        }
        } catch (error) {
          console.error(`\u274C Erreur notification rappel ${meetingId} :`, error);
        }
      }, reminderTime - now);
    }
    
    // Notification "commence maintenant" \u00E0 l'heure H
    if (scheduledAt > now) {
      safeSetTimeout(async () => {
        try {
        const doc = await db.collection("meetings").doc(meetingId).get();
        if (doc.exists && doc.data().status === "scheduled") {
          const meeting = doc.data();
          const message = {
            type: "meeting-start",
            meetingId,
            code: meeting.code,
            title: meeting.title,
          };

          for (const userId of participants) {
            const user = users.get(userId);
            if (user?.pushToken) {
              await envoyerNotificationPush(
                user.pushToken,
                "R\u00E9union en cours",
                `${meeting.title} commence maintenant`,
                meeting.code,
                null,
                false,
                null,
                "meeting-start"
              );
            }
          }
        }
        } catch (error) {
          console.error(`\u274C Erreur notification d\u00E9marrage ${meetingId} :`, error);
        }
      }, scheduledAt - now);
    }
  }

  /**
   * =========================================================
   *   ENVOYER MEETING-ENDED \u00C0 TOUS LES PARTICIPANTS
   * =========================================================
   */
  async _sendMeetingEnded(meetingId, reason) {
    const doc = await db.collection("meetings").doc(meetingId).get();
    if (!doc.exists) return;
    
    const meeting = doc.data();
    const message = {
      type: "meeting-ended",
      meetingId,
      reason,
    };
    
    // Envoyer \u00E0 tous les participants enregistr\u00E9s
    for (const userId of meeting.participants) {
      const user = users.get(userId);
      if (user?.ws && user.ws.readyState === WebSocket.OPEN) {
        user.ws.send(JSON.stringify(message));
      }
    }
  }

  /**
   * =========================================================
   *   R\u00C9CUP\u00C9RER UNE R\u00C9UNION PAR CODE
   * =========================================================
   *
   * @param {string} code - Code de la r\u00E9union (normalis\u00E9 : majuscules, sans tirets)
   * @returns {Promise<object|null>} R\u00E9union ou null si introuvable
   */
  async getByCode(code) {
    const normalizedCode = this.normalizeCode(code);
    const normalizedDigits = normalizedCode.replace(/-/g, "");
    const candidateCodes = [...new Set([
      normalizedCode,
      normalizedDigits,
      code ? String(code).trim() : "",
      code ? String(code).trim().toUpperCase() : "",
    ].filter(Boolean))];

    // Utiliser une requ\u00EAte where pour optimiser (n\u00E9cessite un index Firestore sur 'code')
    // Fallback: si la requ\u00EAte \u00E9choue, utiliser la m\u00E9thode get() compl\u00E8te
    try {
      for (const candidate of candidateCodes) {
        const snapshot = await db.collection("meetings").where("code", "==", candidate).limit(1).get();
        if (!snapshot.empty) {
          const doc = snapshot.docs[0];
          return { id: doc.id, ...doc.data() };
        }
      }
    } catch (error) {
      console.warn("\u26A0\uFE0F Index Firestore sur 'code' manquant, utilisation du fallback");
    }

    try {
      const snapshot = await db.collection("meetings").get();
      const doc = snapshot.docs.find((d) => {
        const currentCode = d.data().code;
        if (!currentCode) return false;
        return this.normalizeCode(currentCode).replace(/-/g, "") === normalizedDigits;
      });
      if (doc) {
        return { id: doc.id, ...doc.data() };
      }
    } catch (error) {
      console.error("\u274C Erreur fallback getByCode:", error);
    }

    return null;
  }

  async _addWaitingUser(meetingId, userId) {
    // arrayUnion : atomique \u2014 deux arriv\u00E9es simultan\u00E9es ne s'\u00E9crasent plus
    // (pr\u00E9c\u00E9demment read-modify-write \u2192 lost update, un utilisateur pouvait
    // dispara\u00EEtre de la liste et ne jamais \u00EAtre int\u00E9gr\u00E9 \u00E0 la salle live).
    await db.collection("meetings").doc(meetingId).update({
      waitingUsers: FieldValue.arrayUnion(userId),
    });
  }

  async _removeWaitingUser(meetingId, userId) {
    await db.collection("meetings").doc(meetingId).update({
      waitingUsers: FieldValue.arrayRemove(userId),
    });
  }

  async _addPendingRequest(meetingId, userId) {
    const meetingDoc = await db.collection("meetings").doc(meetingId).get();
    if (!meetingDoc.exists) return;

    const current = meetingDoc.data();
    const pendingRequests = Array.isArray(current.pendingRequests) ? current.pendingRequests.filter(Boolean) : [];

    // V\u00E9rifier si d\u00E9j\u00E0 en attente (la liste contient des objets, impossible avec arrayUnion)
    if (pendingRequests.some(req => req.userId === userId)) {
      return;
    }

    await db.collection("meetings").doc(meetingId).update({
      pendingRequests: FieldValue.arrayUnion({
        userId,
        requestedAt: Date.now(),
      }),
    });
  }

  async _removePendingRequest(meetingId, userId) {
    const meetingDoc = await db.collection("meetings").doc(meetingId).get();
    if (!meetingDoc.exists) return;

    const current = meetingDoc.data();
    const pendingRequests = Array.isArray(current.pendingRequests) ? current.pendingRequests.filter(Boolean) : [];
    const requestToRemove = pendingRequests.find((req) => req.userId === userId);
    if (!requestToRemove) return;

    await db.collection("meetings").doc(meetingId).update({
      pendingRequests: FieldValue.arrayRemove(requestToRemove),
    });
  }

  async _notifyHostOfPendingRequest(meetingId, userId, hostId, title) {
    const displayName = typeof getUserDisplayName === "function" ? getUserDisplayName(userId) : userId;
    const hostUser = users.get(hostId);
    if (hostUser?.ws && hostUser.ws.readyState === WebSocket.OPEN) {
      hostUser.ws.send(JSON.stringify({
        type: "meeting-pending-request",
        meetingId,
        userId,
        title,
        displayName,
      }));
      console.log(`\uD83D\uDCC5 Notification de demande d'acc\u00E8s envoy\u00E9e \u00E0 l'h\u00F4te ${hostId}`);
    }
    // NOTIFICATION PUSH ANDROID : l'h\u00F4te n'est peut-\u00EAtre PAS connect\u00E9 (pas
    // encore d\u00E9marr\u00E9 la r\u00E9union, app ferm\u00E9e) \u2014 sinon la demande restait
    // invisible jusqu'\u00E0 sa connexion. Best-effort, jamais bloquant.
    try {
      if (hostUser?.pushToken) {
        await envoyerNotificationPush(
          hostUser.pushToken,
          "Demande d'acc\u00E8s \u00E0 la r\u00E9union",
          `${displayName} demande \u00E0 rejoindre \u00AB ${title || "R\u00E9union"} \u00BB`,
          null,
          null,
          false,
          null,
          "meeting-pending-request",
        );
        console.log(`\uD83D\uDCC5 Push demande d'acc\u00E8s envoy\u00E9 \u00E0 l'h\u00F4te ${hostId}`);
      }
    } catch (error) {
      console.warn("\u26A0\uFE0F Push demande d'acc\u00E8s impossible :", error.message);
    }
  }

  /**
   * RATTRAPAGE : renvoyer \u00E0 l'h\u00F4te TOUTES les demandes stock\u00E9es dans
   * Firestore (pendingRequests). L'h\u00F4te peut se connecter ou d\u00E9marrer la
   * r\u00E9union longtemps apr\u00E8s les demandes : elles ne doivent jamais \u00EAtre
   * perdues. Appel\u00E9 quand l'h\u00F4te rejoint sa r\u00E9union / force-start /
   * arrive en salle d'attente.
   */
  async _deliverPendingRequestsToHost(ws, meetingId) {
    try {
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      const doc = await db.collection("meetings").doc(meetingId).get();
      if (!doc.exists) return;
      const meetingData = doc.data();
      if (meetingData.createdBy !== ws.userId) return; // h\u00F4te uniquement
      const pendingRequests = Array.isArray(meetingData.pendingRequests)
        ? meetingData.pendingRequests.filter(Boolean)
        : [];
      if (!pendingRequests.length) return;
      ws.send(JSON.stringify({
        type: "meeting-pending-requests",
        meetingId,
        title: meetingData.title || "R\u00E9union",
        requests: pendingRequests.map((req) => ({
          userId: req.userId,
          requestedAt: req.requestedAt || null,
          displayName: typeof getUserDisplayName === "function" ? getUserDisplayName(req.userId) : req.userId,
        })),
      }));
      console.log(`\uD83D\uDCC5 Rattrapage : ${pendingRequests.length} demande(s) en attente renvoy\u00E9e(s) \u00E0 l'h\u00F4te`);
    } catch (error) {
      console.warn("\u26A0\uFE0F Rattrapage demandes en attente impossible :", error.message);
    }
  }

  async _notifyWaitingUsersStarted(meetingId, roomId, title, isVideo, excludeUserId = null, waitingUsersParam = null) {
    const room = roomManager.rooms.get(roomId);

    // Utiliser la liste pass\u00E9e en param\u00E8tre si disponible, sinon la lire depuis Firestore
    let waitingUsers = waitingUsersParam;
    if (!waitingUsers) {
      const meetingDoc = await db.collection("meetings").doc(meetingId).get();
      if (!meetingDoc.exists) return;

      const meeting = meetingDoc.data();
      waitingUsers = Array.isArray(meeting.waitingUsers) ? meeting.waitingUsers.filter(Boolean) : [];
    }

    // Lire la politique d'acc\u00E8s
    const meetingSnap = await db.collection("meetings").doc(meetingId).get();
    const meetingData = meetingSnap.exists ? meetingSnap.data() : {};
    const needsApproval = meetingData.accessPolicy === "approval";

    // Pr\u00E9parer la map des notifications pour Firestore
    const notifiedUsers = {};
    for (const waitingUserId of waitingUsers) {
      if (excludeUserId && waitingUserId === excludeUserId) continue;

      // Mode approbation : les invit\u00E9s NON approuv\u00E9s ne sont PAS auto-join \u2014
      // on demande l'accord de l'h\u00F4te. Ceux D\u00C9J\u00C0 approuv\u00E9s (ex: accept\u00E9s avant
      // le d\u00E9marrage pendant qu'ils patientaient en salle d'attente) rejoignent
      // directement la salle live, sans nouvelle demande ni notification.
      const approvedUsersNow = Array.isArray(meetingData.approvedUsers) ? meetingData.approvedUsers.filter(Boolean) : [];
      if (needsApproval && !approvedUsersNow.includes(waitingUserId)) {
        await this._addPendingRequest(meetingId, waitingUserId);
        await this._notifyHostOfPendingRequest(meetingId, waitingUserId, meetingData.createdBy || excludeUserId, title);
        const user = users.get(waitingUserId);
        if (user?.ws && user.ws.readyState === WebSocket.OPEN) {
          user.ws.send(JSON.stringify({
            type: "meeting-pending-approval",
            meetingId,
            reason: "En attente d'approbation de l'h\u00F4te",
          }));
        }
        notifiedUsers[waitingUserId] = true;
        continue;
      }

      // Mode direct : rejoindre imm\u00E9diatement la salle live
      if (room) {
        // Leave this meeting's waiting room before adding the participant live.
        const waitingRoomId = `room_waiting_${meetingId}`;
        const waitingRoom = roomManager.rooms.get(waitingRoomId);
        if (waitingRoom?.participants.has(waitingUserId)) {
          roomManager.leave(waitingRoomId, waitingUserId);
        }
        roomManager.join(roomId, waitingUserId);
        // V\u00E9rifier le r\u00E9sultat r\u00E9el du join : sans cela, un utilisateur occup\u00E9
        // ou une salle pleine recevait meeting-joined sans \u00EAtre dans la salle
        // (\u00E9cran "Connexion..." fig\u00E9).
        if (!room.participants.has(waitingUserId)) {
          notifiedUsers[waitingUserId] = false;
          continue;
        }
      }

      const user = users.get(waitingUserId);
      if (user?.ws && user.ws.readyState === WebSocket.OPEN) {
        const meetingSfu = meetingSfuInfo(meetingData, meetingId, roomId, waitingUserId);
        user.ws.send(JSON.stringify({
          type: "meeting-joined",
          meetingId,
          roomId,
          isVideo,
          title,
          code: meetingData.code,
          createdBy: excludeUserId,
          ...(meetingSfu ? { sfu: meetingSfu } : {}),
        }));
        notifiedUsers[waitingUserId] = true;
      } else {
        notifiedUsers[waitingUserId] = false;
      }
    }

    // Mettre \u00E0 jour Firestore avec le statut de notification
    await db.collection("meetings").doc(meetingId).update({
      waitingUsers: [],
      notifiedUsers: notifiedUsers,
      roomId: roomId,
      status: "live"
    });

    // Ne vider waitingUsers que si on ne l'a pas d\u00E9j\u00E0 fait dans forceStart
    if (!waitingUsersParam) {
      await db.collection("meetings").doc(meetingId).update({ waitingUsers: [] });
    }
  }

  /**
   * =========================================================
   *   D\u00C9MARRER FORC\u00C9MENT UNE R\u00C9UNION (CR\u00C9ATEUR)
   * =========================================================
   *
   * Permet au cr\u00E9ateur de d\u00E9marrer la r\u00E9union avant l'heure programm\u00E9e
   * (comme Google Meet)
   *
   * IMPORTANT : Recalculate endsAt = now + duration (Google Meet behaviour)
   *
   * @param {string} code - Code de la r\u00E9union
   * @param {string} userId - ID du cr\u00E9ateur
   * @returns {Promise<object>} R\u00E9sultat
   */
  async forceStart(code, userId) {
    const meeting = await this.getByCode(code);

    if (!meeting) {
      return { success: false, reason: "Code invalide" };
    }

    if (meeting.createdBy !== userId) {
      return { success: false, reason: "Non autoris\u00E9" };
    }

    if (meeting.status === "cancelled") {
      return { success: false, reason: "R\u00E9union annul\u00E9e" };
    }

    if (meeting.status === "ended") {
      return { success: false, reason: "R\u00E9union termin\u00E9e" };
    }

    if (meeting.status === "live" && meeting.roomId) {
      // D\u00E9j\u00E0 live, retourner la salle existante
      return {
        success: true,
        meetingId: meeting.id,
        roomId: meeting.roomId,
        isVideo: meeting.isVideo,
        title: meeting.title,
        code: meeting.code,
        createdBy: meeting.createdBy,
        
      };
    }

    // Recalculer endsAt = maintenant + dur\u00E9e (comportement Google Meet)
    const newEndsAt = Date.now() + (meeting.durationMin * 60 * 1000);

    // Sauvegarder la liste des utilisateurs en attente AVANT de la vider
    const meetingDoc = await db.collection("meetings").doc(meeting.id).get();
    const currentMeeting = meetingDoc.data();
    const waitingUsers = Array.isArray(currentMeeting.waitingUsers) ? currentMeeting.waitingUsers.filter(Boolean) : [];

    // Cr\u00E9er la salle live imm\u00E9diatement comme une vraie salle de r\u00E9union vide,
    // puis ajouter explicitement l'h\u00F4te pour \u00E9viter le cas o\u00F9 la r\u00E9union est cr\u00E9\u00E9e
    // sans participant malgr\u00E9 des personnes d\u00E9j\u00E0 en attente.
    const room = roomManager.createMeetingRoom(meeting.id, meeting.isVideo, newEndsAt);
    roomManager.leaveUserFromOtherRooms(userId, room.roomId);
    roomManager.join(room.roomId, userId);

    // Mettre \u00E0 jour Firestore avec le nouveau endsAt
    await db.collection("meetings").doc(meeting.id).update({
      status: "live",
      roomId: room.roomId,
      endsAt: newEndsAt,
      waitingUsers: [],
    });

    await this._removeWaitingUser(meeting.id, userId);
    // NOTE : notifyWaitingMusicStopped + _notifyWaitingUsersStarted +
    // meeting-host-started sont ex\u00E9cut\u00E9s APR\u00C8S l'envoi de la r\u00E9ponse
    // meeting-joined \u00E0 l'h\u00F4te (postJoin ci-dessous) \u2014 sinon les invit\u00E9s
    // basculent dans la salle live pendant que le client de l'h\u00F4te n'a pas
    // encore de groupRoomId : ses signaux WebRTC sont jet\u00E9s et il reste
    // hors connexion (les invit\u00E9s, eux, se connectent entre eux).

    console.log(`\uD83D\uDCC5 R\u00E9union ${meeting.id} d\u00E9marr\u00E9e manuellement (salle ${room.roomId}), fin \u00E0 ${new Date(newEndsAt).toISOString()}`);

    // Le transfert des utilisateurs en attente vers la salle live n'est PAS
    // ex\u00E9cut\u00E9 ici : la r\u00E9ponse meeting-joined doit d'abord atteindre l'h\u00F4te
    // (voir handoffWaitingUsers et le handler meeting-force-start).
    return {
      success: true,
      meetingId: meeting.id,
      roomId: room.roomId,
      isVideo: meeting.isVideo,
      title: meeting.title,
      code: meeting.code,
      createdBy: meeting.createdBy,
      // Ex\u00E9cut\u00E9 par le handler UNIQUEMENT APR\u00C8S l'envoi de la r\u00E9ponse \u00E0 l'h\u00F4te
      postJoin: {
        meetingId: meeting.id,
        roomId: room.roomId,
        isVideo: meeting.isVideo,
        title: meeting.title,
        accessPolicy: currentMeeting.accessPolicy || meeting.accessPolicy,
        waitingUsers,
      },
    };
  }

  /**
   * =========================================================
   *   TRANSFERT DE LA SALLE D'ATTENTE VERS LA SALLE LIVE
   * =========================================================
   *
   * \u00C0 appeler UNIQUEMENT APR\u00C8S que la r\u00E9ponse meeting-joined a \u00E9t\u00E9 envoy\u00E9e
   * \u00E0 l'h\u00F4te (ordre critique) : sinon les invit\u00E9s basculent dans la salle
   * live et d\u00E9marrent leur maillage WebRTC pendant que le client de l'h\u00F4te
   * n'a pas encore de groupRoomId \u2014 ses signaux sont jet\u00E9s et il reste
   * hors connexion (les invit\u00E9s, eux, se connectent entre eux).
   *
   * @param {object} postJoin - { meetingId, roomId, isVideo, title, accessPolicy, waitingUsers }
   * @param {string} hostUserId - ID de l'h\u00F4te
   */
  async handoffWaitingUsers(postJoin, hostUserId) {
    const { meetingId, roomId, isVideo, title, accessPolicy, waitingUsers } = postJoin;
    try {
      // 1) Arr\u00EAter la musique d'attente chez tout le monde
      notifyWaitingMusicStopped(meetingId, waitingUsers, hostUserId);

      // 2) Notifier et/ou int\u00E9grer les utilisateurs en attente
      //    (mode direct: les rejoint ; mode approval: demandes en attente)
      await this._notifyWaitingUsersStarted(meetingId, roomId, title, isVideo, hostUserId, waitingUsers);

      // 3) Filet de s\u00E9curit\u00E9 pour anciens clients : "l'h\u00F4te a d\u00E9marr\u00E9"
      if (accessPolicy !== "approval") {
        // SFU au besoin (r\u00E9union > 6) : lire les invit\u00E9s pr\u00E9vus.
        let sfuMeetingInfo = null;
        try {
          const sfuMeetingDoc = await db.collection("meetings").doc(meetingId).get();
          sfuMeetingInfo = sfuMeetingDoc.exists ? sfuMeetingDoc.data() : null;
        } catch (error) { /* best effort */ }
        for (const waitingUserId of waitingUsers) {
          const user = users.get(waitingUserId);
          if (user?.ws && user.ws.readyState === WebSocket.OPEN) {
            const meetingSfuFallback = sfuMeetingInfo
              ? meetingSfuInfo(sfuMeetingInfo, meetingId, roomId, waitingUserId)
              : null;
            user.ws.send(JSON.stringify({
              type: "meeting-host-started",
              meetingId,
              roomId,
              hostId: hostUserId,
              title,
              isVideo,
              ...(meetingSfuFallback ? { sfu: meetingSfuFallback } : {}),
            }));
          }
        }
      }
    } catch (error) {
      console.error(`\u274C Erreur transfert salle d'attente -> live (${meetingId}) :`, error);
    }
  }

  /**
   * =========================================================
   *   REJOINDRE UNE R\u00C9UNION
   * =========================================================
   *
   * Valide l'acc\u00E8s \u00E0 une r\u00E9union et ouvre la salle live si n\u00E9cessaire
   *
   * VALIDATIONS :
   * - La r\u00E9union doit exister
   * - Statut doit \u00EAtre scheduled ou live
   * - Doit \u00EAtre dans la fen\u00EAtre d'acc\u00E8s (15 min avant \u2192 endsAt)
   *
   * TRANSITION :
   * - Si status=scheduled et dans la fen\u00EAtre \u2192 passer \u00E0 live, cr\u00E9er salle RoomManager
   * - Si status=live \u2192 retourner roomId existant (recr\u00E9er salle si n'existe pas en RAM)
   *
   * @param {string} code - Code de la r\u00E9union
   * @param {string} userId - ID de l'utilisateur qui rejoint
   * @returns {Promise<object>} R\u00E9sultat (waiting, joined, error)
   */
  async join(code, userId) {
    const normalizedCode = this.normalizeCode(code);
    const meeting = await this.getByCode(normalizedCode);

    if (!meeting) {
      return { success: false, reason: "Code invalide" };
    }

    if (meeting.status === "cancelled") {
      return { success: false, reason: "R\u00E9union annul\u00E9e" };
    }

    if (meeting.status === "ended") {
      return { success: false, reason: "R\u00E9union termin\u00E9e" };
    }

    // SALLE VERROUILLEE : quand l'hote verrouille la reunion en cours, plus
    // personne ne peut la rejoindre (meme un utilisateur deja approuve).
    // L'hote lui-meme passe toujours : il doit pouvoir rouvrir sa propre salle.
    if (meeting.locked === true && meeting.createdBy !== userId) {
      return { success: false, reason: "La r\u00E9union est verrouill\u00E9e par l'h\u00F4te" };
    }

    const now = Date.now();
    const meetingStart = meeting.scheduledAt;

    console.log(`\uD83D\uDCC5 [MEETING] join() - code: ${code}, userId: ${userId}`);
    console.log(`\uD83D\uDCC5 [MEETING] - scheduledAt: ${new Date(meeting.scheduledAt).toISOString()}`);
    console.log(`\uD83D\uDCC5 [MEETING] - now: ${new Date(now).toISOString()}`);
    console.log(`\uD83D\uDCC5 [MEETING] - status: ${meeting.status}`);
    console.log(`\uD83D\uDCC5 [MEETING] - isCreator: ${meeting.createdBy === userId}`);

    const isCreator = meeting.createdBy === userId;
    const canStartEarly = isCreator && now < meetingStart;
    const approvedUsers = Array.isArray(meeting.approvedUsers) ? meeting.approvedUsers : [];
    const isApproved = approvedUsers.includes(userId);

    // Trop tard : r\u00E9union expir\u00E9e
    if (now > meeting.endsAt) {
      await this._updateStatus(meeting.id, "ended");
      return { success: false, reason: "R\u00E9union expir\u00E9e" };
    }

    // Politique d'approbation : TOUJOURS avant la salle d'attente / join live
    // (sauf h\u00F4te et utilisateurs d\u00E9j\u00E0 approuv\u00E9s)
    if (meeting.accessPolicy === "approval" && !isCreator && !isApproved) {
      await this._addPendingRequest(meeting.id, userId);
      await this._notifyHostOfPendingRequest(meeting.id, userId, meeting.createdBy, meeting.title);
      console.log(`\uD83D\uDCC5 [MEETING] - Demande d'approbation pour ${userId}`);
      return {
        success: false,
        status: "pending_approval",
        reason: "En attente d'approbation de l'h\u00F4te",
        meetingId: meeting.id,
        title: meeting.title,
      };
    }

    // R\u00C9UNION D\u00C9J\u00C0 LIVE : rejoindre DIRECTEMENT la salle en cours, JAMAIS la
    // salle d'attente. Cas principal : l'h\u00F4te a d\u00E9marr\u00E9 en avance, et un
    // participant arrive alors que l'heure programm\u00E9e n'est pas encore
    // atteinte \u2014 l'ancien code le renvoyait en salle d'attente jusqu'\u00E0
    // scheduledAt alors que la r\u00E9union tournait d\u00E9j\u00E0.
    if (meeting.status === "live" && meeting.roomId && now <= meeting.endsAt) {
      let room = roomManager.rooms.get(meeting.roomId);
      if (!room) {
        console.log(`\uD83D\uDCC5 Salle ${meeting.roomId} introuvable en RAM, recr\u00E9ation...`);
        room = roomManager.createMeetingRoom(meeting.id, meeting.isVideo, meeting.endsAt);
      }
      // Quitter la salle d'attente \u00E9ventuelle (arriv\u00E9 avant l'h\u00F4te)
      roomManager.leaveUserFromOtherRooms(userId, meeting.roomId);
      const joinedNow = roomManager.join(meeting.roomId, userId);
      if (!joinedNow) {
        return { success: false, reason: "Salle pleine ou utilisateur occup\u00E9" };
      }
      // Nettoyer la liste d'attente Firestore (non bloquant)
      db.collection("meetings").doc(meeting.id).update({
        waitingUsers: FieldValue.arrayRemove(userId),
      }).catch((error) => console.warn("\u26A0\uFE0F Purge waitingUsers:", error.message));
      console.log(`\uD83D\uDCC5 R\u00E9union ${meeting.id} d\u00E9j\u00E0 live : ${userId} rejoint directement la salle`);
      return {
        success: true,
        meetingId: meeting.id,
        roomId: room.roomId,
        isVideo: meeting.isVideo,
        title: meeting.title,
        code: meeting.code,
        createdBy: meeting.createdBy,
      };
    }

    // TROP T\u00D4T (mode direct uniquement, ou d\u00E9j\u00E0 approuv\u00E9) : salle d'attente
    if (now < meetingStart && !isCreator) {
      const waitTimeMs = meetingStart - now;
      const waitTimeMin = Math.ceil(waitTimeMs / 60000);
      await this._addWaitingUser(meeting.id, userId);
      // Salle temporaire r?serv?e aux visiteurs; son identifiant n'est jamais
      // transmis ? l'h?te, qui ne peut donc pas voir leurs flux vid?o.
      const waitingRoomId = `room_waiting_${meeting.id}`;
      if (!roomManager.rooms.has(waitingRoomId)) {
        roomManager.rooms.set(waitingRoomId, { roomId: waitingRoomId, creatorId: null, isVideo: meeting.isVideo, isMeeting: true, isWaitingRoom: true, createdAt: now, endsAt: meeting.endsAt, participants: new Map() });
      }
      console.log(`\uD83D\uDCC5 [MEETING] - En attente de d\u00E9marrage : ${waitTimeMin}min restantes`);
      return {
        success: false,
        status: "waiting",
        reason: "R\u00E9union pas encore commenc\u00E9e",
        isInstant: !!meeting.isInstant,
        waitTimeMs,
        waitTimeMin,
        scheduledAt: meeting.scheduledAt,
        code: meeting.code,
        meetingId: meeting.id,
        code: meeting.code,
        createdBy: meeting.createdBy,
        serverNow: now,
        opensAt: meetingStart,
        startsAt: meetingStart,
        waitingRoomId,
        isVideo: meeting.isVideo,
        title: meeting.title,
        createdBy: meeting.createdBy,
      };
    }

    // Dans la fen\u00EAtre d'acc\u00E8s : ouvrir ou utiliser la salle live
    if (meeting.status === "scheduled") {
      // Si le cr\u00E9ateur d\u00E9marre t\u00F4t, recalculer endsAt
      let finalEndsAt = meeting.endsAt;
      if (canStartEarly) {
        finalEndsAt = Date.now() + (meeting.durationMin * 60 * 1000);
        console.log(`\uD83D\uDCC5 Cr\u00E9ateur d\u00E9marre t\u00F4t, endsAt recalcul\u00E9 \u00E0 ${new Date(finalEndsAt).toISOString()}`);
      }

      // Sauvegarder la liste des utilisateurs en attente AVANT de la vider
      const waitingUsers = Array.isArray(meeting.waitingUsers) ? meeting.waitingUsers.filter(Boolean) : [];

      // D\u00E9terminer le roomId de mani\u00E8re d\u00E9terministe
      const roomId = `room_meeting_${meeting.id}`;

      // R\u00E9servation du roomId dans Firestore via transaction
      const roomRef = db.collection("meetings").doc(meeting.id);

      let room;
      await db.runTransaction(async (transaction) => {
        const freshMeeting = await transaction.get(roomRef);
        if (!freshMeeting.exists) {
          throw "R\u00E9union introuvable";
        }

        const freshData = freshMeeting.data();

        // Si quelqu'un d'autre a d\u00E9j\u00E0 cr\u00E9\u00E9 la salle, l'utiliser
        if (freshData.status === "live" && freshData.roomId) {
          const existingRoom = roomManager.rooms.get(freshData.roomId);
          if (existingRoom) {
            room = existingRoom;
            console.log(`\uD83D\uDCC5 Salle existante r\u00E9utilis\u00E9e: ${freshData.roomId}`);
            return;
          }
        }

        // Cr\u00E9er la salle vide pour r\u00E9union et forcer l'ajout du cr\u00E9ateur dans la salle
        // afin de garantir que le host voit bien la r\u00E9union ouverte et que les participants
        // en attente soient ensuite correctement ajout\u00E9s \u00E0 la salle live.
        room = roomManager.createMeetingRoom(meeting.id, meeting.isVideo, finalEndsAt);
        roomManager.leaveUserFromOtherRooms(userId, room.roomId);
        roomManager.join(room.roomId, userId);

        // Mettre \u00E0 jour Firestore dans la transaction
        transaction.update(roomRef, {
          status: "live",
          roomId: room.roomId,
          endsAt: finalEndsAt,
          waitingUsers: [],
        });
      }).catch((error) => {
        console.error(`\u274C Erreur transaction Firestore:`, error);
        throw error;
      });

      // NOTE : le transfert des utilisateurs en attente (musique stop,
      // _notifyWaitingUsersStarted) est diff\u00E9r\u00E9 au handler via postJoin :
      // la r\u00E9ponse meeting-joined doit d'abord atteindre le demandeur.
      await this._removeWaitingUser(meeting.id, userId);
      console.log(`\uD83D\uDCC5 R\u00E9union ${meeting.id} pass\u00E9e \u00E0 live (salle ${room.roomId})`);

      return {
        success: true,
        meetingId: meeting.id,
        roomId: room.roomId,
        isVideo: meeting.isVideo,
        title: meeting.title,
        code: meeting.code,
        createdBy: meeting.createdBy,
        // Ex\u00E9cut\u00E9 par le handler UNIQUEMENT APR\u00C8S l'envoi de la r\u00E9ponse
        postJoin: {
          meetingId: meeting.id,
          roomId: room.roomId,
          isVideo: meeting.isVideo,
          title: meeting.title,
          accessPolicy: meeting.accessPolicy || "direct",
          waitingUsers,
        },
      };
    }

    // Status d\u00E9j\u00E0 live : v\u00E9rifier si la salle existe en RAM
    if (meeting.status === "live" && meeting.roomId) {
      // V\u00E9rifier si endsAt est d\u00E9pass\u00E9
      if (now > meeting.endsAt) {
        await this._updateStatus(meeting.id, "ended");
        return { success: false, reason: "R\u00E9union expir\u00E9e" };
      }
      
      let room = roomManager.rooms.get(meeting.roomId);
      
      // Si la salle n'existe pas en RAM (red\u00E9marrage serveur), la recr\u00E9er
      if (!room) {
        console.log(`\uD83D\uDCC5 Salle ${meeting.roomId} introuvable en RAM, recr\u00E9ation...`);
        room = roomManager.createMeetingRoom(meeting.id, meeting.isVideo, meeting.endsAt);
        // roomId est d\u00E9j\u00E0 dans Firestore, pas besoin de mettre \u00E0 jour
      }
      
      return {
        success: true,
        meetingId: meeting.id,
        roomId: room.roomId,
        isVideo: meeting.isVideo,
        title: meeting.title,
        code: meeting.code,
        createdBy: meeting.createdBy,
      };
    }

    return { success: false, reason: "\u00C9tat invalide" };
  }

  /**
   * =========================================================
   *   ANNULER UNE R\u00C9UNION
   * =========================================================
   *
   * Annule une r\u00E9union (r\u00E9serv\u00E9 \u00E0 l'h\u00F4te)
   *
   * @param {string} meetingId - ID de la r\u00E9union
   * @param {string} userId - ID de l'utilisateur qui demande l'annulation
   * @returns {Promise<object>} R\u00E9sultat
   */
  async cancel(meetingId, userId) {
    const doc = await db.collection("meetings").doc(meetingId).get();

    if (!doc.exists) {
      return { success: false, reason: "R\u00E9union introuvable" };
    }

    const meeting = doc.data();

    // V\u00E9rifier que l'utilisateur est l'h\u00F4te
    if (meeting.createdBy !== userId) {
      return { success: false, reason: "Non autoris\u00E9 (seul l'h\u00F4te peut annuler)" };
    }

    // V\u00E9rifier que la r\u00E9union n'est pas d\u00E9j\u00E0 termin\u00E9e
    if (meeting.status === "ended" || meeting.status === "cancelled") {
      return { success: false, reason: "R\u00E9union d\u00E9j\u00E0 termin\u00E9e" };
    }

    // Annuler le timer de transition si existant
    const timer = this.scheduleTimers.get(meetingId);
    if (timer) {
      clearTimeout(timer);
      this.scheduleTimers.delete(meetingId);
    }

    // Fermer la salle live si elle existe
    if (meeting.status === "live" && meeting.roomId) {
      roomManager.closeRoom(meeting.roomId, "R\u00E9union annul\u00E9e");
    }

    // Mettre \u00E0 jour Firestore
    await db.collection("meetings").doc(meetingId).update({
      status: "cancelled",
    });

    // Arr\u00EAter la musique d'attente pour tous les participants
    const waitingUsersCancel = Array.isArray(meeting.waitingUsers) ? meeting.waitingUsers.filter(Boolean) : [];
    if (waitingUsersCancel.length) {
      notifyWaitingMusicStopped(meetingId, waitingUsersCancel, userId);
    }

    console.log(`\uD83D\uDCC5 R\u00E9union ${meetingId} annul\u00E9e par ${userId}`);
    return { success: true };
  }

  async approveRequest(meetingId, userId, hostId) {
    const doc = await db.collection("meetings").doc(meetingId).get();
    if (!doc.exists) return { success: false, reason: "R\u00E9union introuvable" };

    const meeting = doc.data();
    if (meeting.createdBy !== hostId) {
      return { success: false, reason: "Non autoris\u00E9 (seul l'h\u00F4te peut approuver)" };
    }

    await this._removePendingRequest(meetingId, userId);

    // M\u00E9moriser l'approbation pour les reconnexions
    const approvedUsers = Array.isArray(meeting.approvedUsers) ? meeting.approvedUsers.filter(Boolean) : [];
    if (!approvedUsers.includes(userId)) {
      approvedUsers.push(userId);
      await db.collection("meetings").doc(meetingId).update({ approvedUsers });
    }

    // R\u00C9UNION PAS ENCORE D\u00C9MARR\u00C9E : ne PAS lancer la r\u00E9union automatiquement.
    // L'invit\u00E9 approuv\u00E9 est simplement plac\u00E9 en salle d'attente ; il entrera
    // dans la salle live quand l'h\u00F4te cliquera sur \u00AB D\u00E9marrer \u00BB.
    if (meeting.status !== "live" || !meeting.roomId) {
      const now = Date.now();
      await this._addWaitingUser(meetingId, userId);
      const waitingRoomId = `room_waiting_${meetingId}`;
      if (!roomManager.rooms.has(waitingRoomId)) {
        roomManager.rooms.set(waitingRoomId, { roomId: waitingRoomId, creatorId: null, isVideo: meeting.isVideo, isMeeting: true, isWaitingRoom: true, createdAt: now, endsAt: meeting.endsAt, participants: new Map() });
      }
      roomManager.leaveUserFromOtherRooms(userId, waitingRoomId);
      roomManager.join(waitingRoomId, userId);
      const meetingStart = meeting.scheduledAt || now;
      const waitTimeMs = Math.max(0, meetingStart - now);
      console.log(`\uD83D\uDCC5 [MEETING] Invit\u00E9 ${userId} approuv\u00E9 par l'h\u00F4te -> salle d'attente (r\u00E9union non d\u00E9marr\u00E9e)`);
      return {
        success: true,
        approvedWaiting: true,
        isInstant: !!meeting.isInstant,
        meetingId,
        title: meeting.title,
        code: meeting.code,
        createdBy: meeting.createdBy,
        isVideo: meeting.isVideo,
        scheduledAt: meeting.scheduledAt,
        serverNow: now,
        opensAt: meetingStart,
        startsAt: meetingStart,
        waitingRoomId,
        waitTimeMs,
        waitTimeMin: Math.ceil(waitTimeMs / 60000),
      };
    }

    // R\u00C9UNION D\u00C9J\u00C0 LIVE : l'invit\u00E9 rejoint directement la salle.
    let roomId = meeting.roomId;
    let hostNeedsJoin = false;
    if (!roomManager.rooms.get(roomId)) {
      roomManager.createMeetingRoom(meetingId, meeting.isVideo, meeting.endsAt);
      roomManager.join(roomId, hostId);
      hostNeedsJoin = true;
    }
    roomManager.join(roomId, userId);

    return {
      success: true,
      roomId,
      isVideo: meeting.isVideo,
      title: meeting.title,
      code: meeting.code,
      createdBy: meeting.createdBy,
      meetingId,
      hostNeedsJoin,
    };
  }

  async rejectRequest(meetingId, userId, hostId) {
    const doc = await db.collection("meetings").doc(meetingId).get();
    if (!doc.exists) return { success: false, reason: "R\u00E9union introuvable" };

    const meeting = doc.data();
    if (meeting.createdBy !== hostId) {
      return { success: false, reason: "Non autoris\u00E9 (seul l'h\u00F4te peut refuser)" };
    }

    await this._removePendingRequest(meetingId, userId);
    return { success: true };
  }

  /**
   * V\u00E9rifier si un utilisateur est l'h\u00F4te d'une r\u00E9union
   */
  async isHost(meetingId, userId) {
    const doc = await db.collection("meetings").doc(meetingId).get();
    if (!doc.exists) return false;
    const meeting = doc.data();
    return meeting.createdBy === userId;
  }

  /**
   * V\u00E9rifier si un utilisateur est autoris\u00E9 \u00E0 rejoindre une r\u00E9union
   */
  async canJoin(meetingId, userId) {
    const doc = await db.collection("meetings").doc(meetingId).get();
    if (!doc.exists) return { allowed: false, reason: "R\u00E9union introuvable" };

    const meeting = doc.data();

    // V\u00E9rifier le statut
    if (meeting.status === "cancelled") {
      return { allowed: false, reason: "R\u00E9union annul\u00E9e" };
    }
    if (meeting.status === "ended") {
      return { allowed: false, reason: "R\u00E9union termin\u00E9e" };
    }

    // L'h\u00F4te peut toujours rejoindre
    if (meeting.createdBy === userId) {
      return { allowed: true, isHost: true };
    }

    // V\u00E9rifier si l'utilisateur est dans la liste des participants
    if (meeting.participants && meeting.participants.includes(userId)) {
      return { allowed: true, isHost: false };
    }

    // Politique d'acc\u00E8s direct : autoriser si meeting est live
    if (meeting.accessPolicy === "direct" && meeting.status === "live") {
      return { allowed: true, isHost: false };
    }

    // Politique d'approbation : retourner "pending"
    if (meeting.accessPolicy === "approval") {
      return { allowed: false, requiresApproval: true, reason: "N\u00E9cessite l'approbation de l'h\u00F4te" };
    }

    return { allowed: false, reason: "Non autoris\u00E9" };
  }

  /**
   * =========================================================
   *   LISTER LES R\u00C9UNIONS D'UN UTILISATEUR
   * =========================================================
   *
   * @param {string} userId - ID de l'utilisateur
   * @returns {Promise<Array>} Liste des r\u00E9unions (\u00E0 venir et pass\u00E9es)
   */
  async listForUser(userId) {
    const now = Date.now();

    // R\u00E9unions cr\u00E9\u00E9es par l'utilisateur (filtrer par statut pour \u00E9viter cancelled/ended)
    const createdSnapshot = await db
      .collection("meetings")
      .where("createdBy", "==", userId)
      .where("status", "in", ["scheduled", "live", "cancelled", "ended"])
      .orderBy("scheduledAt", "desc")
      .get();

    // R\u00E9unions o\u00F9 l'utilisateur est participant
    const participatedSnapshot = await db
      .collection("meetings")
      .where("participants", "array-contains", userId)
      .where("status", "in", ["scheduled", "live", "cancelled", "ended"])
      .orderBy("scheduledAt", "desc")
      .get();

    const meetings = new Map();

    // Fusionner les r\u00E9sultats (\u00E9viter les doublons)
    createdSnapshot.forEach((doc) => {
      meetings.set(doc.id, { id: doc.id, ...doc.data() });
    });

    participatedSnapshot.forEach((doc) => {
      if (!meetings.has(doc.id)) {
        meetings.set(doc.id, { id: doc.id, ...doc.data() });
      }
    });

    // S\u00E9parer en \u00E0 venir et pass\u00E9es
    const upcoming = [];
    const past = [];

    for (const meeting of meetings.values()) {
      if (meeting.scheduledAt > now && meeting.status !== "cancelled" && meeting.status !== "ended") {
        upcoming.push(meeting);
      } else {
        past.push(meeting);
      }
    }

    return { upcoming, past };
  }

  /**
   * =========================================================
   *   PROGRAMMER LA TRANSITION SCHEDULED\u2192LIVE
   * =========================================================
   *
   * \u274C PLUS UTILIS\u00C9 - La salle est cr\u00E9\u00E9e quand le premier participant rejoint
   * (comportement Google Meet/Zoom)
   *
   * @param {string} meetingId - ID de la r\u00E9union
   * @param {number} scheduledAt - Timestamp de l'heure programm\u00E9e
   */
  _scheduleMeetingTransition(meetingId, scheduledAt) {
    // Plus de transition automatique
    console.log(`\u2139\uFE0F R\u00E9union ${meetingId} : pas de transition automatique (salle cr\u00E9\u00E9e au premier join)`);
  }

  /**
   * =========================================================
   *   TRANSITION AUTOMATIQUE SCHEDULED\u2192LIVE
   * =========================================================
   *
   * \u274C PLUS UTILIS\u00C9 - La salle est cr\u00E9\u00E9e dans join() quand le premier participant arrive
   *
   * @param {string} meetingId - ID de la r\u00E9union
   */
  async _transitionToLive(meetingId) {
    // Plus utilis\u00E9
    console.log(`\u2139\uFE0F _transitionToLive appel\u00E9 mais plus utilis\u00E9`);
  }

  /**
   * =========================================================
   *   METTRE \u00C0 JOUR LE STATUT D'UNE R\u00C9UNION
   * =========================================================
   *
   * @param {string} meetingId - ID de la r\u00E9union
   * @param {string} status - Nouveau statut
   */
  async _updateStatus(meetingId, status) {
    await db.collection("meetings").doc(meetingId).update({ status });
  }

  /**
   * =========================================================
   *   MARQUER UNE R\u00C9UNION COMME TERMIN\u00C9E
   * =========================================================
   *
   * Appel\u00E9 quand la salle live est ferm\u00E9e (plus de participants)
   *
   * @param {string} roomId - ID de la salle live
   */
  async markEndedByRoom(roomId) {
    const snapshot = await db.collection("meetings").where("roomId", "==", roomId).limit(1).get();

    if (!snapshot.empty) {
      const doc = snapshot.docs[0];
      await db.collection("meetings").doc(doc.id).update({
        status: "ended",
      });
      console.log(`\uD83D\uDCC5 R\u00E9union ${doc.id} marqu\u00E9e ended (salle ${roomId} ferm\u00E9e)`);

      // Purger la musique d'attente \u00E9ventuelle
      const waitingUsers = Array.isArray(doc.data().waitingUsers) ? doc.data().waitingUsers.filter(Boolean) : [];
      if (waitingUsers.length) {
        notifyWaitingMusicStopped(doc.id, waitingUsers, null);
      }

      // Envoyer meeting-ended \u00E0 tous les participants
      await this._sendMeetingEnded(doc.id, "Salle ferm\u00E9e");
    }
  }

  /**
   * =========================================================
   *   V\u00C9RIFIER LES NOTIFICATIONS EN ATTENTE
   * =========================================================
   *
   * V\u00E9rifie si un utilisateur a des notifications de meeting en attente
   * et les envoie lors de la reconnexion
   *
   * @param {string} userId - ID de l'utilisateur qui se reconnecte
   */
  async _checkPendingMeetingNotifications(userId) {
    try {
      // Chercher les r\u00E9unions o\u00F9 l'utilisateur est dans notifiedUsers mais n'a pas re\u00E7u la notification
      const snapshot = await db.collection("meetings")
        .where("notifiedUsers." + userId, "==", false)
        .where("status", "==", "live")
        .get();

      if (snapshot.empty) {
        return;
      }

      for (const doc of snapshot.docs) {
        const meeting = doc.data();
        const user = users.get(userId);

        if (user?.ws && user.ws.readyState === WebSocket.OPEN) {
          // Envoyer la notification maintenant
          user.ws.send(JSON.stringify({
            type: "meeting-joined",
            meetingId: doc.id,
            roomId: meeting.roomId,
            isVideo: meeting.isVideo,
            title: meeting.title,
             code: meeting.code,
            ...(meetingSfuInfo(meeting, doc.id, meeting.roomId, userId)
              ? { sfu: meetingSfuInfo(meeting, doc.id, meeting.roomId, userId) } : {}),
          }));

          // Marquer comme notifi\u00E9
          await db.collection("meetings").doc(doc.id).update({
            [`notifiedUsers.${userId}`]: true
          });

          console.log(`\uD83D\uDCC5 Notification de r\u00E9union envoy\u00E9e \u00E0 ${userId} lors de la reconnexion`);
        }
      }
    } catch (error) {
      console.error("\u274C Erreur v\u00E9rification notifications en attente:", error);
    }
  }

  /**
   * =========================================================
   *   NOTIFIER RECONNEXION R\u00C9UNION
   * =========================================================
   *
   * Notifie tous les participants d'une r\u00E9union que la salle a \u00E9t\u00E9 recr\u00E9\u00E9e
   * apr\u00E8s un crash serveur
   *
   * @param {string} meetingId - ID de la r\u00E9union
   * @param {string} roomId - ID de la salle
   * @param {boolean} isVideo - Type d'appel
   * @param {string} title - Titre de la r\u00E9union
   */
  async _notifyMeetingReconnect(meetingId, roomId, isVideo, title) {
    try {
      const meetingDoc = await db.collection("meetings").doc(meetingId).get();
      if (!meetingDoc.exists) return;

      const meeting = meetingDoc.data();
      const participants = meeting.participants || [];

      for (const userId of participants) {
        const user = users.get(userId);
        if (user?.ws && user.ws.readyState === WebSocket.OPEN) {
          user.ws.send(JSON.stringify({
            type: "meeting-reconnect",
            meetingId,
            roomId,
            isVideo,
            title,
          }));
          console.log(`\uD83D\uDCC5 Notification de reconnexion envoy\u00E9e \u00E0 ${userId}`);
        }
      }
    } catch (error) {
      console.error("\u274C Erreur notification reconnexion:", error);
    }
  }
}

// Instance globale du RoomManager
const roomManager = new RoomManager();

// Instance globale du MeetingManager
const meetingManager = new MeetingManager();
// Musique d'attente transmise en direct aux appareils (non persist\u00E9e entre red\u00E9marrages).
// ARCHITECTURE ANTI-BLOCAGE : le serveur d\u00E9code les dataUrls en Buffer UNE SEULE
// fois \u00E0 la r\u00E9ception, puis ne transmetPLUS JAMAIS le binaire par WebSocket \u2014
// les clients re\u00E7oivent des URLs HTTP l\u00E9g\u00E8res
// (/api/meeting/:meetingId/waiting-music/:idx?token=...).
// Avant : JSON.stringify de 30-90 Mo par destinataire gelait l'event loop,
// _y compris pendant meeting-create d'un invit\u00E9 (sympt\u00F4me "le serveur bloque
// et la r\u00E9union ne se cr\u00E9e pas").
const meetingWaitingMusic = new Map();
const MAX_WAITING_MUSIC_TRANSFER_BYTES = 100 * 1024 * 1024; // align\u00E9 sur le client (Meetings.WAITING_MUSIC_MAX_TOTAL_BYTES)

// Auth l\u00E9g\u00E8re des flux audio : token \u00E9ph\u00E9m\u00E8re, redistribu\u00E9 \u00E0 chaque set/arriv\u00E9e.
const waitingMusicTokenCache = new Map(); // meetingId -> token

function getWaitingMusicToken(meetingId) {
  let token = waitingMusicTokenCache.get(meetingId);
  if (!token) {
    token = crypto.randomBytes(24).toString("hex");
    waitingMusicTokenCache.set(meetingId, token);
  }
  return token;
}

// D\u00E9code [{dataUrl, name, ...}] en buffers + m\u00E9tadonn\u00E9es (une fois par set).
// L\u00E8ve si une piste est invalide (dataUrl malform\u00E9e) ou si le total d\u00E9passe la limite.
function decodeWaitingMusicTracks(rawTracks) {
  const totalLen = rawTracks.reduce((s, t) => s + (t?.dataUrl?.length || 0), 0);
  if (totalLen > MAX_WAITING_MUSIC_TRANSFER_BYTES) throw new Error("too-large");
  const dec = [];
  let totalBytes = 0;
  for (const t of rawTracks) {
    const m = /^data:(audio\/[a-zA-Z0-9.+-]+);base64,(.+)$/.exec(t.dataUrl || "");
    if (!m) throw new Error("invalid-track");
    const buf = Buffer.from(m[2], "base64");
    totalBytes += buf.length;
    if (totalBytes > MAX_WAITING_MUSIC_TRANSFER_BYTES) throw new Error("too-large");
    dec.push({ buf, mime: m[1], name: String(t.name || "Musique d\u2019attente").slice(0, 120) });
  }
  return dec;
}

// Message WS L\u00C9GER envoy\u00E9 aux clients : uniquement des URLs, aucun binaire.
function buildWaitingMusicPayload(meetingId) {
  const entry = meetingWaitingMusic.get(meetingId);
  if (!entry) return null;
  const token = getWaitingMusicToken(meetingId);
  return {
    syncAt: entry.syncAt,
    tracks: entry.tracks.map((t, idx) => ({
      idx,
      name: t.name,
      mime: t.mime,
      size: t.buf.length,
      url: `/api/meeting/${encodeURIComponent(meetingId)}/waiting-music/${idx}?token=${token}`,
    })),
  };
}

// Idempotence de meeting-create : si le client rejoue une demande (reconnexion
// WebSocket survenue juste apr\u00E8s l'envoi), on R\u00C9ENVOIE LA M\u00CAME r\u00E9ponse au
// lieu de cr\u00E9er une seconde r\u00E9union. Cl\u00E9 = userId:requestId, TTL 60 s.
const recentMeetingCreates = new Map();
const MEETING_CREATE_DEDUP_TTL_MS = 60000;
function pruneRecentMeetingCreates() {
  const now = Date.now();
  for (const [key, entry] of recentMeetingCreates) {
    if (now - entry.at > MEETING_CREATE_DEDUP_TTL_MS) recentMeetingCreates.delete(key);
  }
}

function notifyWaitingMusicStopped(meetingId, waitingUsers = [], hostId = null) {
  meetingWaitingMusic.delete(meetingId);
  waitingMusicTokenCache.delete(meetingId);
  waitingMusicUploads.delete(meetingId); // uploads en cours : inutiles d\u00E9sormais
  const targets = new Set([...(Array.isArray(waitingUsers) ? waitingUsers : []), hostId].filter(Boolean));
  for (const userId of targets) {
    const user = users.get(userId);
    if (user?.ws && user.ws.readyState === WebSocket.OPEN) {
      user.ws.send(JSON.stringify({ type: "meeting-waiting-music-stop", meetingId }));
    }
  }
}

// =========================================================
// SFU LIVEKIT \u2014 r\u00E9unions au-del\u00E0 du mesh WebRTC (6 participants)
// Le mesh reste utilis\u00E9 jusqu'\u00E0 6 participants. Au-del\u00E0 (ou si la
// r\u00E9union est cr\u00E9\u00E9e pour plus de 6 invit\u00E9s), les flux passent par
// un serveur SFU LiveKit auto-heberge (serveur de l'entreprise).
// Sans configuration (variables
// LIVEKIT_URL / LIVEKIT_API_KEY / LIVEKIT_API_SECRET), tout reste
// en mesh : AUCUN changement de comportement pour l'existant.
// =========================================================
// Seuil SFU. 0 = MODE TEST : toutes les reunions passent par LiveKit.
// Valeur de production : 6 (mesh jusqu'a 6 participants, SFU au-dela).
// En phase de test, le client Meetings.js a aussi MEETING_SFU_TEST_MODE = true.
const LIVEKIT_SFU_THRESHOLD = 0;

// Configuration LiveKit de l'entreprise (visible ici pour faciliter
// l'integration dans le reseau social Further Market).
// Les variables d'environnement Render restent prioritaires si definies.
// IMPORTANT : la cle secrete doit rester IDENTIQUE a celle du
// livekit.yaml du serveur LiveKit (api_key / api_secret), sinon les
// tokens seront refuses ("invalid token").
const LIVEKIT_CONFIG = {
  url: process.env.LIVEKIT_URL || "ws://165.24.23.186:7880",
  apiKey: process.env.LIVEKIT_API_KEY || "devkey",
  apiSecret: process.env.LIVEKIT_API_SECRET || "VotreCleSecreteTresLongueDe32CaracteresMinimum123",
};

let LiveKitAccessToken = null;
try {
  LiveKitAccessToken = require("livekit-server-sdk").AccessToken;
} catch (error) {
  console.warn("[SFU] livekit-server-sdk non charg\u00E9 : SFU indisponible, mesh uniquement");
}
function livekitConfigured() {
  return !!(
    LiveKitAccessToken
    && LIVEKIT_CONFIG.url
    && LIVEKIT_CONFIG.apiKey
    && LIVEKIT_CONFIG.apiSecret
  );
}
function buildLiveKitToken(meetingId, identity, displayName) {
  if (!livekitConfigured()) return null;
  try {
    // JWT HS256 sign\u00E9 avec crypto (synchrone). Le SDK v2 renvoie une Promise
    // depuis toJwt(), incompatible avec nos appels synchrones.
    const apiKey = LIVEKIT_CONFIG.apiKey;
    const apiSecret = LIVEKIT_CONFIG.apiSecret;
    const now = Math.floor(Date.now() / 1000);
    const header = { alg: "HS256", typ: "JWT" };
    const payload = {
      iss: apiKey,
      sub: String(identity),
      name: String(displayName || identity).slice(0, 60),
      jti: `${String(identity).slice(0, 40)}_${now}`,
      nbf: now - 10,
      exp: now + 6 * 3600,
      video: {
        roomJoin: true,
        room: `meeting_${meetingId}`,
        canPublish: true,
        canSubscribe: true,
        canPublishData: true,
      },
    };
    const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url");
    const data = `${b64(header)}.${b64(payload)}`;
    const signature = crypto.createHmac("sha256", apiSecret).update(data).digest("base64url");
    return `${data}.${signature}`;
  } catch (error) {
    console.error("[SFU] Erreur g\u00E9n\u00E9ration token LiveKit :", error.message);
    return null;
  }
}
function livekitMeetingRoomName(meetingId) {
  return `meeting_${meetingId}`;
}
/**
 * D\u00E9cide si un utilisateur doit rejoindre la r\u00E9union via SFU :
 * - LiveKit configur\u00E9, ET
 * - la salle live a d\u00E9j\u00E0 atteint le seuil mesh (6), OU la r\u00E9union est
 *   planifi\u00E9e pour plus de 6 invit\u00E9s (participants + h\u00F4te).
 * Sinon retourne null : mode mesh inchang\u00E9.
 */
function meetingSfuInfo(meetingInfo, meetingId, roomId, userId) {
  if (!livekitConfigured() || !meetingId || !roomId) return null;
  const room = roomManager.rooms.get(roomId);
  const liveCount = room ? room.participants.size : 0;
  const invited = Array.isArray(meetingInfo?.participants) ? meetingInfo.participants.length : 0;
  if (liveCount < LIVEKIT_SFU_THRESHOLD && invited < LIVEKIT_SFU_THRESHOLD) return null;
  const token = buildLiveKitToken(meetingId, userId, getUserDisplayName(userId));
  if (!token) return null;
  return {
    url: LIVEKIT_CONFIG.url,
    roomName: livekitMeetingRoomName(meetingId),
    token,
    threshold: LIVEKIT_SFU_THRESHOLD,
  };
}
/**
 * Bascule les participants D\u00C9J\u00C0 en mesh vers le SFU (envoi meeting-sfu-switch
 * \u00E0 chaque pr\u00E9sent de la salle live). Le client quitte le mesh (mais pas la
 * r\u00E9union) et se connecte \u00E0 LiveKit.
 */
function broadcastSfuSwitch(meetingInfo, meetingId, roomId, excludeUserId = null) {
  if (!livekitConfigured()) return;
  try {
    const room = roomManager.rooms.get(roomId);
    if (!room) return;
    const invited = Array.isArray(meetingInfo?.participants) ? meetingInfo.participants.length : 0;
    if (room.participants.size < LIVEKIT_SFU_THRESHOLD && invited < LIVEKIT_SFU_THRESHOLD) return;
    const targets = Array.from(room.participants.keys()).filter((id) => id && id !== excludeUserId);
    for (const participantId of targets) {
      const token = buildLiveKitToken(meetingId, participantId, getUserDisplayName(participantId));
      if (!token) continue;
      const user = users.get(participantId);
      if (user?.ws && user.ws.readyState === WebSocket.OPEN) {
        user.ws.send(JSON.stringify({
          type: "meeting-sfu-switch",
          meetingId,
          roomId,
          isVideo: !!meetingInfo?.isVideo,
          title: meetingInfo?.title || "R\u00E9union",
          code: meetingInfo?.code || null,
          createdBy: meetingInfo?.createdBy || null,
          sfu: {
            url: LIVEKIT_CONFIG.url,
            roomName: livekitMeetingRoomName(meetingId),
            token,
            threshold: LIVEKIT_SFU_THRESHOLD,
          },
        }));
      }
    }
    console.log(`[SFU] R\u00E9union ${meetingId} bascul\u00E9e vers LiveKit (${targets.length} pr\u00E9sent(s) notifi\u00E9(s))`);
  } catch (error) {
    console.error("[SFU] Erreur bascule SFU :", error.message);
  }
}

// =========================================================
// CHARGEMENT DES R\u00C9UNIONS AU D\u00C9MARRAGE
// =========================================================
// Charger les r\u00E9unions scheduled/live encore valides et reprogrammer leurs timers
async function loadMeetingsOnStartup() {
  try {
    const now = Date.now();
    const snapshot = await db.collection("meetings")
      .where("status", "in", ["scheduled", "live"])
      .get();
    
    console.log(`\uD83D\uDCC5 Chargement de ${snapshot.size} r\u00E9unions au d\u00E9marrage...`);
    
    for (const doc of snapshot.docs) {
      const meeting = { id: doc.id, ...doc.data() };
      
      // Charger les codes existants pour \u00E9viter les collisions
      if (meeting.code) {
        meetingManager.usedCodes.add(meeting.code);
      }
      
      // Nettoyer les r\u00E9unions expir\u00E9es
      if (meeting.endsAt && now > meeting.endsAt) {
        await db.collection("meetings").doc(meeting.id).update({ status: "ended" });
        // Purger la musique d'attente \u00E9ventuelle
        meetingWaitingMusic.delete(meeting.id);
        waitingMusicTokenCache.delete(meeting.id);
        console.log(`\uD83D\uDCC5 R\u00E9union expir\u00E9e nettoy\u00E9e: ${meeting.id}`);
        continue;
      }
      
      // Si live et roomId existe, recr\u00E9er la salle en RAM
      if (meeting.status === "live" && meeting.roomId) {
        const existingRoom = roomManager.rooms.get(meeting.roomId);
        if (!existingRoom) {
          roomManager.createMeetingRoom(meeting.id, meeting.isVideo, meeting.endsAt);
          console.log(`\uD83D\uDCC5 Salle live recr\u00E9\u00E9e: ${meeting.roomId}`);

          // Envoyer un message de reconnexion \u00E0 tous les participants
          await meetingManager._notifyMeetingReconnect(meeting.id, meeting.roomId, meeting.isVideo, meeting.title);
        }
      }
      
      // Programmer le timer de fin si endsAt existe
      if (meeting.endsAt && now < meeting.endsAt) {
        const timeUntilEnd = meeting.endsAt - now;
        setTimeout(async () => {
          const freshDoc = await db.collection("meetings").doc(meeting.id).get();
          if (freshDoc.exists) {
            const freshMeeting = freshDoc.data();
            if (freshMeeting.status === "live" && freshMeeting.roomId) {
              roomManager.closeRoom(freshMeeting.roomId, "Dur\u00E9e de r\u00E9union expir\u00E9e");
            }
            await db.collection("meetings").doc(meeting.id).update({ status: "ended" });
            // Purger la musique d'attente \u00E9ventuelle
            const waitingUsersEndTimer = Array.isArray(freshMeeting.waitingUsers) ? freshMeeting.waitingUsers.filter(Boolean) : [];
            if (waitingUsersEndTimer.length) {
              notifyWaitingMusicStopped(meeting.id, waitingUsersEndTimer, null);
            }
            // Envoyer meeting-ended si la r\u00E9union \u00E9tait live
            if (freshMeeting.status === "live") {
              await meetingManager._sendMeetingEnded(meeting.id, "Dur\u00E9e de r\u00E9union expir\u00E9e");
            }
          }
        }, timeUntilEnd);
        console.log(`\uD83D\uDCC5 Timer de fin programm\u00E9 pour ${meeting.id} dans ${timeUntilEnd / 1000}s`);
      }
      
      // Reprogrammer les notifications de rappel pour les r\u00E9unions scheduled
      if (meeting.status === "scheduled") {
        meetingManager._scheduleMeetingNotifications(meeting.id, meeting.scheduledAt, meeting.participants || []);
        console.log(`\uD83D\uDCC5 Notifications reprogramm\u00E9es pour ${meeting.id}`);
      }
    }
  } catch (error) {
    console.error("\u274C Erreur lors du chargement des r\u00E9unions:", error);
  }
}

// Lancer le chargement au d\u00E9marrage
loadMeetingsOnStartup();

app.get("/", (req, res) => {
  res.send("Serveur WebSocket actif");
});

// Route pour les liens de partage de r\u00E9union
app.get("/join/:code", (req, res) => {
  const { code } = req.params;
  const normalizedCode = code.toUpperCase().replace(/-/g, "");
  // Caract\u00E8res autoris\u00E9s pour l'affichage et le deep link : uniquement A-Z 0-9 -
  // (corrige la XSS r\u00E9flexive : le code brut venait du client et \u00E9tait
  // interpol\u00E9 tel quel dans le HTML).
  const safeCode = code.replace(/[^A-Za-z0-9-]/g, "").slice(0, 64);
  const safeLinkCode = encodeURIComponent(safeCode);
  
  res.send(`
<!DOCTYPE html>
<html lang="fr">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Rejoindre une r\u00E9union</title>
  <style>
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: #0b141a;
      color: #fff;
      margin: 0;
      padding: 20px;
      display: flex;
      align-items: center;
      justify-content: center;
      min-height: 100vh;
    }
    .container {
      max-width: 400px;
      text-align: center;
      background: #1f2c34;
      padding: 30px;
      border-radius: 20px;
    }
    h1 {
      margin: 0 0 10px 0;
      font-size: 24px;
    }
    .code {
      font-size: 32px;
      font-weight: 600;
      color: #00a884;
      letter-spacing: 2px;
      margin: 20px 0;
    }
    .btn {
      display: inline-block;
      padding: 14px 28px;
      background: #00a884;
      color: white;
      text-decoration: none;
      border-radius: 24px;
      font-weight: 500;
      margin: 10px;
    }
    .btn-secondary {
      background: #374045;
    }
  </style>
</head>
<body>
  <div class="container">
    <h1>\uD83D\uDCC5 R\u00E9union</h1>
    <div class="code">${safeCode}</div>
    <p style="color: #8696a0; margin-bottom: 20px;">
      Pour rejoindre cette r\u00E9union, ouvrez l'application App Appel
    </p>
    <a href="callapp://join/${safeLinkCode}" class="btn">Ouvrir dans l'application</a>
    <br>
    <a href="https://app-appel.onrender.com" class="btn btn-secondary">T\u00E9l\u00E9charger l'application</a>
  </div>
</body>
</html>
  `);
});

// Assetlinks pour Android
app.get("/.well-known/assetlinks.json", (req, res) => {
  const assetlinks = process.env.ASSETLINKS_JSON || JSON.stringify([]);
  res.set("Content-Type", "application/json");
  res.send(assetlinks);
});

// Apple App Site Association
app.get("/.well-known/apple-app-site-association", (req, res) => {
  const aasa = process.env.AASA_JSON || JSON.stringify({});
  res.set("Content-Type", "application/json");
  res.send(aasa);
});

// =========================================================
// API REST POUR MEETING SERVICE
// =========================================================

// Obtenir une r\u00E9union par code
app.get("/api/meeting/by-code/:code", async (req, res) => {
  try {
    const { code } = req.params;
    const meeting = await meetingManager.getByCode(code);
    if (!meeting) {
      return res.status(404).json({ error: "R\u00E9union introuvable" });
    }
    res.json(meeting);
  } catch (error) {
    console.error("\u274C Erreur API /api/meeting/by-code:", error);
    res.status(500).json({ error: "Erreur serveur" });
  }
});

// Flux audio de la musique d'attente (l\u00E9g\u00E8re : service du Buffer d\u00E9cod\u00E9).
// Auth l\u00E9g\u00E8re : token \u00E9ph\u00E9m\u00E8re redistribu\u00E9 avec chaque diffusion WS.
app.get("/api/meeting/:meetingId/waiting-music/:idx", (req, res) => {
  const { meetingId, idx } = req.params;
  const token = String(req.query.token || "");
  if (!token || token !== waitingMusicTokenCache.get(meetingId)) {
    return res.status(403).json({ error: "Token de musique invalide ou expir\u00E9" });
  }
  const entry = meetingWaitingMusic.get(meetingId);
  const i = parseInt(idx, 10);
  if (!entry || !Number.isInteger(i) || i < 0 || i >= entry.tracks.length) {
    return res.status(404).json({ error: "Morceau introuvable" });
  }
  const track = entry.tracks[i];
  res.setHeader("Content-Type", track.mime);
  res.setHeader("Content-Length", track.buf.length);
  res.setHeader("Cache-Control", "private, max-age=300");
  res.end(track.buf);
});

// ============================================================
// UPLOAD MUSIQUE D'ATTENTE VIA HTTP (binaire brut, HORS WebSocket)
// Pourquoi : les dataUrls de dizaines de Mo en WebSocket saturaient
// le socket (cr\u00E9ation impossible, socket coup\u00E9, \u00AB Aucune r\u00E9ponse du
// serveur \u00BB r\u00E9p\u00E9t\u00E9e). L'h\u00F4te t\u00E9l\u00E9verse chaque morceau en binaire
// brut, puis finalise : le serveur diffuse ensuite le payload l\u00E9ger
// (URLs) aux visiteurs en salle d'attente.
// ============================================================
// Staging : meetingId -> { tracks: [{name, mime, buf}], updatedAt }
const waitingMusicUploads = new Map();
const WAITING_MUSIC_UPLOAD_TTL_MS = 30 * 60 * 1000; // abandon si non finalis\u00E9
const WAITING_MUSIC_MAX_TRACK_BYTES = 30 * 1024 * 1024; // align\u00E9 sur le client (30 Mo / morceau)
function pruneWaitingMusicUploads() {
  const now = Date.now();
  for (const [key, entry] of waitingMusicUploads) {
    if (now - entry.updatedAt > WAITING_MUSIC_UPLOAD_TTL_MS) waitingMusicUploads.delete(key);
  }
}

// Auth partag\u00E9e des deux routes : utilisateur enregistr\u00E9 + token valide + h\u00F4te.
async function authorizeWaitingMusicUpload(req, res, meetingId) {
  const userId = String(req.query.userId || "");
  const token = String(req.query.token || "");
  if (!userId || !validateAuthToken(userId, token)) {
    res.status(403).json({ error: "Authentification invalide ou expir\u00E9e" });
    return null;
  }
  const doc = await db.collection("meetings").doc(meetingId).get();
  if (!doc.exists) {
    res.status(404).json({ error: "R\u00E9union introuvable" });
    return null;
  }
  const meeting = doc.data();
  if (meeting.createdBy !== userId) {
    res.status(403).json({ error: "Seul l'h\u00F4te peut d\u00E9poser la musique d'attente" });
    return null;
  }
  if (meeting.status === "ended" || meeting.status === "cancelled") {
    res.status(409).json({ error: "R\u00E9union termin\u00E9e ou annul\u00E9e" });
    return null;
  }
  return meeting;
}

// 1) D\u00E9p\u00F4t d'un morceau (corps = octets audio bruts)
app.post(
  "/api/meeting/:meetingId/waiting-music-upload",
  express.raw({ type: () => true, limit: `${WAITING_MUSIC_MAX_TRACK_BYTES}b` }),
  async (req, res) => {
    try {
      const { meetingId } = req.params;
      const meeting = await authorizeWaitingMusicUpload(req, res, meetingId);
      if (!meeting) return;
      pruneWaitingMusicUploads();
      const name = String(req.query.name || "Musique d'attente").slice(0, 120);
      const mime = String(req.query.mime || "audio/mpeg").slice(0, 60);
      if (!/^audio\/[a-zA-Z0-9.+-]+$/.test(mime)) {
        return res.status(400).json({ error: "Type MIME audio invalide" });
      }
      const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      if (!buf.length) return res.status(400).json({ error: "Corps audio vide" });
      if (buf.length > WAITING_MUSIC_MAX_TRACK_BYTES) {
        return res.status(413).json({ error: "Morceau trop volumineux (max 30 Mo)" });
      }
      const entry = waitingMusicUploads.get(meetingId) || { tracks: [], updatedAt: Date.now() };
      const replaceIdx = parseInt(req.query.replaceIdx, 10);
      const trackMeta = { name, mime, buf };
      if (Number.isInteger(replaceIdx) && replaceIdx >= 0 && replaceIdx < entry.tracks.length) {
        // Reprise : remplace le morceau partiellement envoy\u00E9
        entry.tracks[replaceIdx] = trackMeta;
      } else {
        entry.tracks.push(trackMeta);
      }
      entry.updatedAt = Date.now();
      const total = entry.tracks.reduce((sum, t) => sum + t.buf.length, 0);
      if (total > MAX_WAITING_MUSIC_TRANSFER_BYTES) {
        waitingMusicUploads.delete(meetingId);
        return res.status(413).json({ error: "Playlist trop volumineuse (max 100 Mo au total)" });
      }
      waitingMusicUploads.set(meetingId, entry);
      console.log(`[MEETING] Musique d'attente : morceau t\u00E9l\u00E9vers\u00E9 (${name}, ${buf.length} o, total ${Math.round(total / 1024)} Kio)`);
      res.json({ ok: true, idx: entry.tracks.indexOf(trackMeta), size: buf.length });
    } catch (error) {
      console.error("\u274C Erreur upload musique d'attente :", error);
      res.status(500).json({ error: "Erreur serveur" });
    }
  },
);

// 2) Finalisation : vid\u00E9o de la playlist m\u00E9moris\u00E9e + diffusion l\u00E9g\u00E8re aux visiteurs
app.post("/api/meeting/:meetingId/waiting-music-finalize", async (req, res) => {
  try {
    const { meetingId } = req.params;
    const meeting = await authorizeWaitingMusicUpload(req, res, meetingId);
    if (!meeting) return;
    pruneWaitingMusicUploads();
    const staged = waitingMusicUploads.get(meetingId);
    if (!staged || !staged.tracks.length) {
      return res.status(404).json({ error: "Aucun morceau t\u00E9l\u00E9vers\u00E9 pour cette r\u00E9union" });
    }
    const decoded = staged.tracks.map((t) => ({ buf: t.buf, mime: t.mime, name: t.name }));
    waitingMusicUploads.delete(meetingId);
    // syncAt : horodatage serveur pour la synchronisation de lecture.
    meetingWaitingMusic.set(meetingId, { syncAt: Date.now(), tracks: decoded });
    getWaitingMusicToken(meetingId);
    const lightPayload = buildWaitingMusicPayload(meetingId);
    const waitingUsers = Array.isArray(meeting.waitingUsers) ? meeting.waitingUsers.filter(Boolean) : [];
    const recipients = new Set(waitingUsers);
    for (const recipientId of recipients) {
      const user = users.get(recipientId);
      if (user?.ws && user.ws.readyState === WebSocket.OPEN) {
        user.ws.send(JSON.stringify({ type: "meeting-waiting-music-set", meetingId, ...lightPayload }));
      }
    }
    console.log(`[MEETING] Musique d'attente finalis\u00E9e : ${decoded.length} morceau(x) diffus\u00E9(s) \u00E0 ${recipients.size} visiteur(s)`);
    res.json({ ok: true, count: decoded.length });
  } catch (error) {
    console.error("\u274C Erreur finalisation musique d'attente :", error);
    res.status(500).json({ error: "Erreur serveur" });
  }
});

// ============================================================
// PARTAGE DE FICHIERS EN REUNION VIA HTTP (binaire brut, HORS WebSocket)
// Modele identique a la musique d'attente : l'expediteur televerse le
// fichier en HTTP (un gros binaire en WebSocket gelait l'event loop),
// puis l'annonce dans le chat via un message WS leger (URL + meta).
// Les destinataires telechargent via l'URL tokenisee.
// ============================================================
const meetingFileShares = new Map(); // meetingId -> { files: [{name, mime, buf, uploadedBy, timestamp}], updatedAt }
const MEETING_FILE_SHARE_TTL_MS = 2 * 60 * 60 * 1000; // purge 2 h apres le dernier envoi
const MEETING_FILE_MAX_BYTES = 25 * 1024 * 1024;       // 25 Mo par fichier
const MEETING_FILE_MAX_TOTAL_BYTES = 50 * 1024 * 1024; // 50 Mo au total par reunion
const meetingFileTokenCache = new Map(); // meetingId -> token ephemere

function getMeetingFileToken(meetingId) {
  let token = meetingFileTokenCache.get(meetingId);
  if (!token) {
    token = crypto.randomBytes(24).toString("hex");
    meetingFileTokenCache.set(meetingId, token);
  }
  return token;
}

function pruneMeetingFileShares() {
  const now = Date.now();
  for (const [key, entry] of meetingFileShares) {
    if (now - entry.updatedAt > MEETING_FILE_SHARE_TTL_MS) meetingFileShares.delete(key);
  }
}

// Auth du depot : utilisateur enregistre + reunion active + participant reel
// (hote, approuve, dans la salle live ou dans la salle d'attente).
async function authorizeMeetingFileUpload(req, res, meetingId) {
  const userId = String(req.query.userId || "");
  const token = String(req.query.token || "");
  if (!userId || !validateAuthToken(userId, token)) {
    res.status(403).json({ error: "Authentification invalide ou expir\u00E9e" });
    return null;
  }
  const doc = await db.collection("meetings").doc(meetingId).get();
  if (!doc.exists) {
    res.status(404).json({ error: "R\u00E9union introuvable" });
    return null;
  }
  const meeting = doc.data();
  if (meeting.status === "ended" || meeting.status === "cancelled") {
    res.status(409).json({ error: "R\u00E9union termin\u00E9e ou annul\u00E9e" });
    return null;
  }
  const isCreator = meeting.createdBy === userId;
  const isApproved = Array.isArray(meeting.approvedUsers) && meeting.approvedUsers.includes(userId);
  const liveRoom = meeting.roomId ? roomManager.rooms.get(meeting.roomId) : null;
  const inLiveRoom = !!(liveRoom && liveRoom.participants.has(userId));
  const waitingRoom = roomManager.rooms.get(`room_waiting_${meetingId}`);
  const inWaitingRoom = !!(waitingRoom && waitingRoom.participants.has(userId));
  if (!isCreator && !isApproved && !inLiveRoom && !inWaitingRoom) {
    res.status(403).json({ error: "Seuls les participants peuvent partager un fichier" });
    return null;
  }
  return meeting;
}

// 1) Depot d'un fichier (corps = octets bruts). Repond { ok, idx, size } :
// l'idx est requis par l'annonce WS (meeting-chat-message + attachment).
app.post(
  "/api/meeting/:meetingId/file-upload",
  express.raw({ type: () => true, limit: `${MEETING_FILE_MAX_BYTES}b` }),
  async (req, res) => {
    try {
      const { meetingId } = req.params;
      const meeting = await authorizeMeetingFileUpload(req, res, meetingId);
      if (!meeting) return;
      pruneMeetingFileShares();
      const name = String(req.query.name || "fichier").slice(0, 200);
      const mime = String(req.query.mime || "application/octet-stream").slice(0, 100);
      const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      if (!buf.length) return res.status(400).json({ error: "Corps vide" });
      if (buf.length > MEETING_FILE_MAX_BYTES) {
        return res.status(413).json({ error: "Fichier trop volumineux (max 25 Mo)" });
      }
      const entry = meetingFileShares.get(meetingId) || { files: [], updatedAt: Date.now() };
      const total = entry.files.reduce((sum, f) => sum + f.buf.length, 0) + buf.length;
      if (total > MEETING_FILE_MAX_TOTAL_BYTES) {
        return res.status(413).json({ error: "Trop de fichiers pour cette r\u00E9union (max 50 Mo au total)" });
      }
      const file = { name, mime, buf, uploadedBy: String(req.query.userId), timestamp: Date.now() };
      entry.files.push(file);
      entry.updatedAt = Date.now();
      meetingFileShares.set(meetingId, entry);
      const idx = entry.files.indexOf(file);
      console.log(`[MEETING] Fichier partag\u00E9 : ${name} (${buf.length} o, idx ${idx}) par ${file.uploadedBy}`);
      res.json({ ok: true, idx, size: buf.length });
    } catch (error) {
      console.error("\u274C Erreur upload fichier reunion :", error);
      res.status(500).json({ error: "Erreur serveur" });
    }
  },
);

// 2) Telechargement tokenise (l'URL est diffusee dans le chat par le WS).
app.get("/api/meeting/:meetingId/file/:idx", (req, res) => {
  const { meetingId, idx } = req.params;
  const token = String(req.query.token || "");
  if (!token || token !== meetingFileTokenCache.get(meetingId)) {
    return res.status(403).json({ error: "Token invalide ou expir\u00E9" });
  }
  const entry = meetingFileShares.get(meetingId);
  const i = parseInt(idx, 10);
  if (!entry || !Number.isInteger(i) || i < 0 || i >= entry.files.length) {
    return res.status(404).json({ error: "Fichier introuvable" });
  }
  const file = entry.files[i];
  res.setHeader("Content-Type", file.mime || "application/octet-stream");
  res.setHeader("Content-Length", file.buf.length);
  res.setHeader("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`);
  res.setHeader("Cache-Control", "private, max-age=600");
  res.end(file.buf);
});

// Token SFU LiveKit \u00E0 la demande : bascule tardive, reconnexion apr\u00E8s une
// coupure pendant une r\u00E9union SFU, ou token expir\u00E9 (TTL 6 h).
app.get("/api/meeting/:meetingId/sfu-token", async (req, res) => {
  try {
    const { meetingId } = req.params;
    const userId = String(req.query.userId || "");
    const regToken = String(req.query.token || "");
    if (!userId || !validateAuthToken(userId, regToken)) {
      return res.status(403).json({ error: "Authentification invalide ou expir\u00E9e" });
    }
    if (!livekitConfigured()) {
      return res.status(503).json({ error: "SFU non configur\u00E9 sur ce serveur" });
    }
    const doc = await db.collection("meetings").doc(meetingId).get();
    if (!doc.exists) return res.status(404).json({ error: "R\u00E9union introuvable" });
    const meeting = doc.data();
    if (meeting.status !== "live" || !meeting.roomId) {
      return res.status(409).json({ error: "R\u00E9union non active" });
    }
    const lkToken = buildLiveKitToken(meetingId, userId, getUserDisplayName(userId));
    if (!lkToken) return res.status(503).json({ error: "G\u00E9n\u00E9ration du token SFU impossible" });
    console.log(`[SFU] Token SFU d\u00E9livr\u00E9 \u00E0 ${userId} pour ${meetingId}`);
    res.json({
      ok: true,
      url: LIVEKIT_CONFIG.url,
      roomName: livekitMeetingRoomName(meetingId),
      token: lkToken,
    });
  } catch (error) {
    console.error("\u274C Erreur API sfu-token :", error);
    res.status(500).json({ error: "Erreur serveur" });
  }
});

// =========================================================
// VOIX BOUTIQUE (assistante vocale TTS des boutiques réservées)
// Reprise du projet app_appel123456 : les identifiants BOUTIQUE-*
// déclenchent un appel vocal pré-enregistré diffusé via LiveKit.
// =========================================================
// Catalogue multi-boutiques charge depuis server/boutiques.json (tableau),
// avec repli minimal sur BOUTIQUE-SOLEIL si le fichier est absent ou invalide.
const RESERVED_BOUTIQUES = {};

try {
  const fsBoutiques = require("fs");
  const pathBoutiques = require("path");
  const catalog = JSON.parse(fsBoutiques.readFileSync(pathBoutiques.join(__dirname, "boutiques.json"), "utf8"));
  for (const boutique of Array.isArray(catalog) ? catalog : []) {
    if (boutique?.id) RESERVED_BOUTIQUES[String(boutique.id).trim().toUpperCase()] = boutique;
  }
} catch (error) {
  console.error("Chargement du catalogue boutiques impossible:", error.message);
}

if (!RESERVED_BOUTIQUES["BOUTIQUE-SOLEIL"]) {
  RESERVED_BOUTIQUES["BOUTIQUE-SOLEIL"] = {
    id: "BOUTIQUE-SOLEIL",
    nom: "Boutique Soleil",
    agentHumain: "Amina",
    roleAgent: "commandes",
    voix: "fr-FR-DeniseNeural",
    textes: {
      salutation: "Bonjour, vous appelez la boutique Soleil. Amina a été prévenue de votre appel et prendra le relais dès qu'elle se libère. En attendant, je peux vous donner nos horaires d'ouverture ou notre adresse : posez votre question à la voix ou utilisez le clavier.",
      horaires: "Nous sommes ouverts du lundi au samedi, de 8 h à 18 h. Amina est toujours prévenue de votre appel. Vous pouvez poser une autre question à la voix ou utiliser le clavier.",
      adresse: "Nous sommes situés au marché central. Amina est toujours prévenue de votre appel. Vous pouvez poser une autre question à la voix ou utiliser le clavier.",
      repli: "Je peux uniquement vous renseigner sur les horaires d'ouverture et l'adresse de la boutique. Utilisez la voix ou le clavier, ou patientez le temps qu'Amina prenne le relais.",
    },
    audios: {
      salutation: "audio/boutique-salutation.wav",
      horaires: "audio/boutique-horaires.wav",
      adresse: "audio/boutique-adresse.wav",
      repli: "audio/boutique-repli.wav",
    },
  };
}

// ---- Normalisation du catalogue : voix, indisponibilité, FAQ ----
const BOUTIQUE_ALLOWED_VOICES = ["fr-FR-DeniseNeural", "fr-FR-HenriNeural"];
const BOUTIQUE_TEXT_MAX_LENGTH = 500;
const BOUTIQUE_FAQ_MAX_ITEMS = 5;
const BOUTIQUE_FAQ_LABEL_MAX_LENGTH = 40;
const BOUTIQUE_FAQ_KEYWORDS_MAX_ITEMS = 8;
const BOUTIQUE_FAQ_KEYWORD_MAX_LENGTH = 30;
const BOUTIQUE_FAQ_ANSWER_MAX_LENGTH = 300;
const DEFAULT_BOUTIQUE_UNAVAILABLE_TEXT =
  "Votre correspondant est totalement indisponible pour le moment. Il vous rappellera dès que possible. Au revoir.";

function cleanBoutiqueFaqLine(value) {
  return String(value || "").replace(/[<>]/g, "").trim();
}

function normalizeBoutiqueFaq(rawFaq) {
  if (!Array.isArray(rawFaq)) return [];
  const seenIds = new Set();
  const normalized = [];
  for (const item of rawFaq) {
    if (!item || typeof item !== "object" || normalized.length >= BOUTIQUE_FAQ_MAX_ITEMS) break;
    const label = cleanBoutiqueFaqLine(item.label).slice(0, BOUTIQUE_FAQ_LABEL_MAX_LENGTH);
    const reponse = cleanBoutiqueFaqLine(item.reponse).slice(0, BOUTIQUE_FAQ_ANSWER_MAX_LENGTH);
    const motsCles = (Array.isArray(item.motsCles) ? item.motsCles : [])
      .map((keyword) => cleanBoutiqueFaqLine(keyword).slice(0, BOUTIQUE_FAQ_KEYWORD_MAX_LENGTH))
      .filter(Boolean)
      .slice(0, BOUTIQUE_FAQ_KEYWORDS_MAX_ITEMS);
    if (!label || !reponse || motsCles.length === 0) continue;
    let id = cleanBoutiqueFaqLine(item.id).slice(0, 60) ||
      `faq-${normalized.length + 1}-${Math.random().toString(36).slice(2, 8)}`;
    while (seenIds.has(id)) id = `${id}-${Math.random().toString(36).slice(2, 6)}`;
    seenIds.add(id);
    normalized.push({ id, label, motsCles, reponse });
  }
  return normalized;
}

for (const boutique of Object.values(RESERVED_BOUTIQUES)) {
  boutique.textes = { ...(boutique.textes || {}) };
  if (!boutique.textes.indisponible) {
    boutique.textes.indisponible = DEFAULT_BOUTIQUE_UNAVAILABLE_TEXT;
  }
  if (!BOUTIQUE_ALLOWED_VOICES.includes(boutique.voix)) {
    boutique.voix = BOUTIQUE_ALLOWED_VOICES[0];
  }
  boutique.faq = normalizeBoutiqueFaq(boutique.faq);
}

app.get("/api/boutiques", (req, res) => {
  res.json(Object.values(RESERVED_BOUTIQUES));
});

// TTS serveur (msedge-tts) pour la voix des boutiques — optionnel : si le
// paquet n'est pas installé, la route répond 503 et le client repli sur WAV.
let MsEdgeTTS = null;
let OUTPUT_FORMAT = null;
try {
  ({ MsEdgeTTS, OUTPUT_FORMAT } = require("msedge-tts"));
} catch (error) {
  console.warn("msedge-tts indisponible : /api/boutique-tts répondra 503");
}

const boutiqueTtsCache = new Map();

async function generateBoutiqueTts(voice, text) {
  const tts = new MsEdgeTTS({
    connectionTimeoutMs: 7000,
    synthesisTimeoutMs: 7000,
  });
  await tts.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
  const { audioStream } = tts.toStream(text);
  const chunks = [];

  return new Promise((resolve, reject) => {
    audioStream.on("data", (chunk) => chunks.push(chunk));
    audioStream.on("end", () => resolve(Buffer.concat(chunks)));
    audioStream.on("error", reject);
  });
}

app.get("/api/boutique-tts", async (req, res) => {
  if (!MsEdgeTTS) {
    return res.status(503).json({ error: "Synthèse vocale temporairement indisponible" });
  }
  const boutiqueId = getBoutiqueId(req.query?.boutiqueId);
  const type = String(req.query?.type || "");
  const isFaq = type === "faq";
  const validTypes = ["salutation", "horaires", "adresse", "repli", "indisponible"];
  if (!isFaq && !validTypes.includes(type)) {
    return res.status(400).json({ error: "Type de texte boutique invalide" });
  }

  const boutique = RESERVED_BOUTIQUES[boutiqueId];
  let text = "";
  let faqId = "";
  if (isFaq) {
    faqId = String(req.query?.faqId || "").trim();
    const faqList = Array.isArray(boutique?.faq) ? boutique.faq : [];
    const faqItem = faqId ? faqList.find((item) => item && item.id === faqId) : null;
    if (!boutique || !faqItem) {
      return res.status(404).json({ error: "Question FAQ introuvable" });
    }
    text = faqItem.reponse;
  } else {
    text = boutique?.textes?.[type] ||
      (type === "indisponible" ? DEFAULT_BOUTIQUE_UNAVAILABLE_TEXT : "");
    if (!boutique || !text) {
      return res.status(404).json({ error: "Texte boutique introuvable" });
    }
  }

  const voice = BOUTIQUE_ALLOWED_VOICES.includes(boutique.voix)
    ? boutique.voix
    : BOUTIQUE_ALLOWED_VOICES[0];
  const cacheKey = isFaq
    ? `${boutiqueId}:faq:${faqId}:${voice}:${text}`
    : `${boutiqueId}:${type}:${voice}:${text}`;
  let generation = boutiqueTtsCache.get(cacheKey);
  if (!generation) {
    // Une seule génération concurrente par clé : les appels simultanés
    // partagent la même promesse, supprimée du cache en cas d'échec.
    generation = Promise.race([
      generateBoutiqueTts(voice, text),
      new Promise((_, reject) => {
        setTimeout(() => reject(new Error("Délai TTS dépassé")), 7000);
      }),
    ]);
    boutiqueTtsCache.set(cacheKey, generation);
    generation.catch(() => {
      if (boutiqueTtsCache.get(cacheKey) === generation) boutiqueTtsCache.delete(cacheKey);
    });
  }

  try {
    const buffer = await generation;
    res.set({
      "Content-Type": "audio/mpeg",
      "Cache-Control": "public, max-age=3600",
    });
    return res.send(buffer);
  } catch (error) {
    console.error("Génération TTS boutique impossible:", error.message);
    return res.status(503).json({ error: "Synthèse vocale temporairement indisponible" });
  }
});

// Aperçu audio d'un texte (éditeur boutique) : synthèse à la demande,
// sans toucher au cache du catalogue.
app.post("/api/boutique-tts/preview", async (req, res) => {
  if (!MsEdgeTTS) {
    return res.status(503).json({ error: "Synthèse vocale temporairement indisponible" });
  }
  const reqUserId = String(req.headers["x-user-id"] || "");
  const reqToken = String(req.headers["authorization"] || "").replace(/^Bearer\s+/i, "");
  if (!reqUserId || !validateAuthToken(reqUserId, reqToken)) {
    return res.status(403).json({ error: "Authentification invalide ou expirée" });
  }

  const voice = String(req.body?.voix || BOUTIQUE_ALLOWED_VOICES[0]).trim();
  if (!BOUTIQUE_ALLOWED_VOICES.includes(voice)) {
    return res.status(400).json({ error: "Voix invalide pour l'aperçu" });
  }
  const text = String(req.body?.text || "").replace(/[<>]/g, "").trim();
  if (!text) {
    return res.status(400).json({ error: "Le texte de l'aperçu ne peut pas être vide" });
  }
  if (text.length > BOUTIQUE_TEXT_MAX_LENGTH) {
    return res.status(400).json({
      error: `Le texte de l'aperçu dépasse la limite de ${BOUTIQUE_TEXT_MAX_LENGTH} caractères`,
    });
  }

  try {
    const buffer = await Promise.race([
      generateBoutiqueTts(voice, text),
      new Promise((_, reject) => {
        setTimeout(() => reject(new Error("Délai TTS dépassé")), 7000);
      }),
    ]);
    res.set({
      "Content-Type": "audio/mpeg",
      "Cache-Control": "no-store",
    });
    return res.send(buffer);
  } catch (error) {
    console.error("Aperçu TTS boutique impossible:", error.message);
    return res.status(503).json({ error: "Synthèse vocale temporairement indisponible" });
  }
});

// Personnalisation des textes par la boutique elle-même : un terminal
// authentifié sous BOUTIQUE-* peut mettre à jour ses propres textes.
app.post("/api/boutique-config", (req, res) => {
  const reqUserId = String(req.headers["x-user-id"] || "");
  const reqToken = String(req.headers["authorization"] || "").replace(/^Bearer\s+/i, "");
  if (!reqUserId || !validateAuthToken(reqUserId, reqToken)) {
    return res.status(403).json({ error: "Authentification invalide ou expirée" });
  }

  const boutiqueId = getBoutiqueId(reqUserId);
  const boutique = RESERVED_BOUTIQUES[boutiqueId];
  if (!boutique) {
    return res.status(404).json({ error: "Boutique inconnue : seul un identifiant BOUTIQUE-* enregistré peut personnaliser ses textes" });
  }

  const textes = req.body?.textes;
  if (!textes || typeof textes !== "object" || Array.isArray(textes)) {
    return res.status(400).json({ error: "Champ 'textes' requis" });
  }
  const validTypes = ["salutation", "horaires", "adresse", "repli", "indisponible"];
  const clean = {};
  for (const type of validTypes) {
    if (textes[type] === undefined) continue;
    const value = String(textes[type]).trim();
    if (!value) continue;
    if (value.length > BOUTIQUE_TEXT_MAX_LENGTH) {
      return res.status(400).json({ error: `Texte '${type}' trop long (${BOUTIQUE_TEXT_MAX_LENGTH} caractères max)` });
    }
    clean[type] = value;
  }

  // Voix TTS (optionnelle) : liste blanche de voix françaises.
  let voix = null;
  if (req.body?.voix !== undefined) {
    voix = String(req.body.voix).trim();
    if (!BOUTIQUE_ALLOWED_VOICES.includes(voix)) {
      return res.status(400).json({ error: "Voix invalide" });
    }
  }

  // FAQ dynamique (optionnelle) : jusqu'à 5 questions label/mots-clés/réponse.
  let faq = null;
  if (req.body?.faq !== undefined) {
    if (!Array.isArray(req.body.faq)) {
      return res.status(400).json({ error: "La FAQ doit être un tableau" });
    }
    if (req.body.faq.length > BOUTIQUE_FAQ_MAX_ITEMS) {
      return res.status(400).json({ error: `La FAQ ne peut pas contenir plus de ${BOUTIQUE_FAQ_MAX_ITEMS} questions` });
    }
    for (const [index, item] of req.body.faq.entries()) {
      const label = cleanBoutiqueFaqLine(item?.label);
      const reponse = cleanBoutiqueFaqLine(item?.reponse);
      const motsCles = (Array.isArray(item?.motsCles) ? item.motsCles : [])
        .map((keyword) => cleanBoutiqueFaqLine(keyword));
      if (!label || label.length > BOUTIQUE_FAQ_LABEL_MAX_LENGTH) {
        return res.status(400).json({ error: `Question ${index + 1} : titre requis (${BOUTIQUE_FAQ_LABEL_MAX_LENGTH} caractères max)` });
      }
      if (motsCles.length < 1 || motsCles.length > BOUTIQUE_FAQ_KEYWORDS_MAX_ITEMS ||
          motsCles.some((keyword) => keyword.length > BOUTIQUE_FAQ_KEYWORD_MAX_LENGTH)) {
        return res.status(400).json({ error: `Question ${index + 1} : indiquez entre 1 et ${BOUTIQUE_FAQ_KEYWORDS_MAX_ITEMS} mots-clés (${BOUTIQUE_FAQ_KEYWORD_MAX_LENGTH} caractères max)` });
      }
      if (!reponse || reponse.length > BOUTIQUE_FAQ_ANSWER_MAX_LENGTH) {
        return res.status(400).json({ error: `Question ${index + 1} : réponse vocale requise (${BOUTIQUE_FAQ_ANSWER_MAX_LENGTH} caractères max)` });
      }
    }
    faq = normalizeBoutiqueFaq(req.body.faq);
  }

  if (Object.keys(clean).length === 0 && !voix && !faq) {
    return res.status(400).json({ error: "Aucune modification fournie" });
  }

  if (Object.keys(clean).length > 0) {
    boutique.textes = { ...(boutique.textes || {}), ...clean };
  }
  if (voix) boutique.voix = voix;
  if (faq) boutique.faq = faq;

  // Le cache TTS est indexé par texte : on purge les entrées de la boutique
  // pour que la nouvelle formulation soit synthétisée au prochain appel.
  for (const key of boutiqueTtsCache.keys()) {
    if (key.startsWith(`${boutiqueId}:`)) boutiqueTtsCache.delete(key);
  }

  // Persistance dans server/boutiques.json — disque éphémère sur Render :
  // les modifications repartent du catalogue par défaut au redéploiement.
  try {
    const fsConfig = require("fs");
    const pathConfig = require("path");
    const catalogPath = pathConfig.join(__dirname, "boutiques.json");
    let catalog = [];
    try {
      catalog = JSON.parse(fsConfig.readFileSync(catalogPath, "utf8"));
      if (!Array.isArray(catalog)) catalog = [];
    } catch (_) {
      catalog = [];
    }
    const entry = catalog.find((item) => String(item?.id || "").trim().toUpperCase() === boutiqueId);
    if (entry) {
      entry.textes = { ...(entry.textes || {}), ...boutique.textes };
      entry.voix = boutique.voix;
      entry.faq = boutique.faq;
    } else {
      catalog.push({ ...boutique, textes: { ...boutique.textes }, faq: [...boutique.faq] });
    }
    fsConfig.writeFileSync(catalogPath, JSON.stringify(catalog, null, 2));
  } catch (error) {
    console.error("Écriture de boutiques.json impossible:", error.message);
    // La personnalisation reste active en mémoire même si l'écriture échoue
  }

  // Notifier le terminal de la boutique pour rafraîchir son interface.
  notifyBoutiqueUser(boutiqueId, { type: "boutiques-updated", boutiqueId });

  return res.json({
    ok: true,
    boutique: { id: boutiqueId, textes: boutique.textes, voix: boutique.voix, faq: boutique.faq },
  });
});

// =========================================================
// APPELS MANQUÉS BOUTIQUE — journal en mémoire (Render : éphémère).
// L'appelant signale (POST) ; la boutique consulte (GET) et met à
// jour le statut (PATCH : mark-all-seen / mark-called-back).
// =========================================================
const BOUTIQUE_MISSED_CALL_REASONS = [
  "inactivity_60s",
  "caller_hangup",
  "boutique_refused",
  "boutique_offline",
];
const boutiqueMissedCalls = new Map(); // clé : `${boutiqueId}:${callId}`

function serializeBoutiqueMissedCall(record) {
  return {
    callId: record.callId,
    boutiqueId: record.boutiqueId,
    callerId: record.callerId,
    reason: record.reason,
    questions: [...(record.questions || [])],
    createdAt: record.createdAt,
    seen: record.seen === true,
    calledBack: record.calledBack === true,
    calledBackAt: record.calledBackAt || null,
  };
}

function readBoutiqueMissedCalls(boutiqueId) {
  const records = [];
  for (const record of boutiqueMissedCalls.values()) {
    if (record.boutiqueId !== boutiqueId) continue;
    records.push(serializeBoutiqueMissedCall(record));
  }
  records.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  return {
    records: records.slice(0, 30),
    unseenCount: records.filter((record) => !record.seen).length,
  };
}

function notifyBoutiqueUser(boutiqueId, message) {
  const target = users.get(boutiqueId);
  const socket = target && target.ws;
  if (socket && socket.readyState === WebSocket.OPEN) {
    try {
      socket.send(JSON.stringify(message));
    } catch (error) {
      console.warn("Notification boutique impossible:", error.message);
    }
  }
}

app.post("/api/boutiques/:id/missed-calls", (req, res) => {
  const boutiqueId = getBoutiqueId(req.params?.id);
  if (!RESERVED_BOUTIQUES[boutiqueId]) {
    return res.status(404).json({ error: "Boutique introuvable" });
  }
  const reqUserId = String(req.headers["x-user-id"] || "");
  const reqToken = String(req.headers["authorization"] || "").replace(/^Bearer\s+/i, "");
  if (!reqUserId || !validateAuthToken(reqUserId, reqToken)) {
    return res.status(403).json({ error: "Authentification invalide ou expirée" });
  }

  const callId = String(req.body?.callId || "").trim();
  if (!/^[a-z0-9-]{8,60}$/i.test(callId)) {
    return res.status(400).json({ error: "callId requis" });
  }
  const reason = String(req.body?.reason || "").trim();
  if (!BOUTIQUE_MISSED_CALL_REASONS.includes(reason)) {
    return res.status(400).json({ error: "Motif d'appel manqué invalide" });
  }
  let questions = [];
  if (req.body?.questions !== undefined) {
    if (!Array.isArray(req.body.questions)) {
      return res.status(400).json({ error: "questions doit être un tableau" });
    }
    if (req.body.questions.length > 10) {
      return res.status(400).json({ error: "Maximum 10 questions" });
    }
    questions = req.body.questions
      .map((question) => String(question || "").replace(/[<>]/g, "").replace(/\s+/g, " ").trim().slice(0, 80))
      .filter(Boolean);
  }

  const key = `${boutiqueId}:${callId}`;
  const existing = boutiqueMissedCalls.get(key);
  const record = {
    ...existing,
    callId,
    boutiqueId,
    callerId: existing?.callerId || reqUserId,
    reason,
    questions: questions.length > 0 ? questions : existing?.questions || [],
    createdAt: existing?.createdAt || new Date().toISOString(),
    seen: existing?.seen === true,
    calledBack: existing?.calledBack === true,
    calledBackAt: existing?.calledBackAt || null,
  };
  boutiqueMissedCalls.set(key, record);

  // Limite mémoire : 200 appels manqués par boutique maximum.
  const boutiqueKeys = [...boutiqueMissedCalls.keys()].filter((k) => k.startsWith(`${boutiqueId}:`));
  if (boutiqueKeys.length > 200) {
    boutiqueKeys.slice(0, boutiqueKeys.length - 200).forEach((k) => boutiqueMissedCalls.delete(k));
  }

  notifyBoutiqueUser(boutiqueId, { type: "boutique:missed-call-updated", boutiqueId });
  return res.json({ success: true, missedCall: serializeBoutiqueMissedCall(record) });
});

app.get("/api/boutiques/:id/missed-calls", (req, res) => {
  const boutiqueId = getBoutiqueId(req.params?.id);
  if (!RESERVED_BOUTIQUES[boutiqueId]) {
    return res.status(404).json({ error: "Boutique introuvable" });
  }
  const reqUserId = String(req.headers["x-user-id"] || "");
  const reqToken = String(req.headers["authorization"] || "").replace(/^Bearer\s+/i, "");
  if (reqUserId !== boutiqueId || !validateAuthToken(reqUserId, reqToken)) {
    return res.status(403).json({ error: "Seul le compte de la boutique peut consulter ses appels manqués" });
  }
  const { records, unseenCount } = readBoutiqueMissedCalls(boutiqueId);
  return res.json({ missedCalls: records, unseenCount });
});

app.patch("/api/boutiques/:id/missed-calls", (req, res) => {
  const boutiqueId = getBoutiqueId(req.params?.id);
  if (!RESERVED_BOUTIQUES[boutiqueId]) {
    return res.status(404).json({ error: "Boutique introuvable" });
  }
  const reqUserId = String(req.headers["x-user-id"] || "");
  const reqToken = String(req.headers["authorization"] || "").replace(/^Bearer\s+/i, "");
  if (reqUserId !== boutiqueId || !validateAuthToken(reqUserId, reqToken)) {
    return res.status(403).json({ error: "Seul le compte de la boutique peut mettre à jour ses appels manqués" });
  }

  const action = String(req.body?.action || "").trim();
  if (action === "mark-all-seen") {
    let updated = 0;
    for (const [key, record] of boutiqueMissedCalls.entries()) {
      if (record.boutiqueId === boutiqueId && !record.seen) {
        record.seen = true;
        updated += 1;
      }
    }
    return res.json({ success: true, action, updated });
  }

  if (action === "mark-called-back") {
    const callId = String(req.body?.callId || "").trim();
    const record = boutiqueMissedCalls.get(`${boutiqueId}:${callId}`);
    if (!record) {
      return res.status(404).json({ error: "Appel manqué introuvable" });
    }
    record.calledBack = true;
    record.seen = true;
    record.calledBackAt = new Date().toISOString();
    return res.json({ success: true, action, missedCall: serializeBoutiqueMissedCall(record) });
  }

  return res.status(400).json({ error: "Action invalide" });
});

// Token LiveKit pour une room arbitraire (boutique), même signature JWT
// HS256 que buildLiveKitToken mais sans préfixe "meeting_".
function buildLiveKitRoomToken(roomName, identity, displayName) {
  if (!livekitConfigured()) return null;
  try {
    const apiKey = LIVEKIT_CONFIG.apiKey;
    const apiSecret = LIVEKIT_CONFIG.apiSecret;
    const now = Math.floor(Date.now() / 1000);
    const header = { alg: "HS256", typ: "JWT" };
    const payload = {
      iss: apiKey,
      sub: String(identity),
      name: String(displayName || identity).slice(0, 60),
      jti: `${String(identity).slice(0, 40)}_${now}`,
      nbf: now - 10,
      exp: now + 6 * 3600,
      video: {
        roomJoin: true,
        room: String(roomName),
        canPublish: true,
        canSubscribe: true,
        canPublishData: true,
      },
    };
    const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url");
    const data = `${b64(header)}.${b64(payload)}`;
    const signature = crypto.createHmac("sha256", apiSecret).update(data).digest("base64url");
    return `${data}.${signature}`;
  } catch (error) {
    console.error("[BOUTIQUE] Erreur génération token LiveKit :", error.message);
    return null;
  }
}

app.post("/api/boutique-token", async (req, res) => {
  try {
    const callId = String(req.body?.callId || "");
    const role = String(req.body?.role || "");
    if (!/^[a-z0-9-]{8,40}$/i.test(callId) || !["caller", "agent", "amina"].includes(role)) {
      return res.status(400).json({ error: "Paramètres d'appel boutique invalides" });
    }
    const reqUserId = String(req.headers["x-user-id"] || "");
    const reqToken = String(req.headers["authorization"] || "").replace(/^Bearer\s+/i, "");
    if (!reqUserId || !validateAuthToken(reqUserId, reqToken)) {
      return res.status(403).json({ error: "Authentification invalide ou expirée" });
    }

    const roomName = `boutique-${callId}`;
    const userId = role === "agent"
      ? `boutique-soleil-${callId}`
      : role === "amina"
        ? `Amina-${callId}`
        : `boutique-caller-${reqUserId}-${callId}`;
    const token = buildLiveKitRoomToken(
      roomName,
      userId,
      role === "agent"
        ? "Boutique Soleil"
        : role === "amina"
          ? "Amina"
          : getUserDisplayName(reqUserId) || reqUserId,
    );
    if (!token) {
      return res.status(503).json({ error: "LiveKit non configuré sur ce serveur" });
    }

    return res.json({ token, url: LIVEKIT_CONFIG.url, roomName });
  } catch (error) {
    console.error("Erreur API POST /api/boutique-token :", error);
    return res.status(500).json({ error: "Impossible de générer le token LiveKit boutique" });
  }
});

// Avis d'appel boutique indexés par callId (consultation via GET ?callId=)
const boutiqueNotices = new Map();

function getBoutiqueId(value) {
  return String(value || "BOUTIQUE-SOLEIL").trim().toUpperCase();
}

app.get("/api/boutique-notice", (req, res) => {
  const callId = String(req.query?.callId || "").trim();
  if (callId) {
    return res.json({ notice: boutiqueNotices.get(callId) || null });
  }
  // Compatibilité anciens clients : consultation par boutique (dernier appel connu)
  const boutiqueId = getBoutiqueId(req.query?.boutiqueId);
  let boutiqueNotice = null;
  for (const notice of boutiqueNotices.values()) {
    if (notice?.boutiqueId === boutiqueId) boutiqueNotice = notice;
  }
  return res.json({ notice: boutiqueNotice });
});

app.post("/api/boutique-notice", (req, res) => {
  const boutiqueId = getBoutiqueId(req.body?.boutiqueId);
  const callId = String(req.body?.callId || "");
  const state = String(req.body?.status || req.body?.state || "");
  if (!/^[a-z0-9-]{8,40}$/i.test(callId) || !["listening", "answering", "answered", "ended"].includes(state)) {
    return res.status(400).json({ error: "État d'appel boutique invalide" });
  }

  let boutiqueNotice = boutiqueNotices.get(callId) || null;

  if (state === "listening") {
    boutiqueNotice = {
      callId,
      state,
      status: state,
      boutiqueId,
      message: `Appel en cours pour la ${RESERVED_BOUTIQUES[boutiqueId]?.nom || boutiqueId}. Quelqu’un écoute le message. Tu n’es pas en ligne.`,
    };
  } else if (boutiqueNotice?.callId === callId) {
    if (state === "answering") {
      boutiqueNotice = { ...boutiqueNotice, state, status: state };
    } else {
      boutiqueNotice = {
        callId,
        state,
        status: state,
        boutiqueId,
        message: state === "answered" ? "Amina est en ligne" : "Appel terminé",
      };
    }
  }

  boutiqueNotices.set(callId, boutiqueNotice);

  // Éviction légère : les avis terminés partent en premier quand la map grossit
  if (boutiqueNotices.size > 500) {
    for (const [key, notice] of boutiqueNotices) {
      if (boutiqueNotices.size <= 400) break;
      if (notice?.status === "ended") boutiqueNotices.delete(key);
    }
  }

  return res.json({ notice: boutiqueNotice });
});

// Obtenir une r\u00E9union par ID
app.get("/api/meeting/:meetingId", async (req, res) => {
  try {
    const { meetingId } = req.params;
    const doc = await db.collection("meetings").doc(meetingId).get();
    if (!doc.exists) {
      return res.status(404).json({ error: "R\u00E9union introuvable" });
    }
    res.json({ id: doc.id, ...doc.data() });
  } catch (error) {
    console.error("\u274C Erreur API /api/meeting:", error);
    res.status(500).json({ error: "Erreur serveur" });
  }
});

// Modifier une r\u00E9union
app.patch("/api/meeting/:meetingId", async (req, res) => {
  try {
    const { meetingId } = req.params;
    const updates = req.body;
    
    const doc = await db.collection("meetings").doc(meetingId).get();
    if (!doc.exists) {
      return res.status(404).json({ error: "R\u00E9union introuvable" });
    }
    
    const meeting = doc.data();
    
    // V\u00E9rifier que l'utilisateur est le cr\u00E9ateur
    const userId = req.body.userId;
    if (meeting.createdBy !== userId) {
      return res.status(403).json({ error: "Non autoris\u00E9" });
    }
    
    // Mettre \u00E0 jour les champs autoris\u00E9s
    const allowedUpdates = ['title', 'description', 'scheduledAt', 'durationMin', 'isVideo'];
    const sanitizedUpdates = {};
    for (const key of allowedUpdates) {
      if (updates[key] !== undefined) {
        sanitizedUpdates[key] = updates[key];
      }
    }
    
    await db.collection("meetings").doc(meetingId).update(sanitizedUpdates);
    
    const updatedDoc = await db.collection("meetings").doc(meetingId).get();
    res.json({ id: updatedDoc.id, ...updatedDoc.data() });
  } catch (error) {
    console.error("\u274C Erreur API PATCH /api/meeting:", error);
    res.status(500).json({ error: "Erreur serveur" });
  }
});

// Obtenir les participants d'une r\u00E9union
app.get("/api/meeting/:meetingId/participants", async (req, res) => {
  try {
    const { meetingId } = req.params;
    const doc = await db.collection("meetings").doc(meetingId).get();
    if (!doc.exists) {
      return res.status(404).json({ error: "R\u00E9union introuvable" });
    }
    
    const meeting = doc.data();
    const participants = [];
    
    // Participants depuis la salle live si live
    if (meeting.status === "live" && meeting.roomId) {
      const room = roomManager.rooms.get(meeting.roomId);
      if (room) {
        for (const [userId, data] of room.participants.entries()) {
          if (data.state === "JOINED") {
            participants.push({ userId, state: data.state });
          }
        }
      }
    }
    
    // Ajouter les participants list\u00E9s dans la r\u00E9union
    if (meeting.participants) {
      meeting.participants.forEach(userId => {
        if (!participants.find(p => p.userId === userId)) {
          participants.push({ userId, state: "INVITED" });
        }
      });
    }
    
    res.json(participants);
  } catch (error) {
    console.error("\u274C Erreur API /api/meeting/participants:", error);
    res.status(500).json({ error: "Erreur serveur" });
  }
});

// Ajouter un participant
app.post("/api/meeting/:meetingId/participants", async (req, res) => {
  try {
    const { meetingId } = req.params;
    const { userId } = req.body;
    
    const doc = await db.collection("meetings").doc(meetingId).get();
    if (!doc.exists) {
      return res.status(404).json({ error: "R\u00E9union introuvable" });
    }
    
    const meeting = doc.data();
    const participants = meeting.participants || [];
    
    if (!participants.includes(userId)) {
      participants.push(userId);
      await db.collection("meetings").doc(meetingId).update({ participants });
    }
    
    res.json({ userId, meetingId });
  } catch (error) {
    console.error("\u274C Erreur API POST /api/meeting/participants:", error);
    res.status(500).json({ error: "Erreur serveur" });
  }
});

// Retirer un participant
app.delete("/api/meeting/:meetingId/participants/:userId", async (req, res) => {
  try {
    const { meetingId, userId } = req.params;
    
    const doc = await db.collection("meetings").doc(meetingId).get();
    if (!doc.exists) {
      return res.status(404).json({ error: "R\u00E9union introuvable" });
    }
    
    const meeting = doc.data();
    const participants = (meeting.participants || []).filter(id => id !== userId);
    
    await db.collection("meetings").doc(meetingId).update({ participants });
    
    // Si la r\u00E9union est live, retirer de la salle
    if (meeting.status === "live" && meeting.roomId) {
      roomManager.leave(meeting.roomId, userId);
    }
    
    res.json({ success: true });
  } catch (error) {
    console.error("\u274C Erreur API DELETE /api/meeting/participants:", error);
    res.status(500).json({ error: "Erreur serveur" });
  }
});

// Chat de r\u00E9union - Envoyer un message
app.post("/api/meeting/:meetingId/chat", async (req, res) => {
  try {
    const { meetingId } = req.params;
    const { message, userId, timestamp } = req.body;
    
    const chatRef = db.collection("meetings").doc(meetingId).collection("chat");
    const newMessage = {
      message,
      userId,
      timestamp: timestamp || Date.now(),
      id: `msg_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`
    };
    
    await chatRef.doc(newMessage.id).set(newMessage);
    
    // Diffuser le message aux participants en salle live
    const doc = await db.collection("meetings").doc(meetingId).get();
    if (doc.exists) {
      const meeting = doc.data();
      if (meeting.status === "live" && meeting.roomId) {
        const room = roomManager.rooms.get(meeting.roomId);
        if (room) {
          const broadcastMessage = {
            type: "meeting-chat",
            meetingId,
            message: newMessage
          };
          for (const [userId, data] of room.participants.entries()) {
            if (data.state === "JOINED") {
              const user = users.get(userId);
              if (user?.ws && user.ws.readyState === WebSocket.OPEN) {
                user.ws.send(JSON.stringify(broadcastMessage));
              }
            }
          }
        }
      }
    }
    
    res.json(newMessage);
  } catch (error) {
    console.error("\u274C Erreur API POST /api/meeting/chat:", error);
    res.status(500).json({ error: "Erreur serveur" });
  }
});

// Chat de r\u00E9union - Obtenir l'historique
app.get("/api/meeting/:meetingId/chat", async (req, res) => {
  try {
    const { meetingId } = req.params;
    const chatRef = db.collection("meetings").doc(meetingId).collection("chat");
    const snapshot = await chatRef.orderBy("timestamp", "desc").limit(100).get();
    
    const messages = snapshot.docs.map(doc => doc.data()).reverse();
    res.json(messages);
  } catch (error) {
    console.error("\u274C Erreur API GET /api/meeting/chat:", error);
    res.status(500).json({ error: "Erreur serveur" });
  }
});

// Lever la main
app.post("/api/meeting/:meetingId/raise-hand", async (req, res) => {
  try {
    const { meetingId } = req.params;
    const { userId } = req.body;
    
    const doc = await db.collection("meetings").doc(meetingId).get();
    if (!doc.exists) {
      return res.status(404).json({ error: "R\u00E9union introuvable" });
    }
    
    const meeting = doc.data();
    if (meeting.status === "live" && meeting.roomId) {
      const room = roomManager.rooms.get(meeting.roomId);
      if (room) {
        const broadcastMessage = {
          type: "meeting-hand-raised",
          meetingId,
          userId
        };
        for (const [uid, data] of room.participants.entries()) {
          if (data.state === "JOINED") {
            const user = users.get(uid);
            if (user?.ws && user.ws.readyState === WebSocket.OPEN) {
              user.ws.send(JSON.stringify(broadcastMessage));
            }
          }
        }
      }
    }
    
    res.json({ success: true });
  } catch (error) {
    console.error("\u274C Erreur API POST /api/meeting/raise-hand:", error);
    res.status(500).json({ error: "Erreur serveur" });
  }
});

// Baisser la main
app.post("/api/meeting/:meetingId/lower-hand", async (req, res) => {
  try {
    const { meetingId } = req.params;
    const { userId } = req.body;
    
    const doc = await db.collection("meetings").doc(meetingId).get();
    if (!doc.exists) {
      return res.status(404).json({ error: "R\u00E9union introuvable" });
    }
    
    const meeting = doc.data();
    if (meeting.status === "live" && meeting.roomId) {
      const room = roomManager.rooms.get(meeting.roomId);
      if (room) {
        const broadcastMessage = {
          type: "meeting-hand-lowered",
          meetingId,
          userId
        };
        for (const [uid, data] of room.participants.entries()) {
          if (data.state === "JOINED") {
            const user = users.get(uid);
            if (user?.ws && user.ws.readyState === WebSocket.OPEN) {
              user.ws.send(JSON.stringify(broadcastMessage));
            }
          }
        }
      }
    }
    
    res.json({ success: true });
  } catch (error) {
    console.error("\u274C Erreur API POST /api/meeting/lower-hand:", error);
    res.status(500).json({ error: "Erreur serveur" });
  }
});

// Envoyer une r\u00E9action
app.post("/api/meeting/:meetingId/reaction", async (req, res) => {
  try {
    const { meetingId } = req.params;
    const { userId, reaction, timestamp } = req.body;
    
    const doc = await db.collection("meetings").doc(meetingId).get();
    if (!doc.exists) {
      return res.status(404).json({ error: "R\u00E9union introuvable" });
    }
    
    const meeting = doc.data();
    if (meeting.status === "live" && meeting.roomId) {
      const room = roomManager.rooms.get(meeting.roomId);
      if (room) {
        const broadcastMessage = {
          type: "meeting-reaction",
          meetingId,
          userId,
          reaction,
          timestamp: timestamp || Date.now()
        };
        for (const [uid, data] of room.participants.entries()) {
          if (data.state === "JOINED") {
            const user = users.get(uid);
            if (user?.ws && user.ws.readyState === WebSocket.OPEN) {
              user.ws.send(JSON.stringify(broadcastMessage));
            }
          }
        }
      }
    }
    
    res.json({ success: true });
  } catch (error) {
    console.error("\u274C Erreur API POST /api/meeting/reaction:", error);
    res.status(500).json({ error: "Erreur serveur" });
  }
});

// Obtenir les permissions d'un utilisateur
app.get("/api/meeting/:meetingId/permissions/:userId", async (req, res) => {
  try {
    const { meetingId, userId } = req.params;
    
    const doc = await db.collection("meetings").doc(meetingId).get();
    if (!doc.exists) {
      return res.status(404).json({ error: "R\u00E9union introuvable" });
    }
    
    const meeting = doc.data();
    const isCreator = meeting.createdBy === userId;
    
    // Pour l'instant, permissions simples
    const permissions = {
      canModify: isCreator,
      canRemoveParticipants: isCreator,
      canEndMeeting: isCreator,
      canMuteOthers: isCreator, // H\u00F4te peut forcer mute micro/cam via signal
      canChat: true
    };
    
    res.json(permissions);
  } catch (error) {
    console.error("\u274C Erreur API GET /api/meeting/permissions:", error);
    res.status(500).json({ error: "Erreur serveur" });
  }
});

// Mettre \u00E0 jour les permissions
app.patch("/api/meeting/:meetingId/permissions/:userId", async (req, res) => {
  try {
    const { meetingId, userId } = req.params;
    const permissions = req.body;
    
    const doc = await db.collection("meetings").doc(meetingId).get();
    if (!doc.exists) {
      return res.status(404).json({ error: "R\u00E9union introuvable" });
    }
    
    const meeting = doc.data();
    const isCreator = meeting.createdBy === userId;
    
    // Seul le cr\u00E9ateur peut modifier les permissions
    if (!isCreator) {
      return res.status(403).json({ error: "Non autoris\u00E9" });
    }
    
    // Stocker les permissions personnalis\u00E9es dans Firestore
    const permissionsRef = db.collection("meetings").doc(meetingId).collection("permissions").doc(userId);
    await permissionsRef.set(permissions, { merge: true });
    
    res.json(permissions);
  } catch (error) {
    console.error("\u274C Erreur API PATCH /api/meeting/permissions:", error);
    res.status(500).json({ error: "Erreur serveur" });
  }
});

// =========================================================
// HEARTBEAT (Garde les connexions actives)
// =========================================================
const interval = setInterval(() => {
  wss.clients.forEach((ws) => {
    if (ws.isAlive === false) {
      ws.missedHeartbeatIntervals = (ws.missedHeartbeatIntervals || 0) + 1;
      if (ws.missedHeartbeatIntervals >= 2) {
        console.log(`[HEARTBEAT] Client removed after 2 missed checks: ${ws.userId || "unknown"}`);
        if (ws.userId && users.get(ws.userId)?.ws === ws) {
          const existingUser = users.get(ws.userId);
          users.set(ws.userId, { ws: null, pushToken: existingUser.pushToken });
          roomManager.markLeftInAllRooms(ws.userId);
        }
        return ws.terminate();
      }
      console.warn(`[HEARTBEAT] Missed check for ${ws.userId || "unknown"}; verifying again before disconnect.`);
    } else {
      ws.missedHeartbeatIntervals = 0;
    }

    ws.isAlive = false;

    try {
      ws.ping();
      ws.send(JSON.stringify({ type: "ping" }));
    } catch (e) {
      console.error("Erreur envoi ping :", e);
    }
  });
}, 30000);

wss.on("close", () => {
  clearInterval(interval);
});

// =========================================================
// GESTION DES CONNEXIONS WEBSOCKET
// =========================================================
wss.on("connection", (ws) => {
  ws.isAlive = true;
  ws.missedHeartbeatIntervals = 0;

  ws.on("pong", () => {
    ws.isAlive = true;
  });

  ws.on("message", async (message) => {
    ws.isAlive = true;

    try {
      const data = JSON.parse(message);
      // R\u00E9cup\u00E9ration de la propri\u00E9t\u00E9 isVideo transmise par le client
      const {
        type,
        userId,
        pushToken,
        targetId,
        offer,
        answer,
        candidate,
        isVideo,
        isVideoUpgrade,
        callId,
      } = data;

      if (type === "pong") {
        return;
      }

      // 1. Enregistrement / Reconnexion de l'utilisateur
      if (type === "register-user") {
        const { authToken } = data;

        if (typeof data.displayName === "string") {
          const cleanName = data.displayName.replace(/[<>"'`]/g, "").trim().slice(0, 40);
          if (cleanName) userDisplayNames.set(userId, cleanName);
        }

        // V\u00C9RIFICATION DE LA PR\u00C9SENCE DANS LA MAP
        if (users.has(userId)) {
          const existingUser = users.get(userId);
          const storedTokenData = userAuthTokens.get(userId);

          // V\u00E9rifier le token d'authentification avec expiration
          if (storedTokenData && !validateAuthToken(userId, authToken)) {
            // Auto-r\u00E9paration : si aucune session VIVANTE n'existe pour ce
            // compte (socket null, ferm\u00E9, ou CE socket-ci), r\u00E9-\u00E9mettre un
            // token neuf au lieu d'enfermer le client dans un rejet infini.
            // Un appareil au token p\u00E9rim\u00E9 (vieille appli, stockage vid\u00E9,
            // red\u00E9ploiement Render) peut ainsi se r\u00E9inscrire tout seul.
            // La protection anti-usurpation est conserv\u00E9e : si une AUTRE
            // socket vivante utilise d\u00E9j\u00E0 ce compte, le rejet reste ferme.
            const liveSocket =
              existingUser.ws && existingUser.ws.readyState === WebSocket.OPEN
                ? existingUser.ws
                : null;
            // Un socket qui a déjà raté un contrôle de heartbeat est mort en
            // pratique (appli tuée sans close, réseau coupé) : on le traite
            // comme une session fermée plutôt que comme une usurpation.
            const staleSocket = !!(
              liveSocket && (liveSocket.missedHeartbeatIntervals || 0) >= 1
            );
            const isHijackAttempt = !!(liveSocket && !staleSocket && liveSocket !== ws);

            if (!isHijackAttempt) {
              if (staleSocket && liveSocket !== ws) {
                console.warn(
                  `🔌 Socket fantôme détecté pour ${userId} (heartbeat raté) : fermeture puis ré-émission d'un token neuf`,
                );
                liveSocket.userId = null;
                liveSocket.terminate();
              }
              const reissued = generateAuthToken(userId);
              userAuthTokens.set(userId, { token: reissued, createdAt: Date.now() });
              console.warn(
                `\uD83D\uDD01 Token inconnu/expir\u00E9 pour ${userId} mais session inactive : r\u00E9-\u00E9mission d'un token neuf`,
              );
            } else {
              console.warn(`\u26A0\uFE0F Token invalide ou expir\u00E9 pour ${userId}, rejet de l'enregistrement (session active ailleurs)`);
              ws.send(
                JSON.stringify({
                  type: "registration-error",
                  reason: "Token d'authentification invalide ou expir\u00E9",
                }),
              );
              return;
            }
          }

          console.log(
            `\uD83D\uDD04 Utilisateur ${userId} d\u00E9j\u00E0 pr\u00E9sent dans la Map. Mise \u00E0 jour de la connexion...`,
          );

          // Fermer l'ancien socket s'il existe et qu'il est encore actif
          if (existingUser.ws && existingUser.ws !== ws) {
            existingUser.ws.userId = null;
            existingUser.ws.terminate();
          }

          // Mise \u00E0 jour : Nouveau socket + mise \u00E0 jour du token
          users.set(userId, {
            ws: ws,
            pushToken: pushToken || existingUser.pushToken || null,
          });
          
          // IMPORTANT: D\u00E9finir ws.userId pour les v\u00E9rifications ult\u00E9rieures
          ws.userId = userId;
        } else {
          // Nouvel utilisateur : g\u00E9n\u00E9rer un token
          const newToken = generateAuthToken(userId);
          userAuthTokens.set(userId, { token: newToken, createdAt: Date.now() });

          console.log(
            `\u2728 Nouvel utilisateur enregistr\u00E9 dans la Map : ${userId} avec token`,
          );
          users.set(userId, {
            ws: ws,
            pushToken: pushToken || null,
          });

          // IMPORTANT: D\u00E9finir ws.userId pour les v\u00E9rifications ult\u00E9rieures
          ws.userId = userId;
        }

        const currentUser = users.get(userId);
        const currentTokenData = userAuthTokens.get(userId);
        const currentToken = currentTokenData ? currentTokenData.token : null;

        console.log(
          `\uD83D\uDC64 Statut : ${userId} | Token FCM : ${currentUser.pushToken || "Aucun"} | Token Auth : ${currentToken ? "existant" : "g\u00E9n\u00E9r\u00E9"}`,
        );
        console.log(
          "\uD83D\uDC65 Liste globale des utilisateurs enregistr\u00E9s :",
          Array.from(users.keys()),
        );

        // Annuler le d\u00E9lai de gr\u00E2ce si l'utilisateur se reconnecte
        roomManager.cancelGracePeriod(userId);

        // IMPORTANT: D\u00E9finir ws.userId pour les v\u00E9rifications ult\u00E9rieures
        ws.userId = userId;

        // V\u00E9rifier si l'utilisateur a des notifications de meeting en attente
        if (typeof meetingManager !== 'undefined') {
          await meetingManager._checkPendingMeetingNotifications(userId);
        }

        ws.send(
          JSON.stringify({
            type: "registered",
            userId: userId,
            authToken: currentToken,
          }),
        );
        return;
      }

      // 2. Fournir les iceServers TURN (identifiants \u00E9ph\u00E9m\u00E8res par session)
      if (type === "get-ice-servers") {
        ws.send(
          JSON.stringify({
            type: "ice-servers",
            iceServers: iceServersPourSession(),
          }),
        );
        return;
      }

      // 1. Mise \u00E0 jour dans 'call-user' pour inclure le statut RINGING et le notId
      // Dans wss.on("message"):
      if (type === "call-user") {
        const targetUser = users.get(targetId);
        const targetWs = targetUser?.ws;
        const callTypeLabel = isVideo ? "vid\u00E9o" : "audio";

        const newCallId = `call_${Date.now()}_${ws.userId}`;
        const notificationId =
          data.notId || Math.floor(100000 + Math.random() * 900000);

        // Enregistrement de l'appel avec le statut RINGING
        pendingCalls.set(newCallId, {
          from: ws.userId,
          targetId: targetId,
          offer: offer,
          isVideo: !!isVideo,
          status: "RINGING",
          notId: notificationId,
        });

        setTimeout(() => pendingCalls.delete(newCallId), 45000);

        if (targetWs && targetWs.readyState === WebSocket.OPEN) {
          targetWs.send(
            JSON.stringify({
              type: "incoming-call",
              callId: newCallId,
              from: ws.userId,
              offer: offer,
              isVideo: !!isVideo,
              notId: notificationId,
            }),
          );

          if (targetUser.pushToken) {
            await envoyerNotificationPush(
              targetUser.pushToken,
              ws.userId,
              `Appel ${callTypeLabel} de ${ws.userId}`,
              ws.userId,
              newCallId,
              isVideo,
              notificationId,
            );
          }
        } else if (targetUser?.pushToken) {
          await envoyerNotificationPush(
            targetUser.pushToken,
            ws.userId,
            `Appel ${callTypeLabel} de ${ws.userId}`,
            ws.userId,
            newCallId,
            isVideo,
            notificationId,
          );

          ws.send(JSON.stringify({ type: "user-offline", targetId: targetId }));
        } else {
          ws.send(JSON.stringify({ type: "user-offline", targetId: targetId }));
        }
        return;
      }

      // 3. R\u00E9cup\u00E9rer l'offre SDP compl\u00E8te si l'application est ouverte via la notification FCM
      if (type === "get-offer") {
        const callData = pendingCalls.get(callId);
        if (callData) {
          ws.send(
            JSON.stringify({
              type: "call-offer-details",
              callId: callId,
              from: callData.from,
              offer: callData.offer,
              isVideo: callData.isVideo,
            }),
          );
        } else {
          ws.send(
            JSON.stringify({
              type: "call-expired",
              callId: callId,
            }),
          );
        }
        return;
      }

      // 4. Transmettre la r\u00E9ponse (B -> A)
      // Envoy\u00E9 par : B (celui qui r\u00E9pond) -> Re\u00E7u par : A (l'appelant)
      // Pourquoi : Transmettre la r\u00E9ponse SDP \u00E0 l'appelant
      if (type === "answer-call") {
        // Retrouver l'appel associ\u00E9 et passer son statut \u00E0 ACCEPTED
        for (const [cId, callData] of pendingCalls.entries()) {
          if (callData.from === targetId || callData.targetId === ws.userId) {
            callData.status = "ACCEPTED";
            break;
          }
        }

        const targetWs = users.get(targetId)?.ws;
        if (targetWs && targetWs.readyState === WebSocket.OPEN) {
          targetWs.send(
            JSON.stringify({
              type: "call-answered",
              answer: answer,
              from: ws.userId, // Ajout de l'identifiant de l'exp\u00E9diteur
            }),
          );
        }
        return;
      }

      // 5. \u00C9changer les candidats ICE
      // Envoy\u00E9 par : A ou B -> Re\u00E7u par : l'autre participant
      // Pourquoi : Relayer les candidats ICE pour \u00E9tablir la connexion WebRTC
      if (type === "ice-candidate") {
        const targetWs = users.get(targetId)?.ws;
        if (targetWs && targetWs.readyState === WebSocket.OPEN) {
          targetWs.send(
            JSON.stringify({
              type: "ice-candidate",
              candidate: candidate,
              from: ws.userId, // Ajout de l'identifiant de l'exp\u00E9diteur
            }),
          );
        }
        return;
      }

      // 6. Refus d'un appel
      if (type === "call-refused") {
        const targetWs = users.get(targetId)?.ws;
        if (targetWs && targetWs.readyState === WebSocket.OPEN) {
          targetWs.send(
            JSON.stringify({
              type: "call-refused",
              from: ws.userId,
            }),
          );
        }
        return;
      }

      // 7. Fin d'un appel
      if (type === "call-end") {
        // Recherche si l'appel \u00E9tait toujours au statut RINGING lors du raccrochage
        for (const [cId, callData] of pendingCalls.entries()) {
          if (callData.from === ws.userId && callData.targetId === targetId) {
            if (callData.status === "RINGING") {
              const targetUser = users.get(targetId);
              if (targetUser && targetUser.pushToken) {
                // Envoi de la notification d'appel manqu\u00E9 avec le m\u00EAme notId pour remplacer l'ancienne
                envoyerNotificationAppelManque(
                  targetUser.pushToken,
                  ws.userId,
                  callData.isVideo,
                  callData.notId,
                );
              }
            }
            pendingCalls.delete(cId);
            break;
          }
        }

        const targetWs = users.get(targetId)?.ws;
        if (targetWs && targetWs.readyState === WebSocket.OPEN) {
          targetWs.send(
            JSON.stringify({
              type: type,
              from: ws.userId,
              target: targetId,
            }),
          );
        }
        return;
      }

      // 8. Restart ICE
      // Envoy\u00E9 par : A ou B -> Re\u00E7u par : l'autre participant
      // Pourquoi : Relancer la n\u00E9gociation ICE suite \u00E0 un changement de r\u00E9seau
      if (type === "restart-offer") {
        const targetWs = users.get(targetId)?.ws;
        if (targetWs && targetWs.readyState === WebSocket.OPEN) {
          targetWs.send(
            JSON.stringify({
              type: "restart-offer",
              offer: offer,
              from: ws.userId, // Ajout de l'identifiant de l'exp\u00E9diteur
              isVideo: data.isVideo,
              isVideoUpgrade: data.isVideoUpgrade, // Relay\u00E9 pour g\u00E9rer la transition audio \u2192 vid\u00E9o
            }),
          );
        }
        return;
      }

      // 9. Partage d'\u00E9cran (1-\u00E0-1)
      // Envoy\u00E9 par : A ou B -> Re\u00E7u par : l'autre participant
      // Pourquoi : Relayer l'\u00E9tat du partage d'\u00E9cran
      if (type === "screen-share-state") {
        const targetWs = users.get(targetId)?.ws;
        if (targetWs && targetWs.readyState === WebSocket.OPEN) {
          targetWs.send(
            JSON.stringify({
              type: "screen-share-state",
              active: !!data.active,
              from: ws.userId,
            }),
          );
        }
        return;
      }

      // 10. Like pour appel vid\u00E9o 1-\u00E0-1
      // Envoy\u00E9 par : A ou B -> Re\u00E7u par : l'autre participant
      // Pourquoi : Relayer les likes pendant les appels vid\u00E9o
      if (type === "call-like") {
        const targetWs = users.get(targetId)?.ws;
        if (targetWs && targetWs.readyState === WebSocket.OPEN) {
          targetWs.send(
            JSON.stringify({
              type: "call-like",
              emoji: data.emoji,
              userId: ws.userId,
            }),
          );
          console.log(`[LIKE-1TO1] Like relay\u00E9 de ${ws.userId} vers ${targetId}`);
        }
        return;
      }

      // =========================================================
      // APPEL DE GROUPE \u2014 Gestion des messages de groupe (Style WhatsApp)
      // =========================================================

      // 9. Cr\u00E9ation d'une salle d'appel de groupe
      // Envoy\u00E9 par : Cr\u00E9ateur -> Re\u00E7u par : Cr\u00E9ateur (confirmation) + Invit\u00E9s (invitation)
      // Pourquoi : Cr\u00E9er une nouvelle salle et inviter les participants simultan\u00E9ment
      if (type === "group-create") {
        try {
          const { isVideo, invitedIds } = data;

          console.log(`[GROUPE] group-create re\u00E7u de ${ws.userId || "?"} avec invitedIds:`, invitedIds);

          // a. V\u00E9rifier que ws.userId est d\u00E9fini (utilisateur enregistr\u00E9 via register-user)
          if (!ws.userId) {
            console.error(`[GROUPE] group-create refus\u00E9 : utilisateur non enregistr\u00E9`);
            ws.send(
              JSON.stringify({
                type: "group-error",
                roomId: null,
                reason: "Non enregistr\u00E9",
              }),
            );
            return;
          }

          // b. Valider invitedIds : Array.isArray && length > 0
          if (!Array.isArray(invitedIds) || invitedIds.length === 0) {
            console.error(`[GROUPE] group-create refus\u00E9 : invitedIds invalide`);
            ws.send(
              JSON.stringify({
                type: "group-error",
                roomId: null,
                reason: "invitedIds invalide",
              }),
            );
            return;
          }

          // c. createRoom(ws.userId, isVideo)
          const room = roomManager.createRoom(ws.userId, isVideo);
          console.log(`[GROUPE] Salle cr\u00E9\u00E9e : ${room.roomId}`);

          // d. invite(roomId, invitedIds, ws.userId) AVANT de construire le roster
          const inviteResults = roomManager.invite(room.roomId, invitedIds, ws.userId);
          console.log(`[GROUPE] R\u00E9sultats invitation :`, inviteResults);

          // e. getRoster(roomId) \u2192 roster COMPLET (cr\u00E9ateur JOINED + invit\u00E9s RINGING)
          const roster = roomManager.getRoster(room.roomId);
          console.log(`[GROUPE] Roster complet :`, roster);

          // f. Envoyer IMM\u00C9DIATEMENT au cr\u00E9ateur, AVANT toute notif push
          ws.send(
            JSON.stringify({
              type: "group-created",
              roomId: room.roomId,
              roster,
            }),
          );
          console.log(`[GROUPE] group-created envoy\u00E9 au cr\u00E9ateur ${ws.userId}`);

          // g. Ensuite seulement : boucle invitations (ws ouvert \u2192 group-invite, sinon pushToken \u2192 push, sinon group-error)
          for (const result of inviteResults) {
            if (result.success) {
              const invitedUser = users.get(result.userId);
              if (invitedUser?.ws && invitedUser.ws.readyState === WebSocket.OPEN) {
                invitedUser.ws.send(
                  JSON.stringify({
                    type: "group-invite",
                    roomId: room.roomId,
                    from: ws.userId,
                    isVideo: isVideo,
                    roster,
                  }),
                );
                console.log(`[GROUPE] group-invite envoy\u00E9 \u00E0 ${result.userId} (WebSocket)`);
              } else if (invitedUser?.pushToken) {
                // Utilisateur hors-ligne : envoyer notification Push
                const notId = Math.floor(100000 + Math.random() * 900000);
                await envoyerNotificationPush(
                  invitedUser.pushToken,
                  ws.userId,
                  `Appel ${isVideo ? "vid\u00E9o" : "audio"} de groupe`,
                  ws.userId,
                  room.roomId,
                  isVideo,
                  notId,
                  "group-invite",
                );
                console.log(`[GROUPE] notification push envoy\u00E9e \u00E0 ${result.userId}`);
              } else {
                // Ni connect\u00E9 ni token FCM \u2192 introuvable
                ws.send(
                  JSON.stringify({
                    type: "group-error",
                    roomId: room.roomId,
                    reason: `Introuvable: ${result.userId}`,
                  }),
                );
                console.log(`[GROUPE] utilisateur introuvable : ${result.userId}`);
              }
            } else if (result.reason === "Occup\u00E9") {
              // h. Pour reason === "Occup\u00E9" \u2192 envoyer group-busy au cr\u00E9ateur
              ws.send(
                JSON.stringify({
                  type: "group-busy",
                  roomId: room.roomId,
                  userId: result.userId,
                }),
              );
              console.log(`[GROUPE] utilisateur occup\u00E9 : ${result.userId}`);
            }
          }
        } catch (error) {
          // i. Tout le handler dans un try/catch : en cas d'exception, envoyer group-error au cr\u00E9ateur
          console.error(`[GROUPE] Erreur dans group-create :`, error);
          ws.send(
            JSON.stringify({
              type: "group-error",
              roomId: null,
              reason: error.message || "Erreur serveur",
            }),
          );
        }
        return;
      }

      // 10. Ajouter des participants \u00E0 une salle existante
      // Envoy\u00E9 par : Participant JOINED -> Re\u00E7u par : Nouveaux invit\u00E9s (invitation)
      // Pourquoi : Permettre d'ajouter des personnes pendant l'appel
      if (type === "group-add") {
        try {
          const { roomId, invitedIds } = data;

          console.log(`[GROUPE] group-add re\u00E7u de ${ws.userId || "?"} pour salle ${roomId} avec invitedIds:`, invitedIds);

          // V\u00E9rifier que l'\u00E9metteur est JOINED dans la salle
          if (!roomManager.isJoinedInRoom(roomId, ws.userId)) {
            console.error(`[GROUPE] group-add refus\u00E9 : ${ws.userId || "?"} n'est pas JOINED dans ${roomId}`);
            ws.send(
              JSON.stringify({
                type: "group-error",
                roomId,
                reason: "Non autoris\u00E9",
              }),
            );
            return;
          }

          // Validation : invitedIds doit \u00EAtre un tableau non vide
          if (!Array.isArray(invitedIds) || invitedIds.length === 0) {
            console.error(`[GROUPE] group-add refus\u00E9 : invitedIds invalide`);
            ws.send(
              JSON.stringify({
                type: "group-error",
                roomId,
                reason: "invitedIds invalide",
              }),
            );
            return;
          }

          const room = roomManager.rooms.get(roomId);
          if (!room) {
            console.error(`[GROUPE] group-add refus\u00E9 : salle ${roomId} introuvable`);
            ws.send(
              JSON.stringify({
                type: "group-error",
                roomId,
                reason: "Salle introuvable",
              }),
            );
            return;
          }

          // Inviter AVANT de lire le roster \u2192 roster complet
          const inviteResults = roomManager.invite(roomId, invitedIds, ws.userId);
          console.log(`[GROUPE] R\u00E9sultats invitation (group-add) :`, inviteResults);

          const roster = roomManager.getRoster(roomId);
          console.log(`[GROUPE] Roster complet (group-add) :`, roster);

          // Envoyer les invitations
          for (const result of inviteResults) {
            if (result.success) {
              const invitedUser = users.get(result.userId);
              if (invitedUser?.ws && invitedUser.ws.readyState === WebSocket.OPEN) {
                invitedUser.ws.send(
                  JSON.stringify({
                    type: "group-invite",
                    roomId,
                    from: ws.userId,
                    isVideo: room.isVideo,
                    roster,
                  }),
                );
                console.log(`[GROUPE] group-invite envoy\u00E9 \u00E0 ${result.userId} (WebSocket)`);
              } else if (invitedUser?.pushToken) {
                const notId = Math.floor(100000 + Math.random() * 900000);
                await envoyerNotificationPush(
                  invitedUser.pushToken,
                  ws.userId,
                  `Appel ${room.isVideo ? "vid\u00E9o" : "audio"} de groupe`,
                  ws.userId,
                  roomId,
                  room.isVideo,
                  notId,
                  "group-invite",
                );
                console.log(`[GROUPE] notification push envoy\u00E9e \u00E0 ${result.userId}`);
              } else {
                // Ni connect\u00E9 ni token FCM \u2192 introuvable
                ws.send(
                  JSON.stringify({
                    type: "group-error",
                    roomId,
                    reason: `Introuvable: ${result.userId}`,
                  }),
                );
                console.log(`[GROUPE] utilisateur introuvable : ${result.userId}`);
              }
            } else if (result.reason === "Occup\u00E9") {
              ws.send(
                JSON.stringify({
                  type: "group-busy",
                  roomId,
                  userId: result.userId,
                }),
              );
              console.log(`[GROUPE] utilisateur occup\u00E9 : ${result.userId}`);
            }
          }
        } catch (error) {
          console.error(`[GROUPE] Erreur dans group-add :`, error);
          ws.send(
            JSON.stringify({
              type: "group-error",
              roomId: data.roomId || null,
              reason: error.message || "Erreur serveur",
            }),
          );
        }
        return;
      }

      // 11. Rejoindre une salle (accepter l'invitation ou rejoindre apr\u00E8s refus)
      // Envoy\u00E9 par : Invit\u00E9 -> Re\u00E7u par : Invit\u00E9 (confirmation) + Autres JOINED (roster)
      // Pourquoi : Accepter une invitation ou rejoindre une salle active
      if (type === "group-join") {
        const { roomId } = data;

        // V\u00E9rifier que la salle existe
        // Apr\u00E8s un red\u00E9marrage, restaurer une salle live depuis Firestore si le
        // client se reconnecte avant la restauration g\u00E9n\u00E9rale au d\u00E9marrage.
        let room = roomManager.rooms.get(roomId);
        if (!room && typeof roomId === "string" && roomId.startsWith("room_meeting_")) {
          const meetingId = roomId.slice("room_meeting_".length);
          try {
            const meetingDoc = await db.collection("meetings").doc(meetingId).get();
            if (meetingDoc.exists) {
              const meeting = meetingDoc.data();
              if (meeting.status === "live" && meeting.roomId === roomId && meeting.endsAt > Date.now()) {
                // Plusieurs personnes peuvent revenir simultan\u00E9ment : r\u00E9utiliser
                // la salle cr\u00E9\u00E9e par la premi\u00E8re requ\u00EAte arriv\u00E9e apr\u00E8s la lecture.
                room = roomManager.rooms.get(roomId) ||
                  roomManager.createMeetingRoom(meetingId, meeting.isVideo, meeting.endsAt);
                console.log(`[MEETING] Salle live restaur\u00E9e \u00E0 la demande: ${roomId}`);
              }
            }
          } catch (error) {
            console.error(`[MEETING] \u00C9chec restauration salle ${roomId}:`, error);
          }
        }
        // Restaurer une salle d'ATTENTE apr\u00E8s red\u00E9marrage : seule la salle
        // live \u00E9tait restaur\u00E9e, la room_waiting_* devenait introuvable =>
        // les visiteurs reconnect\u00E9s ne rejoignaient plus la salle et ne
        // se voyaient plus entre eux (aucun roster => aucune offre WebRTC).
        if (!room && typeof roomId === "string" && roomId.startsWith("room_waiting_")) {
          const meetingId = roomId.slice("room_waiting_".length);
          try {
            const meetingDoc = await db.collection("meetings").doc(meetingId).get();
            if (meetingDoc.exists) {
              const meeting = meetingDoc.data();
              if (meeting.status === "scheduled" && (!meeting.endsAt || meeting.endsAt > Date.now())) {
                room = roomManager.rooms.get(roomId);
                if (!room) {
                  roomManager.rooms.set(roomId, { roomId, creatorId: null, isVideo: !!meeting.isVideo, isMeeting: true, isWaitingRoom: true, createdAt: Date.now(), endsAt: meeting.endsAt || (Date.now() + 24 * 3600 * 1000), participants: new Map() });
                  room = roomManager.rooms.get(roomId);
                  console.log(`[MEETING] Salle d'attente restaur\u00E9e \u00E0 la demande: ${roomId}`);
                }
              }
            }
          } catch (error) {
            console.error(`[MEETING] \u00C9chec restauration salle d'attente ${roomId}:`, error);
          }
        }
        if (!room) {
          ws.send(JSON.stringify({
            type: "group-error",
            roomId,
            reason: "Salle introuvable ou r\u00E9union termin\u00E9e",
          }));
          return;
        }
        if (room.isMeeting && !room.isWaitingRoom) {
          roomManager.leaveUserFromOtherRooms(ws.userId, roomId);
        }
        // Recover a stale membership in this meeting's own waiting room.
        if (room.isMeeting && !room.isWaitingRoom && String(roomId).startsWith("room_meeting_")) {
          const meetingId = String(roomId).slice("room_meeting_".length);
          const waitingRoomId = `room_waiting_${meetingId}`;
          const waitingRoom = roomManager.rooms.get(waitingRoomId);
          if (waitingRoom?.participants.has(ws.userId)) {
            roomManager.leave(waitingRoomId, ws.userId);
            console.log(`[MEETING] ${ws.userId} moved from ${waitingRoomId} to ${roomId}`);
          }
        }

        if (room.isWaitingRoom) {
          const waitingMeetingId = roomId.slice("room_waiting_".length);
          const waitingMeetingDoc = await db.collection("meetings").doc(waitingMeetingId).get();
          const waitingMeeting = waitingMeetingDoc.exists ? waitingMeetingDoc.data() : null;
          const waitingUsers = Array.isArray(waitingMeeting?.waitingUsers) ? waitingMeeting.waitingUsers : [];
          if (!waitingMeeting || waitingMeeting.status !== "scheduled" || waitingMeeting.createdBy === ws.userId || !waitingUsers.includes(ws.userId)) {
            ws.send(JSON.stringify({ type: "group-error", roomId, reason: "Acc?s r?serv? aux visiteurs en attente" }));
            return;
          }
        }
        if (roomManager.isUserInAnyRoom(ws.userId) && !room.participants.has(ws.userId)) {
          if (!room.isWaitingRoom) {
            // Salle de groupe / r\u00E9union live : conflit r\u00E9el, on refuse.
            ws.send(
              JSON.stringify({
                type: "group-error",
                roomId,
                reason: "Occup\u00E9",
              }),
            );
            return;
          }
          // Salle d'ATTENTE : une appartenance r\u00E9siduelle (reconnexion WebSocket,
          // crash, room RAM non nettoy\u00E9e) ne doit PAS emp\u00EAcher le join, sinon
          // les visiteurs n'obtiennent jamais de roster et ne se voient pas
          // (aucune offre WebRTC \u00E9chang\u00E9e). On purge les autres salles.
          console.log(`[GROUP] ${ws.userId} nettoyage pr\u00E9sence obsol\u00E8te avant join salle d'attente ${roomId}`);
          roomManager.leaveUserFromOtherRooms(ws.userId, roomId);
        }

        // Rejoindre la salle
        const joined = roomManager.join(roomId, ws.userId);
        if (!joined) {
          ws.send(
            JSON.stringify({
              type: "group-error",
              roomId,
              reason: "Impossible de rejoindre",
            }),
          );
          return;
        }

        // R\u00E9pondre au participant avec le roster
        const roster = roomManager.getRoster(roomId);
        ws.send(
          JSON.stringify({
            type: "group-joined",
            roomId,
            roster,
          }),
        );

        // Notifier les autres participants de l'arriv\u00E9e (pour Meeting)
        const meetingRoom = roomManager.rooms.get(roomId);
        if (meetingRoom) {
          for (const [participantId, participant] of meetingRoom.participants) {
            if (participantId !== ws.userId) {
              const user = users.get(participantId);
              if (user?.ws && user.ws.readyState === WebSocket.OPEN) {
                user.ws.send(JSON.stringify({
                  type: "meeting-participant-joined",
                  userId: ws.userId,
                }));
              }
            }
          }
        }
        return;
      }

      // 12. Refuser une invitation
      // Envoy\u00E9 par : Invit\u00E9 -> Re\u00E7u par : Tous JOINED (roster mis \u00E0 jour)
      // Pourquoi : Refuser une invitation sans fermer l'appel pour les autres
      if (type === "group-decline") {
        const { roomId } = data;

        const declined = roomManager.decline(roomId, ws.userId);
        if (!declined) {
          ws.send(
            JSON.stringify({
              type: "group-error",
              roomId,
              reason: "Impossible de refuser",
            }),
          );
        }
        return;
      }

      // 13. Quitter une salle
      // Envoy\u00E9 par : Participant JOINED -> Re\u00E7u par : Tous JOINED (roster mis \u00E0 jour)
      // Pourquoi : Quitter l'appel sans couper pour les autres
      if (type === "group-leave") {
        const { roomId } = data;

        // V\u00E9rifier que l'utilisateur est JOINED dans la salle
        if (!roomManager.isJoinedInRoom(roomId, ws.userId)) {
          ws.send(
            JSON.stringify({
              type: "group-error",
              roomId,
              reason: "Non JOINED dans cette salle",
            }),
          );
          return;
        }

        const left = roomManager.leave(roomId, ws.userId);
        if (!left) {
          ws.send(
            JSON.stringify({
              type: "group-error",
              roomId,
              reason: "Impossible de quitter",
            }),
          );
        }

        // Notifier les autres participants du d\u00E9part (pour Meeting)
        const room = roomManager.rooms.get(roomId);
        if (room) {
          for (const [participantId, participant] of room.participants) {
            const user = users.get(participantId);
            if (user?.ws && user.ws.readyState === WebSocket.OPEN) {
              user.ws.send(JSON.stringify({
                type: "meeting-participant-left",
                userId: ws.userId,
              }));
            }
          }
        }
        return;
      }

      // 14. Demander les informations d'une salle (application ouverte via notification)
      // Envoy\u00E9 par : Utilisateur -> Re\u00E7u par : Utilisateur (infos) ou group-ended (si ferm\u00E9e)
      // Pourquoi : R\u00E9cup\u00E9rer les infos de la salle quand l'app est ouverte via notification
      if (type === "group-get-info") {
        const { roomId } = data;

        const room = roomManager.rooms.get(roomId);
        if (!room) {
          ws.send(
            JSON.stringify({
              type: "group-ended",
              roomId,
              reason: "Salle ferm\u00E9e",
            }),
          );
          return;
        }

        const roster = roomManager.getRoster(roomId);
        ws.send(
          JSON.stringify({
            type: "group-info",
            roomId,
            isVideo: room.isVideo,
            roster,
          }),
        );
        return;
      }

      // 15. Signal WebRTC entre participants d'un groupe
      // Envoy\u00E9 par : Participant A JOINED -> Re\u00E7u par : Participant B JOINED
      // Pourquoi : Relayer les signaux WebRTC (offer, answer, ICE candidate) entre participants
      if (type === "group-signal") {
        const { roomId, targetId, payload } = data;

        // V\u00E9rifier que l'exp\u00E9diteur est JOINED dans la salle
        if (!roomManager.isJoinedInRoom(roomId, ws.userId)) {
          console.warn(`\u26A0\uFE0F Utilisateur ${ws.userId} n'est pas JOINED dans la salle ${roomId}`);
          return;
        }

        // V\u00E9rifier que le destinataire est JOINED dans la salle
        if (!roomManager.isJoinedInRoom(roomId, targetId)) {
          console.warn(`\u26A0\uFE0F Destinataire ${targetId} n'est pas JOINED dans la salle ${roomId}`);
          return;
        }

        // Relayer le signal vers le destinataire
        const targetUser = users.get(targetId);
        if (targetUser?.ws && targetUser.ws.readyState === WebSocket.OPEN) {
          targetUser.ws.send(
            JSON.stringify({
              type: "group-signal",
              roomId,
              from: ws.userId,
              payload,
            }),
          );
        }
        return;
      }

      // 16. Like entre participants d'un groupe
      // Envoy\u00E9 par : Participant A JOINED -> Re\u00E7u par : Tous les participants JOINED (sauf exp\u00E9diteur)
      // Pourquoi : Permettre aux participants d'envoyer des likes (\u2764\uFE0F) pendant l'appel
      if (type === "group-like") {
        const { roomId, emoji, userId } = data;

        console.log(`[LIKE] group-like re\u00E7u de ${userId} dans salle ${roomId}: ${emoji}`);

        // V\u00E9rifier que l'exp\u00E9diteur est JOINED dans la salle
        if (!roomManager.isJoinedInRoom(roomId, ws.userId)) {
          console.warn(`\u26A0\uFE0F [LIKE] Utilisateur ${ws.userId} n'est pas JOINED dans la salle ${roomId}`);
          return;
        }

        // Relayer le like \u00E0 tous les participants JOINED de la salle (sauf l'exp\u00E9diteur)
        const room = roomManager.rooms.get(roomId);
        if (!room) {
          console.warn(`\u26A0\uFE0F [LIKE] Salle ${roomId} introuvable`);
          return;
        }

        for (const [participantId, participant] of room.participants) {
          if (participantId !== userId && participant.state === "JOINED") {
            const participantUser = users.get(participantId);
            if (participantUser?.ws && participantUser.ws.readyState === WebSocket.OPEN) {
              participantUser.ws.send(
                JSON.stringify({
                  type: "group-like",
                  roomId,
                  emoji,
                  userId,
                }),
              );
              console.log(`\u2705 [LIKE] Like relay\u00E9 \u00E0 ${participantId}`);
            }
          }
        }
        return;
      }

      // =========================================================
      // R\u00C9UNIONS PLANIFI\u00C9ES \u2014 Gestion des messages meeting-*
      // =========================================================

      // 16. Cr\u00E9er une r\u00E9union planifi\u00E9e
      // Envoy\u00E9 par : Utilisateur -> Re\u00E7u par : Utilisateur (confirmation)
      // Pourquoi : Cr\u00E9er une r\u00E9union planifi\u00E9e avec un code partageable
      if (type === "meeting-create") {
        try {
          // Validation des donn\u00E9es
          const validation = validateMeetingMessage(data, "meeting-create");
          if (!validation.valid) {
            console.warn(`[MEETING] meeting-create refus\u00E9 : ${validation.reason}`);
            ws.send(
              JSON.stringify({
                type: "meeting-error",
                reason: validation.reason,
              }),
            );
            return;
          }

          const { title, description, scheduledAt, durationMin, isVideo, participants, accessPolicy } = data;

          // Idempotence : rejeu d'une demande d\u00E9j\u00E0 servie (reconnexion client)
          // -> r\u00E9envoyer la M\u00CAME r\u00E9ponse au lieu de cr\u00E9er une 2e r\u00E9union.
          const createRequestId = typeof data.requestId === "string" ? data.requestId.slice(0, 64) : null;
          if (createRequestId) {
            pruneRecentMeetingCreates();
            const dedupKey = `${ws.userId}:${createRequestId}`;
            const previous = recentMeetingCreates.get(dedupKey);
            if (previous && previous.response) {
              console.log(`[MEETING] meeting-create rejou\u00E9 par ${ws.userId} (requestId connu) : r\u00E9envoi de la r\u00E9ponse d'origine`);
              ws.send(JSON.stringify(previous.response));
              return;
            }
          }

          const waitingMusicTracks = Array.isArray(data.waitingMusicTracks) ? data.waitingMusicTracks : [];
          let decodedWaitingMusic = null;
          let waitingMusicSkipped = null;
          if (waitingMusicTracks.length) {
            const validWaitingMusic = waitingMusicTracks.every((track) =>
              track && typeof track.dataUrl === "string" && /^data:audio\/[a-zA-Z0-9.+-]+;base64,/.test(track.dataUrl)
            );
            if (!validWaitingMusic) {
              ws.send(JSON.stringify({ type: "meeting-error", reason: "La liste audio est invalide ou trop volumineuse pour \u00EAtre transmise" }));
              return;
            }
            try {
              // D\u00E9codage UNE fois ici : apr\u00E8s ce point le serveur ne manipule
              // plus jamais les dataUrls (le binaire ne circule plus en WS).
              decodedWaitingMusic = decodeWaitingMusicTracks(waitingMusicTracks);
            } catch (e) {
              // ANTI-BLOCAGE : la musique ne doit JAMAIS emp\u00EAcher la cr\u00E9ation
              // de la r\u00E9union (r\u00E9gression signal\u00E9e : 3 morceaux => meeting-create
              // rejet\u00E9). On ignore la playlist et on pr\u00E9vient l'h\u00F4te.
              decodedWaitingMusic = null;
              waitingMusicSkipped = e.message === "too-large"
                ? "Musique d'attente ignor\u00E9e : liste trop volumineuse (max 100 Mo au total)"
                : "Musique d'attente ignor\u00E9e : un des morceaux est invalide";
              console.warn(`[MEETING] ${waitingMusicSkipped}`);
            }
          }

          console.log(`[MEETING] meeting-create re\u00E7u de ${ws.userId || "?"} accessPolicy=${accessPolicy || "direct"}`);

          if (!ws.userId) {
            console.error(`[MEETING] meeting-create refus\u00E9 : utilisateur non enregistr\u00E9`);
            ws.send(
              JSON.stringify({
                type: "meeting-error",
                reason: "Non enregistr\u00E9",
              }),
            );
            return;
          }

          // Sanitiser les cha\u00EEnes
          const sanitizedTitle = sanitizeString(title, 100);
          const sanitizedDescription = description ? sanitizeString(description, 500) : "";
          const policy = (accessPolicy === "approval") ? "approval" : "direct";

          // Cr\u00E9er la r\u00E9union
          const meeting = await meetingManager.create({
            title: sanitizedTitle,
            description: sanitizedDescription,
            scheduledAt,
            durationMin,
            isVideo: !!isVideo,
            createdBy: ws.userId,
            participants: participants || [],
            accessPolicy: policy,
            isInstant: data.instant === true,
          });

          // V\u00E9rifier si la cr\u00E9ation a r\u00E9ussi
          if (meeting.success === false) {
            ws.send(
              JSON.stringify({
                type: "meeting-error",
                reason: meeting.reason,
              }),
            );
            console.log(`[MEETING] meeting-create refus\u00E9: ${meeting.reason}`);
            return;
          }

          if (decodedWaitingMusic) {
            meetingWaitingMusic.set(meeting.meetingId, {
              syncAt: Date.now(),
              tracks: decodedWaitingMusic,
            });
          }


          const createdResponse = {
            type: "meeting-created",
            meetingId: meeting.meetingId,
            code: meeting.code,
            link: meeting.link,
            title: meeting.title,
            description: meeting.description,
            scheduledAt: meeting.scheduledAt,
            endsAt: meeting.endsAt,
            durationMin: meeting.durationMin,
            isVideo: meeting.isVideo,
            // Musique ignor\u00E9e (trop volumineuse/invalide) : la r\u00E9union existe
            // quand m\u00EAme, l'h\u00F4te est simplement inform\u00E9.
            ...(waitingMusicSkipped ? { musicSkipped: true, musicSkippedReason: waitingMusicSkipped } : {}),
          };
          ws.send(JSON.stringify(createdResponse));
          // M\u00E9moriser pour la d\u00E9duplication d'un \u00E9ventuel rejeu client.
          if (createRequestId) {
            recentMeetingCreates.set(`${ws.userId}:${createRequestId}`, {
              at: Date.now(),
              response: createdResponse,
            });
            // Taille born\u00E9e : on purge si la map grossit trop.
            if (recentMeetingCreates.size > 1000) pruneRecentMeetingCreates();
          }
          console.log(`[MEETING] meeting-created envoy\u00E9 \u00E0 ${ws.userId}`);
        } catch (error) {
          console.error(`[MEETING] Erreur dans meeting-create :`, error);
          ws.send(
            JSON.stringify({
              type: "meeting-error",
              reason: error.message || "Erreur serveur",
            }),
          );
        }
        return;
      }

      // 17. Rejoindre une r\u00E9union par code
      // Envoy\u00E9 par : Utilisateur -> Re\u00E7u par : Utilisateur (waiting/joined/error)
      // Pourquoi : Rejoindre une r\u00E9union planifi\u00E9e via son code
      if (type === "meeting-join") {
        try {
          // Validation des donn\u00E9es
          const validation = validateMeetingMessage(data, "meeting-join");
          if (!validation.valid) {
            console.warn(`[MEETING] meeting-join refus\u00E9 : ${validation.reason}`);
            ws.send(
              JSON.stringify({
                type: "meeting-error",
                reason: validation.reason,
              }),
            );
            return;
          }

          const { code } = data;

          console.log(`[MEETING] meeting-join re\u00E7u de ${ws.userId || "?"} pour code ${code}`);

          // Extraire l'IP du client pour le rate limiting
          const clientIP = ws._socket.remoteAddress || "unknown";

          // V\u00E9rifier le rate limiting
          if (!checkMeetingJoinRateLimit(clientIP)) {
            console.warn(`[MEETING] meeting-join refus\u00E9 : rate limit atteint pour IP ${clientIP}`);
            ws.send(
              JSON.stringify({
                type: "meeting-error",
                reason: "Trop de tentatives, r\u00E9essayez plus tard",
              }),
            );
            return;
          }

          if (!ws.userId) {
            console.error(`[MEETING] meeting-join refus\u00E9 : utilisateur non enregistr\u00E9`);
            ws.send(
              JSON.stringify({
                type: "meeting-error",
                reason: "Non enregistr\u00E9",
              }),
            );
            return;
          }

          // V\u00E9rification suppl\u00E9mentaire des permissions avant le join
          const meetingDoc = await db.collection("meetings").where("code", "==", code).limit(1).get();
          if (meetingDoc.empty) {
            ws.send(JSON.stringify({ type: "meeting-error", reason: "R\u00E9union introuvable" }));
            return;
          }
          const meeting = meetingDoc.docs[0].data();

          // V\u00E9rifier si la r\u00E9union est annul\u00E9e ou termin\u00E9e
          if (meeting.status === "cancelled") {
            ws.send(JSON.stringify({ type: "meeting-error", reason: "R\u00E9union annul\u00E9e" }));
            return;
          }
          if (meeting.status === "ended") {
            ws.send(JSON.stringify({ type: "meeting-error", reason: "R\u00E9union termin\u00E9e" }));
            return;
          }

          // Salle verrouillee par l'hote : refus immediat (l'hote passe toujours).
          if (meeting.locked === true && meeting.createdBy !== ws.userId) {
            ws.send(JSON.stringify({ type: "meeting-error", reason: "La r\u00E9union est verrouill\u00E9e par l'h\u00F4te" }));
            return;
          }

          const result = await meetingManager.join(code, ws.userId);

          if (result.success) {
            // R\u00E9union live : retourner roomId pour encha\u00EEner sur group-join.
            // Au-del\u00E0 du seuil mesh, `sfu` est fourni : le client joints
            // LiveKit au lieu du mesh, et les pr\u00E9sents sont bascul\u00E9s.
            const meetingSfu = meetingSfuInfo(meeting, result.meetingId, result.roomId, ws.userId);
            ws.send(
              JSON.stringify({
                type: "meeting-joined",
                meetingId: result.meetingId,
                roomId: result.roomId,
                isVideo: result.isVideo,
                title: result.title,
                code: result.code,
                createdBy: result.createdBy,
                ...(meetingSfu ? { sfu: meetingSfu } : {}),
              }),
            );
            if (meetingSfu) broadcastSfuSwitch(meeting, result.meetingId, result.roomId, ws.userId);
            console.log(`[MEETING] meeting-joined envoy\u00E9 \u00E0 ${ws.userId} (salle ${result.roomId}${meetingSfu ? ", SFU" : ", mesh"})`);

            // RATTRAPAGE : l'h\u00F4te qui entre dans sa r\u00E9union re\u00E7oit toutes les
            // demandes d'acc\u00E8s stock\u00E9es pendant son absence.
            if (meeting.createdBy === ws.userId) {
              meetingManager._deliverPendingRequestsToHost(ws, result.meetingId).catch(() => {});
            }

            // ORDRE CRITIQUE : le client du demandeur est maintenant inform\u00E9 de
            // la salle live. On transf\u00E8re seulement maintenant les utilisateurs
            // en attente vers la salle live (voir handoffWaitingUsers).
            if (result.postJoin) {
              meetingManager.handoffWaitingUsers(result.postJoin, ws.userId).catch((error) => {
                console.error("\u274C Erreur postJoin meeting-join :", error);
              });
            }
          } else if (result.status === "waiting") {
            // Trop t\u00F4t : afficher compte \u00E0 rebours
            ws.send(
              JSON.stringify({
                type: "meeting-waiting",
                waitTimeMs: result.waitTimeMs,
                waitTimeMin: result.waitTimeMin,
                scheduledAt: result.scheduledAt,
                code: result.code,
                meetingId: result.meetingId,
                serverNow: result.serverNow,
                opensAt: result.opensAt,
                waitingRoomId: result.waitingRoomId,
                isVideo: result.isVideo,
                isInstant: !!result.isInstant,
                title: result.title,
                createdBy: result.createdBy,
                // PAYLOAD L\u00C9GER : URLs de flux, jamais le binaire (anti-blocage).
                waitingMusic: buildWaitingMusicPayload(result.meetingId),
              }),
            );
            console.log(`[MEETING] meeting-waiting envoy\u00E9 \u00E0 ${ws.userId} (${result.waitTimeMin}min restantes)`);

            // RATTRAPAGE : l'h\u00F4te dans sa salle d'attente re\u00E7oit aussi les
            // demandes stock\u00E9es pendant son absence.
            if (result.createdBy === ws.userId) {
              meetingManager._deliverPendingRequestsToHost(ws, result.meetingId).catch(() => {});
            }
          } else if (result.status === "pending_approval") {
            // En attente d'approbation de l'h\u00F4te
            ws.send(
              JSON.stringify({
                type: "meeting-pending-approval",
                meetingId: result.meetingId,
                reason: result.reason,
              }),
            );
            console.log(`[MEETING] meeting-pending-approval envoy\u00E9 \u00E0 ${ws.userId}`);
          } else {
            // Erreur (code invalide, expir\u00E9, etc.)
            ws.send(
              JSON.stringify({
                type: "meeting-error",
                reason: result.reason,
              }),
            );
            console.log(`[MEETING] meeting-error envoy\u00E9 \u00E0 ${ws.userId} (${result.reason})`);
          }
        } catch (error) {
          console.error(`[MEETING] Erreur dans meeting-join :`, error);
          ws.send(
            JSON.stringify({
              type: "meeting-error",
              reason: error.message || "Erreur serveur",
            }),
          );
        }
        return;
      }

      // 18. D\u00E9marrer une r\u00E9union avant l'heure pr\u00E9vue (h\u00F4te)
      // Envoy\u00E9 par : Host -> Re\u00E7u par : Host + participants en attente
      // Pourquoi : Forcer le lancement de la r\u00E9union et int\u00E9grer les utilisateurs en attente
      if (type === "meeting-waiting-music-set" || type === "meeting-waiting-music-stop") {
        try {
          const meetingId = typeof data.meetingId === "string" ? data.meetingId : "";
          if (!ws.userId || !meetingId || meetingId.length > 100) return;
          const meetingDoc = await db.collection("meetings").doc(meetingId).get();
          if (!meetingDoc.exists) return;
          const meeting = meetingDoc.data();
          if (meeting.createdBy !== ws.userId || meeting.status !== "scheduled") {
            ws.send(JSON.stringify({ type: "meeting-error", reason: "Seul l\u2019h\u00F4te peut contr\u00F4ler la musique d\u2019attente" }));
            return;
          }
          const waitingUsers = Array.isArray(meeting.waitingUsers) ? meeting.waitingUsers.filter(Boolean) : [];
          if (type === "meeting-waiting-music-stop") {
            notifyWaitingMusicStopped(meetingId, waitingUsers, ws.userId);
            return;
          }
          const tracks = Array.isArray(data.tracks) ? data.tracks : [{ dataUrl: data.dataUrl, name: data.name }];
          const validTracks = tracks.length > 0 && tracks.every((track) =>
            track && typeof track.dataUrl === "string" && /^data:audio\/[a-zA-Z0-9.+-]+;base64,/.test(track.dataUrl)
          );
          if (!validTracks) {
            ws.send(JSON.stringify({ type: "meeting-error", reason: "Liste audio invalide ou trop volumineuse pour \u00EAtre transmise" }));
            return;
          }
          // D\u00E9codage UNE fois : buffers en RAM, diffusion par URLs l\u00E9g\u00E8res.
          let decoded;
          try {
            decoded = decodeWaitingMusicTracks(tracks);
          } catch (e) {
            ws.send(JSON.stringify({ type: "meeting-error", reason: e.message === "too-large" ? "Liste audio trop volumineuse" : "Un des morceaux audio est invalide" }));
            return;
          }
          // syncAt : horodatage serveur => les clients calculent la position
          // de lecture (seek) via leur clockOffset pour \u00E9couter le m\u00EAme
          // morceau au m\u00EAme moment.
          const music = { syncAt: Date.now(), tracks: decoded };
          meetingWaitingMusic.set(meetingId, music);
          // Guardar el token para validar las peticiones HTTP posteriores
          getWaitingMusicToken(meetingId);
          const lightPayload = buildWaitingMusicPayload(meetingId);
          const recipients = new Set(waitingUsers);
          for (const recipientId of recipients) {
            const user = users.get(recipientId);
            if (user?.ws && user.ws.readyState === WebSocket.OPEN) {
              user.ws.send(JSON.stringify({ type: "meeting-waiting-music-set", meetingId, ...lightPayload }));
            }
          }
        } catch (error) {
          console.error("[MEETING] Erreur musique d\u2019attente:", error);
        }
        return;
      }

      if (type === "meeting-force-start") {
        try {
          // Validation des donn\u00E9es
          const validation = validateMeetingMessage(data, "meeting-force-start");
          if (!validation.valid) {
            console.warn(`[MEETING] meeting-force-start refus\u00E9 : ${validation.reason}`);
            ws.send(JSON.stringify({ type: "meeting-error", reason: validation.reason }));
            return;
          }

          const { code } = data;

          console.log(`[MEETING] meeting-force-start re\u00E7u de ${ws.userId || "?"} pour code ${code}`);

          if (!ws.userId) {
            ws.send(JSON.stringify({ type: "meeting-error", reason: "Non enregistr\u00E9" }));
            return;
          }

          // V\u00E9rifier que l'utilisateur est autoris\u00E9 (h\u00F4te)
          const meetingDoc = await db.collection("meetings").where("code", "==", code).limit(1).get();
          if (meetingDoc.empty) {
            ws.send(JSON.stringify({ type: "meeting-error", reason: "R\u00E9union introuvable" }));
            return;
          }
          const meeting = meetingDoc.docs[0].data();
          if (meeting.createdBy !== ws.userId) {
            ws.send(JSON.stringify({ type: "meeting-error", reason: "Non autoris\u00E9 (seul l'h\u00F4te peut d\u00E9marrer)" }));
            return;
          }

          const result = await meetingManager.forceStart(code, ws.userId);

          if (result.success) {
            const meetingSfuForceStart = meetingSfuInfo(result, result.meetingId, result.roomId, ws.userId);
            ws.send(JSON.stringify({
              type: "meeting-joined",
              meetingId: result.meetingId,
              roomId: result.roomId,
              isVideo: result.isVideo,
              title: result.title,
              code: result.code,
              createdBy: result.createdBy || ws.userId,
              ...(meetingSfuForceStart ? { sfu: meetingSfuForceStart } : {}),
            }));
            if (meetingSfuForceStart) broadcastSfuSwitch(result, result.meetingId, result.roomId, ws.userId);
            console.log(`[MEETING] meeting-force-start OK: ${result.roomId} pour ${ws.userId}`);

            // RATTRAPAGE : demandes stock\u00E9es pendant l'absence de l'h\u00F4te.
            meetingManager._deliverPendingRequestsToHost(ws, result.meetingId).catch(() => {});

            // ORDRE CRITIQUE : le client de l'h\u00F4te est maintenant inform\u00E9 de la
            // salle live. On transf\u00E8re THEN seulement les utilisateurs en
            // attente (sinon leurs signaux WebRTC arrivent avant que l'h\u00F4te
            // n'ait groupRoomId et sont jet\u00E9s : les invit\u00E9s se connectent
            // entre eux, l'h\u00F4te reste isol\u00E9).
            if (result.postJoin) {
              meetingManager.handoffWaitingUsers(result.postJoin, ws.userId).catch((error) => {
                console.error("\u274C Erreur postJoin force-start :", error);
              });
            }
          } else {
            ws.send(JSON.stringify({
              type: "meeting-error",
              reason: result.reason,
            }));
          }
        } catch (error) {
          console.error(`[MEETING] Erreur dans meeting-force-start :`, error);
          ws.send(JSON.stringify({ type: "meeting-error", reason: error.message || "Erreur serveur" }));
        }
        return;
      }

      // 19. Annuler une r\u00E9union
      // Envoy\u00E9 par : Host -> Re\u00E7u par : Host (confirmation)
      // Pourquoi : Annuler une r\u00E9union planifi\u00E9e (r\u00E9serv\u00E9 \u00E0 l'h\u00F4te)
      // Retirer un visiteur de la liste d'attente lorsqu'il quitte.
      if (type === "meeting-waiting-leave") {
        if (!ws.userId || typeof data.meetingId !== "string" || data.meetingId.length > 100) return;
        const meetingDoc = await db.collection("meetings").doc(data.meetingId).get();
        if (!meetingDoc.exists) return;
        const waitingUsers = Array.isArray(meetingDoc.data().waitingUsers) ? meetingDoc.data().waitingUsers : [];
        if (waitingUsers.includes(ws.userId)) await meetingManager._removeWaitingUser(data.meetingId, ws.userId);
        return;
      }

      if (type === "meeting-cancel") {
        try {
          // Validation des donn\u00E9es
          const validation = validateMeetingMessage(data, "meeting-cancel");
          if (!validation.valid) {
            console.warn(`[MEETING] meeting-cancel refus\u00E9 : ${validation.reason}`);
            ws.send(
              JSON.stringify({
                type: "meeting-error",
                reason: validation.reason,
              }),
            );
            return;
          }

          const { meetingId } = data;

          console.log(`[MEETING] meeting-cancel re\u00E7u de ${ws.userId || "?"} pour ${meetingId}`);

          if (!ws.userId) {
            console.error(`[MEETING] meeting-cancel refus\u00E9 : utilisateur non enregistr\u00E9`);
            ws.send(
              JSON.stringify({
                type: "meeting-error",
                reason: "Non enregistr\u00E9",
              }),
            );
            return;
          }

          // V\u00E9rifier que l'utilisateur est l'h\u00F4te
          const isHost = await meetingManager.isHost(meetingId, ws.userId);
          if (!isHost) {
            ws.send(JSON.stringify({ type: "meeting-error", reason: "Non autoris\u00E9 (seul l'h\u00F4te peut annuler)" }));
            return;
          }

          const result = await meetingManager.cancel(meetingId, ws.userId);

          if (result.success) {
            ws.send(
              JSON.stringify({
                type: "meeting-cancelled",
                meetingId,
              }),
            );
            console.log(`[MEETING] meeting-cancelled envoy\u00E9 \u00E0 ${ws.userId}`);
          } else {
            ws.send(
              JSON.stringify({
                type: "meeting-error",
                reason: result.reason,
              }),
            );
            console.log(`[MEETING] meeting-error envoy\u00E9 \u00E0 ${ws.userId} (${result.reason})`);
          }
        } catch (error) {
          console.error(`[MEETING] Erreur dans meeting-cancel :`, error);
          ws.send(
            JSON.stringify({
              type: "meeting-error",
              reason: error.message || "Erreur serveur",
            }),
          );
        }
        return;
      }

      // 20. Approuver une demande d'acc\u00E8s (h\u00F4te)
      // Envoy\u00E9 par : Host -> Re\u00E7u par : Participant + Host (confirmation)
      // Pourquoi : Permettre \u00E0 l'h\u00F4te d'approuver un participant en attente
      if (type === "meeting-approve") {
        try {
          // Validation des donn\u00E9es
          const validation = validateMeetingMessage(data, "meeting-approve");
          if (!validation.valid) {
            console.warn(`[MEETING] meeting-approve refus\u00E9 : ${validation.reason}`);
            ws.send(JSON.stringify({ type: "meeting-error", reason: validation.reason }));
            return;
          }

          const { meetingId, userId } = data;

          console.log(`[MEETING] meeting-approve re\u00E7u de ${ws.userId} pour ${userId} dans ${meetingId}`);

          if (!ws.userId) {
            ws.send(JSON.stringify({ type: "meeting-error", reason: "Non enregistr\u00E9" }));
            return;
          }

          // V\u00E9rifier que l'utilisateur est l'h\u00F4te
          const isHost = await meetingManager.isHost(meetingId, ws.userId);
          if (!isHost) {
            ws.send(JSON.stringify({ type: "meeting-error", reason: "Non autoris\u00E9 (seul l'h\u00F4te peut approuver)" }));
            return;
          }

          const result = await meetingManager.approveRequest(meetingId, userId, ws.userId);

          if (result.success) {
            // CAS APPROUV\u00C9 MAIS R\u00C9UNION NON D\u00C9MARR\u00C9E : l'invit\u00E9 est plac\u00E9 en
            // salle d'attente. On lui envoie un vrai meeting-waiting (avec la
            // musique d'attente) et on NE d\u00E9marre PAS la r\u00E9union : ni
            // meeting-joined \u00E0 l'h\u00F4te, ni meeting-approval-granted \u00E0 l'invit\u00E9.
            if (result.approvedWaiting) {
              const participantApproved = users.get(userId);
              if (participantApproved?.ws && participantApproved.ws.readyState === WebSocket.OPEN) {
                participantApproved.ws.send(JSON.stringify({
                  type: "meeting-waiting",
                  waitTimeMs: result.waitTimeMs,
                  waitTimeMin: result.waitTimeMin,
                  scheduledAt: result.scheduledAt,
                  code: result.code,
                  meetingId: result.meetingId,
                  serverNow: result.serverNow,
                  opensAt: result.opensAt,
                  startsAt: result.startsAt,
                  waitingRoomId: result.waitingRoomId,
                  isVideo: result.isVideo,
                  isInstant: !!result.isInstant,
                  title: result.title,
                  createdBy: result.createdBy,
                  approvedByHost: true,
                  // PAYLOAD L\u00C9GER : URLs de flux, jamais le binaire (anti-blocage).
                  waitingMusic: buildWaitingMusicPayload(result.meetingId),
                }));
                console.log(`[MEETING] meeting-waiting envoy\u00E9 \u00E0 ${userId} (approuv\u00E9, r\u00E9union non d\u00E9marr\u00E9e)`);
              }
              // Confirmer \u00E0 l'h\u00F4te (sans lancer la r\u00E9union)
              ws.send(JSON.stringify({
                type: "meeting-approval-sent",
                meetingId,
                userId,
                placedInWaitingRoom: true,
              }));
              return;
            }

            // Si l'approbation a d\u00E9marr\u00E9 la salle, l'h\u00F4te doit aussi rejoindre
            // le client WebRTC ; l'ajout c\u00F4t\u00E9 serveur seul laisse l'invit\u00E9 sur
            // \u00AB Connexion\u2026 \u00BB sans aucun pair actif.
            if (result.hostNeedsJoin) {
              const meetingSfuApprove = meetingSfuInfo(result, meetingId, result.roomId, ws.userId);
              ws.send(JSON.stringify({
                type: "meeting-joined",
                meetingId,
                roomId: result.roomId,
                isVideo: result.isVideo,
                title: result.title,
                code: result.code,
                createdBy: result.createdBy,
                ...(meetingSfuApprove ? { sfu: meetingSfuApprove } : {}),
              }));
            }

            // Notifier le participant
            const participantUser = users.get(userId);
            if (participantUser?.ws && participantUser.ws.readyState === WebSocket.OPEN) {
              participantUser.ws.send(JSON.stringify({
                type: "meeting-approval-granted",
                meetingId,
                roomId: result.roomId,
                isVideo: result.isVideo,
                title: result.title,
                code: result.code,
                createdBy: result.createdBy,
              }));
            }
            // Confirmer \u00E0 l'h\u00F4te
            ws.send(JSON.stringify({
              type: "meeting-approval-sent",
              meetingId,
              userId,
            }));
          } else {
            ws.send(JSON.stringify({
              type: "meeting-error",
              reason: result.reason,
            }));
          }
        } catch (error) {
          console.error(`[MEETING] Erreur dans meeting-approve :`, error);
          ws.send(JSON.stringify({ type: "meeting-error", reason: error.message || "Erreur serveur" }));
        }
        return;
      }

      // 21. Refuser une demande d'acc\u00E8s (h\u00F4te)
      // Envoy\u00E9 par : Host -> Re\u00E7u par : Participant + Host (confirmation)
      // Pourquoi : Permettre \u00E0 l'h\u00F4te de refuser un participant
      if (type === "meeting-reject") {
        try {
          // Validation des donn\u00E9es
          const validation = validateMeetingMessage(data, "meeting-reject");
          if (!validation.valid) {
            console.warn(`[MEETING] meeting-reject refus\u00E9 : ${validation.reason}`);
            ws.send(JSON.stringify({ type: "meeting-error", reason: validation.reason }));
            return;
          }

          const { meetingId, userId } = data;

          console.log(`[MEETING] meeting-reject re\u00E7u de ${ws.userId} pour ${userId} dans ${meetingId}`);

          if (!ws.userId) {
            ws.send(JSON.stringify({ type: "meeting-error", reason: "Non enregistr\u00E9" }));
            return;
          }

          // V\u00E9rifier que l'utilisateur est l'h\u00F4te
          const isHost = await meetingManager.isHost(meetingId, ws.userId);
          if (!isHost) {
            ws.send(JSON.stringify({ type: "meeting-error", reason: "Non autoris\u00E9 (seul l'h\u00F4te peut refuser)" }));
            return;
          }

          const result = await meetingManager.rejectRequest(meetingId, userId, ws.userId);

          if (result.success) {
            // Notifier le participant
            const participantUser = users.get(userId);
            if (participantUser?.ws && participantUser.ws.readyState === WebSocket.OPEN) {
              participantUser.ws.send(JSON.stringify({
                type: "meeting-approval-denied",
                meetingId,
                reason: result.reason || "Acc\u00E8s refus\u00E9 par l'h\u00F4te",
              }));
            }
            // Confirmer \u00E0 l'h\u00F4te
            ws.send(JSON.stringify({
              type: "meeting-rejection-sent",
              meetingId,
              userId,
            }));
          } else {
            ws.send(JSON.stringify({
              type: "meeting-error",
              reason: result.reason,
            }));
          }
        } catch (error) {
          console.error(`[MEETING] Erreur dans meeting-reject :`, error);
          ws.send(JSON.stringify({ type: "meeting-error", reason: error.message || "Erreur serveur" }));
        }
        return;
      }

      // 22. Synchronisation de l'\u00E9tat des participants
      // Envoy\u00E9 par : Participant -> Re\u00E7u par : Tous les participants de la salle
      // Pourquoi : Synchroniser en temps r\u00E9el l'\u00E9tat m\u00E9dia (mic, cam\u00E9ra, etc.)
      if (type === "meeting-participant-state") {
        const { roomId, userId, state } = data;

        if (!roomManager.isJoinedInRoom(roomId, ws.userId)) {
          return;
        }

        const room = roomManager.rooms.get(roomId);
        if (!room) return;
        // S\u00C9CURIT\u00C9 : un participant ne peut publier que SON \u00E9tat. Un userId du
        // payload diff\u00E9rent de l'exp\u00E9diteur permittrait de falsifier l'\u00E9tat
        // (micro/cam\u00E9ra) d'un autre participant.
        if (userId && userId !== ws.userId) return;
        // Ne relayer qu'un \u00E9tat born\u00E9 (micro / cam\u00E9ra / partage) : \u00E9vite
        // d'injecter des objets arbitraires dans l'UI des autres clients.
        const safeState = {
          micEnabled: state?.micEnabled === true,
          camEnabled: state?.camEnabled === true,
          screenSharing: state?.screenSharing === true,
        };

        for (const [participantId, participant] of room.participants) {
          if (participantId !== ws.userId) {
            const user = users.get(participantId);
            if (user?.ws && user.ws.readyState === WebSocket.OPEN) {
              user.ws.send(JSON.stringify({
                type: "meeting-participant-state",
                userId: ws.userId,
                state: safeState,
              }));
            }
          }
        }
        return;
      }

      // 23. Message de chat de r\u00E9union
      // Envoy\u00E9 par : Participant -> Re\u00E7u par : Tous les participants de la salle
      // Pourquoi : Chat temps r\u00E9el pendant la r\u00E9union
      if (type === "meeting-chat-message") {
        const validation = validateMeetingMessage(data, type);
        if (!validation.valid) {
          ws.send(JSON.stringify({ type: "meeting-chat-error", reason: validation.reason, clientMessageId: data.clientMessageId || null }));
          return;
        }

        const { roomId, meetingId, message, clientMessageId } = data;
        const room = roomManager.rooms.get(roomId);
        if (!ws.userId || !roomManager.isJoinedInRoom(roomId, ws.userId) ||
            !room || !room.isMeeting || roomId !== `room_meeting_${meetingId}`) {
          ws.send(JSON.stringify({ type: "meeting-chat-error", reason: "Vous n'\u00EAtes pas dans cette r\u00E9union.", clientMessageId: data.clientMessageId || null }));
          return;
        }

        const cleanMessage = sanitizeString(message).slice(0, 1000).trim();
        if (!cleanMessage) return;
        const chatMessage = {
          id: `msg_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`,
          clientMessageId: typeof clientMessageId === "string" ? clientMessageId.slice(0, 100) : null,
          meetingId,
          message: cleanMessage,
          userId: ws.userId,
          displayName: getUserDisplayName(ws.userId) || ws.userId,
          timestamp: Date.now(),
        };

        // Piece jointe (partage de fichier) : optionnelle. Le fichier a DEJA
        // ete televerse via HTTP (/file-upload) ; on verifie ici qu'il existe
        // et appartient bien a l'expediteur (sinon n'importe qui pourrait
        // annoncer l'idx d'un fichier d'un autre), puis on construit l'URL
        // tokenisee que les destinataires utiliseront pour telecharger.
        if (data.attachment && typeof data.attachment === "object") {
          const wantedIdx = Number(data.attachment.idx);
          const shareEntry = meetingFileShares.get(meetingId);
          const sharedFile = shareEntry && Number.isInteger(wantedIdx)
            ? shareEntry.files[wantedIdx]
            : null;
          if (sharedFile && sharedFile.uploadedBy === ws.userId) {
            chatMessage.attachment = {
              idx: wantedIdx,
              name: sharedFile.name,
              mime: sharedFile.mime,
              size: sharedFile.buf.length,
              url: `/api/meeting/${encodeURIComponent(meetingId)}/file/${wantedIdx}?token=${getMeetingFileToken(meetingId)}`,
            };
          } else {
            console.warn(`[MEETING CHAT] Piece jointe ignoree (idx ${data.attachment.idx} absent ou non-propri\u00E9taire)`);
          }
        }

        try {
          await db.collection("meetings").doc(meetingId)
            .collection("chat").doc(chatMessage.id).set(chatMessage);
        } catch (error) {
          console.error("[MEETING CHAT] \u00C9chec de sauvegarde :", error);
          ws.send(JSON.stringify({
            type: "meeting-chat-error",
            reason: "Le message n'a pas pu \u00EAtre enregistr\u00E9. R\u00E9essayez.",
            clientMessageId: chatMessage.clientMessageId,
          }));
          return;
        }

        // Persister avant de diffuser, puis envoyer l'\u00E9cho \u00E0 l'exp\u00E9diteur aussi.
        for (const [participantId, participant] of room.participants) {
          if (participant.state !== "JOINED") continue;
          const user = users.get(participantId);
          if (user?.ws && user.ws.readyState === WebSocket.OPEN) {
            user.ws.send(JSON.stringify({
              type: "meeting-chat-message",
              ...chatMessage,
            }));
          }
        }
        return;
      }

      // 23b. Lever / baisser la main (WebSocket)
      if (type === "meeting-hand-raise" || type === "meeting-hand-lower") {
        const { roomId, meetingId } = data;
        if (!roomManager.isJoinedInRoom(roomId, ws.userId)) return;
        const room = roomManager.rooms.get(roomId);
        if (!room) return;
        const msg = {
          type: type === "meeting-hand-raise" ? "meeting-hand-raised" : "meeting-hand-lowered",
          meetingId,
          roomId,
          userId: ws.userId,
        };
        for (const [participantId] of room.participants) {
          const user = users.get(participantId);
          if (user?.ws && user.ws.readyState === WebSocket.OPEN) {
            user.ws.send(JSON.stringify(msg));
          }
        }
        return;
      }

      // 23c. R\u00E9action emoji
      if (type === "meeting-reaction") {
        const { roomId, meetingId, reaction } = data;
        if (!roomManager.isJoinedInRoom(roomId, ws.userId)) return;
        const room = roomManager.rooms.get(roomId);
        if (!room) return;
        const msg = {
          type: "meeting-reaction",
          meetingId,
          roomId,
          userId: ws.userId,
          reaction: String(reaction || "").slice(0, 8),
          timestamp: Date.now(),
        };
        for (const [participantId] of room.participants) {
          const user = users.get(participantId);
          if (user?.ws && user.ws.readyState === WebSocket.OPEN) {
            user.ws.send(JSON.stringify(msg));
          }
        }
        return;
      }

      // 23d. H\u00F4te coupe micro / cam\u00E9ra d'un participant
      if (type === "meeting-kick") {
        try {
          const { meetingId, roomId, targetUserId } = data;
          if (!ws.userId || !targetUserId || typeof targetUserId !== "string" || targetUserId.length > 100) return;
          if (!meetingId || typeof meetingId !== "string" || meetingId.length > 100
              || !roomId || typeof roomId !== "string" || roomId.length > 100) return;
          const isHost = await meetingManager.isHost(meetingId, ws.userId);
          if (!isHost) {
            ws.send(JSON.stringify({ type: "meeting-error", reason: "Seul l'h\u00F4te peut retirer un participant" }));
            return;
          }
          // S\u00C9CURIT\u00C9 : la salle cibl\u00E9e doit \u00EAtre celle de la r\u00E9union de l'h\u00F4te.
          // Sans cette liaison, n'importe quel organisateur pouvait \u00E9jecter
          // quelqu'un de N'IMPORTE QUELLE salle (roomIds pr\u00E9visibles).
          const meetingDoc = await db.collection("meetings").doc(meetingId).get();
          const expectedRoomId = meetingDoc.exists ? meetingDoc.data().roomId : null;
          if (!expectedRoomId) {
            ws.send(JSON.stringify({ type: "meeting-error", reason: "Salle de r\u00E9union introuvable" }));
            return;
          }
          if (roomId !== expectedRoomId) {
            ws.send(JSON.stringify({ type: "meeting-error", reason: "Salle invalide pour cette r\u00E9union" }));
            return;
          }
          const room = roomManager.rooms.get(roomId);
          if (!room) return;
          // La cible doit \u00EAtre un participant r\u00E9el de CETTE salle ; par s\u00E9curit\u00E9
          // on emp\u00EAche aussi l'h\u00F4te de s'\u00E9jecter lui-m\u00EAme par commande forg\u00E9e.
          if (!room.participants.has(targetUserId) || targetUserId === ws.userId) {
            ws.send(JSON.stringify({ type: "meeting-error", reason: "Participant introuvable dans cette r\u00E9union" }));
            return;
          }
          roomManager.leave(roomId, targetUserId);
          const target = users.get(targetUserId);
          if (target?.ws && target.ws.readyState === WebSocket.OPEN) {
            target.ws.send(JSON.stringify({
              type: "meeting-kicked",
              meetingId,
              roomId,
              reason: "Vous avez \u00E9t\u00E9 retir\u00E9 de la r\u00E9union par l'h\u00F4te",
            }));
          }
          // Notifier les autres
          for (const [pid] of room.participants) {
            const u = users.get(pid);
            if (u?.ws && u.ws.readyState === WebSocket.OPEN) {
              u.ws.send(JSON.stringify({
                type: "meeting-participant-left",
                userId: targetUserId,
              }));
            }
          }
          console.log(`\uD83D\uDCC5 [MEETING] ${targetUserId} retir\u00E9 par l'h\u00F4te ${ws.userId}`);
        } catch (e) {
          console.error("[MEETING] kick error:", e);
        }
        return;
      }

      if (type === "meeting-host-mute") {
        try {
          const { meetingId, roomId, targetUserId, media, muted } = data;
          if (!ws.userId) return;
          if (!meetingId || typeof meetingId !== "string" || meetingId.length > 100
              || !roomId || typeof roomId !== "string" || roomId.length > 100
              || !targetUserId || typeof targetUserId !== "string" || targetUserId.length > 100) return;
          const isHost = await meetingManager.isHost(meetingId, ws.userId);
          if (!isHost) {
            ws.send(JSON.stringify({ type: "meeting-error", reason: "Seul l'h\u00F4te peut couper micro/cam\u00E9ra" }));
            return;
          }
          if (!["mic", "cam"].includes(media)) return;
          // S\u00C9CURIT\u00C9 : m\u00EAme liaison que meeting-kick \u2014 la salle cibl\u00E9e doit \u00EAtre
          // celle de la r\u00E9union de l'h\u00F4te, et la cible un participant r\u00E9el.
          const meetingDoc = await db.collection("meetings").doc(meetingId).get();
          const expectedRoomId = meetingDoc.exists ? meetingDoc.data().roomId : null;
          if (!expectedRoomId || roomId !== expectedRoomId) {
            ws.send(JSON.stringify({ type: "meeting-error", reason: "Salle invalide pour cette r\u00E9union" }));
            return;
          }
          const room = roomManager.rooms.get(roomId);
          if (!room || !room.participants.has(targetUserId)) return;

          // Envoyer l'ordre au participant cibl\u00E9
          const target = users.get(targetUserId);
          if (target?.ws && target.ws.readyState === WebSocket.OPEN) {
            target.ws.send(JSON.stringify({
              type: "meeting-force-mute",
              meetingId,
              roomId,
              media,
              muted: muted !== false,
              byHost: ws.userId,
            }));
          }

          // Notifier tous les autres pour maj UI
          const broadcast = {
            type: "meeting-participant-state",
            userId: targetUserId,
            state: media === "mic"
              ? { micEnabled: muted === false }
              : { camEnabled: muted === false },
          };
          for (const [participantId] of room.participants) {
            const user = users.get(participantId);
            if (user?.ws && user.ws.readyState === WebSocket.OPEN) {
              user.ws.send(JSON.stringify(broadcast));
            }
          }
        } catch (e) {
          console.error("[MEETING] host-mute error:", e);
        }
        return;
      }

      // 23e. Verrouiller / deverrouiller la salle (hote)
      // Envoye par : Hote -> Recu par : Tous les participants de la salle
      // Pourquoi : Empecher tout nouveau join tant que la salle est verrouillee.
      // L'etat est persiste dans Firestore (champ `locked`) pour couvrir aussi les
      // joins via meetingManager.join, et diffuse a la salle en temps reel.
      if (type === "meeting-lock-set") {
        try {
          const { meetingId, roomId, locked } = data;
          if (!ws.userId) return;
          if (!meetingId || typeof meetingId !== "string" || meetingId.length > 100
              || !roomId || typeof roomId !== "string" || roomId.length > 100) return;
          const isHost = await meetingManager.isHost(meetingId, ws.userId);
          if (!isHost) {
            ws.send(JSON.stringify({ type: "meeting-error", reason: "Seul l'h\u00F4te peut verrouiller ou d\u00E9verrouiller la salle" }));
            return;
          }
          // Meme liaison de securite que meeting-kick : la salle ciblee doit etre
          // celle de la reunion de l'hote (roomIds previsibles sinon).
          const meetingDoc = await db.collection("meetings").doc(meetingId).get();
          const expectedRoomId = meetingDoc.exists ? meetingDoc.data().roomId : null;
          if (!expectedRoomId || roomId !== expectedRoomId) {
            ws.send(JSON.stringify({ type: "meeting-error", reason: "Salle invalide pour cette r\u00E9union" }));
            return;
          }
          const room = roomManager.rooms.get(roomId);
          if (!room) return;

          const lockedState = locked !== false;
          room.locked = lockedState;
          // Persistance non bloquante : le refus de join lit ce champ.
          db.collection("meetings").doc(meetingId).update({ locked: lockedState })
            .catch((error) => console.warn("[MEETING] Persistance lock:", error.message));

          const lockMsg = JSON.stringify({
            type: "meeting-lock-state",
            meetingId,
            roomId,
            locked: lockedState,
            by: ws.userId,
          });
          for (const [participantId] of room.participants) {
            const user = users.get(participantId);
            if (user?.ws && user.ws.readyState === WebSocket.OPEN) {
              user.ws.send(lockMsg);
            }
          }
          console.log(`\uD83D\uDD12 [MEETING] Salle ${roomId} ${lockedState ? "verrouill\u00E9e" : "d\u00E9verrouill\u00E9e"} par l'h\u00F4te ${ws.userId}`);
        } catch (e) {
          console.error("[MEETING] lock error:", e);
        }
        return;
      }

      // 24. Terminer une r\u00E9union pour tous (h\u00F4te)
      // Envoy\u00E9 par : Host -> Re\u00E7u par : Tous les participants
      // Pourquoi : Terminer la r\u00E9union et d\u00E9connecter tous les participants
      if (type === "meeting-end") {
        try {
          // Validation des donn\u00E9es
          const validation = validateMeetingMessage(data, "meeting-end");
          if (!validation.valid) {
            console.warn(`[MEETING] meeting-end refus\u00E9 : ${validation.reason}`);
            ws.send(JSON.stringify({ type: "meeting-error", reason: validation.reason }));
            return;
          }

          const { meetingId } = data;

          if (!ws.userId) {
          ws.send(JSON.stringify({ type: "meeting-error", reason: "Non enregistr\u00E9" }));
          return;
        }

        // V\u00E9rifier que l'utilisateur est l'h\u00F4te
        const isHost = await meetingManager.isHost(meetingId, ws.userId);
        if (!isHost) {
          ws.send(JSON.stringify({ type: "meeting-error", reason: "Non autoris\u00E9 (seul l'h\u00F4te peut terminer)" }));
          return;
        }

        // R\u00E9cup\u00E9rer la r\u00E9union
        const doc = await db.collection("meetings").doc(meetingId).get();
        if (!doc.exists) {
          ws.send(JSON.stringify({ type: "meeting-error", reason: "R\u00E9union introuvable" }));
          return;
        }

        const meeting = doc.data();

        // Notifier tous les participants AVANT de fermer la salle
        if (meeting.roomId) {
          const room = roomManager.rooms.get(meeting.roomId);
          if (room) {
            for (const [participantId] of room.participants) {
              const user = users.get(participantId);
              if (user?.ws && user.ws.readyState === WebSocket.OPEN) {
                user.ws.send(JSON.stringify({
                  type: "meeting-ended",
                  meetingId,
                  reason: "R\u00E9union termin\u00E9e par l'h\u00F4te",
                }));
              }
            }
          }
        }

        // Marquer comme termin\u00E9e
        await db.collection("meetings").doc(meetingId).update({ status: "ended" });

        // Arr\u00EAter la musique d'attente pour tous les participants
        const waitingUsersEnd = Array.isArray(meeting.waitingUsers) ? meeting.waitingUsers.filter(Boolean) : [];
        if (waitingUsersEnd.length) {
          notifyWaitingMusicStopped(meetingId, waitingUsersEnd, ws.userId);
        }

        // Fermer la salle
        if (meeting.roomId) {
          roomManager.closeRoom(meeting.roomId, "R\u00E9union termin\u00E9e par l'h\u00F4te");
        }

        console.log(`\uD83D\uDCC5 R\u00E9union ${meetingId} termin\u00E9e par ${ws.userId}`);
        return;
        } catch (error) {
          console.error(`[MEETING] Erreur dans meeting-end :`, error);
          ws.send(JSON.stringify({ type: "meeting-error", reason: error.message || "Erreur serveur" }));
        }
        return;
      }

      // 19. Lister les r\u00E9unions d'un utilisateur
      // Envoy\u00E9 par : Utilisateur -> Re\u00E7u par : Utilisateur (liste)
      // Pourquoi : R\u00E9cup\u00E9rer les r\u00E9unions \u00E0 venir et pass\u00E9es
      if (type === "meeting-list") {
        try {
          console.log(`[MEETING] meeting-list re\u00E7u de ${ws.userId || "?"}`);

          if (!ws.userId) {
            console.error(`[MEETING] meeting-list refus\u00E9 : utilisateur non enregistr\u00E9`);
            ws.send(
              JSON.stringify({
                type: "meeting-error",
                reason: "Non enregistr\u00E9",
              }),
            );
            return;
          }

          const { upcoming, past } = await meetingManager.listForUser(ws.userId);

          ws.send(
            JSON.stringify({
              type: "meeting-list",
              upcoming,
              past,
            }),
          );
          console.log(`[MEETING] meeting-list envoy\u00E9 \u00E0 ${ws.userId} (${upcoming.length} \u00E0 venir, ${past.length} pass\u00E9es)`);
        } catch (error) {
          console.error(`[MEETING] Erreur dans meeting-list :`, error);
          ws.send(
            JSON.stringify({
              type: "meeting-error",
              reason: error.message || "Erreur serveur",
            }),
          );
        }
        return;
      }
    } catch (error) {
      console.error("\u274C Erreur de lecture du message :", error);
    }
  });

  // Nettoyage \u00E0 la d\u00E9connexion
  ws.on("close", () => {
    if (ws.userId) {
      const existingUser = users.get(ws.userId);
      if (existingUser?.ws === ws) {
        users.set(ws.userId, {
          ws: null,
          pushToken: existingUser.pushToken,
        });
        console.log(
          `\u274C Socket d\u00E9connect\u00E9 pour ${ws.userId} (Utilisateur et Token FCM conserv\u00E9s)`,
        );

        // =========================================================
        // APPEL DE GROUPE \u2014 Nettoyage des salles \u00E0 la d\u00E9connexion
        // =========================================================
        // Marquer l'utilisateur comme LEFT dans toutes ses salles
        roomManager.markLeftInAllRooms(ws.userId);
      }
    }
  });

  ws.on("error", (error) => {
    console.error(
      `\u274C Erreur WebSocket sur l'utilisateur ${ws.userId || "Inconnu"} :`,
      error,
    );
  });
});

/**
 * Fonction d'envoi de notification Push FCM optimis\u00E9e (Taille < 500 octets)
 */
async function envoyerNotificationPush(
  tokenDestinataire,
  nomExpediteur,
  texteMessage,
  from,
  callId,
  isVideo = false,
  notId = null,  // \u2705 FIX : accepter le notId fourni par l'appelant
  notificationType = "incoming-call", // Type de notification (incoming-call ou group-invite)
) {
  if (!tokenDestinataire) {
    console.warn(
      "\u26A0\uFE0F Impossible d'envoyer la notification : Aucun token FCM fourni.",
    );
    return;
  }

  // \u2705 FIX : utiliser le notId fourni, sinon en g\u00E9n\u00E9rer un
  if (notId === null) notId = Math.floor(100000 + Math.random() * 900000);

  // Construction du payload de base
  const baseData = {
    title: isVideo ? "\uD83D\uDCF9 Appel vid\u00E9o entrant" : "\uD83D\uDCDE Appel entrant",
    message: texteMessage || `Appel de ${from}`,
    type: notificationType,
    callerId: String(from),
    callerName: String(nomExpediteur || from),
    isVideo: String(isVideo),
    notId: String(notId),
  };

  // Ajout de champs sp\u00E9cifiques selon le type de notification
  if (notificationType === "incoming-call") {
    baseData.callId = String(callId);
    baseData.actions = JSON.stringify([
      {
        title: "Refuser",
        callback: "reject",
        foreground: false,
      },
      {
        title: "Accepter",
        callback: "accept",
        foreground: true,
      },
    ]);
  } else if (notificationType === "group-invite") {
    baseData.roomId = String(callId); // Pour group-invite, callId contient le roomId
    baseData.from = String(from);
    baseData.actions = JSON.stringify([
      {
        title: "Refuser",
        callback: "reject",
        foreground: false,
      },
      {
        title: "Accepter",
        callback: "accept",
        foreground: true,
      },
    ]);
  }

  const payload = {
    token: tokenDestinataire,
    data: baseData,
    android: {
      priority: "high",
    },
  };

  try {
    const response = await getMessaging().send(payload);
    console.log("\uD83D\uDCF2 Notification Push FCM envoy\u00E9e avec succ\u00E8s, ID :", response);
  } catch (error) {
    console.error("\u274C Erreur lors de l'envoi FCM :", error);
  }
}

// 5. Ajout de la fonction pour envoyer la notification "Appel manqu\u00E9"
async function envoyerNotificationAppelManque(
  tokenDestinataire,
  nomExpediteur,
  isVideo,
  notId,
  isGroup = false, // Indique si c'est un appel de groupe
) {
  const payload = {
    token: tokenDestinataire,
    data: {
      type: "missed-call",
      title: isGroup ? "Appel de groupe manqu\u00E9" : "Appel manqu\u00E9",
      message: isGroup
        ? `Vous avez manqu\u00E9 un appel ${isVideo ? "vid\u00E9o" : "audio"} de groupe`
        : `Vous avez manqu\u00E9 un appel ${isVideo ? "vid\u00E9o" : "audio"} de ${nomExpediteur}`,
      callerId: String(nomExpediteur),
      notId: notId ? String(notId) : null,
      isGroup: String(isGroup),
    },
    android: {
      priority: "high",
    },
  };

  try {
    await getMessaging().send(payload);
    console.log(`\uD83D\uDCF5 Notification Appel Manqu\u00E9 envoy\u00E9e (${isGroup ? "groupe" : "1-\u00E0-1"})`);
  } catch (error) {
    console.error(
      "\u274C Erreur lors de l'envoi de la notification appel manqu\u00E9 :",
      error,
    );
  }
}

const PORT = process.env.PORT || 3000;

// =========================================================
//  GESTION GLOBALE DES ERREURS ASYNCHRONES NON CAPTUR\u00C9ES
// =========================================================
// Ne pas masquer les \u00E9tats fatals : on journalise seulement pour \u00E9viter
// qu'une promesse rejet\u00E9e (Firestore, FCM, WebSocket\u2026) ne fasse
// tomber tout le serveur et toutes les r\u00E9unions en cours.
process.on("unhandledRejection", (reason, promise) => {
  console.error("\u274C Promesse rejet\u00E9e non g\u00E9r\u00E9e :", reason);
});

process.on("uncaughtException", (error) => {
  console.error("\u274C Exception non captur\u00E9e :", error);
});

server.listen(PORT, () =>
  console.log(`\uD83D\uDE80 Serveur WebSocket actif sur le port ${PORT}`),
);
