#import "LHFace3D.h"
#import <Metal/Metal.h>
#import <MetalKit/MetalKit.h>
#import <CoreImage/CoreImage.h>
#import <QuartzCore/QuartzCore.h>
#import <simd/simd.h>
#import <MediaPipeTasksVision/MediaPipeTasksVision.h>

/*
 * Accessoires 3D maison (lunettes, chapeaux, chaines...) poses sur le visage, sans DeepAR ni FaceBetter.
 * Meme moteur que LHFace3D.java (Android) :
 *
 *   image camera reduite (256 de large, BGRA) -> MediaPipe Face Landmarker (CPU, 1 visage, une image a la fois)
 *     -> matrice de pose de la tete (repere de la tete de reference MediaPipe, en cm)
 *   modele GLB (www/face3d/<nom>.glb, exporte de Blender par fm_face3d.py, 1 unite = 1 cm)
 *     -> dessine par Metal dans une copie de l'image camera avec la derniere pose (perspective MediaPipe : 63 degres)
 *
 * Tout ce qui s'appelle "occluder" (objet, maillage ou materiau) n'est pas affiche mais cache ce qui est
 * derriere (la tete cache les branches des lunettes). Memes 3 passes, meme shader et memes filtres de pose qu'Android.
 * setModel / newProcessed / stop : LiveHost.videoQueue. Resultat MediaPipe : sa propre file (etat sous @synchronized).
 */

static const double kLHF3LostMs = 400;     // plus de visage depuis : l'accessoire disparait
static const float kLHF3IpdCm = 6.3f;      // distance interpupillaire de reference
static const float kLHF3FovY = 63.f;       // meme perspective que MediaPipe
static const size_t kLHF3DetW = 256;       // largeur de l'image analysee (comme Android)
static const float kLHF3FaceWidthCm = 14.f;
static const float kLHF3NecklaceScale = 8.f;

typedef struct {
    simd_float4x4 mvp, mv, nm;
    simd_float4 color, emit, prm;          // prm : metal, rugosite, seuil alpha, texture (0/1)
} LHF3Uniforms;

// Shader : traduction exacte du shader GLES2 d'Android (couleurs glTF en lineaire, sortie en sRGB)
static NSString *const kLHF3Shader =
    @"#include <metal_stdlib>\n"
    "using namespace metal;\n"
    "struct V { packed_float3 p; packed_float3 n; float2 uv; };\n"
    "struct U { float4x4 mvp; float4x4 mv; float4x4 nm; float4 color; float4 emit; float4 prm; };\n"
    "struct O { float4 pos [[position]]; float3 vp; float3 vn; float2 uv; };\n"
    "vertex O f3_vs(uint vid [[vertex_id]], const device V *vs [[buffer(0)]], constant U &u [[buffer(1)]]) {\n"
    "  V v = vs[vid]; O o; float4 p = float4(float3(v.p), 1.0f);\n"
    "  o.pos = u.mvp * p; o.vp = (u.mv * p).xyz; o.vn = normalize((u.nm * float4(float3(v.n), 0.0f)).xyz); o.uv = v.uv;\n"
    "  return o; }\n"
    "fragment float4 f3_fs(O in [[stage_in]], constant U &u [[buffer(1)]],\n"
    "                      texture2d<float> tex [[texture(0)]], sampler sm [[sampler(0)]]) {\n"
    "  float4 base = u.color;\n"
    "  if (u.prm.w > 0.5f) { float4 t = tex.sample(sm, in.uv); base *= float4(pow(t.rgb, float3(2.2f)), t.a); }\n"
    "  if (base.a < u.prm.z) discard_fragment();\n"
    "  float3 N = normalize(in.vn), Vv = normalize(-in.vp); if (dot(N, Vv) < 0.0f) N = -N;\n"
    "  float3 L = normalize(float3(0.35f, 0.7f, 1.0f)), H = normalize(L + Vv);\n"
    "  float diff = max(dot(N, L), 0.0f), nv = max(dot(N, Vv), 0.0f);\n"
    "  float r = clamp(u.prm.y, 0.04f, 1.0f), gloss = (1.0f - r) * (1.0f - r);\n"
    "  float sky = 0.5f + 0.5f * N.y;\n"
    "  float3 amb = mix(float3(0.20f, 0.19f, 0.18f), float3(0.42f, 0.42f, 0.44f), float3(sky));\n"
    "  float spec = pow(max(dot(N, H), 0.0f), mix(300.0f, 8.0f, r)) * gloss;\n"
    "  float3 R = reflect(-Vv, N);\n"
    "  float3 env = mix(float3(0.10f, 0.09f, 0.08f), float3(0.85f, 0.86f, 0.88f), float3(smoothstep(-0.5f, 0.9f, R.y)));\n"
    "  float3 F0 = mix(float3(0.04f), base.rgb, float3(u.prm.x));\n"
    "  float3 F = F0 + (float3(1.0f) - F0) * (min(pow(1.0f - nv, 5.0f), 0.5f) * gloss);\n"
    "  float3 c = base.rgb * (amb + 0.85f * diff) * (1.0f - u.prm.x)\n"
    "           + env * F * mix(0.25f, 1.0f, u.prm.x) + spec * mix(float3(0.6f), base.rgb, float3(u.prm.x)) + u.emit.xyz;\n"
    "  c = pow(saturate(c), float3(1.0f / 2.2f));\n"
    "  float a = saturate(base.a + spec * (1.0f - base.a));\n"
    "  return float4(c, a); }\n";

// ---------------------------------------------------------------- petits outils

static double LHF3NowMs(void) { return CACurrentMediaTime() * 1000.0; }

static NSArray *LHF3A(id o) { return [o isKindOfClass:NSArray.class] ? o : nil; }
static NSDictionary *LHF3D(id o) { return [o isKindOfClass:NSDictionary.class] ? o : nil; }
static double LHF3N(id o, double def) { return [o isKindOfClass:NSNumber.class] ? [o doubleValue] : def; }
static NSString *LHF3S(id o) { return [o isKindOfClass:NSString.class] ? o : @""; }
static id LHF3At(id arr, NSInteger i) {
    NSArray *a = LHF3A(arr);
    return (a && i >= 0 && i < (NSInteger)a.count) ? a[(NSUInteger)i] : nil;
}
static BOOL LHF3IsOccluder(NSString *name) { return [name.lowercaseString containsString:@"occluder"]; }
__attribute__((noreturn)) static void LHF3Throw(NSString *why) { @throw [NSException exceptionWithName:@"LHFace3D" reason:why userInfo:nil]; }

static uint32_t LHF3U32(const uint8_t *p) { uint32_t v; memcpy(&v, p, 4); return CFSwapInt32LittleToHost(v); }
static uint16_t LHF3U16(const uint8_t *p) { uint16_t v; memcpy(&v, p, 2); return CFSwapInt16LittleToHost(v); }

// Tableau de 16 flottants en colonnes (glTF, MediaPipe, android.opengl.Matrix) -> matrice simd
static simd_float4x4 LHF3Mat4(const float *f) {
    return simd_matrix(simd_make_float4(f[0], f[1], f[2], f[3]), simd_make_float4(f[4], f[5], f[6], f[7]),
                       simd_make_float4(f[8], f[9], f[10], f[11]), simd_make_float4(f[12], f[13], f[14], f[15]));
}

