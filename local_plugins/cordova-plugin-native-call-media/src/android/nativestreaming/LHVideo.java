package com.furthermarket.livepip;

import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.LinearGradient;
import android.graphics.Matrix;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.PointF;
import android.graphics.PorterDuff;
import android.graphics.RadialGradient;
import android.graphics.Rect;
import android.graphics.RectF;
import android.graphics.Shader;
import android.graphics.Typeface;
import android.opengl.GLES20;
import android.opengl.GLUtils;
import android.os.Handler;
import android.os.SystemClock;

import com.google.mlkit.vision.common.InputImage;
import com.google.mlkit.vision.segmentation.Segmentation;
import com.google.mlkit.vision.segmentation.SegmentationMask;
import com.google.mlkit.vision.segmentation.Segmenter;
import com.google.mlkit.vision.segmentation.selfie.SelfieSegmenterOptions;

import org.webrtc.CapturerObserver;
import org.webrtc.EglRenderer;
import org.webrtc.GlRectDrawer;
import org.webrtc.TextureBufferImpl;
import org.webrtc.VideoFrame;
import org.webrtc.VideoFrameDrawer;
import org.webrtc.YuvConverter;

import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.FloatBuffer;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.Executor;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Image du live Android (2.11.0), meme chaine que LiveHost.m, en OpenGL sur UN fil (celui de la camera) :
 *
 *   camera (Camera2, WebRTC) -> camRaw 480x854 portrait, non miroir (coupe "cover" au centre)
 *     -> effet (1.5.0 / 2.6.0) : fond detoure (ML Kit) -> matrice couleur -> luminosite x contraste -> flou
 *     -> cam = image de la camera, ou image "camera coupee" (photo de la page) / noir
 *     -> grille (1.6.0 / 2.3.0) : fond (degrade ou image du live), cases de la plus grande a la plus petite,
 *        coins arrondis 6 px, initiales des cases vides (pas de noms : la page les affiche en HTML)
 *     -> image affichee (apercu + PiP) ; cam seule envoyee a la salle mediasoup (25 images/s)
 *
 * Toutes les textures sont "a l'endroit" pour OpenGL (v = 1 en haut). Les images Android (Bitmap) sont
 * chargees ligne du haut en premier : elles sont lues retournees (flipped).
 * Les reglages venant de la page sont poses par post() sur ce fil : aucun verrou dans la chaine d'images.
 */
final class LHVideo implements CapturerObserver {

    static final int W = 480, H = 854;               // sortie (comme iOS kOutW / kOutH et le serveur)
    static final int MAX_GUESTS = 5;
    private static final int SEG_W = 256, SEG_H = 455;   // image donnee a ML Kit (son modele travaille en 256)
    private static final int POOL_MAX = 8;
    private static final long ROOM_FRAME_MS = 40;    // 25 images/s vers la salle

    // Dispositions historiques (sans setGrid), en 480x854 (kLayouts)
    static final float[][][] LAYOUTS = {
        { {0, 0, 480, 854} },
        { {48, 128, 190, 332}, {242, 128, 190, 332} },
        { {48, 128, 257, 332}, {309, 128, 123, 164}, {309, 296, 123, 164} },
        { {48, 128, 299, 332}, {351, 128, 81, 108}, {351, 240, 81, 108}, {351, 352, 81, 108} },
        { {48, 128, 255, 220}, {307, 128, 125, 108}, {307, 240, 125, 108}, {48, 352, 190, 108}, {242, 352, 190, 108} },
        { {48, 128, 255, 220}, {307, 128, 125, 108}, {307, 240, 125, 108}, {48, 352, 125, 108}, {177, 352, 126, 108}, {307, 352, 125, 108} }
    };

    // Ce que le plugin fournit (lu sur ce fil)
    interface Source {
        boolean mediaActive();                        // live ou appel en cours
        boolean callMode();                           // invite natif
        List<LHMs.Guest> guests();                    // invites du streamer (ordre d'arrivee)
        LHMs.Main main();                             // owner "main" de la salle (null : pas de salle)
        void firstFrame(int w, int h);
        void error(String message);
    }

    // Case de grille demandee par la page (setGrid / callRoom)
    static final class Plan {
        String id, name;
        float x, y, w, h;
        boolean hasRect;
        boolean camOn = true, micOn = true, isMe, isHost;   // callRoom seulement
    }

    // ------------------------------------------------------------------ objets OpenGL
    static final class Tex {
        int id, w, h;
        boolean flipped;                              // Bitmap : ligne du haut en v = 0
        Tex(int id, int w, int h, boolean flipped) { this.id = id; this.w = w; this.h = h; this.flipped = flipped; }
        void delete() { if (id != 0) GLES20.glDeleteTextures(1, new int[] { id }, 0); id = 0; }
    }

    static final class Fbo {
        final Tex tex;
        int fb;
        volatile boolean busy;                        // reserve : une image WebRTC l'utilise encore
        Fbo(int w, int h) {
            int[] t = new int[1];
            GLES20.glGenTextures(1, t, 0);
            GLES20.glBindTexture(GLES20.GL_TEXTURE_2D, t[0]);
            texParams();
            GLES20.glTexImage2D(GLES20.GL_TEXTURE_2D, 0, GLES20.GL_RGBA, w, h, 0, GLES20.GL_RGBA, GLES20.GL_UNSIGNED_BYTE, null);
            tex = new Tex(t[0], w, h, false);
            int[] f = new int[1];
            GLES20.glGenFramebuffers(1, f, 0);
            fb = f[0];
            GLES20.glBindFramebuffer(GLES20.GL_FRAMEBUFFER, fb);
            GLES20.glFramebufferTexture2D(GLES20.GL_FRAMEBUFFER, GLES20.GL_COLOR_ATTACHMENT0, GLES20.GL_TEXTURE_2D, tex.id, 0);
            GLES20.glBindFramebuffer(GLES20.GL_FRAMEBUFFER, 0);
        }
        void bind() {
            GLES20.glBindFramebuffer(GLES20.GL_FRAMEBUFFER, fb);
            GLES20.glViewport(0, 0, tex.w, tex.h);
        }
        void delete() {
            if (fb != 0) GLES20.glDeleteFramebuffers(1, new int[] { fb }, 0);
            fb = 0;
            tex.delete();
        }
    }

    private static void texParams() {
        GLES20.glTexParameteri(GLES20.GL_TEXTURE_2D, GLES20.GL_TEXTURE_MIN_FILTER, GLES20.GL_LINEAR);
        GLES20.glTexParameteri(GLES20.GL_TEXTURE_2D, GLES20.GL_TEXTURE_MAG_FILTER, GLES20.GL_LINEAR);
        GLES20.glTexParameteri(GLES20.GL_TEXTURE_2D, GLES20.GL_TEXTURE_WRAP_S, GLES20.GL_CLAMP_TO_EDGE);
        GLES20.glTexParameteri(GLES20.GL_TEXTURE_2D, GLES20.GL_TEXTURE_WRAP_T, GLES20.GL_CLAMP_TO_EDGE);
    }

    private static Tex texFromBitmap(Bitmap b) {
        int[] t = new int[1];
        GLES20.glGenTextures(1, t, 0);
        GLES20.glBindTexture(GLES20.GL_TEXTURE_2D, t[0]);
        texParams();
        GLUtils.texImage2D(GLES20.GL_TEXTURE_2D, 0, b, 0);
        return new Tex(t[0], b.getWidth(), b.getHeight(), true);
    }

