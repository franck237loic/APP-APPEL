package com.furthermarket.livepip;

import android.content.Context;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;

import org.json.JSONArray;
import org.json.JSONObject;
import org.webrtc.AudioSource;
import org.webrtc.AudioTrack;
import org.webrtc.CapturerObserver;
import org.webrtc.DefaultVideoDecoderFactory;
import org.webrtc.DefaultVideoEncoderFactory;
import org.webrtc.EglBase;
import org.webrtc.IceCandidate;
import org.webrtc.DataChannel;
import org.webrtc.MediaConstraints;
import org.webrtc.MediaStream;
import org.webrtc.MediaStreamTrack;
import org.webrtc.PeerConnection;
import org.webrtc.PeerConnectionFactory;
import org.webrtc.RTCStats;
import org.webrtc.RTCStatsCollectorCallback;
import org.webrtc.RTCStatsReport;
import org.webrtc.RtpParameters;
import org.webrtc.RtpReceiver;
import org.webrtc.RtpTransceiver;
import org.webrtc.SdpObserver;
import org.webrtc.SessionDescription;
import org.webrtc.VideoFrame;
import org.webrtc.VideoSink;
import org.webrtc.VideoSource;
import org.webrtc.VideoTrack;
import org.webrtc.audio.JavaAudioDeviceModule;

import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.CopyOnWriteArrayList;

/**
 * Salle mediasoup Android (2.11.0) : meme pont que LHMsBridge.m. mediasoup-client tourne dans la page
 * (handler Safari12, MsPeerConnection de livehost.js) ; ses connexions WebRTC sont creees ICI, en natif.
 *
 * Owners :
 *  - "main"    : ma camera + mon micro, envoyes une fois a la salle ; invite natif : les autres recus (bindVideo)
 *  - id invite : connexions de reception de cet invite (sa camera -> sa case, sa voix -> haut-parleur)
 *
 * Difference avec iOS (meme resultat pour la page) : UNE seule usine WebRTC pour tout le live (iOS : une par
 * invite). Les invites ne font que recevoir (transports "recv") : le haut-parleur de WebRTC melange leurs voix,
 * micro coupe d'un invite = sa piste son desactivee. Plus leger avec 5 invites.
 *
 * Attention (WebRTC Java) : PeerConnection.getTransceivers() libere les objets rendus avant. On ne l'appelle
 * jamais : les transceivers sont gardes ici (addTransceiver et onTrack), comme les tid de la page.
 * Tout se passe sur le fil principal (comme iOS), les rappels WebRTC y sont renvoyes.
 */
final class LHMs {

    interface Emit { void emit(JSONObject event); }
    interface Resolver { Media resolve(String owner); }
    interface Done { void done(JSONObject result, String error); }

    // Ce qu'un owner fournit / recoit (LHMsMedia)
    interface Media {
        MediaStreamTrack localTrack(String kind);       // piste a envoyer ('audio' | 'video'), null si aucune
        void remoteVideo(VideoTrack t, boolean added);   // video recue branchee / retiree
        void remoteAudio(AudioTrack t, boolean added);   // son recu branche / retire
    }

    // ================================================================== derniere image recue (LHFrameSink)

    static final class Sink implements VideoSink {
        private VideoFrame latest;
        private long atMs;
        private boolean gotFrame;
        volatile int frames;
        volatile FirstFrame onFirst;
        interface FirstFrame { void first(int w, int h); }

        @Override
        public void onFrame(VideoFrame f) {
            if (f == null) return;
            frames++;
            f.retain();
            VideoFrame old;
            boolean first;
            synchronized (this) {
                old = latest;
                latest = f;
                atMs = SystemClock.elapsedRealtime();
                first = !gotFrame;
                gotFrame = true;
            }
            if (old != null) old.release();
            FirstFrame cb = onFirst;
            if (first && cb != null) cb.first(f.getRotatedWidth(), f.getRotatedHeight());
        }

        // Derniere image (retenue : release() par l'appelant) ou null si rien depuis maxAge secondes
        synchronized VideoFrame takeLatest(double maxAgeSec) {
            if (latest == null || SystemClock.elapsedRealtime() - atMs > maxAgeSec * 1000) return null;
            latest.retain();
            return latest;
        }

        void reset() {
            VideoFrame old;
            synchronized (this) { old = latest; latest = null; gotFrame = false; }
            if (old != null) old.release();
        }
    }

    // ================================================================== owner "main"

    final class Main implements Media {
        volatile boolean sending;                         // une connexion envoie la camera
        private boolean disposed;                         // source liberee : plus aucune image (sous verrou)
        private final VideoSource videoSource;
        private final CapturerObserver observer;
        private final VideoTrack videoTrack;
        private final AudioSource audioSource;
        private final AudioTrack audioTrack;
        private final Map<String, Sink> peerSinks = new HashMap<>();           // invite natif : une case par participant
        private final Map<String, VideoTrack> peerTracks = new HashMap<>();

