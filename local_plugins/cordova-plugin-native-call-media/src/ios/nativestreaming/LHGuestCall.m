#import "LHGuestCall.h"
#import <mach/mach_time.h>
#import <os/lock.h>

static double LHSecondsSince(uint64_t host) {
    static mach_timebase_info_data_t tb;
    if (tb.denom == 0) mach_timebase_info(&tb);
    return (double)(mach_absolute_time() - host) * tb.numer / tb.denom / 1e9;
}

#pragma mark - Carte son virtuelle

@implementation LHAudioDevice {
    id<RTCAudioDeviceDelegate> _delegate;
    BOOL _initialized, _playoutInitialized, _playing, _recordingInitialized, _recording;
    Float64 _playTime, _recTime;
}

- (double)deviceInputSampleRate { return LH_MIX_RATE; }
- (NSTimeInterval)inputIOBufferDuration { return (double)LH_MIX_CHUNK / LH_MIX_RATE; }
- (NSInteger)inputNumberOfChannels { return 1; }
- (NSTimeInterval)inputLatency { return 0; }
- (double)deviceOutputSampleRate { return LH_MIX_RATE; }
- (NSTimeInterval)outputIOBufferDuration { return (double)LH_MIX_CHUNK / LH_MIX_RATE; }
- (NSInteger)outputNumberOfChannels { return 1; }
- (NSTimeInterval)outputLatency { return 0; }

- (BOOL)isInitialized { @synchronized (self) { return _initialized; } }
- (BOOL)isPlayoutInitialized { @synchronized (self) { return _playoutInitialized; } }
- (BOOL)isPlaying { @synchronized (self) { return _playing; } }
- (BOOL)isRecordingInitialized { @synchronized (self) { return _recordingInitialized; } }
- (BOOL)isRecording { @synchronized (self) { return _recording; } }

- (BOOL)initializeWithDelegate:(id<RTCAudioDeviceDelegate>)delegate {
    @synchronized (self) { _delegate = delegate; _initialized = YES; }
    return YES;
}
- (BOOL)terminateDevice {
    @synchronized (self) {
        _delegate = nil;
        _initialized = _playoutInitialized = _playing = _recordingInitialized = _recording = NO;
    }
    return YES;
}
- (BOOL)initializePlayout { @synchronized (self) { _playoutInitialized = YES; } return YES; }
- (BOOL)startPlayout { @synchronized (self) { _playing = YES; } return YES; }
- (BOOL)stopPlayout { @synchronized (self) { _playing = NO; } return YES; }
- (BOOL)initializeRecording { @synchronized (self) { _recordingInitialized = YES; } return YES; }
- (BOOL)startRecording { @synchronized (self) { _recording = YES; } return YES; }
- (BOOL)stopRecording { @synchronized (self) { _recording = NO; } return YES; }

- (void)pull:(int16_t *)out frames:(UInt32)frames {
    id<RTCAudioDeviceDelegate> d = nil;
    @synchronized (self) { if (_playing) d = _delegate; }
    OSStatus st = -1;
    if (d) {
        AudioBufferList abl;
        abl.mNumberBuffers = 1;
        abl.mBuffers[0].mNumberChannels = 1;
        abl.mBuffers[0].mDataByteSize = frames * sizeof(int16_t);
        abl.mBuffers[0].mData = out;
        AudioTimeStamp ts = {0};
        ts.mSampleTime = _playTime;
        ts.mHostTime = mach_absolute_time();
        ts.mFlags = kAudioTimeStampSampleTimeValid | kAudioTimeStampHostTimeValid;
        AudioUnitRenderActionFlags flags = 0;
        st = d.getPlayoutData(&flags, &ts, 0, frames, &abl);
        _playTime += frames;
    }
    if (st != noErr) memset(out, 0, frames * sizeof(int16_t));
}

- (void)push:(int16_t *)data frames:(UInt32)frames {
    id<RTCAudioDeviceDelegate> d = nil;
    @synchronized (self) { if (_recording) d = _delegate; }
    if (!d) return;
    AudioBufferList abl;
    abl.mNumberBuffers = 1;
    abl.mBuffers[0].mNumberChannels = 1;
    abl.mBuffers[0].mDataByteSize = frames * sizeof(int16_t);
    abl.mBuffers[0].mData = data;
    AudioTimeStamp ts = {0};
    ts.mSampleTime = _recTime;
    ts.mHostTime = mach_absolute_time();
    ts.mFlags = kAudioTimeStampSampleTimeValid | kAudioTimeStampHostTimeValid;
    AudioUnitRenderActionFlags flags = 0;
    d.deliverRecordedData(&flags, &ts, 1, frames, &abl, NULL, nil);
    _recTime += frames;
}

