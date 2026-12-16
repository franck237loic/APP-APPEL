package com.furthermarket.livepip;

import android.Manifest;
import android.app.Activity;
import android.app.PictureInPictureParams;
import android.content.Context;
import android.content.res.Configuration;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Color;
import android.graphics.Outline;
import android.graphics.SurfaceTexture;
import android.media.AudioManager;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.util.Base64;
import android.util.Rational;
import android.view.Gravity;
import android.view.TextureView;
import android.view.View;
import android.view.ViewGroup;
import android.view.ViewOutlineProvider;
import android.widget.FrameLayout;

import org.apache.cordova.CallbackContext;
import org.apache.cordova.CordovaPlugin;
import org.apache.cordova.PluginResult;
import org.json.JSONArray;
import org.json.JSONObject;
import org.webrtc.Camera1Enumerator;
import org.webrtc.Camera2Enumerator;
import org.webrtc.CameraEnumerator;
import org.webrtc.CameraVideoCapturer;
import org.webrtc.EglBase;
import org.webrtc.EglRenderer;
import org.webrtc.GlRectDrawer;
import org.webrtc.SurfaceTextureHelper;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.WebSocket;
import okhttp3.WebSocketListener;

/**
 * LiveHost Android (2.11.0) : streamer et invite natifs, MEME API JS que LiveHost iOS (cordova.plugins.liveHost),
 * memes evenements, memes messages. La page ne voit aucune difference ; elle lit getInfo() pour ce qui change.
 *
 *  - camera : Camera2 (WebRTC), image 480x854 traitee en OpenGL (LHVideo) : effets, fond detoure (ML Kit), grille
 *  - apercu : TextureView plein ecran SOUS la WebView transparente (comme iOS) ; mini-lecteur : au-dessus, sans
 *    capter les touchers ; PiP : toute l'activite (pipMode 'app'), l'apercu remplit la petite fenetre
 *  - salle mediasoup : LHMs (meme pont que LHMsBridge.m), une seule usine WebRTC
 *  - son : micro de WebRTC (annulation d'echo du telephone) + musique / sons courts melanges (LHAudio)
 *  - WebSocket du live : OkHttp (startLive, reconnect, sendText, evenements message / closed)
 *
 * Differences assumees (getInfo) :
 *  - pas d'encodeur MP4 : startEncoding / stopEncoding repondent ok sans rien envoyer (le live passe par la salle
 *    mediasoup depuis 2.0.0, l'envoi MP4 n'est plus utilise) -> encoding: false
 *  - appel direct P2P (guestSignal) non pris en charge : remplace par la salle mediasoup
 *  - camera en arriere-plan (hors PiP) : coupee par Android ; la derniere image est repetee -> multitasking: false
 */
public class LiveHost extends CordovaPlugin {

    static final String VERSION = "2.11.0";
    private static final float Z_BEHIND = -1f, Z_FLOATING = 2f, Z_PIP = 3f;   // la WebView est a 0
    private static final int REQ_CAM = 47101, REQ_MIC = 47102;
    private static final int CAPTURE_W = 960, CAPTURE_H = 540, CAPTURE_FPS = 30;   // le plus proche du 480p 16:9

    // Un seul responsable du PiP : quand LiveHost le veut, LivePip ne touche pas aux reglages PiP
    static volatile boolean pipOwned;

    private static final Set<String> ACTIONS = new HashSet<>(Arrays.asList(
            "events", "getInfo", "startPreview", "flip", "setPreviewHidden", "startLive", "stopLive", "setMicEnabled",
            "setCameraEnabled", "startPip", "configure", "sendText", "startEncoding", "stopEncoding", "reconnect",
            "stopPreview", "setFloating", "setFrame", "setEffect", "deepar", "facebetter", "face3d", "setBackground", "setCameraOffImage", "music",
            "shortSong", "stopShortSong", "setGridBackground", "guestAdd", "guestSignal", "guestRemove", "guestSetCam",
            "guestSetMic", "ms", "callStart", "callStop", "callRoom", "setGrid"));

    private final Handler main = new Handler(Looper.getMainLooper());
    private final ExecutorService work = Executors.newSingleThreadExecutor();   // decodage d'images, telechargements
    private CallbackContext events;

    // moteur (cree une fois, garde jusqu'a la fermeture de l'app : l'usine WebRTC partage son contexte OpenGL)
    private EglBase root;
    private SurfaceTextureHelper sth;
    private LHVideo video;
    private LHAudio audio;
    private LHMs ms;

    // camera
    private CameraEnumerator enumerator;
    private CameraVideoCapturer capturer;
    private String camName;
    private boolean front = true, cameraLost;

    // apercu
    private FrameLayout container;
    private TextureView texture;
    private EglRenderer renderer;
    private boolean miniFloating, previewHidden, inPip;
    private float radiusPx, floatRadiusPx;
    private JSONObject floatRect;

    // live / appel
    private volatile boolean live, callMode;
    private boolean manual, wsOpen, encoding, pendingIsReconnect, pipEnabled = true, guestSignalWarned;
    private boolean camOn = true, micOn = true;
    private final List<LHMs.Guest> guests = new CopyOnWriteArrayList<>();
    private OkHttpClient http;
    private WebSocket ws;
    private String wsUrl, metadata;
    private CallbackContext startLiveCb, permCb;
    private volatile CallbackContext callStartCb;
    private volatile long callStartGeneration;
    private int gridBgGen;

    // son du telephone pendant le live
    private boolean audioSessionOn, savedSpeaker;
    private int savedMode;

    // ================================================================== Cordova

    @Override
    public boolean execute(final String action, final JSONArray args, final CallbackContext cb) {
        if (!ACTIONS.contains(action)) return false;
        if ("events".equals(action)) {
            events = cb;
            PluginResult r = new PluginResult(PluginResult.Status.NO_RESULT);
            r.setKeepCallback(true);
            cb.sendPluginResult(r);
            return true;
        }
        main.post(new Runnable() { @Override public void run() {
            try { handle(action, args, cb); }
            catch (Exception e) { cb.error(action + " : " + (e.getMessage() != null ? e.getMessage() : e.getClass().getSimpleName())); }
        } });
        return true;
    }

