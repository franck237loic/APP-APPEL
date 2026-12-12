// ============================================================
// OBJETS 3D — accessoires .glb (Blender) POSÉS SUR LA TÊTE EN 3D
// ============================================================
//
// RÔLE DE CE FICHIER
// ------------------
// Pendant un appel vidéo, permet de choisir un objet 3D (chapeau, lunettes,
// moustache, barbe...) qui se pose SUR LA TÊTE en vraie 3D :
//   - la pose complète de la tête (position + rotation, centimètres) vient
//     de la matrice MediaPipe (outputFacialTransformationMatrixes) : un
//     groupe "tete" reçoit la matrice, les accessoires en sont ENFANTS →
//     tout suit le yaw et le pitch, et l'arrière des objets est caché par
//     la tête (occlusion) au lieu de flotter devant la vidéo ;
//   - les ancres sont calculées dans le repère CANONIQUE du visage à partir
//     de 3d/models/canonical_face_model.obj (modèle MediaPipe, Apache 2.0,
//     468 sommets ; sommet i = landmark i) : aucune valeur au hasard ;
//   - l'occlusion est faite par deux maillages invisibles enfants de la
//     tête : l'ellipsoïde du crâne et le visage canonique (colorWrite =
//     false, depthWrite = true) — l'intérieur des chapeaux, les branches
//     des lunettes et les extrémités de moustache passent derrière ;
//   - la vidéo caméra est affichée en fond du rendu three.js (VideoTexture
//     sur un plan plein cadre, couleurs fidèles) et c'est LE CANVAS WEBGL
//     qui devient la piste vidéo publiée (replaceTrack côté CallManager).
//
// PLACEMENT PAR TYPE (dans le repère de la tête, en cm)
// -----------------------------------------------------
// L'échelle de chaque objet vient de son `refNoeud` (le nœud du .glb qui
// entoure la tête), JAMAIS de la bounding box globale. Les réglages fins
// (facteur, enfoncement, inclinaison...) sont dans REGLAGE_OBJETS, à
// ajuster à l'œil avec Objets3D.debug(true). Certains .glb contiennent
// plusieurs objets mélangés : `garder` filtre les noms à conserver.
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
//   - js/vendor/face3d/vision_bundle.mjs + js/vendor/face3d/wasm/ (MediaPipe)
//   - face3d/face_landmarker.task et face3d/*.glb (préparés depuis Blender)
//   - 3d/models/canonical_face_model.obj (ancres + occlusion, ~46 Ko)

