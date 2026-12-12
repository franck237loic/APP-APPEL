"use strict";

const fs = require("fs");
const path = require("path");

const root = path.resolve(__dirname, "..");
const blenderDir = path.join(root, "Blender");
const outputDir = path.join(root, "www", "face3d");
const vendorDir = path.join(root, "www", "js", "vendor", "face3d");
const nativeModelAliases = {
  chapeauTerrain: "chapeau terrain.glb",
  cowboy_copy: "cowboy copy.glb",
};

function copyFile(source, target) {
  if (!fs.existsSync(source)) {
    throw new Error("Fichier requis introuvable : " + path.relative(root, source));
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(source, target);
}

function copyDirectory(source, target) {
  if (!fs.existsSync(source)) {
    throw new Error("Dossier requis introuvable : " + path.relative(root, source));
  }
  fs.mkdirSync(target, { recursive: true });
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    const from = path.join(source, entry.name);
    const to = path.join(target, entry.name);
    if (entry.isDirectory()) copyDirectory(from, to);
    else if (entry.isFile()) copyFile(from, to);
  }
}

function prepareModels() {
  if (!fs.existsSync(blenderDir)) {
    throw new Error("Dossier des modèles Blender introuvable : " + blenderDir);
  }

  const files = fs.readdirSync(blenderDir)
    .filter((name) => name.toLowerCase().endsWith(".glb"))
    .sort((a, b) => a.localeCompare(b, "fr"));
  if (files.length === 0) {
    throw new Error("Aucun modèle .glb trouvé dans Blender.");
  }

  for (const filename of files) {
    copyFile(path.join(blenderDir, filename), path.join(outputDir, filename));
  }

  for (const [modelId, filename] of Object.entries(nativeModelAliases)) {
    if (!files.includes(filename)) {
      throw new Error("Modèle natif requis introuvable dans Blender : " + filename);
    }
    copyFile(
      path.join(blenderDir, filename),
      path.join(outputDir, modelId + ".glb"),
    );
  }

  copyFile(
    path.join(blenderDir, "face_landmarker.task"),
    path.join(outputDir, "face_landmarker.task"),
  );
  copyFile(
    path.join(root, "www", "3d", "models", "canonical_face_model.obj"),
    path.join(outputDir, "canonical_face_model.obj"),
  );

  for (const filename of ["face_landmarker.task", "canonical_face_model.obj"]) {
    if (!fs.existsSync(path.join(outputDir, filename))) {
      throw new Error("Ressource Face3D absente après préparation : " + filename);
    }
  }

  return files.length;
}

function prepareLibraries() {
  const modules = path.join(root, "node_modules");
  copyFile(
    path.join(modules, "three", "build", "three.module.js"),
    path.join(vendorDir, "three.module.js"),
  );
  copyFile(
    path.join(modules, "three", "build", "three.core.js"),
    path.join(vendorDir, "three.core.js"),
  );
  copyFile(
    path.join(modules, "three", "LICENSE"),
    path.join(vendorDir, "THREE-LICENSE.txt"),
  );
  copyFile(
    path.join(modules, "three", "examples", "jsm", "loaders", "GLTFLoader.js"),
    path.join(vendorDir, "gltf", "GLTFLoader.js"),
  );
  copyFile(
    path.join(modules, "three", "examples", "jsm", "utils", "BufferGeometryUtils.js"),
    path.join(vendorDir, "utils", "BufferGeometryUtils.js"),
  );
  copyFile(
    path.join(modules, "three", "examples", "jsm", "environments", "RoomEnvironment.js"),
    path.join(vendorDir, "utils", "RoomEnvironment.js"),
  );
  copyFile(
    path.join(modules, "@mediapipe", "tasks-vision", "vision_bundle.mjs"),
    path.join(vendorDir, "vision_bundle.mjs"),
  );
  copyDirectory(
    path.join(modules, "@mediapipe", "tasks-vision", "wasm"),
    path.join(vendorDir, "wasm"),
  );
}

const modelCount = prepareModels();
prepareLibraries();
console.log("Objets 3D préparés : " + modelCount + " modèles Blender.");