    private void handle(String action, JSONArray a, CallbackContext cb) throws Exception {
        switch (action) {
            case "getInfo": getInfo(cb); break;
            case "startPreview": startPreview(a.optString(0, "user"), cb); break;
            case "flip": flip(cb); break;
            case "setPreviewHidden": setPreviewHidden(a.optBoolean(0, false)); cb.success(); break;
            case "startLive": startLive(a.optString(0, ""), a.isNull(1) ? "" : a.optString(1, ""), cb); break;
            case "stopLive": stopLiveInternal(); cb.success(); break;
            case "setMicEnabled": setMicEnabled(a.optBoolean(0, true)); cb.success(); break;
            case "setCameraEnabled": setCameraEnabled(a.optBoolean(0, true)); cb.success(); break;
            case "startPip": startPip(cb); break;
            case "configure": configure(a.optJSONObject(0), cb); break;
            case "sendText": sendText(a.optString(0, ""), cb); break;
            case "startEncoding": startEncoding(cb); break;
            case "stopEncoding": stopEncoding(cb); break;
            case "reconnect": reconnect(a.optString(0, ""), cb); break;
            case "stopPreview": stopEverything(); cb.success(); break;
            case "setFloating": setFloating(a.optBoolean(0, false), a.optJSONObject(1), (float) a.optDouble(2, 0), cb); break;
            case "setFrame": if (miniFloating && !inPip) applyFloatRect(a.optJSONObject(0)); cb.success(); break;
            case "setEffect": setEffect(a.optJSONObject(0), cb); break;
            case "deepar": deepar(a.optJSONObject(0), cb); break;
            case "facebetter": ensureEngine(); video.setFaceBetter(cordova.getActivity(), new LHFaceBetter.Host() {
                    @Override public void step(String m) { LiveHost.this.step(m); }
                    @Override public void error(String m) { emitMsg("error", m); }
                }, a.isNull(0) ? null : a.optJSONObject(0)); cb.success(); break;
            case "face3d": ensureEngine(); video.setFace3D(cordova.getActivity(), new LHFace3D.Host() {
                    @Override public void step(String m) { LiveHost.this.step(m); }
                    @Override public void error(String m) { emitMsg("error", m); }
                }, a.isNull(0) || a.optJSONObject(0) == null ? "" : a.optJSONObject(0).optString("model", "")); cb.success(); break;
            case "setBackground": setBackground(a.isNull(0) ? null : a.optString(0, null), cb); break;
            case "setCameraOffImage": setCameraOffImage(a.isNull(0) ? null : a.optString(0, null), cb); break;
            case "music": music(a.optString(0, ""), a.optJSONObject(1)); cb.success(); break;
            case "shortSong": shortSong(a.optString(0, ""), cb); break;
            case "stopShortSong": if (audio != null) audio.stopShortSong(); cb.success(); break;
            case "setGridBackground": setGridBackground(a.optString(0, ""), cb); break;
            case "guestAdd": guestAdd(a.optString(0, ""), a.optString(1, "Invité"), cb); break;
            case "guestSignal": guestSignal(); cb.success(); break;
            case "guestRemove": guestRemove(a.optString(0, "")); cb.success(); break;
            case "guestSetCam": { LHMs.Guest g = guestById(a.optString(0, "")); if (g != null) g.camOn = a.optBoolean(1, true); cb.success(); break; }
            case "guestSetMic": { LHMs.Guest g = guestById(a.optString(0, "")); if (g != null) g.setMic(a.optBoolean(1, true)); cb.success(); break; }
            case "ms": msCall(a.optString(0, ""), a.optJSONObject(1), cb); break;
            case "callStart": callStart(a, cb); break;
            case "callStop": callStopInternal(); cb.success(); break;
            case "callRoom": callRoom(a.optJSONArray(0), a.optString(1, "")); cb.success(); break;
            case "setGrid": setGrid(a.optJSONArray(0), a.optBoolean(1, false)); cb.success(); break;
            default: cb.error("action inconnue : " + action);
        }
    }

    // ================================================================== evenements vers la page

    private void emit(final String type, final JSONObject extra) {
        main.post(new Runnable() { @Override public void run() {
            CallbackContext e = events;
            if (e == null) return;
            try {
                JSONObject d = extra != null ? new JSONObject(extra.toString()) : new JSONObject();
                d.put("type", type);
                PluginResult r = new PluginResult(PluginResult.Status.OK, d);
                r.setKeepCallback(true);
                e.sendPluginResult(r);
            } catch (Exception ex) { /* evenement perdu */ }
        } });
    }

    private void emitMsg(String type, String message) {
        JSONObject o = new JSONObject();
        try { if (message != null) o.put("message", message); } catch (Exception e) { /* rien */ }
        emit(type, o);
    }

    private void step(String m) { emitMsg("step", m); }

    // getInfo() (2.11.0) : MEME forme sur iOS et Android, la page decide d'apres ces valeurs
    private void getInfo(CallbackContext cb) throws Exception {
        boolean pipOk = Build.VERSION.SDK_INT >= 26 && cordova.getActivity().getPackageManager()
                .hasSystemFeature(android.content.pm.PackageManager.FEATURE_PICTURE_IN_PICTURE);
        JSONObject r = new JSONObject();
        r.put("version", VERSION);
        r.put("platform", "android");
        r.put("pipMode", "app");                       // toute l'activite passe en petite fenetre
        r.put("pipSupported", pipOk);
        r.put("autoPip", pipOk && Build.VERSION.SDK_INT >= 31);
        r.put("floating", true);
        r.put("background", true);                     // setBackground (ML Kit)
        r.put("deepar", true);
        r.put("facebetter", true);                     // facebetter({ appId, appKey, ... }) ; deepar({ key, effect })
        r.put("face3d", true);                         // face3d({ model }) : accessoire 3D maison (www/face3d/<model>.glb)
        r.put("encoding", false);                      // pas d'envoi MP4 : salle mediasoup seulement
        r.put("multitasking", false);                  // camera coupee en arriere-plan (hors PiP)
        r.put("sfu", true);
        r.put("guestCall", true);                      // invite natif (callStart / callRoom / msBindVideo)
        r.put("previewArea", "webview");               // apercu / grille poses exactement sur la WebView (iOS : 'screen')
        cb.success(r);
    }

    // ================================================================== moteur

    private final LHAudio.Log log = new LHAudio.Log() {
        @Override public void step(String m) { LiveHost.this.step(m); }
        @Override public void error(String m) { emitMsg("error", m); }
    };

    private void ensureEngine() {
        if (root != null) return;
        Context ctx = cordova.getActivity().getApplicationContext();
        LHMs.initWebRtc(ctx);                           // bibliotheque native de WebRTC chargee avant la camera
        root = EglBase.create();
        sth = SurfaceTextureHelper.create("livehost.gl", root.getEglBaseContext());
        audio = new LHAudio(ctx.getCacheDir(), log);
        video = new LHVideo(sth.getHandler(), new LHVideo.Source() {
            @Override public boolean mediaActive() { return live || callMode; }
            @Override public boolean callMode() { return callMode; }
            @Override public List<LHMs.Guest> guests() { return guests; }
            @Override public LHMs.Main main() { return ms != null ? ms.main() : null; }
            @Override public void firstFrame(int w, int h) { emitMsg("firstFrame", w + "x" + h); }
            @Override public void error(String m) { emitMsg("error", m); }
        });
        ms = new LHMs(ctx, root.getEglBaseContext(), audio, new LHMs.Emit() {
            @Override public void emit(JSONObject e) {
                try { e.put("type", "msPc"); } catch (Exception ex) { return; }
                CallbackContext c = events;
                if (c == null) return;
                PluginResult r = new PluginResult(PluginResult.Status.OK, e);
                r.setKeepCallback(true);
                c.sendPluginResult(r);
            }
        }, new LHMs.Resolver() {
            @Override public LHMs.Media resolve(String owner) { return guestById(owner); }
        }, log);
        http = new OkHttpClient.Builder().readTimeout(0, TimeUnit.MILLISECONDS).build();
    }

