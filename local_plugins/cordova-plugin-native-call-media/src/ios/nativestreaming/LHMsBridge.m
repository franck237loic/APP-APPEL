#import "LHMsBridge.h"
#import "LHGuestCall.h"

#pragma mark - Owner "main" : la grille

@implementation LHMsMain {
    LHAudioDevice *_audio;              // carte son virtuelle : l'usine ne prend pas le vrai micro, LiveHost y pousse le sien
    RTCPeerConnectionFactory *_factory;
    RTCVideoSource *_videoSource;
    RTCVideoCapturer *_capturer;
    RTCVideoTrack *_videoTrack;
    RTCAudioTrack *_audioTrack;
    NSMutableDictionary<NSString *, LHFrameSink *> *_peerSinks;     // invité natif : une case par participant
    NSMutableDictionary<NSString *, RTCVideoTrack *> *_peerTracks;
}

- (instancetype)init {
    if (!(self = [super init])) return nil;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ RTCInitializeSSL(); });
    _audio = [LHAudioDevice new];
    _factory = [[RTCPeerConnectionFactory alloc] initWithEncoderFactory:[RTCDefaultVideoEncoderFactory new]
                                                         decoderFactory:[RTCDefaultVideoDecoderFactory new]
                                                            audioDevice:_audio];
    _videoSource = [_factory videoSource];
    [_videoSource adaptOutputFormatToWidth:480 height:854 fps:25];   // 2.0.1 : c'est l'image du live (mélangeur serveur)
    _capturer = [[RTCVideoCapturer alloc] initWithDelegate:_videoSource];
    _videoTrack = [_factory videoTrackWithSource:_videoSource trackId:@"host-cam"];
    // Le micro poussé est déjà traité par LiveHost (annulation d'écho iOS) : pas de traitement WebRTC
    RTCMediaConstraints *ac = [[RTCMediaConstraints alloc] initWithMandatoryConstraints:@{
        @"googEchoCancellation": @"false",
        @"googAutoGainControl": @"false",
        @"googNoiseSuppression": @"false",
        @"googHighpassFilter": @"false"
    } optionalConstraints:nil];
    _audioTrack = [_factory audioTrackWithSource:[_factory audioSourceWithConstraints:ac] trackId:@"host-mic"];
    _peerSinks = [NSMutableDictionary new];
    _peerTracks = [NSMutableDictionary new];
    return self;
}

- (void)dealloc {
    for (NSString *peer in _peerTracks) [_peerTracks[peer] removeRenderer:_peerSinks[peer]];
}

- (void)bindPeer:(NSString *)peer track:(RTCVideoTrack *)track {
    if (!peer.length || !track) return;
    LHFrameSink *sink;
    @synchronized (_peerSinks) {
        sink = _peerSinks[peer];
        if (!sink) { sink = [LHFrameSink new]; _peerSinks[peer] = sink; }
    }
    RTCVideoTrack *was = _peerTracks[peer];
    if ([was isEqual:track]) return;
    if (was) [was removeRenderer:sink];
    [sink reset];
    _peerTracks[peer] = track;
    [track addRenderer:sink];
}

- (LHFrameSink *)sinkForPeer:(NSString *)peer {
    if (!peer) return nil;
    @synchronized (_peerSinks) { return _peerSinks[peer]; }
}

- (RTCPeerConnectionFactory *)msFactory { return _factory; }

- (RTCMediaStreamTrack *)msLocalTrack:(NSString *)kind {
    if ([kind isEqualToString:@"audio"]) return _audioTrack;
    self.sending = YES;
    return _videoTrack;
}

// Vidéo reçue : branchée seulement quand la page dit à qui elle est (bindVideo) ; retirée -> case vide
- (void)msRemoteVideo:(RTCVideoTrack *)track added:(BOOL)added {
    if (added) return;
    for (NSString *peer in _peerTracks.allKeys) {
        if (![_peerTracks[peer] isEqual:track]) continue;
        [_peerTracks[peer] removeRenderer:[self sinkForPeer:peer]];
        [_peerTracks removeObjectForKey:peer];
        [[self sinkForPeer:peer] reset];
    }
}

- (void)sendFrame:(CVPixelBufferRef)pixelBuffer timeNs:(int64_t)timeNs {
    if (!self.sending || !pixelBuffer) return;
    RTCCVPixelBuffer *b = [[RTCCVPixelBuffer alloc] initWithPixelBuffer:pixelBuffer];
    RTCVideoFrame *f = [[RTCVideoFrame alloc] initWithBuffer:b rotation:RTCVideoRotation_0 timeStampNs:timeNs];
    [_videoSource capturer:_capturer didCaptureVideoFrame:f];
}

