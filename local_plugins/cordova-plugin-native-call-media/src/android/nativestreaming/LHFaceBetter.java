package com.furthermarket.livepip;

import android.content.Context;
import android.opengl.EGL14;
import android.opengl.EGLContext;
import android.opengl.EGLDisplay;
import android.opengl.EGLSurface;
import android.opengl.GLES20;
import android.opengl.GLES30;

import net.pixpark.facebetter.BeautyEffectEngine;
import net.pixpark.facebetter.BeautyParams;
import net.pixpark.facebetter.EngineCallbacks;
import net.pixpark.facebetter.EngineEventCode;
import net.pixpark.facebetter.ImageFrame;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.util.Iterator;

/**
 * Beaute FaceBetter (lissage, teint, affinage du visage, maquillage, filtres, stickers).
 *
 *   LHVideo (fil OpenGL) : camRaw 480x854 -> process() -> texture rendue par FaceBetter -> recopiee dans camRaw.
 *   DeepAR recoit donc l image deja embellie (accessoires + beaute ensemble).
 *
 * Tout ici tourne sur le fil OpenGL de LHVideo (le moteur utilise le contexte OpenGL courant).
 * Fichiers : assets/www/facebetter/filters/<id>.fbd, assets/facebetter/stickers/<id>.fbd (3d_* : stickers 3D).
 */
final class LHFaceBetter {

    interface Host { void step(String m); void error(String m); }

    private final Context ctx;
    private final Host host;
    private BeautyEffectEngine engine;
    private boolean failed, resource3d;
    private String filter = "", sticker = "";
    private JSONObject wanted;
    private JSONObject last;                           // derniers reglages (remis apres un nouvel essai de licence)
    private volatile boolean licensed, licenseFailed;  // image FaceBetter utilisee seulement une fois la licence validee
    private long retryAt;                              // prochain essai de licence (ms)

    LHFaceBetter(Context ctx, Host host) {
        this.ctx = ctx.getApplicationContext();
        this.host = host;
    }

    // Nouveaux reglages (fil OpenGL) ; appliques a la prochaine image
    void set(JSONObject p) { wanted = p; flip = p.optBoolean("flip", true); }

    volatile boolean flip = true;                      // FaceBetter attend l image ligne du haut en premier (sinon stickers mal places)

    private boolean ensure(String appId, String appKey) {
        if (engine != null) return true;
        if (failed) return false;
        try {
            BeautyEffectEngine.EngineConfig c = new BeautyEffectEngine.EngineConfig();
            c.appId = appId;
            c.appKey = appKey;
            engine = new BeautyEffectEngine(ctx, c);
            EngineCallbacks cb = new EngineCallbacks();
            cb.onEngineEvent = new EngineCallbacks.OnEngineEventCallback() {
                @Override public void onEngineEvent(int code, String msg) {
                    if (code == EngineEventCode.LICENSE_VALIDATION_FAILED || code == EngineEventCode.INITIALIZATION_FAILED) {
                        licensed = false;
                        licenseFailed = true;
                        host.error("FaceBetter : licence non validee (" + msg + "), nouvel essai dans 10 s");
                    } else if (code == EngineEventCode.LICENSE_VALIDATION_SUCCESS) {
                        licensed = true;
                        host.step("FaceBetter : licence OK");
                    }
                }
            };
            engine.setCallbacks(cb);
            filter = sticker = "";
            resource3d = false;
            host.step("FaceBetter : moteur cree");
            return true;
        } catch (Throwable e) {
            failed = true;                             // pas de nouvel essai a chaque image
            host.error("FaceBetter : " + e.getMessage());
            return false;
        }
    }

    /** Image camRaw (texture 2D, w x h) -> texture rendue (0 : rien a faire / erreur). Fil OpenGL. */
    int process(int tex, int w, int h) {
        // Le moteur peut rendre son propre contexte OpenGL courant : celui de LHVideo est remis ensuite
        // (sinon la camera WebRTC ne peut plus mettre a jour sa texture et l app s arrete)
        EGLDisplay d = EGL14.eglGetCurrentDisplay();
        EGLContext c = EGL14.eglGetCurrentContext();
        EGLSurface dr = EGL14.eglGetCurrentSurface(EGL14.EGL_DRAW), rd = EGL14.eglGetCurrentSurface(EGL14.EGL_READ);
        try {
            return processIn(tex, w, h);
        } finally {
            if (!c.equals(EGL14.eglGetCurrentContext()) || !dr.equals(EGL14.eglGetCurrentSurface(EGL14.EGL_DRAW)))
                EGL14.eglMakeCurrent(d, dr, rd, c);
        }
    }

