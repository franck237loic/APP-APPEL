#import "LiveHost.h"
#import "LHGuestCall.h"
#import "LHFace3D.h"
#import <WebKit/WebKit.h>
#import <UniformTypeIdentifiers/UniformTypeIdentifiers.h>
#import <CoreImage/CoreImage.h>
#import <Metal/Metal.h>
#import <Vision/Vision.h>
#import <mach/mach_time.h>
#import <os/lock.h>
#import <Accelerate/Accelerate.h>

static const int32_t kFPS = 30;
// Sortie 480p portrait (le serveur sort de toute facon en 480x854) : moins de debit, moins de batterie
static const int kOutW = 480;
static const int kOutH = 854;
static const int kOutBitrate = 900000;
static void *kLHPossibleCtx = &kLHPossibleCtx;

#pragma mark - FaceBetter (beaute pro : lissage, maquillage, visage, filtres, stickers)

// Pod 'Facebetter' (2.2.1). Sans le pod, le code compile et le bouton 💄 ne fait rien.
#if __has_include(<Facebetter/FBBeautyEffectEngine.h>)
#import <Facebetter/FBBeautyEffectEngine.h>
#import <Facebetter/FBImageFrame.h>
#import <Facebetter/FBBeautyParams.h>
#import <Facebetter/FBTypeDefines.h>
#import <QuartzCore/QuartzCore.h>
#define LH_FACEBETTER 1
#endif

// Image camera (NV12, portrait) -> BGRA -> FaceBetter -> copie BGRA gardee par l'appelant.
// Tout se passe sur videoQueue. Fichiers .fbd : www/facebetter/{filters,stickers}/<id>.fbd (dans l'app).
@interface LHFaceBetter : NSObject
@property (nonatomic, copy) void (^logger)(NSString *msg, BOOL error);
- (void)setParams:(NSDictionary *)p;
- (CVPixelBufferRef)newProcessed:(CVPixelBufferRef)pb CF_RETURNS_RETAINED;   // NULL : image camera telle quelle
- (void)stop;
@end

#ifdef LH_FACEBETTER
// Noms envoyes par la page (memes que l'Android) -> valeur de l'enum FaceBetter (meme ordre)
static NSInteger LHFBIndex(NSArray<NSString *> *names, id v) {
    if (![v isKindOfClass:NSString.class]) return -1;
    NSUInteger i = [names indexOfObject:v];
    return i == NSNotFound ? -1 : (NSInteger)i;
}
static float LHFBf(NSDictionary *p, NSString *k) {
    id v = [p isKindOfClass:NSDictionary.class] ? p[k] : nil;
    return [v respondsToSelector:@selector(floatValue)] ? MAX(-1.f, MIN(1.f, [v floatValue])) : 0.f;
}

@implementation LHFaceBetter {
    FBBeautyEffectEngine *_engine;
    NSDictionary *_wanted, *_last;
    NSString *_filter, *_sticker;
    BOOL _res3d;
    volatile BOOL _licensed, _licenseFailed;   // image FaceBetter utilisee seulement une fois la licence validee
    CFTimeInterval _retryAt;
    CIContext *_ci;
    CVPixelBufferPoolRef _pool;
    size_t _pw, _ph;
}

- (void)dealloc { [self stop]; }

- (void)setParams:(NSDictionary *)p { _wanted = p; }

- (void)say:(NSString *)m error:(BOOL)e { if (self.logger) self.logger(m, e); }

- (BOOL)ensure:(NSDictionary *)p {
    if (_engine) return YES;
    FBEngineConfig *c = [[FBEngineConfig alloc] init];
    c.appId = [p[@"appId"] isKindOfClass:NSString.class] ? p[@"appId"] : @"";
    c.appKey = [p[@"appKey"] isKindOfClass:NSString.class] ? p[@"appKey"] : @"";
    _engine = [FBBeautyEffectEngine createEngineWithConfig:c];
    if (!_engine) { [self say:@"FaceBetter : demarrage impossible" error:YES]; return NO; }
    FBEngineCallbacks *cb = [[FBEngineCallbacks alloc] init];
    __weak LHFaceBetter *ws = self;
    cb.onEngineEvent = ^(FBEngineEventCode code, NSString *msg) {
        LHFaceBetter *me = ws;
        if (!me) return;
        if (code == FBEngineEventCodeLicenseValidationFailed || code == FBEngineEventCodeInitializationFailed) {
            me->_licensed = NO;
            me->_licenseFailed = YES;
            [me say:[NSString stringWithFormat:@"FaceBetter : licence non validee (%@), nouvel essai dans 10 s", msg ?: @""] error:YES];
        } else if (code == FBEngineEventCodeLicenseValidationSuccess) {
            me->_licensed = YES;
            [me say:@"FaceBetter : licence OK" error:NO];
        }
    };
    [_engine setCallbacks:cb];
    _filter = @"";
    _sticker = @"";
    _res3d = NO;
    [self say:@"FaceBetter : moteur cree" error:NO];
    return YES;
}

- (void)dropEngine {
    _licensed = _licenseFailed = NO;
    if (_engine) { _engine = nil; [self say:@"FaceBetter : arrete" error:NO]; }
}

- (void)stop {
    [self dropEngine];
    _wanted = _last = nil;
    _retryAt = 0;
    if (_pool) { CVPixelBufferPoolRelease(_pool); _pool = NULL; }
}

- (NSString *)fbd:(NSString *)dir name:(NSString *)name {
    NSString *p = [NSString stringWithFormat:@"%@/www/facebetter/%@%@.fbd", NSBundle.mainBundle.resourcePath, dir, name];
    if (![NSFileManager.defaultManager fileExistsAtPath:p]) { [self say:[@"FaceBetter : fichier introuvable " stringByAppendingString:p.lastPathComponent] error:YES]; return nil; }
    return p;
}

// Etat complet envoye par la page : ce qui manque est remis a zero
- (void)apply:(NSDictionary *)p {
    FBBeautyEffectEngine *e = _engine;
    NSInteger i;
    [e setSmoothing:LHFBf(p, @"smooth")];
    if ((i = LHFBIndex(@[@"NATURAL", @"TEXTURE", @"SMOOTH"], p[@"smoothStyle"])) >= 0) [e setSmoothingStyle:(FBSmoothingStyle)i];
    [e setWhitening:LHFBf(p, @"white")];
    if ((i = LHFBIndex(@[@"COLD_WHITE", @"PINK_WHITE", @"WARM_WHITE", @"WHEAT", @"TAN"], p[@"whiteStyle"])) >= 0) [e setWhiteningStyle:(FBWhiteningStyle)i];
    [e setRosiness:LHFBf(p, @"rosy")];
    [e setClarity:LHFBf(p, @"sharpen")];
    [e setBlemish:LHFBf(p, @"blemish")];
    [e setTeethWhiten:LHFBf(p, @"teeth")];

    NSArray *shapes = @[@"FACE_THIN", @"FACE_V_SHAPE", @"FACE_NARROW", @"FACE_SHORT", @"CHEEKBONE", @"JAWBONE", @"CHIN",
                        @"NOSE_SLIM", @"EYE_SIZE", @"EYE_DISTANCE", @"FACE_SMALL", @"FOREHEAD", @"NOSE_LONG", @"PHILTRUM",
                        @"MOUTH_SIZE", @"MOUTH_POSITION", @"MOUTH_SMILE", @"LIP_THICKNESS", @"EYE_ROUND", @"EYE_POSITION",
                        @"EYE_ANGLE", @"EYE_CORNER_OPEN", @"LOWER_EYELID", @"BROW_POSITION", @"BROW_DISTANCE", @"BROW_THICKNESS"];
    NSDictionary *rs = [p[@"reshape"] isKindOfClass:NSDictionary.class] ? p[@"reshape"] : @{};
    for (NSUInteger k = 0; k < shapes.count; k++) [e setReshape:(FBReshape)k intensity:LHFBf(rs, shapes[k])];

    NSDictionary *m = [p[@"makeup"] isKindOfClass:NSDictionary.class] ? p[@"makeup"] : @{};
    [e setLipstick:LHFBf(m, @"lipstick")];
    if ((i = LHFBIndex(@[@"ROUGE", @"RETRO_RED", @"PEACH", @"CORAL_ORANGE", @"GENTLE_PINK", @"VITALITY_ORANGE"], m[@"lipstickColor"])) >= 0) [e setLipstickColor:(FBLipstickColor)i];
    [e setBlush:LHFBf(m, @"blush")];
    if ((i = LHFBIndex(@[@"SUN_KISSED", @"IGARI", @"SOFT", @"APPLE", @"CLASSIC", @"DOLL", @"ROSE"], m[@"blushStyle"])) >= 0) [e setBlushStyle:(FBBlushStyle)i];
    if ((i = LHFBIndex(@[@"CORAL_PINK", @"DUSTY_ROSE", @"VIVID_RED", @"BERRY", @"SUNSET_ORANGE"], m[@"blushColor"])) >= 0) [e setBlushColor:(FBBlushColor)i];
    [e setContour:LHFBf(m, @"contour")];
    if ((i = LHFBIndex(@[@"NATURAL", @"SCULPT", @"GLOW", @"SLIM", @"NOSE", @"GLAM"], m[@"contourStyle"])) >= 0) [e setContourStyle:(FBContourStyle)i];
    [e setEyeShadow:LHFBf(m, @"eyeShadow")];
    if ((i = LHFBIndex(@[@"SOFT", @"CREASE", @"SMOKY", @"HALO", @"GLOW", @"DRAMA", @"WARM"], m[@"eyeShadowStyle"])) >= 0) [e setEyeShadowStyle:(FBEyeShadowStyle)i];
    if ((i = LHFBIndex(@[@"PLUM", @"BROWN", @"GOLD", @"PINK"], m[@"eyeShadowColor"])) >= 0) [e setEyeShadowColor:(FBEyeShadowColor)i];
    [e setEyeLiner:LHFBf(m, @"eyeLiner")];
    if ((i = LHFBIndex(@[@"CLASSIC", @"FLICK", @"CAT_EYE", @"NATURAL", @"BOLD", @"SOFT"], m[@"eyeLinerStyle"])) >= 0) [e setEyeLinerStyle:(FBEyeLinerStyle)i];
    [e setEyelash:LHFBf(m, @"eyelash")];
    if ((i = LHFBIndex(@[@"CLASSIC", @"MANGA", @"WINGED", @"WISPY", @"CLUSTERED", @"DOLL"], m[@"eyelashStyle"])) >= 0) [e setEyelashStyle:(FBEyelashStyle)i];
    [e setEyebrow:LHFBf(m, @"eyebrow")];
    if ((i = LHFBIndex(@[@"NATURAL", @"SOFT", @"FEATHERED", @"MIST", @"ARCHED", @"POWDER", @"WILD", @"FULL", @"STRAIGHT"], m[@"eyebrowStyle"])) >= 0) [e setEyebrowStyle:(FBEyebrowStyle)i];
    [e setPupil:LHFBf(m, @"pupil")];
    if ((i = LHFBIndex(@[@"HAZEL", @"ICE", @"MOCHA", @"OLIVE", @"GLOSS", @"MOSS", @"SAND", @"GLOW", @"SLATE"], m[@"pupilColor"])) >= 0) [e setPupilColor:(FBPupilColor)i];

    NSString *fl = [p[@"filter"] isKindOfClass:NSString.class] ? p[@"filter"] : @"";
    if (![fl isEqualToString:_filter]) {
        _filter = fl;
        NSString *path = fl.length ? [self fbd:@"filters/" name:fl] : nil;
        if (path) [e setFilter:path]; else [e clearFilter];
    }
    if (fl.length) {
        id fi = p[@"filterIntensity"];
        [e setFilterIntensity:[fi respondsToSelector:@selector(floatValue)] ? MAX(0.f, MIN(1.f, [fi floatValue])) : 0.8f];
    }

    NSString *st = [p[@"sticker"] isKindOfClass:NSString.class] ? p[@"sticker"] : @"";
    if (![st isEqualToString:_sticker]) {
        _sticker = st;
        [e clearSticker];
        [e clear3DSticker];
        NSString *path = st.length ? [self fbd:@"stickers/" name:st] : nil;
        if (path && [st hasPrefix:@"3d_"]) {
            if (!_res3d) {
                NSString *pack = [self fbd:@"" name:@"resource_3d"];
                if (pack) { [e addResourcePack:pack]; _res3d = YES; }
            }
            [e set3DSticker:path];
        } else if (path) {
            [e setSticker:path];
        }
    }
}

- (CVPixelBufferRef)newBGRA:(size_t)w h:(size_t)h {
    if (!_pool || _pw != w || _ph != h) {
        if (_pool) { CVPixelBufferPoolRelease(_pool); _pool = NULL; }
        NSDictionary *attrs = @{ (id)kCVPixelBufferPixelFormatTypeKey: @(kCVPixelFormatType_32BGRA),
                                 (id)kCVPixelBufferWidthKey: @(w), (id)kCVPixelBufferHeightKey: @(h),
                                 (id)kCVPixelBufferIOSurfacePropertiesKey: @{},
                                 (id)kCVPixelBufferMetalCompatibilityKey: @YES };
        if (CVPixelBufferPoolCreate(kCFAllocatorDefault, NULL, (__bridge CFDictionaryRef)attrs, &_pool) != kCVReturnSuccess) { _pool = NULL; return NULL; }
        _pw = w;
        _ph = h;
    }
    CVPixelBufferRef out = NULL;
    if (CVPixelBufferPoolCreatePixelBuffer(kCFAllocatorDefault, _pool, &out) != kCVReturnSuccess) return NULL;
    return out;
}

- (CVPixelBufferRef)newProcessed:(CVPixelBufferRef)pb {
    if (_licenseFailed && _engine) {           // licence pas validee (reseau...) : moteur recree plus tard
        [self dropEngine];
        _retryAt = CACurrentMediaTime() + 10;
    }
    if (!_engine && !_wanted && _last && _retryAt > 0 && CACurrentMediaTime() >= _retryAt) {
        _retryAt = 0;
        _wanted = _last;
    }
    NSDictionary *p = _wanted;
    if (p) {
        _wanted = nil;
        _last = p;
        if (![self ensure:p]) return NULL;
        [self apply:p];
    }
    if (!_engine || !pb) return NULL;
    if (!_ci) {
        id<MTLDevice> dev = MTLCreateSystemDefaultDevice();
        NSDictionary *o = @{ kCIContextCacheIntermediates: @NO };
        _ci = dev ? [CIContext contextWithMTLDevice:dev options:o] : [CIContext contextWithOptions:o];
    }
    size_t w = CVPixelBufferGetWidth(pb), h = CVPixelBufferGetHeight(pb);
    CVPixelBufferRef in = [self newBGRA:w h:h];
    if (!in) return NULL;
    CVPixelBufferRef res = NULL;
    @autoreleasepool {
        [_ci render:[CIImage imageWithCVPixelBuffer:pb] toCVPixelBuffer:in];
        FBImageFrame *f = [FBImageFrame createWithCVPixelBuffer:in];
        if (f) {
            f.type = FBFrameTypeVideo;
            FBImageFrame *out = [_engine processImage:f];
            CVPixelBufferRef o = out.cvPixelBuffer;
            if (o && _licensed) {               // sans licence le moteur rend une image noire
                if (o == in) res = CVPixelBufferRetain(in);
                else if ((res = [self newBGRA:w h:h])) [_ci render:[CIImage imageWithCVPixelBuffer:o] toCVPixelBuffer:res];
            }
        }
    }
    CVPixelBufferRelease(in);
    return res;
}
@end
#else
@implementation LHFaceBetter
- (void)setParams:(NSDictionary *)p { if (self.logger) self.logger(@"FaceBetter : pod Facebetter absent (pod install)", YES); }
- (CVPixelBufferRef)newProcessed:(CVPixelBufferRef)pb { return NULL; }
- (void)stop { }
@end
#endif

#pragma mark - DeepAR (accessoires, masques : ✨)

// Pod 'DeepAR' (5.6.9). Sans le pod, le code compile et les effets DeepAR ne font rien.
#if __has_include(<DeepAR/DeepAR.h>)
#import <DeepAR/DeepAR.h>
#define LH_DEEPAR 1
#endif

// Image camera -> BGRA -> DeepAR -> image BGRA retenue (+1).
// Comme les exemples officiels DeepAR iOS (Agora, Amazon IVS) : vue AR cachee (createARViewWithFrame, sous l'app)
// + images envoyees par enqueueCameraFrame + startCapture -> frameAvailable. Le mode "offscreen" pur
// (initializeOffscreen + processFrame) rendait une image vide sur iPhone/iPad (camera jamais lue).
// L'image rendue arrive un peu apres (fil DeepAR) : on rend la derniere recue (une image de retard).
// Appels sur videoQueue. Effets : www/deepar/<nom>.deepar (dans l'app, comme sur Android).
// La licence DeepAR iOS est liee au bundle id (cle differente de la cle Android).
@interface LHDeepARFx : NSObject
@property (nonatomic, copy) void (^logger)(NSString *msg, BOOL error);
- (instancetype)initWithQueue:(dispatch_queue_t)q;
- (void)setKey:(NSString *)key effect:(NSString *)effect;
- (void)touchX:(CGFloat)x y:(CGFloat)y type:(NSString *)type;
- (CVPixelBufferRef)newProcessed:(CVPixelBufferRef)pb CF_RETURNS_RETAINED;   // NULL : image camera telle quelle
- (void)stop;
@end

#ifdef LH_DEEPAR
@interface LHDeepARFx () <DeepARDelegate>
@end

@implementation LHDeepARFx {
    dispatch_queue_t _q;
    DeepAR *_ar;
    UIView *_view;             // vue AR cachee (fil principal seulement)
    CMVideoFormatDescriptionRef _fmt;
    size_t _fw, _fh;
    NSString *_key, *_effect, *_shown;
    size_t _w, _h, _pw, _ph;
    BOOL _ready;          // videoQueue : moteur initialise et capture lancee
    volatile BOOL _gotFrame;   // DeepAR a rendu au moins une image (sinon licence refusee : on garde la camera)
    os_unfair_lock _lk;        // protege _latest (ecrit par le fil DeepAR)
    CVPixelBufferRef _latest;  // derniere image rendue par DeepAR (retenue)
    CFTimeInterval _latestAt;
    NSUInteger _fed;
    BOOL _saidNone;
    CVPixelBufferRef _held;    // image d'entree gardee une image de plus (DeepAR peut la lire apres processFrame)
    CVPixelBufferPoolRef _opool;   // fil DeepAR : copies des images rendues (on rend tout de suite celles de DeepAR)
    size_t _ow, _oh;
    NSUInteger _outCount;
    CFTimeInterval _outStart;
    BOOL _saidFps, _saidFmt;
    BOOL _failed;
    CIContext *_ci;
    CVPixelBufferPoolRef _pool;
}

- (instancetype)initWithQueue:(dispatch_queue_t)q {
    if ((self = [super init])) { _q = q; _lk = OS_UNFAIR_LOCK_INIT; }
    return self;
}

- (void)say:(NSString *)m error:(BOOL)e { if (self.logger) self.logger(m, e); }

- (void)setKey:(NSString *)key effect:(NSString *)effect {
    if (key.length && ![key isEqualToString:_key ?: @""]) { _key = [key copy]; _failed = NO; if (_ar) [self teardown]; }
    _effect = effect.length ? [effect copy] : nil;
    [self applyEffect];
}

- (void)applyEffect {
    if (!_ar || !_ready || !_effect || [_effect isEqualToString:_shown ?: @""]) return;
    NSString *path = [NSBundle.mainBundle.resourcePath stringByAppendingPathComponent:
                      [NSString stringWithFormat:@"www/deepar/%@.deepar", _effect]];
    if (![NSFileManager.defaultManager fileExistsAtPath:path]) {
        [self say:[NSString stringWithFormat:@"DeepAR : effet introuvable (%@)", path] error:YES];
        _shown = _effect;
        return;
    }
    [_ar switchEffectWithSlot:@"effect" path:path];
    _shown = _effect;
    [self say:[NSString stringWithFormat:@"DeepAR : effet %@", _effect] error:NO];
}

- (void)touchX:(CGFloat)x y:(CGFloat)y type:(NSString *)type {
    if (!_ar || !_ready) return;
    TouchInfo t;
    t.x = x * (CGFloat)_w;
    t.y = y * (CGFloat)_h;
    t.type = [type isEqualToString:@"start"] ? START : [type isEqualToString:@"move"] ? MOVE : END;
    [_ar touchOccurred:t];
}

// videoQueue
- (void)create:(size_t)w h:(size_t)h {
    if (!_key.length) {
        [self say:@"DeepAR : cle de licence iOS vide (lv_DEEPAR_KEY_IOS dans mylive.js)" error:YES];
        _failed = YES;
        return;
    }
    _w = w;
    _h = h;
    _ready = NO;
    _gotFrame = NO;
    _shown = nil;
    DeepAR *ar = [[DeepAR alloc] init];
    [ar setLicenseKey:_key];
    ar.delegate = self;
    _ar = ar;
    __weak LHDeepARFx *ws = self;
    dispatch_async(dispatch_get_main_queue(), ^{
        LHDeepARFx *s = ws;
        CGFloat sc = UIScreen.mainScreen.scale > 0 ? UIScreen.mainScreen.scale : 1;
        UIView *v = [ar createARViewWithFrame:CGRectMake(0, 0, (CGFloat)w / sc, (CGFloat)h / sc)];
        v.userInteractionEnabled = NO;
        UIWindow *win = nil;
        for (UIScene *sc2 in UIApplication.sharedApplication.connectedScenes) {
            if (![sc2 isKindOfClass:UIWindowScene.class]) continue;
            for (UIWindow *x in ((UIWindowScene *)sc2).windows) if (x.isKeyWindow) win = x;
            if (!win) win = ((UIWindowScene *)sc2).windows.firstObject;
        }
        if (win) [win insertSubview:v atIndex:0];   // sous l'app : invisible, mais rendue
        if (s) s->_view = v; else [v removeFromSuperview];
    });
    [self say:[NSString stringWithFormat:@"DeepAR : demarrage %zux%zu (SDK %@)", w, h, [DeepAR sdkVersion]] error:NO];
}

- (void)teardown {
    DeepAR *ar = _ar;
    _ar = nil;
    _ready = NO;
    _gotFrame = NO;
    _shown = nil;
    if (!ar) return;
    ar.delegate = nil;
    [self dropLatest];
    __weak LHDeepARFx *ws = self;
    dispatch_async(dispatch_get_main_queue(), ^{
        LHDeepARFx *s = ws;
        if (s && s->_view) { [s->_view removeFromSuperview]; s->_view = nil; }
        [ar shutdown];
    });
}

- (void)stop {
    [self teardown];
    _effect = nil;
    if (_pool) { CVPixelBufferPoolRelease(_pool); _pool = NULL; }
    _ci = nil;
}

- (void)dropLatest {
    os_unfair_lock_lock(&_lk);
    if (_latest) CVPixelBufferRelease(_latest);
    _latest = NULL;
    os_unfair_lock_unlock(&_lk);
    _fed = 0;
    _saidNone = NO;
    _outCount = 0;
    _saidFps = NO;
    if (_held) { CVPixelBufferRelease(_held); _held = NULL; }
}

- (void)dealloc { if (_fmt) CFRelease(_fmt); if (_pool) CVPixelBufferPoolRelease(_pool); if (_latest) CVPixelBufferRelease(_latest); if (_held) CVPixelBufferRelease(_held); if (_opool) CVPixelBufferPoolRelease(_opool); }

// --- DeepARDelegate (fil quelconque) -> videoQueue
- (void)didInitialize {
    __weak LHDeepARFx *ws = self;
    dispatch_async(_q, ^{
        LHDeepARFx *s = ws;
        if (!s || !s->_ar) return;
        [s->_ar startCaptureWithOutputWidthAndFormat:(NSInteger)s->_w outputHeight:(NSInteger)s->_h
                                            subframe:CGRectMake(0, 0, 1, 1) outputImageFormat:BGRA];
        s->_ready = YES;
        [s say:@"DeepAR : pret" error:NO];
        [s applyEffect];
    });
}

// Fil DeepAR. L'image rendue est COPIEE puis rendue a DeepAR tout de suite : si on la garde
// (apercu, encodeur, PiP la retiennent), DeepAR n'a plus de tampon libre et l'image se fige.
- (void)frameAvailable:(CMSampleBufferRef)sampleBuffer {
    CVPixelBufferRef px = sampleBuffer ? CMSampleBufferGetImageBuffer(sampleBuffer) : NULL;
    if (!px) return;
    OSType fmt = CVPixelBufferGetPixelFormatType(px);
    if (fmt != kCVPixelFormatType_32BGRA) {
        if (!_saidFmt) { _saidFmt = YES; [self say:[NSString stringWithFormat:@"DeepAR : format de sortie inattendu %u", (unsigned)fmt] error:YES]; }
        return;
    }
    size_t w = CVPixelBufferGetWidth(px), h = CVPixelBufferGetHeight(px);
    if (!_opool || _ow != w || _oh != h) {
        if (_opool) { CVPixelBufferPoolRelease(_opool); _opool = NULL; }
        NSDictionary *attrs = @{ (id)kCVPixelBufferPixelFormatTypeKey: @(kCVPixelFormatType_32BGRA),
                                 (id)kCVPixelBufferWidthKey: @(w), (id)kCVPixelBufferHeightKey: @(h),
                                 (id)kCVPixelBufferIOSurfacePropertiesKey: @{},
                                 (id)kCVPixelBufferMetalCompatibilityKey: @YES };
        if (CVPixelBufferPoolCreate(kCFAllocatorDefault, NULL, (__bridge CFDictionaryRef)attrs, &_opool) != kCVReturnSuccess) { _opool = NULL; return; }
        _ow = w;
        _oh = h;
    }
    CVPixelBufferRef copy = NULL;
    if (CVPixelBufferPoolCreatePixelBuffer(kCFAllocatorDefault, _opool, &copy) != kCVReturnSuccess || !copy) return;
    CVPixelBufferLockBaseAddress(px, kCVPixelBufferLock_ReadOnly);
    CVPixelBufferLockBaseAddress(copy, 0);
    const uint8_t *src = CVPixelBufferGetBaseAddress(px);
    uint8_t *dst = CVPixelBufferGetBaseAddress(copy);
    size_t sb = CVPixelBufferGetBytesPerRow(px), db = CVPixelBufferGetBytesPerRow(copy), n = MIN(sb, db);
    // DeepAR iOS rend en fait rouge et bleu inverses (peau bleue) : on les echange en copiant
    if (src && dst) {
        vImage_Buffer vs = { (void *)src, h, w, sb }, vd = { dst, h, w, db };
        const uint8_t map[4] = { 2, 1, 0, 3 };
        if (vImagePermuteChannels_ARGB8888(&vs, &vd, map, kvImageNoFlags) != kvImageNoError)
            for (size_t y = 0; y < h; y++) memcpy(dst + y * db, src + y * sb, n);
    }
    BOOL first = !_gotFrame, probe = first || _outCount == 90;
    uint8_t c0 = 0, c1 = 0, c2 = 0, c3 = 0;
    if (probe && src) { const uint8_t *c = src + (h / 2) * sb + (w / 2) * 4; c0 = c[0]; c1 = c[1]; c2 = c[2]; c3 = c[3]; }
    CVPixelBufferUnlockBaseAddress(copy, 0);
    CVPixelBufferUnlockBaseAddress(px, kCVPixelBufferLock_ReadOnly);

    CFTimeInterval now = CACurrentMediaTime();
    if (first) {
        _gotFrame = YES;
        _outStart = now;
        [self say:[NSString stringWithFormat:@"DeepAR : 1re image rendue %zux%zu, pixel centre BGRA=%u,%u,%u,%u", w, h, c0, c1, c2, c3] error:NO];
    }
    if (!first && _outCount == 90)
        [self say:[NSString stringWithFormat:@"DeepAR : pixel centre apres 3 s BGRA=%u,%u,%u,%u (0,0,0,0 = camera non lue)", c0, c1, c2, c3] error:NO];
    _outCount++;
    if (!_saidFps && now - _outStart >= 5) {
        _saidFps = YES;
        [self say:[NSString stringWithFormat:@"DeepAR : %.1f images rendues/s (5 premieres secondes)", _outCount / (now - _outStart)] error:NO];
    }
    os_unfair_lock_lock(&_lk);
    CVPixelBufferRef old = _latest;
    _latest = copy;
    _latestAt = now;
    os_unfair_lock_unlock(&_lk);
    if (old) CVPixelBufferRelease(old);
}

