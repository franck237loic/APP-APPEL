// ============================================================
// NETTOYAGE DES .glb — retire les nœuds étrangers au CATALOGUE
// ============================================================
//
// Plusieurs exports Blender contiennent TOUTE la scène (beret.glb contient
// aussi Chapeau_Melon, Panama, Cible, Anneau_Dore...). objets3d.js filtre
// les nœuds par nom après chargement, mais tout est téléchargé quand même.
//
// Ce script, pour chaque .glb de www/3d/objets :
//   1. sauvegarde l'original dans Blender/originaux/ (une seule fois) ;
//   2. lit les préfixes `garder` du CATALOGUE dans www/js/objets3d.js
//      (source de vérité unique) et retire les nœuds qui ne correspondent
//      pas (en gardant les parents des nœuds voulus) ;
//   3. prune() (nœuds/matériaux/textures orphelins) puis dedup() ;
//   4. écrit le fichier nettoyé dans www/3d/objets/ ET Blender/.
//
// Usage : node scripts/nettoyer-glb.js
// Les extensions matériaux (KHR_materials_transmission,
// KHR_materials_emissive_strength) sont préservées.

const fs = require("fs");
const path = require("path");
const { NodeIO } = require("@gltf-transform/core");
const { prune, dedup } = require("@gltf-transform/functions");
const {
  KHRMaterialsTransmission,
  KHRMaterialsEmissiveStrength,
} = require("@gltf-transform/extensions");

const RACINE = path.join(__dirname, "..");
const DIR_WWW = path.join(RACINE, "www", "3d", "objets");
const DIR_BLENDER = path.join(RACINE, "Blender");
const DIR_ORIGINAUX = path.join(DIR_BLENDER, "originaux");

// Lit le CATALOGUE de www/js/objets3d.js → { fichier: [préfixes...] | null }.
// garder: null = tout garder (le .glb ne contient qu'un seul objet).
function lireCatalogue() {
  const src = fs.readFileSync(path.join(RACINE, "www", "js", "objets3d.js"), "utf8");
  const debut = src.indexOf("const CATALOGUE");
  const fin = src.indexOf("};", debut);
  const corps = src.slice(debut, fin);
  const catalogue = {};
  const re = /fichier:\s*"([^"]+)"[^}]*?garder:\s*(null|\[[^\]]*\])/g;
  let m;
  while ((m = re.exec(corps)) !== null) {
    const fichier = m[1];
    const garder = m[2] === "null" ? null : JSON.parse(m[2]);
    catalogue[fichier] = garder;
  }
  if (!Object.keys(catalogue).length) {
    throw new Error("CATALOGUE introuvable dans www/js/objets3d.js");
  }
  return catalogue;
}

// Un nœud "correspond" si son nom commence par un des préfixes.
function correspond(noeud, prefixes) {
  const nom = noeud.getName() || "";
  return prefixes.some((p) => nom.startsWith(p));
}

// Le nœud ou un de ses descendants correspond-il ?
function sousArbreCorrespond(noeud, prefixes) {
  if (correspond(noeud, prefixes)) return true;
  return noeud.listChildren().some((c) => sousArbreCorrespond(c, prefixes));
}

// Élague récursivement : garde les branches qui contiennent une
// correspondance, retire les autres (les parents des nœuds voulus restent).
function elaguer(noeud, prefixes) {
  for (const enfant of [...noeud.listChildren()]) {
    if (sousArbreCorrespond(enfant, prefixes)) elaguer(enfant, prefixes);
    else enfant.detach();
  }
}

async function main() {
  const catalogue = lireCatalogue();
  const io = new NodeIO()
    .registerExtensions([KHRMaterialsTransmission, KHRMaterialsEmissiveStrength]);

  fs.mkdirSync(DIR_ORIGINAUX, { recursive: true });

  for (const [fichier, prefixes] of Object.entries(catalogue)) {
    const cheminWww = path.join(DIR_WWW, fichier);
    if (!fs.existsSync(cheminWww)) {
      console.warn("!! absent, ignoré : " + fichier);
      continue;
    }
    const tailleAvant = fs.statSync(cheminWww).size;

    // 1. Sauvegarde de l'original (une seule fois, jamais écrasé).
    const original = path.join(DIR_ORIGINAUX, fichier);
    if (!fs.existsSync(original)) {
      fs.copyFileSync(cheminWww, original);
    }

    // 2-3. Filtrage + prune + dedup.
    const document = await io.read(original);
    if (prefixes && prefixes.length) {
      for (const scene of document.getRoot().listScenes()) {
        for (const racine of scene.listChildren()) {
          elaguer(racine, prefixes);
        }
        // Les racines devenues étrangères (autres objets Blender) sautent.
        for (const racine of scene.listChildren()) {
          if (!sousArbreCorrespond(racine, prefixes)) racine.detach();
        }
      }
    }
    await document.transform(prune(), dedup());

    // 4. Écriture dans www/ ET Blender/.
    const octets = await io.writeBinary(document);
    fs.writeFileSync(cheminWww, octets);
    fs.writeFileSync(path.join(DIR_BLENDER, fichier), octets);

    const tailleApres = octets.length;
    const ko = (n) => (n / 1024).toFixed(0) + " Ko";
    console.log(
      fichier.padEnd(22) + ko(tailleAvant).padStart(9) + " → " + ko(tailleApres).padStart(9) +
      "  nœuds: " + document.getRoot().listNodes().map((n) => n.getName()).join(", ")
    );
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
