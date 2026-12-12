package com.furthermarket.livepip;

import android.app.Activity;
import android.app.PictureInPictureParams;
import android.content.Intent;
import android.content.res.Configuration;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Outline;
import android.graphics.Paint;
import android.graphics.SurfaceTexture;
import android.graphics.RectF;
import android.net.Uri;
import android.opengl.EGL14;
import android.opengl.EGLConfig;
import android.opengl.EGLContext;
import android.opengl.EGLDisplay;
import android.opengl.EGLSurface;
import android.opengl.GLES11Ext;
import android.opengl.GLES20;
import android.os.Build;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.Looper;
import android.util.Rational;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.Surface;
import android.view.TextureView;
import android.view.View;
import android.view.ViewGroup;
import android.view.ViewOutlineProvider;
import android.widget.FrameLayout;

import androidx.media3.common.AudioAttributes;
import androidx.media3.common.C;
import androidx.media3.common.MediaItem;
import androidx.media3.common.MimeTypes;
import androidx.media3.common.PlaybackException;
import androidx.media3.common.Timeline;
import androidx.media3.common.Player;
import androidx.media3.common.TrackSelectionParameters;
import androidx.media3.common.VideoSize;
import androidx.annotation.OptIn;
import androidx.media3.common.util.UnstableApi;
import androidx.media3.exoplayer.DefaultLivePlaybackSpeedControl;
import androidx.media3.exoplayer.DefaultLoadControl;
import androidx.media3.exoplayer.DefaultRenderersFactory;
import androidx.media3.exoplayer.ExoPlayer;

import org.apache.cordova.CallbackContext;
import org.apache.cordova.CordovaPlugin;
import org.apache.cordova.PluginResult;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.FloatBuffer;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Set;

/**
 * LivePip Android (2.9.0) : meme API JS que LivePip iOS (cordova.plugins.livePip), lecteur ExoPlayer (Media3).
 *
 * Chaque lecteur = un FrameLayout (cadre, coins arrondis) + une TextureView (image de la video), poses dans le
 * meme parent que la WebView. La WebView devient transparente : la video se voit a travers la page, a la place
 * de l'element HTML repere (getBoundingClientRect, en px CSS -> px ecran par la densite).
 *
 * Ordre d'affichage par la profondeur (translationZ), jamais en retirant / remettant la vue (la TextureView
 * perdrait son image) : voisins -2, actif -1 (sous la WebView, qui est a 0), mini-lecteur +2, PiP +3.
 *
 * Differences avec iOS :
 *  - PiP : c'est toute l'activite qui passe en petite fenetre (pas le lecteur seul). Le lecteur actif remplit
 *    alors la fenetre, au-dessus de la page ; les autres sont caches. Il faut android:supportsPictureInPicture
 *    sur l'activite (deja ajoute par cordova-plugin-pip dans l'app ; pas repete ici : conflit edit-config).
 *  - PiP automatique en quittant l'app : Android 12+ (setAutoEnterEnabled). Avant : bouton (startPip).
 *  - setTiles (personne en grand du viewer) : pas encore sur Android (accepte, sans effet).
 */
public class LivePip extends CordovaPlugin {

    // ------------------------------------------------------------------ reglages
    private static final String VERSION = "2.11.0";                   // renvoye par getInfo (le meme sur iOS)
    private static final String DEFAULT_ID = "default";               // id du lecteur de l'ancienne API (play / stop)
    // Lecteurs prechauffes (voisins, muets) : debit video plafonne pour limiter les donnees (comme iOS)
    private static final int PRELOAD_MAX_BITRATE = 600000;
    // ... mais jamais une version plus petite que ca (une version 224x100 faisait echouer le decodeur materiel)
    private static final int PRELOAD_MIN_W = 320, PRELOAD_MIN_H = 180;
    // Live HLS : retard vise derriere le direct (iOS : configuredTimeOffsetFromLive = 3 s)
    private static final long LIVE_OFFSET_MS = 3000;
    // 2.11.1 : retard qui ne doit pas grandir (comme hls.js liveMaxLatencyDuration 5) : au-dela de cible + 4 s
    // (blocage reseau, voisin devenu actif...), saut au direct au lieu de rester en retard
    private static final long LIVE_MAX_EXTRA_MS = 4000;
    private static final long LATENCY_CHECK_MS = 2000;
    // Profondeur des cadres video : la WebView est a 0. Negatif = derriere la page, positif = devant
    private static final float Z_NEIGHBOR = -2f, Z_ACTIVE = -1f, Z_FLOATING = 2f, Z_PIP = 3f;
    private static final long CONTROLS_HIDE_MS = 3000;                 // boutons du mini-lecteur caches apres 3 s

    // Noms des ordres que la page peut envoyer (exec(..., 'LivePip', '<nom>', ...)) ; un autre nom est refuse
    private static final Set<String> ACTIONS = new HashSet<>(Arrays.asList(
            "load", "setActive", "setFrame", "setFrames", "setTiles", "setPlayerMuted", "setPaused", "getTime", "seek", "releasePlayer",
            "releaseAll", "setFloating", "setFloatingControls", "setPipAllowed", "setGuestMode", "play", "updateFrame",
            "setMuted", "startPip", "stopPip", "stop", "getInfo"));

    // ------------------------------------------------------------------ un lecteur = une video
    private class P {
        String id, url;                    // id donne par la page (ex. vzf3), adresse
        volatile String fit = "cover";     // format (cover / contain) ; lu aussi par le fil de dessin des cases
        ExoPlayer player;                  // le lecteur Google : telecharge, decode, joue le son
        FrameLayout container;             // le cadre pose derriere la page, a la place de la case HTML
        TextureView texture;               // la surface dans le cadre ou ExoPlayer dessine les images
        MiniControls controls;             // boutons agrandir / fermer du mini-lecteur (null si jamais utilises)
        TileRenderer tiler;                // personne en grand (setTiles) : dessin OpenGL des cases ; null = video normale
        Player.Listener listener;          // ce qu'ExoPlayer nous raconte (pret, 1re image, fin, erreur...)
        boolean wantMuted, wantPaused;     // ce que la page demande : son coupe, pause
        boolean ready, shown, floating;    // pret a jouer, 1re image affichee, mini-lecteur au-dessus de la page
        float radiusPx;                    // coins arrondis du mini-lecteur (px ecran)
        int x, y, w = -1, h = -1;          // cadre demande par la page (px ecran)
        volatile float videoRatio;         // largeur / hauteur de l'image (0 = inconnue)
    }

    // ------------------------------------------------------------------ etat du plugin
    private final Map<String, P> players = new LinkedHashMap<>();     // tous les lecteurs vivants, par id
    private final Handler main = new Handler(Looper.getMainLooper()); // pour lancer du code plus tard sur le fil principal
    private String activeId;                                          // le lecteur affiche (son, qualite libre)
    private CallbackContext events;                                   // la ligne ouverte vers la page (evenements)
    private boolean pipBlocked;                                       // PiP interdit par la page
    private boolean guestMode;                                        // viewer devenu invite : live muet dans l'app
    private boolean inPip;                                            // l'app est dans la petite fenetre PiP
    private boolean appStopped;                                       // app cachee (pas en PiP) : tout en pause
    private boolean pipParamsTouched;                                 // reglages PiP deja envoyes au systeme
    private boolean resumed = true;                                   // activite au premier plan (onResume / onPause)

    // ================================================================== Cordova : arrivee des ordres de la page

    // Porte d'entree : CHAQUE exec(success, error, 'LivePip', action, args) de livepip.js arrive ici.
    //  - "events" : la page ouvre la ligne des evenements ; on garde cb (setKeepCallback) pour emit()
    //  - les autres : executes sur le fil principal d'Android (seul autorise a toucher les vues et ExoPlayer)
    // Retour false = action inconnue (Cordova renvoie une erreur a la page).
    @Override
    public boolean execute(final String action, final JSONArray args, final CallbackContext cb) {
        if ("events".equals(action)) {
            events = cb;
            PluginResult r = new PluginResult(PluginResult.Status.NO_RESULT);
            r.setKeepCallback(true);
            cb.sendPluginResult(r);
            return true;
        }
        if (!ACTIONS.contains(action)) return false;
        cordova.getActivity().runOnUiThread(new Runnable() {
            @Override
            public void run() {
                try {
                    handle(action, args, cb);
                } catch (Exception e) {
                    cb.error(action + " : " + e.getMessage());
                }
            }
        });
        return true;
    }