@end

#pragma mark - Une connexion pilotée par la page

@class LHMsBridge;

@interface LHMsPc : NSObject <RTCPeerConnectionDelegate>
@property (nonatomic, copy) NSString *pid;
@property (nonatomic, copy) NSString *owner;
@property (nonatomic, strong) id<LHMsMedia> media;
@property (nonatomic, strong) RTCPeerConnection *pc;
@property (nonatomic, strong) NSMutableDictionary<NSString *, RTCRtpTransceiver *> *tx;   // tid -> transceiver
@property (nonatomic, strong) NSMutableDictionary<NSString *, RTCVideoTrack *> *shown;     // tid -> vidéo branchée
@property (nonatomic, assign) int nextTid;
@property (nonatomic, copy) void (^emit)(NSDictionary *event);
@end

@implementation LHMsPc

- (void)send:(NSDictionary *)extra {
    NSMutableDictionary *d = [NSMutableDictionary dictionaryWithObject:self.pid forKey:@"pc"];
    [d addEntriesFromDictionary:extra];
    if (self.emit) self.emit(d);
}

- (void)peerConnection:(RTCPeerConnection *)pc didChangeConnectionState:(RTCPeerConnectionState)state {
    NSString *s = @"new";
    switch (state) {
        case RTCPeerConnectionStateConnecting: s = @"connecting"; break;
        case RTCPeerConnectionStateConnected: s = @"connected"; break;
        case RTCPeerConnectionStateDisconnected: s = @"disconnected"; break;
        case RTCPeerConnectionStateFailed: s = @"failed"; break;
        case RTCPeerConnectionStateClosed: s = @"closed"; break;
        default: break;
    }
    dispatch_async(dispatch_get_main_queue(), ^{ if (self.pc == pc) [self send:@{ @"connectionState": s }]; });
}

- (void)peerConnection:(RTCPeerConnection *)pc didChangeIceGatheringState:(RTCIceGatheringState)newState {
    NSString *s = newState == RTCIceGatheringStateGathering ? @"gathering" :
                  newState == RTCIceGatheringStateComplete ? @"complete" : @"new";
    dispatch_async(dispatch_get_main_queue(), ^{ if (self.pc == pc) [self send:@{ @"iceGatheringState": s }]; });
}

- (void)peerConnection:(RTCPeerConnection *)pc didGenerateIceCandidate:(RTCIceCandidate *)candidate {
    if (!candidate) return;
    NSDictionary *ice = @{
        @"candidate": candidate.sdp ?: @"",
        @"sdpMid": candidate.sdpMid ?: NSNull.null,
        @"sdpMLineIndex": @(candidate.sdpMLineIndex)
    };
    dispatch_async(dispatch_get_main_queue(), ^{
        if (self.pc == pc) [self send:@{ @"iceCandidate": ice }];
    });
}
- (void)peerConnection:(RTCPeerConnection *)pc didChangeSignalingState:(RTCSignalingState)stateChanged {}
- (void)peerConnection:(RTCPeerConnection *)pc didAddStream:(RTCMediaStream *)stream {}
- (void)peerConnection:(RTCPeerConnection *)pc didRemoveStream:(RTCMediaStream *)stream {}
- (void)peerConnectionShouldNegotiate:(RTCPeerConnection *)pc {}
- (void)peerConnection:(RTCPeerConnection *)pc didChangeIceConnectionState:(RTCIceConnectionState)newState {}
- (void)peerConnection:(RTCPeerConnection *)pc didRemoveIceCandidates:(NSArray<RTCIceCandidate *> *)candidates {}
- (void)peerConnection:(RTCPeerConnection *)pc didOpenDataChannel:(RTCDataChannel *)dataChannel {}

@end

#pragma mark - Pont

static NSString *LHDirString(RTCRtpTransceiverDirection d) {
    switch (d) {
        case RTCRtpTransceiverDirectionSendRecv: return @"sendrecv";
        case RTCRtpTransceiverDirectionSendOnly: return @"sendonly";
        case RTCRtpTransceiverDirectionRecvOnly: return @"recvonly";
        case RTCRtpTransceiverDirectionInactive: return @"inactive";
        default: return @"stopped";
    }
}

