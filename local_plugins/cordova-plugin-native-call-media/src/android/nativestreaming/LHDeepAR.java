package com.furthermarket.livepip;

import android.content.Context;
import android.graphics.Bitmap;
import android.media.Image;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;

import java.io.InputStream;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;

import ai.deepar.ar.ARErrorType;
import ai.deepar.ar.AREventListener;
import ai.deepar.ar.DeepAR;
import ai.deepar.ar.DeepARImageFormat;

/**
 * Effets visage DeepAR (remplace les filtres beaute ML Kit).
 *
 *   LHVideo (fil OpenGL) : camRaw 480x854 a l'endroit -> nextInput() / receive() -> DeepAR (hors ecran)
 *   DeepAR (fil principal) : frameAvailable(Image) -> copie sans marge -> LHVideo.deeparFrame()
 *
 * Un seul moteur, cree au premier effet et libere quand l'effet est retire (rien ne tourne sans effet).
 * Les effets (.deepar) sont dans les assets de l'app : assets/www/deepar/<nom>.deepar (dossier www, partage avec iOS).
 * Tout appel a DeepAR se fait sur le fil principal (exige par DeepAR) ; nextInput / receive : fil OpenGL.
 */
final class LHDeepAR implements AREventListener {

    interface Host { void step(String m); void error(String m); }

    private static final String SLOT = "effect";
    private static final int MAX_IN_FLIGHT = 2;       // images donnees a DeepAR et pas encore rendues
    private static final long STALL_MS = 1000;        // DeepAR ne rend plus rien : on redonne quand meme

    private final Context ctx;
    private final LHVideo video;
    private final Host host;
    private final Handler main = new Handler(Looper.getMainLooper());

    private DeepAR ar;
    private volatile boolean ready;
    private String key, effect, shownEffect;

    // entrees (fil OpenGL) : 3 tampons tournants, DeepAR peut lire le precedent pendant qu'on remplit le suivant
    private final ByteBuffer[] in = new ByteBuffer[3];
    private int inNext;
    private volatile int inFlight;
    private volatile long lastFeedMs;

    // sorties (fil principal -> fil OpenGL) : 2 tampons, image sautee si les deux sont encore en cours d'envoi
    private final ByteBuffer[] out = new ByteBuffer[2];
    private final boolean[] outBusy = new boolean[2];
    private boolean formatLogged, feedErrorReported, fedLogged;

    LHDeepAR(Context ctx, LHVideo video, Host host) {
        this.ctx = ctx;                                // l Activity : DeepAR peut ouvrir un message (licence)
        this.video = video;
        this.host = host;
    }

    String effect() { return effect; }

    // Effet demande par la page (nom de fichier sans .deepar), ou null pour tout arreter
    void set(String licenseKey, String name) {
        if (name == null || name.isEmpty()) { stop(); return; }
        if (licenseKey != null && !licenseKey.isEmpty()) key = licenseKey;
        effect = name;
        if (ar == null) {
            ready = false;
            ar = new DeepAR(ctx);
            if (key != null) ar.setLicenseKey(key);
            ar.initialize(ctx, this);
            ar.setOffscreenRendering(LHVideo.W, LHVideo.H);   // cible de rendu : DeepAR ne s'initialise pas sans
            host.step("DeepAR : demarrage (" + name + ")");
            return;                                    // l'effet est pose dans initialized()
        }
        if (ready) applyEffect();
    }

    void stop() {
        effect = null;
        shownEffect = null;
        video.post(new Runnable() { @Override public void run() { video.setDeepAR(null); } });
        ready = false;
        if (ar != null) {
            try { ar.stopCapture(); } catch (Throwable e) { /* deja arrete */ }
            try { ar.release(); } catch (Throwable e) { host.error("DeepAR (arret) : " + e.getMessage()); }
            ar = null;
        }
        inFlight = 0;
        feedErrorReported = false;
    }

    // Toucher sur l apercu (x, y : 0..1 dans l image) : jeux et effets qui reagissent au doigt
    void touch(final float x, final float y, final String type) {
        main.post(new Runnable() { @Override public void run() {
            if (!ready || ar == null) return;
            ai.deepar.ar.ARTouchType t = "start".equals(type) ? ai.deepar.ar.ARTouchType.Start
                    : "move".equals(type) ? ai.deepar.ar.ARTouchType.Move : ai.deepar.ar.ARTouchType.End;
            try { ar.touchOccurred(new ai.deepar.ar.ARTouchInfo(x * LHVideo.W, y * LHVideo.H, t)); }
            catch (Throwable e) { host.error("DeepAR (toucher) : " + e.getMessage()); }
        } });
    }

