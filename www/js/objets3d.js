// ============================================================
// OBJETS 3D — accessoires .glb (Blender) collés sur la tête (appel vidéo 1-1)
// ============================================================
//
// RÔLE DE CE FICHIER
// ------------------
// Pendant un appel vidéo, permet de choisir un objet 3D (chapeau, lunettes,
// moustache, barbe...) qui se colle automatiquement au bon endroit :
//   - le suivi est fait par MediaPipe Face Landmarker (468 points, moteur
//     WASM local, aucun envoi réseau) ;
//   - chaque objet est un fichier .glb exporté de Blender, chargé depuis
//     www/3d/objets/ avec three.js + GLTFLoader (fichiers LOCAUX) ;
//   - la vidéo caméra + l'objet sont dessinés ensemble dans un canvas
//     invisible, et c'est CE CANVAS qui devient la piste vidéo publiée à
//     l'interlocuteur (replaceTrack côté CallManager) → tout le monde voit
//     l'objet sans rien changer chez lui.
//
// ANCRAGE PAR TYPE D'OBJET ("respecter chaque objet")
// ---------------------------------------------------
// Chaque entrée du CATALOGUE a un `type` qui définit OÙ et À QUELLE TAILLE
// l'objet se place :   chapeau → sommet du crâne ;  yeux → lunettes ;
// nez → moustache ;  menton → barbe.  Les constantes de placement sont
// dans REGLAGE_TYPES (à ajuster après un premier test sur téléphone).
// Certains .glb contiennent plusieurs objets mélangés : `garder` filtre
// les noms de nœuds à conserver (ex: beret.glb ne garde que "Beret*").
//
// APPEL DEPUIS CALLMANAGER UNIQUEMENT
// -----------------------------------
//   - Objets3D.afficherSelection(nomActif, onChoix) → feuille de choix ;
//   - Objets3D.appliquer(pisteCamera, nomObjet)    → renvoie la piste traitée ;
//   - Objets3D.desactiver()                        → arrête tout ;
//   - Objets3D.estActif() / objetActif() / pisteSource() → état.
//
// DÉPENDANCES (locales, aucun CDN à l'usage)
// ------------------------------------------
//   - js/vendor/objets3d-lib.mjs (module ES : three + GLTFLoader,
//     identificateur "three" résolu par l'importmap de index.html)
//   - js/vendor/vision_bundle.mjs + js/vendor/wasm/ (MediaPipe)
//   - 3d/models/face_landmarker.task (modèle de visage, ~3,7 Mo)
//   - 3d/objets/*.glb (les accessoires)