// Perspective a droite (camera vers -Z), profondeur Metal 0..1
static simd_float4x4 LHF3Perspective(float fovyDeg, float aspect, float n, float f) {
    float y = 1.f / tanf(fovyDeg * (float)M_PI / 360.f);
    return simd_matrix(simd_make_float4(y / aspect, 0, 0, 0), simd_make_float4(0, y, 0, 0),
                       simd_make_float4(0, 0, f / (n - f), -1), simd_make_float4(0, 0, n * f / (n - f), 0));
}

// Quaternions : memes fonctions qu'Android (matrices en colonnes)
static float LHF3Dot(const float *a, const float *b) { return a[0]*b[0] + a[1]*b[1] + a[2]*b[2] + a[3]*b[3]; }
static void LHF3Quat(const float *m, float *q) {
    float tr = m[0] + m[5] + m[10];
    if (tr > 0.f) {
        float s = sqrtf(tr + 1.f) * 2.f;
        q[3] = .25f*s; q[0] = (m[6]-m[9])/s; q[1] = (m[8]-m[2])/s; q[2] = (m[1]-m[4])/s;
    } else if (m[0] > m[5] && m[0] > m[10]) {
        float s = sqrtf(1.f + m[0]-m[5]-m[10]) * 2.f;
        q[3] = (m[6]-m[9])/s; q[0] = .25f*s; q[1] = (m[4]+m[1])/s; q[2] = (m[8]+m[2])/s;
    } else if (m[5] > m[10]) {
        float s = sqrtf(1.f + m[5]-m[0]-m[10]) * 2.f;
        q[3] = (m[8]-m[2])/s; q[0] = (m[4]+m[1])/s; q[1] = .25f*s; q[2] = (m[9]+m[6])/s;
    } else {
        float s = sqrtf(1.f + m[10]-m[0]-m[5]) * 2.f;
        q[3] = (m[1]-m[4])/s; q[0] = (m[8]+m[2])/s; q[1] = (m[9]+m[6])/s; q[2] = .25f*s;
    }
    float n = sqrtf(LHF3Dot(q, q));
    if (n > 0.f) for (int i = 0; i < 4; i++) q[i] /= n;
}
static void LHF3Slerp(const float *a, const float *b, float t, float *out) {
    float d = LHF3Dot(a, b), end[4] = { b[0], b[1], b[2], b[3] };
    if (d < 0.f) { for (int i = 0; i < 4; i++) end[i] = -b[i]; d = -d; }
    if (d > .9995f) {
        for (int i = 0; i < 4; i++) out[i] = a[i] + (end[i]-a[i])*t;
        float n = sqrtf(LHF3Dot(out, out));
        if (n > 0.f) for (int i = 0; i < 4; i++) out[i] /= n;
        return;
    }
    double theta = acos(MAX(-1.f, MIN(1.f, d)));
    float x = (float)(sin((1-t)*theta)/sin(theta)), y = (float)(sin(t*theta)/sin(theta));
    for (int i = 0; i < 4; i++) out[i] = x*a[i] + y*end[i];
}
static void LHF3RotToMatrix(const float *q, float *m) {
    float x = q[0], y = q[1], z = q[2], w = q[3];
    m[0]=1-2*(y*y+z*z); m[1]=2*(x*y+z*w); m[2]=2*(x*z-y*w);
    m[4]=2*(x*y-z*w); m[5]=1-2*(x*x+z*z); m[6]=2*(y*z+x*w);
    m[8]=2*(x*z+y*w); m[9]=2*(y*z-x*w); m[10]=1-2*(x*x+y*y);
}

static CVPixelBufferPoolRef LHF3NewPool(size_t w, size_t h) {
    NSDictionary *attrs = @{ (id)kCVPixelBufferPixelFormatTypeKey: @(kCVPixelFormatType_32BGRA),
                             (id)kCVPixelBufferWidthKey: @(w), (id)kCVPixelBufferHeightKey: @(h),
                             (id)kCVPixelBufferIOSurfacePropertiesKey: @{},
                             (id)kCVPixelBufferMetalCompatibilityKey: @YES };
    CVPixelBufferPoolRef p = NULL;
    CVPixelBufferPoolCreate(kCFAllocatorDefault, NULL, (__bridge CFDictionaryRef)attrs, &p);
    return p;
}

// ---------------------------------------------------------------- modele

@interface LHF3Material : NSObject
@property (nonatomic) simd_float4 color;
@property (nonatomic) simd_float3 emit;
@property (nonatomic) float metal, rough, cutoff;
@property (nonatomic, strong) id<MTLTexture> tex;
@property (nonatomic) BOOL blend, doubleSided, occluder;
@end
@implementation LHF3Material
- (instancetype)init {
    if ((self = [super init])) {
        _color = simd_make_float4(1, 1, 1, 1); _emit = simd_make_float3(0, 0, 0);
        _metal = 1; _rough = 1; _cutoff = -1;
    }
    return self;
}
@end

@interface LHF3Prim : NSObject
@property (nonatomic, strong) id<MTLBuffer> vbuf, ibuf;
@property (nonatomic) NSUInteger count;
@property (nonatomic) BOOL idx32;
@property (nonatomic) simd_float4x4 world;
@property (nonatomic, strong) LHF3Material *mat;
@end
@implementation LHF3Prim
@end

// ---------------------------------------------------------------- LHFace3D

@interface LHFace3D () <MPPFaceLandmarkerLiveStreamDelegate>
@end

@implementation LHFace3D {
    // suivi (sous @synchronized(self))
    MPPFaceLandmarker *_lm;
    MPPImage *_pending;                // image en cours d'analyse, gardee jusqu'au resultat
    BOOL _starting, _closed, _busy, _errorSent;
    float _pose[16], _prev[16];        // tete -> camera (colonnes)
    BOOL _hasPose, _hasPrev;
    double _poseMs, _prevMs;
    float _widthScale, _faceScale, _necklaceScaleCorrection;
    NSInteger _lastTs;
    size_t _detW, _detH;
    dispatch_queue_t _work;
    CVPixelBufferPoolRef _detPool;

    // modele et rendu (videoQueue)
    NSString *_modelName;
    NSMutableArray<LHF3Prim *> *_prims;
    id<MTLDevice> _dev;
    id<MTLCommandQueue> _queue;
    id<MTLRenderPipelineState> _pipeOcc, _pipeOpaque, _pipeBlend;
    id<MTLDepthStencilState> _dsWrite, _dsRead;
    id<MTLSamplerState> _sampler;
    id<MTLTexture> _white, _depth;
    CVMetalTextureCacheRef _texCache;
    CVPixelBufferPoolRef _outPool;
    size_t _outW, _outH;
    CIContext *_ci;
    MTKTextureLoader *_loader;

    // lecture du GLB (temporaire)
    NSDictionary *_gj;
    NSData *_bin;
    NSMutableDictionary<NSNumber *, id<MTLTexture>> *_texByIndex;
}