    private int processIn(int tex, int w, int h) {
        if (licenseFailed && engine != null) {          // licence pas validee (reseau...) : moteur recree plus tard
            dropEngine();
            retryAt = System.currentTimeMillis() + 10000;
        }
        if (engine == null && wanted == null && last != null && retryAt != 0 && System.currentTimeMillis() >= retryAt) {
            retryAt = 0;
            wanted = last;
        }
        JSONObject p = wanted;
        if (p != null) {
            wanted = null;
            last = p;
            if (!ensure(p.optString("appId"), p.optString("appKey"))) return 0;
            apply(p);
        }
        if (engine == null) return 0;
        ImageFrame in = ImageFrame.createWithTexture(tex, w, h, w * 4);
        if (in == null) return 0;
        in.type = ImageFrame.FrameType.VIDEO;
        ImageFrame out = null;
        int id = 0;
        try {
            out = engine.processImage(in);
            if (out != null) id = out.getTexture();
        } catch (Throwable e) {
            host.error("FaceBetter (image) : " + e.getMessage());
        } finally {
            in.release();
            if (out != null) out.release();
            // le moteur partage notre contexte OpenGL : etat remis comme LHVideo l attend
            GLES20.glBindBuffer(GLES20.GL_ARRAY_BUFFER, 0);
            GLES20.glBindBuffer(GLES20.GL_ELEMENT_ARRAY_BUFFER, 0);
            try { GLES30.glBindVertexArray(0); } catch (Throwable ignored) { }
            GLES20.glActiveTexture(GLES20.GL_TEXTURE0);
            GLES20.glDisable(GLES20.GL_BLEND);
            GLES20.glDisable(GLES20.GL_DEPTH_TEST);
            GLES20.glDisable(GLES20.GL_CULL_FACE);
            GLES20.glDisable(GLES20.GL_SCISSOR_TEST);
            GLES20.glUseProgram(0);
        }
        return id == tex || !licensed ? 0 : id;     // sans licence le moteur rend une image noire
    }

    void release() {
        dropEngine();
        last = null;
        retryAt = 0;
        wanted = null;
        failed = false;
    }

    private void dropEngine() {
        licensed = licenseFailed = false;
        if (engine != null) {
            EGLDisplay d = EGL14.eglGetCurrentDisplay();
            EGLContext c = EGL14.eglGetCurrentContext();
            EGLSurface dr = EGL14.eglGetCurrentSurface(EGL14.EGL_DRAW), rd = EGL14.eglGetCurrentSurface(EGL14.EGL_READ);
            try { engine.release(); } catch (Throwable ignored) { }
            if (!c.equals(EGL14.eglGetCurrentContext())) EGL14.eglMakeCurrent(d, dr, rd, c);
            engine = null;
            host.step("FaceBetter : arrete");
        }
    }

    // ------------------------------------------------------------------ reglages

    private static float f(JSONObject p, String k) { return (float) Math.max(-1, Math.min(1, p.optDouble(k, 0))); }

    @SuppressWarnings({ "unchecked", "rawtypes" })
    private static <E extends Enum<E>> E en(Class<E> c, JSONObject p, String k) {
        String v = p.optString(k, "");
        if (v.isEmpty()) return null;
        try { return Enum.valueOf(c, v); } catch (Exception e) { return null; }
    }

