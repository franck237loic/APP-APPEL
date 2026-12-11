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
//   - la vidéo caméra est affichée en fond du rendu three.js (VideoTexture)
//     et c'est LE CANVAS WEBGL qui devient la piste vidéo publiée à
//     l'interlocuteur (replaceTrack côté CallManager) → tout le monde voit
//     l'objet sans rien changer chez lui, sans double recopie.
//
// SUIVI 3D DE LA TÊTE ET ANCRAGE PAR TYPE D'OBJET
// ---------------------------------------------------
// La pose complète de la tête (position + rotation) vient de la matrice de
// transformation MediaPipe (outputFacialTransformationMatrixes) : l'objet
// suit le yaw et le pitch, pas seulement le roll. En repli (matrice absente
// ou aberrante), le mode 2D historique (roll seul) est conservé.
// Chaque entrée du CATALOGUE a un `type` qui définit OÙ et À QUELLE TAILLE
// l'objet se place (chapeau → sommet du crâne, yeux → lunettes, nez →
// moustache, menton → barbe) et un `refNoeud` : le nœud du .glb qui épouse
// la tête donne l'échelle (son diamètre = dimension de référence du visage
// × facteur). Les facteurs/dy se règlent à l'œil avec Objets3D.debug(true).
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
    // Suivi 3D de la tête (matrice de transformation MediaPipe) :
    fov: 60,              // FOV vertical de la caméra de rendu (degrés)
    profondeurDefaut: 50, // distance tête↔caméra (cm) en repli 2D (sans matrice)
    debug: false,         // Objets3D.debug(true) : landmarks + ancres + boîtes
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

  // Défauts de placement par type (chaque entrée du CATALOGUE peut écraser
  // facteur / dy) :
  //   facteur : règle l'échelle (diamètre du nœud de référence × facteur =
  //             dimension du visage de référence, voir chaque type).
  //   dy      : décalage vertical de l'ancre, en fraction de hauteur du
  //             visage, POSITIF = vers le bas.
  const DEFAUTS_TYPES = {
    chapeau: { facteur: 0.9, dy: 0.05 },
    casque: { facteur: 1.0, dy: 0 },
    yeux: { facteur: 1.0, dy: 0 },
    nez: { facteur: 1.3, dy: 0 },
    menton: { facteur: 1.0, dy: 0 },
  };

  // ------------------------------------------------------------
  // ÉTAT INTERNE (privé)
  // ------------------------------------------------------------
  const etat = {
    actif: false,
    nomObjet: null,
    sourceTrack: null,
    sourceVideo: null,
    pisteTraitee: null,
    rafId: 0,
    chienDeGarde: 0,    // minuterie de secours si la vidéo stalle (rVFC)
    sauterDetection: 0, // detectForVideo trop lent → détecter une image sur deux
    landmarker: null,
    lastVideoTime: -1,
    derniereFaceMs: 0,
    filtres: null,      // filtres One-Euro { px, py, pz, sx, sy, sz, yaw, pitch, roll }
    dernierT: 0,        // timestamp de la dernière cible (pour le dt du filtre)
    scene: null,
    renderer: null,
    camera: null,
    objet: null,
    videoTexture: null, // texture vidéo du fond
    plan: null,         // plan plein cadre qui affiche la vidéo
    fondNoir: null,     // couleur de fond quand la caméra est coupée
    objetVisible: false,
    largeur: 0,
    hauteur: 0,
  };

  // ------------------------------------------------------------
  // CATALOGUE DES OBJETS (un .glb = une entrée)
  // ------------------------------------------------------------
  // fichier  : dans www/3d/objets/
  // type     : chapeau | casque | yeux | nez | menton (voir DEFAUTS_TYPES)
  // garder   : préfixes de noms de nœuds à CONSERVER (certains .glb contiennent
  //            plusieurs objets mélangés) ; null = tout garder.
  // refNoeud : préfixe du nœud qui ÉPOUSE LA TÊTE ; sa taille donne l'échelle
  //            (le diamètre de ce nœud = dimension de référence du visage ×
  //            facteur). null = le modèle entier.
  // modeRef  : "z" (diamètre du nœud, nœuds symétriques), "x" (largeur),
  //            "ecart" (distance entre les centres des 2 nœuds trouvés :
  //            verres des lunettes, coques du casque), "barbe" (ancrage
  //            spécifique, échelle non uniforme).
  // facteur/dy : surcharge des défauts du type (réglage à l'œil, cf. debug).
  // NB chapeaux : dy = hauteur à laquelle se place le POINT LE PLUS BAS du
  // modèle (le bord de la visière), mesuré depuis le haut du front (point 10)
  // en fraction de la hauteur du visage. Mesures des .glb par
  // scripts/mesure-glb.js (node scripts/mesure-glb.js).
  const CATALOGUE = {
    bonnet: { fichier: "bonnet.glb", label: "Bonnet de No\u00ebl", icone: "fa-solid fa-snowflake", type: "chapeau", garder: null, refNoeud: "BordureFourrure", modeRef: "z", facteur: 0.95, dy: 0.12 },
    beret: { fichier: "beret.glb", label: "B\u00e9ret", icone: "fa-solid fa-graduation-cap", type: "chapeau", garder: ["Beret"], refNoeud: "Beret_Bandeau", modeRef: "z", facteur: 0.78, dy: -0.02 },
    casquette: { fichier: "casquette.glb", label: "Casquette", icone: "fa-solid fa-baseball", type: "chapeau", garder: ["Bouton", "Calotte", "Visiere"], refNoeud: "Calotte", modeRef: "z", facteur: 0.95, dy: 0.12 },
    casque: { fichier: "casque.glb", label: "Casque audio", icone: "fa-solid fa-headphones", type: "casque", garder: ["Casque"], refNoeud: "Casque_Audio_Coque", modeRef: "ecart", facteur: 1.05, dy: -0.01 },
    cowboy: { fichier: "cowboy.glb", label: "Chapeau de cowboy", icone: "fa-solid fa-hat-cowboy", type: "chapeau", garder: ["ChapeauCowboy", "RubanChapeau"], refNoeud: "RubanChapeau", modeRef: "z", dy: 0.03 },
    chapeauMelon: { fichier: "chapeauMelon.glb", label: "Chapeau melon", icone: "fa-solid fa-user-tie", type: "chapeau", garder: ["Chapeau_Melon"], refNoeud: "Chapeau_Melon_Ruban", modeRef: "z", dy: 0.08 },
    chapeauMagicien: { fichier: "chapeauMagicien.glb", label: "Chapeau de magicien", icone: "fa-solid fa-hat-wizard", type: "chapeau", garder: ["ChapeauMagicien", "RubanChapeau"], refNoeud: "RubanChapeau", modeRef: "z", dy: 0.02 },
    chapeauTerrain: { fichier: "chapeau terrain.glb", label: "Chapeau terrain", icone: "fa-solid fa-umbrella-beach", type: "chapeau", garder: ["ChapeauTerrain", "RubanChapeau"], refNoeud: "RubanChapeau", modeRef: "z", dy: 0.03 },
    lunettes: { fichier: "lunettes.glb", label: "Lunettes", icone: "fa-solid fa-glasses", type: "yeux", garder: null, refNoeud: "Lunettes_Verre", modeRef: "ecart", facteur: 1.0 },
    moustache: { fichier: "moustache.glb", label: "Moustache", icone: "fa-solid fa-smile", type: "nez", garder: null, refNoeud: null, modeRef: "x", facteur: 1.3 },
    barbe: { fichier: "barbe.glb", label: "Barbe", icone: "fa-solid fa-user", type: "menton", garder: null, refNoeud: null, modeRef: "barbe" },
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
      // Pose complète de la tête (position + rotation) : indispensable pour
      // suivre le yaw et le pitch, pas seulement le roll.
      outputFacialTransformationMatrixes: true,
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

  // Mesure le nœud de référence du modèle, en UNITÉS MODÈLE (le modèle n'est
  // plus normalisé : c'est ce nœud qui donne l'échelle au placement).
  //   modeRef "z"/"x"   : boîte du nœud (union si plusieurs) → tailleRef,
  //                       centreRef, basRef.
  //   modeRef "ecart"   : distance entre les CENTRES des deux nœuds trouvés
  //                       (verres des lunettes, coques du casque) → ecart,
  //                       centreRef (milieu des deux centres).
  //   modeRef "barbe"   : boîte du modèle complet (ancrage spécifique).
  function mesurerRef(THREE, racine, entree) {
    const tout = new THREE.Box3().setFromObject(racine);
    const info = {
      mode: entree.modeRef || "z",
      boites: [],
      ecart: 0,
      // Modèle ENTIER (servira d'ancre : le point le plus bas du modèle).
      centreModele: tout.getCenter(new THREE.Vector3()),
      basModele: tout.min.y,
      // Nœud de référence (donne l'échelle).
      centreRef: tout.getCenter(new THREE.Vector3()),
      tailleRef: tout.getSize(new THREE.Vector3()),
      basRef: tout.min.y,
    };
    if (entree.refNoeud) {
      racine.traverse((o) => {
        if ((o.name || "").startsWith(entree.refNoeud)) {
          info.boites.push(new THREE.Box3().setFromObject(o));
        }
      });
    }
    if (info.mode === "ecart") {
      if (info.boites.length >= 2) {
        const c1 = info.boites[0].getCenter(new THREE.Vector3());
        const c2 = info.boites[1].getCenter(new THREE.Vector3());
        info.ecart = c1.distanceTo(c2);
        info.centreRef = c1.add(c2).multiplyScalar(0.5);
      } else {
        // Nœuds introuvables → repli sur le modèle complet.
        info.mode = "x";
      }
    }
    if (info.mode === "z" || info.mode === "x") {
      if (info.boites.length) {
        const b = new THREE.Box3();
        for (const bb of info.boites) b.union(bb);
        info.centreRef = b.getCenter(new THREE.Vector3());
        info.tailleRef = b.getSize(new THREE.Vector3());
        info.basRef = b.min.y;
      }
    }
    return info;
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

  // Prépare un modèle chargé : corrige les matériaux. Le modèle garde son
  // échelle d'origine (l'échelle d'affichage vient du nœud de référence,
  // voir calculerCible3D).
  function preparerModele(THREE, brut) {
    corrigerMateriaux(brut);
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
    const modele = preparerModele(THREE, brut);
    const valeur = { modele, info: mesurerRef(THREE, brut, entree) };
    cacheModeles.set(nom, valeur);
    return valeur;
  }

  // ------------------------------------------------------------
  // Préchargement (idle) : vision_bundle.mjs + wasm + modèle de visage +
  // tous les .glb (~14 Mo au total), pour ne pas charger en plein appel au
  // premier choix d'objet. Lancé à l'ouverture de la feuille "Objets 3D"
  // et au démarrage d'un appel vidéo (Objets3D.precharger depuis CallManager).
  // Le repli delegate GPU → CPU est conservé (voir chargerLandmarker).
  // ------------------------------------------------------------
  let prechargementLance = false;
  function precharger() {
    if (prechargementLance) return;
    prechargementLance = true;
    const lancer = () => {
      chargerLandmarker().catch((e) => {
        console.warn("[OBJETS3D] préchargement landmarker échoué", e);
      });
      chargerLib().then((lib) => {
        const { THREE, GLTFLoader, RoomEnvironment } = lib;
        return Promise.all(Object.keys(CATALOGUE).map((nom) =>
          chargerModele(THREE, GLTFLoader, nom).catch((e) => {
            console.warn("[OBJETS3D] préchargement échoué : " + nom, e);
          })));
      }).catch((e) => {
        console.warn("[OBJETS3D] préchargement librairies échoué", e);
      });
    };
    if (typeof requestIdleCallback === "function") {
      requestIdleCallback(lancer, { timeout: 3000 });
    } else {
      setTimeout(lancer, 1500);
    }
  }

  // ------------------------------------------------------------
  // Préparation du pipeline : vidéo cachée, canvas, scène three.js
  // ------------------------------------------------------------
  async function demarrerPipeline(sourceTrack, nomObjet) {
    const [lib, landmarker] = await Promise.all([chargerLib(), chargerLandmarker()]);
    const { THREE, GLTFLoader, RoomEnvironment } = lib;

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

    // Scène 3D en CENTIMÈTRES, caméra perspective à l'origine regardant vers
    // -z (x droite, y haut) — le même repère que la matrice MediaPipe : la
    // tête est posée par la matrice, l'objet vient s'y accrocher.
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(REGLAGE.fov, W / H, 1, 10000);
    // L'environnement PMREM éclaire les métaux ; on baisse les lumières
    // directes pour ne pas brûler les couleurs.
    scene.add(new THREE.AmbientLight(0xffffff, 0.35));
    const dir = new THREE.DirectionalLight(0xffffff, 1.0);
    dir.position.set(0.2, 1, 0.8);
    scene.add(dir);

    const renderer = new THREE.WebGLRenderer({
      alpha: true,
      antialias: true,
      // PAS de preserveDrawingBuffer : la piste publiée est le captureStream
      // du canvas WebGL lui-même, plus aucune double recopie.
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
    const salle = new RoomEnvironment();
    scene.environment = pmrem.fromScene(salle, 0.04).texture;
    salle.dispose();
    pmrem.dispose();

    // Instance de l'objet choisi (clone du modèle en cache) + ses mesures.
    const chargement = await chargerModele(THREE, GLTFLoader, nomObjet);
    const objet = chargement.modele.clone();
    const info = chargement.info;
    objet.visible = false;
    scene.add(objet);

    // Vidéo en fond : texture vidéo sur un plan plein cadre (une seule
    // scène, un seul canvas — le canvas 2D intermédiaire est supprimé).
    const videoTexture = new THREE.VideoTexture(video);
    videoTexture.colorSpace = THREE.SRGBColorSpace;
    const distFond = 100; // distance du plan (cm), arbitraire < far
    const hFond = 2 * distFond * Math.tan((REGLAGE.fov * Math.PI) / 360);
    const plan = new THREE.Mesh(
      new THREE.PlaneGeometry(hFond * (W / H), hFond),
      // toneMapped: false → les couleurs de la vidéo restent fidèles
      // (le tone mapping ACES ne s'applique qu'aux objets 3D).
      new THREE.MeshBasicMaterial({ map: videoTexture, toneMapped: false }),
    );
    plan.position.set(0, 0, -distFond);
    plan.renderOrder = -1;
    scene.add(plan);

    // La piste publiée EST le rendu WebGL (vidéo + objets en une passe).
    const flux = renderer.domElement.captureStream(30);
    const pisteTraitee = flux.getVideoTracks()[0];

    Object.assign(etat, {
      actif: true,
      nomObjet: nomObjet,
      sourceTrack: sourceTrack,
      sourceVideo: video,
      pisteTraitee: pisteTraitee,
      scene: scene,
      renderer: renderer,
      camera: camera,
      objet: objet,
      info: info,
      THREE: THREE,
      videoTexture: videoTexture,
      plan: plan,
      fondNoir: new THREE.Color(0x000000),
      objetVisible: false,
      lastVideoTime: -1,
      derniereFaceMs: 0,
      filtres: null,
      dernierT: 0,
      lissage: null,
      sauterDetection: 0,
      chienDeGarde: 0,
      pointsDebug: [],
      debugGroupe: null,
      debugPoints: null,
      debugBoite: null,
      largeur: W,
      hauteur: H,
    });
    majDebugScene();

    boucle(landmarker);
    return pisteTraitee;
  }

  // ============================================================
  // SUIVI 3D DE LA TÊTE ET ANCRAGE PAR TYPE D'OBJET
  // ============================================================
  // Repère scène : CENTIMÈTRES, caméra à l'origine regardant vers -z
  // (x droite, y haut) — le même que la matrice MediaPipe.
  //
  // La matrice facialTransformationMatrixes[0] donne la pose complète de la
  // tête (position + rotation) ; les landmarks fournissent les points
  // d'ancrage. Chaque landmark (u,v,z normalisés) est converti en point 3D
  // du repère caméra pour une tête à la profondeur d :
  //   X = (u·W − W/2)·cm   Y = (H/2 − v·H)·cm   Z = −d − z·W·cm
  // avec cm = d/f et f = (H/2)/tan(fov/2) la focale en pixels. Les points
  // sont passés dans le repère LOCAL de la tête (inverse de la pose) pour
  // y placer l'objet, puis re-transformés par la pose : l'objet suit le yaw
  // et le pitch, pas seulement le roll.
  //
  // Points du visage utilisés (indices du maillage 478 points) :
  //   10 → haut du front          152 → bas du menton
  //   234 / 454 → tempes/oreilles 172 / 397 → mâchoire
  //   468 / 473 → centres des iris
  //   1 → bout du nez   0 → lèvre supérieure   13 / 14 → centre de la bouche
  //   61 / 291 → coins de la bouche
  // En repli (matrice absente ou aberrante) : mode 2D historique — roll seul
  // (via les coins des yeux 33/263), distance tête↔caméra fixe.

  // Convertit un landmark (u,v,z normalisés) en point 3D du repère caméra
  // (cm), pour une tête à la profondeur d et une focale f (pixels).
  function landmarkVers3D(v, l, W, H, d, f) {
    const cm = d / f; // cm par pixel au plan de la tête
    return v.set(
      (l.x * W - W / 2) * cm,
      (H / 2 - l.y * H) * cm,
      -d - (l.z || 0) * W * cm,
    );
  }

  // Pose de la tête depuis la matrice MediaPipe (4x4, column-major) :
  // renvoie { p, q, d } (position cm, quaternion, profondeur cm) ou null si
  // la matrice est absente ou aberrante → repli 2D.
  function poseTete(THREE, matrice) {
    if (!matrice || !matrice.data || matrice.data.length !== 16) return null;
    const m = new THREE.Matrix4().fromArray(matrice.data);
    const p = new THREE.Vector3();
    const q = new THREE.Quaternion();
    const echelle = new THREE.Vector3();
    m.decompose(p, q, echelle);
    const d = -p.z; // la caméra est à l'origine et regarde vers -z
    if (!(d > 2 && d < 300)) return null;
    if (!(echelle.x > 0.2 && echelle.x < 5)) return null;
    return { p, q, d };
  }

  // Pose de repli 2D : distance fixe, roll seul (via les coins des yeux).
  function poseTete2D(THREE, lm, W, H, f) {
    const d = REGLAGE.profondeurDefaut;
    const oG = landmarkVers3D(new THREE.Vector3(), lm[33], W, H, d, f);
    const oD = landmarkVers3D(new THREE.Vector3(), lm[263], W, H, d, f);
    // Image non miroir (comme la vidéo publiée) : angle mesuré dans le repère
    // image (y vers le bas) puis converti en repère scène (y vers le haut).
    const roll = -Math.atan2(oD.y - oG.y, oD.x - oG.x);
    return {
      p: new THREE.Vector3(0, 0, -d),
      q: new THREE.Quaternion().setFromEuler(new THREE.Euler(0, 0, roll)),
      d,
    };
  }

  // Calcule la cible 3D de l'objet pour l'image détectée :
  //   pos {x,y,z} en cm (repère caméra), pitch/yaw/roll (rad, Euler YXZ),
  //   sx/sy/sz (échelles du modèle), debug (points à dessiner, mode debug).
  // Renvoie null si la détection est inexploitable.
  function calculerCible3D(THREE, entree, info, lm, W, H, tete, f) {
    const R = { ...(DEFAUTS_TYPES[entree.type] || {}) };
    if (entree.facteur != null) R.facteur = entree.facteur;
    if (entree.dy != null) R.dy = entree.dy;

    const d = tete.d;
    const V = (i) => landmarkVers3D(new THREE.Vector3(), lm[i], W, H, d, f);
    const invQ = tete.q.clone().invert();
    const local = (v) => v.sub(tete.p).applyQuaternion(invQ);
    const milieu = (a, b) => a.clone().add(b).multiplyScalar(0.5);

    // Points dans le repère LOCAL de la tête :
    const tempG = local(V(234));
    const tempD = local(V(454));
    const front = local(V(10));
    const menton = local(V(152));
    const hVisage = front.distanceTo(menton);
    if (hVisage < 1) return null; // détection aberrante → ignorée

    // s (ou sx/sy/sz) : échelle du modèle ; ancre : point (repère local de
    // la tête) sur lequel le point de référence du modèle doit tomber.
    let s = 1, sy = null, sz = null;
    let ancre, refPoint;

    switch (entree.type) {
      case "chapeau": {
        // Échelle : diamètre du nœud de référence (taille.z : nœuds
        // symétriques) = largeur de tête (tempes × 1.18) × facteur.
        // Ancrage : le POINT LE PLUS BAS DU MODÈLE (bord de la visière, le
        // ruban est plus haut que le bord qui descend autour de la tête)
        // se place au haut du front (landmark 10) + dy — mesuré dans les
        // .glb via scripts/mesure-glb.js, dy réglable à l'œil.
        s = (tempG.distanceTo(tempD) * 1.18 * R.facteur) / (info.tailleRef.z || 1);
        ancre = front.clone();
        ancre.y -= R.dy * hVisage;
        refPoint = new THREE.Vector3(info.centreModele.x, info.basModele, info.centreModele.z);
        break;
      }
      case "casque": {
        // Les centres des coques (écart info.ecart en unités modèle) tombent
        // sur les oreilles (234/454) ; dy remonte/descend l'ensemble.
        s = (tempG.distanceTo(tempD) * R.facteur) / (info.ecart || 1);
        ancre = milieu(tempG, tempD);
        ancre.y -= R.dy * hVisage;
        refPoint = info.centreRef.clone();
        break;
      }
      case "yeux": {
        // La distance entre les centres des deux verres (info.ecart) = la
        // distance entre les pupilles (centres des iris 468/473) ; centre
        // vertical sur le milieu des pupilles.
        const pG = V(468);
        const pD = V(473);
        s = (pG.distanceTo(pD) * R.facteur) / (info.ecart || 1);
        ancre = local(milieu(pG, pD));
        refPoint = info.centreRef.clone();
        break;
      }
      case "nez": {
        // Largeur = 1.3 × largeur de bouche (61/291) ; ancrée ENTRE le bout
        // du nez (1) et la lèvre supérieure (0), pas posée sur le nez.
        const nez = local(V(1));
        const levre = local(V(0));
        const bouche = local(V(61)).distanceTo(local(V(291)));
        s = (bouche * R.facteur) / (info.tailleRef.x || 1);
        ancre = milieu(nez, levre);
        ancre.y -= R.dy * hVisage;
        refPoint = info.centreRef.clone();
        break;
      }
      case "menton": {
        // Échelle non uniforme : largeur = mâchoire (172/397) ; hauteur telle
        // que le trou de bouche du modèle (y = -0.22, bas du modèle à
        // y = -1.38) tombe sur le centre de la bouche (13/14) et que le bas
        // arrive à ~0.08 × hauteur du visage SOUS le menton (152).
        const machG = local(V(172));
        const machD = local(V(397));
        const bouche = local(milieu(V(13), V(14)));
        const sx = (machG.distanceTo(machD) * R.facteur) / (info.tailleRef.x || 1);
        const TROU_BOUCHE_Y = -0.22;   // mesures barbe.glb (unités modèle)
        const TROU_VERS_BAS = 1.16;    // trou de bouche → bas du modèle
        sy = (bouche.y - (menton.y - 0.08 * hVisage)) / TROU_VERS_BAS;
        s = sx;
        sz = sx;
        ancre = bouche.clone();
        refPoint = new THREE.Vector3(info.centreRef.x, TROU_BOUCHE_Y, info.centreRef.z);
        break;
      }
      default:
        return null;
    }

    const sx = s;
    const syEch = sy == null ? s : sy;
    const szEch = sz == null ? s : sz;

    // Décalage de l'objet dans le repère local : ancre − point de référence
    // mis à l'échelle, puis re-transformé par la pose de la tête.
    const offset = new THREE.Vector3(
      ancre.x - refPoint.x * sx,
      ancre.y - refPoint.y * syEch,
      ancre.z - refPoint.z * szEch,
    ).applyQuaternion(tete.q);
    const pos = tete.p.clone().add(offset);

    // Rotation = pose de la tête (+ inclinaison fixe des chapeaux, dans le
    // repère local de la tête).
    const quat = tete.q.clone();
    if (entree.type === "chapeau") {
      quat.multiply(new THREE.Quaternion().setFromEuler(
        new THREE.Euler(REGLAGE.inclinaison, 0, 0)));
    }
    const e = new THREE.Euler().setFromQuaternion(quat, "YXZ");

    // Points pour le mode debug : landmarks utilisés (verts) + ancre (rouge).
    const debug = [];
    if (REGLAGE.debug) {
      const verts = entree.type === "yeux" ? [10, 152, 468, 473]
        : entree.type === "casque" ? [234, 454]
        : entree.type === "nez" ? [1, 0, 61, 291]
        : entree.type === "menton" ? [13, 14, 152, 172, 397]
        : [10, 234, 454];
      for (const i of verts) debug.push({ v: V(i), c: [0, 1, 0] });
      debug.push({
        v: tete.p.clone().add(ancre.clone().applyQuaternion(tete.q)),
        c: [1, 0.2, 0.2],
      });
    }
    return { pos, pitch: e.x, yaw: e.y, roll: e.z, sx, sy: syEch, sz: szEch, debug };
  }

  // Lisse la cible avec le filtre One-Euro (position, échelles, angles) —
  // chaque composante a son propre filtre adaptatif.
  function lisserCible(cible) {
    const CLES = ["px", "py", "pz", "sx", "sy", "sz", "yaw", "pitch", "roll"];
    const t = performance.now();
    if (!etat.filtres) {
      etat.filtres = {};
      for (const k of CLES) {
        etat.filtres[k] = new FiltreOneEuro(REGLAGE.minCutoff, REGLAGE.beta, REGLAGE.dCutoff);
      }
      etat.dernierT = t;
      etat.lissage = {
        pos: { x: cible.pos.x, y: cible.pos.y, z: cible.pos.z },
        sx: cible.sx, sy: cible.sy, sz: cible.sz,
        yaw: cible.yaw, pitch: cible.pitch, roll: cible.roll,
      };
      return;
    }
    const dt = Math.max((t - etat.dernierT) / 1000, 1 / 120);
    etat.dernierT = t;
    const F = etat.filtres;
    etat.lissage = {
      pos: {
        x: F.px.filtre(cible.pos.x, dt),
        y: F.py.filtre(cible.pos.y, dt),
        z: F.pz.filtre(cible.pos.z, dt),
      },
      sx: F.sx.filtre(cible.sx, dt),
      sy: F.sy.filtre(cible.sy, dt),
      sz: F.sz.filtre(cible.sz, dt),
      yaw: F.yaw.filtre(cible.yaw, dt),
      pitch: F.pitch.filtre(cible.pitch, dt),
      roll: F.roll.filtre(cible.roll, dt),
    };
  }

  // ------------------------------------------------------------
  // Mode debug : landmarks utilisés (verts), ancre (rouge) et boîte de
  // l'objet (magenta), dessinés DANS la scène — donc visibles aussi par
  // l'interlocuteur, pratique pour valider ce qui est publié.
  // ------------------------------------------------------------
  function dessinerDebug() {
    const g = etat.debugGroupe;
    if (!g) return;
    const pts = etat.pointsDebug || [];
    const geo = etat.debugPoints.geometry;
    const posAttr = geo.getAttribute("position");
    const colAttr = geo.getAttribute("color");
    let n = 0;
    for (const p of pts) {
      if (n >= posAttr.count) break;
      posAttr.setXYZ(n, p.v.x, p.v.y, p.v.z);
      colAttr.setXYZ(n, p.c[0], p.c[1], p.c[2]);
      n++;
    }
    geo.setDrawRange(0, n);
    posAttr.needsUpdate = true;
    colAttr.needsUpdate = true;
    if (etat.objetVisible) {
      etat.debugBoite.box.setFromObject(etat.objet);
      etat.debugBoite.visible = true;
    } else {
      etat.debugBoite.visible = false;
    }
  }

  // Crée/supprime les objets de debug dans la scène courante.
  function majDebugScene() {
    const THREE = etat.THREE;
    if (!etat.scene || !THREE) return;
    if (REGLAGE.debug && !etat.debugGroupe) {
      const groupe = new THREE.Group();
      const geo = new THREE.BufferGeometry();
      geo.setAttribute("position", new THREE.BufferAttribute(new Float32Array(24 * 3), 3));
      geo.setAttribute("color", new THREE.BufferAttribute(new Float32Array(24 * 3), 3));
      const points = new THREE.Points(geo, new THREE.PointsMaterial({
        size: 8, sizeAttenuation: false, vertexColors: true,
        depthTest: false, transparent: true,
      }));
      points.frustumCulled = false;
      groupe.add(points);
      const boite = new THREE.Box3Helper(new THREE.Box3(), 0xff00ff);
      boite.visible = false;
      groupe.add(boite);
      etat.scene.add(groupe);
      etat.debugGroupe = groupe;
      etat.debugPoints = points;
      etat.debugBoite = boite;
    } else if (!REGLAGE.debug && etat.debugGroupe) {
      etat.scene.remove(etat.debugGroupe);
      etat.debugGroupe.traverse((o) => {
        if (o.geometry) o.geometry.dispose();
        if (o.material) o.material.dispose();
      });
      etat.debugGroupe = null;
      etat.debugPoints = null;
      etat.debugBoite = null;
    }
  }

  // Objets3D.debug(true/false) : mode debug (réglage à l'œil des facteurs).
  // Désactivé par défaut.
  function debug(actif) {
    REGLAGE.debug = !!actif;
    majDebugScene();
    console.log("[OBJETS3D] mode debug " + (REGLAGE.debug ? "activ\u00e9" : "d\u00e9sactiv\u00e9"));
  }

  function boucle(landmarker) {
    if (!etat.actif) return;
    // Une seule boucle à la fois : on annule la planification précédente
    // (rVFC ou chien de garde) avant de retravailler.
    clearTimeout(etat.chienDeGarde);
    const video0 = etat.sourceVideo;
    if (video0 && video0.cancelVideoFrameCallback && etat.rafId) {
      try { video0.cancelVideoFrameCallback(etat.rafId); } catch (e) { /* ignore */ }
    }
    cancelAnimationFrame(etat.rafId);

    const video = etat.sourceVideo;
    const W = etat.largeur;
    const H = etat.hauteur;

    // Synchronisation bouton Caméra ↔ vraie caméra : le bouton de l'app coupe
    // la piste PUBLIÉE (celle du canvas) ; on répercute sur la caméra source
    // pour que la LED s'éteigne aussi.
    if (etat.pisteTraitee && etat.sourceTrack && etat.pisteTraitee.enabled !== etat.sourceTrack.enabled) {
      etat.sourceTrack.enabled = etat.pisteTraitee.enabled;
    }

    // Caméra coupée ou flux perdu → fond noir (comportement normal d'un
    // track désactivé côté WebRTC) : on masque le plan vidéo.
    const camOk = etat.sourceTrack.enabled && video.readyState >= 2;
    etat.plan.visible = camOk;
    etat.scene.background = camOk ? null : etat.fondNoir;

    // Détection : uniquement sur une NOUVELLE image vidéo.
    if (camOk && video.currentTime !== etat.lastVideoTime) {
      etat.lastVideoTime = video.currentTime;
      // detectForVideo trop lent (> ~25 ms) → détecter une image sur deux,
      // le filtre One-Euro prolonge la pose entre deux détections.
      if (etat.sauterDetection > 0) {
        etat.sauterDetection--;
      } else {
        const t0 = performance.now();
        try {
          const res = landmarker.detectForVideo(video, performance.now());
          if (res && res.faceLandmarks && res.faceLandmarks.length > 0) {
            etat.derniereFaceMs = performance.now();
            const lm = res.faceLandmarks[0];
            const entree = CATALOGUE[etat.nomObjet] || CATALOGUE.bonnet;
            const THREE = etat.THREE;
            const f = H / 2 / Math.tan((REGLAGE.fov * Math.PI) / 360);
            // Pose complète de la tête (position + rotation) ; repli 2D
            // (roll seul) si la matrice est absente ou aberrante.
            const tete = poseTete(THREE, res.facialTransformationMatrixes && res.facialTransformationMatrixes[0])
              || poseTete2D(THREE, lm, W, H, f);
            const cible = calculerCible3D(THREE, entree, etat.info, lm, W, H, tete, f);
            if (cible) {
              lisserCible(cible);
              if (cible.debug) etat.pointsDebug = cible.debug;
              if (!etat.objetVisible) {
                etat.objet.visible = true;
                etat.objetVisible = true;
              }
            }
          }
        } catch (e) {
          console.warn("[OBJETS3D] détection visage échouée", e);
        }
        // Détection trop lente → sauter la prochaine image.
        if (performance.now() - t0 > 25) etat.sauterDetection = 1;
      }
    }

    // Visage perdu depuis trop longtemps → on masque l'objet.
    if (etat.objetVisible && performance.now() - etat.derniereFaceMs > REGLAGE.delaiPerteMs) {
      etat.objet.visible = false;
      etat.objetVisible = false;
    }

    // Positionne l'objet (repère scène en cm ; la caméra perspective
    // projette dans l'image).
    if (etat.lissage && etat.objetVisible) {
      const L = etat.lissage;
      etat.objet.position.set(L.pos.x, L.pos.y, L.pos.z);
      etat.objet.rotation.set(L.pitch, L.yaw, L.roll, "YXZ");
      etat.objet.scale.set(
        Math.max(L.sx, 0.001),
        Math.max(L.sy, 0.001),
        Math.max(L.sz, 0.001),
      );
    }

    dessinerDebug();

    // Rendu unique : la vidéo (plan) + les objets, dans le canvas WebGL qui
    // alimente directement la piste publiée (captureStream).
    etat.renderer.render(etat.scene, etat.camera);

    // Image suivante : requestVideoFrameCallback si disponible (une passe
    // par image vidéo, pas de rendu inutile), sinon rAF. Un chien de garde
    // relance la boucle si la vidéo stalle (caméra coupée) pour que la
    // synchronisation du bouton Caméra continue de fonctionner.
    if (video.requestVideoFrameCallback) {
      etat.rafId = video.requestVideoFrameCallback(() => boucle(landmarker));
      etat.chienDeGarde = setTimeout(() => {
        if (etat.actif) boucle(landmarker);
      }, 250);
    } else {
      etat.rafId = requestAnimationFrame(() => boucle(landmarker));
    }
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
    clearTimeout(etat.chienDeGarde);
    etat.chienDeGarde = 0;
    const video = etat.sourceVideo;
    if (etat.rafId && video && video.cancelVideoFrameCallback) {
      try { video.cancelVideoFrameCallback(etat.rafId); } catch (e) { /* ignore */ }
    }
    cancelAnimationFrame(etat.rafId);
    etat.rafId = 0;
    if (etat.pisteTraitee) {
      try { etat.pisteTraitee.stop(); } catch (e) { /* ignore */ }
    }
    // Nettoyage complet du GPU : texture vidéo, plan, environnement PMREM,
    // contexte WebGL. Les modèles du cache (géométries/matériaux) restent en
    // mémoire VOLONTAIREMENT : ils sont réutilisés entre les appels (cache
    // borné au nombre d'objets du catalogue).
    if (etat.videoTexture) {
      try { etat.videoTexture.dispose(); } catch (e) { /* ignore */ }
    }
    if (etat.plan) {
      try { etat.plan.geometry.dispose(); } catch (e) { /* ignore */ }
      try { etat.plan.material.dispose(); } catch (e) { /* ignore */ }
    }
    if (etat.scene) {
      if (etat.scene.environment) {
        try { etat.scene.environment.dispose(); } catch (e) { /* ignore */ }
        etat.scene.environment = null;
      }
      etat.scene.background = null;
    }
    if (etat.renderer) {
      try { etat.renderer.dispose(); } catch (e) { /* ignore */ }
      try { etat.renderer.forceContextLoss(); } catch (e) { /* ignore */ }
    }
    if (etat.sourceVideo) {
      try { etat.sourceVideo.pause(); } catch (e) { /* ignore */ }
      etat.sourceVideo.srcObject = null;
    }
    etat.sourceTrack = null;
    etat.sourceVideo = null;
    etat.pisteTraitee = null;
    etat.videoTexture = null;
    etat.plan = null;
    etat.fondNoir = null;
    etat.scene = null;
    etat.renderer = null;
    etat.camera = null;
    etat.objet = null;
    etat.objetVisible = false;
    etat.nomObjet = null;
    etat.lissage = null;
    etat.filtres = null;
    etat.dernierT = 0;
    etat.pointsDebug = [];
    etat.debugGroupe = null;
    etat.debugPoints = null;
    etat.debugBoite = null;
    etat.info = null;
    etat.THREE = null;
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
    precharger(); // profite de l'ouverture de la feuille pour précharger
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
    debug,
    precharger,
  };
})();