- (instancetype)init {
    if ((self = [super init])) {
        _modelName = @"";
        _prims = [NSMutableArray array];
        _widthScale = 1.f;
        _faceScale = 1.f;
        _necklaceScaleCorrection = 1.f;
        _detW = kLHF3DetW; _detH = 455;
        _work = dispatch_queue_create("livehost.face3d", DISPATCH_QUEUE_SERIAL);
    }
    return self;
}

- (void)dealloc {
    if (_outPool) CVPixelBufferPoolRelease(_outPool);
    if (_detPool) CVPixelBufferPoolRelease(_detPool);
    if (_texCache) CFRelease(_texCache);
}

- (void)step:(NSString *)m {
    NSLog(@"[LHFace3D] %@", m);
    void (^h)(NSString *, NSString *) = self.onMessage;
    if (h) h(@"step", m);
}

- (void)fail:(NSString *)m {
    @synchronized (self) {
        if (_errorSent) return;
        _errorSent = YES;
    }
    NSString *t = [@"3D " stringByAppendingString:m];
    NSLog(@"[LHFace3D] %@", t);
    void (^h)(NSString *, NSString *) = self.onMessage;
    if (h) h(@"error", t);
}

static BOOL LHF3Err(NSError **error, NSInteger code, NSString *msg) {
    if (error) *error = [NSError errorWithDomain:@"LiveHost.Face3D" code:code
                                        userInfo:@{ NSLocalizedDescriptionKey: msg }];
    return NO;
}

// ================================================================== Metal

- (BOOL)setupMetal:(NSError **)error {
    if (_dev) return YES;
    id<MTLDevice> dev = MTLCreateSystemDefaultDevice();
    if (!dev) return LHF3Err(error, 3, @"3D : Metal indisponible");
    NSError *e = nil;
    id<MTLLibrary> lib = [dev newLibraryWithSource:kLHF3Shader options:nil error:&e];
    if (!lib) return LHF3Err(error, 4, [@"3D : shader " stringByAppendingString:e.localizedDescription ?: @"?"]);

    MTLRenderPipelineDescriptor *pd = [MTLRenderPipelineDescriptor new];
    pd.vertexFunction = [lib newFunctionWithName:@"f3_vs"];
    pd.fragmentFunction = [lib newFunctionWithName:@"f3_fs"];
    pd.colorAttachments[0].pixelFormat = MTLPixelFormatBGRA8Unorm;
    pd.depthAttachmentPixelFormat = MTLPixelFormatDepth32Float;
    // 1) caches : profondeur seule  2) opaques  3) transparents ; l'alpha de l'image camera reste a 1
    pd.colorAttachments[0].writeMask = MTLColorWriteMaskNone;
    id<MTLRenderPipelineState> occ = [dev newRenderPipelineStateWithDescriptor:pd error:&e];
    pd.colorAttachments[0].writeMask = MTLColorWriteMaskRed | MTLColorWriteMaskGreen | MTLColorWriteMaskBlue;
    id<MTLRenderPipelineState> opaque = occ ? [dev newRenderPipelineStateWithDescriptor:pd error:&e] : nil;
    pd.colorAttachments[0].blendingEnabled = YES;
    pd.colorAttachments[0].rgbBlendOperation = MTLBlendOperationAdd;
    pd.colorAttachments[0].alphaBlendOperation = MTLBlendOperationAdd;
    pd.colorAttachments[0].sourceRGBBlendFactor = MTLBlendFactorSourceAlpha;
    pd.colorAttachments[0].destinationRGBBlendFactor = MTLBlendFactorOneMinusSourceAlpha;
    pd.colorAttachments[0].sourceAlphaBlendFactor = MTLBlendFactorZero;
    pd.colorAttachments[0].destinationAlphaBlendFactor = MTLBlendFactorOne;
    id<MTLRenderPipelineState> blend = opaque ? [dev newRenderPipelineStateWithDescriptor:pd error:&e] : nil;
    if (!occ || !opaque || !blend)
        return LHF3Err(error, 5, [@"3D : programme " stringByAppendingString:e.localizedDescription ?: @"?"]);

    MTLDepthStencilDescriptor *dd = [MTLDepthStencilDescriptor new];
    dd.depthCompareFunction = MTLCompareFunctionLessEqual;
    dd.depthWriteEnabled = YES;
    _dsWrite = [dev newDepthStencilStateWithDescriptor:dd];
    dd.depthWriteEnabled = NO;
    _dsRead = [dev newDepthStencilStateWithDescriptor:dd];

    MTLSamplerDescriptor *sd = [MTLSamplerDescriptor new];
    sd.minFilter = MTLSamplerMinMagFilterLinear;
    sd.magFilter = MTLSamplerMinMagFilterLinear;
    sd.mipFilter = MTLSamplerMipFilterLinear;
    sd.sAddressMode = MTLSamplerAddressModeRepeat;
    sd.tAddressMode = MTLSamplerAddressModeRepeat;
    _sampler = [dev newSamplerStateWithDescriptor:sd];

    // Texture blanche 1x1 : toujours une texture liee, meme pour les materiaux sans image
    MTLTextureDescriptor *wd = [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:MTLPixelFormatRGBA8Unorm
                                                                                  width:1 height:1 mipmapped:NO];
    _white = [dev newTextureWithDescriptor:wd];
    const uint8_t px[4] = { 255, 255, 255, 255 };
    [_white replaceRegion:MTLRegionMake2D(0, 0, 1, 1) mipmapLevel:0 withBytes:px bytesPerRow:4];

    if (CVMetalTextureCacheCreate(kCFAllocatorDefault, NULL, dev, NULL, &_texCache) != kCVReturnSuccess)
        return LHF3Err(error, 6, @"3D : cache de textures Metal indisponible");
    // Valeurs telles quelles (pas de conversion d'espace couleur) : meme rendu que les autres effets de LiveHost
    _ci = [CIContext contextWithMTLDevice:dev options:@{ kCIContextWorkingColorSpace: [NSNull null],
                                                         kCIContextOutputColorSpace: [NSNull null],
                                                         kCIContextCacheIntermediates: @NO }];
    _loader = [[MTKTextureLoader alloc] initWithDevice:dev];
    _queue = [dev newCommandQueue];
    _pipeOcc = occ; _pipeOpaque = opaque; _pipeBlend = blend;
    _dev = dev;
    return YES;
}

- (BOOL)render:(CIImage *)img to:(CVPixelBufferRef)out {
    CIRenderDestination *dst = [[CIRenderDestination alloc] initWithPixelBuffer:out];
    NSError *e = nil;
    CIRenderTask *task = [_ci startTaskToRender:img toDestination:dst error:&e];
    return task && [task waitUntilCompletedAndReturnError:&e] != nil;
}

// ================================================================== modele

