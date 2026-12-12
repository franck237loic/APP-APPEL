package com.furthermarket.livepip;

import android.content.Context;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.opengl.GLES20;
import android.opengl.GLUtils;
import android.opengl.Matrix;
import android.os.SystemClock;
import android.util.Base64;

import com.google.mediapipe.framework.image.BitmapImageBuilder;
import com.google.mediapipe.tasks.core.BaseOptions;
import com.google.mediapipe.tasks.core.Delegate;
import com.google.mediapipe.tasks.components.containers.NormalizedLandmark;
import com.google.mediapipe.tasks.vision.core.RunningMode;
import com.google.mediapipe.tasks.vision.facelandmarker.FaceLandmarker;
import com.google.mediapipe.tasks.vision.facelandmarker.FaceLandmarkerResult;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.nio.Buffer;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.FloatBuffer;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Accessoires 3D maison (lunettes, chapeaux, chaines...) poses sur le visage, sans DeepAR ni FaceBetter.
 *
 *   camRaw (reduite, a l'endroit) -> MediaPipe Face Landmarker (CPU, 1 visage, une image a la fois)
 *     -> matrice de pose de la tete (repere de la tete de reference MediaPipe, en cm)
 *   modele GLB (www/face3d/<nom>.glb, exporte de Blender par fm_face3d.py, 1 unite = 1 cm)
 *     -> dessine dans camRaw avec la derniere pose (perspective MediaPipe : 63 degres verticaux)
 *
 * Tout ce qui s'appelle "occluder" (objet, maillage ou materiau) n'est pas affiche mais cache ce qui est
 * derriere (la tete cache les branches des lunettes). Tout tourne sur l'appareil : rien de plus cote serveur.
 * Toutes les methodes sont appelees sur le fil OpenGL de LHVideo, sauf le resultat de MediaPipe.
 */
final class LHFace3D {

    interface Host { void step(String m); void error(String m); }

    private static final String DIR = "www/face3d/";
    private static final long LOST_MS = 400;           // plus de visage depuis : l'accessoire disparait
    private static final float IPD_CM = 6.3f;          // distance interpupillaire de reference
    private static final float FACE_FOV_Y = 63f;       // meme perspective que le rendu GL
    private static final float FACE_WIDTH_CM = 14f;
    private static final float NECKLACE_SCALE = 8f;

    private final Context ctx;
    private final Host host;
    private final ExecutorService work = Executors.newSingleThreadExecutor();

    // ---- suivi du visage
    private volatile FaceLandmarker lm;
    private volatile boolean busy, starting, closed;
    private volatile float[] pose;                     // tete -> camera (colonnes, comme android.opengl.Matrix)
    private volatile long poseMs;
    private volatile float widthScale = 1f;
    private volatile float faceScale = 1f;
    private volatile float necklaceScaleCorrection = 1f;
    private float[] previousPose;                      // derniere pose filtree, pour predire le mouvement
    private long previousPoseMs;
    private long lastTs;
    private boolean errorSent;

    // ---- modele
    private String modelName = "";
    private final List<Prim> prims = new ArrayList<>();
    private final List<Integer> glTextures = new ArrayList<>();
    private int prog, depthRb, depthFb, depthW, depthH;
    private final float[] proj = new float[16], mv = new float[16], mvp = new float[16], nm4 = new float[16], tmp = new float[16];
    private final float[] necklacePose = new float[16], necklaceScale = new float[16], necklaceWorld = new float[16];
    private final float[] nm3 = new float[9];

    private static final class Mat {
        float[] color = { 1, 1, 1, 1 }, emit = { 0, 0, 0 };
        float metal = 1, rough = 1, cutoff = -1;
        int tex;
        boolean blend, doubleSided, occluder;
    }

    private static final class Prim {
        int vbo, ibo, count, idxType;
        float[] world;
        Mat mat;
    }

    LHFace3D(Context ctx, Host host) {
        this.ctx = ctx.getApplicationContext();
        this.host = host;
        Matrix.setIdentityM(necklaceScale, 0);
        Matrix.scaleM(necklaceScale, 0, NECKLACE_SCALE, NECKLACE_SCALE, NECKLACE_SCALE);
    }

    // ================================================================== suivi (MediaPipe)

    // Vrai si une nouvelle image peut etre analysee (une seule a la fois : chaque image dessine avec la derniere pose)
    boolean wantsFrame() {
        if (closed || modelName.isEmpty()) return false;
        if (lm == null) { startTracker(); return false; }
        return !busy;
    }

    private void startTracker() {
        if (starting) return;
        starting = true;
        work.execute(new Runnable() { @Override public void run() {
            try {
                byte[] b = readAsset(DIR + "face_landmarker.task");
                ByteBuffer model = ByteBuffer.allocateDirect(b.length).order(ByteOrder.nativeOrder());
                model.put(b).position(0);
                FaceLandmarker.FaceLandmarkerOptions o = FaceLandmarker.FaceLandmarkerOptions.builder()
                        .setBaseOptions(BaseOptions.builder().setModelAssetBuffer(model).setDelegate(Delegate.CPU).build())
                        .setRunningMode(RunningMode.LIVE_STREAM)
                        .setNumFaces(1)
                        .setMinFaceDetectionConfidence(0.5f)
                        .setMinFacePresenceConfidence(0.5f)
                        .setMinTrackingConfidence(0.5f)
                        .setOutputFaceBlendshapes(false)
                        .setOutputFacialTransformationMatrixes(true)
                        .setResultListener((res, img) -> onResult(res))
                        .setErrorListener(e -> { busy = false; fail("suivi : " + e.getMessage()); })
                        .build();
                FaceLandmarker f = FaceLandmarker.createFromOptions(ctx, o);
                if (closed) { f.close(); return; }
                lm = f;
                host.step("3D : suivi du visage pret");
            } catch (Throwable e) {
                fail("suivi du visage : " + e.getMessage());
            }
        } });
    }

    // Image camRaw reduite, ligne du haut en premier (meme cadrage que camRaw)
    void detect(Bitmap frame) {
        FaceLandmarker f = lm;
        if (f == null || busy || closed) return;
        long ts = Math.max(SystemClock.uptimeMillis(), lastTs + 1);   // MediaPipe exige des temps croissants
        lastTs = ts;
        busy = true;
        try {
            f.detectAsync(new BitmapImageBuilder(frame).build(), ts);
        } catch (Throwable e) {
            busy = false;
            fail("suivi : " + e.getMessage());
        }
    }

    private void onResult(FaceLandmarkerResult r) {
        try {
            List<float[]> ms = r.facialTransformationMatrixes().isPresent() ? r.facialTransformationMatrixes().get() : null;
            if (ms == null || ms.isEmpty()) { pose = null; return; }
            long now = SystemClock.uptimeMillis();
            float[] raw = ms.get(0).clone();
            float[] old = pose;
            long oldMs = poseMs;
            float[] next = raw;
            if (old != null && now - oldMs < LOST_MS) {
                float dt = Math.max(1f, now - oldMs);
                float[] qa = quaternion(old), qb = quaternion(raw);
                float turn = 2f * (float) Math.acos(Math.min(1f, Math.abs(dot(qa, qb))));
                float dx = raw[12] - old[12], dy = raw[13] - old[13], dz = raw[14] - old[14];
                boolean moving = turn > 0.07f || dx*dx + dy*dy + dz*dz > 0.20f;
                float tau = moving ? 0.035f : 0.085f;
                float a = 1f - (float) Math.exp(-dt / (tau * 1000f));
                next = new float[16];
                Matrix.setIdentityM(next, 0);
                matrix(slerp(qa, qb, a), next);
                next[12] = old[12] + dx * a;
                next[13] = old[13] + dy * a;
                next[14] = old[14] + dz * a;
            }
            previousPose = old != null ? old.clone() : null;
            previousPoseMs = oldMs;
            pose = next;
            poseMs = now;
            updateWidthScale(r, next);
        } finally {
            busy = false;
        }
    }

    // Ajuste les lunettes a l'ecartement des yeux et les autres accessoires a la largeur du visage.
    private void updateWidthScale(FaceLandmarkerResult r, float[] p) {
        try {
            List<List<NormalizedLandmark>> faces = r.faceLandmarks();
            if (faces == null || faces.isEmpty() || faces.get(0).size() <= 454) return;
            List<NormalizedLandmark> face = faces.get(0);
            float leftEyeX = (face.get(33).x() + face.get(133).x()) * 0.5f;
            float leftEyeY = (face.get(33).y() + face.get(133).y()) * 0.5f;
            float rightEyeX = (face.get(263).x() + face.get(362).x()) * 0.5f;
            float rightEyeY = (face.get(263).y() + face.get(362).y()) * 0.5f;
            float eyeDx = (rightEyeX - leftEyeX) * 256f;
            float eyeDy = (rightEyeY - leftEyeY) * 455f;
            float eyePixels = (float) Math.hypot(eyeDx, eyeDy);
            float faceDx = (face.get(454).x() - face.get(234).x()) * 256f;
            float faceDy = (face.get(454).y() - face.get(234).y()) * 455f;
            float faceWidthPx = (float) Math.hypot(faceDx, faceDy);
            float depth = Math.abs(p[14]);
            float focal = 455f / (2f * (float) Math.tan(Math.toRadians(FACE_FOV_Y * 0.5f)));
            float projectedFaceAxis = Math.max(0.55f, (float) Math.hypot(p[0], p[1]));
            float eyeCm = eyePixels * depth / (focal * projectedFaceAxis);
            float measured = Math.max(0.72f, Math.min(1.35f, eyeCm / IPD_CM));
            widthScale = widthScale + (measured - widthScale) * 0.25f;
            float faceWidthCm = faceWidthPx * depth / (focal * projectedFaceAxis);
            float measuredFaceScale = Math.max(0.72f, Math.min(1.45f, faceWidthCm / FACE_WIDTH_CM));
            faceScale += (measuredFaceScale - faceScale) * 0.20f;
            necklaceScaleCorrection = faceScale / widthScale;
        } catch (Throwable ignored) { /* keep the neutral fit if landmarks are unavailable */ }
    }

    private boolean usesMeterScaleModel() {
        return (modelName.startsWith("cheveux_") && !"cheveux_fleur".equals(modelName))
                || modelName.startsWith("oreilles_") || modelName.startsWith("cache_nez_");
    }

    private boolean usesEyeWidthScale() {
        return "glasses".equals(modelName) || modelName.startsWith("lunettes_")
                || "coeur".equals(modelName) || modelName.contains("glasses")
                || modelName.contains("oculos") || modelName.startsWith("oreilles_")
                || modelName.startsWith("cache_nez_");
    }

    // Quaternion helpers: matrices are column-major, as returned by MediaPipe / Android Matrix.
    private static float dot(float[] a, float[] b) { return a[0]*b[0] + a[1]*b[1] + a[2]*b[2] + a[3]*b[3]; }
    private static float[] quaternion(float[] m) {
        float[] q = new float[4];
        float tr = m[0] + m[5] + m[10];
        if (tr > 0f) {
            float s = (float) Math.sqrt(tr + 1f) * 2f;
            q[3] = .25f*s; q[0] = (m[6]-m[9])/s; q[1] = (m[8]-m[2])/s; q[2] = (m[1]-m[4])/s;
        } else if (m[0] > m[5] && m[0] > m[10]) {
            float s = (float) Math.sqrt(1f + m[0]-m[5]-m[10]) * 2f;
            q[3] = (m[6]-m[9])/s; q[0] = .25f*s; q[1] = (m[4]+m[1])/s; q[2] = (m[8]+m[2])/s;
        } else if (m[5] > m[10]) {
            float s = (float) Math.sqrt(1f + m[5]-m[0]-m[10]) * 2f;
            q[3] = (m[8]-m[2])/s; q[0] = (m[4]+m[1])/s; q[1] = .25f*s; q[2] = (m[9]+m[6])/s;
        } else {
            float s = (float) Math.sqrt(1f + m[10]-m[0]-m[5]) * 2f;
            q[3] = (m[1]-m[4])/s; q[0] = (m[8]+m[2])/s; q[1] = (m[9]+m[6])/s; q[2] = .25f*s;
        }
        float n = (float) Math.sqrt(dot(q, q));
        if (n > 0f) for (int i=0;i<4;i++) q[i] /= n;
        return q;
    }
    private static float[] slerp(float[] a, float[] b, float t) {
        float d = dot(a, b); float[] end = b;
        if (d < 0f) { end = new float[] {-b[0],-b[1],-b[2],-b[3]}; d = -d; }
        if (d > .9995f) {
            float[] q = new float[4]; for (int i=0;i<4;i++) q[i] = a[i] + (end[i]-a[i])*t;
            float n = (float)Math.sqrt(dot(q,q)); for (int i=0;i<4;i++) q[i] /= n; return q;
        }
        double theta = Math.acos(Math.max(-1f, Math.min(1f, d)));
        float x = (float)(Math.sin((1-t)*theta)/Math.sin(theta)), y = (float)(Math.sin(t*theta)/Math.sin(theta));
        return new float[] {x*a[0]+y*end[0],x*a[1]+y*end[1],x*a[2]+y*end[2],x*a[3]+y*end[3]};
    }
    private static void matrix(float[] q, float[] m) {
        float x=q[0], y=q[1], z=q[2], w=q[3];
        m[0]=1-2*(y*y+z*z); m[1]=2*(x*y+z*w); m[2]=2*(x*z-y*w);
        m[4]=2*(x*y-z*w); m[5]=1-2*(x*x+z*z); m[6]=2*(y*z+x*w);
        m[8]=2*(x*z+y*w); m[9]=2*(y*z-x*w); m[10]=1-2*(x*x+y*y);
    }

    private float[] renderPose(long now) {
        float[] p = pose;
        if (p == null) return null;
        float[] out = p.clone();
        long age = now - poseMs;
        float[] prev = previousPose;
        long dt = poseMs - previousPoseMs;
        if (prev != null && dt > 0 && dt < 250 && age > 0 && age < 100) {
            float lead = Math.min(35f, age * 0.65f) / dt;
            float[] q = slerp(quaternion(prev), quaternion(p), 1f + lead);
            matrix(q, out);
            out[12] = p[12] + (p[12]-prev[12])*lead;
            out[13] = p[13] + (p[13]-prev[13])*lead;
            out[14] = p[14] + (p[14]-prev[14])*lead;
        }
        float scale = modelName.startsWith("chaine_") || usesEyeWidthScale() ? widthScale : faceScale;
        if (usesMeterScaleModel()) scale *= 100f;
        out[0] *= scale; out[1] *= scale; out[2] *= scale;
        out[4] *= scale; out[5] *= scale; out[6] *= scale;
        out[8] *= scale; out[9] *= scale; out[10] *= scale;
        return out;
    }

    private void fail(String m) {
        if (errorSent) return;
        errorSent = true;
        host.error("3D " + m);
    }

    private float necklaceOffsetZ() {
        if ("chaine_1_cubaine".equals(modelName)) return -21f;
        if ("chaine_4_figaro".equals(modelName)) return -13f;
        return -30f;
    }

    // ================================================================== modele (fil OpenGL)

    // Nom du fichier www/face3d/<name>.glb (sans extension) ; vide : rien a dessiner
    void setModel(String name) {
        name = name == null ? "" : name.replaceAll("[^A-Za-z0-9_\\-]", "");
        if (name.equals(modelName)) return;
        dropModel();
        modelName = name;
        if (name.isEmpty()) return;
        try {
            loadGlb(readAsset(DIR + name + ".glb"));
            host.step("3D : " + name + " charge (" + prims.size() + " parties)");
        } catch (Throwable e) {
            dropModel();
            modelName = "";
            host.error("3D : " + name + ".glb illisible (" + e.getMessage() + ")");
        }
    }

    // Dessine l'accessoire dans le tampon fb (w x h) avec la derniere pose connue
    void draw(int fb, int w, int h) {
        long now = SystemClock.uptimeMillis();
        float[] p = renderPose(now);
        if (p == null || prims.isEmpty() || SystemClock.uptimeMillis() - poseMs > LOST_MS) return;
        if (prog == 0) prog = program();
        GLES20.glBindFramebuffer(GLES20.GL_FRAMEBUFFER, fb);
        attachDepth(fb, w, h);
        GLES20.glViewport(0, 0, w, h);
        GLES20.glClear(GLES20.GL_DEPTH_BUFFER_BIT);
        GLES20.glEnable(GLES20.GL_DEPTH_TEST);
        GLES20.glDepthFunc(GLES20.GL_LEQUAL);
        GLES20.glUseProgram(prog);
        Matrix.perspectiveM(proj, 0, 63f, w / (float) h, 1f, 1000f);
        GLES20.glEnableVertexAttribArray(0);
        GLES20.glEnableVertexAttribArray(1);
        GLES20.glEnableVertexAttribArray(2);
        float[] accessoryPose = p;
        if (modelName.startsWith("chaine_")) {
            Matrix.translateM(necklacePose, 0, p, 0, 0, 0, necklaceOffsetZ() * necklaceScaleCorrection);
            Matrix.setIdentityM(necklaceScale, 0);
            float scale = NECKLACE_SCALE * necklaceScaleCorrection;
            Matrix.scaleM(necklaceScale, 0, scale, scale, scale);
            accessoryPose = necklacePose;
        }
        // 1) caches (profondeur seule)  2) opaques  3) transparents (sans ecrire la profondeur)
        for (int pass = 0; pass < 3; pass++) {
            GLES20.glColorMask(pass != 0, pass != 0, pass != 0, false);   // l'alpha de camRaw reste a 1
            GLES20.glDepthMask(pass != 2);
            if (pass == 2) {
                GLES20.glEnable(GLES20.GL_BLEND);
                GLES20.glBlendFunc(GLES20.GL_SRC_ALPHA, GLES20.GL_ONE_MINUS_SRC_ALPHA);
            } else {
                GLES20.glDisable(GLES20.GL_BLEND);
            }
            for (Prim pr : prims) {
                Mat m = pr.mat;
                int want = m.occluder ? 0 : (m.blend ? 2 : 1);
                if (want == pass) drawPrim(pr, accessoryPose);
            }
        }
        GLES20.glDisableVertexAttribArray(1);
        GLES20.glDisableVertexAttribArray(2);
        GLES20.glDisableVertexAttribArray(0);
        GLES20.glBindBuffer(GLES20.GL_ARRAY_BUFFER, 0);
        GLES20.glBindBuffer(GLES20.GL_ELEMENT_ARRAY_BUFFER, 0);
        GLES20.glColorMask(true, true, true, true);
        GLES20.glDepthMask(true);
        GLES20.glDisable(GLES20.GL_DEPTH_TEST);
        GLES20.glDisable(GLES20.GL_CULL_FACE);
        GLES20.glDisable(GLES20.GL_BLEND);
    }

    private void drawPrim(Prim pr, float[] pose) {
        Mat m = pr.mat;
        if (modelName.startsWith("chaine_")) {
            Matrix.multiplyMM(necklaceWorld, 0, pr.world, 0, necklaceScale, 0);
            Matrix.multiplyMM(mv, 0, pose, 0, necklaceWorld, 0);
        } else {
            Matrix.multiplyMM(mv, 0, pose, 0, pr.world, 0);
        }
        Matrix.multiplyMM(mvp, 0, proj, 0, mv, 0);
        Matrix.invertM(tmp, 0, mv, 0);
        Matrix.transposeM(nm4, 0, tmp, 0);
        for (int c = 0; c < 3; c++) for (int r = 0; r < 3; r++) nm3[c * 3 + r] = nm4[c * 4 + r];
        GLES20.glUniformMatrix4fv(loc("uMvp"), 1, false, mvp, 0);
        GLES20.glUniformMatrix4fv(loc("uMv"), 1, false, mv, 0);
        GLES20.glUniformMatrix3fv(loc("uNm"), 1, false, nm3, 0);
        GLES20.glUniform4fv(loc("uColor"), 1, m.color, 0);
        GLES20.glUniform3fv(loc("uEmit"), 1, m.emit, 0);
        GLES20.glUniform1f(loc("uMetal"), m.metal);
        GLES20.glUniform1f(loc("uRough"), m.rough);
        GLES20.glUniform1f(loc("uCut"), m.cutoff);
        GLES20.glUniform1f(loc("uHasTex"), m.tex != 0 ? 1 : 0);
        GLES20.glActiveTexture(GLES20.GL_TEXTURE0);
        GLES20.glBindTexture(GLES20.GL_TEXTURE_2D, m.tex);
        GLES20.glUniform1i(loc("uTex"), 0);
        if (m.doubleSided || m.occluder) GLES20.glDisable(GLES20.GL_CULL_FACE);
        else { GLES20.glEnable(GLES20.GL_CULL_FACE); GLES20.glCullFace(GLES20.GL_BACK); }
        GLES20.glBindBuffer(GLES20.GL_ARRAY_BUFFER, pr.vbo);
        GLES20.glVertexAttribPointer(0, 3, GLES20.GL_FLOAT, false, 32, 0);
        GLES20.glVertexAttribPointer(1, 3, GLES20.GL_FLOAT, false, 32, 12);
        GLES20.glVertexAttribPointer(2, 2, GLES20.GL_FLOAT, false, 32, 24);
        GLES20.glBindBuffer(GLES20.GL_ELEMENT_ARRAY_BUFFER, pr.ibo);
        GLES20.glDrawElements(GLES20.GL_TRIANGLES, pr.count, pr.idxType, 0);
    }

    // Tampon de profondeur ajoute au tampon de la camera (les autres dessins n'activent jamais le test)
    private void attachDepth(int fb, int w, int h) {
        if (depthRb != 0 && depthFb == fb && depthW == w && depthH == h) return;
        if (depthRb == 0) {
            int[] r = new int[1];
            GLES20.glGenRenderbuffers(1, r, 0);
            depthRb = r[0];
        }
        GLES20.glBindRenderbuffer(GLES20.GL_RENDERBUFFER, depthRb);
        GLES20.glRenderbufferStorage(GLES20.GL_RENDERBUFFER, GLES20.GL_DEPTH_COMPONENT16, w, h);
        GLES20.glFramebufferRenderbuffer(GLES20.GL_FRAMEBUFFER, GLES20.GL_DEPTH_ATTACHMENT, GLES20.GL_RENDERBUFFER, depthRb);
        GLES20.glBindRenderbuffer(GLES20.GL_RENDERBUFFER, 0);
        depthFb = fb; depthW = w; depthH = h;
    }

    private static int program() {
        int p = GLES20.glCreateProgram();
        int[] sh = { GLES20.GL_VERTEX_SHADER, GLES20.GL_FRAGMENT_SHADER };
        String[] code = { VS, FS };
        for (int i = 0; i < 2; i++) {
            int s = GLES20.glCreateShader(sh[i]);
            GLES20.glShaderSource(s, code[i]);
            GLES20.glCompileShader(s);
            int[] ok = new int[1];
            GLES20.glGetShaderiv(s, GLES20.GL_COMPILE_STATUS, ok, 0);
            if (ok[0] == 0) throw new RuntimeException("shader 3D : " + GLES20.glGetShaderInfoLog(s));
            GLES20.glAttachShader(p, s);
            GLES20.glDeleteShader(s);
        }
        GLES20.glBindAttribLocation(p, 0, "aPos");
        GLES20.glBindAttribLocation(p, 1, "aNor");
        GLES20.glBindAttribLocation(p, 2, "aUv");
        GLES20.glLinkProgram(p);
        int[] ok = new int[1];
        GLES20.glGetProgramiv(p, GLES20.GL_LINK_STATUS, ok, 0);
        if (ok[0] == 0) throw new RuntimeException("programme 3D : " + GLES20.glGetProgramInfoLog(p));
        return p;
    }

    private int loc(String n) { return GLES20.glGetUniformLocation(prog, n); }

    private void dropModel() {
        for (Prim p : prims) GLES20.glDeleteBuffers(2, new int[] { p.vbo, p.ibo }, 0);
        prims.clear();
        for (int t : glTextures) GLES20.glDeleteTextures(1, new int[] { t }, 0);
        glTextures.clear();
    }

    // Tout est libere (fil OpenGL). fbOwner : le tampon de la camera s'il existe encore (pour detacher la profondeur)
    void release(int fbOwner) {
        closed = true;
        dropModel();
        modelName = "";
        if (depthRb != 0) {
            if (fbOwner != 0 && fbOwner == depthFb) {
                GLES20.glBindFramebuffer(GLES20.GL_FRAMEBUFFER, fbOwner);
                GLES20.glFramebufferRenderbuffer(GLES20.GL_FRAMEBUFFER, GLES20.GL_DEPTH_ATTACHMENT, GLES20.GL_RENDERBUFFER, 0);
                GLES20.glBindFramebuffer(GLES20.GL_FRAMEBUFFER, 0);
            }
            GLES20.glDeleteRenderbuffers(1, new int[] { depthRb }, 0);
            depthRb = depthFb = 0;
        }
        if (prog != 0) { GLES20.glDeleteProgram(prog); prog = 0; }
        work.execute(new Runnable() { @Override public void run() {
            FaceLandmarker f = lm;
            lm = null;
            if (f != null) try { f.close(); } catch (Throwable ignored) { }
        } });
        work.shutdown();
    }

    // ================================================================== GLB (glTF 2.0 binaire)

    private JSONObject gj;
    private ByteBuffer bin;

    private void loadGlb(byte[] d) throws Exception {
        ByteBuffer b = ByteBuffer.wrap(d).order(ByteOrder.LITTLE_ENDIAN);
        if (d.length < 20 || b.getInt(0) != 0x46546C67) throw new Exception("pas un fichier GLB");
        int jsonLen = b.getInt(12);
        gj = new JSONObject(new String(d, 20, jsonLen, "UTF-8"));
        int binAt = 20 + jsonLen;
        bin = null;
        if (binAt + 8 <= d.length) {
            int binLen = b.getInt(binAt);
            bin = ByteBuffer.wrap(d, binAt + 8, binLen).slice().order(ByteOrder.LITTLE_ENDIAN);
        }
        List<Mat> mats = new ArrayList<>();
        JSONArray ma = gj.optJSONArray("materials");
        for (int i = 0; ma != null && i < ma.length(); i++) mats.add(material(ma.getJSONObject(i)));
        JSONArray scenes = gj.optJSONArray("scenes");
        JSONArray roots = scenes != null ? scenes.getJSONObject(gj.optInt("scene", 0)).optJSONArray("nodes") : null;
        float[] id = new float[16];
        Matrix.setIdentityM(id, 0);
        for (int i = 0; roots != null && i < roots.length(); i++) node(roots.getInt(i), id, false, mats);
        gj = null;
        bin = null;
        if (prims.isEmpty()) throw new Exception("aucun maillage");
    }

    private void node(int i, float[] parent, boolean occ, List<Mat> mats) throws Exception {
        JSONObject n = gj.getJSONArray("nodes").getJSONObject(i);
        float[] local = new float[16], world = new float[16];
        JSONArray mx = n.optJSONArray("matrix");
        if (mx != null) {
            for (int k = 0; k < 16; k++) local[k] = (float) mx.getDouble(k);
        } else {
            float[] t = vec(n.optJSONArray("translation"), new float[] { 0, 0, 0 });
            float[] r = vec(n.optJSONArray("rotation"), new float[] { 0, 0, 0, 1 });
            float[] s = vec(n.optJSONArray("scale"), new float[] { 1, 1, 1 });
            float x = r[0], y = r[1], z = r[2], w = r[3];
            local[0] = (1 - 2 * (y * y + z * z)) * s[0]; local[1] = 2 * (x * y + z * w) * s[0];  local[2] = 2 * (x * z - y * w) * s[0];  local[3] = 0;
            local[4] = 2 * (x * y - z * w) * s[1];  local[5] = (1 - 2 * (x * x + z * z)) * s[1]; local[6] = 2 * (y * z + x * w) * s[1];  local[7] = 0;
            local[8] = 2 * (x * z + y * w) * s[2];  local[9] = 2 * (y * z - x * w) * s[2];  local[10] = (1 - 2 * (x * x + y * y)) * s[2]; local[11] = 0;
            local[12] = t[0]; local[13] = t[1]; local[14] = t[2]; local[15] = 1;
        }
        Matrix.multiplyMM(world, 0, parent, 0, local, 0);
        occ = occ || isOccluder(n.optString("name"));
        if (n.has("mesh")) {
            JSONObject mesh = gj.getJSONArray("meshes").getJSONObject(n.getInt("mesh"));
            boolean mOcc = occ || isOccluder(mesh.optString("name"));
            JSONArray ps = mesh.getJSONArray("primitives");
            for (int k = 0; k < ps.length(); k++) {
                JSONObject p = ps.getJSONObject(k);
                if (p.optInt("mode", 4) != 4) continue;          // triangles seulement
                Mat m = p.has("material") ? mats.get(p.getInt("material")) : new Mat();
                if (mOcc && !m.occluder) { Mat o = new Mat(); o.occluder = true; m = o; }
                Prim pr = upload(p);
                if (pr == null) continue;
                pr.world = world;
                pr.mat = m;
                prims.add(pr);
            }
        }
        JSONArray ch = n.optJSONArray("children");
        for (int k = 0; ch != null && k < ch.length(); k++) node(ch.getInt(k), world, occ, mats);
    }

    private static boolean isOccluder(String name) { return name != null && name.toLowerCase(Locale.ROOT).contains("occluder"); }

    private static float[] vec(JSONArray a, float[] def) throws Exception {
        if (a == null) return def;
        float[] v = new float[def.length];
        for (int i = 0; i < v.length; i++) v[i] = (float) a.getDouble(i);
        return v;
    }

    private Mat material(JSONObject j) throws Exception {
        Mat m = new Mat();
        m.occluder = isOccluder(j.optString("name"));
        JSONObject pbr = j.optJSONObject("pbrMetallicRoughness");
        if (pbr != null) {
            m.color = vec(pbr.optJSONArray("baseColorFactor"), m.color);
            m.metal = (float) pbr.optDouble("metallicFactor", 1);
            m.rough = (float) pbr.optDouble("roughnessFactor", 1);
            JSONObject bt = pbr.optJSONObject("baseColorTexture");
            if (bt != null) m.tex = texture(bt.getInt("index"));
        }
        m.emit = vec(j.optJSONArray("emissiveFactor"), m.emit);
        JSONObject ext = j.optJSONObject("extensions");
        if (ext != null) {
            JSONObject es = ext.optJSONObject("KHR_materials_emissive_strength");
            if (es != null) { float k = (float) es.optDouble("emissiveStrength", 1); for (int i = 0; i < 3; i++) m.emit[i] *= k; }
            JSONObject tr = ext.optJSONObject("KHR_materials_transmission");     // verre (Transmission dans Blender)
            if (tr != null && tr.optDouble("transmissionFactor", 0) > 0) {
                m.color[3] = Math.min(m.color[3], 1f - 0.75f * (float) tr.optDouble("transmissionFactor", 0));
                m.blend = true;
            }
        }
        String mode = j.optString("alphaMode", "OPAQUE");
        if ("BLEND".equals(mode)) m.blend = true;
        else if ("MASK".equals(mode)) m.cutoff = (float) j.optDouble("alphaCutoff", 0.5);
        m.doubleSided = j.optBoolean("doubleSided", false);
        return m;
    }

    private int texture(int ti) throws Exception {
        JSONObject t = gj.getJSONArray("textures").getJSONObject(ti);
        if (!t.has("source")) return 0;
        JSONObject img = gj.getJSONArray("images").getJSONObject(t.getInt("source"));
        byte[] data;
        if (img.has("bufferView")) {
            ByteBuffer v = view(img.getInt("bufferView"));
            data = new byte[v.remaining()];
            v.get(data);
        } else {
            String uri = img.optString("uri", "");
            int c = uri.indexOf(',');
            if (!uri.startsWith("data:") || c < 0) return 0;     // images externes : non (tout doit etre dans le .glb)
            data = Base64.decode(uri.substring(c + 1), Base64.DEFAULT);
        }
        Bitmap bmp = BitmapFactory.decodeByteArray(data, 0, data.length);
        if (bmp == null) return 0;
        int[] id = new int[1];
        GLES20.glGenTextures(1, id, 0);
        GLES20.glBindTexture(GLES20.GL_TEXTURE_2D, id[0]);
        GLUtils.texImage2D(GLES20.GL_TEXTURE_2D, 0, bmp, 0);    // glTF : (0,0) = coin haut gauche = 1re ligne du Bitmap
        boolean pot = isPot(bmp.getWidth()) && isPot(bmp.getHeight());
        bmp.recycle();
        if (pot) GLES20.glGenerateMipmap(GLES20.GL_TEXTURE_2D);
        GLES20.glTexParameteri(GLES20.GL_TEXTURE_2D, GLES20.GL_TEXTURE_MIN_FILTER, pot ? GLES20.GL_LINEAR_MIPMAP_LINEAR : GLES20.GL_LINEAR);
        GLES20.glTexParameteri(GLES20.GL_TEXTURE_2D, GLES20.GL_TEXTURE_MAG_FILTER, GLES20.GL_LINEAR);
        int wrap = pot ? GLES20.GL_REPEAT : GLES20.GL_CLAMP_TO_EDGE;            // GLES2 : REPEAT seulement en puissance de 2
        GLES20.glTexParameteri(GLES20.GL_TEXTURE_2D, GLES20.GL_TEXTURE_WRAP_S, wrap);
        GLES20.glTexParameteri(GLES20.GL_TEXTURE_2D, GLES20.GL_TEXTURE_WRAP_T, wrap);
        glTextures.add(id[0]);
        return id[0];
    }

    private static boolean isPot(int v) { return v > 0 && (v & (v - 1)) == 0; }

    private ByteBuffer view(int vi) throws Exception {
        JSONObject v = gj.getJSONArray("bufferViews").getJSONObject(vi);
        if (bin == null || v.optInt("buffer", 0) != 0) throw new Exception("donnees hors du .glb");
        ByteBuffer b = bin.duplicate().order(ByteOrder.LITTLE_ENDIAN);
        int off = v.optInt("byteOffset", 0);
        ((Buffer) b).position(off);
        ((Buffer) b).limit(off + v.getInt("byteLength"));
        return b.slice().order(ByteOrder.LITTLE_ENDIAN);
    }

    // Accesseur -> n x comps flottants (FLOAT, ou entiers normalises pour les UV quantifies)
    private float[] floats(int ai, int comps) throws Exception {
        JSONObject a = gj.getJSONArray("accessors").getJSONObject(ai);
        int count = a.getInt("count"), type = a.getInt("componentType");
        float[] out = new float[count * comps];
        if (!a.has("bufferView")) return out;
        ByteBuffer v = view(a.getInt("bufferView"));
        int size = type == GLES20.GL_FLOAT ? 4 : (type == GLES20.GL_UNSIGNED_SHORT || type == GLES20.GL_SHORT ? 2 : 1);
        JSONObject bv = gj.getJSONArray("bufferViews").getJSONObject(a.getInt("bufferView"));
        int stride = bv.optInt("byteStride", 0);
        if (stride == 0) stride = size * comps;
        int base = a.optInt("byteOffset", 0);
        for (int i = 0; i < count; i++) {
            for (int c = 0; c < comps; c++) {
                int at = base + i * stride + c * size;
                float f;
                switch (type) {
                    case GLES20.GL_FLOAT: f = v.getFloat(at); break;
                    case GLES20.GL_UNSIGNED_SHORT: f = (v.getShort(at) & 0xFFFF) / 65535f; break;
                    case GLES20.GL_SHORT: f = Math.max(v.getShort(at) / 32767f, -1f); break;
                    case GLES20.GL_UNSIGNED_BYTE: f = (v.get(at) & 0xFF) / 255f; break;
                    default: f = Math.max(v.get(at) / 127f, -1f);
                }
                out[i * comps + c] = f;
            }
        }
        return out;
    }

    private Prim upload(JSONObject p) throws Exception {
        JSONObject at = p.getJSONObject("attributes");
        if (!at.has("POSITION")) return null;
        float[] pos = floats(at.getInt("POSITION"), 3);
        int n = pos.length / 3;
        float[] nor = at.has("NORMAL") ? floats(at.getInt("NORMAL"), 3) : null;
        float[] uv = at.has("TEXCOORD_0") ? floats(at.getInt("TEXCOORD_0"), 2) : null;
        FloatBuffer vb = ByteBuffer.allocateDirect(n * 32).order(ByteOrder.nativeOrder()).asFloatBuffer();
        for (int i = 0; i < n; i++) {
            vb.put(pos, i * 3, 3);
            if (nor != null) vb.put(nor, i * 3, 3); else vb.put(0).put(0).put(1);
            if (uv != null) vb.put(uv, i * 2, 2); else vb.put(0).put(0);
        }
        vb.position(0);
        // indices -> 16 bits si possible, sinon 32 bits (OES_element_index_uint, present partout en pratique)
        int[] idx;
        if (p.has("indices")) {
            JSONObject a = gj.getJSONArray("accessors").getJSONObject(p.getInt("indices"));
            int count = a.getInt("count"), type = a.getInt("componentType"), base = a.optInt("byteOffset", 0);
            ByteBuffer v = view(a.getInt("bufferView"));
            idx = new int[count];
            for (int i = 0; i < count; i++) {
                if (type == GLES20.GL_UNSIGNED_INT) idx[i] = v.getInt(base + i * 4);
                else if (type == GLES20.GL_UNSIGNED_SHORT) idx[i] = v.getShort(base + i * 2) & 0xFFFF;
                else idx[i] = v.get(base + i) & 0xFF;
            }
        } else {
            idx = new int[n];
            for (int i = 0; i < n; i++) idx[i] = i;
        }
        Prim pr = new Prim();
        int[] ids = new int[2];
        GLES20.glGenBuffers(2, ids, 0);
        pr.vbo = ids[0];
        pr.ibo = ids[1];
        pr.count = idx.length;
        GLES20.glBindBuffer(GLES20.GL_ARRAY_BUFFER, pr.vbo);
        GLES20.glBufferData(GLES20.GL_ARRAY_BUFFER, n * 32, vb, GLES20.GL_STATIC_DRAW);
        GLES20.glBindBuffer(GLES20.GL_ELEMENT_ARRAY_BUFFER, pr.ibo);
        if (n <= 65536) {
            ByteBuffer ib = ByteBuffer.allocateDirect(idx.length * 2).order(ByteOrder.nativeOrder());
            for (int i : idx) ib.putShort((short) i);
            ib.position(0);
            GLES20.glBufferData(GLES20.GL_ELEMENT_ARRAY_BUFFER, idx.length * 2, ib, GLES20.GL_STATIC_DRAW);
            pr.idxType = GLES20.GL_UNSIGNED_SHORT;
        } else {
            ByteBuffer ib = ByteBuffer.allocateDirect(idx.length * 4).order(ByteOrder.nativeOrder());
            ib.asIntBuffer().put(idx);
            GLES20.glBufferData(GLES20.GL_ELEMENT_ARRAY_BUFFER, idx.length * 4, ib, GLES20.GL_STATIC_DRAW);
            pr.idxType = GLES20.GL_UNSIGNED_INT;
        }
        GLES20.glBindBuffer(GLES20.GL_ARRAY_BUFFER, 0);
        GLES20.glBindBuffer(GLES20.GL_ELEMENT_ARRAY_BUFFER, 0);
        return pr;
    }

    private byte[] readAsset(String path) throws Exception {
        try (InputStream in = ctx.getAssets().open(path)) {
            ByteArrayOutputStream o = new ByteArrayOutputStream();
            byte[] buf = new byte[65536];
            int r;
            while ((r = in.read(buf)) > 0) o.write(buf, 0, r);
            return o.toByteArray();
        }
    }

    // ================================================================== shaders

    private static final String VS =
            "attribute vec3 aPos; attribute vec3 aNor; attribute vec2 aUv;\n" +
            "uniform mat4 uMvp; uniform mat4 uMv; uniform mat3 uNm;\n" +
            "varying vec3 vP; varying vec3 vN; varying vec2 vUv;\n" +
            "void main(){ vP = (uMv * vec4(aPos, 1.0)).xyz; vN = normalize(uNm * aNor); vUv = aUv;\n" +   // normalise ici (precision haute) : modeles mis a l echelle x100

            "  gl_Position = uMvp * vec4(aPos, 1.0); }";

    // Couleurs glTF en lineaire : calcul en lineaire puis sortie en sRGB (sinon les couleurs foncees sortent noires
    // et les reflets blancs). Reflets attenues pour les matieres mates (feutre, cuir, poils).
    private static final String FS =
            "precision mediump float;\n" +
            "uniform vec4 uColor; uniform vec3 uEmit; uniform float uMetal, uRough, uCut, uHasTex; uniform sampler2D uTex;\n" +
            "varying vec3 vP; varying vec3 vN; varying vec2 vUv;\n" +
            "void main(){\n" +
            "  vec4 base = uColor;\n" +
            "  if (uHasTex > 0.5) { vec4 t = texture2D(uTex, vUv); base *= vec4(pow(t.rgb, vec3(2.2)), t.a); }\n" +
            "  if (base.a < uCut) discard;\n" +
            "  vec3 N = normalize(vN), V = normalize(-vP); if (dot(N, V) < 0.0) N = -N;\n" +
            "  vec3 L = normalize(vec3(0.35, 0.7, 1.0)), H = normalize(L + V);\n" +
            "  float diff = max(dot(N, L), 0.0), nv = max(dot(N, V), 0.0);\n" +
            "  float r = clamp(uRough, 0.04, 1.0), gloss = (1.0 - r) * (1.0 - r);\n" +
            "  float sky = 0.5 + 0.5 * N.y;\n" +
            "  vec3 amb = mix(vec3(0.20, 0.19, 0.18), vec3(0.42, 0.42, 0.44), sky);\n" +
            "  float spec = pow(max(dot(N, H), 0.0), mix(300.0, 8.0, r)) * gloss;\n" +
            "  vec3 R = reflect(-V, N);\n" +
            "  vec3 env = mix(vec3(0.10, 0.09, 0.08), vec3(0.85, 0.86, 0.88), smoothstep(-0.5, 0.9, R.y));\n" +
            "  vec3 F0 = mix(vec3(0.04), base.rgb, uMetal);\n" +
            "  vec3 F = F0 + (vec3(1.0) - F0) * min(pow(1.0 - nv, 5.0), 0.5) * gloss;\n" +
            "  vec3 c = base.rgb * (amb + 0.85 * diff) * (1.0 - uMetal)\n" +
            "         + env * F * mix(0.25, 1.0, uMetal) + spec * mix(vec3(0.6), base.rgb, uMetal) + uEmit;\n" +
            "  c = pow(clamp(c, 0.0, 1.0), vec3(1.0 / 2.2));\n" +
            "  float a = clamp(base.a + spec * (1.0 - base.a), 0.0, 1.0);\n" +
            "  gl_FragColor = vec4(c, a); }";
}
