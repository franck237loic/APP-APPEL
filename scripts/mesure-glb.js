// ============================================================
// MESURE DES .GLB — boîtes englobantes monde de chaque nœud
// ============================================================
// Outil de réglage : affiche, pour chaque .glb de www/3d/objets,
// la taille (x, y, z) et le bas (min.y) de chaque nœud maillé,
// pour choisir les bons refNoeud / facteur / dy dans objets3d.js.
// Usage : node scripts/mesure-glb.js [nom.glb ...]
const path = require("path");
const fs = require("fs");
const { NodeIO } = require("@gltf-transform/core");

const REP = path.join(__dirname, "..", "www", "3d", "objets");
const fichiers = process.argv.slice(2).length
  ? process.argv.slice(2)
  : fs.readdirSync(REP).filter((f) => f.endsWith(".glb"));

const io = new NodeIO();
const fmt = (n) => (n == null ? "  ?  " : n.toFixed(3).padStart(7));

(async () => {
  for (const f of fichiers) {
    const doc = await io.read(path.join(REP, f));
    console.log("\n=== " + f + " ===");
    for (const scene of doc.getRoot().listScenes()) {
      scene.traverse((node) => {
        const mesh = node.getMesh();
        if (!mesh) return;
        const m = node.getWorldMatrix();
        let min = [Infinity, Infinity, Infinity];
        let max = [-Infinity, -Infinity, -Infinity];
        for (const prim of mesh.listPrimitives()) {
          const pos = prim.getAttribute("POSITION");
          if (!pos) continue;
          // min/max calculés à la main (les stats de l'accessor peuvent
          // être absentes après un remaniement).
          const arr = pos.getArray();
          const elem = pos.getElementSize();
          const pmin = [Infinity, Infinity, Infinity];
          const pmax = [-Infinity, -Infinity, -Infinity];
          for (let i = 0; i < pos.getCount(); i++) {
            for (let k = 0; k < 3; k++) {
              const v = arr[i * elem + k];
              pmin[k] = Math.min(pmin[k], v);
              pmax[k] = Math.max(pmax[k], v);
            }
          }
          // 8 coins de la boîte locale → monde ( approximation AABB).
          for (const x of [pmin[0], pmax[0]])
            for (const y of [pmin[1], pmax[1]])
              for (const z of [pmin[2], pmax[2]]) {
                const wx = m[0] * x + m[4] * y + m[8] * z + m[12];
                const wy = m[1] * x + m[5] * y + m[9] * z + m[13];
                const wz = m[2] * x + m[6] * y + m[10] * z + m[14];
                min = [Math.min(min[0], wx), Math.min(min[1], wy), Math.min(min[2], wz)];
                max = [Math.max(max[0], wx), Math.max(max[1], wy), Math.max(max[2], wz)];
              }
        }
        if (min[0] === Infinity) return;
        const t = [max[0] - min[0], max[1] - min[1], max[2] - min[2]];
        console.log(
          "  " + node.getName().padEnd(24) +
          " taille(" + fmt(t[0]) + "," + fmt(t[1]) + "," + fmt(t[2]) + ")" +
          "  min(" + fmt(min[0]) + "," + fmt(min[1]) + "," + fmt(min[2]) + ")" +
          "  max(" + fmt(max[0]) + "," + fmt(max[1]) + "," + fmt(max[2]) + ")"
        );
      });
    }
  }
})();