        Main() {
            videoSource = factory.createVideoSource(false);
            videoSource.adaptOutputFormat(480, 854, 25);  // c'est l'image du live (melangeur serveur)
            observer = videoSource.getCapturerObserver();
            observer.onCapturerStarted(true);
            videoTrack = factory.createVideoTrack("host-cam", videoSource);
            audioSource = factory.createAudioSource(audioConstraints());
            audioTrack = factory.createAudioTrack("host-mic", audioSource);
        }

        @Override
        public MediaStreamTrack localTrack(String kind) {
            if ("audio".equals(kind)) return audioTrack;
            sending = true;
            return videoTrack;
        }

        // Video recue : branchee seulement quand la page dit a qui elle est (bindVideo) ; retiree -> case vide
        @Override
        public void remoteVideo(VideoTrack t, boolean added) {
            if (added || t == null) return;
            String id = trackId(t);
            for (String peer : new ArrayList<>(peerTracks.keySet())) {
                VideoTrack was = peerTracks.get(peer);
                if (was == null || !id.equals(trackId(was))) continue;
                Sink s = sinkForPeer(peer);
                try { was.removeSink(s); } catch (Exception e) { /* piste deja liberee */ }
                peerTracks.remove(peer);
                if (s != null) s.reset();
            }
        }

        @Override
        public void remoteAudio(AudioTrack t, boolean added) { }   // voix des autres : jouees par WebRTC

        void bindPeer(String peer, VideoTrack track) {
            if (peer == null || peer.isEmpty() || track == null) return;
            Sink sink;
            synchronized (peerSinks) {
                sink = peerSinks.get(peer);
                if (sink == null) { sink = new Sink(); peerSinks.put(peer, sink); }
            }
            VideoTrack was = peerTracks.get(peer);
            if (was != null && trackId(was).equals(trackId(track))) return;
            if (was != null) { try { was.removeSink(sink); } catch (Exception e) { /* deja liberee */ } }
            sink.reset();
            peerTracks.put(peer, track);
            track.addSink(sink);
        }

        Sink sinkForPeer(String peer) {
            if (peer == null) return null;
            synchronized (peerSinks) { return peerSinks.get(peer); }
        }

        // Ma camera (fil OpenGL) -> la salle. Verrou : jamais une image vers une source deja liberee (la fin du
        // live / de l'appel libere la source sur le fil principal pendant que le fil OpenGL envoie encore)
        void sendFrame(VideoFrame f) {
            synchronized (this) {
                if (disposed || !sending || f == null) return;
                observer.onFrameCaptured(f);
            }
        }

        void dispose() {
            synchronized (this) {
                if (disposed) return;
                disposed = true;
                sending = false;
            }
            for (Map.Entry<String, VideoTrack> e : peerTracks.entrySet()) {
                try { e.getValue().removeSink(peerSinks.get(e.getKey())); } catch (Exception ex) { /* deja liberee */ }
            }
            peerTracks.clear();
            synchronized (peerSinks) { for (Sink s : peerSinks.values()) s.reset(); }
            try { observer.onCapturerStopped(); } catch (Exception e) { /* deja arretee */ }
            try { videoTrack.dispose(); } catch (Exception e) { /* deja liberee */ }
            try { videoSource.dispose(); } catch (Exception e) { /* deja liberee */ }
            try { audioTrack.dispose(); } catch (Exception e) { /* deja liberee */ }
            try { audioSource.dispose(); } catch (Exception e) { /* deja liberee */ }
        }
    }

    // ================================================================== un invite chez le streamer (LHGuest, salle)

    static final class Guest implements Media {
        final String gid, name;
        volatile boolean camOn = true, micOn = true;
        final Sink sink = new Sink();
        private VideoTrack remoteVideo;
        private final List<AudioTrack> voices = new CopyOnWriteArrayList<>();
        private final Owner owner;
        interface Owner { void state(Guest g, String message); }

        Guest(String gid, String name, Owner owner) {
            this.gid = gid;
            this.name = name;
            this.owner = owner;
            final Handler main = new Handler(Looper.getMainLooper());
            sink.onFirst = new Sink.FirstFrame() {          // diagnostic : la camera de l'invite arrive
                @Override public void first(final int w, final int h) {
                    main.post(new Runnable() { @Override public void run() { Guest.this.owner.state(Guest.this, "1re image caméra " + w + "x" + h); } });
                }
            };
        }

        // Seul "main" envoie : un invite n'a rien a envoyer
        @Override public MediaStreamTrack localTrack(String kind) { return null; }

        @Override
        public void remoteVideo(VideoTrack t, boolean added) {
            if (t == null) return;
            if (added) {
                if (remoteVideo != null && trackId(remoteVideo).equals(trackId(t))) return;
                if (remoteVideo != null) { try { remoteVideo.removeSink(sink); } catch (Exception e) { /* liberee */ } }
                remoteVideo = t;
                t.addSink(sink);
                owner.state(this, "vidéo branchée (salle)");
            } else if (remoteVideo != null && trackId(remoteVideo).equals(trackId(t))) {
                try { remoteVideo.removeSink(sink); } catch (Exception e) { /* liberee */ }
                remoteVideo = null;
            }
        }

