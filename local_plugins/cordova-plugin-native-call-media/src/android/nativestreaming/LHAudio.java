package com.furthermarket.livepip;

import android.media.AudioFormat;
import android.media.MediaCodec;
import android.media.MediaExtractor;
import android.media.MediaFormat;
import android.os.Handler;
import android.os.HandlerThread;
import android.util.LruCache;

import org.webrtc.audio.JavaAudioDeviceModule;

import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * Son du live Android (2.11.0), meme comportement que LiveHost.m (mixChunk) :
 *  - le micro est lu par WebRTC (JavaAudioDeviceModule, annulation d'echo du telephone) ;
 *  - AVANT l'envoi, onBuffer() y ajoute la musique (music) et le son court (shortSong), en float mono 48 kHz ;
 *  - micro coupe (setMicEnabled false) : le micro devient silence, la musique continue (comme iOS).
 * Les voix des invites sont jouees par WebRTC dans le haut-parleur (une seule usine pour tout le live).
 */
final class LHAudio implements JavaAudioDeviceModule.AudioBufferCallback {

    static final int RATE = 48000;                       // format du melange (LH_MIX_RATE)
    static final float SFX_MUSIC_DUCK = 0.3f;            // musique pendant un son court
    static final int SFX_MAX_SECONDS = 30;               // son court plus long : coupe (memoire)

    interface Log { void step(String m); void error(String m); }
    interface Done { void ok(); void fail(String m); }

    // ------------------------------------------------------------------ file float protegee (LHRing)
    static final class Ring {
        private final float[] buf;
        private final int cap;
        private int r, w, n;
        Ring(int cap) { this.cap = cap; buf = new float[cap]; }
        synchronized void clear() { r = w = n = 0; }
        synchronized int count() { return n; }
        // maxFill : au-dela, le plus ancien est jete (latence basse)
        synchronized void push(float[] d, int len, int maxFill) {
            for (int i = 0; i < len; i++) {
                if (n >= maxFill || n >= cap) { r = (r + 1) % cap; n--; }
                buf[w] = d[i]; w = (w + 1) % cap; n++;
            }
        }
        synchronized int pop(float[] d, int len) {
            int m = Math.min(len, n);
            for (int i = 0; i < m; i++) { d[i] = buf[r]; r = (r + 1) % cap; }
            n -= m;
            return m;
        }
    }

    // Son court decode (float mono 48 kHz), lu UNE fois par le fil du micro
    static final class Sfx {
        final float[] pcm;
        int pos;                                         // avance seulement sur le fil du micro
        Sfx(float[] pcm) { this.pcm = pcm; }
    }

    private final File cacheDir;
    private final Log log;
    final Ring musRing = new Ring(RATE);                 // musique decodee (1 s max)
    volatile boolean micOn = true;
    volatile float musicGain = 0.8f;
    volatile boolean musicPaused;
    volatile Sfx sfxNow;
    final AtomicInteger sfxGen = new AtomicInteger();

    private final HandlerThread musicThread;
    private final Handler musicH;
    private PcmReader music;                             // fil de la musique seulement
    private double musicStart, musicEnd;
    private int musicGenSeen;
    private final AtomicInteger musicGen = new AtomicInteger();
    private final ExecutorService sfxExec = Executors.newSingleThreadExecutor();
    private final LruCache<String, float[]> sfxCache = new LruCache<String, float[]>(40 * 1024 * 1024) {
        @Override protected int sizeOf(String k, float[] v) { return v.length * 4; }
    };
    private float[] musScratch = new float[0];           // fil du micro seulement

    LHAudio(File cacheDir, Log log) {
        this.cacheDir = cacheDir;
        this.log = log;
        musicThread = new HandlerThread("livehost.music");
        musicThread.start();
        musicH = new Handler(musicThread.getLooper());
    }

    void release() {
        musicStop();
        musicThread.quitSafely();
        sfxExec.shutdownNow();
    }

    // ================================================================== micro (fil de WebRTC)

    // 10 ms de micro (en general) : + musique (baissee pendant un son court) + son court, borne a [-1, 1]
    @Override
    public long onBuffer(ByteBuffer buffer, int audioFormat, int channelCount, int sampleRate, int bytesRead, long captureTimeNs) {
        try {
            if (audioFormat != AudioFormat.ENCODING_PCM_16BIT || channelCount < 1 || sampleRate <= 0) return captureTimeNs;
            int frames = bytesRead / (2 * channelCount);
            if (frames <= 0) return captureTimeNs;
            boolean mic = micOn;
            Sfx ss = sfxNow;
            double ratio = RATE / (double) sampleRate;    // le melange est en 48 kHz
            int need = (int) Math.ceil(frames * ratio);
            if (musScratch.length < need) musScratch = new float[need];
            int mg = musRing.pop(musScratch, need);
            if (mic && mg == 0 && ss == null) return captureTimeNs;   // rien a ajouter : micro tel quel
            float k = musicGain * (ss != null ? SFX_MUSIC_DUCK : 1f);
            int sfxBase = ss != null ? ss.pos : 0;
            int sfxLen = ss != null ? ss.pcm.length : 0;
            ByteBuffer b = buffer.duplicate().order(ByteOrder.nativeOrder());
            for (int i = 0; i < frames; i++) {
                int j = (int) (i * ratio);
                float add = (j < mg ? musScratch[j] * k : 0f);
                if (ss != null && sfxBase + j < sfxLen) add += ss.pcm[sfxBase + j];
                for (int c = 0; c < channelCount; c++) {
                    int at = (i * channelCount + c) * 2;
                    float v = (mic ? b.getShort(at) / 32768f : 0f) + add;
                    v = v > 1f ? 1f : (v < -1f ? -1f : v);
                    b.putShort(at, (short) (v * 32767));
                }
            }
            if (ss != null) {                             // joue une fois puis disparait
                ss.pos = sfxBase + need;
                if (ss.pos >= sfxLen && sfxNow == ss) sfxNow = null;
            }
        } catch (Exception e) {
            // jamais d'exception vers WebRTC : le micro continue tel quel
        }
        return captureTimeNs;
    }

    // ================================================================== musique (2.4.0)

    void musicStop() {
        musicGen.incrementAndGet();
        musicH.post(new Runnable() { @Override public void run() { closeMusic(); musRing.clear(); } });
    }

    private void closeMusic() {
        musicH.removeCallbacks(musicTick);
        if (music != null) { music.close(); music = null; }
    }

    // set { url, start, end } : telechargee (http) puis decodee petit a petit (0,4 s d'avance), en boucle start..end
    void musicLoad(final String url, final double start, final double end) {
        if (url == null || url.isEmpty()) return;
        final int gen = musicGen.incrementAndGet();
        musicPaused = false;
        musicH.post(new Runnable() {
            @Override public void run() {
                closeMusic();
                musRing.clear();
                try {
                    String path = url;
                    if (url.startsWith("http")) {
                        String ext = url.replaceAll("[?#].*$", "");
                        int dot = ext.lastIndexOf('.');
                        ext = (dot > 0 && ext.length() - dot <= 5) ? ext.substring(dot + 1) : "mp3";
                        File f = new File(cacheDir, "lhmusic." + ext);
                        download(url, f);
                        path = f.getAbsolutePath();
                    } else if (url.startsWith("file://")) {
                        path = url.substring(7);
                    }
                    if (gen != musicGen.get()) return;     // arretee / remplacee pendant le telechargement
                    music = new PcmReader(path);
                    musicStart = Math.max(0, start);
                    musicEnd = end;
                    if (musicStart > 0) music.seekSec(musicStart);
                    musicGenSeen = gen;
                    musicH.post(musicTick);
                    log.step("musique : lue par le plugin (envoyée aux guests et viewers)");
                } catch (Exception e) {
                    log.error("Musique : " + e.getMessage());
                }
            }
        });
    }

    // Toutes les 40 ms : garde ~0,4 s de musique prete
    private final Runnable musicTick = new Runnable() {
        @Override public void run() {
            PcmReader m = music;
            if (m == null || musicGenSeen != musicGen.get()) return;
            try {
                int empty = 0;
                while (!musicPaused && musRing.count() < RATE * 2 / 5 && empty < 3) {
                    double endSec = musicEnd > musicStart ? musicEnd : Double.MAX_VALUE;
                    if (m.positionSec() >= endSec) { m.seekSec(musicStart); }
                    float[] d = m.read();
                    if (d == null) { m.seekSec(musicStart); empty++; continue; }   // fin du fichier : boucle
                    if (d.length == 0) { empty++; continue; }
                    empty = 0;
                    musRing.push(d, d.length, RATE);
                }
            } catch (Exception e) {
                log.error("Musique : " + e.getMessage());
                closeMusic();
                return;
            }
            musicH.postDelayed(this, 40);
        }
    };

    // ================================================================== sons courts (2.7.0)

    // Telecharge (cache fichier), decode en float mono 48 kHz (cache memoire), joue UNE fois par-dessus le micro
    void shortSong(final String url, final Done done) {
        final int gen = sfxGen.incrementAndGet();
        sfxExec.execute(new Runnable() {
            @Override public void run() {
                try {
                    float[] pcm = sfxCache.get(url);
                    if (pcm == null) {
                        File file;
                        if (url.startsWith("/")) file = new File(url);
                        else if (url.startsWith("file://")) file = new File(url.substring(7));
                        else file = shortSongFile(url);
                        pcm = decodeAll(file.getAbsolutePath(), SFX_MAX_SECONDS);
                        if (pcm.length == 0) throw new Exception("fichier vide");
                        sfxCache.put(url, pcm);
                    }
                    if (gen != sfxGen.get()) { done.ok(); return; }   // arrete ou remplace pendant le telechargement
                    sfxNow = new Sfx(pcm);
                    log.step(String.format(java.util.Locale.ROOT, "son court : %.1f s mixe au live", pcm.length / (double) RATE));
                    done.ok();
                } catch (Exception e) {
                    done.fail("Son court : " + (e.getMessage() != null ? e.getMessage() : "?"));
                }
            }
        });
    }

    void stopShortSong() {
        sfxGen.incrementAndGet();
        sfxNow = null;
    }

    // Fichier local du son (telecharge une fois dans cache/lhsfx), nom tire de toute l'adresse
    private File shortSongFile(String url) throws Exception {
        File dir = new File(cacheDir, "lhsfx");
        if (!dir.exists() && !dir.mkdirs()) throw new Exception("dossier cache impossible");
        String safe = url.replaceAll("[^A-Za-z0-9]", "_");
        if (safe.length() > 200) safe = safe.substring(safe.length() - 200);
        File dst = new File(dir, safe + ".mp3");
        if (dst.exists() && dst.length() > 0) return dst;
        download(url, dst);
        return dst;
    }

    private static void download(String url, File dst) throws Exception {
        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
        c.setConnectTimeout(15000);
        c.setReadTimeout(20000);
        c.setInstanceFollowRedirects(true);
        int code = c.getResponseCode();
        if (code >= 400) { c.disconnect(); throw new Exception("telechargement impossible (" + code + ")"); }
        File tmp = new File(dst.getAbsolutePath() + ".part");
        InputStream in = c.getInputStream();
        FileOutputStream out = new FileOutputStream(tmp);
        try {
            byte[] b = new byte[64 * 1024];
            int n;
            while ((n = in.read(b)) > 0) out.write(b, 0, n);
        } finally {
            out.close();
            in.close();
            c.disconnect();
        }
        if (dst.exists() && !dst.delete()) throw new Exception("fichier occupe");
        if (!tmp.renameTo(dst)) throw new Exception("fichier non enregistre");
    }

    // Fichier entier (au plus maxSec secondes) -> float mono 48 kHz
    static float[] decodeAll(String path, int maxSec) throws Exception {
        PcmReader r = new PcmReader(path);
        try {
            int max = RATE * maxSec;
            float[] out = new float[RATE * 4];
            int n = 0, empty = 0;
            while (n < max && empty < 50) {
                float[] d = r.read();
                if (d == null) break;
                if (d.length == 0) { empty++; continue; }
                empty = 0;
                if (n + d.length > out.length) out = java.util.Arrays.copyOf(out, Math.min(max, Math.max(out.length * 2, n + d.length)));
                int m = Math.min(d.length, out.length - n);
                System.arraycopy(d, 0, out, n, m);
                n += m;
            }
            return java.util.Arrays.copyOf(out, n);
        } finally {
            r.close();
        }
    }

    // ================================================================== decodeur (MediaCodec) -> float mono 48 kHz

    static final class PcmReader {
        private final MediaExtractor ex = new MediaExtractor();
        private final MediaCodec codec;
        private final MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
        private int srcRate, ch, enc = AudioFormat.ENCODING_PCM_16BIT;
        private boolean inEos, outEos;
        private double rpos = -1;                        // reechantillonnage : position (x[-1] = last)
        private float last;
        private long posUs;

        PcmReader(String path) throws Exception {
            ex.setDataSource(path);
            int track = -1;
            MediaFormat f = null;
            for (int i = 0; i < ex.getTrackCount(); i++) {
                MediaFormat tf = ex.getTrackFormat(i);
                String mime = tf.getString(MediaFormat.KEY_MIME);
                if (mime != null && mime.startsWith("audio/")) { track = i; f = tf; break; }
            }
            if (track < 0) { ex.release(); throw new Exception("pas de piste audio"); }
            ex.selectTrack(track);
            srcRate = f.getInteger(MediaFormat.KEY_SAMPLE_RATE);
            ch = f.getInteger(MediaFormat.KEY_CHANNEL_COUNT);
            codec = MediaCodec.createDecoderByType(f.getString(MediaFormat.KEY_MIME));
            codec.configure(f, null, null, 0);
            codec.start();
        }

        double positionSec() { return posUs / 1e6; }

        void seekSec(double s) {
            ex.seekTo((long) (s * 1e6), MediaExtractor.SEEK_TO_PREVIOUS_SYNC);
            codec.flush();
            inEos = outEos = false;
            rpos = -1;
            posUs = (long) (s * 1e6);
        }

        // Un morceau decode (float mono 48 kHz) ; tableau vide = rien pour l'instant ; null = fin du fichier
        float[] read() {
            for (int tries = 0; tries < 40; tries++) {
                if (!inEos) {
                    int ii = codec.dequeueInputBuffer(2000);
                    if (ii >= 0) {
                        ByteBuffer ib = codec.getInputBuffer(ii);
                        int n = ib != null ? ex.readSampleData(ib, 0) : -1;
                        if (n < 0) { codec.queueInputBuffer(ii, 0, 0, 0, MediaCodec.BUFFER_FLAG_END_OF_STREAM); inEos = true; }
                        else { codec.queueInputBuffer(ii, 0, n, ex.getSampleTime(), 0); ex.advance(); }
                    }
                }
                int oi = codec.dequeueOutputBuffer(info, 2000);
                if (oi == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                    MediaFormat of = codec.getOutputFormat();
                    if (of.containsKey(MediaFormat.KEY_SAMPLE_RATE)) srcRate = of.getInteger(MediaFormat.KEY_SAMPLE_RATE);
                    if (of.containsKey(MediaFormat.KEY_CHANNEL_COUNT)) ch = of.getInteger(MediaFormat.KEY_CHANNEL_COUNT);
                    if (of.containsKey(MediaFormat.KEY_PCM_ENCODING)) enc = of.getInteger(MediaFormat.KEY_PCM_ENCODING);
                    continue;
                }
                if (oi < 0) { if (outEos) return null; continue; }
                ByteBuffer ob = codec.getOutputBuffer(oi);
                float[] mono = new float[0];
                if (ob != null && info.size > 0 && ch > 0) {
                    ob.position(info.offset);
                    ob.limit(info.offset + info.size);
                    ByteBuffer b = ob.slice().order(ByteOrder.nativeOrder());
                    boolean isFloat = enc == AudioFormat.ENCODING_PCM_FLOAT;
                    int bytesPer = isFloat ? 4 : 2;
                    int frames = info.size / (bytesPer * ch);
                    mono = new float[frames];
                    for (int i = 0; i < frames; i++) {
                        float s = 0;
                        for (int c = 0; c < ch; c++) {
                            int at = (i * ch + c) * bytesPer;
                            s += isFloat ? b.getFloat(at) : b.getShort(at) / 32768f;
                        }
                        mono[i] = s / ch;
                    }
                }
                posUs = info.presentationTimeUs;
                boolean eos = (info.flags & MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0;
                codec.releaseOutputBuffer(oi, false);
                if (eos) outEos = true;
                float[] out = resample(mono);
                if (out.length == 0 && outEos) return null;
                return out;
            }
            return outEos ? null : new float[0];
        }

        // srcRate -> 48 kHz, interpolation lineaire, continue d'un morceau a l'autre
        private float[] resample(float[] in) {
            if (in.length == 0) return in;
            if (srcRate == RATE) { last = in[in.length - 1]; return in; }
            double step = srcRate / (double) RATE;
            float[] out = new float[(int) ((in.length + 1) / step) + 2];
            int k = 0;
            double p = rpos;
            while (p < in.length - 1 && k < out.length) {
                int i = (int) Math.floor(p);
                double t = p - i;
                float a = i < 0 ? last : in[i];
                float b = in[i + 1];
                out[k++] = (float) (a + (b - a) * t);
                p += step;
            }
            rpos = p - in.length;
            last = in[in.length - 1];
            return java.util.Arrays.copyOf(out, k);
        }

        void close() {
            try { codec.stop(); } catch (Exception e) { /* deja arrete */ }
            try { codec.release(); } catch (Exception e) { /* deja libere */ }
            try { ex.release(); } catch (Exception e) { /* deja libere */ }
        }
    }
}