    // ------------------------------------------------------------------ programmes
    private static final String VS_FULL =
            "attribute vec2 aPos; varying vec2 vUv;\n" +
            "void main(){ vUv = aPos; gl_Position = vec4(aPos * 2.0 - 1.0, 0.0, 1.0); }";

    // Une image dans une case : uDst = case (px, haut-gauche) dans une sortie uOut ; uSrc = (u gauche, v haut,
    // u droite, v bas) dans la texture ; uFlipX = miroir ; uR = rayon des coins (px). Sortie premultipliee.
    private static final String VS_TILE =
            "attribute vec2 aPos; uniform vec4 uDst; uniform vec2 uOut; uniform vec4 uSrc; uniform float uFlipX;\n" +
            "varying vec2 vUv; varying vec2 vLocal;\n" +
            "void main(){ vec2 px = uDst.xy + aPos * uDst.zw;\n" +
            "  gl_Position = vec4(px.x / uOut.x * 2.0 - 1.0, 1.0 - px.y / uOut.y * 2.0, 0.0, 1.0);\n" +
            "  float ax = uFlipX > 0.5 ? 1.0 - aPos.x : aPos.x;\n" +
            "  vUv = vec2(mix(uSrc.x, uSrc.z, ax), mix(uSrc.y, uSrc.w, aPos.y)); vLocal = aPos * uDst.zw; }";
    private static final String FS_TILE =
            "precision highp float; uniform sampler2D uTex; uniform vec2 uSize; uniform float uR;\n" +
            "varying vec2 vUv; varying vec2 vLocal;\n" +
            "void main(){ vec4 c = texture2D(uTex, vUv); float m = 1.0;\n" +
            "  if (uR > 0.0) { vec2 h = uSize * 0.5; vec2 q = abs(vLocal - h) - (h - vec2(uR));\n" +
            "    float d = length(max(q, 0.0)) - uR; m = clamp(0.5 - d, 0.0, 1.0); }\n" +
            "  gl_FragColor = c * m; }";

    // Effet : fond (masque ML Kit) -> matrice couleur + biais (borne) -> luminosite x contraste (borne)
    private static final String FS_FX =
            "precision mediump float; uniform sampler2D uCam; uniform sampler2D uBg; uniform sampler2D uMask;\n" +
            "uniform float uHasBg; uniform float uHasM; uniform float uKO; uniform mat3 uM; uniform vec3 uBias;\n" +
            "uniform float uK; uniform float uO; varying vec2 vUv;\n" +
            "void main(){ vec3 c = texture2D(uCam, vUv).rgb;\n" +
            "  if (uHasBg > 0.5) { vec2 fu = vec2(vUv.x, 1.0 - vUv.y); float m = texture2D(uMask, fu).r;\n" +
            "    c = mix(texture2D(uBg, fu).rgb, c, m); }\n" +
            "  if (uHasM > 0.5) { c = clamp(uM * c + uBias, 0.0, 1.0); if (uKO > 0.5) c = clamp(c * uK + vec3(uO), 0.0, 1.0); }\n" +
            "  gl_FragColor = vec4(c, 1.0); }";

    // Flou gaussien en deux passes (horizontal puis vertical)
    private static final String FS_BLUR =
            "precision mediump float; uniform sampler2D uTex; uniform vec2 uDir; uniform float uSigma; varying vec2 vUv;\n" +
            "void main(){ vec3 acc = vec3(0.0); float ws = 0.0; float st = max(1.0, uSigma / 3.0);\n" +
            "  for (int i = -6; i <= 6; i++) { float x = float(i) * st; float w = exp(-(x * x) / (2.0 * uSigma * uSigma));\n" +
            "    acc += texture2D(uTex, vUv + uDir * x).rgb * w; ws += w; }\n" +
            "  gl_FragColor = vec4(acc / ws, 1.0); }";

    // Lissage beaute : filtre bilateral (garde les contours : yeux, bouche, cheveux) applique seulement sur la peau
    // (teinte YCbCr), puis peau un peu eclaircie. uAmt 0..1.
    private static final String FS_BEAUTY =
            "precision mediump float; uniform sampler2D uTex; uniform vec2 uPx; uniform float uAmt; varying vec2 vUv;\n" +
            "void main(){ vec3 c = texture2D(uTex, vUv).rgb; vec3 acc = c; float ws = 1.0;\n" +
            "  for (int r = 1; r <= 3; r++) { float rad = float(r) * 2.5; float sw = exp(-float(r * r) / 8.0);\n" +
            "    for (int a = 0; a < 8; a++) { float t = float(a) * 0.7853982 + float(r) * 0.39;\n" +
            "      vec3 s = texture2D(uTex, vUv + vec2(cos(t), sin(t)) * rad * uPx).rgb; vec3 d = s - c;\n" +
            "      float w = sw * exp(-dot(d, d) * 60.0); acc += s * w; ws += w; } }\n" +
            "  vec3 sm = acc / ws;\n" +
            "  float y = dot(c, vec3(0.299, 0.587, 0.114)); float cb = (c.b - y) * 0.564; float cr = (c.r - y) * 0.713;\n" +
            "  float skin = clamp(1.0 - length(vec2(cr - 0.09, cb + 0.07)) * 9.0, 0.0, 1.0) * smoothstep(0.12, 0.3, y);\n" +
            "  float k = uAmt * skin; vec3 o = mix(c, sm, min(1.0, k * 1.15));\n" +
            "  o = o + (vec3(1.0) - o) * 0.10 * k;\n" +
            "  gl_FragColor = vec4(o, 1.0); }";

    private int progTile, progFx, progBlur, progBeauty;
    private FloatBuffer quad;

    // ------------------------------------------------------------------ etat (ce fil seulement)
    private final Handler gl;
    private final Source src;
    private VideoFrameDrawer drawer;
    private GlRectDrawer rect;
    private YuvConverter yuv;
    private Fbo camRaw, fxA, fxB, fxOut, segFbo;
    private boolean camHasImage;                       // camRaw contient une image
    private final List<Fbo> pool = new ArrayList<>();
    private Tex black, gradient, gridBg, offTex, bgTex, maskTex, overlayTex;
    private String overlayKey;
    private final Map<LHMs.Sink, TileCache> tileCache = new HashMap<>();
    private static final class TileCache { Fbo fbo; VideoFrame shown; }

    // reglages (poses par post())
    private boolean front = true, camOn = true, micOn = true;
    private float[] fxM, fxBias;                       // null : pas de matrice
    private float fxK = 1, fxO, fxBlur, fxSmooth;
    private Fbo fxS;                                   // image lissee (beaute)
    private boolean bgOn;

    // DeepAR (LHDeepAR) : camRaw lu a l'endroit (dpRead) -> DeepAR -> image rendue (dpTex) -> dpFbo a l'endroit.
    // Tant que DeepAR n'a rien rendu, la camera passe telle quelle.
    private volatile LHDeepAR deepar;
    private Fbo dpRead, dpFbo;
    private Tex dpTex, camRawUpsideDown;
    private boolean dpHas;
    private Tex testFace;

    // FaceBetter (LHFaceBetter) : beaute appliquee a camRaw avant DeepAR (null : arrete)
    private LHFaceBetter fbx;
    private final Tex fbOut = new Tex(0, W, H, false);
    private Fbo fbIn;                                  // camRaw retournee (ligne du haut en premier) si fbx.flip

