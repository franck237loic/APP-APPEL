// Petit module passerelle pour objets3d.js (script classique) :
// regroupe three.js (module ES), GLTFLoader et RoomEnvironment en un seul
// import dynamique.
// L'identificateur nu "three" est résolu par l'importmap de index.html.
import * as THREE from "three";
import { GLTFLoader } from "./gltf/GLTFLoader.js";
import { RoomEnvironment } from "./utils/RoomEnvironment.js";
export { THREE, GLTFLoader, RoomEnvironment };