- (void)onErrorWithCode:(ARErrorType)code error:(NSString *)error {
    BOOL serious = code == DEEPAR_ERROR_TYPE_ERROR;
    if (serious || [error.lowercaseString containsString:@"license"]) [self say:[NSString stringWithFormat:@"DeepAR : %@", error] error:YES];
}

- (CVPixelBufferRef)newBGRA:(size_t)w h:(size_t)h {
    if (!_pool || _pw != w || _ph != h) {
        if (_pool) { CVPixelBufferPoolRelease(_pool); _pool = NULL; }
        NSDictionary *attrs = @{ (id)kCVPixelBufferPixelFormatTypeKey: @(kCVPixelFormatType_32BGRA),
                                 (id)kCVPixelBufferWidthKey: @(w), (id)kCVPixelBufferHeightKey: @(h),
                                 (id)kCVPixelBufferIOSurfacePropertiesKey: @{},
                                 (id)kCVPixelBufferOpenGLESCompatibilityKey: @YES,
                                 (id)kCVPixelBufferMetalCompatibilityKey: @YES };
        if (CVPixelBufferPoolCreate(kCFAllocatorDefault, NULL, (__bridge CFDictionaryRef)attrs, &_pool) != kCVReturnSuccess) { _pool = NULL; return NULL; }
        _pw = w;
        _ph = h;
    }
    CVPixelBufferRef out = NULL;
    if (CVPixelBufferPoolCreatePixelBuffer(kCFAllocatorDefault, _pool, &out) != kCVReturnSuccess) return NULL;
    return out;
}

// Image -> CMSampleBuffer -> enqueueCameraFrame (chemin utilise par le CameraController de DeepAR)
- (void)enqueue:(CVPixelBufferRef)px {
    size_t w = CVPixelBufferGetWidth(px), h = CVPixelBufferGetHeight(px);
    if (!_fmt || _fw != w || _fh != h) {
        if (_fmt) { CFRelease(_fmt); _fmt = NULL; }
        if (CMVideoFormatDescriptionCreateForImageBuffer(kCFAllocatorDefault, px, &_fmt) != noErr) { _fmt = NULL; return; }
        _fw = w;
        _fh = h;
    }
    CMSampleTimingInfo t = { kCMTimeInvalid, CMTimeMakeWithSeconds(CACurrentMediaTime(), 1000000000), kCMTimeInvalid };
    CMSampleBufferRef sb = NULL;
    if (CMSampleBufferCreateReadyWithImageBuffer(kCFAllocatorDefault, px, _fmt, &t, &sb) != noErr || !sb) return;
    [_ar enqueueCameraFrame:sb mirror:NO];
    CFRelease(sb);
}

- (CVPixelBufferRef)newProcessed:(CVPixelBufferRef)pb {
    if (!pb || !_effect || _failed) return NULL;
    size_t w = CVPixelBufferGetWidth(pb), h = CVPixelBufferGetHeight(pb);
    if (_ar && (w != _w || h != _h)) [self teardown];       // autre camera / autre taille : moteur recree
    if (!_ar) { [self create:w h:h]; return NULL; }
    if (!_ready) return NULL;
    if (!_ci) {
        id<MTLDevice> dev = MTLCreateSystemDefaultDevice();
        NSDictionary *o = @{ kCIContextCacheIntermediates: @NO };
        _ci = dev ? [CIContext contextWithMTLDevice:dev options:o] : [CIContext contextWithOptions:o];
    }
    // Toujours copiee dans notre tampon BGRA compatible OpenGL ES (DeepAR lit l'image en OpenGL ;
    // l'image camera est en NV12 et celle de FaceBetter n'est pas compatible OpenGL ES)
    CVPixelBufferRef conv = [self newBGRA:w h:h];
    if (!conv) return NULL;
    @autoreleasepool { [_ci render:[CIImage imageWithCVPixelBuffer:pb] toCVPixelBuffer:conv]; }
    [self enqueue:conv];
    _fed++;
    CVPixelBufferRef out = NULL;
    os_unfair_lock_lock(&_lk);
    if (_latest && CACurrentMediaTime() - _latestAt < 0.5) out = CVPixelBufferRetain(_latest);
    os_unfair_lock_unlock(&_lk);
    if (!_gotFrame && _fed == 90 && !_saidNone) {
        _saidNone = YES;
        [self say:@"DeepAR : aucune image rendue apres 90 images (licence iOS ? bundle id ?)" error:YES];
    }
    if (_held) CVPixelBufferRelease(_held);
    _held = conv;
    return out;
}
@end
#else
@implementation LHDeepARFx
- (instancetype)initWithQueue:(dispatch_queue_t)q { return [super init]; }
- (void)setKey:(NSString *)key effect:(NSString *)effect { if (effect.length && self.logger) self.logger(@"DeepAR : pod DeepAR absent (pod install)", YES); }
- (void)touchX:(CGFloat)x y:(CGFloat)y type:(NSString *)type { }
- (CVPixelBufferRef)newProcessed:(CVPixelBufferRef)pb { return NULL; }
- (void)stop { }
@end
#endif

#pragma mark - Invités (1.6.0) : disposition des cases, en 480x854 comme la version Android (mylive.js)

static const CGFloat kLayouts[6][6][4] = {
    { {0, 0, 480, 854} },
    { {48, 128, 190, 332}, {242, 128, 190, 332} },
    { {48, 128, 257, 332}, {309, 128, 123, 164}, {309, 296, 123, 164} },
    { {48, 128, 299, 332}, {351, 128, 81, 108}, {351, 240, 81, 108}, {351, 352, 81, 108} },
    { {48, 128, 255, 220}, {307, 128, 125, 108}, {307, 240, 125, 108}, {48, 352, 190, 108}, {242, 352, 190, 108} },
    { {48, 128, 255, 220}, {307, 128, 125, 108}, {307, 240, 125, 108}, {48, 352, 125, 108}, {177, 352, 126, 108}, {307, 352, 125, 108} }
};

// 2.3.0 : [x, y, largeur, hauteur] (px de sortie) venant de la page -> CGRect dans l'image, sinon NO
static BOOL LHRectFrom(id v, CGRect *out) {
    if (![v isKindOfClass:NSArray.class]) return NO;
    NSArray *a = v;
    if (a.count < 4) return NO;
    for (NSUInteger i = 0; i < 4; i++) if (![a[i] isKindOfClass:NSNumber.class]) return NO;
    CGRect r = CGRectIntersection(CGRectMake([a[0] doubleValue], [a[1] doubleValue], [a[2] doubleValue], [a[3] doubleValue]),
                                  CGRectMake(0, 0, kOutW, kOutH));
    if (CGRectIsNull(r) || r.size.width < 2 || r.size.height < 2) return NO;
    *out = r;
    return YES;
}

// File audio (float mono 48 kHz) protégée par un verrou : micro -> paquets de 10 ms, invités -> haut-parleur
typedef struct {
    float *buf;
    int cap, r, w, n;
    os_unfair_lock lock;
} LHRing;

static void LHRingInit(LHRing *q, int cap) {
    q->buf = calloc(cap, sizeof(float));
    q->cap = cap; q->r = q->w = q->n = 0;
    q->lock = OS_UNFAIR_LOCK_INIT;
}
static void LHRingClear(LHRing *q) {
    os_unfair_lock_lock(&q->lock); q->r = q->w = q->n = 0; os_unfair_lock_unlock(&q->lock);
}
static int LHRingCount(LHRing *q) {
    os_unfair_lock_lock(&q->lock); int n = q->n; os_unfair_lock_unlock(&q->lock); return n;
}
// maxFill : au-delà, on jette le plus ancien (garde la latence basse)
static void LHRingPush(LHRing *q, const float *d, int n, int maxFill) {
    os_unfair_lock_lock(&q->lock);
    for (int i = 0; i < n; i++) {
        if (q->n >= maxFill || q->n >= q->cap) { q->r = (q->r + 1) % q->cap; q->n--; }
        q->buf[q->w] = d[i]; q->w = (q->w + 1) % q->cap; q->n++;
    }
    os_unfair_lock_unlock(&q->lock);
}
static int LHRingPop(LHRing *q, float *d, int n) {
    os_unfair_lock_lock(&q->lock);
    int m = MIN(n, q->n);
    for (int i = 0; i < m; i++) { d[i] = q->buf[q->r]; q->r = (q->r + 1) % q->cap; }
    q->n -= m;
    os_unfair_lock_unlock(&q->lock);
    return m;
}

// Couleur de l'initiale : hsl(h, 70%, 52%) comme lv_colorFor
static UIColor *LHColorFor(NSString *name) {
    long h = 0;
    for (NSUInteger i = 0; i < name.length; i++) h = (h * 31 + [name characterAtIndex:i]) % 360;
    CGFloat s = 0.70, l = 0.52;
    CGFloat c = (1 - fabs(2 * l - 1)) * s, hp = h / 60.0, x = c * (1 - fabs(fmod(hp, 2) - 1)), m = l - c / 2;
    CGFloat r = 0, g = 0, b = 0;
    if (hp < 1) { r = c; g = x; } else if (hp < 2) { r = x; g = c; } else if (hp < 3) { g = c; b = x; }
    else if (hp < 4) { g = x; b = c; } else if (hp < 5) { r = x; b = c; } else { r = c; b = x; }
    return [UIColor colorWithRed:r + m green:g + m blue:b + m alpha:1];
}

// Une case de la grille (pour le dessin des noms / initiales / micros)
@interface LHTileInfo : NSObject
@property (nonatomic, copy) NSString *name;
@property (nonatomic, assign) BOOL isHost, hasVideo, micOff;
@property (nonatomic, assign) CGRect rect;                  // 2.3.0 : case en px de sortie (480x854, haut-gauche)
@property (nonatomic, strong) CIImage *src;                 // 2.5.0 : image de la case (dessinee par composeTiles)
@end
@implementation LHTileInfo
@end

// Invité natif (1.9.0) : un participant de l'appel, dans l'ordre des cases (0 = streamer)
@interface LHCallPeer : NSObject
@property (nonatomic, copy) NSString *pid, *name;
@property (nonatomic, assign) BOOL camOn, micOn, isMe, isHost;
@property (nonatomic, assign) BOOL hasRect;                 // 2.3.0 : case fournie par la page
@property (nonatomic, assign) CGRect rect;
@end
@implementation LHCallPeer
@end

#pragma mark - Vues utilitaires

// Vue dont le layer EST l'aperçu caméra (se redimensionne tout seul)
@interface LHPreviewView : UIView
@property (nonatomic, readonly) AVCaptureVideoPreviewLayer *previewLayer;
@end
@implementation LHPreviewView
+ (Class)layerClass { return [AVCaptureVideoPreviewLayer class]; }
- (AVCaptureVideoPreviewLayer *)previewLayer { return (AVCaptureVideoPreviewLayer *)self.layer; }
@end

// Vue dont le layer affiche des images (contenu de la fenêtre PiP)
@interface LHSampleView : UIView
@property (nonatomic, readonly) AVSampleBufferDisplayLayer *displayLayer;
@end
@implementation LHSampleView
+ (Class)layerClass { return [AVSampleBufferDisplayLayer class]; }
- (AVSampleBufferDisplayLayer *)displayLayer { return (AVSampleBufferDisplayLayer *)self.layer; }
@end

#pragma mark - Plugin

// 2.7.0 : son court decode (float mono 48 kHz), lu UNE fois par mixChunk (thread du micro)
#define LH_SFX_MUSIC_DUCK 0.3f        // musique pendant un son court (le son court a le dessus)
#define LH_SFX_MAX_SECONDS 30         // son court plus long : coupe (memoire)
@interface LHShortSong : NSObject
@property (nonatomic, strong) NSData *pcm;
@property (nonatomic, assign) NSUInteger pos;   // avance seulement sur le thread du micro
@end
@implementation LHShortSong
@end

@interface LiveHost () <LHGuestOwner> {
    LHRing _micRing;     // invités : micro converti en 48 kHz mono, traité par paquets de 10 ms
    LHRing _spkRing;     // invités : leur son pour le haut-parleur du streamer
    LHRing _musRing;     // musique décodée (float mono 48 kHz), mélangée au micro
}
// Invités (1.6.0). L'ordre d'arrivée = l'ordre des cases. Accès protégé par @synchronized(self.guests).
// Avec au moins un invité : image = grille (caméra du streamer avec effets + invités), son = mélange.
@property (nonatomic, strong) NSMutableArray<LHGuest *> *guests;
// Salle mediasoup (1.7.0) : connexions natives pilotées par mediasoup-client dans la page
@property (nonatomic, strong) LHMsBridge *msBridge;
@property (nonatomic, strong) CIContext *mixContext;
@property (nonatomic, assign) CVPixelBufferPoolRef mixPool;
@property (nonatomic, strong) CIImage *mixBackground;
// 2.8.0 : fond du live choisi par le streamer (FMBackground-Images) a la place du degrade ; nil = degrade
@property (atomic, strong) CIImage *gridBgImage;
@property (atomic, assign) NSInteger gridBgGen;           // +1 a chaque demande : une image arrivee trop tard est ignoree
@property (nonatomic, strong) CIImage *overlay;              // cases vides, noms, micros coupés
@property (nonatomic, copy) NSString *overlayKey;
@property (atomic, strong) LHSampleView *mixView;            // la grille affichée au streamer (au-dessus de tout)
@property (atomic, assign) uint64_t lastGuestSendHost;
@property (atomic, assign) uint64_t lastRoomSendHost;     // caméra envoyée à la salle mediasoup (1.8.0)
@property (nonatomic, strong) AVAudioFormat *mixFormat;      // float mono 48 kHz
@property (nonatomic, strong) AVAudioConverter *mixConverter;// micro -> mixFormat (thread du micro)
@property (nonatomic, assign) CMTime mixAnchor;              // heure du 1er échantillon mélangé
@property (nonatomic, assign) int64_t mixSamples;            // échantillons mélangés depuis mixAnchor
@property (nonatomic, assign) BOOL voiceProcessing;          // annulation d'écho (seulement avec des invités)

// Capture vidéo
@property (nonatomic, strong) AVCaptureSession *session;
@property (nonatomic, strong) AVCaptureDeviceInput *videoInput;
@property (nonatomic, strong) AVCaptureVideoDataOutput *videoOutput;
@property (nonatomic, strong) LHPreviewView *container;
@property (nonatomic, assign) BOOL front;
@property (atomic, assign) CGFloat portraitAngle;                  // angle "portrait" de la caméra en cours (1.4.6)
@property (atomic, assign) UIDeviceOrientation startOrientation;   // lue sur main avant configureCameraInput
@property (nonatomic, strong) dispatch_queue_t sessionQueue;
@property (nonatomic, strong) dispatch_queue_t videoQueue;   // TOUTES les opérations d'encodage passent ici

// Capture audio (AVAudioEngine : continue en arrière-plan grâce à UIBackgroundModes audio)
@property (nonatomic, strong) AVAudioEngine *engine;
@property (nonatomic, strong) AVAudioFormat *audioFormat;
@property (atomic, assign) BOOL micOn;
@property (atomic, assign) BOOL camOn;

// Encodage H.264 + AAC en MP4 fragmenté
@property (nonatomic, strong) AVAssetWriter *writer;
@property (nonatomic, strong) AVAssetWriterInput *videoIn;
@property (nonatomic, strong) AVAssetWriterInput *audioIn;
@property (nonatomic, strong) AVAssetWriterInputPixelBufferAdaptor *adaptor;
@property (nonatomic, assign) BOOL writing;
@property (nonatomic, assign) CMTime sessionStart;
@property (nonatomic, assign) CMTime lastVideoPTS;
@property (nonatomic, assign) CVPixelBufferRef lastPixel;    // retenu manuellement
@property (nonatomic, assign) CVPixelBufferRef blackPixel;   // retenu manuellement
// Caméra coupée (1.5.4) : image fabriquée par la page (fond noir + photo de profil, comme le canvas
// Android) envoyée à la place du noir au flux, à la PiP et au remplissage. videoQueue ; NULL = noir
@property (nonatomic, assign) CVPixelBufferRef offPixel;     // retenu manuellement
@property (atomic, assign) uint64_t lastCameraHost;
@property (nonatomic, strong) dispatch_source_t fillerTimer;
@property (nonatomic, assign) BOOL writerErrorReported;

// Garde du son (1.4.4). La page peut jouer de la musique (<audio>) : WebKit passe alors la session
// audio en lecture seule (Playback) et iOS arrete le micro. Sans son, l'encodeur ne sort plus de
// fragments et le serveur coupe le live. On remet PlayAndRecord et on relance le micro ; en attendant,
// du silence part a sa place. Micro relance dans un autre format -> converti vers celui de l'encodeur.
@property (nonatomic, strong) AVAudioFormat *writerPCMFormat;    // format PCM du son de l'encodeur en cours
@property (nonatomic, strong) AVAudioConverter *audioConverter;  // micro -> writerPCMFormat si differents
@property (nonatomic, assign) CMTime audioEnd;                   // fin du dernier son envoye (videoQueue)
@property (nonatomic, assign) NSUInteger silenceChunks;          // morceaux de silence depuis le dernier son du micro
@property (nonatomic, assign) BOOL audioRepairPending;
@property (nonatomic, assign) NSUInteger audioRepairTries;
@property (nonatomic, assign) BOOL voiceBlocked;                // annulation d'écho coupée : micro en boucle (1.7.2)
@property (nonatomic, assign) double configChangeSince;
@property (nonatomic, assign) NSUInteger configChangeCount;

// Réseau
@property (nonatomic, strong) NSURLSession *urlSession;
@property (nonatomic, strong) NSURLSessionWebSocketTask *wsTask;
@property (atomic, assign) BOOL wsOpen;
@property (atomic, assign) BOOL live;
// Invité natif (1.9.0) : caméra + micro + appel natifs, sans envoi au serveur ; grille composée ici
@property (atomic, assign) BOOL callMode;
@property (atomic, copy) NSArray<LHCallPeer *> *callPeers;
// 2.3.0 : grille du streamer decidee par la page (setGrid) : [{ id, name, rect }] dans l'ordre (0 = streamer) ;
// gridForced = disposition a places fixes : la grille reste affichee meme sans invite
@property (atomic, copy) NSArray<NSDictionary *> *gridPlan;
@property (atomic, assign) BOOL gridForced;
@property (nonatomic, copy) NSString *metadata;
@property (nonatomic, copy) NSString *startLiveCallbackId;
@property (atomic, assign) NSUInteger segmentsSent;
@property (nonatomic, strong) NSURL *wsURL;
// Mode "piloté par la page" (1.4.0) : startLive sans métadonnées. Le plugin n'envoie rien de
// lui-même : la page envoie ses messages (sendText) puis lance l'envoi vidéo (startEncoding).
// Une coupure réseau ne coupe pas la caméra : la page décide (reconnect ou stopLive).
@property (nonatomic, assign) BOOL manual;
@property (atomic, assign) BOOL encoding;        // les images / le son partent dans l'encodeur
@property (nonatomic, assign) BOOL pendingIsReconnect;   // la connexion en attente est un reconnect()

// PiP
@property (nonatomic, assign) BOOL pipEnabled;   // configure({pip:false}) : aucun PiP streamer
@property (nonatomic, strong) AVPictureInPictureController *pip;
@property (nonatomic, strong) LHSampleView *pipView;
@property (nonatomic, copy) NSString *eventsCallbackId;

// Mini-lecteur interne (1.4.2) : la caméra passe AU-DESSUS de la WebView, dans la zone de la fenêtre HTML
@property (nonatomic, assign) BOOL miniFloating;   // (pas "floating" : son setter serait setFloating:, comme la commande)

// Effets (1.5.0) : filtre couleur (+ flou) appliqué par Core Image sur chaque image caméra, avant
// l'encodeur, la PiP et l'aperçu. Paramètres calculés par la page (même liste que FM_LIVE_EFFECTS) :
// matrice couleur 3x3 + biais, et flou en px CSS. Lus / écrits sur videoQueue.
@property (nonatomic, strong) CIContext *fxContext;
@property (atomic, assign) BOOL fxOn;
@property (nonatomic, strong) LHFaceBetter *faceBetter;   // videoQueue ; nil : FaceBetter arrete
@property (atomic, assign) BOOL fbOn;
@property (nonatomic, strong) LHDeepARFx *deepAR;   // videoQueue ; nil : DeepAR arrete
@property (nonatomic, strong) LHFace3D *face3d;      // suivi MediaPipe + rendu Metal du GLB, videoQueue
@property (atomic, assign) BOOL dpOn;
@property (nonatomic, strong) CIVector *fxR, *fxG, *fxB, *fxBias;   // nil : pas de matrice (flou seul)
@property (nonatomic, assign) CGFloat fxScale, fxOffset;            // luminosité x contraste, après bornage
@property (nonatomic, assign) CGFloat fxBlur;
@property (nonatomic, assign) CGFloat beautyStrength;
@property (nonatomic, assign) CGFloat makeupStrength;
@property (nonatomic, strong) CIImage *faceSkinMask;
@property (nonatomic, strong) CIImage *faceMakeupOverlay;
@property (nonatomic, assign) NSTimeInterval lastFaceAnalysis;
@property (nonatomic, assign) CVPixelBufferPoolRef fxPool;
@property (nonatomic, assign) size_t fxPoolW, fxPoolH;
// Aperçu des images filtrées : posé sur l'aperçu caméra (qui reste l'aperçu sans effet, sans latence)
@property (atomic, strong) LHSampleView *fxView;
// Caméra coupée (1.5.5) : l'aperçu montre la même image que le flux (camOffFrame), par-dessus l'aperçu
// caméra et les effets. Indispensable en mini-lecteur interne : la caméra y passe AU-DESSUS de la
// WebView, l'overlay HTML de la page ne peut plus la cacher. Pas de miroir (photo à l'endroit)
@property (atomic, strong) LHSampleView *offView;

// Fond (1.5.1) : la personne est détourée par Vision (iOS 15+) et posée sur l'image de fond, avant
// le filtre et le flou de l'effet (même ordre que la page et les appels). Détourage sur segQueue, un seul à la
// fois : chaque image utilise le dernier masque prêt (comme MediaPipe côté page).
@property (nonatomic, strong) CIImage *bgImage;           // videoQueue ; nil = pas de fond
@property (nonatomic, strong) dispatch_queue_t segQueue;
@property (atomic, assign) BOOL segBusy;
@property (atomic, strong) CIImage *segMask;              // dernier masque (personne = blanc)
@property (nonatomic, strong) id segRequest;              // VNGeneratePersonSegmentationRequest (segQueue)
@property (atomic, assign) BOOL segErrorReported;
// 2.6.0 (comme PluginVideoEffects.swift des appels) :
//  - segHandler : VNSequenceRequestHandler garde d'une image a l'autre -> Vision lisse le masque dans le temps
//    (un VNImageRequestHandler neuf par image ne lisse rien : contour qui tremble)
//  - segMaskSize : taille de l'image camera qui a donne segMask ; masque ignore si la taille a change
//    (camera retournee, autre resolution) au lieu d'etre etire de travers
//  - bgFitted : fond deja recadre "cover" pour bgFitSize (calcule une fois, pas a chaque image)
@property (nonatomic, strong) id segHandler;              // VNSequenceRequestHandler (segQueue)
@property (nonatomic, assign) CGSize segMaskSize;         // lu / ecrit sous @synchronized(self.segQueue)
@property (nonatomic, strong) CIImage *bgFitted;          // videoQueue
@property (nonatomic, strong) CIImage *bgFitSource;       // videoQueue : bgImage qui a donne bgFitted
@property (nonatomic, assign) CGSize bgFitSize;           // videoQueue

// Music
@property (nonatomic, strong) dispatch_queue_t musicQueue;
@property (nonatomic, strong) dispatch_source_t musicTimer;
@property (nonatomic, strong) AVAudioFile *musicFile;
@property (nonatomic, strong) AVAudioConverter *musicConv;
@property (atomic, assign) float musicGain;
@property (atomic, assign) BOOL musicPaused;
@property (nonatomic, assign) double musicStart, musicEnd;
// Sons courts (2.7.0)
@property (atomic, strong) LHShortSong *sfxNow;           // son en cours (nil = aucun) ; remplace par le suivant
@property (nonatomic, strong) dispatch_queue_t sfxQueue;  // telechargement + decodage
@property (nonatomic, strong) NSCache *sfxCache;          // url -> NSData (deja decode)
@property (atomic, assign) NSInteger sfxGen;              // +1 a chaque demande / arret : un son decode trop tard est ignore
@end

@implementation LiveHost

#pragma mark - Cycle de vie

- (void)pluginInitialize {
    self.sessionQueue = dispatch_queue_create("livehost.session", DISPATCH_QUEUE_SERIAL);
    self.videoQueue = dispatch_queue_create("livehost.video", DISPATCH_QUEUE_SERIAL);
    self.segQueue = dispatch_queue_create("livehost.segmentation", DISPATCH_QUEUE_SERIAL);
    self.micOn = YES;
    self.camOn = YES;
    self.front = YES;
    self.lastVideoPTS = kCMTimeInvalid;
    self.audioEnd = kCMTimeInvalid;
    self.pipEnabled = YES;   // comportement historique (mylive.js) ; l'app passe configure({pip:false})
    self.guests = [NSMutableArray new];
    __weak LiveHost *weakSelf = self;
    self.msBridge = [[LHMsBridge alloc] initWithResolver:^id<LHMsMedia>(NSString *owner) {
        return [weakSelf guestById:owner];
    } emit:^(NSDictionary *event) {
        [weakSelf emit:@"msPc" extra:event];
    }];
    self.mixAnchor = kCMTimeInvalid;
    self.mixFormat = [[AVAudioFormat alloc] initWithCommonFormat:AVAudioPCMFormatFloat32
                                                      sampleRate:LH_MIX_RATE channels:1 interleaved:NO];
    LHRingInit(&_micRing, LH_MIX_RATE);          // 1 s max
    LHRingInit(&_spkRing, LH_MIX_RATE / 2);
    LHRingInit(&_musRing, LH_MIX_RATE);
    self.musicQueue = dispatch_queue_create("livehost.music", DISPATCH_QUEUE_SERIAL);
    self.musicGain = 0.8f;
    self.sfxQueue = dispatch_queue_create("livehost.shortsong", DISPATCH_QUEUE_SERIAL);
    self.sfxCache = [NSCache new];
    self.sfxCache.totalCostLimit = 40 * 1024 * 1024;

    NSNotificationCenter *nc = NSNotificationCenter.defaultCenter;
    [nc addObserver:self selector:@selector(appWillResignActive)
               name:UIApplicationWillResignActiveNotification object:nil];
    [nc addObserver:self selector:@selector(appDidBecomeActive)
               name:UIApplicationDidBecomeActiveNotification object:nil];
    [nc addObserver:self selector:@selector(sessionInterrupted:)
               name:AVCaptureSessionWasInterruptedNotification object:nil];
    [nc addObserver:self selector:@selector(sessionInterruptionEnded:)
               name:AVCaptureSessionInterruptionEndedNotification object:nil];
    [nc addObserver:self selector:@selector(sessionRuntimeError:)
               name:AVCaptureSessionRuntimeErrorNotification object:nil];
    // Garde du son pendant le live (musique jouee par la page, autre app, appel...)
    [nc addObserver:self selector:@selector(audioRouteChanged:)
               name:AVAudioSessionRouteChangeNotification object:nil];
    [nc addObserver:self selector:@selector(audioInterrupted:)
               name:AVAudioSessionInterruptionNotification object:nil];
    [nc addObserver:self selector:@selector(audioEngineConfigChanged:)
               name:AVAudioEngineConfigurationChangeNotification object:nil];
}