(function () {
  "use strict";

  // ------------------------------------------------------------
  // RÉGLAGES GÉNÉRAUX (à ajuster après test sur téléphone)
  // ------------------------------------------------------------
  // fov         : champ vertical de la caméra de rendu ; 63° = champ par
  //               défaut du module Face Geometry de MediaPipe.
  // minCutoff/beta/dCutoff : filtre One-Euro sur la position de la tête
  //               (et l'échelle) — stable à l'arrêt, réactif en mouvement.
  // profondeurDefaut : distance tête↔caméra (cm) en repli (sans matrice).
  // delaiPerteMs : si aucun visage vu depuis ce délai, on masque l'objet.
  // crane       : ellipsoïde d'occlusion du crâne. kx/ky/kz multiplient la
  //               demi-largeur des tempes du modèle canonique ; reculZ et
  //               monteY décalent le centre (fractions des rayons).
  const REGLAGE = {
    fov: 63,
    longueurMaxSortie: 640,
    fpsRendu: 24,
    fpsDetection: 15,
    minCutoff: 1.0,
    beta: 0.007,
    dCutoff: 1.0,
    profondeurDefaut: 50,
    delaiPerteMs: 800,
    crane: { kx: 1.10, ky: 1.12, kz: 0.90, reculZ: 0.0, monteY: 0.35 },
    debug: false, // Objets3D.debug(true) : crâne, visage, ancres, axes, FPS
  };

  // Réglages fins PAR OBJET (posés une fois, dans le repère de la tête).
  // Chapeaux :
  //   facteur     : diamètre du refNoeud = diamètre du crâne à la hauteur
  //                 du bandeau × facteur (1.0 = le bord épouse le crâne).
  //   enfoncement : 0 = le bas du bandeau au sommet du crâne, 1 = au centre ;
  //                 borné pour ne jamais descendre sous le haut du front.
  //   pitchDeg    : inclinaison vers l'arrière (degrés).
  // casque  : facteur sur l'écart des coques, pousseCm vers l'extérieur.
  // lunettes: zDevantCm = marge devant les yeux.
  // moustache/menton : facteur de largeur, zDevantCm devant la lèvre/bouche.
  const REGLAGE_OBJETS = {
    bonnet: { facteur: 1.0, enfoncement: 0.30, pitchDeg: 4 },
    beret: { facteur: 1.05, enfoncement: 0.15, pitchDeg: 12 },
    casquette: { facteur: 1.0, enfoncement: 0.25, pitchDeg: 4 },
    cowboy: { facteur: 1.0, enfoncement: 0.30, pitchDeg: 6 },
    chapeauMelon: { facteur: 1.0, enfoncement: 0.22, pitchDeg: 4 },
    chapeauMagicien: { facteur: 1.0, enfoncement: 0.22, pitchDeg: 4 },
    chapeauTerrain: { facteur: 1.0, enfoncement: 0.35, pitchDeg: 8 },
    casque: { facteur: 1.08, pousseCm: 1.0 },
    lunettes: { zDevantCm: 1.2 },
    moustache: { facteur: 1.3, zDevantCm: 0.5 },
    barbe: { margeBas: 0.08, zDevantCm: 0.0 },
  };

  // Filtre One-Euro (Casiez et al. 2012) sur une valeur scalaire.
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

  // Slerp adaptatif sur un quaternion : même logique que One-Euro, la
  // coupure augmente avec la vitesse angulaire (stable à l'arrêt, réactif
  // en rotation rapide).
  class SlerpAdaptatif {
    constructor(minCutoff, beta, dCutoff) {
      this.minCutoff = minCutoff;
      this.beta = beta;
      this.dCutoff = dCutoff;
      this.qPrec = null;
      this.vPrec = 0;
    }
    alpha(cutoff, dt) {
      const tau = 1 / (2 * Math.PI * cutoff);
      return 1 / (1 + tau / dt);
    }
    filtre(q, dt) {
      if (!this.qPrec) {
        this.qPrec = q.clone();
        return this.qPrec.clone();
      }
      const dq = q.clone().multiply(this.qPrec.clone().invert());
      const angle = 2 * Math.acos(Math.min(1, Math.abs(dq.w)));
      const v = angle / dt;
      const dv = (v - this.vPrec) / dt;
      this.vPrec += dv * this.alpha(this.dCutoff, dt);
      const cutoff = this.minCutoff + this.beta * Math.abs(this.vPrec);
      const a = this.alpha(cutoff, dt);
      this.qPrec.slerp(q, a);
      return this.qPrec.clone();
    }
    reinitialiser() {
      this.qPrec = null;
      this.vPrec = 0;
    }
  }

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
    derniereDetectionMs: 0,
    dernierRenduMs: 0,
    landmarker: null,
    lastVideoTime: -1,
    derniereFaceMs: 0,
    filtres: null,      // filtres de la pose { fx, fy, fz, fs, slerp }
    dernierT: 0,
    scene: null,
    renderer: null,
    camera: null,
    tete: null,         // groupe racine piloté par la matrice MediaPipe
    objet: null,        // accessoire (enfant de tete, posé une fois)
    videoTexture: null, // texture vidéo du fond
    plan: null,         // plan plein cadre qui affiche la vidéo
    fondNoir: null,     // couleur de fond quand la caméra est coupée
    objetVisible: false,
    mode3D: false,      // true = matrice MediaPipe, false = repli 2D
    largeur: 0,
    hauteur: 0,
    // debug
    pointsDebug: [],
    debugGroupe: null,
    debugFps: null,
    debugDernierFps: 0,
    compteurImages: 0,
  };

  // ------------------------------------------------------------
  // CATALOGUE DES OBJETS (un .glb = une entrée)
  // ------------------------------------------------------------
  // fichier  : dans www/face3d/
  // type     : catégorie d'ancrage calculée pour chaque accessoire Blender
  //            (voir placerObjet)
  // garder   : préfixes de noms de nœuds à CONSERVER (certains .glb
  //            contiennent plusieurs objets mélangés) ; null = tout garder.
  // refNoeud : préfixe du nœud qui ÉPOUSE LA TÊTE ; sa taille donne
  //            l'échelle. null = le modèle entier.
  // modeRef  : "z" (diamètre du nœud, nœuds symétriques), "x" (largeur),
  //            "ecart" (distance entre les centres des 2 nœuds trouvés :
  //            verres des lunettes, coques du casque), "barbe" (modèle
  //            entier, échelle non uniforme).
  // Les réglages fins (facteur, enfoncement, pitchDeg...) sont dans
  // REGLAGE_OBJETS.
  const FACE3D = [
    { id: "barbe", name: "Barbe" },
    { id: "barbe_noel", name: "Barbe blanche" },
    { id: "beret", name: "Béret" },
    { id: "bonnet", name: "Bonnet de Noël" },
    { id: "boucles_oreilles", name: "Boucles d’oreilles" },
    { id: "cache_nez_bandana_ninja", name: "Cache-nez bandana ninja" },
    { id: "cache_nez_chirurgical", name: "Cache-nez chirurgical" },
    { id: "cache_nez_fete_or", name: "Cache-nez fête or" },
    { id: "casque", name: "Casque" },
    { id: "casque_audio", name: "Casque audio" },
    { id: "casquette", name: "Casquette" },
    { id: "casquette_ngoku", name: "Casquette Goku" },
    { id: "chaine_1_cubaine", name: "Chaîne cubaine" },
    { id: "chaine_2_boule", name: "Chaîne boule" },
    { id: "chaine_3_corde", name: "Chaîne corde" },
    { id: "chaine_4_figaro", name: "Chaîne Figaro" },
    { id: "chaine_5_serpent", name: "Chaîne serpent" },
    { id: "chapeauTerrain", name: "Chapeau terrain", fichier: "chapeau terrain.glb" },
    { id: "chapeauMagicien", name: "Chapeau magicien" },
    { id: "chapeauMelon", name: "Chapeau melon" },
    { id: "chapeau_fedora", name: "Chapeau fedora" },
    { id: "cheveux_afro_court", name: "Cheveux afro courts" },
    { id: "cheveux_afro_volume", name: "Cheveux afro volumineux" },
    { id: "cheveux_court_classique", name: "Cheveux courts classiques" },
    { id: "cheveux_crete_punk", name: "Crête punk" },
    { id: "cheveux_degrade_haut", name: "Dégradé haut" },
    { id: "cheveux_dreadlocks", name: "Dreadlocks" },
    { id: "cheveux_fleur", name: "Cheveux bouclés et fleur" },
    { id: "cheveux_long_lisse", name: "Cheveux longs lisses" },
    { id: "cheveux_mi_long_ondule", name: "Cheveux mi-longs ondulés" },
    { id: "clown", name: "Nez de clown" },
    { id: "coeur", name: "Lunettes cœur" },
    { id: "couronne", name: "Couronne" },
    { id: "cowboy", name: "Chapeau cowboy" },
    { id: "cowboy_copy", name: "Chapeau cowboy (copie)", fichier: "cowboy copy.glb" },
    { id: "fleur_visage", name: "Fleur près de l’œil" },
    { id: "glasses", name: "Lunettes 3D" },
    { id: "grillz_dorees", name: "Grillz dorées" },
    { id: "lunettes", name: "Lunettes" },
    { id: "lunettes_rectangle_pro", name: "Lunettes rectangulaires" },
    { id: "lunettes_rondes", name: "Lunettes rondes" },
    { id: "lunettes_soleil_pro", name: "Lunettes de soleil pro" },
    { id: "lunettes_tout_noir", name: "Lunettes tout noir" },
    { id: "lunettes_vue_pro", name: "Lunettes de vue pro" },
    { id: "masque", name: "Masque" },
    { id: "masque_chat", name: "Masque chat" },
    { id: "masque_crane", name: "Masque crâne" },
    { id: "masque_renard", name: "Masque renard" },
    { id: "motifs_pandas", name: "Motifs panda" },
    { id: "moustache", name: "Moustache" },
    { id: "oreilles_casque_audio", name: "Casque audio" },
    { id: "oreilles_chat", name: "Oreilles de chat" },
    { id: "oreilles_chien", name: "Oreilles de chien" },
    { id: "oreilles_cornes_diable", name: "Cornes de diable" },
    { id: "oreilles_elfe", name: "Oreilles d’elfe" },
    { id: "oreilles_lapin", name: "Oreilles de lapin" },
    { id: "oreilles_ours", name: "Oreilles d’ours" },
    { id: "texte_lumineux", name: "Texte lumineux" },
  ];

  function typeObjet3D(id) {
    if (/^(lunettes|glasses|coeur|fleur_visage)/.test(id)) return "yeux";
    if (/^(moustache|clown)/.test(id)) return "nez";
    if (/^grillz/.test(id)) return "bouche";
    if (id === "barbe") return "menton";
    if (/^barbe_/.test(id)) return "barbeGenerique";
    if (/^chaine_/.test(id)) return "cou";
    if (/^(boucles_oreilles|oreilles_)/.test(id)) return "oreilles";
    if (/^cheveux_/.test(id)) return "cheveux";
    if (/^casque_/.test(id)) return "casque";
    if (/^(cache_nez|masque|motifs_|texte_)/.test(id)) return "visage";
    return "chapeau";
  }

  const CATALOGUE = FACE3D.reduce((catalogue, model) => {
    const type = typeObjet3D(model.id);
    catalogue[model.id] = {
      fichier: model.fichier || model.id + ".glb",
      label: model.name,
      icone: "fa-solid fa-hat-wizard",
      type,
      garder: null,
      refNoeud: null,
      modeRef: type === "yeux" ? "ecart" : "x",
    };
    return catalogue;
  }, {});

  Object.assign(CATALOGUE, {
    bonnet: { fichier: "bonnet.glb", label: "Bonnet de No\u00ebl", icone: "fa-solid fa-snowflake", type: "chapeau", garder: null, refNoeud: "BordureFourrure", modeRef: "z" },
    beret: { fichier: "beret.glb", label: "B\u00e9ret", icone: "fa-solid fa-graduation-cap", type: "chapeau", garder: ["Beret"], refNoeud: "Beret_Bandeau", modeRef: "z" },
    casquette: { fichier: "casquette.glb", label: "Casquette", icone: "fa-solid fa-baseball", type: "chapeau", garder: ["Bouton", "Calotte", "Visiere"], refNoeud: "Calotte", modeRef: "z" },
    casque: { fichier: "casque.glb", label: "Casque audio", icone: "fa-solid fa-headphones", type: "casque", garder: ["Casque"], refNoeud: "Casque_Audio_Coque", modeRef: "ecart" },
    cowboy: { fichier: "cowboy.glb", label: "Chapeau de cowboy", icone: "fa-solid fa-hat-cowboy", type: "chapeau", garder: ["ChapeauCowboy", "RubanChapeau"], refNoeud: "RubanChapeau", modeRef: "z" },
    chapeauMelon: { fichier: "chapeauMelon.glb", label: "Chapeau melon", icone: "fa-solid fa-user-tie", type: "chapeau", garder: ["Chapeau_Melon"], refNoeud: "Chapeau_Melon_Ruban", modeRef: "z" },
    chapeauMagicien: { fichier: "chapeauMagicien.glb", label: "Chapeau de magicien", icone: "fa-solid fa-hat-wizard", type: "chapeau", garder: ["ChapeauMagicien", "RubanChapeau"], refNoeud: "RubanChapeau", modeRef: "z" },
    chapeauTerrain: { fichier: "chapeau terrain.glb", label: "Chapeau terrain", icone: "fa-solid fa-umbrella-beach", type: "chapeau", garder: ["ChapeauTerrain", "RubanChapeau"], refNoeud: "RubanChapeau", modeRef: "z" },
    lunettes: { fichier: "lunettes.glb", label: "Lunettes", icone: "fa-solid fa-glasses", type: "yeux", garder: null, refNoeud: "Lunettes_Verre", modeRef: "ecart" },
    moustache: { fichier: "moustache.glb", label: "Moustache", icone: "fa-solid fa-smile", type: "nez", garder: null, refNoeud: null, modeRef: "x" },
    barbe: { fichier: "barbe.glb", label: "Barbe", icone: "fa-solid fa-user", type: "menton", garder: null, refNoeud: null, modeRef: "barbe" },
  });

  // ------------------------------------------------------------
  // Chargement des modules (three + GLTFLoader, MediaPipe) et des .glb
  // ------------------------------------------------------------
  let chargementLib = null;
  function chargerLib() {
    if (!chargementLib) {
      // import() dans un script classique : chemin relatif au SCRIPT (js/),
      // pas à la page. L'importmap de index.html résout "three" localement.
      chargementLib = import("./objets3d-lib.mjs");
      chargementLib.catch(() => { chargementLib = null; });
    }
    return chargementLib;
  }

  let chargementVision = null;
  function chargerVision() {
    if (!chargementVision) {
      chargementVision = import("./vendor/face3d/vision_bundle.mjs");
      chargementVision.catch(() => { chargementVision = null; });
    }
    return chargementVision;
  }

  async function chargerLandmarker() {
    if (etat.landmarker) return etat.landmarker;
    const vision = await chargerVision();
    const fileset = await vision.FilesetResolver.forVisionTasks("js/vendor/face3d/wasm");
    const delegatePrefer = window.cordova && /Android/i.test(navigator.userAgent) ? "CPU" : "GPU";
    const options = {
      baseOptions: { modelAssetPath: "face3d/face_landmarker.task", delegate: delegatePrefer },
      runningMode: "VIDEO",
      numFaces: 1,
      // Pose complète de la tête (position + rotation) : indispensable,
      // c'est ELLE qui pose le groupe "tete" (et donc les accessoires).
      outputFacialTransformationMatrixes: true,
    };
    try {
      etat.landmarker = await vision.FaceLandmarker.createFromOptions(fileset, options);
    } catch (e) {
      const delegateRepli = delegatePrefer === "GPU" ? "CPU" : "GPU";
      console.warn("[OBJETS3D] delegate " + delegatePrefer + " indisponible, repli " + delegateRepli, e);
      options.baseOptions.delegate = delegateRepli;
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
  // Les occludeurs Blender sont retirés : l'application en crée déjà un
  // unique, invisible, qui sert aussi de référence de profondeur.
  function filtrerNoeuds(racine, prefixes) {
    const retirerOccludeursIntegres = (o) => {
      for (let i = o.children.length - 1; i >= 0; i--) {
        const enfant = o.children[i];
        if (/^Occluder_/i.test(enfant.name || "")) o.remove(enfant);
        else retirerOccludeursIntegres(enfant);
      }
    };
    retirerOccludeursIntegres(racine);
    if (!prefixes || !prefixes.length) return racine;
    const correspond = (o) => prefixes.some((p) => (o.name || "").startsWith(p));
    const contientCorrespondance = (o) =>
      correspond(o) || (o.children || []).some(contientCorrespondance);
    if (!contientCorrespondance(racine)) return racine;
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
  // pas normalisé : c'est ce nœud qui donne l'échelle au placement).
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

  // Corrige les matériaux problématiques :
  //  - KHR_materials_transmission + alphaMode BLEND (verres de lunettes.glb,
  //    opacité 0.25) rend noir/opaque sur un fond sans réflexions → simple
  //    transparence alpha à la place de la transmission ;
  //  - envMapIntensity modéré : l'environnement RoomEnvironment éclaire les
  //    métaux sans brûler les couleurs.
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
        if ("envMapIntensity" in m) m.envMapIntensity = 0.5;
      }
    });
  }

  // Prépare un modèle chargé : corrige les matériaux. Le modèle garde son
  // échelle d'origine (l'échelle d'affichage vient du nœud de référence,
  // voir placerObjet).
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
    const chemin = "face3d/" + encodeURIComponent(entree.fichier);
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
  // MODÈLE CANONIQUE DU VISAGE (ancres + occlusion)
  // ------------------------------------------------------------
  // www/3d/models/canonical_face_model.obj : le modèle canonique MediaPipe
  // (Apache 2.0), 468 sommets en CENTIMÈTRES, y vers le haut, le visage
  // regarde +z. Sommet d'indice i (0-based) = landmark i. C'est DANS ce
  // repère que vivent les accessoires (enfants du groupe "tete").
  //
  // Mesures extraites du fichier (cf. scripts/mesure-glb.js pour les .glb) :
  //   tempes 234/454 : (±7.66, 0.67, -2.44)  front 10 : (0, 8.26, 4.48)
  //   menton 152 : (0, -9.40, 4.26)          nez 1 : (0, -1.13, 7.48)
  //   lèvre sup. 0 : (0, -3.41, 5.98)        bouche 13/14 : y ≈ -4.27
  //   coins bouche 61/291 : (±2.46, -4.34, 4.28) → largeur 4.91
  //   yeux 33/133 et 362/263 : centres (±3.16, 2.63, 3.47) → écart 6.30
  //   mâchoire 172/397 : (±5.94, -6.22, -0.63) → largeur 11.88

  let chargementCanon = null;

  // Parseur .obj minimal : sommets "v" + faces "f" (triangulées en éventail).
  function parserObj(texte, THREE) {
    const sommets = [];
    const indices = [];
    for (const ligne of texte.split("\n")) {
      if (ligne.startsWith("v ")) {
        const p = ligne.trim().split(/\s+/);
        sommets.push(new THREE.Vector3(+p[1], +p[2], +p[3]));
      } else if (ligne.startsWith("f ")) {
        const parts = ligne.trim().split(/\s+/).slice(1)
          .map((t) => parseInt(t.split("/")[0], 10));
        for (let i = 1; i + 1 < parts.length; i++) {
          indices.push(parts[0] - 1, parts[i] - 1, parts[i + 1] - 1);
        }
      }
    }
    return { sommets, indices };
  }

  function chargerCanon(THREE) {
    if (chargementCanon) return chargementCanon;
    chargementCanon = fetch("3d/models/canonical_face_model.obj")
      .then((r) => { if (!r.ok) throw new Error("HTTP " + r.status); return r.text(); })
      .then((texte) => {
        const { sommets, indices } = parserObj(texte, THREE);
        if (sommets.length < 468) throw new Error("canonical_face_model.obj incomplet");
        const P = (i) => sommets[i]; // sommet i = landmark i
        const milieu = (a, b) => a.clone().add(b).multiplyScalar(0.5);

        // Géométrie du visage (occlusion + debug) : tous les triangles du
        // fichier (les 468 sommets forment le maillage facial canonique).
        const geo = new THREE.BufferGeometry();
        const positions = new Float32Array(sommets.length * 3);
        sommets.forEach((v, i) => positions.set([v.x, v.y, v.z], i * 3));
        geo.setAttribute("position", new THREE.BufferAttribute(positions, 3));
        geo.setIndex(indices);

        const CANON = { sommets, geo };
        CANON.front = P(10);
        CANON.menton = P(152);
        CANON.tempG = P(234);
        CANON.tempD = P(454);
        CANON.nez = P(1);
        CANON.levre = P(0);
        CANON.bouche = milieu(P(13), P(14));
        CANON.coinG = P(61);
        CANON.coinD = P(291);
        CANON.oeilG = milieu(P(33), P(133));
        CANON.oeilD = milieu(P(362), P(263));
        CANON.machG = P(172);
        CANON.machD = P(397);
        CANON.hauteurVisage = CANON.front.distanceTo(CANON.menton);

        // Ellipsoïde du CRÂNE : centré sur le milieu des tempes, élargi,
        // monté vers le sommet ; reculZ recule le centre (fraction de rz).
        const K = REGLAGE.crane;
        const demiLargeur = CANON.tempG.distanceTo(CANON.tempD) / 2;
        const rx = demiLargeur * K.kx;
        const ry = demiLargeur * K.ky;
        const rz = demiLargeur * K.kz;
        const centre = milieu(CANON.tempG, CANON.tempD)
          .add(new THREE.Vector3(0, ry * K.monteY, -rz * K.reculZ));
        CANON.crane = { centre, rx, ry, rz };
        return CANON;
      });
    chargementCanon.catch(() => { chargementCanon = null; });
    return chargementCanon;
  }

  // ------------------------------------------------------------
  // Préchargement (idle) : bibliothèques, landmarker et modèle canonique.
  // Les GLB restent chargés à la demande pour limiter mémoire et démarrage.
  // Le repli delegate GPU → CPU est conservé (voir chargerLandmarker).
  // ------------------------------------------------------------
  let prechargementLance = false;
  function precharger() {
    if (prechargementLance) return;
    prechargementLance = true;
    const lancer = () => {
      Promise.all([chargerLandmarker(), chargerLib()])
        .then(([, lib]) => chargerCanon(lib.THREE))
        .catch((e) => {
          prechargementLance = false;
          console.warn("[OBJETS3D] préchargement échoué", e);
        });
    };
    if (typeof requestIdleCallback === "function") {
      requestIdleCallback(lancer, { timeout: 3000 });
    } else {
      setTimeout(lancer, 1500);
    }
  }

  // ------------------------------------------------------------
  // Préparation du pipeline : vidéo cachée, scène, groupe tête, occlusion
  // ------------------------------------------------------------
  async function demarrerPipeline(sourceTrack, nomObjet) {
    const [lib, landmarker, CANON] = await Promise.all([
      chargerLib(), chargerLandmarker(), chargerCanon((await chargerLib()).THREE),
    ]);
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

    // Résolution de traitement plafonnée pour éviter de saturer le GPU
    // pendant l'appel ; la vidéo source reste inchangée.
    let W = video.videoWidth || 640;
    let H = video.videoHeight || 480;
    if (W > REGLAGE.longueurMaxSortie || H > REGLAGE.longueurMaxSortie) {
      const k = REGLAGE.longueurMaxSortie / Math.max(W, H);
      W = Math.round(W * k);
      H = Math.round(H * k);
    }

    // Scène en CENTIMÈTRES : caméra perspective à l'origine regardant vers
    // -z (x droite, y haut) — le même repère que la matrice MediaPipe, dont
    // l'unité est le centimètre. fov 63° = champ du module Face Geometry.
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(REGLAGE.fov, W / H, 1, 10000);
    const renderer = new THREE.WebGLRenderer({ alpha: true, antialias: true });
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    // Tone mapping filmique : adoucit les hautes lumières de l'environnement
    // sans dénaturer les couleurs des matériaux.
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 0.9;
    renderer.setSize(W, H, false);
    renderer.domElement.style.display = "none";

    // Lumières : hémisphérique (ambiance douce) + directionnelle, et
    // environnement PBR pour les métaux (Casque_Metal...) — fichier local
    // vendor/utils/RoomEnvironment.js (pas de CDN).
    scene.add(new THREE.HemisphereLight(0xffffff, 0x8d8d8d, 0.5));
    const dir = new THREE.DirectionalLight(0xffffff, 1.0);
    dir.position.set(0.2, 1, 0.8);
    scene.add(dir);
    const pmrem = new THREE.PMREMGenerator(renderer);
    const salle = new RoomEnvironment();
    scene.environment = pmrem.fromScene(salle, 0.04).texture;
    salle.dispose();
    pmrem.dispose();

    // Groupe TÊTE : matrixAutoUpdate = false, sa matrice vient de MediaPipe
    // (filtrée). Les occlusions et l'accessoire sont ses ENFANTS : tout est
    // exprimé dans le repère de la tête et suit yaw/pitch/roll.
    const tete = new THREE.Group();
    tete.matrixAutoUpdate = false;
    scene.add(tete);

    // --- Occlusion par la tête (obligatoire) --------------------------
    // Deux maillages invisibles : ils n'écrivent aucune couleur mais
    // écrivent le PROFONDEUR, rendus AVANT l'accessoire (renderOrder < 0).
    // L'accessoire, rendu après avec test de profondeur normal, est donc
    // caché partout où la tête est devant lui : intérieur des chapeaux,
    // arrière du bord, branches de lunettes derrière les joues, coques du
    // casque derrière les oreilles, extrémités de moustache sur les joues.
    const matOcclusion = new THREE.MeshBasicMaterial({
      colorWrite: false,
      depthWrite: true,
      side: THREE.DoubleSide,
    });
    const crane = new THREE.Mesh(new THREE.SphereGeometry(1, 32, 24), matOcclusion);
    crane.scale.set(CANON.crane.rx, CANON.crane.ry, CANON.crane.rz);
    crane.position.copy(CANON.crane.centre);
    crane.renderOrder = -1;
    tete.add(crane);
    const visage = new THREE.Mesh(CANON.geo, matOcclusion);
    visage.renderOrder = -1;
    tete.add(visage);

    // --- Accessoire : posé UNE FOIS dans le repère de la tête ---------
    const chargement = await chargerModele(THREE, GLTFLoader, nomObjet);
    const objet = chargement.modele.clone();
    placerObjet(THREE, objet, CATALOGUE[nomObjet], chargement.info, CANON);
    objet.visible = false;
    tete.add(objet);

    // Vidéo en fond : texture vidéo sur un plan plein cadre (une seule
    // scène, un seul canvas). toneMapped: false → couleurs de la vidéo
    // fidèles (le tone mapping ACES ne s'applique qu'aux objets 3D).
    const videoTexture = new THREE.VideoTexture(video);
    videoTexture.colorSpace = THREE.SRGBColorSpace;
    const distFond = 100; // distance du plan (cm), arbitraire < far
    const hFond = 2 * distFond * Math.tan((REGLAGE.fov * Math.PI) / 360);
    const plan = new THREE.Mesh(
      new THREE.PlaneGeometry(hFond * (W / H), hFond),
      new THREE.MeshBasicMaterial({ map: videoTexture, toneMapped: false }),
    );
    plan.position.set(0, 0, -distFond);
    plan.renderOrder = -2;
    scene.add(plan);

    // La piste publiée EST le rendu WebGL (vidéo + objets en une passe).
    const flux = renderer.domElement.captureStream(REGLAGE.fpsRendu);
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
      tete: tete,
      objet: objet,
      canon: CANON,
      craneMesh: crane,
      matOcclusion: matOcclusion,
      THREE: THREE,
      videoTexture: videoTexture,
      plan: plan,
      fondNoir: new THREE.Color(0x000000),
      objetVisible: false,
      mode3D: false,
      lastVideoTime: -1,
      derniereFaceMs: 0,
      filtres: null,
      dernierT: 0,
      derniereDetectionMs: 0,
      dernierRenduMs: 0,
      chienDeGarde: 0,
      pointsDebug: [],
      debugGroupe: null,
      debugFps: null,
      debugDernierFps: 0,
      compteurImages: 0,
      largeur: W,
      hauteur: H,
    });
    majDebugScene();

    boucle(landmarker);
    return pisteTraitee;
  }

  // ============================================================
  // PLACEMENT PAR TYPE (dans le repère de la tête, en cm)
  // ============================================================
  // Posé UNE FOIS au démarrage du pipeline : les ancres viennent du modèle
  // canonique (constantes dans le repère tête), la pose de la tête change à
  // chaque image mais pas la position de l'accessoire DANS la tête.
  function placerObjet(THREE, objet, entree, info, CANON) {
    const R = REGLAGE_OBJETS[nomDepuisEntree(entree)] || {};
    const C = CANON.crane.centre;
    const pos = new THREE.Vector3();
    const rot = new THREE.Euler();
    const echelle = new THREE.Vector3(1, 1, 1);

    switch (entree.type) {
      case "chapeau": {
        // Le bas du nœud de référence (le bandeau) est posé sur la surface
        // du crâne à (sommet − enfoncement), centré sur l'axe du crâne.
        // Le diamètre du crâne À CETTE HAUTEUR donne l'échelle ; on borne
        // la hauteur pour que le front (landmark 10) reste visible.
        const K = R;
        const e = K.enfoncement != null ? K.enfoncement : 0.25;
        let y = C.y + CANON.crane.ry * (1 - e);
        const yMin = CANON.front.y + 0.03 * CANON.hauteurVisage;
        y = Math.max(y, yMin);
        // Largeur du crâne à la hauteur y (coupe de l'ellipsoïde).
        const ny = Math.min(1, Math.abs((y - C.y) / CANON.crane.ry));
        const diametre = 2 * CANON.crane.rx * Math.sqrt(Math.max(1 - ny * ny, 0.05));
        const k = (diametre * (K.facteur != null ? K.facteur : 1.0)) / (info.tailleRef.z || 1);
        echelle.setScalar(k);
        pos.set(
          C.x - info.centreRef.x * k,
          y - info.basRef * k,
          C.z - info.centreRef.z * k,
        );
        // Inclinaison vers l'arrière : rotation autour de x, négative = le
        // sommet part vers -z (l'arrière de la tête).
        rot.x = -(K.pitchDeg != null ? K.pitchDeg : 4) * Math.PI / 180;
        break;
      }
      case "casque": {
        // Les centres des coques (écart info.ecart en unités modèle) tombent
        // sur les oreilles (234/454), poussées vers l'extérieur de pousseCm ;
        // l'arceau passe au-dessus du crâne (l'ellipsoïde le caste s'il
        // traversait).
        const pousse = R.pousseCm != null ? R.pousseCm : 1.0;
        const oreilleG = CANON.tempG.clone().add(new THREE.Vector3(-pousse, 0, 0));
        const oreilleD = CANON.tempD.clone().add(new THREE.Vector3(pousse, 0, 0));
        const largeurRef = info.ecart || info.tailleRef.x || 1;
        const k = (oreilleG.distanceTo(oreilleD) * (R.facteur != null ? R.facteur : 1.0)) / largeurRef;
        echelle.setScalar(k);
        const mid = oreilleG.clone().add(oreilleD).multiplyScalar(0.5);
        pos.copy(mid).sub(info.centreRef.clone().multiplyScalar(k));
        break;
      }
      case "yeux": {
        // Les centres des deux verres (info.centreRef, écart info.ecart)
        // coïncident avec les centres des yeux (33/133 et 362/263), posées
        // zDevantCm devant les yeux ; les branches partent vers les tempes
        // et passent derrière les joues (occlusion).
        const mid = CANON.oeilG.clone().add(CANON.oeilD).multiplyScalar(0.5);
        const largeurRef = info.ecart || info.tailleRef.x || 1;
        const k = (CANON.oeilG.distanceTo(CANON.oeilD) * (R.facteur != null ? R.facteur : 1.0)) / largeurRef;
        echelle.setScalar(k);
        pos.set(
          mid.x - info.centreRef.x * k,
          mid.y - info.centreRef.y * k,
          mid.z + (R.zDevantCm != null ? R.zDevantCm : 1.2) - info.centreRef.z * k,
        );
        break;
      }
      case "nez": {
        // Moustache : ligne centrale ENTRE le bout du nez (1) et la lèvre
        // supérieure (0), largeur = facteur × largeur de bouche (61/291),
        // légèrement devant la lèvre ; le maillage facial cache les
        // extrémités sur les joues.
        const y = (CANON.nez.y + CANON.levre.y) / 2;
        const k = (CANON.coinG.distanceTo(CANON.coinD) * (R.facteur != null ? R.facteur : 1.3)) / (info.tailleRef.x || 1);
        echelle.setScalar(k);
        pos.set(
          -info.centreRef.x * k,
          y - info.centreRef.y * k,
          CANON.levre.z + (R.zDevantCm != null ? R.zDevantCm : 0.5) - info.centreRef.z * k,
        );
        break;
      }
      case "menton": {
        // Barbe : échelle NON uniforme. Largeur = mâchoire (172/397) ;
        // hauteur telle que le trou de bouche du modèle (y = -0.22, bas du
        // modèle à y = -1.38) tombe sur le centre de la bouche (13/14) et
        // que le bas arrive à margeBas × hauteur du visage SOUS le menton
        // (152) — la bouche reste libre.
        const kx = (CANON.machG.distanceTo(CANON.machD) * (R.facteur != null ? R.facteur : 1.0)) / (info.tailleRef.x || 1);
        const TROU_BOUCHE_Y = -0.22; // mesures barbe.glb (unités modèle)
        const TROU_VERS_BAS = 1.16;  // trou de bouche → bas du modèle
        const marge = (R.margeBas != null ? R.margeBas : 0.08) * CANON.hauteurVisage;
        const ky = (CANON.bouche.y - (CANON.menton.y - marge)) / TROU_VERS_BAS;
        echelle.set(kx, ky, kx);
        pos.set(
          -info.centreRef.x * kx,
          CANON.bouche.y - TROU_BOUCHE_Y * ky,
          CANON.bouche.z + (R.zDevantCm != null ? R.zDevantCm : 0) - info.centreRef.z * kx,
        );
        break;
      }
      case "cheveux": {
        const diametre = 2 * CANON.crane.rx;
        const k = (diametre * (R.facteur != null ? R.facteur : 1.0)) / (info.tailleRef.x || 1);
        echelle.setScalar(k);
        const y = C.y + CANON.crane.ry * 0.82;
        pos.set(
          C.x - info.centreRef.x * k,
          y - info.basRef * k,
          C.z - info.centreRef.z * k,
        );
        break;
      }
      case "oreilles": {
        const mid = CANON.tempG.clone().add(CANON.tempD).multiplyScalar(0.5);
        const k = (CANON.tempG.distanceTo(CANON.tempD) * (R.facteur != null ? R.facteur : 1.0)) / (info.tailleRef.x || 1);
        echelle.setScalar(k);
        pos.set(
          mid.x - info.centreRef.x * k,
          CANON.oeilG.y - info.centreRef.y * k,
          mid.z + 1 - info.centreRef.z * k,
        );
        break;
      }
      case "visage": {
        const largeurVisage = CANON.machG.distanceTo(CANON.machD);
        const k = (largeurVisage * (R.facteur != null ? R.facteur : 1.0)) / (info.tailleRef.x || 1);
        const y = (CANON.front.y + CANON.menton.y) / 2;
        echelle.setScalar(k);
        pos.set(
          -info.centreRef.x * k,
          y - info.centreRef.y * k,
          CANON.nez.z + 0.8 - info.centreRef.z * k,
        );
        break;
      }
      case "cou": {
        const largeurTete = CANON.tempG.distanceTo(CANON.tempD);
        const k = (largeurTete * (R.facteur != null ? R.facteur : 1.0)) / (info.tailleRef.x || 1);
        echelle.setScalar(k);
        pos.set(
          -info.centreRef.x * k,
          CANON.menton.y - 2.5 - info.centreRef.y * k,
          CANON.menton.z - 1 - info.centreRef.z * k,
        );
        break;
      }
      case "barbeGenerique": {
        const largeurMachoire = CANON.machG.distanceTo(CANON.machD);
        const k = (largeurMachoire * (R.facteur != null ? R.facteur : 1.0)) / (info.tailleRef.x || 1);
        const y = (CANON.bouche.y + CANON.menton.y) / 2;
        echelle.setScalar(k);
        pos.set(
          -info.centreRef.x * k,
          y - info.centreRef.y * k,
          CANON.menton.z + 1 - info.centreRef.z * k,
        );
        break;
      }
      case "bouche": {
        const largeurBouche = CANON.coinG.distanceTo(CANON.coinD);
        const k = (largeurBouche * (R.facteur != null ? R.facteur : 1.0)) / (info.tailleRef.x || 1);
        echelle.setScalar(k);
        pos.set(
          -info.centreRef.x * k,
          CANON.bouche.y - info.centreRef.y * k,
          CANON.levre.z + 1 - info.centreRef.z * k,
        );
        break;
      }
      default:
        throw new Error("Type d'objet inconnu : " + entree.type);
    }

    objet.position.copy(pos);
    objet.rotation.copy(rot);
    objet.scale.copy(echelle);
  }

  // Retrouve le nom de catalogue d'une entrée (pour REGLAGE_OBJETS).
  function nomDepuisEntree(entree) {
    for (const [nom, e] of Object.entries(CATALOGUE)) {
      if (e === entree) return nom;
    }
    return null;
  }

  // ============================================================
  // POSE DE LA TÊTE (chaque image) ET FILTRAGE
  // ============================================================
  // La matrice MediaPipe (4x4, centimètres, caméra à l'origine regardant
  // -z) est décomposée en position / quaternion / échelle, filtrée
  // (One-Euro sur la position et l'échelle, slerp adaptatif sur la
  // rotation) puis recomposée dans la matrice du groupe "tete". En repli
  // (matrice absente ou aberrante) : distance fixe + roll seul.
  function appliquerPose(matrice, lm, W, H) {
    const THREE = etat.THREE;
    let p = null, q = null, s = null;
    if (matrice && matrice.data && matrice.data.length === 16) {
      const m = new THREE.Matrix4().fromArray(matrice.data);
      p = new THREE.Vector3();
      q = new THREE.Quaternion();
      s = new THREE.Vector3();
      m.decompose(p, q, s);
      const d = -p.z; // la caméra est à l'origine et regarde vers -z
      if (!(d > 2 && d < 300) || !(s.x > 0.2 && s.x < 5)) { p = null; }
    }
    if (!p) {
      // Repli 2D : distance fixe, roll seul (via les coins des yeux 33/263).
      // L'image n'est pas miroir (vidéo publiée) : angle mesuré dans le
      // repère image (y vers le bas) puis converti en repère scène (y haut).
      const d = REGLAGE.profondeurDefaut;
      const oG = lm[33], oD = lm[263];
      const roll = -Math.atan2((oD.y - oG.y) * H, (oD.x - oG.x) * W);
      p = new THREE.Vector3(0, 0, -d);
      q = new THREE.Quaternion().setFromEuler(new THREE.Euler(0, 0, roll));
      s = new THREE.Vector3(1, 1, 1);
      etat.mode3D = false;
    } else {
      etat.mode3D = true;
    }

    // Filtrage de la pose.
    const t = performance.now();
    const dt = Math.max((t - etat.dernierT) / 1000, 1 / 120);
    etat.dernierT = t;
    if (!etat.filtres) {
      etat.filtres = {
        fx: new FiltreOneEuro(REGLAGE.minCutoff, REGLAGE.beta, REGLAGE.dCutoff),
        fy: new FiltreOneEuro(REGLAGE.minCutoff, REGLAGE.beta, REGLAGE.dCutoff),
        fz: new FiltreOneEuro(REGLAGE.minCutoff, REGLAGE.beta, REGLAGE.dCutoff),
        fs: new FiltreOneEuro(REGLAGE.minCutoff, REGLAGE.beta, REGLAGE.dCutoff),
        slerp: new SlerpAdaptatif(REGLAGE.minCutoff, REGLAGE.beta * 60, REGLAGE.dCutoff),
      };
    }
    const F = etat.filtres;
    const posF = new THREE.Vector3(
      F.fx.filtre(p.x, dt),
      F.fy.filtre(p.y, dt),
      F.fz.filtre(p.z, dt),
    );
    const sc = F.fs.filtre((s.x + s.y + s.z) / 3, dt);
    const qF = F.slerp.filtre(q, dt);
    etat.tete.matrix.compose(
      posF,
      qF,
      new THREE.Vector3(Math.max(sc, 0.05), Math.max(sc, 0.05), Math.max(sc, 0.05)),
    );
    etat.tete.matrixWorldNeedsUpdate = true;
  }

  // ------------------------------------------------------------
  // Mode debug : crâne (fil de fer vert), visage canonique (cyan), ancres
  // (rouge), axes de la tête + FPS. Tout est enfant de "tete" → visible
  // aussi par l'interlocuteur, pratique pour valider ce qui est publié.
  // ------------------------------------------------------------
  function majDebugScene() {
    const THREE = etat.THREE;
    if (!etat.scene || !THREE || !etat.canon) return;
    if (etat.debugGroupe) {
      etat.tete.remove(etat.debugGroupe);
      etat.debugGroupe.traverse((o) => {
        // NE PAS disposer CANON.geo (en cache) — seulement ses dérivés.
        if (o.geometry && o.geometry !== etat.canon.geo) o.geometry.dispose();
        if (o.material) o.material.dispose();
      });
      etat.debugGroupe = null;
    }
    if (etat.debugFps) {
      etat.debugFps.remove();
      etat.debugFps = null;
    }
    if (!REGLAGE.debug) return;

    const groupe = new THREE.Group();
    // Crâne en fil de fer.
    const sphCrane = new THREE.SphereGeometry(1, 20, 14);
    const filCrane = new THREE.LineSegments(
      new THREE.WireframeGeometry(sphCrane),
      new THREE.LineBasicMaterial({ color: 0x00ff00, transparent: true, opacity: 0.4 }),
    );
    sphCrane.dispose();
    filCrane.scale.set(etat.canon.crane.rx, etat.canon.crane.ry, etat.canon.crane.rz);
    filCrane.position.copy(etat.canon.crane.centre);
    groupe.add(filCrane);
    // Visage canonique en fil de fer.
    const filVisage = new THREE.LineSegments(
      new THREE.WireframeGeometry(etat.canon.geo),
      new THREE.LineBasicMaterial({ color: 0x00ffff, transparent: true, opacity: 0.25 }),
    );
    groupe.add(filVisage);
    // Ancres utilisées par le placement (petites croix rouges = points).
    const ancres = [
      etat.canon.front, etat.canon.menton, etat.canon.tempG, etat.canon.tempD,
      etat.canon.nez, etat.canon.levre, etat.canon.bouche,
      etat.canon.coinG, etat.canon.coinD, etat.canon.oeilG, etat.canon.oeilD,
      etat.canon.machG, etat.canon.machD,
    ];
    const geoAn = new THREE.BufferGeometry();
    geoAn.setAttribute("position", new THREE.BufferAttribute(
      new Float32Array(ancres.flatMap((v) => [v.x, v.y, v.z])), 3));
    groupe.add(new THREE.Points(geoAn, new THREE.PointsMaterial({
      color: 0xff2020, size: 0.6, sizeAttenuation: true, depthTest: false,
      transparent: true,
    })));
    // Axes de la tête (x rouge, y vert, z bleu) à l'origine de la pose.
    groupe.add(new THREE.AxesHelper(5));
    etat.tete.add(groupe);
    etat.debugGroupe = groupe;

    // Compteur FPS (élément DOM, hors de la scène).
    const fps = document.createElement("div");
    fps.id = "objets3d-fps";
    fps.style.cssText = "position:fixed;top:6px;left:6px;z-index:99999;background:rgba(0,0,0,.6);color:#0f0;font:12px monospace;padding:4px 8px;border-radius:6px;pointer-events:none;";
    document.body.appendChild(fps);
    etat.debugFps = fps;
  }

  // Objets3D.debug(true/false) : mode debug (réglage à l'œil). Désactivé
  // par défaut.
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

    // Détection à cadence limitée : l'inférence MediaPipe est synchrone et
    // peut bloquer la boucle principale si elle tourne à chaque image.
    if (camOk && video.currentTime !== etat.lastVideoTime) {
      etat.lastVideoTime = video.currentTime;
      const maintenant = performance.now();
      if (maintenant - etat.derniereDetectionMs >= 1000 / REGLAGE.fpsDetection) {
        etat.derniereDetectionMs = maintenant;
        try {
          const res = landmarker.detectForVideo(video, performance.now());
          if (res && res.faceLandmarks && res.faceLandmarks.length > 0) {
            etat.derniereFaceMs = performance.now();
            appliquerPose(
              res.facialTransformationMatrixes && res.facialTransformationMatrixes[0],
              res.faceLandmarks[0], W, H,
            );
            if (!etat.objetVisible) {
              etat.objet.visible = true;
              etat.objetVisible = true;
            }
          }
        } catch (e) {
          console.warn("[OBJETS3D] détection visage échouée", e);
        }
      }
    }

    // Visage perdu depuis trop longtemps → on masque l'objet.
    if (etat.objetVisible && performance.now() - etat.derniereFaceMs > REGLAGE.delaiPerteMs) {
      etat.objet.visible = false;
      etat.objetVisible = false;
    }

    // Rendu unique : la vidéo (plan) + la tête (occlusions + accessoire),
    // dans le canvas WebGL qui alimente directement la piste publiée.
    const maintenantRendu = performance.now();
    if (maintenantRendu - etat.dernierRenduMs >= 1000 / REGLAGE.fpsRendu) {
      etat.renderer.render(etat.scene, etat.camera);
      etat.dernierRenduMs = maintenantRendu;

      // FPS (mode debug) : moyenne sur ~500 ms.
      etat.compteurImages++;
      if (etat.debugFps) {
        const t = performance.now();
        if (t - etat.debugDernierFps > 500) {
          const fps = Math.round(etat.compteurImages * 1000 / (t - etat.debugDernierFps));
          etat.debugFps.textContent = fps + " fps · pose " + (etat.mode3D ? "3D" : "2D");
          etat.debugDernierFps = t;
          etat.compteurImages = 0;
        }
      }
    }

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
    // contexte WebGL, maillages d'occlusion. Les modèles du cache
    // (géométries/matériaux) et le modèle canonique restent en mémoire
    // VOLONTAIREMENT : ils sont réutilisés entre les appels.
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
    if (etat.debugFps) {
      etat.debugFps.remove();
      etat.debugFps = null;
    }
    if (etat.debugGroupe) {
      etat.tete.remove(etat.debugGroupe);
      etat.debugGroupe.traverse((o) => {
        // NE PAS disposer CANON.geo (en cache) — seulement ses dérivés.
        if (o.geometry && o.geometry !== (etat.canon && etat.canon.geo)) o.geometry.dispose();
        if (o.material) o.material.dispose();
      });
      etat.debugGroupe = null;
    }
    // Occludeurs : géométrie sphère + matériau uniques à ce pipeline
    // (la géométrie du visage canonique, elle, est en cache — ne pas
    // disposer). Les matériaux de l'accessoire sont des clones partagés
    // avec le cache des modèles → pas de dispose non plus.
    if (etat.craneMesh) {
      try { etat.craneMesh.geometry.dispose(); } catch (e) { /* ignore */ }
      etat.craneMesh = null;
    }
    if (etat.matOcclusion) {
      try { etat.matOcclusion.dispose(); } catch (e) { /* ignore */ }
      etat.matOcclusion = null;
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
    etat.tete = null;
    etat.craneMesh = null;
    etat.matOcclusion = null;
    etat.objet = null;
    etat.canon = null;
    etat.objetVisible = false;
    etat.mode3D = false;
    etat.nomObjet = null;
    etat.filtres = null;
    etat.dernierT = 0;
    etat.pointsDebug = [];
    etat.debugGroupe = null;
    etat.debugDernierFps = 0;
    etat.compteurImages = 0;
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