    // Etat complet envoye par la page : ce qui manque est remis a zero
    private void apply(JSONObject p) {
        BeautyEffectEngine e = engine;
        e.setSmoothing(f(p, "smooth"));
        BeautyParams.SmoothingStyle ss = en(BeautyParams.SmoothingStyle.class, p, "smoothStyle");
        if (ss != null) e.setSmoothingStyle(ss);
        e.setWhitening(f(p, "white"));
        BeautyParams.WhiteningStyle ws = en(BeautyParams.WhiteningStyle.class, p, "whiteStyle");
        if (ws != null) e.setWhiteningStyle(ws);
        e.setRosiness(f(p, "rosy"));
        e.setClarity(f(p, "sharpen"));
        e.setBlemish(f(p, "blemish"));
        e.setTeethWhiten(f(p, "teeth"));

        JSONObject r = p.optJSONObject("reshape");
        for (BeautyParams.Reshape k : BeautyParams.Reshape.values()) e.setReshape(k, r != null ? f(r, k.name()) : 0);

        JSONObject m = p.optJSONObject("makeup");
        if (m == null) m = new JSONObject();
        e.setLipstick(f(m, "lipstick"));
        BeautyParams.LipstickColor lc = en(BeautyParams.LipstickColor.class, m, "lipstickColor");
        if (lc != null) e.setLipstickColor(lc);
        e.setBlush(f(m, "blush"));
        BeautyParams.BlushStyle bs = en(BeautyParams.BlushStyle.class, m, "blushStyle");
        if (bs != null) e.setBlushStyle(bs);
        BeautyParams.BlushColor bc = en(BeautyParams.BlushColor.class, m, "blushColor");
        if (bc != null) e.setBlushColor(bc);
        e.setContour(f(m, "contour"));
        BeautyParams.ContourStyle cs = en(BeautyParams.ContourStyle.class, m, "contourStyle");
        if (cs != null) e.setContourStyle(cs);
        e.setEyeShadow(f(m, "eyeShadow"));
        BeautyParams.EyeShadowStyle es = en(BeautyParams.EyeShadowStyle.class, m, "eyeShadowStyle");
        if (es != null) e.setEyeShadowStyle(es);
        BeautyParams.EyeShadowColor ec = en(BeautyParams.EyeShadowColor.class, m, "eyeShadowColor");
        if (ec != null) e.setEyeShadowColor(ec);
        e.setEyeLiner(f(m, "eyeLiner"));
        BeautyParams.EyeLinerStyle ls = en(BeautyParams.EyeLinerStyle.class, m, "eyeLinerStyle");
        if (ls != null) e.setEyeLinerStyle(ls);
        e.setEyelash(f(m, "eyelash"));
        BeautyParams.EyelashStyle las = en(BeautyParams.EyelashStyle.class, m, "eyelashStyle");
        if (las != null) e.setEyelashStyle(las);
        e.setEyebrow(f(m, "eyebrow"));
        BeautyParams.EyebrowStyle ebs = en(BeautyParams.EyebrowStyle.class, m, "eyebrowStyle");
        if (ebs != null) e.setEyebrowStyle(ebs);
        e.setPupil(f(m, "pupil"));
        BeautyParams.PupilColor pc = en(BeautyParams.PupilColor.class, m, "pupilColor");
        if (pc != null) e.setPupilColor(pc);

        String fl = p.optString("filter", "");
        if (!fl.equals(filter)) {
            filter = fl;
            byte[] b = fl.isEmpty() ? null : asset("www/facebetter/filters/" + fl + ".fbd");
            if (b != null) e.setFilter(b); else e.clearFilter();
        }
        if (!fl.isEmpty()) e.setFilterIntensity((float) Math.max(0, Math.min(1, p.optDouble("filterIntensity", 0.8))));

        String st = p.optString("sticker", "");
        if (!st.equals(sticker)) {
            sticker = st;
            e.clearSticker();
            e.clear3DSticker();
            byte[] b = st.isEmpty() ? null : asset("www/facebetter/stickers/" + st + ".fbd");
            if (b != null && st.startsWith("3d_")) {
                if (!resource3d) {
                    byte[] pack = asset("www/facebetter/resource_3d.fbd");
                    if (pack != null) { e.addResourcePack(pack); resource3d = true; }
                }
                e.set3DSticker(b);
            } else if (b != null) {
                e.setSticker(b);
            }
        }
    }

    private byte[] asset(String path) {
        try (InputStream in = ctx.getAssets().open(path)) {
            ByteArrayOutputStream o = new ByteArrayOutputStream();
            byte[] buf = new byte[65536];
            int n;
            while ((n = in.read(buf)) > 0) o.write(buf, 0, n);
            return o.toByteArray();
        } catch (Exception e) {
            host.error("FaceBetter : fichier introuvable " + path);
            return null;
        }
    }
}