- (void)sessionRuntimeError:(NSNotification *)n {
    NSError *e = n.userInfo[AVCaptureSessionErrorKey];
    NSLog(@"[LiveHost] runtime error: %@", e);
    [self emit:@"error" extra:@{ @"message": [@"Caméra : " stringByAppendingString:e.localizedDescription ?: @"?"] }];
}

- (void)onReset {
    dispatch_async(dispatch_get_main_queue(), ^{ [self stopEverything]; });
}

- (void)dispose {
    [NSNotificationCenter.defaultCenter removeObserver:self];
    [self stopEverything];
}

- (void)stopEverything {
    [self musicStop];
    [self callStopInternal];
    [self stopLiveInternal];
    [self teardownPip];
    AVCaptureSession *s = self.session;
    dispatch_async(self.sessionQueue, ^{ [s stopRunning]; });
    self.session = nil;
    self.videoInput = nil;
    self.videoOutput = nil;
    self.lastCameraHost = 0;
    self.miniFloating = NO;
    [self.container removeFromSuperview];
    self.container = nil;
    self.fxView = nil;   // retirée avec container
    self.offView = nil;  // idem
    self.mixView = nil;  // idem
    self.camOn = YES;    // la prochaine caméra repart allumée (sinon l'écran de départ montrerait la photo)
    dispatch_async(self.videoQueue, ^{
        if (self.lastPixel) { CVPixelBufferRelease(self.lastPixel); self.lastPixel = NULL; }
        if (self.blackPixel) { CVPixelBufferRelease(self.blackPixel); self.blackPixel = NULL; }
        // Effet et fond oubliés : la prochaine caméra repart sans (la page les renvoie si besoin)
        self.fxOn = NO;
        self.fxR = self.fxG = self.fxB = self.fxBias = nil;
        self.fxBlur = 0;
        self.beautyStrength = 0;
        self.makeupStrength = 0;
        self.fbOn = NO;
        [self.faceBetter stop];
        self.faceBetter = nil;
        self.dpOn = NO;
        [self.deepAR stop];
        self.deepAR = nil;
        [self.face3d stop];
        self.face3d = nil;
        self.faceSkinMask = nil;
        self.faceMakeupOverlay = nil;
        self.bgImage = nil;
        self.sfxNow = nil;
        [self resetSegmentation];
        if (self.fxPool) { CVPixelBufferPoolRelease(self.fxPool); self.fxPool = NULL; }
    });
}

#pragma mark - Événements vers JS

- (void)events:(CDVInvokedUrlCommand *)command {
    self.eventsCallbackId = command.callbackId;
    CDVPluginResult *r = [CDVPluginResult resultWithStatus:CDVCommandStatus_NO_RESULT];
    [r setKeepCallbackAsBool:YES];
    [self.commandDelegate sendPluginResult:r callbackId:command.callbackId];
}

- (void)emit:(NSString *)type extra:(NSDictionary *)extra {
    dispatch_async(dispatch_get_main_queue(), ^{
        if (!self.eventsCallbackId) return;
        NSMutableDictionary *d = [NSMutableDictionary dictionaryWithObject:type forKey:@"type"];
        if (extra) [d addEntriesFromDictionary:extra];
        CDVPluginResult *r = [CDVPluginResult resultWithStatus:CDVCommandStatus_OK messageAsDictionary:d];
        [r setKeepCallbackAsBool:YES];
        [self.commandDelegate sendPluginResult:r callbackId:self.eventsCallbackId];
    });
}

// getInfo() (2.11.0) : ce que LiveHost sait faire. MEME forme que sur Android (seules les valeurs changent)
- (void)getInfo:(CDVInvokedUrlCommand *)command {
    BOOL pipOK = NO, bgOK = NO, autoOK = NO;
    if (@available(iOS 15.0, *)) { pipOK = [AVPictureInPictureController isPictureInPictureSupported]; bgOK = YES; }
    if (@available(iOS 14.2, *)) autoOK = pipOK;
    BOOL multi = NO;
    if (@available(iOS 16.0, *)) multi = self.session.isMultitaskingCameraAccessEnabled;
    NSDictionary *r = @{ @"version": @"2.11.0", @"platform": @"ios",
                         @"pipMode": @"player",           // la camera seule passe en petite fenetre
                         @"pipSupported": @(pipOK),
                         @"autoPip": @(autoOK),
                         @"floating": @YES,
                         @"background": @(bgOK),          // detourage Vision (iOS 15+)
                         @"face3d": @YES,                  // suivi MediaPipe + GLB Metal (comme Android)
                         @"encoding": @YES,               // envoi MP4 (startEncoding) disponible
                         @"multitasking": @(multi),
                         @"sfu": @YES,
                         @"guestCall": @YES,
                         @"previewArea": @"screen" };    // apercu / grille sur tout l'ecran (Android : 'webview')
    [self.commandDelegate sendPluginResult:[CDVPluginResult resultWithStatus:CDVCommandStatus_OK messageAsDictionary:r]
                                callbackId:command.callbackId];
}

- (void)ok:(NSString *)callbackId {
    [self.commandDelegate sendPluginResult:[CDVPluginResult resultWithStatus:CDVCommandStatus_OK] callbackId:callbackId];
}

- (void)fail:(NSString *)callbackId message:(NSString *)msg {
    [self.commandDelegate sendPluginResult:[CDVPluginResult resultWithStatus:CDVCommandStatus_ERROR messageAsString:msg ?: @"erreur"]
                                callbackId:callbackId];
}

#pragma mark - Aperçu caméra

// Autorisations caméra puis micro (1.4.0) : sans getUserMedia, la WebView ne les demande plus.
// done(nil) si la caméra est autorisée, sinon done(@"PERMISSION_DENIED ...") ; le micro est
// demandé dans la foulée (sa réponse ne bloque pas l'aperçu, startLive échouera s'il est refusé).
- (void)ensurePermissions:(void (^)(NSString *err))done {
    void (^askMic)(void) = ^{
        AVAudioSession *as = AVAudioSession.sharedInstance;
        if (as.recordPermission == AVAudioSessionRecordPermissionUndetermined) {
            [as requestRecordPermission:^(BOOL granted) { NSLog(@"[LiveHost] micro autorisé=%d", granted); }];
        }
    };
    AVAuthorizationStatus st = [AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeVideo];
    if (st == AVAuthorizationStatusAuthorized) { askMic(); done(nil); return; }
    if (st == AVAuthorizationStatusNotDetermined) {
        [AVCaptureDevice requestAccessForMediaType:AVMediaTypeVideo completionHandler:^(BOOL granted) {
            dispatch_async(dispatch_get_main_queue(), ^{
                if (granted) { askMic(); done(nil); }
                else done(@"PERMISSION_DENIED caméra refusée");
            });
        }];
        return;
    }
    done(@"PERMISSION_DENIED caméra refusée (Réglages)");
}

- (void)startPreview:(CDVInvokedUrlCommand *)command {
    NSString *facing = [command argumentAtIndex:0 withDefault:@"user"];
    self.front = ![facing isEqualToString:@"environment"];
    [self readDeviceOrientation];

    [self ensurePermissions:^(NSString *permErr) {
        if (permErr) { [self fail:command.callbackId message:permErr]; return; }
        [self startPreviewAllowed:command];
    }];
}

- (void)startPreviewAllowed:(CDVInvokedUrlCommand *)command {
    dispatch_async(self.sessionQueue, ^{
        BOOL multitasking = NO;
        if (!self.session) {
            AVCaptureSession *s = [AVCaptureSession new];
            s.automaticallyConfiguresApplicationAudioSession = NO;   // l'audio passe par AVAudioEngine
            [s beginConfiguration];
            // Capture au plus pres du 480p : iOS n'a pas de mode 854x480, le plus proche en 16:9 est
            // 960x540 (redimensionne ensuite en 480x854 par l'encodeur). Sinon 1280x720.
            if ([s canSetSessionPreset:AVCaptureSessionPresetiFrame960x540]) s.sessionPreset = AVCaptureSessionPresetiFrame960x540;
            else if ([s canSetSessionPreset:AVCaptureSessionPreset1280x720]) s.sessionPreset = AVCaptureSessionPreset1280x720;
            NSLog(@"[LiveHost] preset capture = %@", s.sessionPreset);

            AVCaptureVideoDataOutput *out = [AVCaptureVideoDataOutput new];
            out.videoSettings = @{ (id)kCVPixelBufferPixelFormatTypeKey: @(kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange) };
            out.alwaysDiscardsLateVideoFrames = YES;
            [out setSampleBufferDelegate:self queue:self.videoQueue];
            if ([s canAddOutput:out]) [s addOutput:out];
            self.videoOutput = out;

            // Caméra en arrière-plan : actif seulement si Apple a accordé l'entitlement
            if (@available(iOS 16.0, *)) {
                if (s.isMultitaskingCameraAccessSupported) s.multitaskingCameraAccessEnabled = YES;
            }
            [s commitConfiguration];
            self.session = s;
        }
        if (@available(iOS 16.0, *)) multitasking = self.session.isMultitaskingCameraAccessEnabled;

        NSString *err = [self configureCameraInput];
        if (err) {
            dispatch_async(dispatch_get_main_queue(), ^{ [self fail:command.callbackId message:err]; });
            return;
        }
        if (!self.session.isRunning) [self.session startRunning];
        BOOL running = self.session.isRunning;
        NSString *dev = self.videoInput.device.localizedName ?: @"?";
        NSLog(@"[LiveHost] startPreview running=%d device=%@ multitasking=%d", running, dev, multitasking);

        dispatch_async(dispatch_get_main_queue(), ^{
            [self installPreview];
            UIView *sup = self.webView.superview;
            NSString *diag = [NSString stringWithFormat:@"running=%d | %@ | rotation=%.0f | webView=%@ | superview=%@ | container=%@ | index container=%lu webView=%lu",
                running, dev, self.portraitAngle, NSStringFromClass(self.webView.class), NSStringFromClass(sup.class),
                NSStringFromCGRect(self.container.frame),
                (unsigned long)[sup.subviews indexOfObject:self.container],
                (unsigned long)[sup.subviews indexOfObject:self.webView]];
            NSLog(@"[LiveHost] %@", diag);
            [self emit:@"previewDiag" extra:@{ @"message": diag }];
            CDVPluginResult *r = [CDVPluginResult resultWithStatus:CDVCommandStatus_OK
                                               messageAsDictionary:@{ @"multitasking": @(multitasking) }];
            [self.commandDelegate sendPluginResult:r callbackId:command.callbackId];
        });
    });
}

// Sur sessionQueue. Retourne un message d'erreur ou nil.
- (NSString *)configureCameraInput {
    AVCaptureDevicePosition pos = self.front ? AVCaptureDevicePositionFront : AVCaptureDevicePositionBack;
    AVCaptureDevice *dev = [AVCaptureDevice defaultDeviceWithDeviceType:AVCaptureDeviceTypeBuiltInWideAngleCamera
                                                              mediaType:AVMediaTypeVideo position:pos];
    if (!dev) return @"Caméra introuvable";
    NSError *e = nil;
    AVCaptureDeviceInput *inp = [AVCaptureDeviceInput deviceInputWithDevice:dev error:&e];
    if (!inp) return e.localizedDescription ?: @"Accès caméra refusé";

    [self.session beginConfiguration];
    if (self.videoInput) [self.session removeInput:self.videoInput];
    // Caméra qui ne gère pas le mode 960x540 : on repasse en 1280x720 plutôt que d'échouer
    if (![self.session canAddInput:inp] && ![self.session.sessionPreset isEqualToString:AVCaptureSessionPreset1280x720] &&
        [self.session canSetSessionPreset:AVCaptureSessionPreset1280x720]) {
        NSLog(@"[LiveHost] %@ refuse %@ -> 1280x720", dev.localizedName, self.session.sessionPreset);
        self.session.sessionPreset = AVCaptureSessionPreset1280x720;
    }
    if (![self.session canAddInput:inp]) {
        if (self.videoInput) [self.session addInput:self.videoInput];
        [self.session commitConfiguration];
        return @"Impossible d'ouvrir la caméra";
    }
    [self.session addInput:inp];
    self.videoInput = inp;
    self.portraitAngle = [self portraitAngleForDevice:dev];

    // Flux envoyé : portrait, non miroir (comme getUserMedia)
    AVCaptureConnection *conn = [self.videoOutput connectionWithMediaType:AVMediaTypeVideo];
    [self setPortrait:conn];
    if (conn.isVideoMirroringSupported) {
        conn.automaticallyAdjustsVideoMirroring = NO;
        conn.videoMirrored = NO;
    }
    @try {
        if ([dev lockForConfiguration:nil]) {
            dev.activeVideoMinFrameDuration = CMTimeMake(1, kFPS);
            dev.activeVideoMaxFrameDuration = CMTimeMake(1, kFPS);
            [dev unlockForConfiguration];
        }
    } @catch (NSException *ex) { NSLog(@"[LiveHost] fps: %@", ex); }
    [self.session commitConfiguration];
    return nil;
}

// Sur main (UIDevice). Sert à déduire le montage du capteur dans portraitAngleForDevice.
- (void)readDeviceOrientation {
    UIDevice *d = UIDevice.currentDevice;
    if (!d.isGeneratingDeviceOrientationNotifications) [d beginGeneratingDeviceOrientationNotifications];
    self.startOrientation = d.orientation;
}

// Angle à appliquer pour un flux portrait (1.4.6). 90 sur les anciens iPhone, mais pas sur la caméra
// avant carrée de l'iPhone 17 (Center Stage) : son capteur n'est pas monté pareil et un angle fixe
// donne une image couchée. RotationCoordinator connaît ce montage, mais renvoie l'angle pour la
// position actuelle du téléphone : on retire cette position pour ne garder que le portrait.
- (CGFloat)portraitAngleForDevice:(AVCaptureDevice *)dev {
    if (@available(iOS 17.0, *)) {
        AVCaptureDeviceRotationCoordinator *rc = [[AVCaptureDeviceRotationCoordinator alloc] initWithDevice:dev previewLayer:nil];
        CGFloat a = rc.videoRotationAngleForHorizonLevelCapture;
        CGFloat held;   // angle qu'un ancien iPhone donnerait dans cette position
        switch (self.startOrientation) {
            case UIDeviceOrientationLandscapeLeft:      held = 0;   break;
            case UIDeviceOrientationLandscapeRight:     held = 180; break;
            case UIDeviceOrientationPortraitUpsideDown: held = 270; break;
            default:                                    held = 90;  break;   // portrait, à plat, inconnu
        }
        CGFloat angle = fmod(a - held + 90 + 720, 360);
        NSLog(@"[LiveHost] rotation %@ : coordinator=%.0f orientation=%ld -> portrait=%.0f",
              dev.localizedName, a, (long)self.startOrientation, angle);
        return angle;
    }
    return 90;
}

- (void)setPortrait:(AVCaptureConnection *)conn {
    if (!conn) return;
    if (@available(iOS 17.0, *)) {
        CGFloat angle = self.portraitAngle;
        if ([conn isVideoRotationAngleSupported:angle]) conn.videoRotationAngle = angle;
        else if ([conn isVideoRotationAngleSupported:90]) conn.videoRotationAngle = 90;
    } else {
        if (conn.isVideoOrientationSupported) conn.videoOrientation = AVCaptureVideoOrientationPortrait;
    }
}

// Sur main : aperçu plein écran SOUS la WebView
- (void)installPreview {
    if (!self.container) {
        LHPreviewView *v = [[LHPreviewView alloc] initWithFrame:self.webView.superview.bounds];
        v.autoresizingMask = UIViewAutoresizingFlexibleWidth | UIViewAutoresizingFlexibleHeight;
        v.backgroundColor = UIColor.blackColor;
        v.previewLayer.session = self.session;
        v.previewLayer.videoGravity = AVLayerVideoGravityResizeAspectFill;
        [self.webView.superview insertSubview:v belowSubview:self.webView];
        self.container = v;
        [self setWebViewTransparent];
    }
    // Aperçu des images filtrées (1.5.0), dans container : suit plein écran / mini-lecteur / coins arrondis
    if (!self.fxView) {
        LHSampleView *fv = [[LHSampleView alloc] initWithFrame:self.container.bounds];
        fv.autoresizingMask = UIViewAutoresizingFlexibleWidth | UIViewAutoresizingFlexibleHeight;
        fv.displayLayer.videoGravity = AVLayerVideoGravityResizeAspectFill;
        fv.userInteractionEnabled = NO;
        fv.hidden = !self.fxOn;
        [self.container addSubview:fv];
        self.fxView = fv;
    }
    // Image caméra coupée (1.5.5), au-dessus de fxView
    if (!self.offView) {
        LHSampleView *ov = [[LHSampleView alloc] initWithFrame:self.container.bounds];
        ov.autoresizingMask = UIViewAutoresizingFlexibleWidth | UIViewAutoresizingFlexibleHeight;
        ov.displayLayer.videoGravity = AVLayerVideoGravityResizeAspectFill;
        ov.userInteractionEnabled = NO;
        ov.hidden = self.camOn;
        [self.container addSubview:ov];
        self.offView = ov;
    }
    // Grille avec les invités (1.6.0), au-dessus de tout : le streamer voit la même image que le live
    if (!self.mixView) {
        LHSampleView *mv = [[LHSampleView alloc] initWithFrame:self.container.bounds];
        mv.autoresizingMask = UIViewAutoresizingFlexibleWidth | UIViewAutoresizingFlexibleHeight;
        mv.displayLayer.videoGravity = AVLayerVideoGravityResizeAspectFill;
        mv.userInteractionEnabled = NO;
        mv.hidden = YES;
        [self.container addSubview:mv];
        self.mixView = mv;
    }
    if (self.pipEnabled) [self setupPip];
    [self setPortrait:self.container.previewLayer.connection];   // miroir auto pour la caméra avant
    [self updateMixDisplay];   // miroir de la PiP (pas de miroir sur la grille : les noms)
    // images filtrées = flux envoyé (non miroir) : miroir à l'affichage, comme l'aperçu caméra
    self.fxView.transform = self.front ? CGAffineTransformMakeScale(-1, 1) : CGAffineTransformIdentity;
}

- (void)setWebViewTransparent {
    self.webView.opaque = NO;
    self.webView.backgroundColor = UIColor.clearColor;
    if ([self.webView isKindOfClass:[WKWebView class]]) {
        UIScrollView *sv = ((WKWebView *)self.webView).scrollView;
        sv.opaque = NO;
        sv.backgroundColor = UIColor.clearColor;
    }
}

- (void)flip:(CDVInvokedUrlCommand *)command {
    if (!self.session) { [self fail:command.callbackId message:@"Aperçu non démarré"]; return; }
    self.front = !self.front;
    [self readDeviceOrientation];
    dispatch_async(self.sessionQueue, ^{
        NSString *err = [self configureCameraInput];
        dispatch_async(dispatch_get_main_queue(), ^{
            if (err) { self.front = !self.front; [self fail:command.callbackId message:err]; return; }
            [self installPreview];
            [self.commandDelegate sendPluginResult:[CDVPluginResult resultWithStatus:CDVCommandStatus_OK
                                                                      messageAsString:self.front ? @"user" : @"environment"]
                                        callbackId:command.callbackId];
        });
    });
}

- (void)setPreviewHidden:(CDVInvokedUrlCommand *)command {
    BOOL hidden = [[command argumentAtIndex:0 withDefault:@NO] boolValue];
    dispatch_async(dispatch_get_main_queue(), ^{
        // Mini-lecteur : la page du live est masquée mais la caméra doit rester visible dans la fenêtre
        if (hidden && self.miniFloating) { NSLog(@"[LiveHost] setPreviewHidden ignoré (mini-lecteur)"); return; }
        self.container.hidden = hidden;
    });
}

#pragma mark - Mini-lecteur interne (1.4.2)

// rect = getBoundingClientRect() de la zone vidéo (points CSS = points UIKit)
- (CGRect)frameFromRect:(NSDictionary *)r {
    CGPoint o = self.webView.frame.origin;
    return CGRectMake(o.x + [r[@"x"] doubleValue], o.y + [r[@"y"] doubleValue],
                      [r[@"width"] doubleValue], [r[@"height"] doubleValue]);
}

- (void)applyFloatRect:(NSDictionary *)rect {
    if (![rect isKindOfClass:NSDictionary.class] || !self.container) return;
    [CATransaction begin];
    [CATransaction setDisableActions:YES];
    self.container.frame = [self frameFromRect:rect];
    [CATransaction commit];
}

// setFloating(floating, rect, radius)
//  YES : la caméra passe au-dessus de la WebView, à la place de rect, coins arrondis. Elle ne capte
//        aucun toucher : glisser / tap / fermer restent gérés par la fenêtre HTML.
//  NO  : retour plein écran SOUS la WebView (page du live transparente).
- (void)setFloating:(CDVInvokedUrlCommand *)command {
    BOOL floating = [[command argumentAtIndex:0 withDefault:@NO] boolValue];
    NSDictionary *rect = [command argumentAtIndex:1 withDefault:nil];
    CGFloat radius = [[command argumentAtIndex:2 withDefault:@0] doubleValue];
    dispatch_async(dispatch_get_main_queue(), ^{
        LHPreviewView *v = self.container;
        if (!v) { [self fail:command.callbackId message:@"Aperçu non démarré"]; return; }
        self.miniFloating = floating;
        [CATransaction begin];
        [CATransaction setDisableActions:YES];
        if (floating) {
            v.autoresizingMask = UIViewAutoresizingNone;
            if ([rect isKindOfClass:NSDictionary.class]) v.frame = [self frameFromRect:rect];
            v.layer.cornerRadius = radius;
            v.clipsToBounds = YES;
            v.userInteractionEnabled = NO;
            v.hidden = NO;
            [self.webView.superview insertSubview:v aboveSubview:self.webView];
        } else {
            v.frame = self.webView.superview.bounds;
            v.autoresizingMask = UIViewAutoresizingFlexibleWidth | UIViewAutoresizingFlexibleHeight;
            v.layer.cornerRadius = 0;
            v.clipsToBounds = NO;
            v.userInteractionEnabled = YES;
            [self.webView.superview insertSubview:v belowSubview:self.webView];
        }
        [CATransaction commit];
        NSLog(@"[LiveHost] mini-lecteur %@ %@", floating ? @"ON" : @"OFF", floating ? NSStringFromCGRect(v.frame) : @"");
        [self emit:@"step" extra:@{ @"message": floating ? @"mini-lecteur : caméra au-dessus de la page" : @"mini-lecteur fermé : caméra plein écran" }];
        [self ok:command.callbackId];
    });
}

// setFrame(rect) : suit la fenêtre HTML quand on la déplace (sans effet hors mini-lecteur)
- (void)setFrame:(CDVInvokedUrlCommand *)command {
    NSDictionary *rect = [command argumentAtIndex:0 withDefault:nil];
    dispatch_async(dispatch_get_main_queue(), ^{
        if (self.miniFloating) [self applyFloatRect:rect];
    });
}

#pragma mark - Effets (1.5.0)

// setEffect(params) : null / {} = aucun effet ; sinon
//   { matrix: [9 nombres, ligne par ligne], bias: [3], scale: n, offset: n (0..1), blur: px CSS (0 = aucun) }
// v = borne(matrix x (r, g, b) + bias) x scale + offset, sur les valeurs 0..1 telles qu'affichées
// (sans gestion des couleurs) : même calcul que le traitement pixel de la page. 2.6.0 : flou appliqué en dernier (comme les appels).
- (void)setEffect:(CDVInvokedUrlCommand *)command {
    NSDictionary *p = [command argumentAtIndex:0 withDefault:nil];
    if (![p isKindOfClass:NSDictionary.class]) p = nil;
    NSArray *m = p[@"matrix"], *b = p[@"bias"];
    BOOL hasM = [m isKindOfClass:NSArray.class] && m.count == 9 && [b isKindOfClass:NSArray.class] && b.count == 3;
    id blurOpt = p[@"blur"], scaleOpt = p[@"scale"], offsetOpt = p[@"offset"];
    CGFloat blur = [blurOpt respondsToSelector:@selector(doubleValue)] ? MAX(0, [blurOpt doubleValue]) : 0;
    CGFloat scale = [scaleOpt respondsToSelector:@selector(doubleValue)] ? [scaleOpt doubleValue] : 1;
    CGFloat offset = [offsetOpt respondsToSelector:@selector(doubleValue)] ? [offsetOpt doubleValue] : 0;
    BOOL on = hasM || blur > 0;   // effet seul (le fond éventuel reste)

    CIVector *r = nil, *g = nil, *bl = nil, *bias = nil;
    if (hasM) {
        r    = [CIVector vectorWithX:[m[0] doubleValue] Y:[m[1] doubleValue] Z:[m[2] doubleValue] W:0];
        g    = [CIVector vectorWithX:[m[3] doubleValue] Y:[m[4] doubleValue] Z:[m[5] doubleValue] W:0];
        bl   = [CIVector vectorWithX:[m[6] doubleValue] Y:[m[7] doubleValue] Z:[m[8] doubleValue] W:0];
        bias = [CIVector vectorWithX:[b[0] doubleValue] Y:[b[1] doubleValue] Z:[b[2] doubleValue] W:0];
    }

    dispatch_async(self.videoQueue, ^{
        self.fxR = r; self.fxG = g; self.fxB = bl; self.fxBias = bias;
        self.fxScale = scale;
        self.fxOffset = offset;
        self.fxBlur = blur;
        [self fxStateChanged];
        dispatch_async(dispatch_get_main_queue(), ^{
            NSString *msg = on ? [NSString stringWithFormat:@"effet actif (matrice=%@, flou=%.1f)", hasM ? @"oui" : @"non", blur]
                               : @"effet : aucun";
            NSLog(@"[LiveHost] %@", msg);
            [self emit:@"step" extra:@{ @"message": msg }];
            [self ok:command.callbackId];
        });
    });
}

