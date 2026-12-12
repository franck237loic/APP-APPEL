#import <Foundation/Foundation.h>
#import <CoreVideo/CoreVideo.h>
#import <WebRTC/WebRTC.h>
#import "LHMsBridge.h"

// Appel direct (WebRTC) entre le streamer iOS et UN invité.
// Chaque invité a sa propre "usine" WebRTC et sa propre carte son virtuelle (LHAudioDevice) :
// le streamer récupère le son de chaque invité séparément et choisit ce que chacun entend.

#define LH_MAX_GUESTS 5
#define LH_MIX_RATE 48000
#define LH_MIX_CHUNK 480          // 10 ms à 48 kHz

// Carte son virtuelle : WebRTC ne touche pas au micro ni au haut-parleur,
// c'est LiveHost qui pousse le son à envoyer et qui tire le son reçu.
@interface LHAudioDevice : NSObject <RTCAudioDevice>
// Son de l'invité (mono 16 bits 48 kHz). Silence si rien.
- (void)pull:(int16_t *)out frames:(UInt32)frames;
// Ce que l'invité doit entendre (mono 16 bits 48 kHz)
- (void)push:(int16_t *)data frames:(UInt32)frames;
@end

// Garde la dernière image vidéo reçue de l'invité
@interface LHFrameSink : NSObject <RTCVideoRenderer>
// Dernière image (+1, à libérer) ou NULL si rien depuis maxAge secondes
- (CVPixelBufferRef)copyLatestWithRotation:(RTCVideoRotation *)rotation maxAge:(double)maxAge CF_RETURNS_RETAINED;
- (void)reset;
// Diagnostic (1.7.1) : appelé une fois à la 1re image après reset (thread du décodeur)
@property (atomic, copy) void (^onFirstFrame)(int width, int height);
// Diagnostic (1.7.2) : images reçues depuis la création
@property (atomic, readonly) NSUInteger frames;
@end

@class LHGuest;

@protocol LHGuestOwner <NSObject>
- (void)guest:(LHGuest *)guest signal:(NSDictionary *)data;   // à renvoyer à l'invité (answer / candidate)
- (void)guest:(LHGuest *)guest state:(NSString *)state;       // new | connecting | connected | disconnected | failed | closed
@end

// LHMsMedia (1.7.0) : en salle mediasoup, les connexions de l'invité utilisent son usine
// (son "tout le monde sauf lui" envoyé, sa caméra reçue dans sa case, son micro dans le mélange)
@interface LHGuest : NSObject <RTCPeerConnectionDelegate, LHMsMedia>
@property (nonatomic, copy, readonly) NSString *gid;
@property (nonatomic, copy, readonly) NSString *name;
@property (atomic, assign) BOOL camOn;
@property (atomic, assign) BOOL micOn;
@property (atomic, assign, readonly) BOOL connected;
@property (nonatomic, strong, readonly) LHAudioDevice *audio;
@property (nonatomic, strong, readonly) LHFrameSink *sink;

- (instancetype)initWithId:(NSString *)gid name:(NSString *)name
                iceServers:(NSArray *)iceServers owner:(id<LHGuestOwner>)owner;
// Message de l'invité : { sdp: {type:'offer', sdp} } ou { candidate: {candidate, sdpMid, sdpMLineIndex} } (main)
- (void)handleSignal:(NSDictionary *)data;
// Image mélangée à envoyer à l'invité (n'importe quel thread)
- (void)sendFrame:(CVPixelBufferRef)pixelBuffer timeNs:(int64_t)timeNs;
- (void)setMaxBitrate:(int)bps;
- (void)close;
// [{ urls, username, credential }] -> serveurs ICE WebRTC
+ (NSArray<RTCIceServer *> *)parseIceServers:(NSArray *)list;
@end