    // Accessoires 3D maison (LHFace3D) : suivi MediaPipe sur camRaw reduite (f3Fbo), puis dessin dans camRaw
    private LHFace3D face3d;
    private Fbo f3Fbo;
    private ByteBuffer f3Px;
    private Bitmap f3Bmp;
    private static final int F3_W = 256, F3_H = 455;    // meme cadrage que camRaw (480x854)

    private List<Plan> gridPlan;                      // setGrid (streamer)
    private boolean gridForced;
    private List<Plan> callPeers;                      // callRoom (invite natif)

    // sortie
    private volatile EglRenderer display;              // apercu (TextureView) : aussi ce que montre le PiP
    private volatile boolean displayMirror;
    private volatile boolean mixing;                   // la grille est affichee (lu par le plugin)
    private long lastCameraMs, lastRoomMs;
    private boolean firstSent, released;

    // detourage
    private Segmenter segmenter;
    private boolean segBusy, segErrorReported;
    private int segGen;
    private final Executor glExec;

    LHVideo(Handler gl, Source src) {
        this.gl = gl;
        this.src = src;
        this.glExec = new Executor() { @Override public void execute(Runnable r) { LHVideo.this.gl.post(r); } };
        post(new Runnable() { @Override public void run() { init(); } });
    }

    // Toute demande de la page passe par ici : une erreur est signalee, jamais un arret de l'app
    void post(final Runnable r) {
        gl.post(new Runnable() { @Override public void run() {
            try { r.run(); } catch (Throwable e) { src.error("Image : " + e.getMessage()); }
        } });
    }

    boolean isMixing() { return mixing; }

    // ================================================================== mise en place (fil OpenGL)

    // Une erreur OpenGL ici ne doit jamais fermer l'app : elle est signalee a la page, la camera reste noire
    private void init() {
        try { initGl(); }
        catch (Throwable e) {
            released = true;
            src.error("OpenGL : " + e.getMessage());
        }
    }

    private void initGl() {
        // Images I420 recues (invites) : lignes de largeur quelconque (ex. 135 px de couleur pour une video 270 px).
        // WebRTC (VideoFrameDrawer) les envoie avec glTexImage2D sans regler l'alignement : avec 4 (valeur par defaut)
        // le pilote lit au-dela de l'image -> SIGSEGV (vu sur GPU Mali). Ses afficheurs (EglRenderer) mettent 1 : pareil ici.
        GLES20.glPixelStorei(GLES20.GL_UNPACK_ALIGNMENT, 1);
        drawer = new VideoFrameDrawer();
        rect = new GlRectDrawer();
        yuv = new YuvConverter();
        progTile = program(VS_TILE, FS_TILE);
        progFx = program(VS_FULL, FS_FX);
        progBlur = program(VS_FULL, FS_BLUR);
        progBeauty = program(VS_FULL, FS_BEAUTY);
        float[] q = { 0, 0, 1, 0, 0, 1, 1, 1 };
        quad = ByteBuffer.allocateDirect(q.length * 4).order(ByteOrder.nativeOrder()).asFloatBuffer();
        quad.put(q).position(0);
        camRaw = new Fbo(W, H);
        // noir (1 px) et degrade facon TikTok autour des cases (#1d1236 en haut -> #0a0a14 en bas)
        Bitmap b = Bitmap.createBitmap(1, 1, Bitmap.Config.ARGB_8888);
        b.eraseColor(Color.BLACK);
        black = texFromBitmap(b);
        b.recycle();
        Bitmap g = Bitmap.createBitmap(W, H, Bitmap.Config.ARGB_8888);
        Paint p = new Paint();
        p.setShader(new LinearGradient(0, 0, 0, H, 0xFF1D1236, 0xFF0A0A14, Shader.TileMode.CLAMP));
        new Canvas(g).drawRect(0, 0, W, H, p);
        gradient = texFromBitmap(g);
        g.recycle();
        tick.run();
    }

    private static int program(String vs, String fs) {
        int v = shader(GLES20.GL_VERTEX_SHADER, vs), f = shader(GLES20.GL_FRAGMENT_SHADER, fs);
        int p = GLES20.glCreateProgram();
        GLES20.glAttachShader(p, v);
        GLES20.glAttachShader(p, f);
        GLES20.glBindAttribLocation(p, 0, "aPos");
        GLES20.glLinkProgram(p);
        int[] ok = new int[1];
        GLES20.glGetProgramiv(p, GLES20.GL_LINK_STATUS, ok, 0);
        if (ok[0] == 0) throw new RuntimeException("programme OpenGL : " + GLES20.glGetProgramInfoLog(p));
        GLES20.glDeleteShader(v);
        GLES20.glDeleteShader(f);
        return p;
    }

    private static int shader(int type, String code) {
        int s = GLES20.glCreateShader(type);
        GLES20.glShaderSource(s, code);
        GLES20.glCompileShader(s);
        int[] ok = new int[1];
        GLES20.glGetShaderiv(s, GLES20.GL_COMPILE_STATUS, ok, 0);
        if (ok[0] == 0) throw new RuntimeException("shader OpenGL : " + GLES20.glGetShaderInfoLog(s));
        return s;
    }

    // Tout est libere (fin de l'apercu). A appeler par post()
    void releaseGl() {
        released = true;
        gl.removeCallbacks(tick);
        for (TileCache c : tileCache.values()) { if (c.fbo != null) c.fbo.delete(); }
        tileCache.clear();
        for (Fbo f : pool) f.delete();
        pool.clear();
        dropFace3D(camRaw != null ? camRaw.fb : 0);
        for (Fbo f : new Fbo[] { camRaw, fxA, fxB, fxOut, segFbo, fxS }) if (f != null) f.delete();
        camRaw = fxA = fxB = fxOut = segFbo = fxS = null;
        dropDeepAR();
        if (fbx != null) { fbx.release(); fbx = null; }
        if (fbIn != null) { fbIn.delete(); fbIn = null; }
        for (Tex t : new Tex[] { black, gradient, gridBg, offTex, bgTex, maskTex, overlayTex, testFace }) if (t != null) t.delete();
        testFace = null;
        black = gradient = gridBg = offTex = bgTex = maskTex = overlayTex = null;
        if (progTile != 0) GLES20.glDeleteProgram(progTile);
        if (progFx != 0) GLES20.glDeleteProgram(progFx);
        if (progBlur != 0) GLES20.glDeleteProgram(progBlur);
        if (progBeauty != 0) GLES20.glDeleteProgram(progBeauty);
        progTile = progFx = progBlur = progBeauty = 0;
        if (drawer != null) drawer.release();
        if (rect != null) rect.release();
        if (yuv != null) yuv.release();
        if (segmenter != null) { segmenter.close(); segmenter = null; }
    }

    // ================================================================== reglages (appeles par post())

    void setDisplay(EglRenderer r) { display = r; if (r != null) r.setMirror(displayMirror); }

    void setFront(boolean f) { front = f; }

    void setMicOn(boolean on) { micOn = on; }

    void setCamOn(boolean on) {
        camOn = on;
        if (!on) produce(SystemClock.elapsedRealtime(), true);   // image tout de suite (sans attendre la camera)
    }

    // setEffect : m = 9 nombres (ligne par ligne) ou null ; k = luminosite x contraste ; blur en px CSS
    void setEffect(float[] m, float[] bias, float k, float o, float blur, float smooth) {
        fxSmooth = Math.max(0, Math.min(1, smooth));
        fxM = m;
        fxBias = bias;
        fxK = k;
        fxO = o;
        fxBlur = Math.max(0, blur);
    }