        // Sa voix : jouee par WebRTC ; micro coupe (par lui ou le streamer) -> personne ne l'entend
        @Override
        public void remoteAudio(AudioTrack t, boolean added) {
            if (t == null) return;
            if (added) {
                voices.add(t);
                try { t.setEnabled(micOn); } catch (Exception e) { /* liberee */ }
            } else {
                for (AudioTrack v : voices) if (trackId(v).equals(trackId(t))) voices.remove(v);
            }
        }

        void setMic(boolean on) {
            micOn = on;
            for (AudioTrack v : voices) { try { v.setEnabled(on); } catch (Exception e) { voices.remove(v); } }
        }

        void close() {
            if (remoteVideo != null) { try { remoteVideo.removeSink(sink); } catch (Exception e) { /* liberee */ } remoteVideo = null; }
            voices.clear();
            sink.reset();
        }
    }

    // ================================================================== une connexion pilotee par la page

    private final class Pc implements PeerConnection.Observer {
        String pid, owner;
        Media media;
        PeerConnection pc;
        final LinkedHashMap<String, RtpTransceiver> tx = new LinkedHashMap<>();   // tid -> transceiver
        final Map<String, VideoTrack> shown = new HashMap<>();                 // tid -> video branchee
        final Map<String, AudioTrack> heard = new HashMap<>();                 // tid -> son branche
        int nextTid;

        void send(String key, String value) {
            try {
                JSONObject d = new JSONObject();
                d.put("pc", pid);
                d.put(key, value);
                emit.emit(d);
            } catch (Exception e) { /* rien */ }
        }

        void send(String key, JSONObject value) {
            try {
                JSONObject d = new JSONObject();
                d.put("pc", pid);
                d.put(key, value);
                emit.emit(d);
            } catch (Exception e) { /* rien */ }
        }

        @Override
        public void onConnectionChange(final PeerConnection.PeerConnectionState st) {
            final PeerConnection me = pc;
            main.post(new Runnable() { @Override public void run() {
                if (pc != me || me == null) return;
                String s = "new";
                switch (st) {
                    case CONNECTING: s = "connecting"; break;
                    case CONNECTED: s = "connected"; break;
                    case DISCONNECTED: s = "disconnected"; break;
                    case FAILED: s = "failed"; break;
                    case CLOSED: s = "closed"; break;
                    default: break;
                }
                send("connectionState", s);
            } });
        }

        @Override
        public void onIceGatheringChange(final PeerConnection.IceGatheringState st) {
            final PeerConnection me = pc;
            main.post(new Runnable() { @Override public void run() {
                if (pc != me || me == null) return;
                send("iceGatheringState", st == PeerConnection.IceGatheringState.GATHERING ? "gathering"
                        : st == PeerConnection.IceGatheringState.COMPLETE ? "complete" : "new");
            } });
        }

        // Transceiver cree par une description distante (reception) : garde ici, rendu a la page par stateOf.
        // Jamais libere ici : WebRTC garde ces objets et les libere lui-meme dans pc.dispose() (une 2e liberation
        // = exception dans le code natif = SIGABRT, vu a la sortie de l'invite)
        @Override
        public void onTrack(final RtpTransceiver t) {
            main.post(new Runnable() { @Override public void run() {
                if (pc != null) tidFor(t, Pc.this);
            } });
        }

        // mediasoup : le serveur est "ICE lite", nos candidats ne lui servent pas
        @Override public void onSignalingChange(PeerConnection.SignalingState s) { }
        @Override public void onIceConnectionChange(PeerConnection.IceConnectionState s) { }
        @Override public void onIceConnectionReceivingChange(boolean b) { }
        @Override
        public void onIceCandidate(final IceCandidate c) {
            if (c == null) return;
            main.post(new Runnable() { @Override public void run() {
                if (pc == null) return;
                JSONObject candidate = new JSONObject();
                try {
                    candidate.put("candidate", c.sdp);
                    candidate.put("sdpMid", c.sdpMid != null ? c.sdpMid : JSONObject.NULL);
                    candidate.put("sdpMLineIndex", c.sdpMLineIndex);
                    send("iceCandidate", candidate);
                } catch (Exception e) { log.error("ICE : candidat natif invalide"); }
            } });
        }
        @Override public void onIceCandidatesRemoved(IceCandidate[] c) { }
        @Override public void onAddStream(MediaStream s) { }
        @Override public void onRemoveStream(MediaStream s) { }
        @Override public void onDataChannel(DataChannel d) { }
        @Override public void onRenegotiationNeeded() { }
        @Override public void onAddTrack(RtpReceiver r, MediaStream[] s) { }
    }