// deepar({ key, effect }) : effet DeepAR (effect vide : arret) ; deepar({ touch: { x, y, type } }) : doigt (0..1)
- (void)deepar:(CDVInvokedUrlCommand *)command {
    NSDictionary *p = [command argumentAtIndex:0 withDefault:@{}];
    if (![p isKindOfClass:NSDictionary.class]) p = @{};
    NSDictionary *touch = [p[@"touch"] isKindOfClass:NSDictionary.class] ? p[@"touch"] : nil;
    NSString *key = [p[@"key"] isKindOfClass:NSString.class] ? p[@"key"] : @"";
    NSString *effect = [p[@"effect"] isKindOfClass:NSString.class] ? p[@"effect"] : @"";
    dispatch_async(self.videoQueue, ^{
        if (touch) {
            [self.deepAR touchX:[touch[@"x"] doubleValue] y:[touch[@"y"] doubleValue]
                           type:[touch[@"type"] isKindOfClass:NSString.class] ? touch[@"type"] : @"end"];
        } else if (!effect.length) {
            self.dpOn = NO;
            [self.deepAR stop];
            self.deepAR = nil;
            [self fxStateChanged];
        } else {
            if (!self.deepAR) {
                LHDeepARFx *d = [[LHDeepARFx alloc] initWithQueue:self.videoQueue];
                __weak LiveHost *ws = self;
                d.logger = ^(NSString *msg, BOOL error) {
                    NSLog(@"[LiveHost] %@", msg);
                    dispatch_async(dispatch_get_main_queue(), ^{ [ws emit:(error ? @"error" : @"step") extra:@{ @"message": msg }]; });
                };
                self.deepAR = d;
            }
            [self.deepAR setKey:key effect:effect];
            self.dpOn = YES;
            [self fxStateChanged];
        }
        dispatch_async(dispatch_get_main_queue(), ^{ [self ok:command.callbackId]; });
    });
}

// facebetter({ appId, appKey, smooth, white, rosy, reshape:{}, makeup:{}, filter, sticker }) ; null : arret
- (void)facebetter:(CDVInvokedUrlCommand *)command {
    NSDictionary *p = [command argumentAtIndex:0 withDefault:nil];
    if (![p isKindOfClass:NSDictionary.class]) p = nil;
    dispatch_async(self.videoQueue, ^{
        if (!p) {
            self.fbOn = NO;
            [self.faceBetter stop];
            self.faceBetter = nil;
        } else {
            if (!self.faceBetter) {
                LHFaceBetter *fb = [[LHFaceBetter alloc] init];
                __weak LiveHost *ws = self;
                fb.logger = ^(NSString *msg, BOOL error) {
                    NSLog(@"[LiveHost] %@", msg);
                    dispatch_async(dispatch_get_main_queue(), ^{ [ws emit:(error ? @"error" : @"step") extra:@{ @"message": msg }]; });
                };
                self.faceBetter = fb;
            }
            [self.faceBetter setParams:p];
            self.fbOn = YES;
        }
        [self fxStateChanged];
        dispatch_async(dispatch_get_main_queue(), ^{ [self ok:command.callbackId]; });
    });
}

// face3d({model}) ; chaine vide / null : arret. Les GLB sont livres dans www/face3d.
- (void)face3d:(CDVInvokedUrlCommand *)command {
    NSDictionary *p = [command argumentAtIndex:0 withDefault:nil];
    NSString *model = [p isKindOfClass:NSDictionary.class] && [p[@"model"] isKindOfClass:NSString.class]
        ? p[@"model"] : @"";
    dispatch_async(self.videoQueue, ^{
        if (!model.length) {
            [self.face3d stop]; self.face3d = nil;
            [self fxStateChanged];
            dispatch_async(dispatch_get_main_queue(), ^{ [self ok:command.callbackId]; });
            return;
        }
        if (!self.face3d) {
            self.face3d = [LHFace3D new];
            // Memes messages qu'Android : "step" (chargement, suivi pret) et "error"
            __weak LiveHost *ws = self;
            self.face3d.onMessage = ^(NSString *type, NSString *message) {
                [ws emit:type extra:@{ @"message": message ?: @"" }];
            };
        }
        NSError *e = nil;
        if (![self.face3d setModel:model error:&e]) {
            [self.face3d stop]; self.face3d = nil;
            [self fxStateChanged];
            dispatch_async(dispatch_get_main_queue(), ^{ [self fail:command.callbackId message:e.localizedDescription]; });
            return;
        }
        [self fxStateChanged];
        dispatch_async(dispatch_get_main_queue(), ^{ [self ok:command.callbackId]; });
    });
}

- (void)setBeauty:(CDVInvokedUrlCommand *)command {
    NSDictionary *p = [command argumentAtIndex:0 withDefault:@{}];
    if (![p isKindOfClass:NSDictionary.class]) p = @{};
    CGFloat skin = MAX(0, MIN(1, [p[@"skin"] respondsToSelector:@selector(doubleValue)] ? [p[@"skin"] doubleValue] : 0));
    CGFloat makeup = MAX(0, MIN(1, [p[@"makeup"] respondsToSelector:@selector(doubleValue)] ? [p[@"makeup"] doubleValue] : 0));
    dispatch_async(self.videoQueue, ^{
        self.beautyStrength = skin;
        self.makeupStrength = makeup;
        self.lastFaceAnalysis = 0;
        if (skin <= 0 && makeup <= 0) { self.faceSkinMask = nil; self.faceMakeupOverlay = nil; }
        [self fxStateChanged];
        dispatch_async(dispatch_get_main_queue(), ^{ [self ok:command.callbackId]; });
    });
}

// videoQueue : effet ou fond changé -> contexte Core Image si besoin, aperçu filtré affiché ou non
- (void)fxStateChanged {
    BOOL on = self.fxR || self.fxBlur > 0 || self.bgImage || self.beautyStrength > 0 || self.makeupStrength > 0 || self.fbOn || self.dpOn || self.face3d != nil;
    if (on && !self.fxContext) {
        // Valeurs telles quelles (pas de conversion d'espace couleur) : même rendu que le canvas de la page
        NSDictionary *o = @{ kCIContextWorkingColorSpace: [NSNull null],
                             kCIContextOutputColorSpace: [NSNull null],
                             kCIContextCacheIntermediates: @NO };
        id<MTLDevice> dev = MTLCreateSystemDefaultDevice();
        self.fxContext = dev ? [CIContext contextWithMTLDevice:dev options:o] : [CIContext contextWithOptions:o];
    }
    self.fxOn = on;
    dispatch_async(dispatch_get_main_queue(), ^{
        LHSampleView *fv = self.fxView;
        fv.hidden = !on;
        if (!on) [fv.displayLayer flushAndRemoveImage];   // pas de vieille image au prochain effet
    });
}

// setBackground(dataUrl | base64 | null) (1.5.1) : image de fond derrière la personne ; null = retrait.
// iOS 15 minimum (détourage Vision), sinon erreur "BACKGROUND_UNAVAILABLE ...".
- (void)setBackground:(CDVInvokedUrlCommand *)command {
    NSString *s = [command argumentAtIndex:0 withDefault:nil];
    if (![s isKindOfClass:NSString.class] || !s.length) s = nil;
    if (s) {
        if (@available(iOS 15.0, *)) { }
        else { [self fail:command.callbackId message:@"BACKGROUND_UNAVAILABLE iOS 15 requis"]; return; }
    }
    // Décodage hors videoQueue (image jusqu'à 1280 px) : pas d'image caméra perdue
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        CIImage *img = nil;
        if (s) {
            NSRange comma = [s rangeOfString:@","];
            NSString *b64 = ([s hasPrefix:@"data:"] && comma.location != NSNotFound) ? [s substringFromIndex:comma.location + 1] : s;
            NSData *data = [[NSData alloc] initWithBase64EncodedString:b64 options:NSDataBase64DecodingIgnoreUnknownCharacters];
            img = data ? [CIImage imageWithData:data options:@{ kCIImageApplyOrientationProperty: @YES }] : nil;
            if (!img || CGRectIsEmpty(img.extent)) {
                dispatch_async(dispatch_get_main_queue(), ^{ [self fail:command.callbackId message:@"Image de fond invalide"]; });
                return;
            }
            // origine à (0,0) pour le recadrage "cover"
            img = [img imageByApplyingTransform:CGAffineTransformMakeTranslation(-img.extent.origin.x, -img.extent.origin.y)];
        }
        dispatch_async(self.videoQueue, ^{
            self.bgImage = img;
            if (!img) [self resetSegmentation];   // prochain fond : pas de vieux masque, nouvelle sequence Vision
            [self fxStateChanged];
            dispatch_async(dispatch_get_main_queue(), ^{
                NSString *msg = img ? [NSString stringWithFormat:@"fond actif (%.0fx%.0f, détourage Vision)", img.extent.size.width, img.extent.size.height]
                                    : @"fond : aucun";
                NSLog(@"[LiveHost] %@", msg);
                [self emit:@"step" extra:@{ @"message": msg }];
                [self ok:command.callbackId];
            });
        });
    });
}

// videoQueue (ou main) : oublie le masque et la sequence Vision (fond retire, camera arretee).
// Le prochain fond repart d'une sequence neuve : pas de lissage avec les images d'avant
- (void)resetSegmentation {
    @synchronized (self.segQueue) {
        self.segMask = nil;
        self.segMaskSize = CGSizeZero;
    }
    self.bgFitted = nil;
    self.bgFitSource = nil;
    dispatch_async(self.segQueue, ^{
        self.segHandler = nil;
        self.segRequest = nil;
    });
}

// videoQueue : lance le detourage de pb sur segQueue si aucun n'est en cours (resultat -> segMask).
// 2.6.0, comme PluginVideoEffects.swift des appels : meme VNSequenceRequestHandler d'une image a l'autre
// (Vision lisse le masque dans le temps), qualite "balanced" (contours plus propres : cheveux, epaules).
// L'image camera est deja en portrait (videoRotationAngle 90) : pas de redressement a faire.
- (void)requestMaskFor:(CVPixelBufferRef)pb {
    if (@available(iOS 15.0, *)) {
        if (self.segBusy || !pb) return;
        self.segBusy = YES;
        CVPixelBufferRetain(pb);
        CGSize srcSize = CGSizeMake(CVPixelBufferGetWidth(pb), CVPixelBufferGetHeight(pb));
        dispatch_async(self.segQueue, ^{
            @autoreleasepool {
                VNGeneratePersonSegmentationRequest *r = self.segRequest;
                if (!r) {
                    r = [VNGeneratePersonSegmentationRequest new];
                    r.qualityLevel = VNGeneratePersonSegmentationRequestQualityLevelBalanced;
                    r.outputPixelFormat = kCVPixelFormatType_OneComponent8;
                    self.segRequest = r;
                }
                VNSequenceRequestHandler *h = self.segHandler;
                if (!h) {
                    h = [VNSequenceRequestHandler new];
                    self.segHandler = h;
                }
                NSError *e = nil;
                if ([h performRequests:@[r] onCVPixelBuffer:pb error:&e]) {
                    VNPixelBufferObservation *o = r.results.firstObject;
                    if (o.pixelBuffer && self.bgImage) {
                        CIImage *m = [CIImage imageWithCVPixelBuffer:o.pixelBuffer];
                        @synchronized (self.segQueue) {
                            self.segMask = m;
                            self.segMaskSize = srcSize;
                        }
                    }
                } else if (!self.segErrorReported) {
                    self.segErrorReported = YES;
                    NSLog(@"[LiveHost] detourage : %@", e);
                    [self emit:@"error" extra:@{ @"message": [@"Detourage : " stringByAppendingString:e.localizedDescription ?: @"?"] }];
                }
                CVPixelBufferRelease(pb);
                self.segBusy = NO;
            }
        });
    }
}

// videoQueue : dernier masque, seulement s'il vient d'une image de meme taille (camera retournee ou
// autre resolution : masque ignore jusqu'au suivant, au lieu d'une decoupe etiree de travers)
- (CIImage *)currentMaskFor:(CGSize)size {
    @synchronized (self.segQueue) {
        return CGSizeEqualToSize(self.segMaskSize, size) ? self.segMask : nil;
    }
}

// Fond recadre pour couvrir ext (comme le "cover" de la page), centre
- (CIImage *)coverImage:(CIImage *)img to:(CGRect)ext {
    CGSize s = img.extent.size;
    if (s.width <= 0 || s.height <= 0) return img;
    CGFloat k = MAX(ext.size.width / s.width, ext.size.height / s.height);
    CGFloat dx = ext.origin.x + (ext.size.width - s.width * k) / 2, dy = ext.origin.y + (ext.size.height - s.height * k) / 2;
    CGAffineTransform t = CGAffineTransformScale(CGAffineTransformMakeTranslation(dx, dy), k, k);   // p x k + (dx, dy)
    return [[img imageByApplyingTransform:t] imageByCroppingToRect:ext];
}

// videoQueue : fond recadre garde tant que le fond et la taille ne changent pas (2.6.0)
- (CIImage *)fittedBackground:(CIImage *)bg to:(CGRect)ext {
    if (self.bgFitted && self.bgFitSource == bg && CGSizeEqualToSize(self.bgFitSize, ext.size)) return self.bgFitted;
    self.bgFitted = [self coverImage:bg to:ext];
    self.bgFitSource = bg;
    self.bgFitSize = ext.size;
    return self.bgFitted;
}

// videoQueue : image camera filtree (BGRA, meme taille), retenue (+1) ; NULL si aucun effet ou echec.
// 2.6.0 : meme ordre que les appels (PluginVideoEffects.swift) et que le WebGL Android :
// fond -> couleurs (matrice puis luminosite x contraste) -> flou, flou rapporte a un cote de 360 px
- (CGPathRef)pathForFaceRegion:(VNFaceLandmarkRegion2D *)region face:(VNFaceObservation *)face size:(CGSize)size {
    if (!region || region.pointCount < 3) return NULL;
    CGMutablePathRef path = CGPathCreateMutable();
    for (NSUInteger i = 0; i < region.pointCount; i++) {
        CGPoint np = region.normalizedPoints[i];
        CGPoint p = VNImagePointForFaceLandmarkPoint(simd_make_float2((float)np.x, (float)np.y), face.boundingBox,
                                                      (size_t)size.width, (size_t)size.height);
        if (i == 0) CGPathMoveToPoint(path, NULL, p.x, p.y);
        else CGPathAddLineToPoint(path, NULL, p.x, p.y);
    }
    CGPathCloseSubpath(path);
    return path;
}

- (void)updateFaceEffectsForPixelBuffer:(CVPixelBufferRef)pb extent:(CGRect)extent {
    if (self.beautyStrength <= 0 && self.makeupStrength <= 0) return;
    NSTimeInterval now = CACurrentMediaTime();
    if (now - self.lastFaceAnalysis < 0.18) return;
    self.lastFaceAnalysis = now;
    VNDetectFaceLandmarksRequest *request = [VNDetectFaceLandmarksRequest new];
    VNImageRequestHandler *handler = [[VNImageRequestHandler alloc] initWithCVPixelBuffer:pb options:@{}];
    NSError *error = nil;
    if (![handler performRequests:@[request] error:&error]) return;
    VNFaceObservation *face = request.results.firstObject;
    if (!face || !face.landmarks) { self.faceSkinMask = nil; self.faceMakeupOverlay = nil; return; }

    size_t w = (size_t)extent.size.width, h = (size_t)extent.size.height;
    CGColorSpaceRef gray = CGColorSpaceCreateDeviceGray();
    CGContextRef maskCtx = CGBitmapContextCreate(NULL, w, h, 8, 0, gray, 0);
    CGColorSpaceRelease(gray);
    if (maskCtx) {
        CGContextSetFillColorWithColor(maskCtx, CGColorGetConstantColor(kCGColorWhite));
        CGRect b = face.boundingBox;
        CGContextFillEllipseInRect(maskCtx, CGRectMake(b.origin.x * extent.size.width, b.origin.y * extent.size.height,
                                                       b.size.width * extent.size.width, b.size.height * extent.size.height));
        CGContextSetBlendMode(maskCtx, kCGBlendModeClear);
        NSArray *holes = @[face.landmarks.leftEye ?: (id)NSNull.null,
                           face.landmarks.rightEye ?: (id)NSNull.null,
                           face.landmarks.outerLips ?: (id)NSNull.null];
        for (id value in holes) {
            if (value == NSNull.null) continue;
            CGPathRef hole = [self pathForFaceRegion:value face:face size:extent.size];
            if (hole) { CGContextAddPath(maskCtx, hole); CGContextFillPath(maskCtx); CGPathRelease(hole); }
        }
        CGImageRef maskCG = CGBitmapContextCreateImage(maskCtx);
        CGContextRelease(maskCtx);
        if (maskCG) {
            CIImage *mask = [CIImage imageWithCGImage:maskCG];
            self.faceSkinMask = [[[mask imageByClampingToExtent] imageByApplyingFilter:@"CIGaussianBlur"
                withInputParameters:@{ kCIInputRadiusKey: @3.0 }] imageByCroppingToRect:extent];
            CGImageRelease(maskCG);
        }
    }

    CGColorSpaceRef rgb = CGColorSpaceCreateDeviceRGB();
    CGContextRef colorCtx = CGBitmapContextCreate(NULL, w, h, 8, 0, rgb,
        kCGImageAlphaPremultipliedLast | kCGBitmapByteOrder32Big);
    CGColorSpaceRelease(rgb);
    if (!colorCtx) { self.faceMakeupOverlay = nil; return; }
    VNFaceLandmarks2D *landmarks = face.landmarks;
    if (landmarks.outerLips && landmarks.innerLips) {
        CGPathRef outer = [self pathForFaceRegion:landmarks.outerLips face:face size:extent.size];
        CGPathRef inner = [self pathForFaceRegion:landmarks.innerLips face:face size:extent.size];
        if (outer && inner) {
            CGContextSetFillColorWithColor(colorCtx, [UIColor colorWithRed:0.72 green:0.17 blue:0.31 alpha:0.62].CGColor);
            CGContextAddPath(colorCtx, outer); CGContextAddPath(colorCtx, inner); CGContextEOFillPath(colorCtx);
        }
        if (outer) CGPathRelease(outer);
        if (inner) CGPathRelease(inner);
    }
    CGFloat cheekX[2] = { CGRectGetMinX(face.boundingBox) + face.boundingBox.size.width * 0.31,
                          CGRectGetMinX(face.boundingBox) + face.boundingBox.size.width * 0.69 };
    CGFloat cheekY = CGRectGetMinY(face.boundingBox) + face.boundingBox.size.height * 0.38;
    CGFloat radius = face.boundingBox.size.width * extent.size.width * 0.14;
    CGFloat colors[] = { 0.92, 0.28, 0.43, 0.30, 0.92, 0.28, 0.43, 0.0 };
    CGFloat locations[] = { 0, 1 };
    CGColorSpaceRef blushSpace = CGColorSpaceCreateDeviceRGB();
    CGGradientRef blush = CGGradientCreateWithColorComponents(blushSpace, colors, locations, 2);
    CGColorSpaceRelease(blushSpace);
    if (blush) {
        for (int i = 0; i < 2; i++) {
            CGPoint center = CGPointMake(cheekX[i] * extent.size.width, cheekY * extent.size.height);
            CGContextSaveGState(colorCtx); CGContextTranslateCTM(colorCtx, center.x, center.y);
            CGContextScaleCTM(colorCtx, 1, 0.58);
            CGContextDrawRadialGradient(colorCtx, blush, CGPointZero, 0, CGPointZero, radius, 0);
            CGContextRestoreGState(colorCtx);
        }
        CGGradientRelease(blush);
    }
    CGImageRef makeupCG = CGBitmapContextCreateImage(colorCtx);
    CGContextRelease(colorCtx);
    self.faceMakeupOverlay = makeupCG ? [CIImage imageWithCGImage:makeupCG] : nil;
    if (makeupCG) CGImageRelease(makeupCG);
}

- (CVPixelBufferRef)newEffectPixel:(CVPixelBufferRef)pb {
    if (!self.fxOn || !self.fxContext || !pb) return NULL;
    size_t w = CVPixelBufferGetWidth(pb), h = CVPixelBufferGetHeight(pb);
    if (!self.fxPool || self.fxPoolW != w || self.fxPoolH != h) {   // 1re image ou camera retournee
        if (self.fxPool) { CVPixelBufferPoolRelease(self.fxPool); self.fxPool = NULL; }
        NSDictionary *attrs = @{ (id)kCVPixelBufferPixelFormatTypeKey: @(kCVPixelFormatType_32BGRA),
                                 (id)kCVPixelBufferWidthKey: @(w),
                                 (id)kCVPixelBufferHeightKey: @(h),
                                 (id)kCVPixelBufferIOSurfacePropertiesKey: @{},
                                 (id)kCVPixelBufferMetalCompatibilityKey: @YES };
        CVPixelBufferPoolRef pool = NULL;
        if (CVPixelBufferPoolCreate(kCFAllocatorDefault, NULL, (__bridge CFDictionaryRef)attrs, &pool) != kCVReturnSuccess) return NULL;
        self.fxPool = pool;
        self.fxPoolW = w;
        self.fxPoolH = h;
    }

    CIImage *img = [CIImage imageWithCVPixelBuffer:pb];
    CGRect ext = img.extent;
    [self updateFaceEffectsForPixelBuffer:pb extent:ext];
    // 1. Fond : personne (masque) sur le fond ; tant qu'aucun masque valable n'est pret, image camera telle quelle
    CIImage *bg = self.bgImage;
    if (bg) {
        [self requestMaskFor:pb];
        CIImage *mask = [self currentMaskFor:ext.size];
        CGRect me = mask ? mask.extent : CGRectZero;
        if (me.size.width > 0 && me.size.height > 0) {
            CIImage *m = [mask imageByApplyingTransform:CGAffineTransformMakeScale(ext.size.width / me.size.width,
                                                                                  ext.size.height / me.size.height)];
            img = [[img imageByApplyingFilter:@"CIBlendWithMask" withInputParameters:@{
                kCIInputBackgroundImageKey: [self fittedBackground:bg to:ext],
                kCIInputMaskImageKey: m }] imageByCroppingToRect:ext];
        }
    } else if (self.bgFitted) {
        self.bgFitted = nil;
        self.bgFitSource = nil;
    }
    // 2. Couleurs
    if (self.fxR) {
        CIVector *alpha = [CIVector vectorWithX:0 Y:0 Z:0 W:1];
        img = [img imageByApplyingFilter:@"CIColorMatrix" withInputParameters:@{
            @"inputRVector": self.fxR, @"inputGVector": self.fxG, @"inputBVector": self.fxB,
            @"inputAVector": alpha, @"inputBiasVector": self.fxBias }];
        // la page borne a 0..255 entre la matrice et luminosite x contraste
        img = [img imageByApplyingFilter:@"CIColorClamp" withInputParameters:@{
            @"inputMinComponents": [CIVector vectorWithX:0 Y:0 Z:0 W:0],
            @"inputMaxComponents": [CIVector vectorWithX:1 Y:1 Z:1 W:1] }];
        if (self.fxScale != 1 || self.fxOffset != 0) {
            CGFloat k = self.fxScale, o = self.fxOffset;
            img = [[img imageByApplyingFilter:@"CIColorMatrix" withInputParameters:@{
                @"inputRVector": [CIVector vectorWithX:k Y:0 Z:0 W:0],
                @"inputGVector": [CIVector vectorWithX:0 Y:k Z:0 W:0],
                @"inputBVector": [CIVector vectorWithX:0 Y:0 Z:k W:0],
                @"inputAVector": alpha,
                @"inputBiasVector": [CIVector vectorWithX:o Y:o Z:o W:0] }]
                imageByApplyingFilter:@"CIColorClamp" withInputParameters:@{
                @"inputMinComponents": [CIVector vectorWithX:0 Y:0 Z:0 W:0],
                @"inputMaxComponents": [CIVector vectorWithX:1 Y:1 Z:1 W:1] }];
        }
    }
    if (self.beautyStrength > 0 && self.faceSkinMask) {
        CIImage *soft = [img imageByApplyingFilter:@"CINoiseReduction" withInputParameters:@{
            @"inputNoiseLevel": @(0.015 + self.beautyStrength * 0.075), @"inputSharpness": @0.45 }];
        img = [[soft imageByApplyingFilter:@"CIBlendWithMask" withInputParameters:@{
            kCIInputBackgroundImageKey: img, kCIInputMaskImageKey: self.faceSkinMask }]
            imageByCroppingToRect:ext];
    }
    if (self.makeupStrength > 0 && self.faceMakeupOverlay) {
        CIImage *overlay = [self.faceMakeupOverlay imageByApplyingFilter:@"CIColorMatrix" withInputParameters:@{
            @"inputAVector": [CIVector vectorWithX:0 Y:0 Z:0 W:self.makeupStrength] }];
        img = [[overlay imageByApplyingFilter:@"CISourceOverCompositing" withInputParameters:@{
            kCIInputBackgroundImageKey: img }] imageByCroppingToRect:ext];
    }
    // 3. Flou (Reve, Flou) : px CSS de la page rapportes a un cote de 360 px (comme les appels et le WebGL)
    if (self.fxBlur > 0) {
        CGFloat radius = self.fxBlur * (CGFloat)MIN(w, h) / 360.0;
        img = [[[img imageByClampingToExtent] imageByApplyingFilter:@"CIGaussianBlur"
                                                withInputParameters:@{ kCIInputRadiusKey: @(radius) }]
               imageByCroppingToRect:ext];
    }

    CVPixelBufferRef out = NULL;
    if (CVPixelBufferPoolCreatePixelBuffer(kCFAllocatorDefault, self.fxPool, &out) != kCVReturnSuccess) return NULL;
    [self.fxContext render:img toCVPixelBuffer:out bounds:ext colorSpace:nil];
    return out;
}

#pragma mark - Pilotage par la page (1.4.0)

// configure({ pip: false }) : aucun PiP streamer, et l'aperçu ne passe jamais au-dessus
// de la WebView au moment du swipe (il reste toujours SOUS la page).
// configure({ pip: true }) (1.4.1) : PiP préparé tout de suite si l'aperçu existe déjà ;
// il ne démarre au swipe que pendant le live (jamais sur l'écran de départ).
- (void)configure:(CDVInvokedUrlCommand *)command {
    NSDictionary *o = [command argumentAtIndex:0 withDefault:@{}];
    if (![o isKindOfClass:NSDictionary.class]) o = @{};
    dispatch_async(dispatch_get_main_queue(), ^{
        id pipOpt = o[@"pip"];
        if ([pipOpt respondsToSelector:@selector(boolValue)]) {   // ignore NSNull
            self.pipEnabled = [pipOpt boolValue];
            if (!self.pipEnabled) [self teardownPip];
            else if (self.container) {
                [self setupPip];
                if (@available(iOS 14.2, *)) self.pip.canStartPictureInPictureAutomaticallyFromInline = self.live;
            }
        }
        NSLog(@"[LiveHost] configure pip=%d", self.pipEnabled);
        [self emit:@"step" extra:@{ @"message": [NSString stringWithFormat:@"configure : PiP %@", self.pipEnabled ? @"activé" : @"désactivé"] }];
        [self ok:command.callbackId];
    });
}

// Envoie un message texte (JSON) sur le WebSocket du live : metadata, ping, end_stream…
- (void)sendText:(CDVInvokedUrlCommand *)command {
    NSString *text = [command argumentAtIndex:0 withDefault:@""];
    NSURLSessionWebSocketTask *task = self.wsTask;
    if (!task || !self.wsOpen || ![text isKindOfClass:NSString.class]) {
        [self fail:command.callbackId message:@"WebSocket fermé"];
        return;
    }
    __weak LiveHost *weakSelf = self;
    NSString *cb = command.callbackId;
    [task sendMessage:[[NSURLSessionWebSocketMessage alloc] initWithString:text] completionHandler:^(NSError *e) {
        dispatch_async(dispatch_get_main_queue(), ^{
            if (e) { NSLog(@"[LiveHost] sendText: %@", e); [weakSelf fail:cb message:e.localizedDescription]; }
            else [weakSelf ok:cb];
        });
    }];
}