- (BOOL)setModel:(NSString *)model error:(NSError **)error {
    NSCharacterSet *bad = [[NSCharacterSet characterSetWithCharactersInString:
        @"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-"] invertedSet];
    NSString *name = [[(model ?: @"") componentsSeparatedByCharactersInSet:bad] componentsJoinedByString:@""];
    if (name.length && [name isEqualToString:_modelName]) return YES;
    [_prims removeAllObjects];
    _modelName = @"";
    if (!name.length) return YES;
    if (![self setupMetal:error]) return NO;

    NSString *dir = [NSBundle.mainBundle.resourcePath stringByAppendingPathComponent:@"www/face3d"];
    NSData *d = [NSData dataWithContentsOfFile:[dir stringByAppendingPathComponent:[name stringByAppendingString:@".glb"]]];
    NSString *why = d ? [self loadGlb:d] : @"fichier absent";
    if (why) {
        [_prims removeAllObjects];
        return LHF3Err(error, 2, [NSString stringWithFormat:@"3D : %@.glb illisible (%@)", name, why]);
    }
    _modelName = name;
    [self step:[NSString stringWithFormat:@"3D : %@ charge (%lu parties)", name, (unsigned long)_prims.count]];
    [self startTracker];
    return YES;
}

// GLB (glTF 2.0 binaire) -> _prims ; nil si tout va bien, sinon la raison
- (NSString *)loadGlb:(NSData *)d {
    @try {
        const uint8_t *b = d.bytes;
        NSUInteger len = d.length;
        if (len < 20 || LHF3U32(b) != 0x46546C67) return @"pas un fichier GLB";
        NSUInteger jsonLen = LHF3U32(b + 12);
        if (20 + jsonLen > len) return @"GLB tronque";
        NSDictionary *gj = LHF3D([NSJSONSerialization JSONObjectWithData:[d subdataWithRange:NSMakeRange(20, jsonLen)]
                                                                 options:0 error:nil]);
        if (!gj) return @"JSON illisible";
        NSUInteger binAt = 20 + jsonLen;
        NSData *bin = nil;
        if (binAt + 8 <= len) {
            NSUInteger binLen = LHF3U32(b + binAt);
            if (binAt + 8 + binLen <= len) bin = [d subdataWithRange:NSMakeRange(binAt + 8, binLen)];
        }
        _gj = gj; _bin = bin; _texByIndex = [NSMutableDictionary dictionary];

        NSMutableArray<LHF3Material *> *mats = [NSMutableArray array];
        for (id m in LHF3A(gj[@"materials"])) [mats addObject:[self material:LHF3D(m) ?: @{}]];
        NSDictionary *scene = LHF3D(LHF3At(gj[@"scenes"], (NSInteger)LHF3N(gj[@"scene"], 0)));
        for (id r in LHF3A(scene[@"nodes"]))
            [self node:(NSInteger)LHF3N(r, -1) parent:matrix_identity_float4x4 occluder:NO mats:mats depth:0];
        if (!_prims.count) return @"aucun maillage";
        return nil;
    } @catch (NSException *ex) {
        return ex.reason ?: @"erreur";
    } @finally {
        _gj = nil; _bin = nil; _texByIndex = nil;
    }
}

- (void)node:(NSInteger)i parent:(simd_float4x4)parent occluder:(BOOL)occ
        mats:(NSArray<LHF3Material *> *)mats depth:(int)depth {
    NSDictionary *n = LHF3D(LHF3At(_gj[@"nodes"], i));
    if (!n || depth > 64) return;
    float f[16];
    NSArray *mx = LHF3A(n[@"matrix"]);
    if (mx.count == 16) {
        for (int k = 0; k < 16; k++) f[k] = (float)LHF3N(mx[k], 0);
    } else {
        NSArray *ta = LHF3A(n[@"translation"]), *ra = LHF3A(n[@"rotation"]), *sa = LHF3A(n[@"scale"]);
        float t[3] = { 0, 0, 0 }, r[4] = { 0, 0, 0, 1 }, s[3] = { 1, 1, 1 };
        if (ta.count >= 3) for (int k = 0; k < 3; k++) t[k] = (float)LHF3N(ta[k], 0);
        if (ra.count >= 4) for (int k = 0; k < 4; k++) r[k] = (float)LHF3N(ra[k], k == 3 ? 1 : 0);
        if (sa.count >= 3) for (int k = 0; k < 3; k++) s[k] = (float)LHF3N(sa[k], 1);
        float x = r[0], y = r[1], z = r[2], w = r[3];
        f[0] = (1 - 2 * (y * y + z * z)) * s[0]; f[1] = 2 * (x * y + z * w) * s[0]; f[2] = 2 * (x * z - y * w) * s[0]; f[3] = 0;
        f[4] = 2 * (x * y - z * w) * s[1]; f[5] = (1 - 2 * (x * x + z * z)) * s[1]; f[6] = 2 * (y * z + x * w) * s[1]; f[7] = 0;
        f[8] = 2 * (x * z + y * w) * s[2]; f[9] = 2 * (y * z - x * w) * s[2]; f[10] = (1 - 2 * (x * x + y * y)) * s[2]; f[11] = 0;
        f[12] = t[0]; f[13] = t[1]; f[14] = t[2]; f[15] = 1;
    }
    simd_float4x4 world = simd_mul(parent, LHF3Mat4(f));
    occ = occ || LHF3IsOccluder(LHF3S(n[@"name"]));
    if ([n[@"mesh"] isKindOfClass:NSNumber.class]) {
        NSDictionary *mesh = LHF3D(LHF3At(_gj[@"meshes"], [n[@"mesh"] integerValue]));
        BOOL mOcc = occ || LHF3IsOccluder(LHF3S(mesh[@"name"]));
        for (id po in LHF3A(mesh[@"primitives"])) {
            NSDictionary *p = LHF3D(po);
            if (!p || (NSInteger)LHF3N(p[@"mode"], 4) != 4) continue;          // triangles seulement
            NSInteger mi = (NSInteger)LHF3N(p[@"material"], -1);
            LHF3Material *m = (mi >= 0 && mi < (NSInteger)mats.count) ? mats[(NSUInteger)mi] : [LHF3Material new];
            if (mOcc && !m.occluder) { m = [LHF3Material new]; m.occluder = YES; }
            LHF3Prim *pr = [self upload:p];
            if (!pr) continue;
            pr.world = world;
            pr.mat = m;
            [_prims addObject:pr];
        }
    }
    for (id c in LHF3A(n[@"children"]))
        [self node:(NSInteger)LHF3N(c, -1) parent:world occluder:occ mats:mats depth:depth + 1];
}