    // Un "case" par ordre. args = les valeurs envoyees par livepip.js, dans le meme ordre.
    // cb.success() / cb.error() = la reponse (une seule fois) ; certains ordres frequents (setFrames) n'en ont pas.
    private void handle(String action, JSONArray args, CallbackContext cb) throws JSONException {
        switch (action) {
            // load(id, url, rect, muted, fit) : cree le lecteur et lance la lecture. Tant qu'il n'est pas l'actif il
            // reste muet (prechauffage). Meme id + meme url = simple mise a jour (cadre, son, fit, relance apres erreur).
            case "load": {
                String id = idArg(args, 0), url = strArg(args, 1, "");
                JSONObject rect = args.optJSONObject(2);
                boolean muted = args.optBoolean(3, false);
                String fit = strArg(args, 4, "cover");
                if (url.isEmpty()) { cb.error("URL invalide"); return; }
                P p = players.get(id);
                if (p != null && url.equals(p.url)) {
                    p.wantMuted = muted;
                    setFit(p, fit);
                    if (rect != null) applyRect(p, rect);
                    if (p.player.getPlayerError() != null) { p.player.prepare(); }
                    applyState(p);
                } else {
                    if (p != null) releasePlayer(id);
                    p = createPlayer(id, url, rect, muted, fit);
                    applyState(p);
                }
                cb.success();
                return;
            }
            // setActive(id, rect) : ce lecteur a le son et passe au-dessus des voisins ; les autres sont muets.
            case "setActive": {
                String id = idArg(args, 0);
                P p = players.get(id);
                if (p == null) { cb.error("lecteur inconnu"); return; }
                JSONObject rect = args.optJSONObject(1);
                if (rect != null) applyRect(p, rect);
                // Video a la demande qui (re)devient l'actif : elle repart du debut (comme un fil de videos).
                // Un direct n'est jamais recale (il joue deja au bord du direct).
                if (!id.equals(activeId) && !p.player.isCurrentMediaItemLive()
                        && (p.player.getPlaybackState() == Player.STATE_ENDED || p.player.getCurrentPosition() > 500)) p.player.seekTo(0);
                activeId = id;
                // Lecteur en erreur (voisin qui n'a pas pu demarrer) : relance maintenant qu'il est affiche, debit libre
                if (p.player.getPlayerError() != null) { p.ready = false; p.player.prepare(); }
                for (P o : players.values()) { applyState(o); updateZ(o); }
                JSONObject extra = new JSONObject();
                extra.put("ready", p.ready);
                extra.put("displayed", p.shown);
                emit("active", id, extra);
                updatePipParams();
                cb.success();
                return;
            }
            // setFrame(id, rect) : nouvelle position d'un seul lecteur
            case "setFrame": {
                P p = players.get(idArg(args, 0));
                JSONObject rect = args.optJSONObject(1);
                if (p != null && rect != null) applyRect(p, rect);
                return;
            }
            // setFrames({ id: rect, ... }) : plusieurs lecteurs en un seul appel (swipe)
            case "setFrames": {
                JSONObject frames = args.optJSONObject(0);
                if (frames == null) return;
                Iterator<String> keys = frames.keys();
                while (keys.hasNext()) {
                    String k = keys.next();
                    P p = players.get(k);
                    JSONObject rect = frames.optJSONObject(k);
                    if (p != null && rect != null) applyRect(p, rect);
                }
                return;
            }
            // setTiles(id, [{ s: [x,y,w,h], d: [x,y,w,h] }]) : viewer qui met une personne en grand (meme regle qu'iOS).
            // La video du live contient toute la grille ; chaque case s est montree a la place d (repere 480x854).
            // [] = video normale. Dessin par OpenGL (TileRenderer) : une seule lecture, un seul son.
            case "setTiles": {
                P p = players.get(idArg(args, 0));
                if (p == null || p.player == null) return;
                float[][] tiles = parseTiles(args.optJSONArray(1));
                if (tiles.length == 0) { stopTiles(p); return; }
                if (p.tiler == null) p.tiler = new TileRenderer(p, cordova.getActivity());
                p.tiler.showTiles = !inPip;                     // en PiP : video entiere (comme iOS)
                p.tiler.setTiles(tiles);
                return;
            }
            // getInfo() (2.10.0) : ce que ce lecteur sait faire. Meme forme sur iOS (seules les valeurs changent) :
            // la page decide d'apres ces reponses, jamais d'apres "iOS / Android".
            case "getInfo": {
                Activity act = cordova.getActivity();
                JSONObject r = new JSONObject();
                r.put("version", VERSION);
                r.put("platform", "android");
                r.put("tiles", true);                           // setTiles disponible
                r.put("date", true);                            // getTime renvoie l'heure de l'image (date)
                r.put("pipMode", "app");                        // PiP : toute l'app passe en petite fenetre
                r.put("pipSupported", Build.VERSION.SDK_INT >= 26
                        && act.getPackageManager().hasSystemFeature(android.content.pm.PackageManager.FEATURE_PICTURE_IN_PICTURE));
                r.put("autoPip", Build.VERSION.SDK_INT >= 31);   // PiP automatique en quittant l'app
                r.put("floating", true);                        // mini-lecteur (setFloating)
                cb.success(r);
                return;
            }
            // setPlayerMuted(id, muted) : son coupe / remis (applique seulement si c'est l'actif)
            case "setPlayerMuted": {
                P p = players.get(idArg(args, 0));
                if (p == null) return;
                p.wantMuted = args.optBoolean(1, false);
                applyState(p);
                return;
            }
            // setPaused(id, paused) (2.9.0) : pause / reprise voulue par la page (video a la demande)
            case "setPaused": {
                P p = players.get(idArg(args, 0));
                if (p == null) { cb.error("lecteur inconnu"); return; }
                p.wantPaused = args.optBoolean(1, false);
                applyState(p);
                cb.success();
                return;
            }
            // getTime(id) (2.9.0) : { position, duration (s, 0 = inconnue), live, playing }
            case "getTime": {
                P p = players.get(idArg(args, 0));
                if (p == null || p.player == null) { cb.error("lecteur inconnu"); return; }
                long dur = p.player.getDuration();
                JSONObject r = new JSONObject();
                r.put("position", Math.max(0, p.player.getCurrentPosition()) / 1000.0);
                r.put("duration", dur == C.TIME_UNSET ? 0 : dur / 1000.0);
                r.put("live", p.player.isCurrentMediaItemLive());
                // date (2.10.0) : heure du serveur de l'image affichee (ms depuis 1970), lue dans la playlist HLS
                // (EXT-X-PROGRAM-DATE-TIME). 0 = inconnue. iOS : AVPlayerItem.currentDate (meme valeur).
                long date = 0;
                Timeline tl = p.player.getCurrentTimeline();
                if (!tl.isEmpty()) {
                    Timeline.Window w = tl.getWindow(p.player.getCurrentMediaItemIndex(), new Timeline.Window());
                    if (w.windowStartTimeMs != C.TIME_UNSET) date = w.windowStartTimeMs + p.player.getCurrentPosition();
                }
                r.put("date", date);
                r.put("playing", p.player.isPlaying());
                cb.success(r);
                return;
            }
            // seek(id, seconds) (2.9.0)
            case "seek": {
                P p = players.get(idArg(args, 0));
                if (p == null || p.player == null) { cb.error("lecteur inconnu"); return; }
                p.player.seekTo(Math.max(0, Math.round(args.optDouble(1, 0) * 1000)));
                cb.success();
                return;
            }
            // releasePlayer(id) : lecteur detruit (telechargement arrete, memoire rendue, cadre retire)
            case "releasePlayer": {
                releasePlayer(idArg(args, 0));
                cb.success();
                return;
            }
            // releaseAll / stop : tous les lecteurs detruits
            case "releaseAll":
            case "stop": {
                releaseAll();
                cb.success();
                return;
            }
            // setFloating(id, floating, radius) : mini-lecteur au-dessus de la page, coins arrondis
            case "setFloating": {
                P p = players.get(idArg(args, 0));
                if (p == null) { cb.error("lecteur inconnu"); return; }
                p.floating = args.optBoolean(1, false);
                p.radiusPx = p.floating ? (float) args.optDouble(2, 0) * density() : 0;
                p.container.invalidateOutline();
                if (p.floating) ensureControls(p);
                else if (p.controls != null) showControls(p, false);
                updateZ(p);
                cb.success();
                return;
            }
            // setFloatingControls(id, mode) : "toggle" | "show" | "hide" (boutons agrandir / fermer)
            case "setFloatingControls": {
                P p = players.get(idArg(args, 0));
                if (p == null || !p.floating || p.controls == null) { cb.error("mini-lecteur inactif"); return; }
                String mode = strArg(args, 1, "toggle");
                boolean show = "show".equals(mode) || ("toggle".equals(mode) && p.controls.getVisibility() != View.VISIBLE);
                showControls(p, show);
                cb.success();
                return;
            }
            // setPipAllowed(on) : PiP autorise ou non (ex. couverture d'un live dans le fil)
            case "setPipAllowed": {
                pipBlocked = !args.optBoolean(0, true);
                updatePipParams();
                cb.success();
                return;
            }
            // Viewer devenu invite : live muet dans l'app, avec le son en PiP
            case "setGuestMode": {
                guestMode = args.optBoolean(0, false);
                for (P o : players.values()) applyState(o);
                cb.success();
                return;
            }
            // ---- API historique (un seul lecteur "default")
            case "play": {
                String url = strArg(args, 0, "");
                if (url.isEmpty()) { cb.error("URL invalide"); return; }
                releaseAll();
                P p = createPlayer(DEFAULT_ID, url, args.optJSONObject(1), args.optBoolean(2, false), "cover");
                activeId = DEFAULT_ID;
                applyState(p);
                updateZ(p);
                updatePipParams();
                cb.success();
                return;
            }
            // ancienne API : position du lecteur actif
            case "updateFrame": {
                P a = active();
                JSONObject rect = args.optJSONObject(0);
                if (a != null && rect != null) applyRect(a, rect);
                return;
            }
            // ancienne API : son du lecteur actif
            case "setMuted": {
                P a = active();
                if (a == null) return;
                a.wantMuted = args.optBoolean(0, false);
                applyState(a);
                return;
            }
            // startPip() : bouton PiP de la page -> toute l'app passe en petite fenetre
            case "startPip": {
                String err = enterPip();
                if (err == null) cb.success(); else cb.error(err);
                return;
            }
            // Android n'a pas de "sortir du PiP" : on ramene l'app au premier plan (plein ecran)
            case "stopPip": {
                if (inPip) {
                    Activity act = cordova.getActivity();
                    Intent i = new Intent(act, act.getClass());
                    i.addFlags(Intent.FLAG_ACTIVITY_REORDER_TO_FRONT | Intent.FLAG_ACTIVITY_SINGLE_TOP);
                    act.startActivity(i);
                }
                return;
            }
        }
    }