// Lance (ou relance après reconnect) l'envoi vidéo : nouvel encodeur = nouvel en-tête MP4,
// indispensable car le serveur démarre un ffmpeg neuf à chaque metadata.
- (void)startEncoding:(CDVInvokedUrlCommand *)command {
    if (!self.live || !self.wsOpen) { [self fail:command.callbackId message:@"WebSocket fermé"]; return; }
    dispatch_async(self.videoQueue, ^{
        [self dropWriter];
        self.segmentsSent = 0;
        self.encoding = YES;
        dispatch_async(dispatch_get_main_queue(), ^{
            [self emit:@"step" extra:@{ @"message": @"envoi vidéo démarré (nouvel encodeur)" }];
            [self ok:command.callbackId];
        });
    });
}

// 2.0.0 : le serveur fabrique la grille du live (mélangeur serveur, à partir de la salle mediasoup).
// Plus d'encodage ni d'envoi : caméra, micro, salle, aperçu et PiP continuent. startEncoding pour reprendre.
- (void)stopEncoding:(CDVInvokedUrlCommand *)command {
    dispatch_async(self.videoQueue, ^{
        self.encoding = NO;
        [self dropWriter];
        dispatch_async(dispatch_get_main_queue(), ^{
            [self emit:@"step" extra:@{ @"message": @"envoi vidéo arrêté (grille faite par le serveur)" }];
            [self ok:command.callbackId];
        });
    });
}

// Coupure réseau en mode piloté : rouvre un WebSocket (même URL si url vide) SANS couper
// caméra / micro. ok() à l'ouverture ; la page renvoie alors metadata puis startEncoding.
- (void)reconnect:(CDVInvokedUrlCommand *)command {
    NSString *urlString = [command argumentAtIndex:0 withDefault:@""];
    NSURL *url = urlString.length ? [NSURL URLWithString:urlString] : self.wsURL;
    if (!self.live) { [self fail:command.callbackId message:@"Pas en live"]; return; }
    if (!url) { [self fail:command.callbackId message:@"URL WebSocket invalide"]; return; }
    if (self.startLiveCallbackId) { [self fail:command.callbackId message:@"Connexion déjà en cours"]; return; }
    NSLog(@"[LiveHost] reconnect → %@", url);
    [self emit:@"step" extra:@{ @"message": @"reconnexion WebSocket…" }];
    [self closeSocketQuietly];
    self.startLiveCallbackId = command.callbackId;
    self.pendingIsReconnect = YES;     // un échec ne coupera pas caméra / micro (failStartLive)
    self.wsURL = url;
    [self openSocket:url];
    NSURLSessionWebSocketTask *task = self.wsTask;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 8 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
        if (self.live && self.wsTask == task && !self.wsOpen && self.startLiveCallbackId) [self failStartLive:@"Timeout serveur"];
    });
}

// Quitter la page live : arrête le live, la caméra et retire l'aperçu natif
- (void)stopPreview:(CDVInvokedUrlCommand *)command {
    dispatch_async(dispatch_get_main_queue(), ^{
        [self stopEverything];
        NSLog(@"[LiveHost] stopPreview : caméra arrêtée");
        [self ok:command.callbackId];
    });
}

#pragma mark - Session audio

- (BOOL)activateRecordingAudioSession:(NSError **)err {
    AVAudioSession *s = AVAudioSession.sharedInstance;
    // 1.7.2 : avec des invités (annulation d'écho) mode VideoChat. En VideoRecording, iOS reconfigure
    // le son a chaque demarrage du moteur -> boucle "micro arrete / micro relance".
    NSString *mode = [self wantVoiceProcessing] ? AVAudioSessionModeVideoChat : AVAudioSessionModeVideoRecording;
    // MixWithOthers (1.4.5) : sinon la musique jouee par la page (session WebKit) interrompt le micro
    AVAudioSessionCategoryOptions opts = AVAudioSessionCategoryOptionDefaultToSpeaker | AVAudioSessionCategoryOptionMixWithOthers;
    // Deja bon : on n'y touche pas (chaque setCategory relance une reconfiguration du son)
    BOOL same = [s.category isEqualToString:AVAudioSessionCategoryPlayAndRecord] && [s.mode isEqualToString:mode]
                && (s.categoryOptions & opts) == opts;
    if (!same && ![s setCategory:AVAudioSessionCategoryPlayAndRecord mode:mode options:opts error:err]) return NO;
    // 1.5.2 : iOS coupe l'haptique pendant l'enregistrement micro, on l'autorise
    if (@available(iOS 13.0, *)) {
        [s setAllowHapticsAndSystemSoundsDuringRecording:YES error:nil];
    }
    return [s setActive:YES error:err];
}

- (void)restorePlaybackAudioSession {
    AVAudioSession *s = AVAudioSession.sharedInstance;
    [s setCategory:AVAudioSessionCategoryPlayback mode:AVAudioSessionModeMoviePlayback options:0 error:nil];
    [s setActive:YES error:nil];
}

#pragma mark - Garde du son (1.4.4)

// N'importe quel thread
- (void)audioRouteChanged:(NSNotification *)n {
    NSUInteger reason = [n.userInfo[AVAudioSessionRouteChangeReasonKey] unsignedIntegerValue];
    NSString *cat = AVAudioSession.sharedInstance.category;
    if (![self mediaActive]) return;
    NSLog(@"[LiveHost] son : route changee (raison %lu, categorie %@)", (unsigned long)reason, cat);
    if (![cat isEqualToString:AVAudioSessionCategoryPlayAndRecord]) {
        [self scheduleAudioRepair:[NSString stringWithFormat:@"session audio changee (%@, raison %lu)", cat, (unsigned long)reason]];
    }
}

- (void)audioInterrupted:(NSNotification *)n {
    if (![self mediaActive]) return;
    NSUInteger type = [n.userInfo[AVAudioSessionInterruptionTypeKey] unsignedIntegerValue];
    if (type == AVAudioSessionInterruptionTypeBegan) {
        // Musique de la page, autre app... : on reprend tout de suite la session (melangeable) et le micro.
        // Moteur arrete ici : il peut encore se dire "en marche" sans plus rien recevoir.
        dispatch_async(dispatch_get_main_queue(), ^{ if ([self mediaActive]) [self stopAudioEngine]; });
        [self scheduleAudioRepair:@"interruption audio (micro coupe, silence envoye, relance du micro)"];
    } else {
        [self scheduleAudioRepair:@"fin d'interruption audio"];
    }
}

// iOS arrete le moteur audio a chaque changement de configuration (categorie, route, frequence)
- (void)audioEngineConfigChanged:(NSNotification *)n {
    if (![self mediaActive] || n.object != self.engine) return;
    dispatch_async(dispatch_get_main_queue(), ^{
        // 1.7.2 : en boucle (5 fois en 15 s) avec l'annulation d'écho -> on la coupe, le micro reste stable
        double now = CACurrentMediaTime();
        if (now - self.configChangeSince > 15) { self.configChangeSince = now; self.configChangeCount = 0; }
        if (++self.configChangeCount >= 5 && self.voiceProcessing && !self.voiceBlocked) {
            self.voiceBlocked = YES;
            [self emit:@"step" extra:@{ @"message": @"son : annulation d'écho coupée (iOS relançait le micro en boucle)" }];
        }
    });
    [self scheduleAudioRepair:@"micro arrete par iOS (configuration audio changee)"];
}

// Annulation d'écho : avec des invités, sauf si elle fait boucler le micro (1.7.2)
- (BOOL)wantVoiceProcessing {
    return [self withOthers] && !self.voiceBlocked;
}

- (void)scheduleAudioRepair:(NSString *)why {
    dispatch_async(dispatch_get_main_queue(), ^{
        if (![self mediaActive] || self.audioRepairPending) return;
        self.audioRepairPending = YES;
        NSLog(@"[LiveHost] son : %@", why);
        [self emit:@"step" extra:@{ @"message": [@"son : " stringByAppendingString:why] }];
        // Petit delai : WebKit finit ses changements avant qu'on reprenne la session
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(0.3 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
            self.audioRepairPending = NO;
            if ([self mediaActive]) [self repairAudio];
        });
    });
}

// Sur main : PlayAndRecord + micro relance. La musique de la page continue (meme app).
- (void)repairAudio {
    AVAudioSession *s = AVAudioSession.sharedInstance;
    BOOL catOK = [s.category isEqualToString:AVAudioSessionCategoryPlayAndRecord];
    if (catOK && self.engine.isRunning) { self.audioRepairTries = 0; return; }   // rien a reparer
    NSError *err = nil;
    // 1.8.0 : d'abord relancer le MEME moteur. En recreer un rallume l'annulation d'écho, ce qui
    // reconfigure le son et arrête de nouveau le moteur (boucle "micro arrete / micro relance").
    if (catOK && self.engine && [self.engine startAndReturnError:&err]) {
        self.audioRepairTries = 0;
        [self emit:@"step" extra:@{ @"message": @"son : micro relance (meme moteur)" }];
        return;
    }
    err = nil;
    if (![self activateRecordingAudioSession:&err]) {
        NSLog(@"[LiveHost] son : session audio non reprise : %@", err);
    }
    [self stopAudioEngine];
    err = nil;
    if ([self startAudioEngine:&err]) {
        self.audioRepairTries = 0;
        NSString *msg = [NSString stringWithFormat:@"son : micro relance (%@, %.0f Hz)", s.category, self.audioFormat.sampleRate];
        NSLog(@"[LiveHost] %@", msg);
        [self emit:@"step" extra:@{ @"message": msg }];
        return;
    }
    // Echec : nouvel essai (le silence garde le live en attendant)
    self.audioRepairTries++;
    NSString *msg = [NSString stringWithFormat:@"son : micro non relance (essai %lu) : %@",
                     (unsigned long)self.audioRepairTries, err.localizedDescription ?: @"?"];
    NSLog(@"[LiveHost] %@", msg);
    [self emit:@"step" extra:@{ @"message": msg }];
    if (self.audioRepairTries < 30) {
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(1.0 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
            if ([self mediaActive]) [self repairAudio];
        });
    }
}

// Avec des invités (1.6.0) : annulation d'écho iOS + leur son dans le haut-parleur du streamer.
// Décidé ici pour que la réparation du micro (repairAudio) relance toujours le bon mode.
- (BOOL)startAudioEngine:(NSError **)err {
    BOOL voice = [self wantVoiceProcessing];
    AVAudioEngine *engine = [AVAudioEngine new];
    AVAudioInputNode *input = engine.inputNode;
    if (voice) {
        NSError *ve = nil;
        if (![input setVoiceProcessingEnabled:YES error:&ve]) NSLog(@"[LiveHost] annulation d'écho : %@", ve);
    }
    // Voix des invités dans le haut-parleur : avec des invités, même si l'annulation d'écho a été
    // coupée (1.8.0 : sinon le streamer ne les entendait plus du tout)
    if ([self withOthers]) {
        __weak LiveHost *weakSelf = self;
        AVAudioSourceNode *speaker = [[AVAudioSourceNode alloc] initWithFormat:self.mixFormat
            renderBlock:^OSStatus(BOOL *isSilence, const AudioTimeStamp *ts, AVAudioFrameCount frames, AudioBufferList *out) {
                LiveHost *s = weakSelf;
                float *d = out->mBuffers[0].mData;
                int got = s ? LHRingPop(&s->_spkRing, d, (int)frames) : 0;
                if (got < (int)frames) memset(d + got, 0, (frames - got) * sizeof(float));
                return noErr;
            }];
        [engine attachNode:speaker];
        [engine connect:speaker to:engine.mainMixerNode format:self.mixFormat];
    }
    AVAudioFormat *fmt = [input outputFormatForBus:0];
    if (fmt.sampleRate <= 0 || fmt.channelCount == 0) {
        if (err) *err = [NSError errorWithDomain:@"LiveHost" code:1 userInfo:@{ NSLocalizedDescriptionKey: @"Micro indisponible" }];
        return NO;
    }
    __weak LiveHost *weakSelf = self;
    [input installTapOnBus:0 bufferSize:1024 format:fmt block:^(AVAudioPCMBuffer *buf, AVAudioTime *when) {
        [weakSelf handleAudio:buf time:when];
    }];
    [engine prepare];
    if (![engine startAndReturnError:err]) {
        [input removeTapOnBus:0];
        return NO;
    }
    self.engine = engine;
    self.audioFormat = fmt;
    self.voiceProcessing = voice;
    return YES;
}

- (void)stopAudioEngine {
    if (!self.engine) return;
    [self.engine.inputNode removeTapOnBus:0];
    [self.engine stop];
    self.engine = nil;
    self.voiceProcessing = NO;
}

// Sur main (1.6.0) : 1er invité / plus d'invité -> micro relancé avec ou sans annulation d'écho.
// Le format du micro peut changer : l'encodeur garde le sien (conversion dans pcmForWriter).
- (void)updateAudioForGuests {
    if (![self withOthers]) self.voiceBlocked = NO;   // prochain invité : on réessaie l'annulation d'écho
    BOOL want = [self wantVoiceProcessing];
    if (![self mediaActive] || !self.engine || want == self.voiceProcessing) return;
    [self stopAudioEngine];
    LHRingClear(&_spkRing);
    NSError *err = nil;
    [self activateRecordingAudioSession:nil];   // bon mode (VideoChat / VideoRecording) avant le moteur
    if ([self startAudioEngine:&err]) {
        [self emit:@"step" extra:@{ @"message": want ? @"son : mode invités (annulation d'écho)" : @"son : mode seul" }];
    } else {
        NSLog(@"[LiveHost] micro (invités=%d) : %@", want, err);
        [self scheduleAudioRepair:[@"micro non relancé (invités) : " stringByAppendingString:err.localizedDescription ?: @"?"]];
    }
}

#pragma mark - Live

// metadata (2e argument) :
//  - JSON non vide : mode historique (mylive.js) -> le plugin envoie metadata puis la vidéo tout seul,
//    et arrête tout le live à la première coupure du WebSocket.
//  - vide / null   : mode piloté par la page (1.4.0) -> rien n'est envoyé automatiquement :
//    la page envoie metadata (sendText) puis startEncoding ; une coupure émet 'closed' (avec code)
//    sans couper caméra / micro, la page appelle reconnect() ou stopLive().
- (void)startLive:(CDVInvokedUrlCommand *)command {
    NSString *urlString = [command argumentAtIndex:0];
    id metaArg = [command argumentAtIndex:1 withDefault:@""];
    NSString *meta = [metaArg isKindOfClass:NSString.class] ? metaArg : @"";

    if (@available(iOS 15.0, *)) { } else { [self fail:command.callbackId message:@"iOS 15 minimum"]; return; }
    NSURL *url = urlString.length ? [NSURL URLWithString:urlString] : nil;
    if (!url) { [self fail:command.callbackId message:@"URL WebSocket invalide"]; return; }
    if (!self.session) { [self fail:command.callbackId message:@"Aperçu non démarré"]; return; }
    if (self.live) { [self fail:command.callbackId message:@"Déjà en live"]; return; }

    self.manual = (meta.length == 0 || [meta isEqualToString:@"{}"] || [meta isEqualToString:@"null"]);
    NSLog(@"[LiveHost] startLive → %@ (mode %@)", urlString, self.manual ? @"piloté" : @"auto");
    [self emit:@"step" extra:@{ @"message": self.manual ? @"startLive reçu (mode piloté par la page)" : @"startLive reçu" }];
    NSError *err = nil;
    if (![self activateRecordingAudioSession:&err]) {
        [self fail:command.callbackId message:[@"Audio : " stringByAppendingString:err.localizedDescription ?: @"?"]];
        return;
    }
    if (![self startAudioEngine:&err]) {
        [self fail:command.callbackId message:[@"Micro : " stringByAppendingString:err.localizedDescription ?: @"?"]];
        [self restorePlaybackAudioSession];
        return;
    }

    [self emit:@"step" extra:@{ @"message": @"micro OK, connexion WebSocket…" }];
    self.metadata = self.manual ? nil : meta;
    self.mixAnchor = kCMTimeInvalid;
    self.mixSamples = 0;
    LHRingClear(&_micRing);
    LHRingClear(&_spkRing);
    self.startLiveCallbackId = command.callbackId;
    self.pendingIsReconnect = NO;
    self.segmentsSent = 0;
    self.wsOpen = NO;
    self.encoding = !self.manual;          // mode piloté : attend startEncoding
    self.live = YES;
    self.wsURL = url;
    dispatch_sync(self.videoQueue, ^{ [self resetWriter]; });

    [self openSocket:url];
    [self startFillerTimer];
    if (self.pipEnabled) { if (@available(iOS 14.2, *)) self.pip.canStartPictureInPictureAutomaticallyFromInline = YES; }

    NSURLSessionWebSocketTask *task = self.wsTask;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 8 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
        if (self.live && self.wsTask == task && !self.wsOpen && self.startLiveCallbackId) [self failStartLive:@"Timeout serveur"];
    });
}

// Sur main : nouvelle session + nouvelle tâche WebSocket
- (void)openSocket:(NSURL *)url {
    self.wsOpen = NO;
    self.urlSession = [NSURLSession sessionWithConfiguration:NSURLSessionConfiguration.defaultSessionConfiguration
                                                    delegate:self delegateQueue:nil];
    self.wsTask = [self.urlSession webSocketTaskWithURL:url];
    self.wsTask.maximumMessageSize = 16 * 1024 * 1024;
    [self.wsTask resume];
    [self receiveLoop];
}

// Sur main : ferme le WebSocket courant sans rien émettre (reconnect / arrêt). Caméra et micro intacts.
- (void)closeSocketQuietly {
    self.wsOpen = NO;
    self.encoding = NO;
    NSURLSessionWebSocketTask *t = self.wsTask;
    NSURLSession *s = self.urlSession;
    self.wsTask = nil;           // les délégués ignorent désormais cette tâche
    self.urlSession = nil;
    [t cancelWithCloseCode:NSURLSessionWebSocketCloseCodeNormalClosure reason:nil];
    [s finishTasksAndInvalidate];
    dispatch_async(self.videoQueue, ^{ [self dropWriter]; });
}

- (void)failStartLive:(NSString *)why {
    NSString *cb = self.startLiveCallbackId;
    self.startLiveCallbackId = nil;
    if (self.pendingIsReconnect) {
        // Échec d'une reconnexion : on garde caméra / micro, la page réessaie ou arrête
        self.pendingIsReconnect = NO;
        [self closeSocketQuietly];
    } else {
        [self stopLiveInternal];
    }
    if (cb) [self fail:cb message:why];
}

- (void)stopLive:(CDVInvokedUrlCommand *)command {
    [self stopLiveInternal];
    [self ok:command.callbackId];
}

// Sur main
- (void)stopLiveInternal {
    if (!self.live) return;
    self.live = NO;
    self.wsOpen = NO;
    self.encoding = NO;
    self.pendingIsReconnect = NO;
    self.gridPlan = nil;                                   // 2.3.0 : la page renverra ses cases au prochain live
    self.gridForced = NO;
    self.gridBgGen++;                                      // 2.8.0 : fond du live oublie (degrade au prochain live)
    self.gridBgImage = nil;
    [self removeAllGuests];

    if (self.pip.isPictureInPictureActive) [self.pip stopPictureInPicture];
    if (@available(iOS 14.2, *)) self.pip.canStartPictureInPictureAutomaticallyFromInline = NO;
    [self stopFillerTimer];
    [self stopAudioEngine];

    dispatch_async(self.videoQueue, ^{ [self dropWriter]; });

    NSURLSessionWebSocketTask *t = self.wsTask;
    self.wsTask = nil;
    [t cancelWithCloseCode:NSURLSessionWebSocketCloseCodeNormalClosure reason:nil];
    [self.urlSession finishTasksAndInvalidate];
    self.urlSession = nil;

    [self restorePlaybackAudioSession];
}

- (void)setMicEnabled:(CDVInvokedUrlCommand *)command {
    self.micOn = [[command argumentAtIndex:0 withDefault:@YES] boolValue];
}

- (void)setCameraEnabled:(CDVInvokedUrlCommand *)command {
    self.camOn = [[command argumentAtIndex:0 withDefault:@YES] boolValue];
    BOOL on = self.camOn;
    dispatch_async(dispatch_get_main_queue(), ^{
        LHSampleView *ov = self.offView;
        ov.hidden = on;
        if (on) [ov.displayLayer flushAndRemoveImage];   // pas de vieille image à la prochaine coupure
    });
    // image tout de suite (sans attendre la prochaine image caméra)
    if (!on) dispatch_async(self.videoQueue, ^{
        [self enqueue:[self camOffFrame] on:self.offView at:CMClockGetTime(CMClockGetHostTimeClock())];
    });
}

// setCameraOffImage(dataUrl | base64 | null) (1.5.4) : image envoyée quand la caméra est coupée
// (setCameraEnabled false) au lieu du noir ; null = retour au noir. Gardée d'un live à l'autre.
// La page envoie une image déjà composée en 480x854 : ici on la convertit une seule fois au format
// de l'encodeur, puis chaque image "caméra coupée" réutilise ce même buffer (comme le noir)
- (void)setCameraOffImage:(CDVInvokedUrlCommand *)command {
    NSString *s = [command argumentAtIndex:0 withDefault:nil];
    if (![s isKindOfClass:NSString.class] || !s.length) s = nil;
    // Décodage hors videoQueue : pas d'image caméra perdue
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        CVPixelBufferRef pb = NULL;
        if (s) {
            NSRange comma = [s rangeOfString:@","];
            NSString *b64 = ([s hasPrefix:@"data:"] && comma.location != NSNotFound) ? [s substringFromIndex:comma.location + 1] : s;
            NSData *data = [[NSData alloc] initWithBase64EncodedString:b64 options:NSDataBase64DecodingIgnoreUnknownCharacters];
            CIImage *img = data ? [CIImage imageWithData:data options:@{ kCIImageApplyOrientationProperty: @YES }] : nil;
            if (img && !CGRectIsEmpty(img.extent)) pb = [self newOutPixelFromImage:img];
            if (!pb) {
                dispatch_async(dispatch_get_main_queue(), ^{ [self fail:command.callbackId message:@"Image camera coupee invalide"]; });
                return;
            }
        }
        dispatch_async(self.videoQueue, ^{
            if (self.offPixel) CVPixelBufferRelease(self.offPixel);
            self.offPixel = pb;   // deja retenu (Create)
            dispatch_async(dispatch_get_main_queue(), ^{
                NSString *msg = pb ? @"camera coupee : image de la page prete" : @"camera coupee : noir";
                NSLog(@"[LiveHost] %@", msg);
                [self emit:@"step" extra:@{ @"message": msg }];
                [self ok:command.callbackId];
            });
        });
    });
}

// Image quelconque -> buffer du format de l'encodeur (480x854, 420v), recadrée "cover" et centrée.
// Retenu (+1) : à libérer par l'appelant
- (CVPixelBufferRef)newOutPixelFromImage:(CIImage *)img {
    CVPixelBufferRef pb = NULL;
    NSDictionary *attrs = @{ (id)kCVPixelBufferIOSurfacePropertiesKey: @{} };
    if (CVPixelBufferCreate(kCFAllocatorDefault, kOutW, kOutH, kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
                            (__bridge CFDictionaryRef)attrs, &pb) != kCVReturnSuccess) return NULL;
    CGRect e = img.extent;
    CGFloat k = MAX(kOutW / e.size.width, kOutH / e.size.height);
    img = [img imageByApplyingTransform:CGAffineTransformMakeScale(k, k)];
    e = img.extent;
    img = [img imageByApplyingTransform:CGAffineTransformMakeTranslation(-e.origin.x - (e.size.width - kOutW) / 2,
                                                                         -e.origin.y - (e.size.height - kOutH) / 2)];
    CIContext *ctx = [CIContext contextWithOptions:@{ kCIContextCacheIntermediates: @NO }];
    CGColorSpaceRef cs = CGColorSpaceCreateDeviceRGB();
    [ctx render:img toCVPixelBuffer:pb bounds:CGRectMake(0, 0, kOutW, kOutH) colorSpace:cs];
    CGColorSpaceRelease(cs);
    return pb;
}

#pragma mark - WebSocket

- (void)receiveLoop {
    NSURLSessionWebSocketTask *task = self.wsTask;
    __weak LiveHost *weakSelf = self;
    [task receiveMessageWithCompletionHandler:^(NSURLSessionWebSocketMessage *msg, NSError *error) {
        LiveHost *s = weakSelf;
        if (!s || task != s.wsTask || error) return;
        if (msg.type == NSURLSessionWebSocketMessageTypeString && msg.string) {
            [s emit:@"message" extra:@{ @"data": msg.string }];
        }
        [s receiveLoop];
    }];
}

- (void)URLSession:(NSURLSession *)session webSocketTask:(NSURLSessionWebSocketTask *)task
        didOpenWithProtocol:(NSString *)protocol {
    dispatch_async(dispatch_get_main_queue(), ^{
        if (task != self.wsTask) return;
        // Mode historique : 1) métadonnées (même JSON que la version JS), 2) le flux binaire suivra.
        // Mode piloté : la page envoie elle-même ses messages (sendText) puis startEncoding.
        if (!self.manual && self.metadata.length) {
            [task sendMessage:[[NSURLSessionWebSocketMessage alloc] initWithString:self.metadata]
            completionHandler:^(NSError *e) { if (e) NSLog(@"[LiveHost] metadata: %@", e); }];
        }
        self.wsOpen = YES;
        BOOL wasReconnect = self.pendingIsReconnect;
        self.pendingIsReconnect = NO;
        [self emit:@"connected" extra:@{ @"message": wasReconnect ? @"reconnexion" : @"connexion" }];
        if (self.startLiveCallbackId) { [self ok:self.startLiveCallbackId]; self.startLiveCallbackId = nil; }
    });
}

- (void)URLSession:(NSURLSession *)session webSocketTask:(NSURLSessionWebSocketTask *)task
  didCloseWithCode:(NSURLSessionWebSocketCloseCode)closeCode reason:(NSData *)reason {
    NSString *r = reason.length ? [[NSString alloc] initWithData:reason encoding:NSUTF8StringEncoding] : nil;
    NSString *why = [NSString stringWithFormat:@"fermé par le serveur (code %ld)%@", (long)closeCode,
                     r.length ? [@" " stringByAppendingString:r] : @""];
    [self socketEnded:why code:(NSInteger)closeCode task:task];
}

- (void)URLSession:(NSURLSession *)session task:(NSURLSessionTask *)task didCompleteWithError:(NSError *)error {
    if (!error) return;
    [self socketEnded:error.localizedDescription code:1006 task:task];
}

- (void)socketEnded:(NSString *)why code:(NSInteger)code task:(NSURLSessionTask *)task {
    dispatch_async(dispatch_get_main_queue(), ^{
        if (task != self.wsTask) return;       // ancienne tâche (reconnect / arrêt) : ignorée
        if (self.startLiveCallbackId) { [self failStartLive:why]; return; }
        if (!self.live) return;
        NSLog(@"[LiveHost] WebSocket terminé : %@", why);
        if (self.manual) {
            // Caméra / micro gardés : la page décide (reconnect ou stopLive)
            [self closeSocketQuietly];
            [self emit:@"closed" extra:@{ @"message": why ?: @"", @"code": @(code) }];
            return;
        }
        [self emit:@"closed" extra:@{ @"message": why ?: @"", @"code": @(code) }];
        [self stopLiveInternal];
    });
}

#pragma mark - Encodage (videoQueue)

- (void)resetWriter {
    self.writer = nil;
    self.videoIn = nil;
    self.audioIn = nil;
    self.adaptor = nil;
    self.writing = NO;
    self.writerErrorReported = NO;
    self.lastVideoPTS = kCMTimeInvalid;
    self.writerPCMFormat = nil;
    self.audioConverter = nil;
    self.audioEnd = kCMTimeInvalid;
    self.silenceChunks = 0;
}