@end

#pragma mark - Dernière image reçue

@implementation LHFrameSink {
    os_unfair_lock _lock;
    CVPixelBufferRef _pixel;
    RTCVideoRotation _rotation;
    uint64_t _host;
    CVPixelBufferPoolRef _pool;   // conversion I420 -> NV12 (thread du décodeur)
    int _poolW, _poolH;
    BOOL _gotFrame;
}

- (instancetype)init {
    if ((self = [super init])) _lock = OS_UNFAIR_LOCK_INIT;
    return self;
}

- (void)dealloc {
    if (_pixel) CVPixelBufferRelease(_pixel);
    if (_pool) CVPixelBufferPoolRelease(_pool);
}

- (void)setSize:(CGSize)size {}

- (void)renderFrame:(RTCVideoFrame *)frame {
    if (!frame) return;
    _frames++;
    CVPixelBufferRef pb = NULL;
    if ([frame.buffer isKindOfClass:[RTCCVPixelBuffer class]]) {
        pb = CVPixelBufferRetain(((RTCCVPixelBuffer *)frame.buffer).pixelBuffer);
    } else {
        pb = [self nv12From:[frame.buffer toI420]];   // VP8 / logiciel
    }
    if (!pb) return;
    os_unfair_lock_lock(&_lock);
    if (_pixel) CVPixelBufferRelease(_pixel);
    _pixel = pb;
    _rotation = frame.rotation;
    _host = mach_absolute_time();
    BOOL first = !_gotFrame;
    _gotFrame = YES;
    os_unfair_lock_unlock(&_lock);
    void (^cb)(int, int) = self.onFirstFrame;
    if (first && cb) cb(frame.width, frame.height);
}

- (CVPixelBufferRef)copyLatestWithRotation:(RTCVideoRotation *)rotation maxAge:(double)maxAge {
    CVPixelBufferRef pb = NULL;
    os_unfair_lock_lock(&_lock);
    if (_pixel && LHSecondsSince(_host) <= maxAge) {
        pb = CVPixelBufferRetain(_pixel);
        if (rotation) *rotation = _rotation;
    }
    os_unfair_lock_unlock(&_lock);
    return pb;
}

- (void)reset {
    os_unfair_lock_lock(&_lock);
    if (_pixel) CVPixelBufferRelease(_pixel);
    _pixel = NULL;
    _gotFrame = NO;
    os_unfair_lock_unlock(&_lock);
}

- (CVPixelBufferRef)nv12From:(id<RTCI420Buffer>)b {
    if (!b) return NULL;
    int w = b.width, h = b.height;
    if (w <= 0 || h <= 0) return NULL;
    if (!_pool || _poolW != w || _poolH != h) {
        if (_pool) CVPixelBufferPoolRelease(_pool);
        _pool = NULL;
        NSDictionary *attrs = @{
            (id)kCVPixelBufferPixelFormatTypeKey: @(kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange),
            (id)kCVPixelBufferWidthKey: @(w),
            (id)kCVPixelBufferHeightKey: @(h),
            (id)kCVPixelBufferIOSurfacePropertiesKey: @{}
        };
        if (CVPixelBufferPoolCreate(kCFAllocatorDefault, NULL, (__bridge CFDictionaryRef)attrs, &_pool) != kCVReturnSuccess) return NULL;
        _poolW = w; _poolH = h;
    }
    CVPixelBufferRef pb = NULL;
    if (CVPixelBufferPoolCreatePixelBuffer(kCFAllocatorDefault, _pool, &pb) != kCVReturnSuccess) return NULL;
    CVPixelBufferLockBaseAddress(pb, 0);
    uint8_t *dy = CVPixelBufferGetBaseAddressOfPlane(pb, 0);
    size_t sy = CVPixelBufferGetBytesPerRowOfPlane(pb, 0);
    for (int r = 0; r < h; r++) memcpy(dy + r * sy, b.dataY + r * b.strideY, w);
    uint8_t *duv = CVPixelBufferGetBaseAddressOfPlane(pb, 1);
    size_t suv = CVPixelBufferGetBytesPerRowOfPlane(pb, 1);
    int cw = (w + 1) / 2, ch = (h + 1) / 2;
    for (int r = 0; r < ch; r++) {
        uint8_t *d = duv + r * suv;
        const uint8_t *u = b.dataU + r * b.strideU, *v = b.dataV + r * b.strideV;
        for (int c = 0; c < cw; c++) { d[2 * c] = u[c]; d[2 * c + 1] = v[c]; }
    }
    CVPixelBufferUnlockBaseAddress(pb, 0);
    return pb;
}