static RTCRtpTransceiverDirection LHDirFrom(id s) {
    if ([s isEqual:@"sendonly"]) return RTCRtpTransceiverDirectionSendOnly;
    if ([s isEqual:@"recvonly"]) return RTCRtpTransceiverDirectionRecvOnly;
    if ([s isEqual:@"inactive"]) return RTCRtpTransceiverDirectionInactive;
    return RTCRtpTransceiverDirectionSendRecv;
}

static NSString *LHSignalingString(RTCSignalingState s) {
    switch (s) {
        case RTCSignalingStateStable: return @"stable";
        case RTCSignalingStateHaveLocalOffer: return @"have-local-offer";
        case RTCSignalingStateHaveLocalPrAnswer: return @"have-local-pranswer";
        case RTCSignalingStateHaveRemoteOffer: return @"have-remote-offer";
        case RTCSignalingStateHaveRemotePrAnswer: return @"have-remote-pranswer";
        default: return @"closed";
    }
}

static id LHDesc(RTCSessionDescription *d) {
    if (!d) return [NSNull null];
    return @{ @"type": [RTCSessionDescription stringForType:d.type], @"sdp": d.sdp ?: @"" };
}

@implementation LHMsBridge {
    id<LHMsMedia> (^_resolver)(NSString *owner);
    void (^_emit)(NSDictionary *event);
    NSMutableDictionary<NSString *, LHMsPc *> *_pcs;
}

- (instancetype)initWithResolver:(id<LHMsMedia> (^)(NSString *))resolver emit:(void (^)(NSDictionary *))emit {
    if (!(self = [super init])) return nil;
    _resolver = [resolver copy];
    _emit = [emit copy];
    _pcs = [NSMutableDictionary new];
    return self;
}

- (id<LHMsMedia>)mediaFor:(NSString *)owner {
    if (!owner.length || [owner isEqualToString:@"main"]) {
        if (!_main) _main = [LHMsMain new];
        return _main;
    }
    return _resolver ? _resolver(owner) : nil;
}

// Transceiver connu (même objet natif) ou nouveau (créé par une offre distante) -> son id
- (NSString *)tidFor:(RTCRtpTransceiver *)t in:(LHMsPc *)p {
    for (NSString *tid in p.tx) if ([p.tx[tid] isEqual:t]) return tid;
    NSString *tid = [NSString stringWithFormat:@"n%d", ++p.nextTid];
    p.tx[tid] = t;
    return tid;
}

// État renvoyé à la page après chaque description : signalisation + transceivers (mid, sens)
- (NSDictionary *)stateOf:(LHMsPc *)p {
    NSMutableArray *list = [NSMutableArray new];
    for (RTCRtpTransceiver *t in p.pc.transceivers) {
        NSString *tid = [self tidFor:t in:p];
        RTCRtpTransceiverDirection cur;
        BOOL hasCur = [t currentDirection:&cur];
        [list addObject:@{
            @"tid": tid,
            @"mid": t.mid.length ? t.mid : [NSNull null],
            @"kind": t.mediaType == RTCRtpMediaTypeAudio ? @"audio" : @"video",
            @"direction": LHDirString(t.direction),
            @"currentDirection": hasCur ? LHDirString(cur) : [NSNull null],
            @"stopped": @(t.isStopped)
        }];
    }
    [self syncRemoteVideo:p];
    return @{
        @"signalingState": LHSignalingString(p.pc.signalingState),
        @"local": LHDesc(p.pc.localDescription),
        @"remote": LHDesc(p.pc.remoteDescription),
        @"transceivers": list
    };
}

// Vidéos reçues : branchées sur la case de l'invité tant que le transceiver reçoit
- (void)syncRemoteVideo:(LHMsPc *)p {
    for (NSString *tid in p.tx.allKeys) {
        RTCRtpTransceiver *t = p.tx[tid];
        RTCMediaStreamTrack *track = t.receiver.track;
        BOOL recv = !t.isStopped && (t.direction == RTCRtpTransceiverDirectionRecvOnly ||
                                     t.direction == RTCRtpTransceiverDirectionSendRecv);
        // 1.7.3 : jamais le "probator" de mediasoup (2e vidéo reçue, que du remplissage pour mesurer le débit) :
        // branché à la place de la caméra, la case restait vide
        BOOL want = recv && [track isKindOfClass:RTCVideoTrack.class] && ![t.mid isEqualToString:@"probator"];
        RTCVideoTrack *was = p.shown[tid];
        // isEqual : même piste native (l'objet Objective-C peut être un nouvel enrobage à chaque lecture)
        if (want && ![was isEqual:track]) {
            if (was) [p.media msRemoteVideo:was added:NO];
            p.shown[tid] = (RTCVideoTrack *)track;
            [p.media msRemoteVideo:(RTCVideoTrack *)track added:YES];
        } else if (!want && was) {
            [p.shown removeObjectForKey:tid];
            [p.media msRemoteVideo:was added:NO];
        }
    }
}