// videoQueue : abandonne l'encodeur en cours (ses derniers segments sont ignorés car
// writer != self.writer). Le prochain appendPixel en recrée un -> nouvel en-tête MP4.
- (void)dropWriter {
    AVAssetWriter *w = self.writer;
    [self resetWriter];
    if (w.status == AVAssetWriterStatusWriting) {
        for (AVAssetWriterInput *i in w.inputs) [i markAsFinished];
        [w finishWritingWithCompletionHandler:^{}];
    }
}

- (BOOL)setupWriterAt:(CMTime)start {
    if (@available(iOS 14.0, *)) {
        AVAssetWriter *w = [[AVAssetWriter alloc] initWithContentType:UTTypeMPEG4Movie];
        w.outputFileTypeProfile = AVFileTypeProfileMPEG4AppleHLS;      // MP4 fragmenté : init + fragments
        w.preferredOutputSegmentInterval = CMTimeMakeWithSeconds(1.0, 1000);
        w.initialSegmentStartTime = start;
        w.delegate = self;

        NSDictionary *vs = @{
            AVVideoCodecKey: AVVideoCodecTypeH264,
            AVVideoWidthKey: @(kOutW),
            AVVideoHeightKey: @(kOutH),
            AVVideoScalingModeKey: AVVideoScalingModeResizeAspectFill,   // 540x960 / 720x1280 -> 480x854 sans deformer
            AVVideoCompressionPropertiesKey: @{
                AVVideoAverageBitRateKey: @(kOutBitrate),
                AVVideoProfileLevelKey: AVVideoProfileLevelH264MainAutoLevel,
                AVVideoMaxKeyFrameIntervalDurationKey: @(1.0),
                AVVideoMaxKeyFrameIntervalKey: @(kFPS),
                AVVideoAllowFrameReorderingKey: @NO,
                AVVideoExpectedSourceFrameRateKey: @(kFPS)
            }
        };
        AVAssetWriterInput *vi = [AVAssetWriterInput assetWriterInputWithMediaType:AVMediaTypeVideo outputSettings:vs];
        vi.expectsMediaDataInRealTime = YES;
        AVAssetWriterInputPixelBufferAdaptor *ad =
            [AVAssetWriterInputPixelBufferAdaptor assetWriterInputPixelBufferAdaptorWithAssetWriterInput:vi
                                                                             sourcePixelBufferAttributes:nil];

        double rate = self.audioFormat.sampleRate > 0 ? self.audioFormat.sampleRate : 48000;
        NSUInteger ch = MIN(MAX(self.audioFormat.channelCount, 1u), 2u);
        NSDictionary *as = @{
            AVFormatIDKey: @(kAudioFormatMPEG4AAC),
            AVSampleRateKey: @(rate),
            AVNumberOfChannelsKey: @(ch),
            AVEncoderBitRateKey: @(96000)
        };
        AVAssetWriterInput *ai = [AVAssetWriterInput assetWriterInputWithMediaType:AVMediaTypeAudio outputSettings:as];
        ai.expectsMediaDataInRealTime = YES;

        if (![w canAddInput:vi] || ![w canAddInput:ai]) { NSLog(@"[LiveHost] inputs refusés"); return NO; }
        [w addInput:vi];
        [w addInput:ai];
        if (![w startWriting]) { NSLog(@"[LiveHost] startWriting: %@", w.error); return NO; }
        [w startSessionAtSourceTime:start];

        self.writer = w;
        self.videoIn = vi;
        self.audioIn = ai;
        self.adaptor = ad;
        self.sessionStart = start;
        // Format du son envoye a cet encodeur : fixe jusqu'au prochain (micro relance -> conversion)
        self.writerPCMFormat = self.audioFormat ?: [[AVAudioFormat alloc] initStandardFormatWithSampleRate:rate channels:(AVAudioChannelCount)ch];
        self.audioConverter = nil;
        self.audioEnd = kCMTimeInvalid;
        self.silenceChunks = 0;
        self.lastVideoPTS = kCMTimeInvalid;
        self.writing = YES;
        return YES;
    }
    return NO;
}

- (BOOL)writerUsable {
    if (!self.writing) return NO;
    if (self.writer.status == AVAssetWriterStatusWriting) return YES;
    if (!self.writerErrorReported) {
        self.writerErrorReported = YES;
        NSString *msg = self.writer.error.localizedDescription ?: @"encodeur arrêté";
        [self emit:@"error" extra:@{ @"message": [@"Encodeur : " stringByAppendingString:msg] }];
    }
    return NO;
}

- (void)appendPixel:(CVPixelBufferRef)pb at:(CMTime)pts {
    if (!self.live || !self.wsOpen || !self.encoding || !pb) return;
    if (!self.writing && ![self setupWriterAt:pts]) {
        if (!self.writerErrorReported) {
            self.writerErrorReported = YES;
            [self emit:@"error" extra:@{ @"message": @"Impossible de créer l'encodeur" }];
        }
        return;
    }
    if (![self writerUsable]) return;
    if (CMTIME_IS_VALID(self.lastVideoPTS) && CMTimeCompare(pts, self.lastVideoPTS) <= 0) return;
    if (!self.videoIn.isReadyForMoreMediaData) return;
    if ([self.adaptor appendPixelBuffer:pb withPresentationTime:pts]) self.lastVideoPTS = pts;
}

// AVAssetWriterDelegate : chaque segment (init puis fragments) part sur le WebSocket
- (void)assetWriter:(AVAssetWriter *)writer didOutputSegmentData:(NSData *)segmentData
        segmentType:(AVAssetSegmentType)segmentType
      segmentReport:(AVAssetSegmentReport *)segmentReport API_AVAILABLE(ios(14.0)) {
    NSURLSessionWebSocketTask *task = self.wsTask;
    if (writer != self.writer || !self.wsOpen || !task) return;
    [task sendMessage:[[NSURLSessionWebSocketMessage alloc] initWithData:segmentData]
    completionHandler:^(NSError *e) { if (e) NSLog(@"[LiveHost] envoi segment: %@", e); }];
    self.segmentsSent++;
    if (self.segmentsSent == 2) [self emit:@"streaming" extra:nil];   // init + 1er fragment envoyés
}

#pragma mark - Images caméra (videoQueue)

- (void)captureOutput:(AVCaptureOutput *)output didOutputSampleBuffer:(CMSampleBufferRef)sampleBuffer
       fromConnection:(AVCaptureConnection *)connection {
    CVPixelBufferRef pb = CMSampleBufferGetImageBuffer(sampleBuffer);
    if (!pb) return;
    CMTime pts = CMSampleBufferGetPresentationTimeStamp(sampleBuffer);   // horloge hôte
    if (self.lastCameraHost == 0) {
        NSLog(@"[LiveHost] 1re image caméra %zux%zu", CVPixelBufferGetWidth(pb), CVPixelBufferGetHeight(pb));
        [self emit:@"firstFrame" extra:@{ @"message": [NSString stringWithFormat:@"%zux%zu",
            CVPixelBufferGetWidth(pb), CVPixelBufferGetHeight(pb)] }];
    }
    self.lastCameraHost = mach_absolute_time();

    // Effet (1.5.0) : la même image filtrée part à l'aperçu (aussi sur l'écran de départ), à
    // l'encodeur et à la PiP ; lastPixel la garde pour le remplissage (fillerTick)
    // FaceBetter d'abord (beaute, maquillage, stickers), puis les effets de couleur / fond sur son image
    CVPixelBufferRef fbp = self.fbOn && self.faceBetter ? [self.faceBetter newProcessed:pb] : NULL;
    if (fbp) pb = fbp;
    // DeepAR ensuite (accessoires, masques) sur l'image deja embellie, comme sur Android
    CVPixelBufferRef dpp = self.dpOn && self.deepAR ? [self.deepAR newProcessed:pb] : NULL;
    if (dpp) pb = dpp;
    CVPixelBufferRef f3p = self.face3d ? [self.face3d newProcessed:pb] : NULL;
    if (f3p) pb = f3p;
    CVPixelBufferRef fx = [self newEffectPixel:pb];
    CVPixelBufferRef shown = fx ?: pb;
    if (fx) [self enqueue:fx on:self.fxView at:pts];
    else if (f3p) [self enqueue:f3p on:self.fxView at:pts];
    if (self.lastPixel) CVPixelBufferRelease(self.lastPixel);
    self.lastPixel = CVPixelBufferRetain(shown);

    if ([self mediaActive]) [self outputFrame:(self.camOn ? shown : [self camOffFrame]) at:pts];
    // caméra coupée (1.5.5) : l'aperçu (plein écran et mini-lecteur) montre l'image envoyée
    if (!self.camOn) [self enqueue:[self camOffFrame] on:self.offView at:pts];
    if (fx) CVPixelBufferRelease(fx);
    if (dpp) CVPixelBufferRelease(dpp);
    if (fbp) CVPixelBufferRelease(fbp);
    if (f3p) CVPixelBufferRelease(f3p);
}

// Si la caméra ne livre plus (arrière-plan sans entitlement, caméra masquée…),
// on répète la dernière image (ou du noir) pour que le flux et la PiP continuent.
- (void)fillerTick {
    if (![self mediaActive]) return;
    // Sans encodeur (reconnexion...) : rien pour le live, mais les invités continuent de voir la grille
    BOOL toLive = self.wsOpen && self.encoding;
    // 2.2.0 : caméra envoyée à la salle mediasoup (sans encodage local) : l'image de secours y part aussi
    if (!toLive && ![self withOthers] && ![self toRoom]) return;
    uint64_t now = mach_absolute_time();
    if (toLive) [self fillSilenceUntil:CMClockMakeHostTimeFromSystemUnits(now)];
    if (self.lastCameraHost && [self secondsFromHost:now - self.lastCameraHost] < 0.25) return;
    CVPixelBufferRef pb = !self.camOn ? [self camOffFrame] : (self.lastPixel ?: [self black]);
    CMTime pts = CMClockMakeHostTimeFromSystemUnits(now);
    [self outputFrame:pb at:pts];
    if (!self.camOn) [self enqueue:pb on:self.offView at:pts];   // aperçu caméra coupée (1.5.5)
}

// videoQueue : image du live = caméra du streamer seule, ou la grille avec les invités (1.6.0)
- (void)outputFrame:(CVPixelBufferRef)cam at:(CMTime)pts {
    CVPixelBufferRef mixed = self.callMode ? [self callGridWithCamera:cam] : [self mixWithCamera:cam];
    CVPixelBufferRef out = mixed ?: cam;
    [self appendPixel:out at:pts];
    [self enqueuePip:out at:pts];
    if (mixed) {
        [self enqueue:mixed on:self.mixView at:pts];
        [self sendToGuests:mixed];
        CVPixelBufferRelease(mixed);
    }
    [self sendToRoom:cam];
}

// Salle mediasoup (1.8.0) : ma caméra seule (avec l'effet), 15 images/s ; chaque invité compose sa grille
- (void)sendToRoom:(CVPixelBufferRef)cam {
    LHMsMain *m = self.msBridge.main;
    if (!m.sending || !cam) return;
    uint64_t now = mach_absolute_time();
    if (self.lastRoomSendHost && [self secondsFromHost:now - self.lastRoomSendHost] < 1.0 / 25) return;
    self.lastRoomSendHost = now;
    [m sendFrame:cam timeNs:(int64_t)(CACurrentMediaTime() * 1e9)];
}

- (void)startFillerTimer {
    [self stopFillerTimer];
    dispatch_source_t t = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, self.videoQueue);
    dispatch_source_set_timer(t, dispatch_time(DISPATCH_TIME_NOW, 0), NSEC_PER_SEC / 15, NSEC_PER_SEC / 100);
    __weak LiveHost *weakSelf = self;
    dispatch_source_set_event_handler(t, ^{ [weakSelf fillerTick]; });
    dispatch_resume(t);
    self.fillerTimer = t;
}

- (void)stopFillerTimer {
    if (self.fillerTimer) { dispatch_source_cancel(self.fillerTimer); self.fillerTimer = nil; }
}

- (double)secondsFromHost:(uint64_t)delta {
    static mach_timebase_info_data_t tb;
    if (tb.denom == 0) mach_timebase_info(&tb);
    return (double)delta * tb.numer / tb.denom / 1e9;
}

// Caméra coupée (1.5.4) : image de la page (photo de profil) si reçue, sinon noir
- (CVPixelBufferRef)camOffFrame {
    return self.offPixel ?: [self black];
}

- (CVPixelBufferRef)black {
    if (self.blackPixel) return self.blackPixel;
    CVPixelBufferRef pb = NULL;
    NSDictionary *attrs = @{ (id)kCVPixelBufferIOSurfacePropertiesKey: @{} };
    if (CVPixelBufferCreate(kCFAllocatorDefault, kOutW, kOutH, kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
                            (__bridge CFDictionaryRef)attrs, &pb) != kCVReturnSuccess) return NULL;
    CVPixelBufferLockBaseAddress(pb, 0);
    uint8_t *y = CVPixelBufferGetBaseAddressOfPlane(pb, 0);
    memset(y, 16, CVPixelBufferGetBytesPerRowOfPlane(pb, 0) * CVPixelBufferGetHeightOfPlane(pb, 0));
    uint8_t *uv = CVPixelBufferGetBaseAddressOfPlane(pb, 1);
    memset(uv, 128, CVPixelBufferGetBytesPerRowOfPlane(pb, 1) * CVPixelBufferGetHeightOfPlane(pb, 1));
    CVPixelBufferUnlockBaseAddress(pb, 0);
    self.blackPixel = pb;
    return pb;
}

#pragma mark - Audio (thread du tap → videoQueue)

- (void)handleAudio:(AVAudioPCMBuffer *)buf time:(AVAudioTime *)when {
    if (![self mediaActive]) return;
    BOOL toLive = self.wsOpen && self.encoding;
    BOOL others = [self withOthers];                    // invités (streamer) ou appel (invité natif)
    BOOL room = [self toRoom];                          // 2.2.0 : streamer seul, micro envoyé à la salle mediasoup
    if (!toLive && !others && !room) return;
    if (!self.micOn) {
        AudioBufferList *abl = buf.mutableAudioBufferList;
        for (UInt32 i = 0; i < abl->mNumberBuffers; i++) memset(abl->mBuffers[i].mData, 0, abl->mBuffers[i].mDataByteSize);
    }
    uint64_t host = when.isHostTimeValid ? when.hostTime : mach_absolute_time();
    CMTime pts = CMClockMakeHostTimeFromSystemUnits(host);
    if (others || room) { [self mixMic:buf at:pts toLive:toLive]; return; }   // 1.6.0 : avec des invités ; 2.2.0 : salle
    self.mixAnchor = kCMTimeInvalid;                    // prochain mélange : recalé sur l'horloge
    AVAudioPCMBuffer *dup = [self duplicatePCM:buf];   // le moteur reutilise buf apres le retour
    if (!dup) return;
    dispatch_async(self.videoQueue, ^{ [self appendAudio:dup at:pts]; });
}

#pragma mark - Son avec les invités (1.6.0, thread du micro)

// Micro -> 48 kHz mono -> paquets de 10 ms (mixChunk). L'horloge suit celle du micro ;
// si elle dérive de plus de 0,2 s (micro relancé, coupure...) on se recale.
- (void)mixMic:(AVAudioPCMBuffer *)buf at:(CMTime)pts toLive:(BOOL)toLive {
    AVAudioPCMBuffer *mono = [self toMixFormat:buf];
    if (!mono || mono.frameLength == 0) return;
    int64_t queued = self.mixSamples + LHRingCount(&_micRing);
    CMTime expected = CMTIME_IS_VALID(self.mixAnchor) ? CMTimeAdd(self.mixAnchor, CMTimeMake(queued, LH_MIX_RATE)) : kCMTimeInvalid;
    if (CMTIME_IS_INVALID(expected) || fabs(CMTimeGetSeconds(CMTimeSubtract(pts, expected))) > 0.2) {
        self.mixAnchor = CMTimeSubtract(pts, CMTimeMake(queued, LH_MIX_RATE));
    }
    LHRingPush(&_micRing, mono.floatChannelData[0], (int)mono.frameLength, LH_MIX_RATE);
    float chunk[LH_MIX_CHUNK];
    while (LHRingCount(&_micRing) >= LH_MIX_CHUNK) {
        LHRingPop(&_micRing, chunk, LH_MIX_CHUNK);
        [self mixChunk:chunk toLive:toLive];
    }
}

- (AVAudioPCMBuffer *)toMixFormat:(AVAudioPCMBuffer *)buf {
    if (!self.mixConverter || ![self.mixConverter.inputFormat isEqual:buf.format]) {
        self.mixConverter = [[AVAudioConverter alloc] initFromFormat:buf.format toFormat:self.mixFormat];
        self.mixConverter.downmix = YES;
    }
    if (!self.mixConverter) return nil;
    AVAudioFrameCount cap = (AVAudioFrameCount)ceil(buf.frameLength * (double)LH_MIX_RATE / buf.format.sampleRate) + 64;
    AVAudioPCMBuffer *out = [[AVAudioPCMBuffer alloc] initWithPCMFormat:self.mixFormat frameCapacity:cap];
    if (!out) return nil;
    __block BOOL given = NO;
    NSError *err = nil;
    AVAudioConverterOutputStatus st = [self.mixConverter convertToBuffer:out error:&err
        withInputFromBlock:^AVAudioBuffer *(AVAudioPacketCount n, AVAudioConverterInputStatus *status) {
            if (given) { *status = AVAudioConverterInputStatus_NoDataNow; return nil; }
            given = YES;
            *status = AVAudioConverterInputStatus_HaveData;
            return buf;
        }];
    return st == AVAudioConverterOutputStatus_Error ? nil : out;
}

// 10 ms de son :
//  - live         = micro + tous les invités
//  - salle        = micro seul (1.8.0 : les invités s'entendent entre eux directement)
//  - invité n°i   = micro + les autres invités (pas lui-même), seulement en appel direct
//  - haut-parleur = les invités (le streamer les entend ; l'annulation d'écho les retire du micro)
- (void)mixChunk:(float *)mic toLive:(BOOL)toLive {
    const int N = LH_MIX_CHUNK;
    {   // 2.4.0 : musique ajoutée au micro avant tout envoi (salle, live, haut-parleur)
        LHShortSong *ss = self.sfxNow;                   // 2.7.0 : son court en cours
        float mus[LH_MIX_CHUNK];
        int mg = LHRingPop(&_musRing, mus, N);
        if (mg > 0) {
            float k = self.musicGain * (ss ? LH_SFX_MUSIC_DUCK : 1.f);
            for (int j = 0; j < mg; j++) { float v = mic[j] + mus[j] * k; mic[j] = v > 1 ? 1 : (v < -1 ? -1 : v); }
        }
        if (ss) {                                        // joue une fois puis disparait
            const float *p = (const float *)ss.pcm.bytes;
            NSUInteger total = ss.pcm.length / sizeof(float), pos = ss.pos;
            int m = (int)MIN((NSUInteger)N, total > pos ? total - pos : 0);
            for (int j = 0; j < m; j++) { float v = mic[j] + p[pos + j]; mic[j] = v > 1 ? 1 : (v < -1 ? -1 : v); }
            ss.pos = pos + m;
            if (ss.pos >= total && self.sfxNow == ss) self.sfxNow = nil;
        }
    }
    NSArray<LHGuest *> *gs = [self guestSnapshot];
    NSUInteger k = MIN(gs.count, (NSUInteger)LH_MAX_GUESTS);
    static float g[LH_MAX_GUESTS][LH_MIX_CHUNK];          // seulement sur le thread du micro
    float live[LH_MIX_CHUNK], spk[LH_MIX_CHUNK] = {0};
    int16_t pcm[LH_MIX_CHUNK];
    memcpy(live, mic, sizeof live);
    LHMsMain *room = self.msBridge.main;
    if (room) {
        for (int j = 0; j < N; j++) { float v = mic[j]; pcm[j] = (int16_t)((v > 1 ? 1 : (v < -1 ? -1 : v)) * 32767); }
        [room.audio push:pcm frames:N];
        if (self.callMode) {                               // invité natif : voix reçues (déjà mélangées par WebRTC)
            [room.audio pull:pcm frames:N];
            for (int j = 0; j < N; j++) spk[j] += pcm[j] / 32768.f;
        }
    }
    for (NSUInteger i = 0; i < k; i++) {
        [gs[i].audio pull:pcm frames:N];
        BOOL on = gs[i].micOn;                             // micro coupé (par lui ou le streamer) : personne ne l'entend
        for (int j = 0; j < N; j++) {
            g[i][j] = on ? pcm[j] / 32768.f : 0;
            live[j] += g[i][j];
            spk[j] += g[i][j];
        }
    }
    if (k || self.callMode) LHRingPush(&_spkRing, spk, N, LH_MIX_RATE / 10);   // 100 ms max de retard dans le haut-parleur
    for (NSUInteger i = 0; i < k; i++) {
        for (int j = 0; j < N; j++) {
            float v = live[j] - g[i][j];
            v = v > 1 ? 1 : (v < -1 ? -1 : v);
            pcm[j] = (int16_t)(v * 32767);
        }
        [gs[i].audio push:pcm frames:N];
    }

    CMTime pts = CMTimeAdd(self.mixAnchor, CMTimeMake(self.mixSamples, LH_MIX_RATE));
    self.mixSamples += N;
    if (!toLive) return;
    AVAudioPCMBuffer *out = [[AVAudioPCMBuffer alloc] initWithPCMFormat:self.mixFormat frameCapacity:N];
    if (!out) return;
    out.frameLength = N;
    float *d = out.floatChannelData[0];
    for (int j = 0; j < N; j++) d[j] = live[j] > 1 ? 1 : (live[j] < -1 ? -1 : live[j]);
    // même chemin que le micro seul : conversion au format de l'encodeur, silence si trou
    dispatch_async(self.videoQueue, ^{ [self appendAudio:out at:pts]; });
}

- (AVAudioPCMBuffer *)duplicatePCM:(AVAudioPCMBuffer *)src {
    AVAudioPCMBuffer *dst = [[AVAudioPCMBuffer alloc] initWithPCMFormat:src.format frameCapacity:MAX(src.frameLength, 1u)];
    if (!dst) return nil;
    dst.frameLength = src.frameLength;
    const AudioBufferList *a = src.audioBufferList;
    AudioBufferList *b = dst.mutableAudioBufferList;
    for (UInt32 i = 0; i < a->mNumberBuffers && i < b->mNumberBuffers; i++) {
        memcpy(b->mBuffers[i].mData, a->mBuffers[i].mData, MIN(a->mBuffers[i].mDataByteSize, b->mBuffers[i].mDataByteSize));
    }
    return dst;
}

// videoQueue : son du micro -> encodeur (converti si le micro a change de format)
- (void)appendAudio:(AVAudioPCMBuffer *)buf at:(CMTime)pts {
    if (![self writerUsable] || !self.writerPCMFormat) return;
    if (CMTimeCompare(pts, self.sessionStart) < 0) return;
    // Micro de retour apres du silence : la partie deja couverte par le silence est ignoree
    if (CMTIME_IS_VALID(self.audioEnd) &&
        CMTimeCompare(pts, CMTimeSubtract(self.audioEnd, CMTimeMake(1, 100))) < 0) return;
    AVAudioPCMBuffer *pcm = [self pcmForWriter:buf];
    if (!pcm || pcm.frameLength == 0 || !self.audioIn.isReadyForMoreMediaData) return;
    CMSampleBufferRef sb = [self sampleBufferFromPCM:pcm pts:pts];
    if (!sb) return;
    if ([self.audioIn appendSampleBuffer:sb]) {
        self.audioEnd = CMTimeAdd(pts, CMTimeMake(pcm.frameLength, (int32_t)pcm.format.sampleRate));
        if (self.silenceChunks) {
            NSString *msg = [NSString stringWithFormat:@"son : micro de retour (%lu morceaux de silence envoyes)", (unsigned long)self.silenceChunks];
            NSLog(@"[LiveHost] %@", msg);
            [self emit:@"step" extra:@{ @"message": msg }];
            self.silenceChunks = 0;
        }
    }
    CFRelease(sb);
}

// videoQueue : meme format que l'encodeur (frequence / canaux du micro au demarrage)
- (AVAudioPCMBuffer *)pcmForWriter:(AVAudioPCMBuffer *)buf {
    AVAudioFormat *dst = self.writerPCMFormat;
    if ([buf.format isEqual:dst]) return buf;
    if (!self.audioConverter || ![self.audioConverter.inputFormat isEqual:buf.format]) {
        self.audioConverter = [[AVAudioConverter alloc] initFromFormat:buf.format toFormat:dst];
        NSString *msg = [NSString stringWithFormat:@"son : micro converti (%.0f Hz %u canal(aux) -> %.0f Hz %u)",
                         buf.format.sampleRate, (unsigned)buf.format.channelCount, dst.sampleRate, (unsigned)dst.channelCount];
        NSLog(@"[LiveHost] %@", msg);
        [self emit:@"step" extra:@{ @"message": msg }];
    }
    if (!self.audioConverter) return nil;
    AVAudioFrameCount cap = (AVAudioFrameCount)ceil(buf.frameLength * dst.sampleRate / buf.format.sampleRate) + 64;
    AVAudioPCMBuffer *out = [[AVAudioPCMBuffer alloc] initWithPCMFormat:dst frameCapacity:cap];
    if (!out) return nil;
    __block BOOL given = NO;
    NSError *err = nil;
    AVAudioConverterOutputStatus st = [self.audioConverter convertToBuffer:out error:&err
        withInputFromBlock:^AVAudioBuffer *(AVAudioPacketCount count, AVAudioConverterInputStatus *status) {
            if (given) { *status = AVAudioConverterInputStatus_NoDataNow; return nil; }
            given = YES;
            *status = AVAudioConverterInputStatus_HaveData;
            return buf;
        }];
    if (st == AVAudioConverterOutputStatus_Error) { NSLog(@"[LiveHost] son : conversion impossible : %@", err); return nil; }
    return out;
}

// videoQueue : le micro ne livre plus depuis 0,5 s (musique qui demarre, session audio reprise par
// WebKit...) -> silence jusqu'a maintenant, sinon l'encodeur attend le son et le live s'arrete.
- (void)fillSilenceUntil:(CMTime)now {
    if (!self.writing || !self.writerPCMFormat || self.writer.status != AVAssetWriterStatusWriting) return;
    CMTime from = CMTIME_IS_VALID(self.audioEnd) ? self.audioEnd : self.sessionStart;
    if (CMTimeGetSeconds(CMTimeSubtract(now, from)) < 0.5) return;   // micro normal : rien a faire
    CMTime until = CMTimeSubtract(now, CMTimeMake(2, 10));            // marge : son du micro encore en route
    AVAudioFormat *fmt = self.writerPCMFormat;
    double rate = fmt.sampleRate;
    while (CMTimeCompare(from, until) < 0 && self.audioIn.isReadyForMoreMediaData) {
        double left = CMTimeGetSeconds(CMTimeSubtract(until, from));
        AVAudioFrameCount n = (AVAudioFrameCount)MIN(4096.0, ceil(left * rate));
        if (n == 0) break;
        AVAudioPCMBuffer *pcm = [[AVAudioPCMBuffer alloc] initWithPCMFormat:fmt frameCapacity:n];
        if (!pcm) break;
        pcm.frameLength = n;
        AudioBufferList *abl = pcm.mutableAudioBufferList;
        for (UInt32 i = 0; i < abl->mNumberBuffers; i++) memset(abl->mBuffers[i].mData, 0, abl->mBuffers[i].mDataByteSize);
        CMSampleBufferRef sb = [self sampleBufferFromPCM:pcm pts:from];
        if (!sb) break;
        BOOL ok = [self.audioIn appendSampleBuffer:sb];
        CFRelease(sb);
        if (!ok) break;
        if (self.silenceChunks++ == 0) {
            NSLog(@"[LiveHost] son : plus de micro, silence envoye pour garder le live");
            [self emit:@"step" extra:@{ @"message": @"son : plus de micro, silence envoye pour garder le live" }];
        }
        from = CMTimeAdd(from, CMTimeMake(n, (int32_t)rate));
        self.audioEnd = from;
    }
}