    // Fond (deja recadre en 480x854) ou null ; un nouveau fond repart d'une sequence ML Kit neuve
    void setBackground(Bitmap b) {
        if (bgTex != null) { bgTex.delete(); bgTex = null; }
        resetSegmentation();
        if (b != null) { bgTex = texFromBitmap(b); b.recycle(); }
        bgOn = bgTex != null;
    }

    void setOffImage(Bitmap b) {
        if (offTex != null) { offTex.delete(); offTex = null; }
        if (b != null) { offTex = texFromBitmap(b); b.recycle(); }
    }

    void setGridBackground(Bitmap b) {
        if (gridBg != null) { gridBg.delete(); gridBg = null; }
        if (b != null) { gridBg = texFromBitmap(b); b.recycle(); }
    }

    void setGrid(List<Plan> plan, boolean forced) {
        gridPlan = plan != null && !plan.isEmpty() ? plan : null;
        gridForced = forced && gridPlan != null;
    }

    void setCallPeers(List<Plan> peers) { callPeers = peers; }

    // Fin du live / de l'appel : grille et fond du live oublies
    void resetLive() {
        gridPlan = null;
        gridForced = false;
        callPeers = null;
        setGridBackground(null);
        for (TileCache c : tileCache.values()) { if (c.fbo != null) c.fbo.delete(); if (c.shown != null) c.shown.release(); }
        tileCache.clear();
    }

    // Arret de la camera : effet, fond et image oublies (la page les renvoie au prochain apercu)
    void resetCamera() {
        fxM = fxBias = null;
        fxBlur = 0;
        fxSmooth = 0;
        setBackground(null);
        camHasImage = false;
        firstSent = false;
        camOn = true;
    }

    // ================================================================== DeepAR (fil OpenGL)

    // LiveHost branche / debranche DeepAR (null : arret). Le moteur DeepAR vit sur le fil principal.
    void setDeepAR(LHDeepAR d) {
        deepar = d;
        if (d == null) dropDeepAR();
    }

    private void dropDeepAR() {
        dpHas = false;
        for (Fbo f : new Fbo[] { dpRead, dpFbo }) if (f != null) f.delete();
        dpRead = dpFbo = null;
        if (dpTex != null) dpTex.delete();
        dpTex = null;
        camRawUpsideDown = null;                      // meme texture que camRaw : jamais supprimee ici
    }

    // Image donnee a DeepAR : camRaw retournee pour que glReadPixels livre la ligne du haut en premier
    private void feedDeepAR() {
        LHDeepAR d = deepar;
        if (d == null) return;
        java.nio.ByteBuffer b = d.nextInput();
        if (b == null) return;                        // pas pret, ou DeepAR a deja assez d'images en attente
        if (dpRead == null) dpRead = new Fbo(W, H);
        if (camRawUpsideDown == null || camRawUpsideDown.id != camRaw.tex.id) camRawUpsideDown = new Tex(camRaw.tex.id, W, H, true);
        copy(camRawUpsideDown, dpRead);
        b.position(0);
        GLES20.glReadPixels(0, 0, W, H, GLES20.GL_RGBA, GLES20.GL_UNSIGNED_BYTE, b);
        b.position(0);
        d.receive(b, W, H);
    }

    // Image rendue par DeepAR (RGBA, ligne du haut en premier, sans marge) ; done rend le tampon a LHDeepAR
    void deeparFrame(final java.nio.ByteBuffer rgba, final Runnable done) {
        post(new Runnable() { @Override public void run() {
            try {
                if (released || deepar == null || camRaw == null) return;
                if (dpTex == null) {
                    int[] t = new int[1];
                    GLES20.glGenTextures(1, t, 0);
                    dpTex = new Tex(t[0], W, H, true);
                    GLES20.glBindTexture(GLES20.GL_TEXTURE_2D, t[0]);
                    texParams();
                    GLES20.glTexImage2D(GLES20.GL_TEXTURE_2D, 0, GLES20.GL_RGBA, W, H, 0, GLES20.GL_RGBA, GLES20.GL_UNSIGNED_BYTE, rgba);
                } else {
                    GLES20.glBindTexture(GLES20.GL_TEXTURE_2D, dpTex.id);
                    GLES20.glTexSubImage2D(GLES20.GL_TEXTURE_2D, 0, 0, 0, W, H, GLES20.GL_RGBA, GLES20.GL_UNSIGNED_BYTE, rgba);
                }
                if (dpFbo == null) dpFbo = new Fbo(W, H);
                copy(dpTex, dpFbo);
                GLES20.glBindFramebuffer(GLES20.GL_FRAMEBUFFER, 0);
                dpHas = true;
            } finally {
                done.run();
            }
        } });
    }

    // FaceBetter : reglages complets (null : moteur arrete et libere)
    void setFaceBetter(final android.content.Context ctx, final LHFaceBetter.Host host, final org.json.JSONObject p) {
        post(new Runnable() { @Override public void run() {
            if (released) return;
            if (p == null) { if (fbx != null) { fbx.release(); fbx = null; } return; }
            if (fbx == null) fbx = new LHFaceBetter(ctx, host);
            fbx.set(p);
        } });
    }

    // Accessoire 3D : www/face3d/<model>.glb (vide : arrete, MediaPipe et modele liberes)
    void setFace3D(final android.content.Context ctx, final LHFace3D.Host host, final String model) {
        post(new Runnable() { @Override public void run() {
            if (released) return;
            if (model == null || model.isEmpty()) { dropFace3D(camRaw != null ? camRaw.fb : 0); return; }
            if (face3d == null) face3d = new LHFace3D(ctx, host);
            face3d.setModel(model);
        } });
    }

    private void dropFace3D(int fb) {
        if (face3d != null) { face3d.release(fb); face3d = null; }
        if (f3Fbo != null) { f3Fbo.delete(); f3Fbo = null; }
        if (f3Bmp != null) { f3Bmp.recycle(); f3Bmp = null; }
        f3Px = null;
    }

    // camRaw (sans l'accessoire) -> image reduite a l'endroit pour MediaPipe, puis accessoire dessine dans camRaw
    private void face3dFrame() {
        if (face3d.wantsFrame()) {
            if (f3Fbo == null) {
                f3Fbo = new Fbo(F3_W, F3_H);
                f3Px = ByteBuffer.allocateDirect(F3_W * F3_H * 4).order(ByteOrder.nativeOrder());
                f3Bmp = Bitmap.createBitmap(F3_W, F3_H, Bitmap.Config.ARGB_8888);
            }
            // dessinee la tete en bas : glReadPixels lit du bas vers le haut -> Bitmap a l'endroit (comme requestMask)
            f3Fbo.bind();
            GLES20.glDisable(GLES20.GL_BLEND);
            drawTile(camRaw.tex, 0, 0, F3_W, F3_H, F3_W, F3_H, 0, 0, 1, 1, false, 0);
            f3Px.position(0);
            GLES20.glReadPixels(0, 0, F3_W, F3_H, GLES20.GL_RGBA, GLES20.GL_UNSIGNED_BYTE, f3Px);
            f3Px.position(0);
            f3Bmp.copyPixelsFromBuffer(f3Px);
            face3d.detect(f3Bmp);
        }
        face3d.draw(camRaw.fb, W, H);
    }