(function () {
  "use strict";

  // ------------------------------------------------------------
  // RÉGLAGES GÉNÉRAUX (à ajuster après test sur téléphone)
  // ------------------------------------------------------------
  // Le lissage est un filtre One-Euro (adaptatif : stable à l'arrêt, réactif
  // en mouvement) — remplace l'EMA fixe qui faisait traîner l'objet.
  //   minCutoff : coupure minimale (Hz). Plus petit = plus stable à l'arrêt.
  //   beta      : gain de vitesse. Plus grand = suit mieux les mouvements
  //               rapides (trop grand = ça vibre).
  //   dCutoff   : coupure du filtre de la dérivée (laisser 1.0).
  // inclinaison  : inclinaison fixe vers l'arrière (radians) pour les chapeaux.
  // delaiPerteMs : si aucun visage vu depuis ce délai, on masque l'objet.
  const REGLAGE = {
    minCutoff: 1.0,
    beta: 0.007,
    dCutoff: 1.0,
    inclinaison: -0.1,
    delaiPerteMs: 800,
  };

  // Filtre One-Euro (Casiez et al. 2012) appliqué à une valeur scalaire.
  class FiltreOneEuro {
    constructor(minCutoff, beta, dCutoff) {
      this.minCutoff = minCutoff;
      this.beta = beta;
      this.dCutoff = dCutoff;
      this.xPrec = null;
      this.dxPrec = 0;
    }
    // Coefficient du filtre passe-bas exponentiel pour une coupure donnée.
    alpha(cutoff, dt) {
      const tau = 1 / (2 * Math.PI * cutoff);
      return 1 / (1 + tau / dt);
    }
    filtre(valeur, dt) {
      if (this.xPrec === null) {
        this.xPrec = valeur;
        return valeur;
      }
      // Vitesse estimée (filtrée), puis coupure adaptative à la vitesse.
      const dx = (valeur - this.xPrec) / dt;
      const edx = this.dxPrec + (dx - this.dxPrec) * this.alpha(this.dCutoff, dt);
      this.dxPrec = edx;
      const cutoff = this.minCutoff + this.beta * Math.abs(edx);
      const a = this.alpha(cutoff, dt);
      this.xPrec += (valeur - this.xPrec) * a;
      return this.xPrec;
    }
    reinitialiser() {
      this.xPrec = null;
      this.dxPrec = 0;
    }
  }

  // Placement adaptatif par type d'objet. Toutes les tailles sont relatives
  // à la tête DÉTECTÉE à chaque image, donc ça s'adapte à la distance à la
  // caméra et à la morphologie :
  //   teteLargeur = largeurDuMaillage × 1.18 (le maillage s'arrête aux tempes,
  //                 le crâne réel — cheveux, oreilles — est plus large)
  //   sommet      = hautDuFront - 0.38 × hauteurDuVisage (estimation du crâne)
  // ancre : point de référence ; dy : décalage (fraction de hauteur du visage,
  // POSITIF = vers le bas) ; mode : "base" = bas du modèle posé sur l'ancre,
  // "centre" = milieu vertical du modèle sur l'ancre.
  // largeur : chapeau/nez/menton en unités de teteLargeur, yeux en unités
  // d'écart entre les coins des yeux.
  // NB : chaque entrée du CATALOGUE peut écraser largeur/dy/modeAncre.
  const REGLAGE_TYPES = {
    chapeau: { ancre: "sommet", largeur: 1.1, dy: 0.15, mode: "base" },
    yeux: { ancre: "yeux", largeur: 1.4, dy: 0, mode: "centre" },
    nez: { ancre: "nez", largeur: 0.75, dy: 0.02, mode: "base" },
    menton: { ancre: "menton", largeur: 1.0, dy: 0.1, mode: "base" },
  };

  // ------------------------------------------------------------
  // ÉTAT INTERNE (privé)
  // ------------------------------------------------------------
  const etat = {
    actif: false,
    nomObjet: null,
    sourceTrack: null,
    sourceVideo: null,
    canvas: null,
    ctx: null,
    pisteTraitee: null,
    rafId: 0,
    landmarker: null,
    lastVideoTime: -1,
    derniereFaceMs: 0,
    filtres: null,      // filtres One-Euro { cx, cy, s, roll }
    dernierT: 0,        // timestamp de la dernière cible (pour le dt du filtre)
    scene: null,
    renderer: null,
    camera: null,
    objet: null,
    objetVisible: false,
    largeur: 0,
    hauteur: 0,
  };

  // ------------------------------------------------------------
  // CATALOGUE DES OBJETS (un .glb = une entrée)
  // ------------------------------------------------------------
  // fichier : dans www/3d/objets/
  // type    : chapeau | yeux | nez | menton (voir REGLAGE_TYPES)
  // garder  : préfixes de noms de nœuds à CONSERVER (certains .glb contiennent
  //           plusieurs objets mélangés) ; null = tout garder.
  const CATALOGUE = {
    bonnet: { fichier: "bonnet.glb", label: "Bonnet de No\u00ebl", icone: "fa-solid fa-snowflake", type: "chapeau", garder: null },
    beret: { fichier: "beret.glb", label: "B\u00e9ret", icone: "fa-solid fa-graduation-cap", type: "chapeau", garder: ["Beret"] },
    casquette: { fichier: "casquette.glb", label: "Casquette", icone: "fa-solid fa-baseball", type: "chapeau", garder: ["Bouton", "Calotte", "Visiere"] },
    casque: { fichier: "casque.glb", label: "Casque audio", icone: "fa-solid fa-headphones", type: "yeux", garder: ["Casque"], modeAncre: "base", largeur: 1.05, dy: 0 },
    cowboy: { fichier: "cowboy.glb", label: "Chapeau de cowboy", icone: "fa-solid fa-hat-cowboy", type: "chapeau", garder: ["ChapeauCowboy", "RubanChapeau"] },
    chapeauMelon: { fichier: "chapeauMelon.glb", label: "Chapeau melon", icone: "fa-solid fa-user-tie", type: "chapeau", garder: ["Chapeau_Melon"] },
    chapeauMagicien: { fichier: "chapeauMagicien.glb", label: "Chapeau de magicien", icone: "fa-solid fa-hat-wizard", type: "chapeau", garder: ["ChapeauMagicien", "RubanChapeau"] },
    chapeauTerrain: { fichier: "chapeau terrain.glb", label: "Chapeau terrain", icone: "fa-solid fa-umbrella-beach", type: "chapeau", garder: ["ChapeauTerrain", "RubanChapeau"] },
    lunettes: { fichier: "lunettes.glb", label: "Lunettes", icone: "fa-solid fa-glasses", type: "yeux", garder: null, largeur: 1.4 },
    moustache: { fichier: "moustache.glb", label: "Moustache", icone: "fa-solid fa-smile", type: "nez", garder: null },
    barbe: { fichier: "barbe.glb", label: "Barbe", icone: "fa-solid fa-user", type: "menton", garder: null },
    vase: { fichier: "Vast.glb", label: "Vase", icone: "fa-solid fa-jar", type: "chapeau", garder: null },
  };

  // ------------------------------------------------------------
  // Chargement des modules (three + GLTFLoader, MediaPipe) et des .glb
  // ------------------------------------------------------------
  let chargementLib = null;
  function chargerLib() {
    if (!chargementLib) {
      // import() dans un script classique : chemin relatif au SCRIPT (js/),
      // pas à la page. L'importmap de index.html résout "three" localement.
      chargementLib = import("./vendor/objets3d-lib.mjs");
      chargementLib.catch(() => { chargementLib = null; });
    }
    return chargementLib;
  }

  let chargementVision = null;
  function chargerVision() {
    if (!chargementVision) {
      chargementVision = import("./vendor/vision_bundle.mjs");
      chargementVision.catch(() => { chargementVision = null; });
    }
    return chargementVision;
  }

  async function chargerLandmarker() {
    if (etat.landmarker) return etat.landmarker;
    const vision = await chargerVision();
    const fileset = await vision.FilesetResolver.forVisionTasks("js/vendor/wasm");
    const options = {
      baseOptions: { modelAssetPath: "3d/models/face_landmarker.task", delegate: "GPU" },
      runningMode: "VIDEO",
      numFaces: 1,
    };
    try {
      etat.landmarker = await vision.FaceLandmarker.createFromOptions(fileset, options);
    } catch (e) {
      // Certains WebView n'ont pas le GPU pour le delegate GPU → repli CPU.
      console.warn("[OBJETS3D] delegate GPU indisponible, repli CPU", e);
      options.baseOptions.delegate = "CPU";
      etat.landmarker = await vision.FaceLandmarker.createFromOptions(fileset, options);
    }
    return etat.landmarker;
  }

  // Cache des modèles préparés : chaque .glb n'est lu qu'une fois.
  const cacheModeles = new Map();

  // Retire toutes les branches qui ne correspondent pas aux préfixes `garder`
  // (certains exports Blender contiennent plusieurs objets + des marqueurs).
  // Un nœud est conservé si son nom commence par un préfixe OU s'il contient
  // un descendant qui correspond (les parents de l'objet voulu restent).
  function filtrerNoeuds(racine, prefixes) {
    if (!prefixes || !prefixes.length) return racine;
    const correspond = (o) => prefixes.some((p) => (o.name || "").startsWith(p));
    const contientCorrespondance = (o) =>
      correspond(o) || (o.children || []).some(contientCorrespondance);
    const elager = (o) => {
      for (let i = o.children.length - 1; i >= 0; i--) {
        const enfant = o.children[i];
        if (contientCorrespondance(enfant)) elager(enfant);
        else o.remove(enfant);
      }
    };
    elager(racine);
    return racine;
  }

  // Corrige les matériaux problématiques sur fond transparent :
  // KHR_materials_transmission + alphaMode BLEND (ex: verres de lunettes.glb,
  // opacité 0.25) rend noir/opaque sans arrière-plan réfléchissant. On
  // remplace la transmission par une simple transparence alpha.
  function corrigerMateriaux(racine) {
    racine.traverse((o) => {
      if (!o.material) return;
      const mats = Array.isArray(o.material) ? o.material : [o.material];
      for (const m of mats) {
        if (m.transmission && m.transmission > 0) {
          m.transmission = 0;
          m.transparent = true;
          m.opacity = 0.25;
          m.depthWrite = false;
        }
      }
    });
  }

  // Normalise un modèle chargé : largeur ramenée à 1 unité (= largeur du
  // visage), centré en x/z, base (ou centre vertical) posée à y=0.
  function preparerModele(THREE, brut, mode) {
    corrigerMateriaux(brut);
    const boite = new THREE.Box3().setFromObject(brut);
    const taille = boite.getSize(new THREE.Vector3());
    brut.scale.setScalar(1 / (taille.x || 1));
    const b2 = new THREE.Box3().setFromObject(brut);
    const c2 = b2.getCenter(new THREE.Vector3());
    brut.position.x -= c2.x;
    brut.position.z -= c2.z;
    brut.position.y -= mode === "centre" ? c2.y : b2.min.y;
    const g = new THREE.Group();
    g.add(brut);
    return g;
  }

  async function chargerModele(THREE, GLTFLoader, nom) {
    if (cacheModeles.has(nom)) return cacheModeles.get(nom);
    const entree = CATALOGUE[nom];
    const loader = new GLTFLoader();
    const chemin = "3d/objets/" + encodeURIComponent(entree.fichier);
    const gltf = await new Promise((resolve, reject) => {
      loader.load(chemin, resolve, undefined, (e) => reject(new Error("Chargement impossible : " + entree.fichier)));
    });
    const brut = filtrerNoeuds(gltf.scene, entree.garder);
    const modele = preparerModele(THREE, brut, REGLAGE_TYPES[entree.type].mode);
    cacheModeles.set(nom, modele);
    return modele;
  }

  // ------------------------------------------------------------
  // Préparation du pipeline : vidéo cachée, canvas, scène three.js
  // ------------------------------------------------------------
  async function demarrerPipeline(sourceTrack, nomObjet) {
    const [lib, landmarker] = await Promise.all([chargerLib(), chargerLandmarker()]);
    const { THREE, GLTFLoader } = lib;

    const video = document.createElement("video");
    video.muted = true;
    video.playsInline = true;
    video.setAttribute("playsinline", "");
    video.srcObject = new MediaStream([sourceTrack]);
    await new Promise((resolve, reject) => {
      video.onloadedmetadata = () => resolve();
      video.onerror = () => reject(new Error("Flux caméra illisible"));
      video.play().catch(reject);
      setTimeout(() => resolve(), 3000); // ne pas bloquer indéfiniment
    });

    // Canvas plafonné à 1280x720 (au-delà, inutile pour un appel et coûteux).
    let W = video.videoWidth || 640;
    let H = video.videoHeight || 480;
    const MAX_L = 1280, MAX_H = 720;
    if (W > MAX_L || H > MAX_H) {
      const k = Math.min(MAX_L / W, MAX_H / H);
      W = Math.round(W * k);
      H = Math.round(H * k);
    }

    const canvas = document.createElement("canvas");
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext("2d");

    // Scène 3D en repère PIXELS de la vidéo, y vers le haut :
    // un point (px, H - py) de l'image (py mesuré depuis le haut) se place tel quel.
    // near/far larges (±5000) : les objets sont à l'échelle PIXELS (centaines
    // d'unités), l'ancienne plage ±100 coupait les modèles.
    const scene = new THREE.Scene();
    const camera = new THREE.OrthographicCamera(0, W, H, 0, -5000, 5000);
    // L'environnement PMREM éclaire les métaux ; on baisse les lumières
    // directes pour ne pas brûler les couleurs.
    scene.add(new THREE.AmbientLight(0xffffff, 0.35));
    const dir = new THREE.DirectionalLight(0xffffff, 1.0);
    dir.position.set(0.2, 1, 0.8);
    scene.add(dir);

    const renderer = new THREE.WebGLRenderer({
      alpha: true,
      antialias: true,
      preserveDrawingBuffer: true, // pour dessiner le rendu dans le canvas 2D
    });
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    // Tone mapping filmique : adoucit les hautes lumières de l'environnement
    // sans dénaturer les couleurs des matériaux (exposure neutre à 1.0).
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.0;
    renderer.setSize(W, H, false);
    renderer.domElement.style.display = "none";

    // Environnement PBR pour les matériaux métalliques (Casque_Metal, "Or
    // lumineux"...) : sans ça, metalness 1.0 sort noir. Fichier local
    // vendor/utils/RoomEnvironment.js (pas de CDN).
    const pmrem = new THREE.PMREMGenerator(renderer);
    const salle = new RoomEnvironment(renderer);
    scene.environment = pmrem.fromScene(salle, 0.04).texture;
    salle.dispose();
    pmrem.dispose();

    // Instance de l'objet choisi (clone du modèle en cache)
    const modele = await chargerModele(THREE, GLTFLoader, nomObjet);
    const objet = modele.clone();
    objet.visible = false;
    scene.add(objet);

    const flux = canvas.captureStream(30);
    const pisteTraitee = flux.getVideoTracks()[0];

    Object.assign(etat, {
      actif: true,
      nomObjet: nomObjet,
      sourceTrack: sourceTrack,
      sourceVideo: video,
      canvas: canvas,
      ctx: ctx,
      pisteTraitee: pisteTraitee,
      scene: scene,
      renderer: renderer,
      camera: camera,
      objet: objet,
      objetVisible: false,
      lastVideoTime: -1,
      derniereFaceMs: 0,
      filtres: null,
      dernierT: 0,
      lissage: null,
      largeur: W,
      hauteur: H,
    });

    boucle(landmarker);
    return pisteTraitee;
  }

  // ------------------------------------------------------------
  // Point d'ancrage par type d'objet ("respecter chaque objet")
  // ------------------------------------------------------------
  // Points du visage utilisés :
  //   10  → haut du front     234 / 454 → tempes
  //   33 / 263 → coins externes des yeux (inclinaison de la tête)
  //   1 → bout du nez         152 → bas du menton
  // Tout est calculé en PIXELS image (y vers le bas) ; la conversion vers le
  // repère scène (y vers le haut) se fait dans boucle().
  // Les surcharges par objet (largeur / dy / modeAncre) écrasent le type.
  function ciblePour(entree, lm, W, H) {
    const R = { ...REGLAGE_TYPES[entree.type] };
    if (entree.largeur != null) R.largeur = entree.largeur;
    if (entree.dy != null) R.dy = entree.dy;
    if (entree.modeAncre != null) R.mode = entree.modeAncre;

    const P = (l) => ({ x: l.x * W, y: l.y * H });
    const tG = P(lm[234]);
    const tD = P(lm[454]);
    const front = P(lm[10]);
    const menton = P(lm[152]);
    const oG = P(lm[33]);
    const oD = P(lm[263]);
    const w = Math.hypot(tD.x - tG.x, tD.y - tG.y);
    const h = Math.hypot(front.x - menton.x, front.y - menton.y);
    if (w < 4 || h < 4) return null; // détection aberrante → ignorée
    // Image non miroir (comme la vidéo publiée) : angle mesuré dans le repère
    // image (y bas) puis converti en repère scène (y haut).
    const roll = -Math.atan2(oD.y - oG.y, oD.x - oG.x);

    // Proportions de la TÊTE (au-delà du maillage facial) :
    const teteLargeur = w * 1.18;          // crâne + cheveux + oreilles
    const sommetY = front.y - 0.38 * h;    // haut du crâne estimé

    const cxTempon = (tG.x + tD.x) / 2;
    const ed = Math.hypot(oD.x - oG.x, oD.y - oG.y);

    let cx, cy, s;
    switch (R.ancre) {
      case "sommet":
        // Base du chapeau posée sur le crâne, mordant légèrement (dy sous le sommet)
        cx = cxTempon;
        cy = sommetY + R.dy * h;
        s = teteLargeur * R.largeur;
        break;
      case "front":
        cx = cxTempon;
        cy = front.y + R.dy * h;
        s = teteLargeur * R.largeur;
        break;
      case "yeux":
        cx = (oG.x + oD.x) / 2;
        cy = (oG.y + oD.y) / 2 + R.dy * h;
        s = ed * R.largeur;
        break;
      case "nez": {
        const nez = P(lm[1]);
        cx = nez.x;
        cy = nez.y + R.dy * h;
        s = teteLargeur * R.largeur;
        break;
      }
      case "menton": {
        cx = cxTempon;
        cy = menton.y + R.dy * h;
        s = teteLargeur * R.largeur;
        break;
      }
      default:
        return null;
    }
    return { cx, cy, s, roll };
  }

  function boucle(landmarker) {
    if (!etat.actif) return;
    etat.rafId = requestAnimationFrame(() => boucle(landmarker));

    const video = etat.sourceVideo;
    const ctx = etat.ctx;
    const W = etat.largeur;
    const H = etat.hauteur;

    // Synchronisation bouton Caméra ↔ vraie caméra : le bouton de l'app coupe
    // la piste PUBLIÉE (celle du canvas) ; on répercute sur la caméra source
    // pour que la LED s'éteigne aussi.
    if (etat.pisteTraitee && etat.sourceTrack && etat.pisteTraitee.enabled !== etat.sourceTrack.enabled) {
      etat.sourceTrack.enabled = etat.pisteTraitee.enabled;
    }

    // Caméra coupée ou flux perdu → image noire (comportement normal d'un
    // track désactivé côté WebRTC, on garde une image propre quand même).
    const camOk = etat.sourceTrack.enabled && video.readyState >= 2;
    if (!camOk) {
      ctx.fillStyle = "#000";
      ctx.fillRect(0, 0, W, H);
    } else {
      ctx.drawImage(video, 0, 0, W, H);
    }

    // Détection : uniquement sur une NOUVELLE image vidéo.
    if (camOk && video.currentTime !== etat.lastVideoTime) {
      etat.lastVideoTime = video.currentTime;
      try {
        const res = landmarker.detectForVideo(video, performance.now());
        if (res && res.faceLandmarks && res.faceLandmarks.length > 0) {
          etat.derniereFaceMs = performance.now();
          const entree = CATALOGUE[etat.nomObjet] || CATALOGUE.bonnet;
          const cible = ciblePour(entree, res.faceLandmarks[0], W, H);
          if (cible) {
            // Filtre One-Euro : stable à l'arrêt, réactif en mouvement.
            if (!etat.filtres) {
              etat.filtres = {
                cx: new FiltreOneEuro(REGLAGE.minCutoff, REGLAGE.beta, REGLAGE.dCutoff),
                cy: new FiltreOneEuro(REGLAGE.minCutoff, REGLAGE.beta, REGLAGE.dCutoff),
                s: new FiltreOneEuro(REGLAGE.minCutoff, REGLAGE.beta, REGLAGE.dCutoff),
                roll: new FiltreOneEuro(REGLAGE.minCutoff, REGLAGE.beta, REGLAGE.dCutoff),
              };
              etat.dernierT = performance.now();
            }
            const t = performance.now();
            const dt = Math.max((t - etat.dernierT) / 1000, 1 / 120);
            etat.dernierT = t;
            etat.lissage = {
              cx: etat.filtres.cx.filtre(cible.cx, dt),
              cy: etat.filtres.cy.filtre(cible.cy, dt),
              s: etat.filtres.s.filtre(cible.s, dt),
              roll: etat.filtres.roll.filtre(cible.roll, dt),
            };
            if (!etat.objetVisible) {
              etat.objet.visible = true;
              etat.objetVisible = true;
            }
          }
        }
      } catch (e) {
        console.warn("[OBJETS3D] détection visage échouée", e);
      }
    }

    // Visage perdu depuis trop longtemps → on masque l'objet.
    if (etat.objetVisible && performance.now() - etat.derniereFaceMs > REGLAGE.delaiPerteMs) {
      etat.objet.visible = false;
      etat.objetVisible = false;
    }

    // Positionne l'objet (repère scène : y vers le haut, en pixels).
    if (etat.lissage && etat.objetVisible) {
      const L = etat.lissage;
      etat.objet.position.set(L.cx, H - L.cy, 0);
      etat.objet.scale.setScalar(Math.max(L.s, 1));
      const type = CATALOGUE[etat.nomObjet] ? CATALOGUE[etat.nomObjet].type : "chapeau";
      etat.objet.rotation.z = L.roll;
      etat.objet.rotation.x = type === "chapeau" ? REGLAGE.inclinaison : 0;
    }

    // Compose : rendu 3D transparent dessiné PAR-DESSUS la vidéo, dans le
    // canvas qui alimente la piste publiée.
    etat.renderer.render(etat.scene, etat.camera);
    ctx.drawImage(etat.renderer.domElement, 0, 0, W, H);
  }

  // ------------------------------------------------------------
  // API — appliquer / désactiver / état
  // ------------------------------------------------------------

  // appliquer(pisteCamera, nomObjet) → Promise<MediaStreamTrack>
  // Renvoie la piste vidéo "canvas" à publier à la place de la caméra.
  // La piste caméra d'origine N'est PAS arrêtée : elle devient la source.
  async function appliquer(sourceTrack, nomObjet) {
    if (!CATALOGUE[nomObjet]) throw new Error("Objet 3D inconnu : " + nomObjet);
    if (etat.actif) {
      if (etat.nomObjet === nomObjet) return etat.pisteTraitee;
      arreterPipeline(); // changement d'objet : on repart propre
    }
    if (!sourceTrack || sourceTrack.kind !== "video") {
      throw new Error("Piste caméra invalide");
    }
    return await demarrerPipeline(sourceTrack, nomObjet);
  }

  // desactiver() → arrête le pipeline. La piste caméra d'origine reste
  // vivante : c'est CallManager qui gère son cycle de vie.
  function desactiver() {
    if (!etat.actif) return;
    arreterPipeline();
  }

  function arreterPipeline() {
    etat.actif = false;
    if (etat.rafId) cancelAnimationFrame(etat.rafId);
    etat.rafId = 0;
    if (etat.pisteTraitee) {
      try { etat.pisteTraitee.stop(); } catch (e) { /* ignore */ }
    }
    if (etat.renderer) {
      try { etat.renderer.dispose(); } catch (e) { /* ignore */ }
    }
    if (etat.sourceVideo) {
      try { etat.sourceVideo.pause(); } catch (e) { /* ignore */ }
      etat.sourceVideo.srcObject = null;
    }
    etat.sourceTrack = null;
    etat.sourceVideo = null;
    etat.canvas = null;
    etat.ctx = null;
    etat.pisteTraitee = null;
    etat.scene = null;
    etat.renderer = null;
    etat.camera = null;
    etat.objet = null;
    etat.objetVisible = false;
    etat.nomObjet = null;
    etat.lissage = null;
    etat.filtres = null;
    etat.dernierT = 0;
    etat.lastVideoTime = -1;
  }

  function estActif() { return etat.actif; }
  function objetActif() { return etat.nomObjet; }
  function pisteSource() { return etat.sourceTrack; }

  // ------------------------------------------------------------
  // Feuille de sélection (réutilise le style .group-sheet de l'app)
  // ------------------------------------------------------------
  let styleInjecte = false;
  function injecterStyle() {
    if (styleInjecte) return;
    styleInjecte = true;
    const style = document.createElement("style");
    style.textContent = `
      .objets3d-list { display: flex; flex-direction: column; gap: 8px; max-height: 55vh; overflow-y: auto; }
      .objets3d-list .group-sheet-row-btn {
        display: flex; align-items: center; gap: 12px;
        padding: 13px 14px; border: 1px solid #2a3942; border-radius: 10px;
        background: #2a3942; color: #fff; font-size: 15px; text-align: left;
      }
      .objets3d-list .group-sheet-row-btn i { width: 20px; text-align: center; }
      .objets3d-list .group-sheet-row-btn.active {
        border-color: #00a884; color: #00a884; font-weight: 600;
      }`;
    document.head.appendChild(style);
  }

  function afficherSelection(nomActif, onChoix) {
    injecterStyle();
    const existante = document.getElementById("objets3d-sheet-overlay");
    if (existante) existante.remove();

    const overlay = document.createElement("div");
    overlay.id = "objets3d-sheet-overlay";
    overlay.className = "group-sheet-overlay show";
    overlay.onclick = (e) => { if (e.target === overlay) overlay.remove(); };

    let lignes = "";
    lignes += `<button type="button" class="group-sheet-row-btn${!nomActif ? " active" : ""}" data-objet="">
        <i class="fa-solid fa-ban"></i><span>Aucun objet</span></button>`;
    for (const [nom, entree] of Object.entries(CATALOGUE)) {
      lignes += `<button type="button" class="group-sheet-row-btn${nomActif === nom ? " active" : ""}" data-objet="${nom}">
          <i class="${entree.icone}"></i><span>${entree.label}</span></button>`;
    }

    overlay.innerHTML = `<div class="group-sheet">
      <div class="group-sheet-title">Objets 3D</div>
      <div class="objets3d-list">${lignes}</div>
    </div>`;

    overlay.querySelectorAll("[data-objet]").forEach((btn) => {
      btn.addEventListener("click", () => {
        overlay.remove();
        const choix = btn.dataset.objet || null;
        if (typeof onChoix === "function") onChoix(choix);
      });
    });

    document.body.appendChild(overlay);
  }

  // Exposition publique — la seule porte d'entrée (comme window.MeetingSfu).
  window.Objets3D = {
    appliquer,
    desactiver,
    estActif,
    objetActif,
    pisteSource,
    afficherSelection,
  };
})();