// Copie les échantillons PCM dans un CMSampleBuffer horodaté (horloge hôte)
- (CMSampleBufferRef)sampleBufferFromPCM:(AVAudioPCMBuffer *)buf pts:(CMTime)pts {
    CMAudioFormatDescriptionRef fmt = NULL;
    if (CMAudioFormatDescriptionCreate(kCFAllocatorDefault, buf.format.streamDescription, 0, NULL, 0, NULL, NULL, &fmt) != noErr) return NULL;
    CMSampleTimingInfo timing = {
        CMTimeMake(1, (int32_t)buf.format.sampleRate),
        pts,
        kCMTimeInvalid
    };
    CMSampleBufferRef sb = NULL;
    OSStatus st = CMSampleBufferCreate(kCFAllocatorDefault, NULL, false, NULL, NULL, fmt,
                                       (CMItemCount)buf.frameLength, 1, &timing, 0, NULL, &sb);
    if (st == noErr) {
        st = CMSampleBufferSetDataBufferFromAudioBufferList(sb, kCFAllocatorDefault, kCFAllocatorDefault, 0, buf.audioBufferList);
    }
    CFRelease(fmt);
    if (st != noErr) { if (sb) CFRelease(sb); return NULL; }
    return sb;
}

#pragma mark - PiP (appel vidéo, iOS 15+)

- (void)setupPip {
    if (@available(iOS 15.0, *)) {
        if (self.pip || ![AVPictureInPictureController isPictureInPictureSupported]) return;
        AVPictureInPictureVideoCallViewController *vc = [AVPictureInPictureVideoCallViewController new];
        vc.preferredContentSize = CGSizeMake(kOutW, kOutH);

        LHSampleView *sv = [[LHSampleView alloc] initWithFrame:vc.view.bounds];
        sv.autoresizingMask = UIViewAutoresizingFlexibleWidth | UIViewAutoresizingFlexibleHeight;
        sv.displayLayer.videoGravity = AVLayerVideoGravityResizeAspectFill;
        sv.transform = (self.front && ![self withOthers]) ? CGAffineTransformMakeScale(-1, 1) : CGAffineTransformIdentity;
        [vc.view addSubview:sv];
        self.pipView = sv;

        AVPictureInPictureControllerContentSource *src =
            [[AVPictureInPictureControllerContentSource alloc] initWithActiveVideoCallSourceView:self.container
                                                                          contentViewController:vc];
        self.pip = [[AVPictureInPictureController alloc] initWithContentSource:src];
        self.pip.delegate = self;
        self.pip.canStartPictureInPictureAutomaticallyFromInline = NO;   // activé seulement pendant le live
        [self.pip addObserver:self forKeyPath:@"pictureInPicturePossible"
                      options:NSKeyValueObservingOptionNew context:kLHPossibleCtx];
    }
}

// Sur main : retire complètement le PiP streamer (configure pip:false, stopPreview)
- (void)teardownPip {
    if (!self.pip) { self.pipView = nil; return; }
    if (self.pip.isPictureInPictureActive) [self.pip stopPictureInPicture];
    if (@available(iOS 14.2, *)) self.pip.canStartPictureInPictureAutomaticallyFromInline = NO;
    [self.pip removeObserver:self forKeyPath:@"pictureInPicturePossible" context:kLHPossibleCtx];
    self.pip.delegate = nil;
    self.pip = nil;
    self.pipView = nil;   // enqueuePip ne fait plus rien
}

// videoQueue : alimente la fenêtre PiP avec la même image que celle envoyée
- (void)enqueuePip:(CVPixelBufferRef)pb at:(CMTime)pts {
    [self enqueue:pb on:self.pipView at:pts];
}

// videoQueue : affiche pb dans view (fenêtre PiP, aperçu des effets)
- (void)enqueue:(CVPixelBufferRef)pb on:(LHSampleView *)view at:(CMTime)pts {
    if (!view || !pb) return;
    CMVideoFormatDescriptionRef fd = NULL;
    if (CMVideoFormatDescriptionCreateForImageBuffer(kCFAllocatorDefault, pb, &fd) != noErr) return;
    CMSampleTimingInfo t = { kCMTimeInvalid, pts, kCMTimeInvalid };
    CMSampleBufferRef sb = NULL;
    OSStatus st = CMSampleBufferCreateReadyWithImageBuffer(kCFAllocatorDefault, pb, fd, &t, &sb);
    CFRelease(fd);
    if (st != noErr || !sb) return;
    CFArrayRef atts = CMSampleBufferGetSampleAttachmentsArray(sb, YES);
    if (atts && CFArrayGetCount(atts) > 0) {
        CFMutableDictionaryRef d = (CFMutableDictionaryRef)CFArrayGetValueAtIndex(atts, 0);
        CFDictionarySetValue(d, kCMSampleAttachmentKey_DisplayImmediately, kCFBooleanTrue);
    }
    AVSampleBufferDisplayLayer *layer = view.displayLayer;
    if (layer.status == AVQueuedSampleBufferRenderingStatusFailed) [layer flush];
    if (layer.isReadyForMoreMediaData) [layer enqueueSampleBuffer:sb];
    CFRelease(sb);
}

- (void)startPip:(CDVInvokedUrlCommand *)command {
    dispatch_async(dispatch_get_main_queue(), ^{
        if (self.pip && self.pip.isPictureInPicturePossible) {
            [self.pip startPictureInPicture];
            [self ok:command.callbackId];
        } else {
            [self fail:command.callbackId message:@"PiP pas encore possible"];
        }
    });
}

- (void)pictureInPictureControllerDidStartPictureInPicture:(AVPictureInPictureController *)c {
    [self emit:@"pipStarted" extra:nil];
}
- (void)pictureInPictureControllerDidStopPictureInPicture:(AVPictureInPictureController *)c {
    [self emit:@"pipStopped" extra:nil];
}
- (void)pictureInPictureController:(AVPictureInPictureController *)c failedToStartPictureInPictureWithError:(NSError *)error {
    [self emit:@"pipError" extra:@{ @"message": error.localizedDescription ?: @"" }];
}
- (void)pictureInPictureController:(AVPictureInPictureController *)c
restoreUserInterfaceForPictureInPictureStopWithCompletionHandler:(void (^)(BOOL))completionHandler {
    completionHandler(YES);
}

- (void)observeValueForKeyPath:(NSString *)keyPath ofObject:(id)object change:(NSDictionary *)change context:(void *)context {
    if (context == kLHPossibleCtx) {
        BOOL possible = [change[NSKeyValueChangeNewKey] boolValue];
        [self emit:@"pipPossible" extra:@{ @"message": possible ? @"oui" : @"non" }];
        return;
    }
    [super observeValueForKeyPath:keyPath ofObject:object change:change context:context];
}

#pragma mark - Grille avec les invités (1.6.0, videoQueue)

- (NSArray<LHGuest *> *)guestSnapshot {
    @synchronized (self.guests) { return [self.guests copy]; }
}

// Image mélangée 480x854 (+1, à libérer) ou NULL sans invité.
// cam = image du streamer telle qu'envoyée seule (effets / fond déjà appliqués, ou photo caméra coupée)
- (CVPixelBufferRef)mixWithCamera:(CVPixelBufferRef)cam {
    NSArray<LHGuest *> *gs = [self guestSnapshot];
    NSArray<NSDictionary *> *plan = self.gridPlan;
    if (!gs.count && ![self gridShown]) return NULL;
    if (![self ensureMixResources]) return NULL;
    CIImage *img = [self mixBackgroundImage];
    NSMutableArray<LHTileInfo *> *tiles = [NSMutableArray new];

    if (plan.count) {
        // 2.3.0 : cases envoyees par la page (setGrid) = disposition choisie + places fixes, les memes que
        // le serveur (ms_mixer) et que les etiquettes HTML. Case 0 = streamer, les autres par id d'invite.
        for (NSUInteger i = 0; i < plan.count; i++) {
            NSDictionary *e = plan[i];
            LHTileInfo *t = [LHTileInfo new];
            t.rect = [e[@"rect"] CGRectValue];
            CIImage *src = nil;
            if (i == 0) {
                t.isHost = YES;
                t.name = @"";
                t.micOff = !self.micOn;
                if (cam) src = [CIImage imageWithCVPixelBuffer:cam];
            } else {
                LHGuest *g = [self guestById:e[@"id"]];   // pas encore connecte : case avec son initiale
                t.name = g.name ?: e[@"name"];
                if (!t.name.length) t.name = @"?";
                t.micOff = g ? !g.micOn : NO;
                //if (g && g.camOn) src = [self imageFromSink:g.sink];
                src = [self imageFromSink:g.sink];
            }
            t.hasVideo = src != nil;
            t.src = src;
            [tiles addObject:t];
        }
        return [self renderGrid:[self composeTiles:tiles over:img] tiles:tiles];
    }

    // Sans setGrid (ancienne page) : disposition historique, invites par ordre d'arrivee
    NSUInteger n = MIN(gs.count, (NSUInteger)LH_MAX_GUESTS) + 1;
    const CGFloat (*L)[4] = kLayouts[n - 1];
    for (NSUInteger i = 0; i < n; i++) {
        CIImage *src = nil;
        LHTileInfo *t = [LHTileInfo new];
        t.rect = CGRectMake(L[i][0], L[i][1], L[i][2], L[i][3]);
        if (i == 0) {
            t.isHost = YES;
            t.name = @"";
            t.micOff = !self.micOn;
            if (cam) src = [CIImage imageWithCVPixelBuffer:cam];
        } else {
            LHGuest *g = gs[i - 1];
            t.name = g.name ?: @"?";
            t.micOff = !g.micOn;
            //if (g.camOn) src = [self imageFromSink:g.sink];
            src = [self imageFromSink:g.sink];
        }
        t.hasVideo = src != nil;
        [tiles addObject:t];
        if (src) img = [[self tile:src into:t.rect] imageByCompositingOverImage:img];
    }
    return [self renderGrid:img tiles:tiles];
}

// Invité natif (1.9.0) : sa grille, dans l'ordre du streamer ; sa case = sa caméra, les autres = reçues
- (CVPixelBufferRef)callGridWithCamera:(CVPixelBufferRef)cam {
    NSArray<LHCallPeer *> *peers = self.callPeers;
    if (!peers.count || ![self ensureMixResources]) return NULL;
    // 2.3.0 : chaque participant peut porter sa case (rect, calculee par la page comme le serveur) ;
    // un participant sans case n'est pas dessine (plus de place dans une disposition fixe)
    BOOL planned = NO;
    for (LHCallPeer *p in peers) if (p.hasRect) { planned = YES; break; }
    NSUInteger n = planned ? peers.count : MIN(peers.count, (NSUInteger)LH_MAX_GUESTS + 1);
    const CGFloat (*L)[4] = planned ? NULL : kLayouts[n - 1];
    CIImage *img = [self mixBackgroundImage];
    NSMutableArray<LHTileInfo *> *tiles = [NSMutableArray arrayWithCapacity:n];
    LHMsMain *room = self.msBridge.main;
    for (NSUInteger i = 0; i < n; i++) {
        LHCallPeer *p = peers[i];
        if (planned && !p.hasRect) continue;
        CIImage *src = nil;
        LHTileInfo *t = [LHTileInfo new];
        t.rect = planned ? p.rect : CGRectMake(L[i][0], L[i][1], L[i][2], L[i][3]);
        t.isHost = p.isHost;                               // comme le live : pas de nom sur le streamer
        t.name = p.isHost ? @"" : (p.name ?: @"?");
        if (p.isMe) {
            t.micOff = !self.micOn;
            //if (self.camOn && cam) src = [CIImage imageWithCVPixelBuffer:cam];
            if (cam) src = [CIImage imageWithCVPixelBuffer:cam];
            // 2.4.1 : ma case en camera avant = miroir (comme l'apercu du streamer). Affichage seul :
            // le flux envoye a la salle (sendToRoom) reste non miroir ; camera coupee (photo) : jamais retournee
            if (src && self.front && self.camOn) src = [src imageByApplyingCGOrientation:kCGImagePropertyOrientationUpMirrored];
        } else {
            t.micOff = !p.micOn;
            //if (p.camOn) src = [self imageFromSink:[room sinkForPeer:p.pid]];
            src = [self imageFromSink:[room sinkForPeer:p.pid]];
        }
        if (!src && p.isHost) t.name = p.name ?: @"";      // case vide du streamer : son initiale
        t.hasVideo = src != nil;
        t.src = src;
        [tiles addObject:t];
    }
    return [self renderGrid:[self composeTiles:tiles over:img] tiles:tiles];
}

// 2.5.0 : dessine les cases de la plus grande a la plus petite (a taille egale : ordre recu). La page peut
// mettre un invite dans la grande case et le streamer dans une miniature (Banner, Flexible panel) : la
// miniature reste visible par-dessus, quel que soit l'ordre de la liste (case 0 = toujours le streamer).
- (CIImage *)composeTiles:(NSArray<LHTileInfo *> *)tiles over:(CIImage *)img {
    NSMutableArray<NSNumber *> *order = [NSMutableArray arrayWithCapacity:tiles.count];
    for (NSUInteger i = 0; i < tiles.count; i++) [order addObject:@(i)];
    [order sortWithOptions:NSSortStable usingComparator:^NSComparisonResult(NSNumber *a, NSNumber *b) {
        CGRect ra = tiles[a.unsignedIntegerValue].rect, rb = tiles[b.unsignedIntegerValue].rect;
        CGFloat sa = ra.size.width * ra.size.height, sb = rb.size.width * rb.size.height;
        return sa > sb ? NSOrderedAscending : (sa < sb ? NSOrderedDescending : NSOrderedSame);
    }];
    for (NSNumber *n in order) {
        LHTileInfo *t = tiles[n.unsignedIntegerValue];
        if (t.src) img = [[self roundTile:[self tile:t.src into:t.rect] rect:t.rect] imageByCompositingOverImage:img];
        t.src = nil;
    }
    return img;
}

// 2.5.1 : coins arrondis (6 px image, ~5 px ecran), comme les places "+ Join" et la video des viewers (ms_mixer).
// Case qui couvre toute l image : pas d arrondi. Filtre absent (vieil iOS) : case carree.
- (CIImage *)roundTile:(CIImage *)ti rect:(CGRect)r {
    if (r.origin.x <= 1 && r.origin.y <= 1 && r.size.width >= kOutW - 2 && r.size.height >= kOutH - 2) return ti;
    CGRect ext = CGRectMake(r.origin.x, kOutH - r.origin.y - r.size.height, r.size.width, r.size.height);   // Core Image : origine en bas
    CIFilter *g = [CIFilter filterWithName:@"CIRoundedRectangleGenerator"];
    CIFilter *b = [CIFilter filterWithName:@"CIBlendWithMask"];
    if (!g || !b) return ti;
    [g setValue:[CIVector vectorWithCGRect:ext] forKey:@"inputExtent"];
    [g setValue:@(MIN(6.0, MIN(r.size.width, r.size.height) / 2)) forKey:@"inputRadius"];
    [g setValue:[CIColor colorWithRed:1 green:1 blue:1] forKey:@"inputColor"];
    CIImage *mask = g.outputImage;
    if (!mask) return ti;
    [b setValue:ti forKey:kCIInputImageKey];
    [b setValue:[CIImage emptyImage] forKey:kCIInputBackgroundImageKey];
    [b setValue:mask forKey:kCIInputMaskImageKey];
    return b.outputImage ?: ti;
}

// Dernière image reçue (3 s max), redressée
- (CIImage *)imageFromSink:(LHFrameSink *)sink {
    if (!sink) return nil;
    RTCVideoRotation rot = RTCVideoRotation_0;
    CVPixelBufferRef gp = [sink copyLatestWithRotation:&rot maxAge:3];
    if (!gp) return nil;
    CIImage *src = [CIImage imageWithCVPixelBuffer:gp];
    if (rot == RTCVideoRotation_90) src = [src imageByApplyingCGOrientation:kCGImagePropertyOrientationRight];
    else if (rot == RTCVideoRotation_180) src = [src imageByApplyingCGOrientation:kCGImagePropertyOrientationDown];
    else if (rot == RTCVideoRotation_270) src = [src imageByApplyingCGOrientation:kCGImagePropertyOrientationLeft];
    CVPixelBufferRelease(gp);   // CIImage garde sa propre référence
    return src;
}

// Cases + noms / initiales / micros -> image 480x854 (+1, à libérer)
- (CVPixelBufferRef)renderGrid:(CIImage *)img tiles:(NSArray<LHTileInfo *> *)tiles {
    CIImage *overlay = [self overlayFor:tiles];
    if (overlay) img = [overlay imageByCompositingOverImage:img];
    CVPixelBufferRef out = NULL;
    if (CVPixelBufferPoolCreatePixelBuffer(kCFAllocatorDefault, self.mixPool, &out) != kCVReturnSuccess) return NULL;
    [self.mixContext render:img toCVPixelBuffer:out bounds:CGRectMake(0, 0, kOutW, kOutH) colorSpace:nil];
    return out;
}

- (BOOL)ensureMixResources {
    if (!self.mixContext) {
        NSDictionary *o = @{ kCIContextWorkingColorSpace: [NSNull null],
                             kCIContextOutputColorSpace: [NSNull null],
                             kCIContextCacheIntermediates: @NO };
        id<MTLDevice> dev = MTLCreateSystemDefaultDevice();
        self.mixContext = dev ? [CIContext contextWithMTLDevice:dev options:o] : [CIContext contextWithOptions:o];
    }
    if (!self.mixPool) {
        NSDictionary *attrs = @{ (id)kCVPixelBufferPixelFormatTypeKey: @(kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange),
                                 (id)kCVPixelBufferWidthKey: @(kOutW),
                                 (id)kCVPixelBufferHeightKey: @(kOutH),
                                 (id)kCVPixelBufferIOSurfacePropertiesKey: @{},
                                 (id)kCVPixelBufferMetalCompatibilityKey: @YES };
        CVPixelBufferPoolRef pool = NULL;
        if (CVPixelBufferPoolCreate(kCFAllocatorDefault, NULL, (__bridge CFDictionaryRef)attrs, &pool) != kCVReturnSuccess) return NO;
        self.mixPool = pool;
    }

    return YES;
}

// Fond sombre façon TikTok autour des cases (comme le canvas Android)
- (CIImage *)mixBackgroundImage {
    CIImage *custom = self.gridBgImage;                   // 2.8.0 : fond du live choisi par le streamer
    if (custom) return custom;
    if (!self.mixBackground) {
        CIFilter *f = [CIFilter filterWithName:@"CILinearGradient"];
        [f setValue:[CIVector vectorWithX:0 Y:kOutH] forKey:@"inputPoint0"];
        [f setValue:[CIColor colorWithRed:0x1d / 255.0 green:0x12 / 255.0 blue:0x36 / 255.0] forKey:@"inputColor0"];
        [f setValue:[CIVector vectorWithX:0 Y:0] forKey:@"inputPoint1"];
        [f setValue:[CIColor colorWithRed:0x0a / 255.0 green:0x0a / 255.0 blue:0x14 / 255.0] forKey:@"inputColor1"];
        self.mixBackground = [f.outputImage imageByCroppingToRect:CGRectMake(0, 0, kOutW, kOutH)];
    }
    return self.mixBackground;
}

// Remplit la case r (repère haut-gauche, en px de sortie) comme object-fit: cover,
// en gardant plutôt le haut de l'image (le visage)
- (CIImage *)tile:(CIImage *)src into:(CGRect)r {
    CGRect e = src.extent;
    CGFloat w = e.size.width, h = e.size.height;
    if (w <= 0 || h <= 0) return src;
    CGFloat s = MAX(r.size.width / w, r.size.height / h);
    CGFloat sw = r.size.width / s, sh = r.size.height / s;
    CGFloat sx = (w - sw) / 2, syTop = (h - sh) * 0.35;
    CGRect crop = CGRectMake(e.origin.x + sx, e.origin.y + (h - syTop - sh), sw, sh);
    CGFloat ty = kOutH - r.origin.y - r.size.height;              // Core Image : origine en bas
    CGAffineTransform t = CGAffineTransformMakeTranslation(-crop.origin.x, -crop.origin.y);
    t = CGAffineTransformConcat(t, CGAffineTransformMakeScale(s, s));
    t = CGAffineTransformConcat(t, CGAffineTransformMakeTranslation(r.origin.x, ty));
    return [[[src imageByCroppingToRect:crop] imageByApplyingTransform:t]
            imageByCroppingToRect:CGRectMake(r.origin.x, ty, r.size.width, r.size.height)];
}

// Cases sans vidéo (initiale), noms des invités, micros coupés : redessiné seulement si quelque chose change
- (CIImage *)overlayFor:(NSArray<LHTileInfo *> *)tiles {
    NSMutableString *key = [NSMutableString stringWithFormat:@"%lu", (unsigned long)tiles.count];
    for (LHTileInfo *t in tiles) [key appendFormat:@"|%@:%d%d@%.0f,%.0f,%.0f,%.0f", t.name, t.hasVideo, t.micOff,
                                  t.rect.origin.x, t.rect.origin.y, t.rect.size.width, t.rect.size.height];
    if (self.overlay && [key isEqualToString:self.overlayKey]) return self.overlay;

    UIGraphicsImageRendererFormat *fmt = [UIGraphicsImageRendererFormat preferredFormat];
    fmt.scale = 1;
    fmt.opaque = NO;
    UIGraphicsImageRenderer *renderer = [[UIGraphicsImageRenderer alloc] initWithSize:CGSizeMake(kOutW, kOutH) format:fmt];
    UIImage *ui = [renderer imageWithActions:^(UIGraphicsImageRendererContext *rc) {
        CGContextRef c = rc.CGContext;
        [tiles enumerateObjectsUsingBlock:^(LHTileInfo *t, NSUInteger i, BOOL *stop) {
            CGFloat x = t.rect.origin.x, y = t.rect.origin.y, w = t.rect.size.width, h = t.rect.size.height;
            CGContextSaveGState(c);
            CGContextClipToRect(c, CGRectMake(x, y, w, h));
            if (!t.hasVideo) {                                     // case vide : initiale sur un rond de couleur
                NSString *name = t.name.length ? t.name : @"?";
                CGContextSetFillColorWithColor(c, [UIColor colorWithWhite:0x1a / 255.0 alpha:1].CGColor);
                CGContextFillRect(c, CGRectMake(x, y, w, h));
                CGFloat rad = round(MIN(w, h) * 0.18);
                CGContextSetFillColorWithColor(c, LHColorFor(name).CGColor);
                CGContextFillEllipseInRect(c, CGRectMake(x + w / 2 - rad, y + h / 2 - rad, 2 * rad, 2 * rad));
                NSString *ini = [[name substringToIndex:[name rangeOfComposedCharacterSequenceAtIndex:0].length] uppercaseString];
                NSDictionary *a = @{ NSFontAttributeName: [UIFont systemFontOfSize:rad weight:UIFontWeightHeavy],
                                     NSForegroundColorAttributeName: UIColor.whiteColor };
                CGSize sz = [ini sizeWithAttributes:a];
                [ini drawAtPoint:CGPointMake(x + (w - sz.width) / 2, y + (h - sz.height) / 2) withAttributes:a];
            }
            // 2.1.0 : noms, "Host", "+" et micros ne sont plus dans l'image : la page les affiche par-dessus (HTML)
            CGContextRestoreGState(c);
        }];
    }];
    self.overlay = [CIImage imageWithCGImage:ui.CGImage];
    self.overlayKey = key;
    return self.overlay;
}

// Grille renvoyée aux invités en appel direct (P2P) : 15 images/s suffisent
- (void)sendToGuests:(CVPixelBufferRef)pb {
    uint64_t now = mach_absolute_time();
    if (self.lastGuestSendHost && [self secondsFromHost:now - self.lastGuestSendHost] < 1.0 / 15) return;
    self.lastGuestSendHost = now;
    int64_t ns = (int64_t)(CACurrentMediaTime() * 1e9);
    for (LHGuest *g in [self guestSnapshot]) [g sendFrame:pb timeNs:ns];
}

#pragma mark - Musique (2.4.0)

// music(action, args) : 'set' { url, start, end, volume } | 'volume' { volume } | 'pause' | 'resume' | 'clear'
- (void)music:(CDVInvokedUrlCommand *)command {
    NSString *action = [command argumentAtIndex:0 withDefault:@""];
    NSDictionary *a = [command argumentAtIndex:1 withDefault:@{}];
    if (![a isKindOfClass:NSDictionary.class]) a = @{};
    if ([action isEqualToString:@"volume"]) {
        self.musicGain = MAX(0, MIN(1, [a[@"volume"] floatValue]));
    } else if ([action isEqualToString:@"pause"]) {
        self.musicPaused = YES;
    } else if ([action isEqualToString:@"resume"]) {
        self.musicPaused = NO;
    } else if ([action isEqualToString:@"clear"]) {
        [self musicStop];
    } else if ([action isEqualToString:@"set"]) {
        if ([a[@"volume"] respondsToSelector:@selector(floatValue)]) self.musicGain = MAX(0, MIN(1, [a[@"volume"] floatValue]));
        [self musicLoad:a];
    }
    [self ok:command.callbackId];
}

- (void)musicStop {
    dispatch_async(self.musicQueue, ^{
        if (self.musicTimer) { dispatch_source_cancel(self.musicTimer); self.musicTimer = nil; }
        self.musicFile = nil;
        self.musicConv = nil;
        LHRingClear(&self->_musRing);
    });
}

- (void)musicLoad:(NSDictionary *)a {
    NSString *s = [a[@"url"] isKindOfClass:NSString.class] ? a[@"url"] : @"";
    double start = [a[@"start"] doubleValue], end = [a[@"end"] doubleValue];
    NSURL *url = [s hasPrefix:@"/"] ? [NSURL fileURLWithPath:s] : [NSURL URLWithString:s];
    if (!url) return;
    [self musicStop];
    self.musicPaused = NO;
    void (^open)(NSURL *) = ^(NSURL *file) {
        dispatch_async(self.musicQueue, ^{
            NSError *e = nil;
            AVAudioFile *f = [[AVAudioFile alloc] initForReading:file error:&e];
            if (!f) { [self emit:@"error" extra:@{ @"message": [@"Musique : " stringByAppendingString:e.localizedDescription ?: @"?"] }]; return; }
            self.musicFile = f;
            self.musicConv = [[AVAudioConverter alloc] initFromFormat:f.processingFormat toFormat:self.mixFormat];
            self.musicConv.downmix = YES;
            self.musicStart = start;
            self.musicEnd = end;
            f.framePosition = (AVAudioFramePosition)(start * f.processingFormat.sampleRate);
            dispatch_source_t t = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, self.musicQueue);
            dispatch_source_set_timer(t, DISPATCH_TIME_NOW, 40 * NSEC_PER_MSEC, 10 * NSEC_PER_MSEC);
            __weak LiveHost *ws = self;
            dispatch_source_set_event_handler(t, ^{ [ws musicFill]; });
            dispatch_resume(t);
            self.musicTimer = t;
            [self emit:@"step" extra:@{ @"message": @"musique : lue par le plugin (envoyée aux guests et viewers)" }];
        });
    };
    if ([url isFileURL]) { open(url); return; }
    [[NSURLSession.sharedSession downloadTaskWithURL:url completionHandler:^(NSURL *tmp, NSURLResponse *r, NSError *e) {
        if (!tmp) { [self emit:@"error" extra:@{ @"message": @"Musique : téléchargement impossible" }]; return; }
        NSURL *dst = [[NSURL fileURLWithPath:NSTemporaryDirectory()] URLByAppendingPathComponent:
                      [@"lhmusic." stringByAppendingString:url.pathExtension.length ? url.pathExtension : @"mp3"]];
        [NSFileManager.defaultManager removeItemAtURL:dst error:nil];
        [NSFileManager.defaultManager moveItemAtURL:tmp toURL:dst error:nil];
        open(dst);
    }] resume];
}