    // Essai des effets sans personne devant la camera : image fixe (null : camera normale)
    void setTestFace(final Bitmap b) {
        post(new Runnable() { @Override public void run() {
            if (testFace != null) { testFace.delete(); testFace = null; }
            if (b != null && !released) { testFace = texFromBitmap(b); b.recycle(); }
        } });
    }

    // Image camera de depart de la chaine : rendu DeepAR, sinon la camera
    private Tex camSrc() {
        return deepar != null && dpHas && dpFbo != null ? dpFbo.tex : camRaw.tex;
    }

    // grille montree meme seul (disposition a places fixes)
    private boolean gridShown() { return gridForced && gridPlan != null && !gridPlan.isEmpty(); }

    // ================================================================== images camera (fil OpenGL)

    @Override public void onCapturerStarted(boolean ok) { if (!ok) src.error("Caméra : démarrage impossible"); }
    @Override public void onCapturerStopped() { }

    @Override
    public void onFrameCaptured(VideoFrame f) {
        if (released || camRaw == null) return;
        try {
            if (!firstSent) {
                firstSent = true;
                src.firstFrame(f.getRotatedWidth(), f.getRotatedHeight());
            }
            long now = SystemClock.elapsedRealtime();
            lastCameraMs = now;
            drawCamera(f);
            produce(now, false);
        } catch (Throwable e) {
            src.error("Image : " + e.getMessage());
        }
    }

    // Camera (texture du capteur, tournee) -> camRaw 480x854 a l'endroit, coupee au centre comme "cover"
    private void drawCamera(VideoFrame f) {
        VideoFrame.Buffer b = f.getBuffer();
        int rot = f.getRotation(), bw = b.getWidth(), bh = b.getHeight();
        boolean side = rot % 180 != 0;
        int uw = side ? bh : bw, uh = side ? bw : bh;
        float a = W / (float) H;
        int cw, ch;
        if (uw / (float) uh > a) { ch = uh; cw = Math.round(uh * a); } else { cw = uw; ch = Math.round(uw / a); }
        int cbw = side ? ch : cw, cbh = side ? cw : ch;
        cbw = Math.min(bw, cbw);
        cbh = Math.min(bh, cbh);
        VideoFrame.Buffer c = b.cropAndScale((bw - cbw) / 2, (bh - cbh) / 2, cbw, cbh, cbw, cbh);
        VideoFrame cf = new VideoFrame(c, rot, f.getTimestampNs());
        camRaw.bind();
        GLES20.glDisable(GLES20.GL_BLEND);
        drawer.drawFrame(cf, rect, null, 0, 0, W, H);
        if (testFace != null) copy(testFace, camRaw);
        if (fbx != null) {
            int in = camRaw.tex.id;
            boolean flip = fbx.flip;
            if (flip) {
                if (fbIn == null) fbIn = new Fbo(W, H);
                copy(new Tex(camRaw.tex.id, W, H, true), fbIn);
                in = fbIn.tex.id;
            }
            int out = fbx.process(in, W, H);
            if (out != 0) { fbOut.id = out; fbOut.flipped = flip; copy(fbOut, camRaw); fbOut.id = 0; }
        }
        if (face3d != null) face3dFrame();
        feedDeepAR();
        cf.release();
        camHasImage = true;
    }

    // Si la camera ne livre plus (arriere-plan, camera prise...), la derniere image (ou le noir) est repetee
    // 15 fois/s pour que la salle, la grille et la PiP continuent (fillerTick)
    private final Runnable tick = new Runnable() {
        @Override public void run() {
            if (released) return;
            try {
                long now = SystemClock.elapsedRealtime();
                if (src.mediaActive() && now - lastCameraMs >= 250) {
                    LHMs.Main m = src.main();
                    boolean toRoom = m != null && m.sending;
                    boolean others = src.callMode() || !src.guests().isEmpty();
                    if (toRoom || others || gridShown()) produce(now, true);
                }
            } catch (Exception e) {
                src.error("Image : " + e.getMessage());
            }
            gl.postDelayed(this, 66);
        }
    };

    // L'image de la camera (avec effet) ou celle "camera coupee" -> grille eventuelle -> apercu / PiP / salle
    private void produce(long now, boolean filler) {
        if (released || camRaw == null) return;
        Tex cam;
        if (!camOn) cam = offTex != null ? offTex : black;
        else if (!camHasImage) cam = black;
        else cam = filler && fxOut != null && fxOn() ? fxOut.tex : (filler ? camSrc() : applyEffect());

        boolean active = src.mediaActive();
        boolean callMode = src.callMode();
        List<LHMs.Guest> gs = src.guests();
        boolean mix = active && (callMode ? callPeers != null && !callPeers.isEmpty() : (!gs.isEmpty() || gridShown()));
        LHMs.Main m = src.main();
        boolean toRoom = active && m != null && m.sending && now - lastRoomMs >= ROOM_FRAME_MS;

        Fbo shownFbo = null, camFbo = null;
        if (mix) {
            shownFbo = acquire();
            if (shownFbo != null) composeGrid(shownFbo, cam, gs, callMode, m);
        }
        if (!mix || toRoom) {
            camFbo = acquire();
            if (camFbo != null) copy(cam, camFbo);
        }
        GLES20.glBindFramebuffer(GLES20.GL_FRAMEBUFFER, 0);
        GLES20.glFinish();                             // images lues par d'autres contextes (encodeur, apercu)

        boolean wasMixing = mixing;
        mixing = mix && shownFbo != null;
        boolean mirror = front && !mixing && camOn;     // apercu en miroir (camera avant), jamais la grille ni la photo
        EglRenderer r = display;
        if (r != null && (mirror != displayMirror || wasMixing != mixing)) r.setMirror(mirror);
        displayMirror = mirror;

        long ts = System.nanoTime();
        VideoFrame camFrame = camFbo != null ? frameOf(camFbo, ts) : null;
        VideoFrame shown = mixing ? frameOf(shownFbo, ts) : camFrame;
        if (r != null && shown != null) r.onFrame(shown);
        if (toRoom && camFrame != null) { m.sendFrame(camFrame); lastRoomMs = now; }
        if (camFrame != null) camFrame.release();
        if (mixing) shown.release();
        else if (shownFbo != null) shownFbo.busy = false;
    }

    private boolean fxOn() { return fxM != null || fxBlur > 0 || bgOn || fxSmooth > 0; }

    // Image d'un tampon de la reserve : rendu a la reserve quand plus personne ne l'utilise
    private VideoFrame frameOf(final Fbo f, long ts) {
        TextureBufferImpl b = new TextureBufferImpl(W, H, VideoFrame.TextureBuffer.Type.RGB, f.tex.id, new Matrix(), gl, yuv,
                new Runnable() { @Override public void run() { f.busy = false; } });
        return new VideoFrame(b, 0, ts);
    }

    private Fbo acquire() {
        for (Fbo f : pool) if (!f.busy) { f.busy = true; return f; }
        if (pool.size() >= POOL_MAX) return null;     // tout est encore utilise : image sautee
        Fbo f = new Fbo(W, H);
        f.busy = true;
        pool.add(f);
        return f;
    }

    // ================================================================== effet (2.6.0 : fond -> couleurs -> flou)