    // ================================================================== apercu camera

    // Autorisations camera puis micro : la camera bloque l'apercu, le micro est demande en meme temps
    private void startPreview(String facing, CallbackContext cb) {
        front = !"environment".equals(facing);
        if (cordova.hasPermission(Manifest.permission.CAMERA)) {
            startPreviewAllowed(cb);
            return;
        }
        permCb = cb;
        cordova.requestPermissions(this, REQ_CAM, new String[] { Manifest.permission.CAMERA, Manifest.permission.RECORD_AUDIO });
    }

    @Override
    @SuppressWarnings("deprecation")
    public void onRequestPermissionResult(int code, String[] perms, int[] res) { permissionResult(code); }

    @Override
    public void onRequestPermissionsResult(int code, String[] perms, int[] res) { permissionResult(code); }

    // Les deux rappels peuvent arriver (selon la version de Cordova) : traite une seule fois
    private void permissionResult(int code) {
        if (code == REQ_CAM) {
            if (permCb == null) return;
            final CallbackContext cb = permCb;
            permCb = null;
            main.post(new Runnable() { @Override public void run() {
                if (cordova.hasPermission(Manifest.permission.CAMERA)) startPreviewAllowed(cb);
                else cb.error("PERMISSION_DENIED caméra refusée");
            } });
            return;
        }

        if (code == REQ_MIC) {
            final CallbackContext cb = callStartCb;
            if (cb == null) return;
            callStartCb = null;
            final long generation = callStartGeneration;
            main.post(new Runnable() { @Override public void run() {
                if (generation != callStartGeneration) {
                    cb.error("Appel annulé");
                } else if (cordova.hasPermission(Manifest.permission.RECORD_AUDIO)) {
                    startCallAllowed(cb, generation);
                } else {
                    cb.error("PERMISSION_DENIED micro refusé");
                }
            } });
        }
    }

    private String cameraFor(boolean wantFront) {
        for (String n : enumerator.getDeviceNames()) if (enumerator.isFrontFacing(n) == wantFront) return n;
        String[] all = enumerator.getDeviceNames();
        return all.length > 0 ? all[0] : null;
    }

    private void startPreviewAllowed(CallbackContext cb) {
        ensureEngine();
        Context ctx = cordova.getActivity().getApplicationContext();
        if (capturer == null) {
            if (enumerator == null) enumerator = Camera2Enumerator.isSupported(ctx) ? new Camera2Enumerator(ctx) : new Camera1Enumerator(true);
            camName = cameraFor(front);
            if (camName == null) { cb.error("Caméra introuvable"); return; }
            capturer = enumerator.createCapturer(camName, cameraEvents);
            if (capturer == null) { cb.error("Impossible d'ouvrir la caméra"); return; }
            front = enumerator.isFrontFacing(camName);
            capturer.initialize(sth, ctx, video);
            capturer.startCapture(CAPTURE_W, CAPTURE_H, CAPTURE_FPS);
            cameraLost = false;
        }
        final boolean f = front;
        video.post(new Runnable() { @Override public void run() { video.setFront(f); } });
        installPreview();
        View web = webView.getView();
        String diag = "running=1 | " + camName + " | front=" + front + " | webView=" + web.getClass().getSimpleName()
                + " | parent=" + parentView().getClass().getSimpleName() + " | container=" + container.getWidth() + "x" + container.getHeight();
        emitMsg("previewDiag", diag);
        JSONObject r = new JSONObject();
        try { r.put("multitasking", false); } catch (Exception e) { /* rien */ }
        cb.success(r);
    }

    private final CameraVideoCapturer.CameraEventsHandler cameraEvents = new CameraVideoCapturer.CameraEventsHandler() {
        @Override public void onCameraError(String e) { cameraLost = true; emitMsg("error", "Caméra : " + e); }
        @Override public void onCameraDisconnected() { cameraLost = true; emitMsg("interrupted", "caméra coupée (arrière-plan ou autre app)"); }
        @Override public void onCameraFreezed(String e) { emitMsg("step", "caméra figée : " + e); }
        @Override public void onCameraOpening(String name) { }
        @Override public void onFirstFrameAvailable() { }
        @Override public void onCameraClosed() { }
    };

