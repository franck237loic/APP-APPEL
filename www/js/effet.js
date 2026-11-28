document.addEventListener("DOMContentLoaded", () => {
  const acceptBtn = document.getElementById("swipeAcceptBtn");
  let startY = 0;
  let currentY = 0;
  let isDragging = false;
  const threshold = -80; // Distance en pixels \u00E0 parcourir vers le haut pour d\u00E9clencher le clic

  // --- 1. Gestion des vibrations ---
  function demarrerVibration() {
    if (!acceptBtn) return;
    acceptBtn.classList.add("vibrating");

    // Vibration physique du t\u00E9l\u00E9phone (sur mobile)
    if ("vibrate" in navigator) {
      navigator.vibrate([200, 100, 200, 100, 200, 800]);
    }
  }

  function arreterVibration() {
    if (!acceptBtn) return;
    acceptBtn.classList.remove("vibrating");

    if ("vibrate" in navigator) {
      navigator.vibrate(0);
    }
  }

  // Lancer la vibration au chargement
  demarrerVibration();

  // --- 2. Action au clic (\u00C9v\u00E9nement onclick) ---
  if (acceptBtn) {
    acceptBtn.onclick = function (e) {
      arreterVibration();
      console.log("\u00C9v\u00E9nement ONCLICK d\u00E9clench\u00E9 !");

      // Ex\u00E9cutez votre logique ici (ex: changer d'\u00E9cran)
      if (typeof switchInterface === "function") {
        const premierBouton = document.querySelector(".switch-btn");
        switchInterface(1, { currentTarget: premierBouton });
      }
    };
  }

  // --- 3. Gestion du Swipe (Glissement) ---
  function startDrag(y) {
    isDragging = true;
    startY = y;
    arreterVibration();
    if (acceptBtn) {
      acceptBtn.style.transition = "none";
    }
  }

  function moveDrag(y) {
    if (!isDragging || !acceptBtn) return;
    currentY = y - startY;

    // Limiter le d\u00E9placement visuel du bouton
    if (currentY > 10) currentY = 10;
    if (currentY < -150) currentY = -150;

    acceptBtn.style.transform = `translateY(${currentY}px)`;
  }

  function endDrag() {
    if (!isDragging || !acceptBtn) return;
    isDragging = false;
    acceptBtn.style.transition = "transform 0.3s ease";

    // Si le swipe d\u00E9passe le seuil (-80px vers le haut)
    if (currentY <= threshold) {
      acceptBtn.style.transform = `translateY(0px)`;

      // D\u00E9clenche explicitement le gestionnaire onclick
      if (typeof acceptBtn.onclick === "function") {
        acceptBtn.onclick(acceptCall());
      } else {
        acceptBtn.click();
      }
    } else {
      // R\u00E9tablissement du bouton si le swipe n'a pas \u00E9t\u00E9 assez haut
      acceptBtn.style.transform = `translateY(0px)`;
      demarrerVibration();
    }
    currentY = 0;
  }

  // \u00C9couteurs pour Smart-phones (Tactile)
  if (acceptBtn) {
    acceptBtn.addEventListener(
      "touchstart",
      (e) => startDrag(e.touches[0].clientY),
      { passive: true },
    );
    window.addEventListener(
      "touchmove",
      (e) => {
        if (isDragging) moveDrag(e.touches[0].clientY);
      },
      { passive: true },
    );
    window.addEventListener("touchend", endDrag);

    // \u00C9couteurs pour Ordinateur (Souris)
    acceptBtn.addEventListener("mousedown", (e) => startDrag(e.clientY));
    window.addEventListener("mousemove", (e) => {
      if (isDragging) moveDrag(e.clientY);
    });
    window.addEventListener("mouseup", endDrag);
  }
});
