#import <Foundation/Foundation.h>
#import <CoreVideo/CoreVideo.h>
#import <WebRTC/WebRTC.h>

// Salle mediasoup (1.7.0) : la logique mediasoup tourne dans la page (mediasoup-client, handler
// Safari12), mais ses RTCPeerConnection sont de vraies connexions WebRTC natives, créées ici.
// La page envoie chaque appel (création, offre, réponse, transceivers...) par LiveHost.ms(op, args).
//
// Chaque connexion appartient à un "owner" qui fournit l'usine WebRTC et les pistes :
//  - "main"      : caméra + micro du streamer (1.8.0, comme un appel vidéo : chaque invité compose sa grille),
//                  envoyés UNE fois à la salle
//  - id invité   : son usine (carte son virtuelle) -> sa caméra reçue dans sa case, son micro reçu
//                  dans le mélange du live (et le haut-parleur du streamer)

@protocol LHMsMedia <NSObject>
- (RTCPeerConnectionFactory *)msFactory;
// Piste locale à envoyer pour ce type ('audio' | 'video'), nil si aucune
- (RTCMediaStreamTrack *)msLocalTrack:(NSString *)kind;
// Piste vidéo reçue (YES) ou retirée (NO)
- (void)msRemoteVideo:(RTCVideoTrack *)track added:(BOOL)added;
@end

@class LHAudioDevice, LHFrameSink;

// Owner "main" : usine avec une carte son virtuelle (le micro y est poussé par LiveHost),
// une source vidéo alimentée avec ma caméra (streamer ou invité iOS natif)
@interface LHMsMain : NSObject <LHMsMedia>
@property (atomic, assign) BOOL sending;   // une connexion envoie la caméra
// micro : [audio push:] (10 ms, 48 kHz mono) ; invité natif : [audio pull:] = voix reçues mélangées
@property (nonatomic, strong, readonly) LHAudioDevice *audio;
- (void)sendFrame:(CVPixelBufferRef)pixelBuffer timeNs:(int64_t)timeNs;
// Invité natif (1.9.0) : vidéo reçue d'un participant -> sa case (sur main) ; image lue sur n'importe quel thread
- (void)bindPeer:(NSString *)peer track:(RTCVideoTrack *)track;
- (LHFrameSink *)sinkForPeer:(NSString *)peer;
@end

@interface LHMsBridge : NSObject
// resolver : owner -> média (nil si inconnu). emit : événement pour la page ({ pc, connectionState... })
- (instancetype)initWithResolver:(id<LHMsMedia> (^)(NSString *owner))resolver
                            emit:(void (^)(NSDictionary *event))emit;
@property (atomic, strong, readonly) LHMsMain *main;   // créé à la 1re connexion "main" (lu aussi par le thread du micro)
// Sur main. done(résultat JSON ou nil, erreur ou nil) est appelé sur main
- (void)call:(NSString *)op args:(NSDictionary *)args done:(void (^)(id result, NSString *error))done;
// Sur main : ferme les connexions d'un invité (avant de fermer son usine)
- (void)closeOwner:(NSString *)owner;
// Sur main : fin du live, tout est fermé
- (void)reset;
@end