    // ================================================================== le pont

    private final Context ctx;
    private final EglBase.Context egl;
    private final JavaAudioDeviceModule.AudioBufferCallback micMix;
    private final Emit emit;
    private final Resolver resolver;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final Map<String, Pc> pcs = new HashMap<>();
    private PeerConnectionFactory factory;
    private JavaAudioDeviceModule adm;
    private volatile Main mainOwner;                       // lu aussi par le fil OpenGL
    private static boolean initialized;
    private final LHAudio.Log log;

    LHMs(Context ctx, EglBase.Context egl, JavaAudioDeviceModule.AudioBufferCallback micMix, Emit emit, Resolver resolver, LHAudio.Log log) {
        this.ctx = ctx.getApplicationContext();
        this.egl = egl;
        this.micMix = micMix;
        this.emit = emit;
        this.resolver = resolver;
        this.log = log;
    }

    Main main() { return mainOwner; }

    // Charge la bibliotheque native de WebRTC (une fois). A faire AVANT la camera : Camera2Session appelle du
    // code natif (Histogram) des son ouverture ; sans ca : UnsatisfiedLinkError sur le fil camera = l'app se ferme
    static synchronized void initWebRtc(Context c) {
        if (initialized) return;
        PeerConnectionFactory.initialize(PeerConnectionFactory.InitializationOptions.builder(c.getApplicationContext()).createInitializationOptions());
        initialized = true;
    }

    // Usine unique, creee au 1er besoin et gardee (la creer coute cher) ; micro / haut-parleur de WebRTC
    private PeerConnectionFactory factory() {
        if (factory != null) return factory;
        initWebRtc(ctx);
        adm = JavaAudioDeviceModule.builder(ctx)
                .setSampleRate(LHAudio.RATE)
                .setUseStereoInput(false)
                .setUseStereoOutput(false)
                .setUseHardwareAcousticEchoCanceler(true)    // annulation d'echo du telephone (iOS : VideoChat)
                .setUseHardwareNoiseSuppressor(true)
                .setAudioBufferCallback(micMix)              // musique + son court ajoutes au micro
                .setAudioRecordErrorCallback(new JavaAudioDeviceModule.AudioRecordErrorCallback() {
                    @Override public void onWebRtcAudioRecordInitError(String m) { log.error("Micro : " + m); }
                    @Override public void onWebRtcAudioRecordStartError(JavaAudioDeviceModule.AudioRecordStartErrorCode c, String m) { log.error("Micro : " + m); }
                    @Override public void onWebRtcAudioRecordError(String m) { log.error("Micro : " + m); }
                })
                .createAudioDeviceModule();
        factory = PeerConnectionFactory.builder()
                .setAudioDeviceModule(adm)
                // encodeur materiel avec les images OpenGL du plugin (meme contexte partage)
                .setVideoEncoderFactory(new DefaultVideoEncoderFactory(egl, true, true))
                // decodage en memoire (I420) : les images recues peuvent etre gardees pour la grille
                .setVideoDecoderFactory(new DefaultVideoDecoderFactory(null))
                .createPeerConnectionFactory();
        return factory;
    }

    // Le micro est deja traite par le telephone (echo, bruit) : WebRTC ne retouche pas le son (la musique ajoutee
    // ne doit pas etre "nettoyee"). Sans annulation d'echo materielle, celle de WebRTC reste.
    private static MediaConstraints audioConstraints() {
        MediaConstraints c = new MediaConstraints();
        boolean hwAec = JavaAudioDeviceModule.isBuiltInAcousticEchoCancelerSupported();
        c.mandatory.add(new MediaConstraints.KeyValuePair("googEchoCancellation", hwAec ? "false" : "true"));
        c.mandatory.add(new MediaConstraints.KeyValuePair("googAutoGainControl", "false"));
        c.mandatory.add(new MediaConstraints.KeyValuePair("googNoiseSuppression", "false"));
        c.mandatory.add(new MediaConstraints.KeyValuePair("googHighpassFilter", "false"));
        return c;
    }

    private Media mediaFor(String owner) {
        if (owner == null || owner.isEmpty() || "main".equals(owner)) {
            if (mainOwner == null) { factory(); mainOwner = new Main(); }
            return mainOwner;
        }
        return resolver != null ? resolver.resolve(owner) : null;
    }

    static String trackId(MediaStreamTrack t) {
        try { return t.id(); } catch (Exception e) { return "?" + System.identityHashCode(t); }
    }

    // Transceiver connu (meme expediteur) ou nouveau -> son id (null si deja connu)
    private String tidFor(RtpTransceiver t, Pc p) {
        String sid;
        try { sid = t.getSender().id(); } catch (Exception e) { return null; }
        for (Map.Entry<String, RtpTransceiver> e : p.tx.entrySet()) {
            try { if (sid.equals(e.getValue().getSender().id())) return null; } catch (Exception ex) { /* libere */ }
        }
        String tid = "n" + (++p.nextTid);
        p.tx.put(tid, t);
        return tid;
    }