    private void applyEffect() {
        if (ar == null || effect == null || effect.equals(shownEffect)) return;
        String file = "www/deepar/" + effect + ".deepar";
        try (InputStream s = ctx.getAssets().open(file)) {
            ar.switchEffect(SLOT, s);
            shownEffect = effect;
            host.step("DeepAR : effet " + effect);
        } catch (Exception e) {
            host.error("DeepAR : effet introuvable (" + file + ") " + e.getMessage());
        }
    }

    // ------------------------------------------------------------------ fil OpenGL

    // Tampon a remplir (RGBA 480x854), ou null si DeepAR n'est pas pret / deja assez charge
    ByteBuffer nextInput() {
        if (!ready) return null;
        long now = SystemClock.elapsedRealtime();
        if (inFlight >= MAX_IN_FLIGHT && now - lastFeedMs < STALL_MS) return null;
        if (inFlight >= MAX_IN_FLIGHT) inFlight = 0;
        int i = inNext;
        inNext = (inNext + 1) % in.length;
        if (in[i] == null) in[i] = ByteBuffer.allocateDirect(LHVideo.W * LHVideo.H * 4).order(ByteOrder.nativeOrder());
        return in[i];
    }

    // DeepAR n'accepte ses appels que sur le fil ou il a ete cree (principal) : l'image y est donnee.
    // Le tampon n'est pas reecrit avant : 3 tampons tournants et au plus MAX_IN_FLIGHT en attente.
    void receive(final ByteBuffer b, final int w, final int h) {
        inFlight++;
        lastFeedMs = SystemClock.elapsedRealtime();
        main.post(new Runnable() { @Override public void run() {
            if (!ready || ar == null) { inFlight = 0; return; }
            try {
                ar.receiveFrame(b, w, h, 0, false, DeepARImageFormat.RGBA_8888, 4);
                if (!fedLogged) { fedLogged = true; host.step("DeepAR : 1re image envoyee " + w + "x" + h); }
            } catch (Throwable e) {
                if (!feedErrorReported) { feedErrorReported = true; host.error("DeepAR (image) : " + e.getMessage()); }
            }
        } });
    }

    // ------------------------------------------------------------------ AREventListener (fil principal)

    @Override public void initialized() {
        if (ar == null) return;
        ready = true;                                  // setOffscreenRendering a deja lance la capture (frameAvailable)
        inFlight = 0;
        applyEffect();
        video.post(new Runnable() { @Override public void run() { video.setDeepAR(LHDeepAR.this); } });
        host.step("DeepAR pret");
    }

    @Override public void frameAvailable(Image frame) {
        if (inFlight > 0) inFlight--;
        if (frame == null || !ready) return;
        Image.Plane p = frame.getPlanes()[0];
        int w = frame.getWidth(), h = frame.getHeight();
        int px = p.getPixelStride(), row = p.getRowStride();
        if (!formatLogged) {
            formatLogged = true;
            host.step("DeepAR : image " + w + "x" + h + " format=" + frame.getFormat() + " pixel=" + px + " ligne=" + row);
        }
        if (w != LHVideo.W || h != LHVideo.H || px != 4) return;
        int slot = outBusy[0] ? (outBusy[1] ? -1 : 1) : 0;
        if (slot < 0) return;                          // le fil OpenGL n'a pas encore pris les precedentes
        if (out[slot] == null) out[slot] = ByteBuffer.allocateDirect(w * h * 4).order(ByteOrder.nativeOrder());
        ByteBuffer src = p.getBuffer();
        ByteBuffer dst = out[slot];
        dst.clear();
        if (row == w * 4) {
            src.position(0);
            src.limit(w * h * 4);
            dst.put(src);
        } else {
            for (int y = 0; y < h; y++) {
                src.limit(y * row + w * 4);
                src.position(y * row);
                dst.put(src);
            }
        }
        src.clear();
        dst.position(0);
        outBusy[slot] = true;
        final int s = slot;
        video.deeparFrame(dst, new Runnable() { @Override public void run() {
            main.post(new Runnable() { @Override public void run() { outBusy[s] = false; } });
        } });
    }

    @Override public void error(ARErrorType type, String error) {
        host.error("DeepAR " + type + " : " + error);
    }

    @Override public void effectSwitched(String slot) { }
    @Override public void faceVisibilityChanged(boolean visible) { }
    @Override public void imageVisibilityChanged(String gameObjectName, boolean visible) { }
    @Override public void screenshotTaken(Bitmap bitmap) { }
    @Override public void shutdownFinished() { }
    @Override public void videoRecordingFailed() { }
    @Override public void videoRecordingFinished() { }
    @Override public void videoRecordingPrepared() { }
    @Override public void videoRecordingStarted() { }
}