// musicQueue : garde ~0,4 s de musique prête (boucle entre start et end)
- (void)musicFill {
    AVAudioFile *f = self.musicFile;
    if (!f || self.musicPaused) return;
    while (LHRingCount(&_musRing) < LH_MIX_RATE * 2 / 5) {
        double rate = f.processingFormat.sampleRate;
        AVAudioFramePosition endPos = self.musicEnd > self.musicStart ? (AVAudioFramePosition)(self.musicEnd * rate) : f.length;
        if (f.framePosition >= endPos || f.framePosition >= f.length) f.framePosition = (AVAudioFramePosition)(self.musicStart * rate);
        AVAudioFrameCount n = (AVAudioFrameCount)MIN((AVAudioFramePosition)4096, endPos - f.framePosition);
        if (n == 0) return;
        AVAudioPCMBuffer *in = [[AVAudioPCMBuffer alloc] initWithPCMFormat:f.processingFormat frameCapacity:n];
        NSError *e = nil;
        if (!in || ![f readIntoBuffer:in frameCount:n error:&e] || in.frameLength == 0) return;
        AVAudioFrameCount cap = (AVAudioFrameCount)ceil(in.frameLength * (double)LH_MIX_RATE / rate) + 64;
        AVAudioPCMBuffer *out = [[AVAudioPCMBuffer alloc] initWithPCMFormat:self.mixFormat frameCapacity:cap];
        __block BOOL given = NO;
        [self.musicConv convertToBuffer:out error:&e withInputFromBlock:^AVAudioBuffer *(AVAudioPacketCount c, AVAudioConverterInputStatus *st) {
            if (given) { *st = AVAudioConverterInputStatus_NoDataNow; return nil; }
            given = YES; *st = AVAudioConverterInputStatus_HaveData; return in;
        }];
        if (out.frameLength) LHRingPush(&_musRing, out.floatChannelData[0], (int)out.frameLength, LH_MIX_RATE);
    }
}

#pragma mark - Fond du live (2.8.0)

// setGridBackground(url) : image (FMBackground-Images) a la place du degrade derriere les cases de la grille
// dessinee ici (streamer et invite natifs). Telechargee, remplie et recadree en 480x854 (comme object-fit: cover),
// un peu assombrie (cases et noms lisibles) et rendue UNE fois en image fixe : chaque image du live n'en fait
// qu'une copie. '' = degrade d'origine. Oubliee a la fin du live / de l'appel.
- (void)setGridBackground:(CDVInvokedUrlCommand *)command {
    NSString *s = [command argumentAtIndex:0 withDefault:@""];
    NSString *cid = command.callbackId;
    NSInteger gen = ++self.gridBgGen;
    if (![s isKindOfClass:NSString.class] || !s.length) {
        self.gridBgImage = nil;
        [self ok:cid];
        return;
    }
    NSURL *url = [NSURL URLWithString:s];
    if (!url) { [self fail:cid message:@"URL invalide"]; return; }
    NSURLSessionDataTask *task = [NSURLSession.sharedSession dataTaskWithURL:url completionHandler:^(NSData *data, NSURLResponse *resp, NSError *error) {
        NSInteger code = [resp isKindOfClass:NSHTTPURLResponse.class] ? ((NSHTTPURLResponse *)resp).statusCode : 200;
        CIImage *img = (!error && code == 200 && data.length) ? [self gridBackgroundFrom:data] : nil;
        NSString *msg = error ? error.localizedDescription : [NSString stringWithFormat:@"image illisible (HTTP %ld)", (long)code];
        dispatch_async(dispatch_get_main_queue(), ^{
            if (gen != self.gridBgGen) { [self ok:cid]; return; }        // un autre fond a ete demande entre-temps
            if (!img) { [self fail:cid message:[@"Fond du live : " stringByAppendingString:msg]]; return; }
            self.gridBgImage = img;
            [self emit:@"step" extra:@{ @"message": @"fond du live applique" }];
            [self ok:cid];
        });
    }];
    [task resume];
}

// Image -> 480x854 rempli et recadre au centre, assombri a 85 %, rendu une fois (pas recalcule a chaque image)
- (CIImage *)gridBackgroundFrom:(NSData *)data {
    @autoreleasepool {
        CIImage *src = [CIImage imageWithData:data options:@{ kCIImageApplyOrientationProperty: @YES }];
        if (!src) return nil;
        CGRect e = src.extent;
        if (e.size.width <= 0 || e.size.height <= 0 || isinf(e.size.width)) return nil;
        CGFloat sc = MAX(kOutW / e.size.width, kOutH / e.size.height);
        CGFloat tx = (kOutW - e.size.width * sc) / 2 - e.origin.x * sc, ty = (kOutH - e.size.height * sc) / 2 - e.origin.y * sc;
        CIImage *img = [src imageByApplyingTransform:CGAffineTransformConcat(CGAffineTransformMakeScale(sc, sc), CGAffineTransformMakeTranslation(tx, ty))];
        CIFilter *dim = [CIFilter filterWithName:@"CIColorMatrix"];
        [dim setValue:img forKey:kCIInputImageKey];
        [dim setValue:[CIVector vectorWithX:0.85 Y:0 Z:0 W:0] forKey:@"inputRVector"];
        [dim setValue:[CIVector vectorWithX:0 Y:0.85 Z:0 W:0] forKey:@"inputGVector"];
        [dim setValue:[CIVector vectorWithX:0 Y:0 Z:0.85 W:0] forKey:@"inputBVector"];
        CGRect out = CGRectMake(0, 0, kOutW, kOutH);
        img = [dim.outputImage imageByCroppingToRect:out];
        CIContext *ctx = [CIContext contextWithOptions:nil];
        CGImageRef cg = [ctx createCGImage:img fromRect:out];
        if (!cg) return nil;
        CIImage *fixed = [CIImage imageWithCGImage:cg];
        CGImageRelease(cg);
        return fixed;
    }
}

#pragma mark - Sons courts (2.7.0)

// shortSong(url, opts) : telecharge (cache), decode en float mono 48 kHz (cache), joue UNE fois mixe au
// micro : live, salle des invites. Un nouveau son remplace celui en cours ; la musique est baissee pendant.
- (void)shortSong:(CDVInvokedUrlCommand *)command {
    NSString *s = [command argumentAtIndex:0 withDefault:@""];
    if (![s isKindOfClass:NSString.class] || !s.length) { [self fail:command.callbackId message:@"URL manquante"]; return; }
    NSURL *url = [s hasPrefix:@"/"] ? [NSURL fileURLWithPath:s] : [NSURL URLWithString:s];
    if (!url) { [self fail:command.callbackId message:@"URL invalide"]; return; }
    NSString *cid = command.callbackId;
    NSInteger gen = ++self.sfxGen;
    dispatch_async(self.sfxQueue, ^{
        @autoreleasepool {
            NSString *msg = nil;
            NSData *pcm = [self.sfxCache objectForKey:s];
            if (!pcm) {
                NSURL *file = url.isFileURL ? url : [self shortSongFile:url error:&msg];
                if (file) pcm = [self decodeShortSong:file error:&msg];
                if (pcm) [self.sfxCache setObject:pcm forKey:s cost:pcm.length];
            }
            if (!pcm) {
                NSString *m = [@"Son court : " stringByAppendingString:msg ?: @"?"];
                dispatch_async(dispatch_get_main_queue(), ^{ [self fail:cid message:m]; });
                return;
            }
            if (gen != self.sfxGen) {                    // arrete ou remplace pendant le telechargement
                dispatch_async(dispatch_get_main_queue(), ^{ [self ok:cid]; });
                return;
            }
            LHShortSong *ss = [LHShortSong new];
            ss.pcm = pcm;
            self.sfxNow = ss;
            dispatch_async(dispatch_get_main_queue(), ^{
                [self emit:@"step" extra:@{ @"message": [NSString stringWithFormat:@"son court : %.1f s mixe au live", pcm.length / sizeof(float) / (double)LH_MIX_RATE] }];
                [self ok:cid];
            });
        }
    });
}

// stopShortSong() : arrete le son court en cours (la musique remonte)
- (void)stopShortSong:(CDVInvokedUrlCommand *)command {
    self.sfxGen++;
    self.sfxNow = nil;
    [self ok:command.callbackId];
}

// sfxQueue : fichier local du son (telecharge une fois dans tmp/lhsfx)
- (NSURL *)shortSongFile:(NSURL *)url error:(NSString **)msg {
    NSURL *dir = [[NSURL fileURLWithPath:NSTemporaryDirectory()] URLByAppendingPathComponent:@"lhsfx" isDirectory:YES];
    [NSFileManager.defaultManager createDirectoryAtURL:dir withIntermediateDirectories:YES attributes:nil error:nil];
    // nom tire de toute l'adresse (le hash de NSString ne lit qu'une partie des longues chaines : collisions)
    NSString *safe = [[url.absoluteString componentsSeparatedByCharactersInSet:NSCharacterSet.alphanumericCharacterSet.invertedSet] componentsJoinedByString:@"_"];
    if (safe.length > 200) safe = [safe substringFromIndex:safe.length - 200];
    NSURL *dst = [dir URLByAppendingPathComponent:[safe stringByAppendingString:@".mp3"]];
    if ([NSFileManager.defaultManager fileExistsAtPath:dst.path]) return dst;
    __block NSURL *got = nil;
    __block NSString *err = nil;
    dispatch_semaphore_t sem = dispatch_semaphore_create(0);
    NSURLRequest *req = [NSURLRequest requestWithURL:url cachePolicy:NSURLRequestUseProtocolCachePolicy timeoutInterval:15];
    [[NSURLSession.sharedSession downloadTaskWithRequest:req completionHandler:^(NSURL *tmp, NSURLResponse *r, NSError *e) {
        NSInteger code = [r isKindOfClass:NSHTTPURLResponse.class] ? ((NSHTTPURLResponse *)r).statusCode : 200;
        if (tmp && code < 400) {
            [NSFileManager.defaultManager removeItemAtURL:dst error:nil];
            if ([NSFileManager.defaultManager moveItemAtURL:tmp toURL:dst error:nil]) got = dst;
        }
        if (!got) err = e.localizedDescription ?: [NSString stringWithFormat:@"telechargement impossible (%ld)", (long)code];
        dispatch_semaphore_signal(sem);
    }] resume];
    dispatch_semaphore_wait(sem, dispatch_time(DISPATCH_TIME_NOW, 20 * NSEC_PER_SEC));
    if (!got && msg) *msg = err ?: @"delai depasse";
    return got;
}

// sfxQueue : fichier -> float mono 48 kHz (format du mixage), au plus LH_SFX_MAX_SECONDS
- (NSData *)decodeShortSong:(NSURL *)file error:(NSString **)msg {
    NSError *e = nil;
    AVAudioFile *f = [[AVAudioFile alloc] initForReading:file error:&e];
    if (!f) { if (msg) *msg = e.localizedDescription ?: @"fichier illisible"; return nil; }
    double rate = f.processingFormat.sampleRate;
    AVAudioFrameCount n = (AVAudioFrameCount)MIN(f.length, (AVAudioFramePosition)(rate * LH_SFX_MAX_SECONDS));
    if (n == 0) { if (msg) *msg = @"fichier vide"; return nil; }
    AVAudioPCMBuffer *in = [[AVAudioPCMBuffer alloc] initWithPCMFormat:f.processingFormat frameCapacity:n];
    if (!in || ![f readIntoBuffer:in frameCount:n error:&e] || in.frameLength == 0) {
        if (msg) *msg = e.localizedDescription ?: @"lecture impossible";
        return nil;
    }
    AVAudioConverter *conv = [[AVAudioConverter alloc] initFromFormat:f.processingFormat toFormat:self.mixFormat];
    conv.downmix = YES;
    AVAudioFrameCount cap = (AVAudioFrameCount)ceil(in.frameLength * (double)LH_MIX_RATE / rate) + 2048;
    AVAudioPCMBuffer *out = [[AVAudioPCMBuffer alloc] initWithPCMFormat:self.mixFormat frameCapacity:cap];
    if (!conv || !out) { if (msg) *msg = @"conversion impossible"; return nil; }
    __block BOOL given = NO;
    [conv convertToBuffer:out error:&e withInputFromBlock:^AVAudioBuffer *(AVAudioPacketCount c, AVAudioConverterInputStatus *st) {
        if (given) { *st = AVAudioConverterInputStatus_EndOfStream; return nil; }
        given = YES; *st = AVAudioConverterInputStatus_HaveData; return in;
    }];
    if (out.frameLength == 0) { if (msg) *msg = e.localizedDescription ?: @"conversion vide"; return nil; }
    return [NSData dataWithBytes:out.floatChannelData[0] length:out.frameLength * sizeof(float)];
}

#pragma mark - Invités : commandes JS (1.6.0)

- (LHGuest *)guestById:(id)gid {
    if (![gid isKindOfClass:NSString.class]) return nil;
    for (LHGuest *g in [self guestSnapshot]) if ([g.gid isEqualToString:gid]) return g;
    return nil;
}

// Sur main : grille affichée ou non ; pas de miroir sur la PiP quand c'est la grille (les noms)
- (BOOL)gridShown { return self.gridForced && self.gridPlan.count > 0; }

- (void)updateMixDisplay {
    BOOL mixing = [self withOthers] || [self gridShown];
    self.mixView.hidden = !mixing;
    if (!mixing) [self.mixView.displayLayer flushAndRemoveImage];
    self.pipView.transform = (self.front && !mixing) ? CGAffineTransformMakeScale(-1, 1) : CGAffineTransformIdentity;
}

// Sur main. Plus il y a d'invités, plus le débit renvoyé à chacun baisse (comme Android)
- (void)guestsChanged {
    NSArray<LHGuest *> *gs = [self guestSnapshot];
    int bps = gs.count > 3 ? 500000 : 900000;
    for (LHGuest *g in gs) [g setMaxBitrate:bps];
    [self updateMixDisplay];
    [self updateAudioForGuests];
    [self emit:@"step" extra:@{ @"message": [NSString stringWithFormat:@"invités : %lu", (unsigned long)gs.count] }];
}

// Sur main (fin du live)
- (void)removeAllGuests {
    NSArray<LHGuest *> *gs;
    @synchronized (self.guests) { gs = [self.guests copy]; [self.guests removeAllObjects]; }
    [self.msBridge reset];
    for (LHGuest *g in gs) [g close];
    [self updateMixDisplay];
}

// guestAdd(id, nom, serveursIce) : une case pour l'invité ; ok() -> la page envoie costream_accept
- (void)guestAdd:(CDVInvokedUrlCommand *)command {
    id gid = [command argumentAtIndex:0];
    NSString *name = [command argumentAtIndex:1 withDefault:@"Invité"];
    NSArray *ice = [command argumentAtIndex:2 withDefault:@[]];
    dispatch_async(dispatch_get_main_queue(), ^{
        if (![gid isKindOfClass:NSString.class] || !self.live) { [self fail:command.callbackId message:@"Pas en live"]; return; }
        if ([self guestById:gid]) { [self ok:command.callbackId]; return; }
        if ([self guestSnapshot].count >= LH_MAX_GUESTS) { [self fail:command.callbackId message:@"Maximum d'invités"]; return; }
        LHGuest *g = [[LHGuest alloc] initWithId:gid name:([name isKindOfClass:NSString.class] ? name : @"Invité")
                                      iceServers:ice owner:self];
        @synchronized (self.guests) { [self.guests addObject:g]; }
        [self guestsChanged];
        [self ok:command.callbackId];
    });
}

// guestSignal(id, data) : offre ou candidat ICE de l'invité (relayé par la page)
- (void)guestSignal:(CDVInvokedUrlCommand *)command {
    id gid = [command argumentAtIndex:0];
    NSDictionary *data = [command argumentAtIndex:1 withDefault:@{}];
    dispatch_async(dispatch_get_main_queue(), ^{
        LHGuest *g = [self guestById:gid];
        if (g && [data isKindOfClass:NSDictionary.class]) [g handleSignal:data];
    });
}

- (void)guestRemove:(CDVInvokedUrlCommand *)command {
    id gid = [command argumentAtIndex:0];
    dispatch_async(dispatch_get_main_queue(), ^{
        LHGuest *g = [self guestById:gid];
        if (!g) return;
        @synchronized (self.guests) { [self.guests removeObject:g]; }
        [self.msBridge closeOwner:g.gid];   // avant de fermer son usine WebRTC
        [g close];
        [self guestsChanged];
    });
}

// Caméra de l'invité coupée : initiale dans sa case
- (void)guestSetCam:(CDVInvokedUrlCommand *)command {
    [self guestById:[command argumentAtIndex:0]].camOn = [[command argumentAtIndex:1 withDefault:@YES] boolValue];
}

// Micro coupé (par l'invité ou le streamer) : icône dans sa case + son retiré partout
- (void)guestSetMic:(CDVInvokedUrlCommand *)command {
    [self guestById:[command argumentAtIndex:0]].micOn = [[command argumentAtIndex:1 withDefault:@YES] boolValue];
}

#pragma mark - Invité natif : commandes JS (1.9.0)

// Caméra / micro / son en marche : live (streamer) ou appel (invité natif)
- (BOOL)mediaActive { return self.live || self.callMode; }

// 2.2.0 : la caméra part à la salle mediasoup (le serveur fait le live, plus d'encodage local)
- (BOOL)toRoom { return self.msBridge.main.sending; }

// Avec d'autres personnes : invités (streamer) ou appel (invité natif) -> mélange, haut-parleur, écho
- (BOOL)withOthers { return self.callMode || [self guestSnapshot].count > 0; }

// callStart() : après startPreview (appel vidéo) ou directement en audio seul.
// Micro + annulation d'écho + haut-parleur, grille à l'écran et en PiP.
// L'appel lui-même passe par la salle mediasoup (owner "main" : ma caméra, mon micro, les autres reçus).
// callStart([{ audioOnly: true }]) : micro seul — la session caméra n'est pas requise,
// l'audio (AVAudioEngine + mediasoup) n'en dépend pas.
- (void)callStart:(CDVInvokedUrlCommand *)command {
    NSDictionary *opts = [command argumentAtIndex:0 withDefault:[NSDictionary dictionary]];
    BOOL audioOnly = [opts isKindOfClass:NSDictionary.class] && [opts[@"audioOnly"] boolValue];
    dispatch_async(dispatch_get_main_queue(), ^{
        if (self.live) { [self fail:command.callbackId message:@"Déjà en live"]; return; }
        if (!audioOnly && !self.session) { [self fail:command.callbackId message:@"Caméra non démarrée"]; return; }
        if (self.callMode) { [self ok:command.callbackId]; return; }
        self.callMode = YES;
        self.voiceBlocked = NO;
        self.mixAnchor = kCMTimeInvalid;
        LHRingClear(&self->_spkRing);
        NSError *err = nil;
        if (![self activateRecordingAudioSession:&err] || ![self startAudioEngine:&err]) {
            self.callMode = NO;
            [self stopAudioEngine];
            [self restorePlaybackAudioSession];
            [self fail:command.callbackId message:[@"Micro : " stringByAppendingString:err.localizedDescription ?: @"?"]];
            return;
        }
        [self startFillerTimer];
        if (!audioOnly) {
            if (self.pipEnabled) { if (@available(iOS 14.2, *)) self.pip.canStartPictureInPictureAutomaticallyFromInline = YES; }
        }
        [self updateMixDisplay];
        [self emit:@"step" extra:@{ @"message": audioOnly ? @"appel natif : micro en marche (audio seul)" : @"appel natif : micro + caméra en marche" }];
        [self ok:command.callbackId];
    });
}

- (void)callStopInternal {
    if (!self.callMode) return;
    self.callMode = NO;
    self.callPeers = nil;
    self.gridBgGen++;                                      // 2.8.0 : fond du live oublie
    self.gridBgImage = nil;
    [self stopFillerTimer];
    [self stopAudioEngine];
    [self.msBridge reset];
    if (@available(iOS 14.2, *)) self.pip.canStartPictureInPictureAutomaticallyFromInline = NO;
    if (self.pip.isPictureInPictureActive) [self.pip stopPictureInPicture];
    [self restorePlaybackAudioSession];
    [self updateMixDisplay];
}

- (void)callStop:(CDVInvokedUrlCommand *)command {
    dispatch_async(dispatch_get_main_queue(), ^{
        [self callStopInternal];
        [self ok:command.callbackId];
    });
}

// callRoom([{ id, name, cam, mic }], monId) : participants dans l'ordre des cases (0 = streamer)
- (void)callRoom:(CDVInvokedUrlCommand *)command {
    NSArray *list = [command argumentAtIndex:0 withDefault:@[]];
    NSString *me = [NSString stringWithFormat:@"%@", [command argumentAtIndex:1 withDefault:@""]];
    if (![list isKindOfClass:NSArray.class]) return;
    NSMutableArray<LHCallPeer *> *peers = [NSMutableArray new];
    for (NSDictionary *d in list) {
        if (![d isKindOfClass:NSDictionary.class]) continue;
        LHCallPeer *p = [LHCallPeer new];
        p.pid = [NSString stringWithFormat:@"%@", d[@"id"] ?: @""];
        p.name = [d[@"name"] isKindOfClass:NSString.class] ? d[@"name"] : @"";
        p.camOn = ![d[@"cam"] isEqual:@NO];
        p.micOn = ![d[@"mic"] isEqual:@NO];
        p.isMe = [p.pid isEqualToString:me];
        p.isHost = peers.count == 0;
        CGRect r;
        if (LHRectFrom(d[@"rect"], &r)) { p.rect = r; p.hasRect = YES; }
        [peers addObject:p];
    }
    self.callPeers = peers;
}

// setGrid([{ id, name, rect: [x, y, w, h] }], forced) (2.3.0) : cases de MA grille (streamer), calculees par la
// page avec la meme fonction que le serveur -> image, PiP et etiquettes HTML identiques. Case 0 = streamer.
// [] = disposition historique. forced = disposition a places fixes (grille meme seul).
- (void)setGrid:(CDVInvokedUrlCommand *)command {
    NSArray *list = [command argumentAtIndex:0 withDefault:@[]];
    BOOL forced = [[command argumentAtIndex:1 withDefault:@NO] boolValue];
    NSMutableArray<NSDictionary *> *plan = [NSMutableArray new];
    if ([list isKindOfClass:NSArray.class]) {
        for (NSDictionary *d in list) {
            if (![d isKindOfClass:NSDictionary.class]) continue;
            CGRect r;
            if (!LHRectFrom(d[@"rect"], &r)) continue;
            NSString *name = [d[@"name"] isKindOfClass:NSString.class] ? d[@"name"] : @"";
            [plan addObject:@{ @"id": [NSString stringWithFormat:@"%@", d[@"id"] ?: @""], @"name": name,
                               @"rect": [NSValue valueWithCGRect:r] }];
            if (plan.count >= LH_MAX_GUESTS + 1) break;
        }
    }
    dispatch_async(dispatch_get_main_queue(), ^{
        self.gridPlan = plan.count ? plan : nil;
        self.gridForced = forced && plan.count > 0;
        [self updateMixDisplay];
        [self ok:command.callbackId];
    });
}

#pragma mark - Salle mediasoup : commandes JS (1.7.0)

// ms(op, args) : une opération sur une connexion native (voir LHMsBridge) -> ok(résultat) | fail(message)
- (void)ms:(CDVInvokedUrlCommand *)command {
    NSString *op = [command argumentAtIndex:0 withDefault:@""];
    NSDictionary *args = [command argumentAtIndex:1 withDefault:@{}];
    NSString *cb = command.callbackId;
    dispatch_async(dispatch_get_main_queue(), ^{
        if (![op isKindOfClass:NSString.class]) { [self fail:cb message:@"opération invalide"]; return; }
        [self.msBridge call:op args:args done:^(id result, NSString *error) {
            if (error) { [self fail:cb message:error]; return; }
            CDVPluginResult *r = [result isKindOfClass:NSDictionary.class]
                ? [CDVPluginResult resultWithStatus:CDVCommandStatus_OK messageAsDictionary:result]
                : [CDVPluginResult resultWithStatus:CDVCommandStatus_OK];
            [self.commandDelegate sendPluginResult:r callbackId:cb];
        }];
    });
}

#pragma mark - LHGuestOwner (main)

- (void)guest:(LHGuest *)guest signal:(NSDictionary *)data {
    NSData *json = [NSJSONSerialization dataWithJSONObject:data options:0 error:nil];
    if (!json) return;
    [self emit:@"rtcSignal" extra:@{ @"id": guest.gid, @"data": [[NSString alloc] initWithData:json encoding:NSUTF8StringEncoding] }];
}

- (void)guest:(LHGuest *)guest state:(NSString *)state {
    [self emit:@"rtcState" extra:@{ @"id": guest.gid, @"message": state ?: @"" }];
}

#pragma mark - App / interruptions

// Début du swipe : l'aperçu passe au-dessus de la WebView pour qu'iOS le voie et lance la PiP
- (void)appWillResignActive {
    // Sans PiP (configure pip:false) l'aperçu reste toujours SOUS la WebView
    if (!self.pipEnabled || ![self mediaActive] || !self.container || self.container.hidden) return;
    [self.webView.superview bringSubviewToFront:self.container];
}

// Retour : l'aperçu repasse sous la WebView (HTML de nouveau visible)
- (void)appDidBecomeActive {
    // Retour par l'icône de l'app alors que le PiP est ouvert : sans ça on voyait la caméra deux fois
    // (fenêtre PiP + page du live). On ferme le PiP, l'app reprend l'affichage.
    if (self.pip.isPictureInPictureActive) {
        NSLog(@"[LiveHost] retour dans l'app avec le PiP ouvert : fermeture du PiP");
        [self.pip stopPictureInPicture];
    }
    if (!self.container) return;
    if (self.miniFloating) { [self.webView.superview insertSubview:self.container aboveSubview:self.webView]; return; }
    [self.webView.superview insertSubview:self.container belowSubview:self.webView];
}

- (void)sessionInterrupted:(NSNotification *)n {
    if (n.object != self.session) return;
    NSInteger reason = [n.userInfo[AVCaptureSessionInterruptionReasonKey] integerValue];
    NSString *why = reason == AVCaptureSessionInterruptionReasonVideoDeviceNotAvailableInBackground
        ? @"caméra coupée en arrière-plan (pas d'entitlement)"
        : [NSString stringWithFormat:@"raison %ld", (long)reason];
    [self emit:@"interrupted" extra:@{ @"message": why }];
}

- (void)sessionInterruptionEnded:(NSNotification *)n {
    if (n.object != self.session) return;
    [self emit:@"interruptionEnded" extra:nil];
}

@end