    private static String dirString(RtpTransceiver.RtpTransceiverDirection d) {
        if (d == null) return "stopped";
        switch (d) {
            case SEND_RECV: return "sendrecv";
            case SEND_ONLY: return "sendonly";
            case RECV_ONLY: return "recvonly";
            case INACTIVE: return "inactive";
            default: return "stopped";
        }
    }

    private static RtpTransceiver.RtpTransceiverDirection dirFrom(String s) {
        if ("sendonly".equals(s)) return RtpTransceiver.RtpTransceiverDirection.SEND_ONLY;
        if ("recvonly".equals(s)) return RtpTransceiver.RtpTransceiverDirection.RECV_ONLY;
        if ("inactive".equals(s)) return RtpTransceiver.RtpTransceiverDirection.INACTIVE;
        return RtpTransceiver.RtpTransceiverDirection.SEND_RECV;
    }

    private static String signalingString(PeerConnection.SignalingState s) {
        if (s == null) return "closed";
        switch (s) {
            case STABLE: return "stable";
            case HAVE_LOCAL_OFFER: return "have-local-offer";
            case HAVE_LOCAL_PRANSWER: return "have-local-pranswer";
            case HAVE_REMOTE_OFFER: return "have-remote-offer";
            case HAVE_REMOTE_PRANSWER: return "have-remote-pranswer";
            default: return "closed";
        }
    }

    private static Object desc(SessionDescription d) throws Exception {
        if (d == null) return JSONObject.NULL;
        JSONObject o = new JSONObject();
        o.put("type", d.type.canonicalForm());
        o.put("sdp", d.description != null ? d.description : "");
        return o;
    }

    // Etat renvoye a la page apres chaque description : signalisation + transceivers (mid, sens)
    private JSONObject stateOf(Pc p) throws Exception {
        JSONArray list = new JSONArray();
        for (Map.Entry<String, RtpTransceiver> e : p.tx.entrySet()) {
            RtpTransceiver t = e.getValue();
            JSONObject o = new JSONObject();
            o.put("tid", e.getKey());
            String mid = t.getMid();
            o.put("mid", mid != null && !mid.isEmpty() ? mid : JSONObject.NULL);
            o.put("kind", t.getMediaType() == MediaStreamTrack.MediaType.MEDIA_TYPE_AUDIO ? "audio" : "video");
            o.put("direction", dirString(t.getDirection()));
            RtpTransceiver.RtpTransceiverDirection cur = t.getCurrentDirection();
            o.put("currentDirection", cur != null ? dirString(cur) : JSONObject.NULL);
            o.put("stopped", t.isStopped());
            list.put(o);
        }
        syncRemote(p);
        JSONObject r = new JSONObject();
        r.put("signalingState", signalingString(p.pc.signalingState()));
        r.put("local", desc(p.pc.getLocalDescription()));
        r.put("remote", desc(p.pc.getRemoteDescription()));
        r.put("transceivers", list);
        return r;
    }

    // Pistes recues : branchees sur la case / le haut-parleur de l'owner tant que le transceiver recoit
    private void syncRemote(Pc p) {
        for (Map.Entry<String, RtpTransceiver> e : p.tx.entrySet()) {
            String tid = e.getKey();
            RtpTransceiver t = e.getValue();
            MediaStreamTrack track;
            boolean recv;
            String mid;
            try {
                track = t.getReceiver().track();
                RtpTransceiver.RtpTransceiverDirection d = t.getDirection();
                recv = !t.isStopped() && (d == RtpTransceiver.RtpTransceiverDirection.RECV_ONLY || d == RtpTransceiver.RtpTransceiverDirection.SEND_RECV);
                mid = t.getMid();
            } catch (Exception ex) { continue; }
            // jamais le "probator" de mediasoup (2e video recue, que du remplissage pour mesurer le debit)
            boolean wantV = recv && track instanceof VideoTrack && !"probator".equals(mid);
            VideoTrack wasV = p.shown.get(tid);
            if (wantV && (wasV == null || !trackId(wasV).equals(trackId(track)))) {
                if (wasV != null) p.media.remoteVideo(wasV, false);
                p.shown.put(tid, (VideoTrack) track);
                p.media.remoteVideo((VideoTrack) track, true);
            } else if (!wantV && wasV != null) {
                p.shown.remove(tid);
                p.media.remoteVideo(wasV, false);
            }
            boolean wantA = recv && track instanceof AudioTrack;
            AudioTrack wasA = p.heard.get(tid);
            if (wantA && (wasA == null || !trackId(wasA).equals(trackId(track)))) {
                if (wasA != null) p.media.remoteAudio(wasA, false);
                p.heard.put(tid, (AudioTrack) track);
                p.media.remoteAudio((AudioTrack) track, true);
            } else if (!wantA && wasA != null) {
                p.heard.remove(tid);
                p.media.remoteAudio(wasA, false);
            }
        }
    }