    private Tex applyEffect() {
        if (!fxOn()) return camSrc();
        if (fxOut == null) { fxA = new Fbo(W, H); fxB = new Fbo(W, H); fxOut = new Fbo(W, H); }
        boolean bg = bgOn && bgTex != null;
        if (bg) requestMask();
        boolean maskReady = bg && maskTex != null;
        boolean blur = fxBlur > 0;
        // 1 + 2 : fond (tant qu'aucun masque n'est pret : camera telle quelle) puis couleurs
        Fbo first = blur ? fxA : fxOut;
        first.bind();
        GLES20.glDisable(GLES20.GL_BLEND);
        GLES20.glUseProgram(progFx);
        Tex src = camSrc();
        if (fxSmooth > 0) {                            // 0 : lissage beaute sur la peau
            if (fxS == null) fxS = new Fbo(W, H);
            fxS.bind();
            GLES20.glDisable(GLES20.GL_BLEND);
            GLES20.glUseProgram(progBeauty);
            bindTex(progBeauty, "uTex", 0, src.id);
            GLES20.glUniform2f(loc(progBeauty, "uPx"), 1f / W, 1f / H);
            GLES20.glUniform1f(loc(progBeauty, "uAmt"), fxSmooth);
            drawQuad(progBeauty);
            src = fxS.tex;
            first.bind();
            GLES20.glUseProgram(progFx);
        }
        bindTex(progFx, "uCam", 0, src.id);
        bindTex(progFx, "uBg", 1, maskReady ? bgTex.id : black.id);
        bindTex(progFx, "uMask", 2, maskReady ? maskTex.id : black.id);
        GLES20.glUniform1f(loc(progFx, "uHasBg"), maskReady ? 1 : 0);
        GLES20.glUniform1f(loc(progFx, "uHasM"), fxM != null ? 1 : 0);
        GLES20.glUniform1f(loc(progFx, "uKO"), (fxK != 1 || fxO != 0) ? 1 : 0);
        if (fxM != null) {
            float[] cm = new float[9];                 // colonnes (OpenGL) <- lignes (page)
            for (int r = 0; r < 3; r++) for (int c = 0; c < 3; c++) cm[c * 3 + r] = fxM[r * 3 + c];
            GLES20.glUniformMatrix3fv(loc(progFx, "uM"), 1, false, cm, 0);
            GLES20.glUniform3f(loc(progFx, "uBias"), fxBias[0], fxBias[1], fxBias[2]);
        }
        GLES20.glUniform1f(loc(progFx, "uK"), fxK);
        GLES20.glUniform1f(loc(progFx, "uO"), fxO);
        drawQuad(progFx);
        if (!blur) return fxOut.tex;
        // 3 : flou, px CSS de la page rapportes a un cote de 360 px (comme iOS et les appels)
        float sigma = Math.max(0.5f, fxBlur * Math.min(W, H) / 360f);
        blurPass(fxA, fxB, 1f / W, 0, sigma);
        blurPass(fxB, fxOut, 0, 1f / H, sigma);
        return fxOut.tex;
    }

    private void blurPass(Fbo in, Fbo out, float dx, float dy, float sigma) {
        out.bind();
        GLES20.glUseProgram(progBlur);
        bindTex(progBlur, "uTex", 0, in.tex.id);
        GLES20.glUniform2f(loc(progBlur, "uDir"), dx, dy);
        GLES20.glUniform1f(loc(progBlur, "uSigma"), sigma);
        drawQuad(progBlur);
    }

    // ================================================================== detourage (ML Kit, 1.5.1)

    private void resetSegmentation() {
        segGen++;
        if (maskTex != null) { maskTex.delete(); maskTex = null; }
        segBusy = false;
        if (segmenter != null) { segmenter.close(); segmenter = null; }
    }

    // Un seul detourage a la fois : chaque image utilise le dernier masque pret. Mode "flux" : ML Kit lisse
    // le masque d'une image a l'autre (comme VNSequenceRequestHandler sur iOS)
    private void requestMask() {
        if (segBusy) return;
        segBusy = true;
        try {
            if (segmenter == null) {
                segmenter = Segmentation.getClient(new SelfieSegmenterOptions.Builder()
                        .setDetectorMode(SelfieSegmenterOptions.STREAM_MODE).build());
            }
            if (segFbo == null) segFbo = new Fbo(SEG_W, SEG_H);
            // image dessinee la tete en bas : glReadPixels lit du bas vers le haut -> Bitmap a l'endroit
            segFbo.bind();
            GLES20.glDisable(GLES20.GL_BLEND);
            drawTile(camRaw.tex, 0, 0, SEG_W, SEG_H, SEG_W, SEG_H, 0, 0, 1, 1, false, 0);
            ByteBuffer px = ByteBuffer.allocateDirect(SEG_W * SEG_H * 4).order(ByteOrder.nativeOrder());
            GLES20.glReadPixels(0, 0, SEG_W, SEG_H, GLES20.GL_RGBA, GLES20.GL_UNSIGNED_BYTE, px);
            Bitmap bmp = Bitmap.createBitmap(SEG_W, SEG_H, Bitmap.Config.ARGB_8888);
            px.position(0);
            bmp.copyPixelsFromBuffer(px);
            final int gen = segGen;
            final Segmenter s = segmenter;
            s.process(InputImage.fromBitmap(bmp, 0))
                .addOnSuccessListener(glExec, new com.google.android.gms.tasks.OnSuccessListener<SegmentationMask>() {
                    @Override public void onSuccess(SegmentationMask m) {
                        if (gen == segGen && !released && bgOn) uploadMask(m);
                        if (gen == segGen) segBusy = false;
                    }
                })
                .addOnFailureListener(glExec, new com.google.android.gms.tasks.OnFailureListener() {
                    @Override public void onFailure(Exception e) {
                        if (gen == segGen) segBusy = false;
                        if (!segErrorReported) { segErrorReported = true; src.error("Detourage : " + e.getMessage()); }
                    }
                });
        } catch (Exception e) {
            segBusy = false;
            if (!segErrorReported) { segErrorReported = true; src.error("Detourage : " + e.getMessage()); }
        }
    }

    // Masque (confiance 0..1 par pixel, ligne du haut en premier) -> texture en niveaux de gris
    private void uploadMask(SegmentationMask m) {
        int w = m.getWidth(), h = m.getHeight();
        ByteBuffer fb = m.getBuffer();
        fb.rewind();
        FloatBuffer f = fb.order(ByteOrder.nativeOrder()).asFloatBuffer();
        ByteBuffer bytes = ByteBuffer.allocateDirect(w * h);
        for (int i = 0; i < w * h && f.hasRemaining(); i++) {
            float v = f.get();
            bytes.put((byte) Math.round(Math.max(0f, Math.min(1f, v)) * 255));
        }
        bytes.position(0);
        if (maskTex == null || maskTex.w != w || maskTex.h != h) {
            if (maskTex != null) maskTex.delete();
            int[] t = new int[1];
            GLES20.glGenTextures(1, t, 0);
            maskTex = new Tex(t[0], w, h, true);
        }
        GLES20.glBindTexture(GLES20.GL_TEXTURE_2D, maskTex.id);
        texParams();
        GLES20.glPixelStorei(GLES20.GL_UNPACK_ALIGNMENT, 1);   // reste a 1 pour tout le fil (voir initGl)
        GLES20.glTexImage2D(GLES20.GL_TEXTURE_2D, 0, GLES20.GL_LUMINANCE, w, h, 0, GLES20.GL_LUMINANCE, GLES20.GL_UNSIGNED_BYTE, bytes);
    }

    // ================================================================== grille (1.6.0 / 2.3.0 / 2.5.0)

    private static final class Tile {
        String name = "";
        boolean isHost, hasVideo, micOff, mirror;
        float x, y, w, h;
        Tex tex;
    }