- (LHF3Material *)material:(NSDictionary *)j {
    LHF3Material *m = [LHF3Material new];
    m.occluder = LHF3IsOccluder(LHF3S(j[@"name"]));
    NSDictionary *pbr = LHF3D(j[@"pbrMetallicRoughness"]);
    if (pbr) {
        NSArray *c = LHF3A(pbr[@"baseColorFactor"]);
        if (c.count >= 4) m.color = simd_make_float4((float)LHF3N(c[0], 1), (float)LHF3N(c[1], 1),
                                                     (float)LHF3N(c[2], 1), (float)LHF3N(c[3], 1));
        m.metal = (float)LHF3N(pbr[@"metallicFactor"], 1);
        m.rough = (float)LHF3N(pbr[@"roughnessFactor"], 1);
        NSDictionary *bt = LHF3D(pbr[@"baseColorTexture"]);
        if (bt) m.tex = [self texture:(NSInteger)LHF3N(bt[@"index"], -1)];
    }
    NSArray *e = LHF3A(j[@"emissiveFactor"]);
    if (e.count >= 3) m.emit = simd_make_float3((float)LHF3N(e[0], 0), (float)LHF3N(e[1], 0), (float)LHF3N(e[2], 0));
    NSDictionary *ext = LHF3D(j[@"extensions"]);
    NSDictionary *es = LHF3D(ext[@"KHR_materials_emissive_strength"]);
    if (es) m.emit = m.emit * (float)LHF3N(es[@"emissiveStrength"], 1);
    NSDictionary *tr = LHF3D(ext[@"KHR_materials_transmission"]);          // verre (Transmission dans Blender)
    double tf = LHF3N(tr[@"transmissionFactor"], 0);
    if (tf > 0) {
        simd_float4 c = m.color;
        c.w = MIN(c.w, 1.f - 0.75f * (float)tf);
        m.color = c;
        m.blend = YES;
    }
    NSString *mode = LHF3S(j[@"alphaMode"]);
    if ([mode isEqualToString:@"BLEND"]) m.blend = YES;
    else if ([mode isEqualToString:@"MASK"]) m.cutoff = (float)LHF3N(j[@"alphaCutoff"], 0.5);
    m.doubleSided = [j[@"doubleSided"] isKindOfClass:NSNumber.class] && [j[@"doubleSided"] boolValue];
    return m;
}

- (id<MTLTexture>)texture:(NSInteger)ti {
    id<MTLTexture> cached = _texByIndex[@(ti)];
    if (cached) return cached;
    NSDictionary *t = LHF3D(LHF3At(_gj[@"textures"], ti));
    if (![t[@"source"] isKindOfClass:NSNumber.class]) return nil;
    NSDictionary *img = LHF3D(LHF3At(_gj[@"images"], [t[@"source"] integerValue]));
    NSData *data = nil;
    if ([img[@"bufferView"] isKindOfClass:NSNumber.class]) {
        data = [self view:[img[@"bufferView"] integerValue]];
    } else {
        NSString *uri = LHF3S(img[@"uri"]);
        NSRange c = [uri rangeOfString:@","];
        if (![uri hasPrefix:@"data:"] || c.location == NSNotFound) return nil;   // tout doit etre dans le .glb
        data = [[NSData alloc] initWithBase64EncodedString:[uri substringFromIndex:c.location + 1]
                                                   options:NSDataBase64DecodingIgnoreUnknownCharacters];
    }
    if (!data.length) return nil;
    // glTF : (0,0) = coin haut gauche = 1re ligne de l'image, comme les textures Metal
    NSError *e = nil;
    id<MTLTexture> tex = [_loader newTextureWithData:data options:@{
        MTKTextureLoaderOptionSRGB: @NO,                                   // conversion faite dans le shader
        MTKTextureLoaderOptionGenerateMipmaps: @YES,
        MTKTextureLoaderOptionTextureUsage: @(MTLTextureUsageShaderRead),
        MTKTextureLoaderOptionTextureStorageMode: @(MTLStorageModePrivate) } error:&e];
    if (!tex) NSLog(@"[LHFace3D] texture %ld illisible : %@", (long)ti, e.localizedDescription);
    else _texByIndex[@(ti)] = tex;
    return tex;
}

- (NSData *)view:(NSInteger)vi {
    NSDictionary *v = LHF3D(LHF3At(_gj[@"bufferViews"], vi));
    if (!v || !_bin || (NSInteger)LHF3N(v[@"buffer"], 0) != 0) LHF3Throw(@"donnees hors du .glb");
    NSUInteger off = (NSUInteger)LHF3N(v[@"byteOffset"], 0), bl = (NSUInteger)LHF3N(v[@"byteLength"], 0);
    if (off + bl > _bin.length) LHF3Throw(@"vue hors du fichier");
    return [_bin subdataWithRange:NSMakeRange(off, bl)];
}

// Accesseur -> count x comps flottants (FLOAT, ou entiers normalises pour les UV quantifies)
- (NSData *)floats:(NSInteger)ai comps:(NSUInteger)comps count:(NSUInteger *)outCount {
    NSDictionary *a = LHF3D(LHF3At(_gj[@"accessors"], ai));
    if (!a) LHF3Throw(@"accesseur absent");
    NSUInteger count = (NSUInteger)LHF3N(a[@"count"], 0);
    int type = (int)LHF3N(a[@"componentType"], 5126);
    NSMutableData *out = [NSMutableData dataWithLength:count * comps * sizeof(float)];
    *outCount = count;
    if (![a[@"bufferView"] isKindOfClass:NSNumber.class]) return out;
    NSInteger bvi = [a[@"bufferView"] integerValue];
    NSData *v = [self view:bvi];
    const uint8_t *vb = v.bytes;
    NSUInteger size = type == 5126 ? 4 : (type == 5123 || type == 5122 ? 2 : 1);
    NSUInteger stride = (NSUInteger)LHF3N(LHF3D(LHF3At(_gj[@"bufferViews"], bvi))[@"byteStride"], 0);
    if (!stride) stride = size * comps;
    NSUInteger base = (NSUInteger)LHF3N(a[@"byteOffset"], 0);
    if (count && base + (count - 1) * stride + comps * size > v.length) LHF3Throw(@"accesseur hors limites");
    float *o = out.mutableBytes;
    for (NSUInteger i = 0; i < count; i++) {
        for (NSUInteger c = 0; c < comps; c++) {
            const uint8_t *p = vb + base + i * stride + c * size;
            float f;
            switch (type) {
                case 5126: { uint32_t u = LHF3U32(p); memcpy(&f, &u, 4); break; }
                case 5123: f = LHF3U16(p) / 65535.f; break;
                case 5122: f = MAX((int16_t)LHF3U16(p) / 32767.f, -1.f); break;
                case 5121: f = p[0] / 255.f; break;
                default:   f = MAX((int8_t)p[0] / 127.f, -1.f);
            }
            o[i * comps + c] = f;
        }
    }
    return out;
}