    private void closePc(Pc p) {
        for (VideoTrack v : p.shown.values()) p.media.remoteVideo(v, false);
        for (AudioTrack a : p.heard.values()) p.media.remoteAudio(a, false);
        // toutes les videos recues de cette connexion (aussi celles branchees par bindVideo)
        for (RtpTransceiver t : p.tx.values()) {
            try { MediaStreamTrack tr = t.getReceiver().track(); if (tr instanceof VideoTrack) p.media.remoteVideo((VideoTrack) tr, false); }
            catch (Exception e) { /* libere */ }
        }
        p.shown.clear();
        p.heard.clear();
        PeerConnection pc = p.pc;
        p.pc = null;
        pcs.remove(p.pid);
        if (pc != null) {
            try { pc.close(); } catch (Exception e) { /* deja fermee */ }
            // libere aussi les transceivers (les notres et ceux de onTrack) : ne jamais les liberer avant
            try { pc.dispose(); } catch (Exception e) { /* deja liberee */ }
        }
        p.tx.clear();
    }

    // Ferme les connexions d'un invite (avant de l'oublier)
    void closeOwner(String owner) {
        for (Pc p : new ArrayList<>(pcs.values())) if (owner.equals(p.owner)) closePc(p);
    }

    // Fin du live / de l'appel : tout est ferme (l'usine est gardee pour le prochain live)
    void reset() {
        for (Pc p : new ArrayList<>(pcs.values())) closePc(p);
        Main m = mainOwner;
        mainOwner = null;
        if (m != null) m.dispose();
    }

    void release() {
        reset();
        if (factory != null) { try { factory.dispose(); } catch (Exception e) { /* rien */ } factory = null; }
        if (adm != null) { try { adm.release(); } catch (Exception e) { /* rien */ } adm = null; }
    }

    // [{ urls, username, credential }] -> serveurs ICE
    static List<PeerConnection.IceServer> parseIceServers(JSONArray list) {
        List<PeerConnection.IceServer> out = new ArrayList<>();
        if (list == null) return out;
        for (int i = 0; i < list.length(); i++) {
            JSONObject s = list.optJSONObject(i);
            if (s == null) continue;
            List<String> urls = new ArrayList<>();
            Object u = s.opt("urls");
            if (u instanceof JSONArray) { JSONArray a = (JSONArray) u; for (int k = 0; k < a.length(); k++) if (a.optString(k, "").length() > 0) urls.add(a.optString(k)); }
            else if (u instanceof String && ((String) u).length() > 0) urls.add((String) u);
            if (urls.isEmpty()) continue;
            PeerConnection.IceServer.Builder b = PeerConnection.IceServer.builder(urls);
            if (s.optString("username", "").length() > 0) b.setUsername(s.optString("username"));
            if (s.optString("credential", "").length() > 0) b.setPassword(s.optString("credential"));
            out.add(b.createIceServer());
        }
        return out;
    }

    private static JSONObject empty() { return new JSONObject(); }