@end

#pragma mark - Appel avec un invité

@interface LHGuest ()
@property (atomic, assign, readwrite) BOOL connected;
@end

@implementation LHGuest {
    __weak id<LHGuestOwner> _owner;
    NSArray<RTCIceServer *> *_iceServers;
    RTCPeerConnectionFactory *_factory;
    RTCVideoSource *_videoSource;
    RTCVideoCapturer *_capturer;
    RTCVideoTrack *_videoTrack;
    RTCAudioTrack *_audioTrack;
    RTCPeerConnection *_pc;           // recréé à chaque nouvelle offre (retour d'arrière-plan, réseau...)
    RTCVideoTrack *_remoteVideo;
    NSMutableArray<RTCIceCandidate *> *_pendingIce;
    BOOL _remoteSet;
    int _maxBitrate;
}

- (instancetype)initWithId:(NSString *)gid name:(NSString *)name
                iceServers:(NSArray *)iceServers owner:(id<LHGuestOwner>)owner {
    if (!(self = [super init])) return nil;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ RTCInitializeSSL(); });

    _gid = [gid copy];
    _name = [name copy];
    _owner = owner;
    _camOn = YES;
    _micOn = YES;
    _maxBitrate = 900000;
    _pendingIce = [NSMutableArray new];
    _iceServers = [LHGuest parseIceServers:iceServers];

    _audio = [LHAudioDevice new];
    _sink = [LHFrameSink new];
    __weak LHGuest *weakSelf = self;
    _sink.onFirstFrame = ^(int w, int h) {                // diagnostic : la caméra de l'invité arrive
        dispatch_async(dispatch_get_main_queue(), ^{
            LHGuest *s = weakSelf;
            if (s) [s->_owner guest:s state:[NSString stringWithFormat:@"1re image caméra %dx%d", w, h]];
        });
    };
    _factory = [[RTCPeerConnectionFactory alloc] initWithEncoderFactory:[RTCDefaultVideoEncoderFactory new]
                                                         decoderFactory:[RTCDefaultVideoDecoderFactory new]
                                                            audioDevice:_audio];
    _videoSource = [_factory videoSource];
    [_videoSource adaptOutputFormatToWidth:480 height:854 fps:15];
    _capturer = [[RTCVideoCapturer alloc] initWithDelegate:_videoSource];
    _videoTrack = [_factory videoTrackWithSource:_videoSource trackId:@"mix-video"];
    // Le son poussé est déjà propre (annulation d'écho faite par LiveHost) : pas de traitement WebRTC
    RTCMediaConstraints *ac = [[RTCMediaConstraints alloc] initWithMandatoryConstraints:@{
        @"googEchoCancellation": @"false",
        @"googAutoGainControl": @"false",
        @"googNoiseSuppression": @"false",
        @"googHighpassFilter": @"false"
    } optionalConstraints:nil];
    _audioTrack = [_factory audioTrackWithSource:[_factory audioSourceWithConstraints:ac] trackId:@"mix-audio"];
    return self;
}

+ (NSArray<RTCIceServer *> *)parseIceServers:(NSArray *)list {
    NSMutableArray *out = [NSMutableArray new];
    if (![list isKindOfClass:[NSArray class]]) return out;
    for (NSDictionary *s in list) {
        if (![s isKindOfClass:[NSDictionary class]]) continue;
        id urls = s[@"urls"];
        NSArray *u = [urls isKindOfClass:[NSArray class]] ? urls : ([urls isKindOfClass:[NSString class]] ? @[urls] : nil);
        if (!u.count) continue;
        NSString *user = [s[@"username"] isKindOfClass:[NSString class]] ? s[@"username"] : nil;
        NSString *cred = [s[@"credential"] isKindOfClass:[NSString class]] ? s[@"credential"] : nil;
        [out addObject:[[RTCIceServer alloc] initWithURLStrings:u username:user credential:cred]];
    }
    return out;
}