    // Apercu plein ecran SOUS la WebView (transparente) ; meme image que la PiP et le live
    private void installPreview() {
        if (container != null) return;
        Activity act = cordova.getActivity();
        container = new FrameLayout(act);
        container.setBackgroundColor(Color.BLACK);
        container.setClickable(false);
        container.setFocusable(false);
        container.setOutlineProvider(new ViewOutlineProvider() {
            @Override public void getOutline(View v, Outline o) { o.setRoundRect(0, 0, v.getWidth(), v.getHeight(), radiusPx); }
        });
        container.setClipToOutline(true);
        texture = new TextureView(act);
        renderer = new EglRenderer("livehost");
        renderer.init(root.getEglBaseContext(), EglBase.CONFIG_PLAIN, new GlRectDrawer());
        final EglRenderer r = renderer;
        texture.setSurfaceTextureListener(new TextureView.SurfaceTextureListener() {
            @Override public void onSurfaceTextureAvailable(SurfaceTexture st, int w, int h) {
                r.createEglSurface(st);
                if (h > 0) r.setLayoutAspectRatio(w / (float) h);   // l'image remplit (comme AspectFill)
            }
            @Override public void onSurfaceTextureSizeChanged(SurfaceTexture st, int w, int h) {
                if (h > 0) r.setLayoutAspectRatio(w / (float) h);
            }
            @Override public boolean onSurfaceTextureDestroyed(SurfaceTexture st) {
                final CountDownLatch done = new CountDownLatch(1);
                r.releaseEglSurface(new Runnable() { @Override public void run() { done.countDown(); } });
                try { done.await(1, TimeUnit.SECONDS); } catch (InterruptedException e) { /* rien */ }
                return true;
            }
            @Override public void onSurfaceTextureUpdated(SurfaceTexture st) { }
        });
        container.addView(texture, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT, Gravity.CENTER));
        FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT);
        lp.gravity = Gravity.TOP | Gravity.START;
        parentView().addView(container, 0, lp);
        fillParent();                                   // exactement sur la WebView
        webView.getView().addOnLayoutChangeListener(webLayout);
        container.setTranslationZ(Z_BEHIND);
        webView.getView().setBackgroundColor(Color.TRANSPARENT);
        video.post(new Runnable() { @Override public void run() { video.setDisplay(r); } });
        if (pipSupported()) emitMsg("pipPossible", "oui");
    }

    private void removePreview() {
        if (container == null) return;
        webView.getView().removeOnLayoutChangeListener(webLayout);
        video.post(new Runnable() { @Override public void run() { video.setDisplay(null); } });
        final EglRenderer r = renderer;
        ViewGroup p = (ViewGroup) container.getParent();
        if (p != null) p.removeView(container);   // la surface est rendue (onSurfaceTextureDestroyed)
        container = null;
        texture = null;
        renderer = null;
        if (r != null) r.release();
    }

    private void flip(final CallbackContext cb) {
        if (capturer == null) { cb.error("Aperçu non démarré"); return; }
        String other = cameraFor(!front);
        if (other == null || other.equals(camName)) { cb.error("Caméra introuvable"); return; }
        final String next = other;
        capturer.switchCamera(new CameraVideoCapturer.CameraSwitchHandler() {
            @Override public void onCameraSwitchDone(final boolean isFront) {
                main.post(new Runnable() { @Override public void run() {
                    camName = next;
                    front = isFront;
                    video.post(new Runnable() { @Override public void run() { video.setFront(isFront); } });
                    cb.success(isFront ? "user" : "environment");
                } });
            }
            @Override public void onCameraSwitchError(final String e) {
                main.post(new Runnable() { @Override public void run() { cb.error(e != null ? e : "Caméra introuvable"); } });
            }
        }, next);
    }

    private void setPreviewHidden(boolean hidden) {
        // Mini-lecteur : la page du live est masquee mais la camera doit rester visible dans la fenetre
        if (hidden && miniFloating) return;
        previewHidden = hidden;
        if (container != null && !inPip) container.setVisibility(hidden ? View.INVISIBLE : View.VISIBLE);
    }

    // ================================================================== mini-lecteur interne (1.4.2)

    private float density() { return webView.getView().getResources().getDisplayMetrics().density; }

    private ViewGroup parentView() { return (ViewGroup) webView.getView().getParent(); }

    private void applyFloatRect(JSONObject rect) {
        if (rect == null || container == null) return;
        floatRect = rect;
        float d = density();
        View web = webView.getView();
        container.setX(web.getX() + (float) rect.optDouble("x", 0) * d);
        container.setY(web.getY() + (float) rect.optDouble("y", 0) * d);
        int w = Math.max(1, Math.round((float) rect.optDouble("width", 0) * d));
        int h = Math.max(1, Math.round((float) rect.optDouble("height", 0) * d));
        ViewGroup.LayoutParams lp = container.getLayoutParams();
        if (lp.width != w || lp.height != h) { lp.width = w; lp.height = h; container.setLayoutParams(lp); }
    }

    // Plein ecran = EXACTEMENT le rectangle de la WebView (pas tout le parent : barre de navigation, etc.). La page
    // place ses etiquettes sur la grille avec innerWidth / innerHeight (getInfo.previewArea = 'webview') : memes cases.
    private void fillParent() {
        if (container == null) return;
        View web = webView.getView();
        int w = web.getWidth() > 0 ? web.getWidth() : ViewGroup.LayoutParams.MATCH_PARENT;
        int h = web.getHeight() > 0 ? web.getHeight() : ViewGroup.LayoutParams.MATCH_PARENT;
        container.setX(web.getX());
        container.setY(web.getY());
        ViewGroup.LayoutParams lp = container.getLayoutParams();
        if (lp.width != w || lp.height != h) {
            lp.width = w;
            lp.height = h;
            container.setLayoutParams(lp);
        }
    }

    // PiP : toute la petite fenetre (MATCH_PARENT). Pas la taille de la WebView : au moment ou Android passe en PiP
    // elle a encore sa taille plein ecran -> la grille restait grande, on n'en voyait qu'un morceau
    private void fillWindow() {
        if (container == null) return;
        container.setX(0);
        container.setY(0);
        ViewGroup.LayoutParams lp = container.getLayoutParams();
        if (lp.width != ViewGroup.LayoutParams.MATCH_PARENT || lp.height != ViewGroup.LayoutParams.MATCH_PARENT) {
            lp.width = ViewGroup.LayoutParams.MATCH_PARENT;
            lp.height = ViewGroup.LayoutParams.MATCH_PARENT;
            container.setLayoutParams(lp);
        }
    }

    // La WebView change de taille / place (clavier, rotation, barres, PiP) : l'apercu suit
    private final View.OnLayoutChangeListener webLayout = new View.OnLayoutChangeListener() {
        @Override public void onLayoutChange(View v, int l, int t, int r, int b, int ol, int ot, int or, int ob) {
            if (container == null || (miniFloating && !inPip)) return;
            if (l != ol || t != ot || r != or || b != ob) { if (inPip) fillWindow(); else fillParent(); }
        }
    };

    // setFloating(floating, rect, radius) : true = camera AU-DESSUS de la page, a la place de rect, coins arrondis,
    // sans capter les touchers ; false = plein ecran SOUS la page
    private void setFloating(boolean floating, JSONObject rect, float radius, CallbackContext cb) {
        if (container == null) { cb.error("Aperçu non démarré"); return; }
        miniFloating = floating;
        floatRadiusPx = floating ? radius * density() : 0;
        if (!inPip) {
            if (floating) {
                if (rect != null) applyFloatRect(rect);
                radiusPx = floatRadiusPx;
                container.setTranslationZ(Z_FLOATING);
                container.setVisibility(View.VISIBLE);
            } else {
                fillParent();
                radiusPx = 0;
                container.setTranslationZ(Z_BEHIND);
            }
            container.invalidateOutline();
        } else if (rect != null) {
            floatRect = rect;
        }
        step(floating ? "mini-lecteur : caméra au-dessus de la page" : "mini-lecteur fermé : caméra plein écran");
        cb.success();
    }

    // ================================================================== effets (1.5.0) / fond (1.5.1)

    // { matrix: [9], bias: [3], scale, offset, blur } ; null / {} = aucun effet
    private void setEffect(JSONObject p, final CallbackContext cb) {
        ensureEngine();
        JSONArray m = p != null ? p.optJSONArray("matrix") : null, b = p != null ? p.optJSONArray("bias") : null;
        final boolean hasM = m != null && m.length() == 9 && b != null && b.length() == 3;
        final float[] mm = hasM ? new float[9] : null, bb = hasM ? new float[3] : null;
        if (hasM) {
            for (int i = 0; i < 9; i++) mm[i] = (float) m.optDouble(i, 0);
            for (int i = 0; i < 3; i++) bb[i] = (float) b.optDouble(i, 0);
        }
        final float blur = p != null ? (float) Math.max(0, p.optDouble("blur", 0)) : 0;
        final float k = p != null ? (float) p.optDouble("scale", 1) : 1;
        final float o = p != null ? (float) p.optDouble("offset", 0) : 0;
        final float smooth = p != null ? (float) Math.max(0, Math.min(1, p.optDouble("smooth", 0))) : 0;
        video.post(new Runnable() { @Override public void run() {
            video.setEffect(mm, bb, k, o, blur, smooth);
            main.post(new Runnable() { @Override public void run() {
                boolean on = hasM || blur > 0 || smooth > 0;
                step(on ? String.format(Locale.ROOT, "effet actif (matrice=%s, flou=%.1f)", hasM ? "oui" : "non", blur) : "effet : aucun");
                cb.success();
            } });
        } });
    }

    // deepar({ key, effect }) : effet visage DeepAR (nom du fichier assets/deepar/<effect>.deepar) ;
    // effect vide ou null : DeepAR arrete et libere. La cle de licence est gardee pour la suite.
    private LHDeepAR deepar;
    private void deepar(JSONObject p, CallbackContext cb) {
        ensureEngine();
        JSONObject touch = p != null ? p.optJSONObject("touch") : null;
        if (touch != null) {                           // { touch: { x, y, type } } : doigt sur l apercu
            if (deepar != null) deepar.touch((float) touch.optDouble("x"), (float) touch.optDouble("y"), touch.optString("type"));
            cb.success(); return;
        }
        if (p != null && p.has("testFace")) {          // essai : image fixe a la place de la camera (null : camera)
            String s = p.isNull("testFace") ? null : p.optString("testFace");
            video.setTestFace(s != null ? decodeDataUrl(s) : null);
            cb.success(); return;
        }
        String key = p != null ? p.optString("key", "") : "";
        String effect = p != null && !p.isNull("effect") ? p.optString("effect", "") : "";
        if (deepar == null) {
            if (effect.isEmpty()) { cb.success(); return; }
            deepar = new LHDeepAR(cordova.getActivity(), video, new LHDeepAR.Host() {
                @Override public void step(String m) { LiveHost.this.step(m); }
                @Override public void error(String m) { emitMsg("error", m); }
            });
        }
        deepar.set(key, effect);
        cb.success();
    }

    // dataUrl / base64 -> Bitmap (null si illisible)
    private static Bitmap decodeDataUrl(String s) {
        try {
            int comma = s.indexOf(',');
            String b64 = s.startsWith("data:") && comma >= 0 ? s.substring(comma + 1) : s;
            byte[] data = Base64.decode(b64, Base64.DEFAULT);
            return BitmapFactory.decodeByteArray(data, 0, data.length);
        } catch (Exception e) {
            return null;
        }
    }

    // Image de fond derriere la personne (detouree par ML Kit) ; null = retrait
    private void setBackground(final String s, final CallbackContext cb) {
        ensureEngine();
        work.execute(new Runnable() { @Override public void run() {
            Bitmap src = (s != null && !s.isEmpty()) ? decodeDataUrl(s) : null;
            if (s != null && !s.isEmpty() && src == null) { cb.error("Image de fond invalide"); return; }
            final int w = src != null ? src.getWidth() : 0, h = src != null ? src.getHeight() : 0;
            final Bitmap fitted = src != null ? LHVideo.cover(src, 1f) : null;
            if (src != null) src.recycle();
            video.post(new Runnable() { @Override public void run() {
                video.setBackground(fitted);
                step(fitted != null ? "fond actif (" + w + "x" + h + ", détourage ML Kit)" : "fond : aucun");
                cb.success();
            } });
        } });
    }

    // Image envoyee quand la camera est coupee (photo de profil composee par la page) ; null = noir
    private void setCameraOffImage(final String s, final CallbackContext cb) {
        ensureEngine();
        work.execute(new Runnable() { @Override public void run() {
            Bitmap src = (s != null && !s.isEmpty()) ? decodeDataUrl(s) : null;
            if (s != null && !s.isEmpty() && src == null) { cb.error("Image camera coupee invalide"); return; }
            final Bitmap fitted = src != null ? LHVideo.cover(src, 1f) : null;
            if (src != null) src.recycle();
            video.post(new Runnable() { @Override public void run() {
                video.setOffImage(fitted);
                step(fitted != null ? "camera coupee : image de la page prete" : "camera coupee : noir");
                cb.success();
            } });
        } });
    }

    private void setCameraEnabled(final boolean on) {
        camOn = on;
        if (video == null) return;
        video.post(new Runnable() { @Override public void run() { video.setCamOn(on); } });
    }

    private void setMicEnabled(final boolean on) {
        micOn = on;
        if (audio != null) audio.micOn = on;
        if (video != null) video.post(new Runnable() { @Override public void run() { video.setMicOn(on); } });
    }

    // ================================================================== pilotage par la page (1.4.0)

    private void configure(JSONObject o, CallbackContext cb) {
        if (o != null && o.has("pip") && !o.isNull("pip")) {
            pipEnabled = o.optBoolean("pip", true);
            updatePipParams();
        }
        step("configure : PiP " + (pipEnabled ? "activé" : "désactivé"));
        cb.success();
    }

    private void sendText(String text, CallbackContext cb) {
        WebSocket s = ws;
        if (s == null || !wsOpen) { cb.error("WebSocket fermé"); return; }
        if (s.send(text)) cb.success(); else cb.error("WebSocket fermé");
    }

    // 2.0.0 : la camera part par la salle mediasoup, le serveur fabrique le live. Pas d'encodeur MP4 sur Android.
    private void startEncoding(CallbackContext cb) {
        if (!live || !wsOpen) { cb.error("WebSocket fermé"); return; }
        encoding = true;
        step("envoi vidéo : la caméra part par la salle mediasoup (pas d'encodeur MP4 sur Android)");
        cb.success();
    }

    private void stopEncoding(CallbackContext cb) {
        encoding = false;
        step("envoi vidéo arrêté (grille faite par le serveur)");
        cb.success();
    }

    // ================================================================== live

    private boolean mediaActive() { return live || callMode; }

    // metadata non vide : mode historique (envoyee a l'ouverture, une coupure arrete le live) ;
    // vide : mode pilote par la page (une coupure emet 'closed', camera / micro gardes)
    private void startLive(String url, String meta, CallbackContext cb) {
        if (!url.startsWith("ws://") && !url.startsWith("wss://")) { cb.error("URL WebSocket invalide"); return; }
        if (capturer == null) { cb.error("Aperçu non démarré"); return; }
        if (live) { cb.error("Déjà en live"); return; }
        if (!cordova.hasPermission(Manifest.permission.RECORD_AUDIO)) {
            cordova.requestPermission(this, REQ_MIC, Manifest.permission.RECORD_AUDIO);
            cb.error("Micro : autorisation refusée");
            return;
        }
        manual = meta.isEmpty() || "{}".equals(meta) || "null".equals(meta);
        step(manual ? "startLive reçu (mode piloté par la page)" : "startLive reçu");
        audioSessionBegin();
        step("micro OK, connexion WebSocket…");
        metadata = manual ? null : meta;
        startLiveCb = cb;
        pendingIsReconnect = false;
        wsOpen = false;
        encoding = !manual;
        live = true;
        wsUrl = url;
        openSocket(url);
        updatePipParams();
        startOpenTimeout();
    }

    private void startOpenTimeout() {
        final WebSocket s = ws;
        main.postDelayed(new Runnable() { @Override public void run() {
            if (live && ws == s && !wsOpen && startLiveCb != null) failStartLive("Timeout serveur");
        } }, 8000);
    }

    private void openSocket(String url) {
        wsOpen = false;
        ws = http.newWebSocket(new Request.Builder().url(url).build(), new WsListener());
    }

    // Ferme le WebSocket courant sans rien emettre (reconnect / arret). Camera et micro intacts.
    private void closeSocketQuietly() {
        wsOpen = false;
        encoding = false;
        WebSocket s = ws;
        ws = null;                                      // les rappels de ce socket sont desormais ignores
        if (s != null) { try { s.close(1000, null); } catch (Exception e) { s.cancel(); } }
    }

    private void reconnect(String url, CallbackContext cb) {
        String u = url != null && !url.isEmpty() ? url : wsUrl;
        if (!live) { cb.error("Pas en live"); return; }
        if (u == null || (!u.startsWith("ws://") && !u.startsWith("wss://"))) { cb.error("URL WebSocket invalide"); return; }
        if (startLiveCb != null) { cb.error("Connexion déjà en cours"); return; }
        step("reconnexion WebSocket…");
        closeSocketQuietly();
        startLiveCb = cb;
        pendingIsReconnect = true;                      // un echec ne coupera pas camera / micro
        wsUrl = u;
        openSocket(u);
        startOpenTimeout();
    }

    private void failStartLive(String why) {
        CallbackContext cb = startLiveCb;
        startLiveCb = null;
        if (pendingIsReconnect) { pendingIsReconnect = false; closeSocketQuietly(); }
        else stopLiveInternal();
        if (cb != null) cb.error(why);
    }

    private void stopLiveInternal() {
        if (!live) return;
        live = false;
        wsOpen = false;
        encoding = false;
        pendingIsReconnect = false;
        gridBgGen++;                                    // fond du live oublie (degrade au prochain live)
        if (video != null) video.post(new Runnable() { @Override public void run() { video.resetLive(); } });
        removeAllGuests();
        WebSocket s = ws;
        ws = null;
        if (s != null) { try { s.close(1000, null); } catch (Exception e) { s.cancel(); } }
        audioSessionEnd();
        updatePipParams();
    }

    private final class WsListener extends WebSocketListener {
        @Override public void onOpen(final WebSocket s, Response r) {
            main.post(new Runnable() { @Override public void run() {
                if (s != ws) return;
                if (!manual && metadata != null && !metadata.isEmpty()) s.send(metadata);
                wsOpen = true;
                boolean wasReconnect = pendingIsReconnect;
                pendingIsReconnect = false;
                emitMsg("connected", wasReconnect ? "reconnexion" : "connexion");
                if (startLiveCb != null) { startLiveCb.success(); startLiveCb = null; }
            } });
        }
        @Override public void onMessage(final WebSocket s, final String text) {
            main.post(new Runnable() { @Override public void run() {
                if (s != ws) return;
                JSONObject o = new JSONObject();
                try { o.put("data", text); } catch (Exception e) { return; }
                emit("message", o);
            } });
        }
        @Override public void onClosing(WebSocket s, int code, String reason) {
            try { s.close(code, null); } catch (Exception e) { /* deja ferme */ }
        }
        @Override public void onClosed(WebSocket s, int code, String reason) {
            socketEnded("fermé par le serveur (code " + code + ")" + (reason != null && !reason.isEmpty() ? " " + reason : ""), code, s);
        }
        @Override public void onFailure(WebSocket s, Throwable t, Response r) {
            socketEnded(t != null && t.getMessage() != null ? t.getMessage() : "connexion perdue", 1006, s);
        }
    }

    private void socketEnded(final String why, final int code, final WebSocket s) {
        main.post(new Runnable() { @Override public void run() {
            if (s != ws) return;                        // ancien socket (reconnect / arret) : ignore
            if (startLiveCb != null) { failStartLive(why); return; }
            if (!live) return;
            JSONObject o = new JSONObject();
            try { o.put("message", why); o.put("code", code); } catch (Exception e) { /* rien */ }
            if (manual) {                               // camera / micro gardes : la page decide
                closeSocketQuietly();
                emit("closed", o);
                return;
            }
            emit("closed", o);
            stopLiveInternal();
        } });
    }

    // ================================================================== son du telephone

    // Live / appel : mode communication (annulation d'echo) et haut-parleur, sauf casque branche
    private void audioSessionBegin() {
        if (audioSessionOn) return;
        AudioManager am = (AudioManager) cordova.getActivity().getSystemService(Context.AUDIO_SERVICE);
        if (am == null) return;
        savedMode = am.getMode();
        savedSpeaker = am.isSpeakerphoneOn();
        am.setMode(AudioManager.MODE_IN_COMMUNICATION);
        boolean headset = am.isWiredHeadsetOn() || am.isBluetoothScoOn() || am.isBluetoothA2dpOn();
        if (!headset) am.setSpeakerphoneOn(true);
        audioSessionOn = true;
    }

    private void audioSessionEnd() {
        if (!audioSessionOn || mediaActive()) return;
        AudioManager am = (AudioManager) cordova.getActivity().getSystemService(Context.AUDIO_SERVICE);
        if (am != null) {
            am.setSpeakerphoneOn(savedSpeaker);
            am.setMode(savedMode);
        }
        audioSessionOn = false;
    }

    // ================================================================== musique / sons courts / fond du live

    private void music(String action, JSONObject a) {
        ensureEngine();
        if (a == null) a = new JSONObject();
        switch (action) {
            case "volume": audio.musicGain = (float) Math.max(0, Math.min(1, a.optDouble("volume", 0.8))); break;
            case "pause": audio.musicPaused = true; break;
            case "resume": audio.musicPaused = false; break;
            case "clear": audio.musicStop(); break;
            case "set":
                if (a.has("volume")) audio.musicGain = (float) Math.max(0, Math.min(1, a.optDouble("volume", 0.8)));
                audio.musicLoad(a.optString("url", ""), a.optDouble("start", 0), a.optDouble("end", 0));
                break;
            default: break;
        }
    }

    private void shortSong(String url, final CallbackContext cb) {
        if (url == null || url.isEmpty()) { cb.error("URL manquante"); return; }
        ensureEngine();
        audio.shortSong(url, new LHAudio.Done() {
            @Override public void ok() { main.post(new Runnable() { @Override public void run() { cb.success(); } }); }
            @Override public void fail(final String m) { main.post(new Runnable() { @Override public void run() { cb.error(m); } }); }
        });
    }

    // Image (FMBackground-Images) a la place du degrade derriere les cases : remplie en 480x854, assombrie a 85 %
    private void setGridBackground(final String url, final CallbackContext cb) {
        ensureEngine();
        final int gen = ++gridBgGen;
        if (url == null || url.isEmpty()) {
            video.post(new Runnable() { @Override public void run() { video.setGridBackground(null); } });
            cb.success();
            return;
        }
        work.execute(new Runnable() { @Override public void run() {
            String err = null;
            Bitmap fitted = null;
            try {
                HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
                c.setConnectTimeout(15000);
                c.setReadTimeout(20000);
                int code = c.getResponseCode();
                if (code != 200) err = "image illisible (HTTP " + code + ")";
                else {
                    InputStream in = c.getInputStream();
                    ByteArrayOutputStream bo = new ByteArrayOutputStream();
                    byte[] buf = new byte[64 * 1024];
                    int n;
                    while ((n = in.read(buf)) > 0) bo.write(buf, 0, n);
                    in.close();
                    byte[] d = bo.toByteArray();
                    Bitmap src = BitmapFactory.decodeByteArray(d, 0, d.length);
                    if (src == null) err = "image illisible (HTTP 200)";
                    else { fitted = LHVideo.cover(src, 0.85f); src.recycle(); }
                }
                c.disconnect();
            } catch (Exception e) {
                err = e.getMessage() != null ? e.getMessage() : "erreur réseau";
            }
            final String error = err;
            final Bitmap img = fitted;
            main.post(new Runnable() { @Override public void run() {
                if (gen != gridBgGen) { if (img != null) img.recycle(); cb.success(); return; }   // un autre fond demande entre-temps
                if (img == null) { cb.error("Fond du live : " + error); return; }
                video.post(new Runnable() { @Override public void run() { video.setGridBackground(img); } });
                step("fond du live applique");
                cb.success();
            } });
        } });
    }

    // ================================================================== invites du streamer (salle)

    private LHMs.Guest guestById(String id) {
        if (id == null) return null;
        for (LHMs.Guest g : guests) if (id.equals(g.gid)) return g;
        return null;
    }

    private final LHMs.Guest.Owner guestOwner = new LHMs.Guest.Owner() {
        @Override public void state(LHMs.Guest g, String message) {
            JSONObject o = new JSONObject();
            try { o.put("id", g.gid); o.put("message", message != null ? message : ""); } catch (Exception e) { return; }
            emit("rtcState", o);
        }
    };

    // guestAdd(id, nom, serveursIce) : une case pour l'invite ; ses connexions viennent ensuite de la page (owner = id)
    private void guestAdd(String id, String name, CallbackContext cb) {
        if (id.isEmpty() || !live) { cb.error("Pas en live"); return; }
        if (guestById(id) != null) { cb.success(); return; }
        if (guests.size() >= LHVideo.MAX_GUESTS) { cb.error("Maximum d'invités"); return; }
        guests.add(new LHMs.Guest(id, name != null && !name.isEmpty() ? name : "Invité", guestOwner));
        guestsChanged();
        cb.success();
    }

    // Appel direct P2P (avant la salle mediasoup) : pas sur Android
    private void guestSignal() {
        if (guestSignalWarned) return;
        guestSignalWarned = true;
        step("appel direct : non pris en charge sur Android (salle mediasoup)");
    }

    private void guestRemove(String id) {
        LHMs.Guest g = guestById(id);
        if (g == null) return;
        guests.remove(g);
        if (ms != null) ms.closeOwner(g.gid);
        g.close();
        guestsChanged();
    }

    private void removeAllGuests() {
        List<LHMs.Guest> gs = new ArrayList<>(guests);
        guests.clear();
        if (ms != null) ms.reset();
        for (LHMs.Guest g : gs) g.close();
    }

    private void guestsChanged() { step("invités : " + guests.size()); }

    // ================================================================== invite natif (1.9.0)

    // callStart([{ audioOnly: true }], cb) : micro seul (appel audio) ou micro + camera.
    // En audioOnly la camera n'est PAS demarree : le micro (WebRTC) et la session
    // audio n'en dependent pas, LHVideo reste au repos (aucune image produite).
    private void callStart(JSONArray a, CallbackContext cb) {
        boolean audioOnly = false;
        JSONObject opts = a == null ? null : a.optJSONObject(0);
        if (opts != null) audioOnly = opts.optBoolean("audioOnly", false);
        if (live) { cb.error("Déjà en live"); return; }
        if (!audioOnly && capturer == null) { cb.error("Caméra non démarrée"); return; }
        if (callMode) { cb.success(); return; }
        if (callStartCb != null) { cb.error("Autorisation microphone déjà en attente"); return; }
        long generation = ++callStartGeneration;
        if (!cordova.hasPermission(Manifest.permission.RECORD_AUDIO)) {
            callStartCb = cb;
            cordova.requestPermission(this, REQ_MIC, Manifest.permission.RECORD_AUDIO);
            return;
        }
        startCallAllowed(cb, generation, audioOnly);
    }

    private void startCallAllowed(CallbackContext cb, long generation, boolean audioOnly) {
        if (generation != callStartGeneration) { cb.error("Appel annulé"); return; }
        if (live) { cb.error("Déjà en live"); return; }
        if (!audioOnly && capturer == null) { cb.error("Caméra non démarrée"); return; }
        if (!cordova.hasPermission(Manifest.permission.RECORD_AUDIO)) {
            cb.error("Micro : autorisation refusée");
            return;
        }
        if (callMode) { cb.success(); return; }
        callMode = true;
        audioSessionBegin();
        updatePipParams();
        step(audioOnly ? "appel natif : micro en marche (audio seul)" : "appel natif : micro + caméra en marche");
        cb.success();
    }

    private void callStopInternal() {
        callStartGeneration++;
        if (callStartCb != null) {
            callStartCb.error("Appel annulé");
            callStartCb = null;
        }
        if (!callMode) return;
        callMode = false;
        gridBgGen++;
        if (video != null) video.post(new Runnable() { @Override public void run() { video.resetLive(); } });
        if (ms != null) ms.reset();
        audioSessionEnd();
        updatePipParams();
    }

    // [x, y, w, h] (px 480x854) -> case coupee a l'image, sinon false
    private static boolean rectFrom(JSONArray a, LHVideo.Plan p) {
        if (a == null || a.length() < 4) return false;
        double x = a.optDouble(0, Double.NaN), y = a.optDouble(1, Double.NaN), w = a.optDouble(2, Double.NaN), h = a.optDouble(3, Double.NaN);
        if (Double.isNaN(x) || Double.isNaN(y) || Double.isNaN(w) || Double.isNaN(h)) return false;
        double x0 = Math.max(0, x), y0 = Math.max(0, y), x1 = Math.min(LHVideo.W, x + w), y1 = Math.min(LHVideo.H, y + h);
        if (x1 - x0 < 2 || y1 - y0 < 2) return false;
        p.x = (float) x0; p.y = (float) y0; p.w = (float) (x1 - x0); p.h = (float) (y1 - y0);
        return true;
    }

    // callRoom([{ id, name, cam, mic, rect }], monId) : participants dans l'ordre des cases (0 = streamer)
    private void callRoom(JSONArray list, String me) {
        ensureEngine();
        final List<LHVideo.Plan> peers = new ArrayList<>();
        if (list != null) {
            for (int i = 0; i < list.length(); i++) {
                JSONObject d = list.optJSONObject(i);
                if (d == null) continue;
                LHVideo.Plan p = new LHVideo.Plan();
                p.id = String.valueOf(d.opt("id") != null ? d.opt("id") : "");
                p.name = d.optString("name", "");
                p.camOn = d.optBoolean("cam", true);
                p.micOn = d.optBoolean("mic", true);
                p.isMe = p.id.equals(me);
                p.isHost = peers.isEmpty();
                p.hasRect = rectFrom(d.optJSONArray("rect"), p);
                peers.add(p);
            }
        }
        video.post(new Runnable() { @Override public void run() { video.setCallPeers(peers); } });
    }

    // setGrid([{ id, name, rect }], forced) : cases de MA grille (streamer), calculees par la page comme le serveur
    private void setGrid(JSONArray list, final boolean forced) {
        ensureEngine();
        final List<LHVideo.Plan> plan = new ArrayList<>();
        if (list != null) {
            for (int i = 0; i < list.length() && plan.size() < LHVideo.MAX_GUESTS + 1; i++) {
                JSONObject d = list.optJSONObject(i);
                if (d == null) continue;
                LHVideo.Plan p = new LHVideo.Plan();
                if (!rectFrom(d.optJSONArray("rect"), p)) continue;
                p.id = String.valueOf(d.opt("id") != null ? d.opt("id") : "");
                p.name = d.optString("name", "");
                p.hasRect = true;
                plan.add(p);
            }
        }
        video.post(new Runnable() { @Override public void run() { video.setGrid(plan, forced); } });
    }

    // ================================================================== salle mediasoup (1.7.0)

    private void msCall(String op, JSONObject args, final CallbackContext cb) {
        ensureEngine();
        if (op == null || op.isEmpty()) { cb.error("opération invalide"); return; }
        ms.call(op, args, new LHMs.Done() {
            @Override public void done(JSONObject result, String error) {
                if (error != null) cb.error(error);
                else cb.success(result != null ? result : new JSONObject());
            }
        });
    }

    // ================================================================== PiP (toute l'activite)

    private boolean pipSupported() {
        return Build.VERSION.SDK_INT >= 26 && cordova.getActivity().getPackageManager()
                .hasSystemFeature(android.content.pm.PackageManager.FEATURE_PICTURE_IN_PICTURE);
    }

    private PictureInPictureParams pipParams(boolean auto) {
        PictureInPictureParams.Builder b = new PictureInPictureParams.Builder().setAspectRatio(new Rational(LHVideo.W, LHVideo.H));
        if (Build.VERSION.SDK_INT >= 31) b.setAutoEnterEnabled(auto);
        return b.build();
    }

    // PiP automatique en quittant l'app (Android 12+) seulement pendant le live / l'appel, jamais sur l'ecran de depart
    private void updatePipParams() {
        if (!pipSupported()) return;
        boolean want = pipEnabled && mediaActive() && container != null;
        boolean was = pipOwned;
        pipOwned = want;
        if (!want && !was) return;                      // jamais servi : les reglages de LivePip restent
        try { cordova.getActivity().setPictureInPictureParams(pipParams(want)); }
        catch (Exception e) { /* activite sans supportsPictureInPicture */ }
    }

    private void startPip(CallbackContext cb) {
        if (container == null || !pipEnabled || !pipSupported()) { cb.error("PiP pas encore possible"); return; }
        try {
            if (cordova.getActivity().enterPictureInPictureMode(pipParams(mediaActive()))) cb.success();
            else cb.error("PiP pas encore possible");
        } catch (Exception e) {
            cb.error("PiP pas encore possible");
        }
    }

    // Entree / sortie du PiP : l'apercu remplit la petite fenetre, devant la page ; au retour il reprend sa place
    private void refreshPip() {
        if (Build.VERSION.SDK_INT < 24) return;
        boolean now = cordova.getActivity().isInPictureInPictureMode();
        if (now == inPip) return;
        inPip = now;
        if (container == null || !mediaActive()) return;   // PiP d'un lecteur (LivePip) : pas le notre
        if (inPip) {
            fillWindow();
            radiusPx = 0;
            container.setTranslationZ(Z_PIP);
            container.setVisibility(View.VISIBLE);
            container.invalidateOutline();
            emit("pipStarted", null);
        } else {
            if (miniFloating) {
                applyFloatRect(floatRect);
                radiusPx = floatRadiusPx;
                container.setTranslationZ(Z_FLOATING);
            } else {
                fillParent();
                container.setTranslationZ(Z_BEHIND);
                container.setVisibility(previewHidden ? View.INVISIBLE : View.VISIBLE);
            }
            container.invalidateOutline();
            emit("pipStopped", null);
        }
    }

    // ================================================================== cycle de vie

    @Override
    public void onPause(boolean multitasking) { refreshPip(); }

    // Retour : la camera coupee par Android (arriere-plan) est relancee
    @Override
    public void onResume(boolean multitasking) {
        refreshPip();
        if (capturer != null && cameraLost) {
            cameraLost = false;
            try { capturer.stopCapture(); } catch (Exception e) { /* deja arretee */ }
            capturer.startCapture(CAPTURE_W, CAPTURE_H, CAPTURE_FPS);
            emit("interruptionEnded", null);
        }
    }

    @Override
    public void onConfigurationChanged(Configuration c) { refreshPip(); }

    @Override
    public void onReset() {
        main.post(new Runnable() { @Override public void run() { stopEverything(); } });
    }

    @Override
    public void onDestroy() {
        stopEverything();
        if (ms != null) ms.release();
        if (video != null) {
            final LHVideo v = video;
            final CountDownLatch done = new CountDownLatch(1);
            v.post(new Runnable() { @Override public void run() { v.releaseGl(); done.countDown(); } });
            try { done.await(1, TimeUnit.SECONDS); } catch (InterruptedException e) { /* rien */ }
        }
        if (sth != null) sth.dispose();
        if (root != null) root.release();
        if (audio != null) audio.release();
        work.shutdownNow();
        root = null;
    }

    // Quitter la page live : live, appel, camera et apercu arretes
    private void stopEverything() {
        if (audio != null) { audio.musicStop(); audio.stopShortSong(); }
        if (deepar != null) deepar.stop();
        callStopInternal();
        stopLiveInternal();
        if (capturer != null) {
            try { capturer.stopCapture(); } catch (Exception e) { /* deja arretee */ }
            capturer.dispose();
            capturer = null;
        }
        removePreview();
        miniFloating = false;
        previewHidden = false;
        radiusPx = 0;
        camOn = true;                                   // la prochaine camera repart allumee
        if (video != null) video.post(new Runnable() { @Override public void run() { video.resetCamera(); } });
        updatePipParams();
    }
}