    // ms(op, args) : une operation de la page. Sur le fil principal ; done() aussi sur le fil principal.
    void call(final String op, JSONObject a, final Done done) {
        if (a == null) a = new JSONObject();
        final String pid = a.optString("pc", "");
        try {
            if ("create".equals(op)) {
                String owner = a.optString("owner", "main");
                Media media = mediaFor(owner);
                if (media == null) { done.done(null, "invité inconnu"); return; }
                PeerConnection.RTCConfiguration cfg = new PeerConnection.RTCConfiguration(parseIceServers(a.optJSONArray("iceServers")));
                cfg.iceTransportsType = "relay".equals(a.optString("iceTransportPolicy")) ? PeerConnection.IceTransportsType.RELAY : PeerConnection.IceTransportsType.ALL;
                cfg.bundlePolicy = PeerConnection.BundlePolicy.MAXBUNDLE;
                cfg.rtcpMuxPolicy = PeerConnection.RtcpMuxPolicy.REQUIRE;
                cfg.sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN;
                Pc p = new Pc();
                p.pid = pid;
                p.owner = owner;
                p.media = media;
                p.pc = factory().createPeerConnection(cfg, p);
                if (p.pc == null) { done.done(null, "connexion WebRTC impossible"); return; }
                Pc old = pcs.get(pid);
                if (old != null) closePc(old);
                pcs.put(pid, p);
                done.done(empty(), null);
                return;
            }

            // Diagnostic : ce qui arrive vraiment dans les connexions d'un owner (paquets, images decodees)
            if ("stats".equals(op)) {
                final String owner = a.optString("owner", "main");
                final List<Pc> mine = new ArrayList<>();
                for (Pc q : pcs.values()) if (owner.equals(q.owner) && q.pc != null) mine.add(q);
                final JSONArray out = new JSONArray();
                final JSONArray txs = new JSONArray();
                for (Pc q : mine) for (RtpTransceiver t : q.tx.values()) {
                    try {
                        RtpTransceiver.RtpTransceiverDirection cur = t.getCurrentDirection();
                        txs.put((t.getMid() != null ? t.getMid() : "-") + ":"
                                + (t.getMediaType() == MediaStreamTrack.MediaType.MEDIA_TYPE_AUDIO ? "audio" : "video") + ":"
                                + (cur != null ? dirString(cur) : "?"));
                    } catch (Exception e) { /* libere */ }
                }
                Media m = "main".equals(owner) ? null : mediaFor(owner);
                final int sinkFrames = m instanceof Guest ? ((Guest) m).sink.frames : -1;
                if (mine.isEmpty()) { done.done(statsResult(out, sinkFrames, txs), null); return; }
                final int[] left = { mine.size() };
                for (Pc q : mine) {
                    q.pc.getStats(new RTCStatsCollectorCallback() {
                        @Override public void onStatsDelivered(RTCStatsReport report) {
                            final List<JSONObject> got = new ArrayList<>();
                            Map<String, RTCStats> all = report.getStatsMap();
                            for (RTCStats st : all.values()) {
                                if (!"inbound-rtp".equals(st.getType()) && !"outbound-rtp".equals(st.getType())) continue;
                                JSONObject e = new JSONObject();
                                try {
                                    e.put("type", st.getType());
                                    Map<String, Object> v = st.getMembers();
                                    for (String k : new String[] { "kind", "mid", "packetsReceived", "bytesReceived", "packetsLost", "framesReceived",
                                            "framesDecoded", "keyFramesDecoded", "framesDropped", "frameWidth", "frameHeight",
                                            "decoderImplementation", "pliCount", "nackCount", "packetsSent", "bytesSent" }) {
                                        Object x = v.get(k);
                                        if (x instanceof String || x instanceof Number) e.put(k, x instanceof java.math.BigInteger ? ((java.math.BigInteger) x).longValue() : x);
                                    }
                                    Object cid = v.get("codecId");
                                    RTCStats codec = cid instanceof String ? all.get(cid) : null;
                                    Object mime = codec != null ? codec.getMembers().get("mimeType") : null;
                                    if (mime instanceof String) e.put("codec", mime);
                                } catch (Exception ex) { /* valeur ignoree */ }
                                got.add(e);
                            }
                            main.post(new Runnable() { @Override public void run() {
                                for (JSONObject e : got) out.put(e);
                                if (--left[0] == 0) done.done(statsResult(out, sinkFrames, txs), null);
                            } });
                        }
                    });
                }
                return;
            }

            final Pc p = pcs.get(pid);
            if (p == null || p.pc == null) {
                if ("close".equals(op)) done.done(empty(), null);
                else done.done(null, "connexion fermée");
                return;
            }
            final PeerConnection pc = p.pc;
            String tid = a.optString("tid", "");
            RtpTransceiver t = p.tx.get(tid);

            switch (op) {
                case "addIceCandidate": {
                    String candidate = a.optString("candidate", "");
                    String mid = a.isNull("sdpMid") ? null : a.optString("sdpMid", null);
                    int line = a.optInt("sdpMLineIndex", -1);
                    if (candidate.isEmpty() || line < 0) {
                        done.done(null, "candidat ICE invalide");
                        return;
                    }
                    if (!pc.addIceCandidate(new IceCandidate(mid, line, candidate))) {
                        done.done(null, "candidat ICE refusé");
                        return;
                    }
                    done.done(empty(), null);
                    return;
                }
                case "addTransceiver": {
                    String kind = "audio".equals(a.optString("kind")) ? "audio" : "video";
                    List<RtpParameters.Encoding> encs = new ArrayList<>();
                    if (a.has("maxBitrate") && !a.isNull("maxBitrate")) {
                        RtpParameters.Encoding enc = new RtpParameters.Encoding(null, true, null);
                        enc.maxBitrateBps = a.optInt("maxBitrate");
                        encs.add(enc);
                    }
                    RtpTransceiver.RtpTransceiverInit init = new RtpTransceiver.RtpTransceiverInit(
                            dirFrom(a.optString("direction")), Collections.singletonList("lh"), encs);
                    MediaStreamTrack track = a.optBoolean("track") ? p.media.localTrack(kind) : null;
                    RtpTransceiver nt = track != null ? pc.addTransceiver(track, init)
                            : pc.addTransceiver("audio".equals(kind) ? MediaStreamTrack.MediaType.MEDIA_TYPE_AUDIO : MediaStreamTrack.MediaType.MEDIA_TYPE_VIDEO, init);
                    if (nt == null) { done.done(null, "addTransceiver impossible"); return; }
                    // camera envoyee : garder la resolution (moins d'images/s si le reseau manque, pas une image floue)
                    if (track != null && "video".equals(kind)) {
                        RtpParameters prm = nt.getSender().getParameters();
                        prm.degradationPreference = RtpParameters.DegradationPreference.MAINTAIN_RESOLUTION;
                        nt.getSender().setParameters(prm);
                    }
                    p.tx.put(tid, nt);
                    done.done(empty(), null);
                    return;
                }
                case "createOffer":
                case "createAnswer": {
                    MediaConstraints c = new MediaConstraints();
                    if (a.optBoolean("iceRestart")) c.mandatory.add(new MediaConstraints.KeyValuePair("IceRestart", "true"));
                    SdpObserver cb = new SdpAdapter() {
                        @Override public void onCreateSuccess(final SessionDescription d) {
                            main.post(new Runnable() { @Override public void run() {
                                try { done.done((JSONObject) desc(d), null); } catch (Exception e) { done.done(null, "SDP vide"); }
                            } });
                        }
                        @Override public void onCreateFailure(final String e) {
                            main.post(new Runnable() { @Override public void run() { done.done(null, e != null ? e : "SDP vide"); } });
                        }
                    };
                    if ("createOffer".equals(op)) pc.createOffer(cb, c); else pc.createAnswer(cb, c);
                    return;
                }
                case "setLocal":
                case "setRemote": {
                    String type = a.optString("type", "");
                    SessionDescription.Type st;
                    try { st = SessionDescription.Type.valueOf(type.toUpperCase(Locale.ROOT)); }
                    catch (Exception e) { done.done(null, "type SDP inconnu : " + type); return; }
                    SessionDescription d = new SessionDescription(st, a.optString("sdp", ""));
                    SdpObserver cb = new SdpAdapter() {
                        @Override public void onSetSuccess() {
                            main.post(new Runnable() { @Override public void run() {
                                if (p.pc != pc) { done.done(null, "connexion fermée"); return; }
                                try { done.done(stateOf(p), null); } catch (Exception e) { done.done(null, "état : " + e.getMessage()); }
                            } });
                        }
                        @Override public void onSetFailure(final String e) {
                            main.post(new Runnable() { @Override public void run() { done.done(null, e != null ? e : "SDP refusé"); } });
                        }
                    };
                    if ("setLocal".equals(op)) pc.setLocalDescription(cb, d); else pc.setRemoteDescription(cb, d);
                    return;
                }
                case "setDirection":
                    if (t != null) t.setDirection(dirFrom(a.optString("direction")));
                    done.done(empty(), null);
                    return;
                case "stopTransceiver":
                    if (t != null && !t.isStopped()) t.stopInternal();
                    syncRemote(p);
                    done.done(empty(), null);
                    return;
                case "replaceTrack":
                    if (t != null) {
                        String kind = t.getMediaType() == MediaStreamTrack.MediaType.MEDIA_TYPE_AUDIO ? "audio" : "video";
                        t.getSender().setTrack(a.optBoolean("track") ? p.media.localTrack(kind) : null, false);
                    }
                    done.done(empty(), null);
                    return;
                case "removeTrack":
                    if (t != null) pc.removeTrack(t.getSender());
                    done.done(empty(), null);
                    return;
                case "setMaxBitrate":
                    if (t != null && a.has("maxBitrate")) {
                        RtpParameters prm = t.getSender().getParameters();
                        for (RtpParameters.Encoding enc : prm.encodings) enc.maxBitrateBps = a.optInt("maxBitrate");
                        t.getSender().setParameters(prm);
                    }
                    done.done(empty(), null);
                    return;
                case "bindVideo": {
                    // Invite natif : { pc, tid, peer } -> la video de ce transceiver va dans la case de peer
                    String peer = a.optString("peer", "");
                    MediaStreamTrack track = t != null ? t.getReceiver().track() : null;
                    if (peer.isEmpty() || !(track instanceof VideoTrack) || !(p.media instanceof Main)) { done.done(null, "vidéo introuvable"); return; }
                    ((Main) p.media).bindPeer(peer, (VideoTrack) track);
                    done.done(empty(), null);
                    return;
                }
                case "close":
                    closePc(p);
                    done.done(empty(), null);
                    return;
                default:
                    done.done(null, "opération inconnue : " + op);
            }
        } catch (Exception e) {
            done.done(null, op + " : " + (e.getMessage() != null ? e.getMessage() : e.getClass().getSimpleName()));
        }
    }

    private static JSONObject statsResult(JSONArray inbound, int sinkFrames, JSONArray tx) {
        JSONObject r = new JSONObject();
        try { r.put("inbound", inbound); r.put("sinkFrames", sinkFrames); r.put("tx", tx); } catch (Exception e) { /* rien */ }
        return r;
    }

    private static class SdpAdapter implements SdpObserver {
        @Override public void onCreateSuccess(SessionDescription d) { }
        @Override public void onSetSuccess() { }
        @Override public void onCreateFailure(String e) { }
        @Override public void onSetFailure(String e) { }
    }
}