// Sur main
- (void)newPeer {
    [self closePeer];
    RTCConfiguration *cfg = [RTCConfiguration new];
    cfg.iceServers = _iceServers;
    cfg.sdpSemantics = RTCSdpSemanticsUnifiedPlan;
    cfg.continualGatheringPolicy = RTCContinualGatheringPolicyGatherContinually;
    RTCMediaConstraints *c = [[RTCMediaConstraints alloc] initWithMandatoryConstraints:nil optionalConstraints:nil];
    _pc = [_factory peerConnectionWithConfiguration:cfg constraints:c delegate:self];
    // Même flux que la version Android : image mélangée + son (tout le monde sauf l'invité)
    [_pc addTrack:_videoTrack streamIds:@[@"mix"]];
    [_pc addTrack:_audioTrack streamIds:@[@"mix"]];
    [_pendingIce removeAllObjects];
    _remoteSet = NO;
}

- (void)closePeer {
    if (_remoteVideo) { [_remoteVideo removeRenderer:_sink]; _remoteVideo = nil; }
    if (_pc) { _pc.delegate = nil; [_pc close]; _pc = nil; }
    self.connected = NO;
}

- (void)handleSignal:(NSDictionary *)data {
    NSDictionary *sdp = data[@"sdp"];
    NSDictionary *cand = data[@"candidate"];
    if ([sdp isKindOfClass:[NSDictionary class]] && [sdp[@"type"] isEqual:@"offer"] && [sdp[@"sdp"] isKindOfClass:[NSString class]]) {
        [self newPeer];
        RTCPeerConnection *pc = _pc;
        RTCSessionDescription *offer = [[RTCSessionDescription alloc] initWithType:RTCSdpTypeOffer sdp:sdp[@"sdp"]];
        __weak LHGuest *weakSelf = self;
        [pc setRemoteDescription:offer completionHandler:^(NSError *e) {
            dispatch_async(dispatch_get_main_queue(), ^{
                LHGuest *s = weakSelf;
                if (!s || s->_pc != pc) return;
                if (e) { [s->_owner guest:s state:[@"erreur offre : " stringByAppendingString:e.localizedDescription ?: @"?"]]; return; }
                s->_remoteSet = YES;
                for (RTCIceCandidate *c in s->_pendingIce) [pc addIceCandidate:c completionHandler:^(NSError *err) {}];
                [s->_pendingIce removeAllObjects];
                RTCMediaConstraints *c = [[RTCMediaConstraints alloc] initWithMandatoryConstraints:nil optionalConstraints:nil];
                [pc answerForConstraints:c completionHandler:^(RTCSessionDescription *answer, NSError *e2) {
                    if (e2 || !answer) {
                        dispatch_async(dispatch_get_main_queue(), ^{
                            [s->_owner guest:s state:[@"erreur réponse : " stringByAppendingString:e2.localizedDescription ?: @"?"]];
                        });
                        return;
                    }
                    [pc setLocalDescription:answer completionHandler:^(NSError *e3) {
                        dispatch_async(dispatch_get_main_queue(), ^{
                            if (e3 || s->_pc != pc) return;
                            [s->_owner guest:s signal:@{ @"sdp": @{ @"type": @"answer", @"sdp": answer.sdp } }];
                        });
                    }];
                }];
            });
        }];
    } else if ([cand isKindOfClass:[NSDictionary class]] && [cand[@"candidate"] isKindOfClass:[NSString class]]
               && [cand[@"candidate"] length] > 0) {
        NSString *mid = [cand[@"sdpMid"] isKindOfClass:[NSString class]] ? cand[@"sdpMid"] : nil;
        int line = [cand[@"sdpMLineIndex"] isKindOfClass:[NSNumber class]] ? [cand[@"sdpMLineIndex"] intValue] : 0;
        RTCIceCandidate *c = [[RTCIceCandidate alloc] initWithSdp:cand[@"candidate"] sdpMLineIndex:line sdpMid:mid];
        if (_pc && _remoteSet) [_pc addIceCandidate:c completionHandler:^(NSError *err) {}];
        else [_pendingIce addObject:c];
    }
}

- (void)sendFrame:(CVPixelBufferRef)pixelBuffer timeNs:(int64_t)timeNs {
    if (!self.connected || !pixelBuffer) return;
    RTCCVPixelBuffer *b = [[RTCCVPixelBuffer alloc] initWithPixelBuffer:pixelBuffer];
    RTCVideoFrame *f = [[RTCVideoFrame alloc] initWithBuffer:b rotation:RTCVideoRotation_0 timeStampNs:timeNs];
    [_videoSource capturer:_capturer didCaptureVideoFrame:f];
}