    private void composeGrid(Fbo out, Tex cam, List<LHMs.Guest> gs, boolean callMode, LHMs.Main room) {
        List<Tile> tiles = new ArrayList<>();
        Set<LHMs.Sink> used = new HashSet<>();
        boolean rounded = true;
        if (callMode) {
            // Invite natif (1.9.0) : sa grille, dans l'ordre du streamer ; sa case = sa camera, les autres = recues
            List<Plan> peers = callPeers;
            boolean planned = false;
            for (Plan p : peers) if (p.hasRect) { planned = true; break; }
            int n = planned ? peers.size() : Math.min(peers.size(), MAX_GUESTS + 1);
            for (int i = 0; i < n; i++) {
                Plan p = peers.get(i);
                if (planned && !p.hasRect) continue;
                Tile t = new Tile();
                if (planned) { t.x = p.x; t.y = p.y; t.w = p.w; t.h = p.h; }
                else { float[] l = LAYOUTS[n - 1][i]; t.x = l[0]; t.y = l[1]; t.w = l[2]; t.h = l[3]; }
                t.isHost = p.isHost;                       // comme le live : pas de nom sur le streamer
                t.name = p.isHost ? "" : (p.name != null ? p.name : "?");
                if (p.isMe) {
                    t.tex = cam;
                    t.micOff = !micOn;
                    t.mirror = front && camOn;             // ma case en camera avant = miroir (affichage seul)
                } else if (room != null) {
                    LHMs.Sink s = room.sinkForPeer(p.id);
                    t.tex = remoteTex(s, used);
                }
                if (t.tex == null && p.isHost) t.name = p.name != null ? p.name : "";   // case vide du streamer : son initiale
                t.hasVideo = t.tex != null;
                tiles.add(t);
            }
        } else if (gridPlan != null) {
            // 2.3.0 : cases envoyees par la page (memes que le serveur et les etiquettes HTML). Case 0 = streamer
            List<Plan> plan = gridPlan;
            for (int i = 0; i < plan.size(); i++) {
                Plan e = plan.get(i);
                Tile t = new Tile();
                t.x = e.x; t.y = e.y; t.w = e.w; t.h = e.h;
                if (i == 0) { t.isHost = true; t.tex = cam; }
                else {
                    LHMs.Guest g = guestById(gs, e.id);   // pas encore connecte : case avec son initiale
                    t.name = g != null ? g.name : e.name;
                    if (t.name == null || t.name.isEmpty()) t.name = "?";
                    t.micOff = g != null && !g.micOn;
                    t.tex = g != null ? remoteTex(g.sink, used) : null;
                }
                t.hasVideo = t.tex != null;
                tiles.add(t);
            }
        } else {
            // Sans setGrid (ancienne page) : disposition historique, invites par ordre d'arrivee, coins carres
            rounded = false;
            int n = Math.min(gs.size(), MAX_GUESTS) + 1;
            for (int i = 0; i < n; i++) {
                float[] l = LAYOUTS[n - 1][i];
                Tile t = new Tile();
                t.x = l[0]; t.y = l[1]; t.w = l[2]; t.h = l[3];
                if (i == 0) { t.isHost = true; t.tex = cam; }
                else {
                    LHMs.Guest g = gs.get(i - 1);
                    t.name = g.name != null ? g.name : "?";
                    t.micOff = !g.micOn;
                    t.tex = remoteTex(g.sink, used);
                }
                t.hasVideo = t.tex != null;
                tiles.add(t);
            }
        }
        // images des invites qui ne sont plus dans la grille : oubliees
        for (LHMs.Sink s : new ArrayList<>(tileCache.keySet())) {
            if (used.contains(s)) continue;
            TileCache c = tileCache.remove(s);
            if (c.fbo != null) c.fbo.delete();
            if (c.shown != null) c.shown.release();
        }

        out.bind();
        GLES20.glDisable(GLES20.GL_BLEND);
        Tex bg = gridBg != null ? gridBg : gradient;   // 2.8.0 : fond du live choisi par le streamer
        drawTile(bg, 0, 0, W, H, W, H, 0, bg.flipped ? 0 : 1, 1, bg.flipped ? 1 : 0, false, 0);
        GLES20.glEnable(GLES20.GL_BLEND);
        GLES20.glBlendFunc(GLES20.GL_ONE, GLES20.GL_ONE_MINUS_SRC_ALPHA);
        List<Tile> order = new ArrayList<>(tiles);
        if (rounded) {
            // 2.5.0 : de la plus grande a la plus petite (a taille egale : ordre recu) -> les miniatures restent dessus
            Collections.sort(order, new Comparator<Tile>() {
                @Override public int compare(Tile a, Tile b) { return Float.compare(b.w * b.h, a.w * a.h); }
            });
        }
        for (Tile t : order) {
            if (t.tex == null) continue;
            boolean full = t.x <= 1 && t.y <= 1 && t.w >= W - 2 && t.h >= H - 2;
            float radius = rounded && !full ? Math.min(6f, Math.min(t.w, t.h) / 2) : 0;
            drawCover(t.tex, t.x, t.y, t.w, t.h, t.mirror, radius);
        }
        Tex ov = overlayFor(tiles);
        if (ov != null) drawTile(ov, 0, 0, W, H, W, H, 0, 0, 1, 1, false, 0);
        GLES20.glDisable(GLES20.GL_BLEND);
    }

    private static LHMs.Guest guestById(List<LHMs.Guest> gs, String id) {
        if (id == null) return null;
        for (LHMs.Guest g : gs) if (id.equals(g.gid)) return g;
        return null;
    }

    // Derniere image recue (3 s max) d'un invite -> texture a l'endroit, redessinee seulement si l'image change
    private Tex remoteTex(LHMs.Sink s, Set<LHMs.Sink> used) {
        if (s == null) return null;
        VideoFrame f = s.takeLatest(3);
        if (f == null) {
            TileCache old = tileCache.remove(s);
            if (old != null) { if (old.fbo != null) old.fbo.delete(); if (old.shown != null) old.shown.release(); }
            return null;
        }
        used.add(s);
        TileCache c = tileCache.get(s);
        if (c == null) { c = new TileCache(); tileCache.put(s, c); }
        if (c.shown == f && c.fbo != null) { f.release(); return c.fbo.tex; }
        int fw = f.getRotatedWidth(), fh = f.getRotatedHeight();
        if (fw <= 0 || fh <= 0) { f.release(); return c.fbo != null ? c.fbo.tex : null; }
        float k = Math.min(1f, Math.min(W / (float) fw, H / (float) fh));   // jamais plus grand que la sortie
        int tw = Math.max(2, Math.round(fw * k)), th = Math.max(2, Math.round(fh * k));
        if (c.fbo == null || c.fbo.tex.w != tw || c.fbo.tex.h != th) {
            if (c.fbo != null) c.fbo.delete();
            c.fbo = new Fbo(tw, th);
        }
        c.fbo.bind();
        GLES20.glDisable(GLES20.GL_BLEND);
        drawer.drawFrame(f, rect, null, 0, 0, tw, th);
        if (c.shown != null) c.shown.release();
        c.shown = f;                                   // garde la reference pour reconnaitre l'image
        return c.fbo.tex;
    }