- (void)closePc:(LHMsPc *)p {
    for (RTCVideoTrack *v in p.shown.allValues) [p.media msRemoteVideo:v added:NO];
    [p.shown removeAllObjects];
    p.pc.delegate = nil;
    [p.pc close];
    p.pc = nil;
    [_pcs removeObjectForKey:p.pid];
}

- (void)closeOwner:(NSString *)owner {
    for (LHMsPc *p in _pcs.allValues) if ([p.owner isEqualToString:owner]) [self closePc:p];
}

- (void)reset {
    for (LHMsPc *p in _pcs.allValues) [self closePc:p];
    _main = nil;
}

- (void)call:(NSString *)op args:(NSDictionary *)a done:(void (^)(id, NSString *))done {
    if (![a isKindOfClass:NSDictionary.class]) a = @{};
    NSString *pid = [a[@"pc"] isKindOfClass:NSString.class] ? a[@"pc"] : @"";

    if ([op isEqualToString:@"create"]) {
        NSString *owner = [a[@"owner"] isKindOfClass:NSString.class] ? a[@"owner"] : @"main";
        id<LHMsMedia> media = [self mediaFor:owner];
        if (!media) { done(nil, @"invité inconnu"); return; }
        RTCConfiguration *cfg = [RTCConfiguration new];
        cfg.iceServers = [LHGuest parseIceServers:a[@"iceServers"]];
        cfg.iceTransportPolicy = [a[@"iceTransportPolicy"] isEqual:@"relay"] ? RTCIceTransportPolicyRelay : RTCIceTransportPolicyAll;
        cfg.bundlePolicy = RTCBundlePolicyMaxBundle;
        cfg.rtcpMuxPolicy = RTCRtcpMuxPolicyRequire;
        cfg.sdpSemantics = RTCSdpSemanticsUnifiedPlan;
        LHMsPc *p = [LHMsPc new];
        p.pid = pid;
        p.owner = owner;
        p.media = media;
        p.tx = [NSMutableDictionary new];
        p.shown = [NSMutableDictionary new];
        p.emit = _emit;
        RTCMediaConstraints *c = [[RTCMediaConstraints alloc] initWithMandatoryConstraints:nil optionalConstraints:nil];
        p.pc = [[media msFactory] peerConnectionWithConfiguration:cfg constraints:c delegate:p];
        if (!p.pc) { done(nil, @"connexion WebRTC impossible"); return; }
        _pcs[pid] = p;
        done(@{}, nil);
        return;
    }

    // Diagnostic (1.7.2) : ce qui arrive vraiment dans les connexions d'un owner (paquets, images décodées)
    if ([op isEqualToString:@"stats"]) {
        NSString *owner = [a[@"owner"] isKindOfClass:NSString.class] ? a[@"owner"] : @"main";
        NSMutableArray *pcs = [NSMutableArray new];
        for (LHMsPc *q in _pcs.allValues) if ([q.owner isEqualToString:owner] && q.pc) [pcs addObject:q];
        NSMutableArray *out = [NSMutableArray new];
        // Lignes négociées (mid, sorte, sens) : une ligne audio refusée ou inactive se voit ici
        NSMutableArray *txs = [NSMutableArray new];
        for (LHMsPc *q in pcs) for (RTCRtpTransceiver *t in q.pc.transceivers) {
            RTCRtpTransceiverDirection cur;
            BOOL hasCur = [t currentDirection:&cur];
            [txs addObject:[NSString stringWithFormat:@"%@:%@:%@", t.mid ?: @"-",
                            t.mediaType == RTCRtpMediaTypeAudio ? @"audio" : @"video",
                            hasCur ? LHDirString(cur) : @"?"]];
        }
        id<LHMsMedia> m =[owner isEqualToString:@"main"] ? nil : [self mediaFor:owner];
        NSNumber *sinkFrames = [(id)m isKindOfClass:LHGuest.class] ? @(((LHGuest *)m).sink.frames) : @(-1);
        if (!pcs.count) { done(@{ @"inbound": out, @"sinkFrames": sinkFrames, @"tx": txs }, nil); return; }
        __block NSUInteger left = pcs.count;
        for (LHMsPc *q in pcs) {
            [q.pc statisticsWithCompletionHandler:^(RTCStatisticsReport *report) {
                NSMutableArray *mine = [NSMutableArray new];
                NSDictionary<NSString *, RTCStatistics *> *all = report.statistics;
                for (RTCStatistics *st in all.allValues) {
                    if (![st.type isEqualToString:@"inbound-rtp"] && ![st.type isEqualToString:@"outbound-rtp"]) continue;
                    NSMutableDictionary *e = [NSMutableDictionary dictionaryWithObject:st.type forKey:@"type"];
                    for (NSString *k in @[@"kind", @"mid", @"packetsReceived", @"bytesReceived", @"packetsLost", @"framesReceived",
                                          @"framesDecoded", @"keyFramesDecoded", @"framesDropped", @"frameWidth", @"frameHeight",
                                          @"decoderImplementation", @"pliCount", @"nackCount", @"packetsSent", @"bytesSent"]) {
                        id v = st.values[k];
                        if ([v isKindOfClass:NSString.class] || [v isKindOfClass:NSNumber.class]) e[k] = v;
                    }
                    RTCStatistics *codec = [st.values[@"codecId"] isKindOfClass:NSString.class] ? all[(NSString *)st.values[@"codecId"]] : nil;
                    if ([codec.values[@"mimeType"] isKindOfClass:NSString.class]) e[@"codec"] = codec.values[@"mimeType"];
                    [mine addObject:e];
                }
                dispatch_async(dispatch_get_main_queue(), ^{
                    [out addObjectsFromArray:mine];
                    if (--left == 0) done(@{ @"inbound": out, @"sinkFrames": sinkFrames, @"tx": txs }, nil);
                });
            }];
        }
        return;
    }

    LHMsPc *p = _pcs[pid];
    if (!p) {
        if ([op isEqualToString:@"close"]) done(@{}, nil);
        else done(nil, @"connexion fermée");
        return;
    }
    RTCPeerConnection *pc = p.pc;
    NSString *tid = [a[@"tid"] isKindOfClass:NSString.class] ? a[@"tid"] : @"";
    RTCRtpTransceiver *t = p.tx[tid];
    __weak LHMsBridge *weakSelf = self;

    if ([op isEqualToString:@"addIceCandidate"]) {
        NSString *sdp = [a[@"candidate"] isKindOfClass:NSString.class] ? a[@"candidate"] : @"";
        NSString *mid = [a[@"sdpMid"] isKindOfClass:NSString.class] ? a[@"sdpMid"] : nil;
        NSNumber *line = [a[@"sdpMLineIndex"] isKindOfClass:NSNumber.class] ? a[@"sdpMLineIndex"] : nil;
        if (!sdp.length || !line || line.intValue < 0) {
            done(nil, @"candidat ICE invalide");
            return;
        }
        RTCIceCandidate *candidate = [[RTCIceCandidate alloc] initWithSdp:sdp
                                                            sdpMLineIndex:line.intValue
                                                                   sdpMid:mid];
        [pc addIceCandidate:candidate];
        done(@{}, nil);
    } else if ([op isEqualToString:@"addTransceiver"]) {
        NSString *kind = [a[@"kind"] isEqual:@"audio"] ? @"audio" : @"video";
        RTCRtpTransceiverInit *init = [RTCRtpTransceiverInit new];
        init.direction = LHDirFrom(a[@"direction"]);
        init.streamIds = @[@"lh"];
        if ([a[@"maxBitrate"] isKindOfClass:NSNumber.class]) {
            RTCRtpEncodingParameters *enc = [RTCRtpEncodingParameters new];
            enc.maxBitrateBps = a[@"maxBitrate"];
            init.sendEncodings = @[enc];
        }
        RTCMediaStreamTrack *track = [a[@"track"] boolValue] ? [p.media msLocalTrack:kind] : nil;
        RTCRtpTransceiver *nt = track ? [pc addTransceiverWithTrack:track init:init]
                                      : [pc addTransceiverOfType:([kind isEqualToString:@"audio"] ? RTCRtpMediaTypeAudio : RTCRtpMediaTypeVideo) init:init];
        if (!nt) { done(nil, @"addTransceiver impossible"); return; }
        // 1.7.5 : grille envoyée aux invités -> garder la résolution (moins d'images/s si le réseau
        // manque) ; par défaut WebRTC baissait la taille et l'image devenait floue chez l'invité
        if (track && [kind isEqualToString:@"video"]) {
            RTCRtpParameters *prm = nt.sender.parameters;
            prm.degradationPreference = @(RTCDegradationPreferenceMaintainResolution);
            nt.sender.parameters = prm;
        }
        p.tx[tid] = nt;
        done(@{}, nil);
    } else if ([op isEqualToString:@"createOffer"] || [op isEqualToString:@"createAnswer"]) {
        NSDictionary *m = [a[@"iceRestart"] boolValue] ? @{ kRTCMediaConstraintsIceRestart: kRTCMediaConstraintsValueTrue } : nil;
        RTCMediaConstraints *c = [[RTCMediaConstraints alloc] initWithMandatoryConstraints:m optionalConstraints:nil];
        void (^cb)(RTCSessionDescription *, NSError *) = ^(RTCSessionDescription *d, NSError *e) {
            dispatch_async(dispatch_get_main_queue(), ^{
                if (e || !d) done(nil, e.localizedDescription ?: @"SDP vide");
                else done(LHDesc(d), nil);
            });
        };
        if ([op isEqualToString:@"createOffer"]) [pc offerForConstraints:c completionHandler:cb];
        else [pc answerForConstraints:c completionHandler:cb];
    } else if ([op isEqualToString:@"setLocal"] || [op isEqualToString:@"setRemote"]) {
        NSString *type = [a[@"type"] isKindOfClass:NSString.class] ? a[@"type"] : @"";
        RTCSdpType st = [type isEqualToString:@"rollback"] ? RTCSdpTypeRollback : [RTCSessionDescription typeForString:type];
        NSString *sdp = [a[@"sdp"] isKindOfClass:NSString.class] ? a[@"sdp"] : @"";
        RTCSessionDescription *d = [[RTCSessionDescription alloc] initWithType:st sdp:sdp];
        void (^cb)(NSError *) = ^(NSError *e) {
            dispatch_async(dispatch_get_main_queue(), ^{
                LHMsBridge *s = weakSelf;
                if (!s || p.pc != pc) { done(nil, @"connexion fermée"); return; }
                if (e) done(nil, e.localizedDescription ?: @"SDP refusé");
                else done([s stateOf:p], nil);
            });
        };
        if ([op isEqualToString:@"setLocal"]) [pc setLocalDescription:d completionHandler:cb];
        else [pc setRemoteDescription:d completionHandler:cb];
    } else if ([op isEqualToString:@"setDirection"]) {
        if (t) { NSError *e = nil; [t setDirection:LHDirFrom(a[@"direction"]) error:&e]; }
        done(@{}, nil);
    } else if ([op isEqualToString:@"stopTransceiver"]) {
        if (t && !t.isStopped) [t stopInternal];
        [self syncRemoteVideo:p];
        done(@{}, nil);
    } else if ([op isEqualToString:@"replaceTrack"]) {
        if (t) t.sender.track = [a[@"track"] boolValue] ? [p.media msLocalTrack:(t.mediaType == RTCRtpMediaTypeAudio ? @"audio" : @"video")] : nil;
        done(@{}, nil);
    } else if ([op isEqualToString:@"removeTrack"]) {
        if (t) [pc removeTrack:t.sender];
        done(@{}, nil);
    } else if ([op isEqualToString:@"setMaxBitrate"]) {
        if (t && [a[@"maxBitrate"] isKindOfClass:NSNumber.class]) {
            RTCRtpParameters *prm = t.sender.parameters;
            for (RTCRtpEncodingParameters *enc in prm.encodings) enc.maxBitrateBps = a[@"maxBitrate"];
            t.sender.parameters = prm;
        }
        done(@{}, nil);
    } else if ([op isEqualToString:@"bindVideo"]) {
        // Invité natif (1.9.0) : { pc, tid, peer } -> la vidéo de ce transceiver va dans la case de peer
        NSString *peer = [a[@"peer"] isKindOfClass:NSString.class] ? a[@"peer"] : nil;
        RTCMediaStreamTrack *track = t.receiver.track;
        if (!peer || ![track isKindOfClass:RTCVideoTrack.class] || ![p.media isKindOfClass:LHMsMain.class]) {
            done(nil, @"vidéo introuvable");
            return;
        }
        [(LHMsMain *)p.media bindPeer:peer track:(RTCVideoTrack *)track];
        done(@{}, nil);
    } else if ([op isEqualToString:@"close"]) {
        [self closePc:p];
        done(@{}, nil);
    } else {
        done(nil, [@"opération inconnue : " stringByAppendingString:op ?: @"?"]);
    }
}

@end