// Sur main
- (void)setMaxBitrate:(int)bps {
    _maxBitrate = bps;
    if (!_pc || !self.connected) return;
    for (RTCRtpSender *sender in _pc.senders) {
        if (![sender.track.kind isEqualToString:kRTCMediaStreamTrackKindVideo]) continue;
        RTCRtpParameters *p = sender.parameters;
        for (RTCRtpEncodingParameters *enc in p.encodings) enc.maxBitrateBps = @(bps);
        sender.parameters = p;
    }
}

- (void)close {
    [self closePeer];
    [_sink reset];
}

#pragma mark LHMsMedia (salle mediasoup, main)

- (RTCPeerConnectionFactory *)msFactory { return _factory; }

// Seul le son part de l'usine de l'invité : la grille est envoyée une fois par l'owner "main"
- (RTCMediaStreamTrack *)msLocalTrack:(NSString *)kind {
    return [kind isEqualToString:@"audio"] ? _audioTrack : nil;
}

- (void)msRemoteVideo:(RTCVideoTrack *)track added:(BOOL)added {
    if (added) {
        if ([_remoteVideo isEqual:track]) return;
        if (_remoteVideo) [_remoteVideo removeRenderer:_sink];
        _remoteVideo = track;
        [_remoteVideo addRenderer:_sink];
        [_owner guest:self state:@"vidéo branchée (salle)"];
    } else if (_remoteVideo == track) {   // le pont rend l'objet exact qu'il a branché
        [_remoteVideo removeRenderer:_sink];
        _remoteVideo = nil;
    }
}

#pragma mark RTCPeerConnectionDelegate (thread de signalisation WebRTC)

- (void)peerConnection:(RTCPeerConnection *)pc didGenerateIceCandidate:(RTCIceCandidate *)candidate {
    dispatch_async(dispatch_get_main_queue(), ^{
        if (pc != self->_pc) return;
        [self->_owner guest:self signal:@{ @"candidate": @{
            @"candidate": candidate.sdp ?: @"",
            @"sdpMid": candidate.sdpMid ?: (id)[NSNull null],
            @"sdpMLineIndex": @(candidate.sdpMLineIndex)
        } }];
    });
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
    dispatch_async(dispatch_get_main_queue(), ^{
        if (pc != self->_pc) return;
        self.connected = (state == RTCPeerConnectionStateConnected);
        if (self.connected) [self setMaxBitrate:self->_maxBitrate];
        [self->_owner guest:self state:s];
    });
}

- (void)peerConnection:(RTCPeerConnection *)pc didAddReceiver:(RTCRtpReceiver *)rtpReceiver
               streams:(NSArray<RTCMediaStream *> *)mediaStreams {
    RTCMediaStreamTrack *track = rtpReceiver.track;
    if (![track isKindOfClass:[RTCVideoTrack class]]) return;   // le son passe par LHAudioDevice
    dispatch_async(dispatch_get_main_queue(), ^{
        if (pc != self->_pc) return;
        if (self->_remoteVideo) [self->_remoteVideo removeRenderer:self->_sink];
        self->_remoteVideo = (RTCVideoTrack *)track;
        [self->_remoteVideo addRenderer:self->_sink];
        [self->_owner guest:self state:@"vidéo branchée (appel direct)"];
    });
}

- (void)peerConnection:(RTCPeerConnection *)pc didChangeSignalingState:(RTCSignalingState)stateChanged {}
- (void)peerConnection:(RTCPeerConnection *)pc didAddStream:(RTCMediaStream *)stream {}
- (void)peerConnection:(RTCPeerConnection *)pc didRemoveStream:(RTCMediaStream *)stream {}
- (void)peerConnectionShouldNegotiate:(RTCPeerConnection *)pc {}
- (void)peerConnection:(RTCPeerConnection *)pc didChangeIceConnectionState:(RTCIceConnectionState)newState {}
- (void)peerConnection:(RTCPeerConnection *)pc didChangeIceGatheringState:(RTCIceGatheringState)newState {}
- (void)peerConnection:(RTCPeerConnection *)pc didRemoveIceCandidates:(NSArray<RTCIceCandidate *> *)candidates {}
- (void)peerConnection:(RTCPeerConnection *)pc didOpenDataChannel:(RTCDataChannel *)dataChannel {}

@end
