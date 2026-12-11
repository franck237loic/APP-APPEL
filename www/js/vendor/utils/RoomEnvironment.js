// RoomEnvironment — copie locale de three/examples/jsm/environments/RoomEnvironment.js
// (three.js r158, MIT). Sert d'environnement PBR via PMREMGenerator pour que
// les matériaux métalliques (ex: Casque_Metal de casque.glb) ne sortent pas
// noirs. Aucun CDN : ce fichier remplace l'import "three/addons/...".
import {
  BackSide,
  BoxGeometry,
  Mesh,
  MeshLambertMaterial,
  PointLight,
  Scene,
} from "three";

class RoomEnvironment extends Scene {
  constructor(renderer = null) {
    super();

    // La "pièce" : une boîte inversée + quelques blocs diffuseurs.
    const geometry = new BoxGeometry();
    geometry.deleteAttribute("uv");

    const roomMaterial = new MeshLambertMaterial({ side: BackSide });
    const boxMaterial = new MeshLambertMaterial();

    // Depuis r155 les lumières sont en unités physiques (useLegacyLights false).
    let intensity = 5;
    if (renderer !== null && renderer.useLegacyLights === false) intensity = 900;

    const mainLight = new PointLight(0xffffff, intensity, 28, 2);
    mainLight.position.set(0.418, 16.199, 0.3);
    this.add(mainLight);

    const room = new Mesh(geometry, roomMaterial);
    room.position.set(-0.757, 13.219, -0.717);
    room.scale.set(31.713, 28.305, 28.591);
    this.add(room);

    const box1 = new Mesh(geometry, boxMaterial);
    box1.position.set(-10.906, 8.004, -8.945);
    box1.scale.set(2.328, 7.976, 8.189);
    this.add(box1);

    const box2 = new Mesh(geometry, boxMaterial);
    box2.position.set(-5.688, 4.538, -0.052);
    box2.scale.set(3.875, 5.372, 2.045);
    this.add(box2);

    const box3 = new Mesh(geometry, boxMaterial);
    box3.position.set(6.199, 5.592, -1.21);
    box3.scale.set(8.208, 1.578, 4.822);
    this.add(box3);

    const box4 = new Mesh(geometry, boxMaterial);
    box4.position.set(2.801, 3.751, 4.714);
    box4.scale.set(2.001, 1.239, 1.092);
    this.add(box4);

    const box5 = new Mesh(geometry, boxMaterial);
    box5.position.set(-2.183, 2.916, -2.124);
    box5.scale.set(1.466, 1.722, 1.373);
    this.add(box5);

    const light1 = new PointLight(0x4e6a95, intensity, 28, 2);
    light1.position.set(-7.189, 10.984, -4.78);
    this.add(light1);

    const light2 = new PointLight(0xffd7b4, intensity, 28, 2);
    light2.position.set(7.349, 7.946, 4.376);
    this.add(light2);

    const light3 = new PointLight(0xffd7b4, intensity, 28, 2);
    light3.position.set(-3.569, 2.759, 6.527);
    this.add(light3);

    const light4 = new PointLight(0xffffff, intensity, 28, 2);
    light4.position.set(4.865, 5.0, 1.372);
    this.add(light4);
  }

  dispose() {
    // Libère géométries et matériaux de la pièce.
    const ressources = new Set();
    this.traverse((o) => {
      if (o.isMesh || o.isLight) ressources.add(o);
    });
    for (const o of ressources) {
      if (o.geometry) o.geometry.dispose();
      if (o.material) o.material.dispose();
    }
  }
}

export { RoomEnvironment };