    // ================================================================== cycle de vie de l'app

    // App en arriere-plan (hors PiP) : lecteurs en pause (iOS fait de meme), repris au retour
    @Override
    public void onStop() {
        refreshPip();
        if (inPip) return;
        appStopped = true;
        for (P p : players.values()) applyState(p);
    }

    // App de nouveau visible : les lecteurs reprennent (sauf ceux mis en pause par la page)
    @Override
    public void onStart() {
        appStopped = false;
        refreshPip();
        for (P p : players.values()) applyState(p);
    }

    // Retour au premier plan (apres une autre app, un appel, le PiP...) : meme chose
    @Override
    public void onResume(boolean multitasking) {
        resumed = true;
        appStopped = false;
        refreshPip();
        for (P p : players.values()) applyState(p);
    }

    // Activite en pause (PiP, autre app) : sert a reconnaitre la croix du PiP (pas de retour au premier plan)
    @Override
    public void onPause(boolean multitasking) {
        resumed = false;
        refreshPip();
    }

    // Entree / sortie du PiP : changement de taille de la fenetre -> configuration
    @Override
    public void onConfigurationChanged(Configuration c) {
        refreshPip();
    }

    // La page est rechargee : ses lecteurs n'ont plus de sens, tout est detruit
    @Override
    public void onReset() {
        main.post(new Runnable() { @Override public void run() { releaseAll(); } });
    }

    // L'app se ferme : tout est detruit
    @Override
    public void onDestroy() {
        releaseAll();
    }

    // ================================================================== lecteurs

    // Cree UN lecteur : le cadre + la surface derriere la page, puis ExoPlayer, puis prepare() lance le telechargement.
    // Appele par "load" (et "play"). La lecture commence ou attend selon applyState (actif / voisin / pause).
    @OptIn(markerClass = UnstableApi.class)
    private P createPlayer(String id, String url, JSONObject rect, boolean muted, String fit) {
        final Activity act = cordova.getActivity();
        final P p = new P();
        p.id = id;
        p.url = url;
        p.wantMuted = muted;
        p.fit = "contain".equals(fit) ? "contain" : "cover";

        // --- 1. Le cadre : coins arrondis possibles (mini-lecteur), recalcule l'image quand sa taille change
        p.container = new FrameLayout(act);
        p.container.setBackgroundColor(Color.TRANSPARENT);   // transparent tant que la 1re image n'est pas la
        p.container.setClipChildren(true);
        p.container.setOutlineProvider(new ViewOutlineProvider() {
            @Override
            public void getOutline(View v, Outline o) {
                o.setRoundRect(0, 0, v.getWidth(), v.getHeight(), p.radiusPx);
                o.setAlpha(p.floating ? 1f : 0f);         // ombre seulement pour le mini-lecteur
            }
        });
        p.container.setClipToOutline(true);
        p.container.addOnLayoutChangeListener(new View.OnLayoutChangeListener() {
            @Override
            public void onLayoutChange(View v, int l, int t, int r, int b, int ol, int ot, int or, int ob) {
                if (r - l != or - ol || b - t != ob - ot) { layoutVideo(p); v.invalidateOutline(); }
            }
        });
        // --- 2. La surface d'images, au centre du cadre (TextureView : bouge en douceur pendant le glisser)
        p.texture = new TextureView(act);
        p.texture.setOpaque(false);
        p.container.addView(p.texture, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT, Gravity.CENTER));

        // --- 3. Le cadre est ajoute dans le meme parent que la WebView, en position 0 (derriere), puis
        //        place a la position de la case HTML ; la WebView devient transparente pour qu'on le voie
        ViewGroup parent = parentView();
        View web = webView.getView();
        FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(Math.max(1, web.getWidth()), Math.max(1, web.getHeight()));
        lp.gravity = Gravity.TOP | Gravity.START;
        parent.addView(p.container, 0, lp);
        if (rect != null) applyRect(p, rect);
        setWebViewTransparent();