- (LHF3Prim *)upload:(NSDictionary *)p {
    NSDictionary *at = LHF3D(p[@"attributes"]);
    if (![at[@"POSITION"] isKindOfClass:NSNumber.class]) return nil;
    NSUInteger n = 0, nn = 0, nu = 0;
    NSData *pos = [self floats:[at[@"POSITION"] integerValue] comps:3 count:&n];
    if (!n) return nil;
    NSData *nor = [at[@"NORMAL"] isKindOfClass:NSNumber.class] ? [self floats:[at[@"NORMAL"] integerValue] comps:3 count:&nn] : nil;
    NSData *uv = [at[@"TEXCOORD_0"] isKindOfClass:NSNumber.class] ? [self floats:[at[@"TEXCOORD_0"] integerValue] comps:2 count:&nu] : nil;
    if (nn != n) nor = nil;
    if (nu != n) uv = nil;
    const float *P = pos.bytes, *N = nor.bytes, *T = uv.bytes;
    NSMutableData *vd = [NSMutableData dataWithLength:n * 8 * sizeof(float)];          // 32 octets par sommet
    float *o = vd.mutableBytes;
    for (NSUInteger i = 0; i < n; i++, o += 8) {
        o[0] = P[i*3]; o[1] = P[i*3+1]; o[2] = P[i*3+2];
        if (N) { o[3] = N[i*3]; o[4] = N[i*3+1]; o[5] = N[i*3+2]; } else { o[3] = 0; o[4] = 0; o[5] = 1; }
        if (T) { o[6] = T[i*2]; o[7] = T[i*2+1]; } else { o[6] = 0; o[7] = 0; }
    }
    // indices -> 16 bits si possible, sinon 32 bits
    NSUInteger count;
    uint32_t *idx;
    NSMutableData *id32;
    if ([p[@"indices"] isKindOfClass:NSNumber.class]) {
        NSDictionary *a = LHF3D(LHF3At(_gj[@"accessors"], [p[@"indices"] integerValue]));
        if (![a[@"bufferView"] isKindOfClass:NSNumber.class]) return nil;
        count = (NSUInteger)LHF3N(a[@"count"], 0);
        int type = (int)LHF3N(a[@"componentType"], 5123);
        NSUInteger base = (NSUInteger)LHF3N(a[@"byteOffset"], 0);
        NSUInteger size = type == 5125 ? 4 : (type == 5123 ? 2 : 1);
        NSData *v = [self view:[a[@"bufferView"] integerValue]];
        if (base + count * size > v.length) LHF3Throw(@"indices hors limites");
        const uint8_t *vb = v.bytes;
        id32 = [NSMutableData dataWithLength:count * 4];
        idx = id32.mutableBytes;
        for (NSUInteger i = 0; i < count; i++) {
            const uint8_t *q = vb + base + i * size;
            idx[i] = size == 4 ? LHF3U32(q) : (size == 2 ? LHF3U16(q) : q[0]);
            if (idx[i] >= n) LHF3Throw(@"indice hors du maillage");
        }
    } else {
        count = n;
        id32 = [NSMutableData dataWithLength:count * 4];
        idx = id32.mutableBytes;
        for (NSUInteger i = 0; i < count; i++) idx[i] = (uint32_t)i;
    }
    if (count < 3) return nil;
    LHF3Prim *pr = [LHF3Prim new];
    pr.vbuf = [_dev newBufferWithBytes:vd.bytes length:vd.length options:MTLResourceStorageModeShared];
    if (n <= 65536) {
        NSMutableData *i16 = [NSMutableData dataWithLength:count * 2];
        uint16_t *s = i16.mutableBytes;
        for (NSUInteger i = 0; i < count; i++) s[i] = (uint16_t)idx[i];
        pr.ibuf = [_dev newBufferWithBytes:i16.bytes length:i16.length options:MTLResourceStorageModeShared];
        pr.idx32 = NO;
    } else {
        pr.ibuf = [_dev newBufferWithBytes:id32.bytes length:id32.length options:MTLResourceStorageModeShared];
        pr.idx32 = YES;
    }
    if (!pr.vbuf || !pr.ibuf) return nil;
    pr.count = count - count % 3;
    return pr;
}

// ================================================================== suivi (MediaPipe)

- (void)startTracker {
    @synchronized (self) {
        if (_lm || _starting || _closed) return;
        _starting = YES;
    }
    __weak LHFace3D *ws = self;
    dispatch_async(_work, ^{
        LHFace3D *me = ws;
        if (!me) return;
        NSString *path = [NSBundle.mainBundle.resourcePath stringByAppendingPathComponent:@"www/face3d/face_landmarker.task"];
        MPPFaceLandmarker *f = nil;
        NSError *e = nil;
        if ([NSFileManager.defaultManager fileExistsAtPath:path]) {
            MPPFaceLandmarkerOptions *o = [[MPPFaceLandmarkerOptions alloc] init];
            o.baseOptions.modelAssetPath = path;
            o.baseOptions.delegate = MPPDelegateCPU;
            o.runningMode = MPPRunningModeLiveStream;
            o.numFaces = 1;
            o.minFaceDetectionConfidence = 0.5f;
            o.minFacePresenceConfidence = 0.5f;
            o.minTrackingConfidence = 0.5f;
            o.outputFaceBlendshapes = NO;
            o.outputFacialTransformationMatrixes = YES;
            o.faceLandmarkerLiveStreamDelegate = me;
            f = [[MPPFaceLandmarker alloc] initWithOptions:o error:&e];
        }
        BOOL ready = NO;
        @synchronized (me) {
            me->_starting = NO;
            if (f && !me->_closed) { me->_lm = f; ready = YES; }
        }
        if (ready) [me step:@"3D : suivi du visage pret"];
        else if (!f) [me fail:[@"suivi du visage : " stringByAppendingString:
                               e.localizedDescription ?: @"face_landmarker.task absent de www/face3d"]];
    });
}

// Copie reduite (256 de large, BGRA, meme cadrage) de l'image camera pour MediaPipe
- (CVPixelBufferRef)newDetectFrame:(CVPixelBufferRef)pb CF_RETURNS_RETAINED {
    size_t w = CVPixelBufferGetWidth(pb), h = CVPixelBufferGetHeight(pb);
    if (!w || !h) return NULL;
    size_t dw = kLHF3DetW, dh = MAX((size_t)16, (size_t)llround((double)kLHF3DetW * h / w));
    if (!_detPool || dw != _detW || dh != _detH) {
        if (_detPool) CVPixelBufferPoolRelease(_detPool);
        _detPool = LHF3NewPool(dw, dh);
        @synchronized (self) { _detW = dw; _detH = dh; }
    }
    CVPixelBufferRef out = NULL;
    if (!_detPool || CVPixelBufferPoolCreatePixelBuffer(kCFAllocatorDefault, _detPool, &out) != kCVReturnSuccess) return NULL;
    CIImage *img = [[CIImage imageWithCVPixelBuffer:pb]
        imageByApplyingTransform:CGAffineTransformMakeScale((CGFloat)dw / w, (CGFloat)dh / h)];
    if (![self render:img to:out]) { CVPixelBufferRelease(out); return NULL; }
    return out;
}

// Une seule image analysee a la fois : chaque image camera est dessinee avec la derniere pose
- (void)detect:(CVPixelBufferRef)pb {
    MPPFaceLandmarker *f;
    NSInteger ts;
    @synchronized (self) {
        if (!_lm || _busy || _closed) return;
        f = _lm;
        _busy = YES;
        ts = MAX((NSInteger)LHF3NowMs(), _lastTs + 1);             // MediaPipe exige des temps croissants
        _lastTs = ts;
    }
    CVPixelBufferRef small = [self newDetectFrame:pb];
    MPPImage *img = nil;
    NSError *e = nil;
    BOOL sent = NO;
    if (small) {
        img = [[MPPImage alloc] initWithPixelBuffer:small error:&e];
        if (img) {
            @synchronized (self) { _pending = img; }
            sent = [f detectAsyncImage:img timestampInMilliseconds:ts error:&e];
        }
        CVPixelBufferRelease(small);
    }
    if (!sent) {
        @synchronized (self) { _busy = NO; _pending = nil; }
        if (e) [self fail:[@"suivi : " stringByAppendingString:e.localizedDescription ?: @"?"]];
    }
}