    // Remplit la case comme object-fit: cover, en gardant plutot le haut de l'image (le visage) (tile:into:)
    private void drawCover(Tex t, float x, float y, float w, float h, boolean mirror, float radius) {
        float s = Math.max(w / t.w, h / t.h);
        float cw = w / s, ch = h / s;
        float sx = (t.w - cw) / 2, syTop = (t.h - ch) * 0.35f;
        float u0 = sx / t.w, u1 = (sx + cw) / t.w, t0 = syTop / t.h, t1 = (syTop + ch) / t.h;
        float vTop = t.flipped ? t0 : 1 - t0, vBottom = t.flipped ? t1 : 1 - t1;
        drawTile(t, x, y, w, h, W, H, u0, vTop, u1, vBottom, mirror, radius);
    }

    // Copie entiere (480x854) dans un tampon de la reserve
    private void copy(Tex t, Fbo out) {
        out.bind();
        GLES20.glDisable(GLES20.GL_BLEND);
        if (t.w == W && t.h == H) drawTile(t, 0, 0, W, H, W, H, 0, t.flipped ? 0 : 1, 1, t.flipped ? 1 : 0, false, 0);
        else drawCover(t, 0, 0, W, H, false, 0);
    }

    private void drawTile(Tex t, float x, float y, float w, float h, float outW, float outH,
                          float u0, float vTop, float u1, float vBottom, boolean flipX, float radius) {
        GLES20.glUseProgram(progTile);
        bindTex(progTile, "uTex", 0, t.id);
        GLES20.glUniform4f(loc(progTile, "uDst"), x, y, w, h);
        GLES20.glUniform2f(loc(progTile, "uOut"), outW, outH);
        GLES20.glUniform4f(loc(progTile, "uSrc"), u0, vTop, u1, vBottom);
        GLES20.glUniform1f(loc(progTile, "uFlipX"), flipX ? 1 : 0);
        GLES20.glUniform2f(loc(progTile, "uSize"), w, h);
        GLES20.glUniform1f(loc(progTile, "uR"), radius);
        drawQuad(progTile);
    }

    private void bindTex(int prog, String name, int unit, int id) {
        GLES20.glActiveTexture(GLES20.GL_TEXTURE0 + unit);
        GLES20.glBindTexture(GLES20.GL_TEXTURE_2D, id);
        GLES20.glUniform1i(loc(prog, name), unit);
    }

    private final Map<String, Integer> locs = new HashMap<>();
    private int loc(int prog, String name) {
        String k = prog + ":" + name;
        Integer v = locs.get(k);
        if (v == null) { v = GLES20.glGetUniformLocation(prog, name); locs.put(k, v); }
        return v;
    }

    private void drawQuad(int prog) {
        GLES20.glBindBuffer(GLES20.GL_ARRAY_BUFFER, 0);
        quad.position(0);
        GLES20.glEnableVertexAttribArray(0);
        GLES20.glVertexAttribPointer(0, 2, GLES20.GL_FLOAT, false, 0, quad);
        GLES20.glDrawArrays(GLES20.GL_TRIANGLE_STRIP, 0, 4);
        GLES20.glDisableVertexAttribArray(0);
    }

    // Cases sans video (initiale sur un rond de couleur) : redessine seulement si quelque chose change.
    // Noms, "Host", "+" et micros ne sont pas dans l'image (2.1.0) : la page les affiche en HTML.
    private Tex overlayFor(List<Tile> tiles) {
        StringBuilder key = new StringBuilder().append(tiles.size());
        boolean any = false;
        for (Tile t : tiles) {
            key.append('|').append(t.name).append(':').append(t.hasVideo ? 1 : 0).append(t.micOff ? 1 : 0)
               .append('@').append(Math.round(t.x)).append(',').append(Math.round(t.y)).append(',')
               .append(Math.round(t.w)).append(',').append(Math.round(t.h));
            if (!t.hasVideo) any = true;
        }
        if (!any) return null;
        String k = key.toString();
        if (overlayTex != null && k.equals(overlayKey)) return overlayTex;
        Bitmap b = Bitmap.createBitmap(W, H, Bitmap.Config.ARGB_8888);
        Canvas c = new Canvas(b);
        Paint fill = new Paint(Paint.ANTI_ALIAS_FLAG);
        Paint text = new Paint(Paint.ANTI_ALIAS_FLAG);
        text.setColor(Color.WHITE);
        text.setTypeface(Typeface.create(Typeface.DEFAULT, Typeface.BOLD));
        text.setTextAlign(Paint.Align.CENTER);
        for (Tile t : tiles) {
            if (t.hasVideo) continue;
            String name = t.name != null && !t.name.isEmpty() ? t.name : "?";
            c.save();
            c.clipRect(new RectF(t.x, t.y, t.x + t.w, t.y + t.h));
            fill.setColor(0xFF1A1A1A);
            c.drawRect(t.x, t.y, t.x + t.w, t.y + t.h, fill);
            float rad = Math.round(Math.min(t.w, t.h) * 0.18f);
            fill.setColor(colorFor(name));
            float cx = t.x + t.w / 2, cy = t.y + t.h / 2;
            c.drawCircle(cx, cy, rad, fill);
            String ini = name.substring(0, name.offsetByCodePoints(0, 1)).toUpperCase(Locale.ROOT);
            text.setTextSize(rad);
            Rect bounds = new Rect();
            text.getTextBounds(ini, 0, ini.length(), bounds);
            c.drawText(ini, cx, cy - bounds.exactCenterY(), text);
            c.restore();
        }
        if (overlayTex != null) overlayTex.delete();
        overlayTex = texFromBitmap(b);
        b.recycle();
        overlayKey = k;
        return overlayTex;
    }

    // Couleur de l'initiale : hsl(h, 70%, 52%) comme lv_colorFor / LHColorFor
    static int colorFor(String name) {
        long h = 0;
        for (int i = 0; i < name.length(); i++) h = (h * 31 + name.charAt(i)) % 360;
        double s = 0.70, l = 0.52;
        double c = (1 - Math.abs(2 * l - 1)) * s, hp = h / 60.0, x = c * (1 - Math.abs(hp % 2 - 1)), m = l - c / 2;
        double r = 0, g = 0, b = 0;
        if (hp < 1) { r = c; g = x; } else if (hp < 2) { r = x; g = c; } else if (hp < 3) { g = c; b = x; }
        else if (hp < 4) { g = x; b = c; } else if (hp < 5) { r = x; b = c; } else { r = c; b = x; }
        return Color.rgb((int) Math.round((r + m) * 255), (int) Math.round((g + m) * 255), (int) Math.round((b + m) * 255));
    }

    // ================================================================== images de la page (hors fil OpenGL)

    // Image quelconque -> 480x854 remplie et recadree au centre ("cover"), assombrie si dim < 1
    static Bitmap cover(Bitmap src, float dim) {
        Bitmap out = Bitmap.createBitmap(W, H, Bitmap.Config.ARGB_8888);
        Canvas c = new Canvas(out);
        c.drawColor(Color.BLACK);
        float k = Math.max(W / (float) src.getWidth(), H / (float) src.getHeight());
        float dw = src.getWidth() * k, dh = src.getHeight() * k;
        Paint p = new Paint(Paint.FILTER_BITMAP_FLAG);
        if (dim < 1f) {
            android.graphics.ColorMatrix cm = new android.graphics.ColorMatrix();
            cm.setScale(dim, dim, dim, 1f);
            p.setColorFilter(new android.graphics.ColorMatrixColorFilter(cm));
        }
        c.drawBitmap(src, null, new RectF((W - dw) / 2, (H - dh) / 2, (W + dw) / 2, (H + dh) / 2), p);
        return out;
    }
}