        // --- 4. ExoPlayer
        // Decodeur materiel qui refuse la video (ex. tres petite version 224x100 du prechauffage) : ExoPlayer essaie
        // le decodeur suivant (logiciel) au lieu de tomber en erreur DECODER_INIT_FAILED
        DefaultRenderersFactory rf = new DefaultRenderersFactory(act).setEnableDecoderFallback(true);
        // Live (2.11.1) : comme hls.js (maxBufferLength 10) - reprise apres 1 s de reserve au lieu de 5 s (sinon chaque
        // blocage ajoutait ~5 s de retard). Le retard est tenu par latencyGuard (fenetre de la playlist), pas par la
        // vitesse : celle-ci se fie a l'heure du serveur (EXT-X-PROGRAM-DATE-TIME) et ralentissait tout si elle est fausse
        DefaultLoadControl lc = new DefaultLoadControl.Builder()
                .setBufferDurationsMs(2500, 10000, 500, 1000)
                .build();
        ExoPlayer pl = new ExoPlayer.Builder(act, rf).setLoadControl(lc).build();
        startLatencyGuard();
        // Pas de gestion du focus audio : plusieurs lecteurs vivent ensemble (voisins muets), et l'app decide du son
        pl.setAudioAttributes(new AudioAttributes.Builder().setUsage(C.USAGE_MEDIA).setContentType(C.AUDIO_CONTENT_TYPE_MOVIE).build(), false);
        pl.setVideoTextureView(p.texture);
        pl.setVolume(0f);
        // --- 5. La video a lire : adresse, 3 s derriere le direct, type HLS si l'adresse contient .m3u8
        MediaItem.Builder mb = new MediaItem.Builder()
                .setUri(Uri.parse(url))
                // vitesse fixe 1x (voir plus haut) ; position tenue par latencyGuard
                .setLiveConfiguration(new MediaItem.LiveConfiguration.Builder().setTargetOffsetMs(LIVE_OFFSET_MS)
                        .setMinPlaybackSpeed(1f).setMaxPlaybackSpeed(1f).build());
        if (url.toLowerCase().contains(".m3u8")) mb.setMimeType(MimeTypes.APPLICATION_M3U8);
        pl.setMediaItem(mb.build());
        // --- 6. Ce qu'ExoPlayer raconte -> evenements envoyes a la page (emit). "players.get(p.id) != p" :
        //        lecteur deja detruit / remplace entre-temps, on ignore.
        p.listener = new Player.Listener() {
            // Etat du lecteur : READY (assez de donnees pour jouer) -> "playing" ; ENDED (fin) -> "ended"
            @Override
            public void onPlaybackStateChanged(int state) {
                if (players.get(p.id) != p) return;
                if (state == Player.STATE_READY && !p.ready) {
                    p.ready = true;
                    emit("playing", p.id, activeFlag(p));
                    if (isActive(p)) updatePipParams();
                } else if (state == Player.STATE_ENDED) {
                    emit("ended", p.id, activeFlag(p));
                }
            }

            // Direct ou video a la demande : connu seulement une fois la playlist lue -> etat (lecture / pause) a jour
            @Override
            public void onTimelineChanged(androidx.media3.common.Timeline timeline, int reason) {
                if (players.get(p.id) == p) applyState(p);
            }

            // 1re image dessinee dans la surface -> "firstFrame" (la page retire son fond de chargement)
            @Override
            public void onRenderedFirstFrame() {
                if (players.get(p.id) != p) return;
                boolean first = !p.shown;                       // passage video normale <-> cases : pas un nouvel evenement
                p.shown = true;
                updateBackground(p);
                if (first) emit("firstFrame", p.id, activeFlag(p));
            }

            // L'image avance ou s'arrete (pause, ou attente de donnees) -> "playState"
            @Override
            public void onIsPlayingChanged(boolean playing) {
                if (players.get(p.id) != p) return;
                JSONObject e = activeFlag(p);
                try { e.put("playing", playing); e.put("message", playing ? "joue" : "en pause / en attente"); } catch (JSONException x) { }
                emit("playState", p.id, e);
            }

            // Taille de l'image connue (ou changee de qualite) -> on recalcule cover / contain et le format du PiP
            @Override
            public void onVideoSizeChanged(VideoSize vs) {
                if (players.get(p.id) != p || vs.width <= 0 || vs.height <= 0) return;
                p.videoRatio = vs.width * vs.pixelWidthHeightRatio / vs.height;
                layoutVideo(p);
                if (isActive(p)) updatePipParams();
            }

            // Erreur (adresse morte, decodeur...) -> "error" avec le code et le message d'ExoPlayer
            @Override
            public void onPlayerError(PlaybackException err) {
                if (players.get(p.id) != p) return;
                // Live repris apres une longue pause : trop loin derriere le direct -> on repart au direct
                if (err.errorCode == PlaybackException.ERROR_CODE_BEHIND_LIVE_WINDOW) {
                    p.player.seekToDefaultPosition();
                    p.player.prepare();
                    return;
                }
                p.ready = false;
                p.shown = false;                                // apres la relance, la 1re image sera de nouveau annoncee
                JSONObject e = activeFlag(p);
                try { e.put("message", err.getErrorCodeName() + " : " + err.getMessage()); } catch (JSONException x) { }
                emit("error", p.id, e);
            }
        };
        // --- 7. Lecteur range, mis a sa profondeur, puis prepare() : le telechargement commence
        pl.addListener(p.listener);
        p.player = pl;
        players.put(id, p);
        updateZ(p);
        pl.prepare();
        return p;
    }

    // Actif = son voulu + debit libre ; les autres = muets + debit plafonne. Pause : voulue par la page ou app cachee.
    private void applyState(P p) {
        if (p.player == null) return;
        boolean active = isActive(p);
        boolean muted = !active || p.wantMuted || (guestMode && !inPip);
        p.player.setVolume(muted ? 0f : 1f);
        int max = active ? Integer.MAX_VALUE : PRELOAD_MAX_BITRATE;
        TrackSelectionParameters tsp = p.player.getTrackSelectionParameters();
        int minW = active ? 0 : PRELOAD_MIN_W, minH = active ? 0 : PRELOAD_MIN_H;
        if (tsp.maxVideoBitrate != max || tsp.minVideoWidth != minW || tsp.minVideoHeight != minH)
            p.player.setTrackSelectionParameters(tsp.buildUpon().setMaxVideoBitrate(max).setMinVideoSize(minW, minH).build());
        // Voisin : un direct joue (muet) pour rester au bord du direct ; une video a la demande attend au debut
        // (elle se charge sans avancer, sinon elle serait deja finie quand on arrive dessus)
        boolean play = !p.wantPaused && !appStopped && (active || p.player.isCurrentMediaItemLive());
        p.player.setPlayWhenReady(play);
        p.container.setKeepScreenOn(active && play);
    }

    // Format demande par la page : "cover" (remplit, coupe) ou "contain" (image entiere)
    private void setFit(P p, String fit) {
        String f = "contain".equals(fit) ? "contain" : "cover";
        if (f.equals(p.fit)) return;
        p.fit = f;
        layoutVideo(p);
        updateBackground(p);
    }

    // "contain" : bandes noires une fois l'image la (avant : transparent, la page montre son chargement)
    private void updateBackground(P p) {
        p.container.setBackgroundColor("contain".equals(p.fit) && p.shown ? Color.BLACK : Color.TRANSPARENT);
    }

    // Cadre demande par la page (px CSS) -> px ecran. En PiP le lecteur actif garde la fenetre entiere.
    private void applyRect(P p, JSONObject rect) {
        float d = density();
        View web = webView.getView();
        p.x = Math.round(web.getX() + (float) rect.optDouble("x", 0) * d);
        p.y = Math.round(web.getY() + (float) rect.optDouble("y", 0) * d);
        p.w = Math.max(1, Math.round((float) rect.optDouble("width", 0) * d));
        p.h = Math.max(1, Math.round((float) rect.optDouble("height", 0) * d));
        if (inPip && isActive(p)) return;
        placeAtRect(p);
    }

    // Deplace le cadre a la position gardee (setX / setY : rapide, sans tout recalculer) ; sa taille seulement si elle change
    private void placeAtRect(P p) {
        if (p.w < 0) return;
        p.container.setX(p.x);
        p.container.setY(p.y);
        ViewGroup.LayoutParams lp = p.container.getLayoutParams();
        if (lp.width != p.w || lp.height != p.h) {
            lp.width = p.w;
            lp.height = p.h;
            p.container.setLayoutParams(lp);
        }
        layoutVideo(p);
    }

    // Image dans le cadre : "cover" (remplit, coupe ce qui depasse, comme iOS AspectFill) ou "contain" (entiere)
    private void layoutVideo(P p) {
        ViewGroup.LayoutParams clp = p.container.getLayoutParams();
        if (clp == null) return;
        int cw = clp.width > 0 ? clp.width : p.container.getWidth();
        int ch = clp.height > 0 ? clp.height : p.container.getHeight();
        if (cw <= 0 || ch <= 0) return;
        int tw = cw, th = ch;
        if (p.videoRatio > 0) {
            boolean cover = !"contain".equals(p.fit);
            float cr = cw / (float) ch;
            if ((p.videoRatio > cr) == cover) { th = ch; tw = Math.round(ch * p.videoRatio); }
            else { tw = cw; th = Math.round(cw / p.videoRatio); }
        }
        FrameLayout.LayoutParams lp = (FrameLayout.LayoutParams) p.texture.getLayoutParams();
        if (lp.width != tw || lp.height != th) {
            lp.width = tw;
            lp.height = th;
            lp.gravity = Gravity.CENTER;
            p.texture.setLayoutParams(lp);
        }
    }

    // Devant / derriere : PiP > mini-lecteur > actif > voisins ; les deux derniers restent derriere la WebView
    private void updateZ(P p) {
        float z = (inPip && isActive(p)) ? Z_PIP : p.floating ? Z_FLOATING : isActive(p) ? Z_ACTIVE : Z_NEIGHBOR;
        if (p.container.getTranslationZ() != z) p.container.setTranslationZ(z);
        p.container.invalidateOutline();
    }

    // Detruit un lecteur : ExoPlayer libere (connexion fermee, decodeur rendu), cadre retire de l'ecran
    // Garde du retard (2.11.1), toutes les 2 s : lecteur actif en direct qui joue, trop loin du direct -> saut au direct.
    // Mesure SANS horloge : distance au bout de la fenetre de la playlist (duree - position). getCurrentLiveOffset() et
    // seekToDefaultPosition() se fient a l'heure ecrite par le serveur : si elle est fausse (vu : 1 h d'avance), ExoPlayer
    // se croyait en avance et jouait au DEBUT de la fenetre (~20 s de retard) sans jamais rattraper.
    private boolean latencyGuardOn;
    private final Runnable latencyGuard = new Runnable() {
        @Override public void run() {
            if (players.isEmpty()) { latencyGuardOn = false; return; }
            P a = active();
            try {
                if (a != null && a.player != null && a.player.isCurrentMediaItemLive() && a.player.isPlaying()) {
                    long dur = a.player.getDuration(), pos = a.player.getCurrentPosition();
                    long off = dur != C.TIME_UNSET ? dur - pos : C.TIME_UNSET;
                    if (off != C.TIME_UNSET && off > LIVE_OFFSET_MS + LIVE_MAX_EXTRA_MS) {
                        a.player.seekTo(Math.max(0, dur - LIVE_OFFSET_MS));
                        JSONObject x = new JSONObject();
                        x.put("message", "retard " + (off / 100) / 10.0 + " s : retour au direct");
                        emit("step", a.id, x);
                    }
                }
            } catch (Exception e) { /* lecteur libere entre-temps */ }
            main.postDelayed(this, LATENCY_CHECK_MS);
        }
    };

    private void startLatencyGuard() {
        if (latencyGuardOn) return;
        latencyGuardOn = true;
        main.postDelayed(latencyGuard, LATENCY_CHECK_MS);
    }

    private void releasePlayer(String id) {
        P p = players.remove(id);
        if (p == null) return;
        if (p.controls != null) main.removeCallbacksAndMessages(p.controls);
        if (p.tiler != null) { p.tiler.release(); p.tiler = null; }
        if (p.player != null) {
            p.player.removeListener(p.listener);
            p.player.release();
            p.player = null;
        }
        ViewGroup parent = (ViewGroup) p.container.getParent();
        if (parent != null) parent.removeView(p.container);
        if (id.equals(activeId)) activeId = null;
        updatePipParams();
        // La WebView reste transparente : le fond vient du CSS de la page (comme iOS)
    }

    // Detruit tous les lecteurs
    private void releaseAll() {
        for (String id : new ArrayList<>(players.keySet())) releasePlayer(id);
        activeId = null;
        updatePipParams();
    }

    // ================================================================== PiP

    // L'app vient d'entrer / sortir du PiP ? (appele au changement de taille de la fenetre, a la pause, au retour)
    //  entree : le lecteur actif remplit la petite fenetre, DEVANT la page ; les voisins sont caches
    //  sortie : chacun retourne a la place de sa case
    // La page est prevenue : "pipStarted" / "pipStopped"
    private void refreshPip() {
        Activity act = cordova.getActivity();
        boolean now = Build.VERSION.SDK_INT >= 24 && act.isInPictureInPictureMode();
        if (now == inPip) return;
        inPip = now;
        P a = active();
        for (P p : players.values()) {
            if (inPip) {
                if (p == a) {                                       // remplit la petite fenetre, au-dessus de la page
                    p.container.setX(0);
                    p.container.setY(0);
                    ViewGroup.LayoutParams lp = p.container.getLayoutParams();
                    lp.width = ViewGroup.LayoutParams.MATCH_PARENT;
                    lp.height = ViewGroup.LayoutParams.MATCH_PARENT;
                    p.container.setLayoutParams(lp);
                    if (p.controls != null) showControls(p, false);
                } else {
                    p.container.setVisibility(View.INVISIBLE);
                }
            } else {
                p.container.setVisibility(View.VISIBLE);
                placeAtRect(p);
            }
            updateZ(p);
            applyState(p);
            if (p.tiler != null) { p.tiler.showTiles = !inPip; p.tiler.requestDraw(); }
        }
        if (inPip) appStopped = false;
        emit(inPip ? "pipStarted" : "pipStopped", a != null ? a.id : null, null);
        // 2.11.0 : croix de la fenetre PiP = l'app ne revient pas au premier plan (agrandir : onResume tout de suite)
        if (!inPip) {
            final String pid = a != null ? a.id : null;
            main.postDelayed(new Runnable() { @Override public void run() {
                if (!inPip && !resumed) emit("pipClosed", pid, null);    // la page quitte le live
            } }, 700);
        }
    }

    // Demande au systeme de passer en PiP (bouton). Rend null si c'est parti, sinon la raison du refus
    private String enterPip() {
        if (Build.VERSION.SDK_INT < 26) return "PiP indisponible (Android 8 minimum)";
        if (active() == null) return "aucun lecteur actif";
        if (pipBlocked) return "PiP non autorise";
        try {
            boolean ok = cordova.getActivity().enterPictureInPictureMode(pipParams(false));
            return ok ? null : "PiP refuse par le systeme";
        } catch (Exception e) {
            return "PiP impossible : " + e.getMessage();
        }
    }

    // Format de la petite fenetre = celui de la video ; Android 12+ : PiP automatique en quittant l'app
    private void updatePipParams() {
        if (Build.VERSION.SDK_INT < 26) return;
        if (LiveHost.pipOwned) return;                // 2.11.0 : live / appel natif en cours, LiveHost s'occupe du PiP
        P a = active();
        if (a == null && !pipParamsTouched) return;   // jamais servi : on laisse les reglages des autres plugins
        pipParamsTouched = true;
        try {
            cordova.getActivity().setPictureInPictureParams(pipParams(true));
        } catch (Exception e) {
            // activite sans supportsPictureInPicture : rien a faire
        }
    }

    // Reglages du PiP : format de la video (limite par Android), PiP automatique (Android 12+)
    private PictureInPictureParams pipParams(boolean withAuto) {
        P a = active();
        float r = (a != null && a.videoRatio > 0) ? a.videoRatio : 9f / 16f;
        r = Math.max(0.42f, Math.min(2.38f, r));                     // limites Android (1:2,39 a 2,39:1)
        PictureInPictureParams.Builder b = new PictureInPictureParams.Builder().setAspectRatio(new Rational(Math.round(r * 1000), 1000));
        if (withAuto && Build.VERSION.SDK_INT >= 31) b.setAutoEnterEnabled(!pipBlocked && a != null && a.ready);
        return b.build();
    }

    // ================================================================== personne en grand (setTiles)

    // Liste recue de la page -> [sx, sy, sw, sh, dx, dy, dw, dh] par case (12 au plus, cases vides ignorees)
    private static float[][] parseTiles(JSONArray list) {
        ArrayList<float[]> out = new ArrayList<>();
        if (list != null) {
            for (int i = 0; i < list.length() && out.size() < 12; i++) {
                JSONObject t = list.optJSONObject(i);
                JSONArray s = t != null ? t.optJSONArray("s") : null, d = t != null ? t.optJSONArray("d") : null;
                if (s == null || d == null || s.length() < 4 || d.length() < 4) continue;
                float[] v = new float[8];
                for (int k = 0; k < 4; k++) { v[k] = (float) s.optDouble(k, 0); v[4 + k] = (float) d.optDouble(k, 0); }
                if (v[2] <= 0 || v[3] <= 0 || v[6] <= 0 || v[7] <= 0) continue;
                out.add(v);
            }
        }
        return out.toArray(new float[0][]);
    }

    // Retour a la video normale : ExoPlayer redessine dans la surface simple, puis le moteur des cases est retire
    // (un court instant plus tard : la surface simple a le temps d'afficher une image, pas de clignotement)
    private void stopTiles(final P p) {
        final TileRenderer t = p.tiler;
        if (t == null) return;
        p.tiler = null;
        if (p.player != null) p.player.setVideoTextureView(p.texture);
        main.postDelayed(new Runnable() { @Override public void run() { t.release(); } }, 150);
    }

    // Moteur de dessin des cases. ExoPlayer ne dessine que dans UNE surface : on lui donne une surface OpenGL
    // (texture "externe"), puis a chaque image on peint dans une TextureView posee sur le cadre :
    //   1) la video entiere (cover / contain, comme la surface simple)
    //   2) chaque case : le morceau s de la video, agrandi pour remplir d (cover, centre garde), coins arrondis
    // Memes calculs que iOS (layoutTilesForPlayer) : repere 480x854, echelle "cover" du cadre.
    // Tout le dessin se fait sur son propre fil (HandlerThread) ; la page n'attend jamais.
    private final class TileRenderer implements TextureView.SurfaceTextureListener, SurfaceTexture.OnFrameAvailableListener {
        private static final float VW = 480f, VH = 854f;
        private final P p;
        private final TextureView view;
        private final HandlerThread thread = new HandlerThread("LivePipTiles");
        private final Handler gl;
        volatile float[][] tiles = new float[0][];
        volatile boolean showTiles = true;
        private volatile int viewW, viewH;
        private volatile boolean released;
        // --- objets OpenGL (fil de dessin seulement)
        private EGLDisplay dpy = EGL14.EGL_NO_DISPLAY;
        private EGLContext ctx = EGL14.EGL_NO_CONTEXT;
        private EGLSurface surf = EGL14.EGL_NO_SURFACE;
        private SurfaceTexture outST, videoST;
        private Surface videoSurface;
        private int program, texId, aPos, aRaw, aLocal, uTex, uSize, uRadius, uBg, uSampler;
        private boolean hasFrame;
        private final float[] texM = new float[16];
        private final FloatBuffer quad = ByteBuffer.allocateDirect(4 * 6 * 4).order(ByteOrder.nativeOrder()).asFloatBuffer();

        TileRenderer(P p, Activity act) {
            this.p = p;
            thread.start();
            gl = new Handler(thread.getLooper());
            view = new TextureView(act);
            view.setOpaque(false);
            view.setSurfaceTextureListener(this);
            p.container.addView(view, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
            if (p.controls != null) p.controls.bringToFront();       // boutons du mini-lecteur toujours au-dessus
        }

        void setTiles(float[][] t) { tiles = t; requestDraw(); }

        void requestDraw() {
            if (released) return;
            gl.post(new Runnable() { @Override public void run() { draw(); } });
        }

        // ---- la TextureView affichee (fil principal)
        @Override public void onSurfaceTextureAvailable(final SurfaceTexture st, int w, int h) {
            viewW = w; viewH = h;
            gl.post(new Runnable() { @Override public void run() { init(st); } });
        }
        @Override public void onSurfaceTextureSizeChanged(SurfaceTexture st, int w, int h) { viewW = w; viewH = h; requestDraw(); }
        @Override public boolean onSurfaceTextureDestroyed(SurfaceTexture st) { release(); return false; }   // liberee par cleanup()
        @Override public void onSurfaceTextureUpdated(SurfaceTexture st) { }

        // ---- nouvelle image de la video (fil de dessin)
        @Override public void onFrameAvailable(SurfaceTexture st) {
            if (released || videoST == null) return;
            try {
                videoST.updateTexImage();
                videoST.getTransformMatrix(texM);
                hasFrame = true;
                draw();
            } catch (Exception e) { }
        }

        // Prepare OpenGL sur la surface de la TextureView, cree la texture video, puis la donne a ExoPlayer
        private void init(SurfaceTexture st) {
            if (released) return;
            outST = st;
            dpy = EGL14.eglGetDisplay(EGL14.EGL_DEFAULT_DISPLAY);
            int[] ver = new int[2];
            EGL14.eglInitialize(dpy, ver, 0, ver, 1);
            int[] attr = { EGL14.EGL_RED_SIZE, 8, EGL14.EGL_GREEN_SIZE, 8, EGL14.EGL_BLUE_SIZE, 8, EGL14.EGL_ALPHA_SIZE, 8,
                    EGL14.EGL_RENDERABLE_TYPE, EGL14.EGL_OPENGL_ES2_BIT, EGL14.EGL_SURFACE_TYPE, EGL14.EGL_WINDOW_BIT, EGL14.EGL_NONE };
            EGLConfig[] cfg = new EGLConfig[1];
            int[] n = new int[1];
            if (!EGL14.eglChooseConfig(dpy, attr, 0, cfg, 0, 1, n, 0) || n[0] == 0) return;
            ctx = EGL14.eglCreateContext(dpy, cfg[0], EGL14.EGL_NO_CONTEXT, new int[]{ EGL14.EGL_CONTEXT_CLIENT_VERSION, 2, EGL14.EGL_NONE }, 0);
            surf = EGL14.eglCreateWindowSurface(dpy, cfg[0], st, new int[]{ EGL14.EGL_NONE }, 0);
            EGL14.eglMakeCurrent(dpy, surf, surf, ctx);
            program = buildProgram(
                "attribute vec2 aPos; attribute vec2 aRaw; attribute vec2 aLocal; uniform mat4 uTex;" +
                "varying vec2 vRaw; varying vec2 vUv; varying vec2 vLocal;" +
                "void main(){ gl_Position = vec4(aPos, 0.0, 1.0); vRaw = aRaw; vLocal = aLocal;" +
                " vUv = (uTex * vec4(aRaw.x, 1.0 - aRaw.y, 0.0, 1.0)).xy; }",
                "#extension GL_OES_EGL_image_external : require\n" +
                "#ifdef GL_FRAGMENT_PRECISION_HIGH\nprecision highp float;\n#else\nprecision mediump float;\n#endif\n" +
                "uniform samplerExternalOES uSampler; uniform vec2 uSize; uniform float uRadius; uniform vec4 uBg;" +
                "varying vec2 vRaw; varying vec2 vUv; varying vec2 vLocal;" +
                "void main(){ float a = 1.0;" +
                " if (uRadius > 0.0) { vec2 q = abs(vLocal - uSize * 0.5) - (uSize * 0.5 - vec2(uRadius));" +
                "  float d = length(max(q, 0.0)) - uRadius; a = clamp(0.5 - d, 0.0, 1.0); if (a <= 0.0) discard; }" +
                " vec4 c = (vRaw.x < 0.0 || vRaw.x > 1.0 || vRaw.y < 0.0 || vRaw.y > 1.0) ? uBg : vec4(texture2D(uSampler, vUv).rgb, 1.0);" +
                " gl_FragColor = vec4(c.rgb * c.a * a, c.a * a); }");
            aPos = GLES20.glGetAttribLocation(program, "aPos");
            aRaw = GLES20.glGetAttribLocation(program, "aRaw");
            aLocal = GLES20.glGetAttribLocation(program, "aLocal");
            uTex = GLES20.glGetUniformLocation(program, "uTex");
            uSize = GLES20.glGetUniformLocation(program, "uSize");
            uRadius = GLES20.glGetUniformLocation(program, "uRadius");
            uBg = GLES20.glGetUniformLocation(program, "uBg");
            uSampler = GLES20.glGetUniformLocation(program, "uSampler");
            int[] t = new int[1];
            GLES20.glGenTextures(1, t, 0);
            texId = t[0];
            GLES20.glBindTexture(GLES11Ext.GL_TEXTURE_EXTERNAL_OES, texId);
            GLES20.glTexParameteri(GLES11Ext.GL_TEXTURE_EXTERNAL_OES, GLES20.GL_TEXTURE_MIN_FILTER, GLES20.GL_LINEAR);
            GLES20.glTexParameteri(GLES11Ext.GL_TEXTURE_EXTERNAL_OES, GLES20.GL_TEXTURE_MAG_FILTER, GLES20.GL_LINEAR);
            GLES20.glTexParameteri(GLES11Ext.GL_TEXTURE_EXTERNAL_OES, GLES20.GL_TEXTURE_WRAP_S, GLES20.GL_CLAMP_TO_EDGE);
            GLES20.glTexParameteri(GLES11Ext.GL_TEXTURE_EXTERNAL_OES, GLES20.GL_TEXTURE_WRAP_T, GLES20.GL_CLAMP_TO_EDGE);
            videoST = new SurfaceTexture(texId);
            videoST.setOnFrameAvailableListener(this, gl);
            videoSurface = new Surface(videoST);
            final Surface vs = videoSurface;
            main.post(new Runnable() {                           // ExoPlayer se pilote sur le fil principal
                @Override public void run() {
                    if (!released && p.tiler == TileRenderer.this && p.player != null) p.player.setVideoSurface(vs);
                }
            });
        }

        private int buildProgram(String vs, String fs) {
            int v = shader(GLES20.GL_VERTEX_SHADER, vs), f = shader(GLES20.GL_FRAGMENT_SHADER, fs), pr = GLES20.glCreateProgram();
            GLES20.glAttachShader(pr, v);
            GLES20.glAttachShader(pr, f);
            GLES20.glLinkProgram(pr);
            return pr;
        }

        private int shader(int type, String src) {
            int sh = GLES20.glCreateShader(type);
            GLES20.glShaderSource(sh, src);
            GLES20.glCompileShader(sh);
            return sh;
        }

        // Peint une image : la video entiere, puis les cases (si demandees)
        private void draw() {
            if (released || surf == EGL14.EGL_NO_SURFACE || !hasFrame) return;
            int W = viewW, H = viewH;
            if (W <= 0 || H <= 0) return;
            GLES20.glViewport(0, 0, W, H);
            GLES20.glClearColor(0f, 0f, 0f, 0f);
            GLES20.glClear(GLES20.GL_COLOR_BUFFER_BIT);
            GLES20.glUseProgram(program);
            GLES20.glEnable(GLES20.GL_BLEND);
            GLES20.glBlendFunc(GLES20.GL_ONE, GLES20.GL_ONE_MINUS_SRC_ALPHA);
            GLES20.glActiveTexture(GLES20.GL_TEXTURE0);
            GLES20.glBindTexture(GLES11Ext.GL_TEXTURE_EXTERNAL_OES, texId);
            GLES20.glUniform1i(uSampler, 0);
            GLES20.glUniformMatrix4fv(uTex, 1, false, texM, 0);
            // 1) video entiere : meme cadrage que la surface simple (layoutVideo)
            float ratio = p.videoRatio > 0 ? p.videoRatio : VW / VH;
            boolean cover = !"contain".equals(p.fit);
            float vw, vh;
            if ((ratio > W / (float) H) == cover) { vh = H; vw = H * ratio; } else { vw = W; vh = W / ratio; }
            float vx = (W - vw) / 2f, vy = (H - vh) / 2f;
            quad(W, H, 0, 0, W, H, -vx / vw, (W - vx) / vw, -vy / vh, (H - vy) / vh, 0f, 0f, 0f, 0f, 0f);
            // 2) les cases : case 0 dessous, miniatures dessus (ordre recu, comme iOS)
            float[][] t = tiles;
            if (showTiles && t.length > 0) {
                float sc = Math.max(W / VW, H / VH), ox = (W - VW * sc) / 2f, oy = (H - VH * sc) / 2f;
                for (float[] c : t) {
                    float sx = c[0], sy = c[1], sw = c[2], sh = c[3], dx = c[4], dy = c[5], dw = c[6], dh = c[7];
                    float X = ox + dx * sc, Y = oy + dy * sc, DW = dw * sc, DH = dh * sc;
                    boolean full = dx <= 1 && dy <= 1 && dw >= VW - 2 && dh >= VH - 2;
                    float radius = full ? 0f : 6f * sc;                  // coins arrondis comme les places "+ Join"
                    float k = Math.max(dw / sw, dh / sh) * sc;           // la case s remplit d (cover) en gardant son centre
                    float x = DW / 2f - (sx + sw / 2f) * k, y = DH / 2f - (sy + sh / 2f) * k;
                    quad(W, H, X, Y, DW, DH, -x / (VW * k), (DW - x) / (VW * k), -y / (VH * k), (DH - y) / (VH * k),
                            radius, 0x10 / 255f, 0x0b / 255f, 0x2a / 255f, 1f);
                }
            }
            EGL14.eglSwapBuffers(dpy, surf);
        }

        // Un rectangle a l'ecran (X, Y, w, h en px) qui montre la video entre u0..u1 / v0..v1 (0..1 = image entiere,
        // en dehors = couleur de fond bg), coins arrondis de rayon radius
        private void quad(int W, int H, float X, float Y, float w, float h, float u0, float u1, float v0, float v1,
                          float radius, float r, float g, float b, float a) {
            float x0 = X / W * 2f - 1f, x1 = (X + w) / W * 2f - 1f, y0 = 1f - Y / H * 2f, y1 = 1f - (Y + h) / H * 2f;
            quad.clear();
            quad.put(new float[]{
                    x0, y0, u0, v0, 0, 0,          // haut gauche
                    x1, y0, u1, v0, w, 0,          // haut droite
                    x0, y1, u0, v1, 0, h,          // bas gauche
                    x1, y1, u1, v1, w, h });       // bas droite
            quad.position(0);
            GLES20.glVertexAttribPointer(aPos, 2, GLES20.GL_FLOAT, false, 24, quad);
            GLES20.glEnableVertexAttribArray(aPos);
            quad.position(2);
            GLES20.glVertexAttribPointer(aRaw, 2, GLES20.GL_FLOAT, false, 24, quad);
            GLES20.glEnableVertexAttribArray(aRaw);
            quad.position(4);
            GLES20.glVertexAttribPointer(aLocal, 2, GLES20.GL_FLOAT, false, 24, quad);
            GLES20.glEnableVertexAttribArray(aLocal);
            GLES20.glUniform2f(uSize, w, h);
            GLES20.glUniform1f(uRadius, radius);
            GLES20.glUniform4f(uBg, r, g, b, a);
            GLES20.glDrawArrays(GLES20.GL_TRIANGLE_STRIP, 0, 4);
        }

        // Fin (fil principal) : ExoPlayer lache la surface, la vue est retiree, OpenGL est libere sur son fil
        void release() {
            if (released) return;
            released = true;
            final Surface vs = videoSurface;
            if (vs != null && p.player != null) p.player.clearVideoSurface(vs);
            ViewGroup parent = (ViewGroup) view.getParent();
            if (parent != null) parent.removeView(view);
            gl.post(new Runnable() { @Override public void run() { cleanup(); } });
        }

        private void cleanup() {
            try {
                if (videoSurface != null) videoSurface.release();
                if (videoST != null) videoST.release();
                if (dpy != EGL14.EGL_NO_DISPLAY) {
                    EGL14.eglMakeCurrent(dpy, EGL14.EGL_NO_SURFACE, EGL14.EGL_NO_SURFACE, EGL14.EGL_NO_CONTEXT);
                    if (surf != EGL14.EGL_NO_SURFACE) EGL14.eglDestroySurface(dpy, surf);
                    if (ctx != EGL14.EGL_NO_CONTEXT) EGL14.eglDestroyContext(dpy, ctx);
                    EGL14.eglReleaseThread();                    // pas eglTerminate : l'ecran EGL est partage avec la WebView
                }
                if (outST != null) outST.release();
            } catch (Exception e) {
            } finally {
                videoSurface = null; videoST = null; outST = null;
                surf = EGL14.EGL_NO_SURFACE; ctx = EGL14.EGL_NO_CONTEXT; dpy = EGL14.EGL_NO_DISPLAY;
                thread.quitSafely();
            }
        }
    }

    // ================================================================== mini-lecteur : boutons natifs

    // Cree (une fois) les boutons du mini-lecteur dans son cadre, caches au depart
    private void ensureControls(P p) {
        if (p.controls == null) {
            p.controls = new MiniControls(cordova.getActivity(), p.id);
            p.controls.setVisibility(View.GONE);
            p.container.addView(p.controls, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        }
        p.controls.bringToFront();
    }

    // Montre / cache les boutons du mini-lecteur
    private void showControls(final P p, boolean show) {
        if (p.controls == null) return;
        main.removeCallbacksAndMessages(p.controls);
        p.controls.setVisibility(show ? View.VISIBLE : View.GONE);
        if (show) main.postAtTime(new Runnable() {                  // comme le PiP : caches seuls apres 3 s
            @Override
            public void run() { if (p.controls != null) p.controls.setVisibility(View.GONE); }
        }, p.controls, android.os.SystemClock.uptimeMillis() + CONTROLS_HIDE_MS);
    }

    // Voile sombre + "agrandir" en haut a gauche + "fermer" en haut a droite, dessines (pas d'image ni de caractere).
    // Seuls les touchers sur les boutons sont gardes ; le reste traverse jusqu'a la page (glisser, tap).
    private class MiniControls extends View {
        private final String pid;
        private final Paint veil = new Paint(), disc = new Paint(Paint.ANTI_ALIAS_FLAG), line = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final RectF expand = new RectF(), close = new RectF();
        private String downOn;

        MiniControls(Activity act, String pid) {
            super(act);
            this.pid = pid;
            veil.setColor(Color.argb(77, 0, 0, 0));
            disc.setColor(Color.argb(115, 0, 0, 0));
            line.setColor(Color.WHITE);
            line.setStyle(Paint.Style.STROKE);
            line.setStrokeCap(Paint.Cap.ROUND);
            line.setStrokeWidth(2f * density());
        }

        @Override
        protected void onDraw(Canvas c) {
            float d = density(), s = 30 * d, m = 6 * d;
            c.drawRect(0, 0, getWidth(), getHeight(), veil);
            expand.set(m, m, m + s, m + s);
            close.set(getWidth() - m - s, m, getWidth() - m, m + s);
            c.drawOval(expand, disc);
            c.drawOval(close, disc);
            float k = 8 * d, a = 3.5f * d;
            // agrandir : deux coins opposes
            float ex = expand.centerX(), ey = expand.centerY();
            c.drawLine(ex - k / 2, ey - k / 2 + a, ex - k / 2, ey - k / 2, line);
            c.drawLine(ex - k / 2, ey - k / 2, ex - k / 2 + a, ey - k / 2, line);
            c.drawLine(ex + k / 2, ey + k / 2 - a, ex + k / 2, ey + k / 2, line);
            c.drawLine(ex + k / 2, ey + k / 2, ex + k / 2 - a, ey + k / 2, line);
            c.drawLine(ex - k / 2, ey - k / 2, ex + k / 2, ey + k / 2, line);
            // fermer : croix
            float cx = close.centerX(), cy = close.centerY(), x = 4.5f * d;
            c.drawLine(cx - x, cy - x, cx + x, cy + x, line);
            c.drawLine(cx - x, cy + x, cx + x, cy - x, line);
        }

        @Override
        public boolean onTouchEvent(MotionEvent e) {
            float pad = 6 * density();
            String on = hit(expand, e, pad) ? "miniExpand" : hit(close, e, pad) ? "miniClose" : null;
            if (e.getActionMasked() == MotionEvent.ACTION_DOWN) { downOn = on; return on != null; }
            if (e.getActionMasked() == MotionEvent.ACTION_UP && downOn != null && downOn.equals(on)) {
                P p = players.get(pid);
                if (p != null) showControls(p, false);
                emit(on, pid, null);
            }
            if (e.getActionMasked() == MotionEvent.ACTION_UP || e.getActionMasked() == MotionEvent.ACTION_CANCEL) downOn = null;
            return downOn != null || e.getActionMasked() == MotionEvent.ACTION_UP;
        }

        private boolean hit(RectF r, MotionEvent e, float pad) {
            return e.getX() >= r.left - pad && e.getX() <= r.right + pad && e.getY() >= r.top - pad && e.getY() <= r.bottom + pad;
        }
    }

    // ================================================================== outils

    // Le lecteur affiche, ou null
    private P active() { return activeId != null ? players.get(activeId) : null; }

    // Ce lecteur est-il l'affiche ?
    private boolean isActive(P p) { return activeId != null && activeId.equals(p.id); }

    // { active: true / false } : joint a chaque evenement (la page sait si c'est la video affichee)
    private JSONObject activeFlag(P p) {
        JSONObject o = new JSONObject();
        try { o.put("active", isActive(p)); } catch (JSONException e) { }
        return o;
    }

    // { message: "..." } : texte joint a un evenement
    private JSONObject msg(String m) {
        JSONObject o = new JSONObject();
        try { o.put("message", m); } catch (JSONException e) { }
        return o;
    }

    // Nombre de px ecran pour 1 px CSS (ex. 2,6) : sert a convertir les positions envoyees par la page
    private float density() { return webView.getView().getResources().getDisplayMetrics().density; }

    // Le parent de la WebView dans la fenetre Android : c'est la que les cadres video sont ajoutes
    private ViewGroup parentView() { return (ViewGroup) webView.getView().getParent(); }

    // WebView sans fond : la video derriere se voit la ou la page n'a pas de fond (CSS)
    private void setWebViewTransparent() {
        webView.getView().setBackgroundColor(Color.TRANSPARENT);
    }

    // Lecture des valeurs envoyees par la page (args) : id du lecteur, texte avec valeur par defaut
    private static String idArg(JSONArray a, int i) {
        String s = strArg(a, i, "");
        return s.isEmpty() ? DEFAULT_ID : s;
    }

    private static String strArg(JSONArray a, int i, String def) {
        if (a.length() <= i || a.isNull(i)) return def;
        return String.valueOf(a.opt(i));
    }

    // Envoie un evenement a la page par la ligne gardee (events) : { type, id, ... }.
    // setKeepCallback(true) : la ligne reste ouverte pour les evenements suivants. Pas de ligne = rien n'est envoye.
    private void emit(String type, String id, JSONObject extra) {
        CallbackContext cb = events;
        if (cb == null) return;
        try {
            JSONObject o = extra != null ? new JSONObject(extra.toString()) : new JSONObject();
            o.put("type", type);
            if (id != null) o.put("id", id);
            PluginResult r = new PluginResult(PluginResult.Status.OK, o);
            r.setKeepCallback(true);
            cb.sendPluginResult(r);
        } catch (JSONException e) { }
    }
}