- (void)faceLandmarker:(MPPFaceLandmarker *)faceLandmarker
    didFinishDetectionWithResult:(MPPFaceLandmarkerResult *)result
         timestampInMilliseconds:(NSInteger)timestampInMilliseconds
                           error:(NSError *)error {
    if (error) {
        @synchronized (self) { _busy = NO; _pending = nil; }
        [self fail:[@"suivi : " stringByAppendingString:error.localizedDescription ?: @"?"]];
        return;
    }
    @synchronized (self) {
        _busy = NO;
        _pending = nil;
        if (_closed) return;
        MPPTransformMatrix *m0 = result.facialTransformationMatrixes.firstObject;
        if (!m0 || m0.rows != 4 || m0.columns != 4 || !m0.data) { _hasPose = NO; return; }
        float raw[16];
        memcpy(raw, m0.data, sizeof raw);
        // Meme ordre qu'Android (colonnes, translation en 12..14) ; ligne par ligne si jamais l'ordre change
        if (fabsf(raw[12]) + fabsf(raw[13]) + fabsf(raw[14]) < 1e-4f && fabsf(raw[3]) + fabsf(raw[7]) + fabsf(raw[11]) > 1.f) {
            float t[16];
            for (int c = 0; c < 4; c++) for (int r = 0; r < 4; r++) t[c * 4 + r] = raw[r * 4 + c];
            memcpy(raw, t, sizeof raw);
        }
        double now = LHF3NowMs();
        float next[16];
        memcpy(next, raw, sizeof next);
        if (_hasPose && now - _poseMs < kLHF3LostMs) {
            float dt = (float)MAX(1.0, now - _poseMs);
            float qa[4], qb[4], q[4];
            LHF3Quat(_pose, qa);
            LHF3Quat(raw, qb);
            float turn = 2.f * acosf(MIN(1.f, fabsf(LHF3Dot(qa, qb))));
            float dx = raw[12] - _pose[12], dy = raw[13] - _pose[13], dz = raw[14] - _pose[14];
            BOOL moving = turn > 0.07f || dx*dx + dy*dy + dz*dz > 0.20f;
            float tau = moving ? 0.035f : 0.085f;
            float a = 1.f - expf(-dt / (tau * 1000.f));
            for (int k = 0; k < 16; k++) next[k] = (k % 5 == 0) ? 1.f : 0.f;
            LHF3Slerp(qa, qb, a, q);
            LHF3RotToMatrix(q, next);
            next[12] = _pose[12] + dx * a;
            next[13] = _pose[13] + dy * a;
            next[14] = _pose[14] + dz * a;
        }
        _hasPrev = _hasPose;
        if (_hasPose) memcpy(_prev, _pose, sizeof _prev);
        _prevMs = _poseMs;
        memcpy(_pose, next, sizeof _pose);
        _hasPose = YES;
        _poseMs = now;

        // Ajuste les lunettes a l'ecartement des yeux et les autres accessoires a la largeur du visage.
        NSArray<MPPNormalizedLandmark *> *face = result.faceLandmarks.firstObject;
        if (face.count > 454) {
            float leftEyeX = (face[33].x + face[133].x) * 0.5f;
            float leftEyeY = (face[33].y + face[133].y) * 0.5f;
            float rightEyeX = (face[263].x + face[362].x) * 0.5f;
            float rightEyeY = (face[263].y + face[362].y) * 0.5f;
            float eyeDx = (rightEyeX - leftEyeX) * (float)_detW;
            float eyeDy = (rightEyeY - leftEyeY) * (float)_detH;
            float eyePixels = hypotf(eyeDx, eyeDy);
            float faceDx = (face[454].x - face[234].x) * (float)_detW;
            float faceDy = (face[454].y - face[234].y) * (float)_detH;
            float faceWidthPx = hypotf(faceDx, faceDy);
            float depth = fabsf(next[14]);
            float focal = (float)_detH / (2.f * tanf(kLHF3FovY * 0.5f * (float)M_PI / 180.f));
            float projectedFaceAxis = MAX(0.55f, hypotf(next[0], next[1]));
            float eyeCm = eyePixels * depth / (focal * projectedFaceAxis);
            float measured = MAX(0.72f, MIN(1.35f, eyeCm / kLHF3IpdCm));
            _widthScale += (measured - _widthScale) * 0.25f;
            float faceWidthCm = faceWidthPx * depth / (focal * projectedFaceAxis);
            float measuredFaceScale = MAX(0.72f, MIN(1.45f, faceWidthCm / kLHF3FaceWidthCm));
            _faceScale += (measuredFaceScale - _faceScale) * 0.20f;
            _necklaceScaleCorrection = _faceScale / _widthScale;
        }
    }
}

// Pose a dessiner : derniere pose, legerement anticipee selon le mouvement, largeur ajustee
- (float)necklaceOffsetZ {
    if ([_modelName isEqualToString:@"chaine_1_cubaine"]) return -21.f;
    if ([_modelName isEqualToString:@"chaine_4_figaro"]) return -13.f;
    return -30.f;
}

- (BOOL)usesMeterScaleModel {
    return ([_modelName hasPrefix:@"cheveux_"] && ![_modelName isEqualToString:@"cheveux_fleur"]) ||
           [_modelName hasPrefix:@"oreilles_"] ||
           [_modelName hasPrefix:@"cache_nez_"];
}

- (BOOL)usesEyeWidthScale {
    return [_modelName isEqualToString:@"glasses"] ||
           [_modelName hasPrefix:@"lunettes_"] ||
           [_modelName isEqualToString:@"coeur"] ||
           [_modelName containsString:@"glasses"] ||
           [_modelName containsString:@"oculos"] ||
           [_modelName hasPrefix:@"oreilles_"] ||
           [_modelName hasPrefix:@"cache_nez_"];
}

- (BOOL)renderPose:(float *)out necklaceScaleCorrection:(float *)scaleCorrection {
    float p[16], prev[16];
    double poseMs, prevMs;
    BOOL hasPrev;
    float wsc, faceScale, necklaceCorrection;
    @synchronized (self) {
        if (!_hasPose) return NO;
        memcpy(p, _pose, sizeof p);
        memcpy(prev, _prev, sizeof prev);
        poseMs = _poseMs; prevMs = _prevMs; hasPrev = _hasPrev;
        wsc = _widthScale; faceScale = _faceScale;
        necklaceCorrection = _necklaceScaleCorrection;
    }
    double now = LHF3NowMs(), age = now - poseMs, dt = poseMs - prevMs;
    if (age > kLHF3LostMs) return NO;
    memcpy(out, p, sizeof p);
    if (hasPrev && dt > 0 && dt < 250 && age > 0 && age < 100) {
        float lead = (float)(MIN(35.0, age * 0.65) / dt);
        float qa[4], qb[4], q[4];
        LHF3Quat(prev, qa);
        LHF3Quat(p, qb);
        LHF3Slerp(qa, qb, 1.f + lead, q);
        LHF3RotToMatrix(q, out);
        out[12] = p[12] + (p[12] - prev[12]) * lead;
        out[13] = p[13] + (p[13] - prev[13]) * lead;
        out[14] = p[14] + (p[14] - prev[14]) * lead;
    }
    float fitScale = [_modelName hasPrefix:@"chaine_"] || [self usesEyeWidthScale] ? wsc : faceScale;
    if ([self usesMeterScaleModel]) fitScale *= 100.f;
    for (int k = 0; k < 11; k++) if (k % 4 != 3) out[k] *= fitScale;
    if (scaleCorrection) *scaleCorrection = necklaceCorrection;
    return YES;
}

// ================================================================== image par image (videoQueue)

- (CVPixelBufferRef)newProcessed:(CVPixelBufferRef)pb {
    if (!pb || !_modelName.length || !_prims.count || !_dev) return NULL;
    @synchronized (self) { if (_closed) return NULL; }
    [self startTracker];          // rien si deja pret ou en cours
    [self detect:pb];
    float pose[16], necklaceScaleCorrection;
    if (![self renderPose:pose necklaceScaleCorrection:&necklaceScaleCorrection]) return NULL; // pas de visage : l'image camera reste telle quelle

    size_t w = CVPixelBufferGetWidth(pb), h = CVPixelBufferGetHeight(pb);
    if (!_outPool || w != _outW || h != _outH) {
        if (_outPool) CVPixelBufferPoolRelease(_outPool);
        _outPool = LHF3NewPool(w, h);
        _outW = w; _outH = h;
        _depth = nil;
    }
    CVPixelBufferRef out = NULL;
    if (!_outPool || CVPixelBufferPoolCreatePixelBuffer(kCFAllocatorDefault, _outPool, &out) != kCVReturnSuccess) return NULL;
    if (![self render:[CIImage imageWithCVPixelBuffer:pb] to:out] || ![self draw:pose necklaceScaleCorrection:necklaceScaleCorrection into:out width:w height:h]) {
        CVPixelBufferRelease(out);
        return NULL;
    }
    return out;
}

- (BOOL)draw:(const float *)pose necklaceScaleCorrection:(float)necklaceScaleCorrection into:(CVPixelBufferRef)out width:(size_t)w height:(size_t)h {
    CVMetalTextureRef ct = NULL;
    if (CVMetalTextureCacheCreateTextureFromImage(kCFAllocatorDefault, _texCache, out, NULL,
            MTLPixelFormatBGRA8Unorm, w, h, 0, &ct) != kCVReturnSuccess || !ct) return NO;
    id<MTLTexture> color = CVMetalTextureGetTexture(ct);
    if (!_depth || _depth.width != w || _depth.height != h) {
        MTLTextureDescriptor *td = [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:MTLPixelFormatDepth32Float
                                                                                      width:w height:h mipmapped:NO];
        td.usage = MTLTextureUsageRenderTarget;
        td.storageMode = MTLStorageModePrivate;
        _depth = [_dev newTextureWithDescriptor:td];
    }
    BOOL ok = NO;
    if (color && _depth) {
        MTLRenderPassDescriptor *rp = [MTLRenderPassDescriptor renderPassDescriptor];
        rp.colorAttachments[0].texture = color;
        rp.colorAttachments[0].loadAction = MTLLoadActionLoad;      // on dessine par-dessus l'image camera
        rp.colorAttachments[0].storeAction = MTLStoreActionStore;
        rp.depthAttachment.texture = _depth;
        rp.depthAttachment.loadAction = MTLLoadActionClear;
        rp.depthAttachment.clearDepth = 1.0;
        rp.depthAttachment.storeAction = MTLStoreActionDontCare;
        id<MTLCommandBuffer> cb = [_queue commandBuffer];
        id<MTLRenderCommandEncoder> enc = [cb renderCommandEncoderWithDescriptor:rp];
        if (enc) {
            [enc setFrontFacingWinding:MTLWindingCounterClockwise];   // glTF : faces avant dans le sens trigo
            simd_float4x4 proj = LHF3Perspective(kLHF3FovY, (float)w / (float)h, 1.f, 1000.f);
            simd_float4x4 P = LHF3Mat4(pose);
            BOOL necklace = [_modelName hasPrefix:@"chaine_"];
            if (necklace) {
                simd_float4x4 offset = matrix_identity_float4x4;
                float offsetZ = [self necklaceOffsetZ] * necklaceScaleCorrection;
                offset.columns[3] = simd_make_float4(0.f, 0.f, offsetZ, 1.f);
                P = simd_mul(P, offset);
            }
            for (int pass = 0; pass < 3; pass++) {
                [enc setRenderPipelineState:pass == 0 ? _pipeOcc : (pass == 1 ? _pipeOpaque : _pipeBlend)];
                [enc setDepthStencilState:pass == 2 ? _dsRead : _dsWrite];
                for (LHF3Prim *pr in _prims) {
                    LHF3Material *m = pr.mat;
                    int want = m.occluder ? 0 : (m.blend ? 2 : 1);
                    if (want != pass) continue;
                    LHF3Uniforms u;
                    simd_float4x4 model = pr.world;
                    if (necklace) {
                        float scale = kLHF3NecklaceScale * necklaceScaleCorrection;
                        model.columns[0] = model.columns[0] * scale;
                        model.columns[1] = model.columns[1] * scale;
                        model.columns[2] = model.columns[2] * scale;
                    }
                    u.mv = simd_mul(P, model);
                    u.mvp = simd_mul(proj, u.mv);
                    u.nm = simd_transpose(simd_inverse(u.mv));
                    u.color = m.color;
                    u.emit = simd_make_float4(m.emit.x, m.emit.y, m.emit.z, 0);
                    u.prm = simd_make_float4(m.metal, m.rough, m.cutoff, m.tex ? 1.f : 0.f);
                    [enc setCullMode:(m.doubleSided || m.occluder) ? MTLCullModeNone : MTLCullModeBack];
                    [enc setVertexBuffer:pr.vbuf offset:0 atIndex:0];
                    [enc setVertexBytes:&u length:sizeof u atIndex:1];
                    [enc setFragmentBytes:&u length:sizeof u atIndex:1];
                    [enc setFragmentTexture:m.tex ?: _white atIndex:0];
                    [enc setFragmentSamplerState:_sampler atIndex:0];
                    [enc drawIndexedPrimitives:MTLPrimitiveTypeTriangle indexCount:pr.count
                                     indexType:pr.idx32 ? MTLIndexTypeUInt32 : MTLIndexTypeUInt16
                                   indexBuffer:pr.ibuf indexBufferOffset:0];
                }
            }
            [enc endEncoding];
            [cb commit];
            [cb waitUntilCompleted];          // l'image part ensuite a l'apercu et a l'encodeur
            ok = cb.status == MTLCommandBufferStatusCompleted;
        }
    }
    CFRelease(ct);
    return ok;
}

- (void)stop {
    MPPFaceLandmarker *f;
    @synchronized (self) {
        _closed = YES;
        f = _lm;
        _lm = nil;
        _pending = nil;
        _busy = NO;
        _hasPose = NO;
        _hasPrev = NO;
    }
    [_prims removeAllObjects];
    _modelName = @"";
    _depth = nil;
    if (_outPool) { CVPixelBufferPoolRelease(_outPool); _outPool = NULL; }
    if (_detPool) { CVPixelBufferPoolRelease(_detPool); _detPool = NULL; }
    if (_texCache) CVMetalTextureCacheFlush(_texCache, 0);
    // MediaPipe libere hors de la file video (il peut attendre la fin d'une analyse)
    if (f) dispatch_async(_work, ^{ [f class]; });
}
@end
