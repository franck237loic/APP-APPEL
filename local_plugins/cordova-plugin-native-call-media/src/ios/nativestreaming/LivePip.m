#import "LivePip.h"
#import <AVFoundation/AVFoundation.h>
#import <WebKit/WebKit.h>

static void *kLivePipStatusCtx = &kLivePipStatusCtx;
static void *kLivePipPossibleCtx = &kLivePipPossibleCtx;
static void *kLivePipDisplayCtx = &kLivePipDisplayCtx;

static NSString *const kLivePipDefaultId = @"default";
// Lecteurs prechauffes (voisins, muets, caches) : debit plafonne pour limiter les donnees
static const double kLivePipPreloadPeakBitRate = 600000;

#pragma mark - Un lecteur

@interface LivePipPlayer : NSObject
@property (nonatomic, copy) NSString *pid;
@property (nonatomic, copy) NSString *url;
@property (nonatomic, strong) AVPlayer *player;
@property (nonatomic, strong) AVPlayerItem *item;
@property (nonatomic, strong) AVPlayerLayer *playerLayer;
@property (nonatomic, strong) UIView *container;
@property (nonatomic, assign) BOOL wantMuted;   // son voulu quand ce lecteur est l'actif
@property (nonatomic, assign) BOOL wantPaused;  // 2.9.0 : pause voulue par la page (setPaused)
@property (nonatomic, copy) NSString *fit;      // 2.9.0 : "cover" (defaut, AspectFill) ou "contain" (image entiere)
@property (nonatomic, assign) BOOL shown;       // 2.9.0 : premiere image affichee (fond noir en "contain")
@property (nonatomic, assign) BOOL ready;       // AVPlayerItem pret a lire
@property (nonatomic, assign) BOOL floating;    // mini-lecteur interne : au-dessus de la WebView
@property (nonatomic, strong) UIView *controls; // mini-lecteur : voile + boutons (comme le PiP iOS)
// 2.5.0 : cases redisposees (viewer) : [{ s: [x,y,w,h], d: [x,y,w,h] }] dans l'image 480x854 du live
@property (nonatomic, strong) NSArray *tiles;
@property (nonatomic, strong) CALayer *tilesLayer;   // fond + une AVPlayerLayer par case (meme AVPlayer)
@end

@implementation LivePipPlayer
@end

// Conteneur video : ne garde QUE les touchers sur ses boutons (UIControl). Tout le reste
// traverse jusqu'a la WebView, qui gere le glisser et le tap du mini-lecteur.
@interface LivePipPassthroughView : UIView
@end

@implementation LivePipPassthroughView
- (UIView *)hitTest:(CGPoint)point withEvent:(UIEvent *)event {
    UIView *v = [super hitTest:point withEvent:event];   // ignore les vues cachees / alpha 0
    return [v isKindOfClass:UIControl.class] ? v : nil;
}
@end

#pragma mark - Plugin

@interface LivePip ()
@property (nonatomic, strong) NSMutableDictionary<NSString *, LivePipPlayer *> *players;
@property (nonatomic, copy) NSString *activeId;
@property (nonatomic, strong) AVPictureInPictureController *pip;
@property (nonatomic, weak) LivePipPlayer *pipOwner;
@property (nonatomic, copy) NSString *eventsCallbackId;
@property (nonatomic, assign) BOOL pipBlocked;   // 1.5.3 : couverture du fil -> pas de PiP (ni auto)
// 1.6.0 : viewer devenu invité. Le live reste chargé sous l'appel mais muet dans l'app ;
// au swipe le PiP le montre AVEC le son (l'appel, lui, est en pause en arrière-plan)
@property (nonatomic, assign) BOOL guestModeOn;   // pas "guestMode" : son setter serait l'action setGuestMode:
@property (nonatomic, assign) BOOL inPip;        // entre willStart et didStop
@property (nonatomic, assign) BOOL pipRestoring; // 2.11.0 : bouton "agrandir" de la fenetre PiP
@property (nonatomic, assign) BOOL pipStopByApp; // 2.11.0 : PiP arrete par l'app (stopPip, sortie du live)
@end

@implementation LivePip

#pragma mark - Lifecycle

- (void)pluginInitialize {
    self.players = [NSMutableDictionary dictionary];

    // Obligatoire : sans catégorie Playback, iOS refuse le PiP
    NSError *err = nil;
    AVAudioSession *session = [AVAudioSession sharedInstance];
    [session setCategory:AVAudioSessionCategoryPlayback
                    mode:AVAudioSessionModeMoviePlayback
                 options:0
                   error:&err];
    if (err) NSLog(@"[LivePip] setCategory: %@", err);
    err = nil;
    [session setActive:YES error:&err];
    if (err) NSLog(@"[LivePip] setActive: %@", err);

    NSNotificationCenter *nc = NSNotificationCenter.defaultCenter;
    [nc addObserver:self selector:@selector(appWillResignActive)
               name:UIApplicationWillResignActiveNotification object:nil];
    [nc addObserver:self selector:@selector(appDidBecomeActive)
               name:UIApplicationDidBecomeActiveNotification object:nil];
    [nc addObserver:self selector:@selector(audioSessionChanged:)
               name:AVAudioSessionRouteChangeNotification object:nil];
    [nc addObserver:self selector:@selector(audioSessionChanged:)
               name:AVAudioSessionInterruptionNotification object:nil];
}

#pragma mark - App lifecycle

// Au début du swipe : la vidéo ACTIVE passe AU-DESSUS de la WebView pour qu'iOS la considère
// visible et déclenche le PiP automatique.
- (void)appWillResignActive {
    LivePipPlayer *a = [self activePlayer];
    if (!a || !self.pip) return;
    NSLog(@"[LivePip] resign — pipPossible=%d", self.pip.isPictureInPicturePossible);
    [self emit:@"resign" pid:a.pid extra:@{ @"message": self.pip.isPictureInPicturePossible ? @"pipPossible=1" : @"pipPossible=0" }];
    [self.webView.superview bringSubviewToFront:a.container];
    // Invité (1.7.4) : l'appel WebRTC met la session audio en PlayAndRecord et iOS ne lance plus
    // le PiP automatique (pipPossible=1 mais rien ne se passe) -> on le lance nous-mêmes au swipe
    if (self.guestModeOn && self.pip.isPictureInPicturePossible && !self.pip.isPictureInPictureActive) {
        [self emit:@"step" pid:a.pid extra:@{ @"message": @"invité : PiP lancé au swipe" }];
        [self.pip startPictureInPicture];
    }
}

// Retour dans l'app : la vidéo repasse SOUS la WebView (boutons HTML de nouveau visibles)
- (void)appDidBecomeActive {
    // iOS met en pause les lecteurs hors PiP en arriere-plan (voisins prechauffes) :
    // on les relance, sinon le voisin repart de zero au swipe (image vide = ecran blanc)
    [self reactivateAudioSession];
    [self resumeAllPlayers];
    [self scheduleResumeChecks:@"retour app"];
    LivePipPlayer *a = [self activePlayer];
    if (!a) return;
    [self placeContainer:a];
}

// Apres l'arriere-plan, la session audio peut etre inactive : play() est alors ignore
// (video figee). On la reactive avant de relancer.
// Seulement si un lecteur viewer existe, et jamais si la session enregistre : chez le
// streamer, la WebView capture le micro en PlayAndRecord ; repasser en Playback a chaque
// retour dans l'app coupait son micro (live fige / plantage apres le swipe).
- (void)reactivateAudioSession {
    if (self.players.count == 0) return;
    if (self.guestModeOn) { [self applyGuestAudioSession]; return; }   // invité : jamais Playback (1.8.1)
    NSError *err = nil;
    AVAudioSession *session = [AVAudioSession sharedInstance];
    if ([session.category isEqualToString:AVAudioSessionCategoryPlayAndRecord] ||
        [session.category isEqualToString:AVAudioSessionCategoryRecord]) {
        NSLog(@"[LivePip] session audio en enregistrement (%@) : on n'y touche pas", session.category);
        return;
    }
    if (![session.category isEqualToString:AVAudioSessionCategoryPlayback]) {
        [session setCategory:AVAudioSessionCategoryPlayback mode:AVAudioSessionModeMoviePlayback options:0 error:&err];
        if (err) NSLog(@"[LivePip] setCategory: %@", err);
        err = nil;
    }
    [session setActive:YES error:&err];
    if (err) NSLog(@"[LivePip] setActive: %@", err);
}

// Sur certains iOS, AVKit remet le lecteur en pause a la FIN de l'animation de retour du PiP
// (apres notre relance immediate) -> la video restait figee en plein ecran.
// On revérifie donc un peu plus tard, et si le lecteur actif ne joue toujours pas,
// on le recale sur le direct puis on relance.
- (void)scheduleResumeChecks:(NSString *)reason {
    __weak LivePip *weakSelf = self;
    for (NSNumber *delay in @[@0.6, @1.5]) {
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(delay.doubleValue * NSEC_PER_SEC)),
                       dispatch_get_main_queue(), ^{
            LivePip *s = weakSelf;
            if (!s) return;
            BOOL last = delay.doubleValue > 1.0;
            LivePipPlayer *a = [s activePlayer];
            if (a && a.player && !a.wantPaused && a.player.timeControlStatus == AVPlayerTimeControlStatusPaused && last) {
                [s seekToLiveEdge:a];
            }
            [s resumeAllPlayers];
            if (!a || !a.player) return;
            NSString *state = a.player.timeControlStatus == AVPlayerTimeControlStatusPlaying ? @"joue"
                            : a.player.timeControlStatus == AVPlayerTimeControlStatusPaused ? @"EN PAUSE" : @"en attente (buffer)";
            [s emit:@"playState" pid:a.pid extra:@{ @"message": [NSString stringWithFormat:@"%@ +%.1fs : %@ rate=%.1f",
                                                                  reason, delay.doubleValue, state, a.player.rate] }];
        });
    }
}

// Live HLS : repart au bord du direct (fin de la plage seekable) au lieu de la position figee
- (void)seekToLiveEdge:(LivePipPlayer *)p {
    NSValue *last = p.item.seekableTimeRanges.lastObject;
    if (!last) return;
    CMTimeRange r = last.CMTimeRangeValue;
    CMTime end = CMTimeRangeGetEnd(r);
    if (!CMTIME_IS_VALID(end)) return;
    CMTime target = CMTimeSubtract(end, CMTimeMakeWithSeconds(3, 600));
    if (CMTimeCompare(target, r.start) < 0) target = r.start;
    [p.player seekToTime:target toleranceBefore:kCMTimePositiveInfinity toleranceAfter:kCMTimeZero
       completionHandler:^(BOOL finished) { [p.player play]; }];
}

// Plein ecran : SOUS la WebView (les boutons HTML restent visibles au-dessus).
// Mini-lecteur interne : AU-DESSUS de la WebView, sinon la page du fil le cacherait.
- (void)placeContainer:(LivePipPlayer *)p {
    if (p.floating) [self.webView.superview insertSubview:p.container aboveSubview:self.webView];
    else [self.webView.superview insertSubview:p.container belowSubview:self.webView];
}

- (void)resumeAllPlayers {
    for (LivePipPlayer *p in self.players.allValues) [self applyStateToPlayer:p];
}

- (void)onReset {
    // Rechargement de la page : on nettoie toutes les vues natives
    dispatch_async(dispatch_get_main_queue(), ^{ [self releaseAllPlayers]; });
}

- (void)dispose {
    [NSNotificationCenter.defaultCenter removeObserver:self];
    [self releaseAllPlayers];
}

#pragma mark - JS API : evenements

- (void)events:(CDVInvokedUrlCommand *)command {
    self.eventsCallbackId = command.callbackId;
    CDVPluginResult *r = [CDVPluginResult resultWithStatus:CDVCommandStatus_NO_RESULT];
    [r setKeepCallbackAsBool:YES];
    [self.commandDelegate sendPluginResult:r callbackId:command.callbackId];
}

#pragma mark - JS API multi-lecteurs

// load(id, url, rect, muted) : cree le lecteur et lance la lecture. Tant qu'il n'est pas
// l'actif il reste cache et muet (prechauffage). Meme id + meme url = simple mise a jour.
- (void)load:(CDVInvokedUrlCommand *)command {
    NSString *pid = [self idArgument:command index:0];
    NSString *urlString = [command argumentAtIndex:1];
    NSDictionary *rect = [command argumentAtIndex:2];
    BOOL muted = [[command argumentAtIndex:3 withDefault:@NO] boolValue];
    NSString *fit = [command argumentAtIndex:4 withDefault:@"cover"];
    NSURL *url = urlString.length ? [NSURL URLWithString:urlString] : nil;

    if (!url) {
        [self sendError:@"URL invalide" command:command];
        return;
    }

    dispatch_async(dispatch_get_main_queue(), ^{
        LivePipPlayer *p = self.players[pid];
        if (p && [p.url isEqualToString:urlString]) {
            p.wantMuted = muted;
            [self setFit:fit forPlayer:p];
            if ([rect isKindOfClass:NSDictionary.class]) [self applyRect:rect toPlayer:p];
            [self applyStateToPlayer:p];
        } else {
            if (p) [self releasePlayerWithId:pid];
            p = [self createPlayerWithId:pid url:url rect:rect muted:muted];
            [self setFit:fit forPlayer:p];
            [self applyStateToPlayer:p];
            if ([pid isEqualToString:self.activeId]) [self attachPipToPlayer:p];
        }
        [self sendOk:command];
    });
}

// setActive(id, rect) : ce lecteur devient visible avec le son, les autres sont caches et muets.
// Le PiP est rebranche sur lui. L'evenement "active" indique s'il est deja pret (ready).
- (void)setActive:(CDVInvokedUrlCommand *)command {
    NSString *pid = [self idArgument:command index:0];
    NSDictionary *rect = [command argumentAtIndex:1];

    dispatch_async(dispatch_get_main_queue(), ^{
        LivePipPlayer *p = self.players[pid];
        if (!p) {
            [self sendError:@"lecteur inconnu" command:command];
            return;
        }
        if ([rect isKindOfClass:NSDictionary.class]) [self applyRect:rect toPlayer:p];

        // Video a la demande qui (re)devient l'actif : elle repart du debut (2.9.0). Un direct n'est jamais recale.
        if (![pid isEqualToString:self.activeId] && CMTIME_IS_NUMERIC(p.item.duration) && CMTimeGetSeconds(p.player.currentTime) > 0.5) {
            [p.player seekToTime:kCMTimeZero toleranceBefore:kCMTimeZero toleranceAfter:kCMTimeZero];
        }
        self.activeId = pid;
        for (LivePipPlayer *other in self.players.allValues) [self applyStateToPlayer:other];
        // L'actif passe au-dessus des voisins (sous la WebView, sauf en mini-lecteur)
        [self placeContainer:p];
        [self attachPipToPlayer:p];

        [self emit:@"active" pid:pid extra:@{ @"ready": @(p.ready),
                                              @"displayed": @(p.playerLayer.isReadyForDisplay) }];
        [self sendOk:command];
    });
}

// setFloating(id, floating, radius) : mini-lecteur interne de l'app.
// floating = YES : la video passe au-dessus de la WebView avec des coins arrondis, et recoit
// des boutons natifs (agrandir / fermer, comme le PiP iOS) caches par defaut. Hors boutons,
// les touchers traversent jusqu'a la page HTML (glisser, tap = afficher les boutons).
// floating = NO : retour sous la WebView (plein ecran), boutons masques.
- (void)setFloating:(CDVInvokedUrlCommand *)command {
    NSString *pid = [self idArgument:command index:0];
    BOOL floating = [[command argumentAtIndex:1 withDefault:@NO] boolValue];
    CGFloat radius = [[command argumentAtIndex:2 withDefault:@0] doubleValue];

    dispatch_async(dispatch_get_main_queue(), ^{
        LivePipPlayer *p = self.players[pid];
        if (!p) {
            [self sendError:@"lecteur inconnu" command:command];
            return;
        }
        p.floating = floating;
        p.container.layer.cornerRadius = floating ? radius : 0;
        p.container.clipsToBounds = YES;
        if (floating) [self ensureControlsForPlayer:p];
        else [self showControls:NO forPlayer:p animated:NO];
        [self placeContainer:p];
        [self sendOk:command];
    });
}

// setFloatingControls(id, mode) : mode = "toggle" | "show" | "hide" (boutons du mini-lecteur)
- (void)setFloatingControls:(CDVInvokedUrlCommand *)command {
    NSString *pid = [self idArgument:command index:0];
    NSString *mode = [command argumentAtIndex:1 withDefault:@"toggle"];

    dispatch_async(dispatch_get_main_queue(), ^{
        LivePipPlayer *p = self.players[pid];
        if (!p || !p.floating || !p.controls) {
            [self sendError:@"mini-lecteur inactif" command:command];
            return;
        }
        BOOL show = [mode isEqualToString:@"show"] ||
                    ([mode isEqualToString:@"toggle"] && p.controls.alpha < 0.5);
        [self showControls:show forPlayer:p animated:YES];
        [self sendOk:command];
    });
}

#pragma mark - Boutons natifs du mini-lecteur

- (UIButton *)miniButtonWithSymbol:(NSString *)symbol fallback:(NSString *)fallback
                               pid:(NSString *)pid action:(SEL)action {
    UIButton *b = [UIButton buttonWithType:UIButtonTypeCustom];
    b.accessibilityIdentifier = pid;   // retrouve le lecteur dans l'action
    b.backgroundColor = [UIColor colorWithWhite:0 alpha:0.45];
    b.layer.cornerRadius = 15;
    b.tintColor = UIColor.whiteColor;
    UIImage *img = nil;
    if (@available(iOS 13.0, *)) {
        UIImageSymbolConfiguration *cfg =
            [UIImageSymbolConfiguration configurationWithPointSize:13 weight:UIImageSymbolWeightBold];
        img = [UIImage systemImageNamed:symbol withConfiguration:cfg];
    }
    if (img) {
        [b setImage:img forState:UIControlStateNormal];
    } else {
        [b setTitle:fallback forState:UIControlStateNormal];
        b.titleLabel.font = [UIFont boldSystemFontOfSize:14];
    }
    [b addTarget:self action:action forControlEvents:UIControlEventTouchUpInside];
    return b;
}

// Voile sombre + "agrandir" en haut a gauche + "fermer" en haut a droite (disposition du PiP iOS)
- (void)ensureControlsForPlayer:(LivePipPlayer *)p {
    if (p.controls) {
        [p.container bringSubviewToFront:p.controls];
        return;
    }
    UIView *c = [[UIView alloc] initWithFrame:p.container.bounds];
    c.autoresizingMask = UIViewAutoresizingFlexibleWidth | UIViewAutoresizingFlexibleHeight;
    c.backgroundColor = [UIColor colorWithWhite:0 alpha:0.3];
    c.alpha = 0;

    const CGFloat s = 30, m = 6;
    UIButton *expand = [self miniButtonWithSymbol:@"arrow.up.left.and.arrow.down.right" fallback:@"⤢"
                                              pid:p.pid action:@selector(onMiniExpand:)];
    expand.frame = CGRectMake(m, m, s, s);
    expand.autoresizingMask = UIViewAutoresizingFlexibleRightMargin | UIViewAutoresizingFlexibleBottomMargin;

    UIButton *close = [self miniButtonWithSymbol:@"xmark" fallback:@"✕"
                                             pid:p.pid action:@selector(onMiniClose:)];
    close.frame = CGRectMake(c.bounds.size.width - s - m, m, s, s);
    close.autoresizingMask = UIViewAutoresizingFlexibleLeftMargin | UIViewAutoresizingFlexibleBottomMargin;

    [c addSubview:expand];
    [c addSubview:close];
    p.controls = c;
    [p.container addSubview:c];   // au-dessus de l'AVPlayerLayer
}

- (void)showControls:(BOOL)show forPlayer:(LivePipPlayer *)p animated:(BOOL)animated {
    if (!p.controls) return;
    [NSObject cancelPreviousPerformRequestsWithTarget:self selector:@selector(autoHideControls:) object:p.pid];
    void (^apply)(void) = ^{ p.controls.alpha = show ? 1 : 0; };
    if (animated) [UIView animateWithDuration:0.2 animations:apply];
    else apply();
    // Comme le PiP iOS : les boutons disparaissent seuls apres 3 s
    if (show) [self performSelector:@selector(autoHideControls:) withObject:p.pid afterDelay:3.0];
}

- (void)autoHideControls:(NSString *)pid {
    LivePipPlayer *p = self.players[pid];
    if (p) [self showControls:NO forPlayer:p animated:YES];
}

- (void)onMiniExpand:(UIButton *)b { [self miniAction:@"miniExpand" button:b]; }
- (void)onMiniClose:(UIButton *)b { [self miniAction:@"miniClose" button:b]; }

- (void)miniAction:(NSString *)type button:(UIButton *)b {
    NSString *pid = b.accessibilityIdentifier;
    LivePipPlayer *p = self.players[pid];
    if (p) [self showControls:NO forPlayer:p animated:NO];
    [self emit:type pid:pid extra:nil];
}

- (void)setFrame:(CDVInvokedUrlCommand *)command {
    NSString *pid = [self idArgument:command index:0];
    NSDictionary *rect = [command argumentAtIndex:1];
    dispatch_async(dispatch_get_main_queue(), ^{
        LivePipPlayer *p = self.players[pid];
        if (p && [rect isKindOfClass:NSDictionary.class]) [self applyRect:rect toPlayer:p];
    });
}

// setFrames({ id: rect, ... }) : plusieurs lecteurs en un seul appel (une seule transaction)
- (void)setFrames:(CDVInvokedUrlCommand *)command {
    NSDictionary *frames = [command argumentAtIndex:0];
    if (![frames isKindOfClass:NSDictionary.class]) return;
    dispatch_async(dispatch_get_main_queue(), ^{
        [CATransaction begin];
        [CATransaction setDisableActions:YES];
        [frames enumerateKeysAndObjectsUsingBlock:^(id key, id rect, BOOL *stop) {
            LivePipPlayer *p = self.players[[NSString stringWithFormat:@"%@", key]];
            if (p && [rect isKindOfClass:NSDictionary.class]) {
                p.container.frame = [self frameFromRect:rect];
                p.playerLayer.frame = p.container.bounds;
                [self layoutTilesForPlayer:p];
            }
        }];
        [CATransaction commit];
    });
}

- (void)setPlayerMuted:(CDVInvokedUrlCommand *)command {
    NSString *pid = [self idArgument:command index:0];
    BOOL muted = [[command argumentAtIndex:1 withDefault:@NO] boolValue];
    dispatch_async(dispatch_get_main_queue(), ^{
        LivePipPlayer *p = self.players[pid];
        if (!p) return;
        p.wantMuted = muted;
        [self applyStateToPlayer:p];
    });
}

// setPaused(id, paused) (2.9.0) : pause / reprise voulue par la page. Un lecteur en pause le reste
// (retour dans l'app, fin du PiP : resumeAllPlayers) jusqu'a setPaused(id, NO).
- (void)setPaused:(CDVInvokedUrlCommand *)command {
    NSString *pid = [self idArgument:command index:0];
    BOOL paused = [[command argumentAtIndex:1 withDefault:@NO] boolValue];
    dispatch_async(dispatch_get_main_queue(), ^{
        LivePipPlayer *p = self.players[pid];
        if (!p) {
            [self sendError:@"lecteur inconnu" command:command];
            return;
        }
        p.wantPaused = paused;
        [self applyStateToPlayer:p];
        [self emit:@"playState" pid:pid extra:@{ @"playing": @(!paused), @"message": paused ? @"pause (page)" : @"reprise (page)" }];
        [self sendOk:command];
    });
}

// getTime(id) (2.9.0) : position de lecture pour la barre de progression de la page
- (void)getTime:(CDVInvokedUrlCommand *)command {
    NSString *pid = [self idArgument:command index:0];
    dispatch_async(dispatch_get_main_queue(), ^{
        LivePipPlayer *p = self.players[pid];
        if (!p || !p.player) {
            [self sendError:@"lecteur inconnu" command:command];
            return;
        }
        double pos = CMTimeGetSeconds(p.player.currentTime);
        CMTime d = p.item.duration;
        double dur = CMTIME_IS_NUMERIC(d) ? CMTimeGetSeconds(d) : 0;
        // date (2.10.0) : heure du serveur de l'image affichee (ms depuis 1970), EXT-X-PROGRAM-DATE-TIME de la playlist.
        // 0 = inconnue. Android : debut de la fenetre du direct + position (meme valeur).
        NSDate *when = p.item.currentDate;
        NSDictionary *r = @{ @"position": @(isfinite(pos) ? pos : 0), @"duration": @(isfinite(dur) ? dur : 0),
                             @"live": @(CMTIME_IS_INDEFINITE(d)), @"playing": @(p.player.rate > 0),
                             @"date": @(when ? floor(when.timeIntervalSince1970 * 1000) : 0) };
        [self.commandDelegate sendPluginResult:[CDVPluginResult resultWithStatus:CDVCommandStatus_OK messageAsDictionary:r]
                                    callbackId:command.callbackId];
    });
}

// getInfo() (2.10.0) : ce que ce lecteur sait faire. MEME forme que sur Android (seules les valeurs changent) :
// la page decide d'apres ces reponses, jamais d'apres "iOS / Android".
- (void)getInfo:(CDVInvokedUrlCommand *)command {
    BOOL pipOK = [AVPictureInPictureController isPictureInPictureSupported];
    NSDictionary *r = @{ @"version": @"2.11.0", @"platform": @"ios",
                         @"tiles": @YES,                 // setTiles disponible
                         @"date": @YES,                  // getTime renvoie l'heure de l'image (date)
                         @"pipMode": @"player",          // PiP : la video seule passe en petite fenetre
                         @"pipSupported": @(pipOK),
                         @"autoPip": @(pipOK),           // PiP automatique en quittant l'app
                         @"floating": @YES };            // mini-lecteur (setFloating)
    [self.commandDelegate sendPluginResult:[CDVPluginResult resultWithStatus:CDVCommandStatus_OK messageAsDictionary:r]
                                callbackId:command.callbackId];
}

// seek(id, seconds) (2.9.0)
- (void)seek:(CDVInvokedUrlCommand *)command {
    NSString *pid = [self idArgument:command index:0];
    double s = [[command argumentAtIndex:1 withDefault:@0] doubleValue];
    dispatch_async(dispatch_get_main_queue(), ^{
        LivePipPlayer *p = self.players[pid];
        if (!p || !p.player) {
            [self sendError:@"lecteur inconnu" command:command];
            return;
        }
        [p.player seekToTime:CMTimeMakeWithSeconds(MAX(0, s), 600) toleranceBefore:kCMTimeZero toleranceAfter:kCMTimeZero];
        [self sendOk:command];
    });
}

// fit (2.9.0) : "contain" = image entiere (bandes noires une fois l'image affichee), sinon "cover"
- (void)setFit:(NSString *)fit forPlayer:(LivePipPlayer *)p {
    p.fit = [fit isKindOfClass:NSString.class] && [fit isEqualToString:@"contain"] ? @"contain" : @"cover";
    BOOL contain = [p.fit isEqualToString:@"contain"];
    [CATransaction begin];
    [CATransaction setDisableActions:YES];
    p.playerLayer.videoGravity = contain ? AVLayerVideoGravityResizeAspect : AVLayerVideoGravityResizeAspectFill;
    [CATransaction commit];
    [self updateBackgroundForPlayer:p];
}

- (void)updateBackgroundForPlayer:(LivePipPlayer *)p {
    p.container.backgroundColor = ([p.fit isEqualToString:@"contain"] && p.shown) ? UIColor.blackColor : UIColor.clearColor;
}

// Fin d'une video a la demande (2.9.0) : la page decide (suivante, rejouer...)
- (void)itemDidPlayToEnd:(NSNotification *)n {
    dispatch_async(dispatch_get_main_queue(), ^{
        for (LivePipPlayer *p in self.players.allValues) {
            if (p.item == n.object) {
                [self emit:@"ended" pid:p.pid extra:@{ @"active": @([p.pid isEqualToString:self.activeId]) }];
                break;
            }
        }
    });
}

- (void)releasePlayer:(CDVInvokedUrlCommand *)command {
    NSString *pid = [self idArgument:command index:0];
    dispatch_async(dispatch_get_main_queue(), ^{
        [self releasePlayerWithId:pid];
        [self sendOk:command];
    });
}

- (void)releaseAll:(CDVInvokedUrlCommand *)command {
    dispatch_async(dispatch_get_main_queue(), ^{
        [self releaseAllPlayers];
        [self sendOk:command];
    });
}

#pragma mark - JS API historique (un seul lecteur "default")

- (void)play:(CDVInvokedUrlCommand *)command {
    NSString *urlString = [command argumentAtIndex:0];
    NSDictionary *rect = [command argumentAtIndex:1];
    BOOL muted = [[command argumentAtIndex:2 withDefault:@NO] boolValue];
    NSURL *url = urlString.length ? [NSURL URLWithString:urlString] : nil;

    if (!url) {
        [self sendError:@"URL invalide" command:command];
        return;
    }

    dispatch_async(dispatch_get_main_queue(), ^{
        [self releaseAllPlayers];
        LivePipPlayer *p = [self createPlayerWithId:kLivePipDefaultId url:url rect:rect muted:muted];
        self.activeId = kLivePipDefaultId;
        [self applyStateToPlayer:p];
        [self attachPipToPlayer:p];
        [self sendOk:command];
    });
}

- (void)updateFrame:(CDVInvokedUrlCommand *)command {
    NSDictionary *rect = [command argumentAtIndex:0];
    dispatch_async(dispatch_get_main_queue(), ^{
        LivePipPlayer *a = [self activePlayer];
        if (a && [rect isKindOfClass:NSDictionary.class]) [self applyRect:rect toPlayer:a];
    });
}

- (void)setMuted:(CDVInvokedUrlCommand *)command {
    BOOL muted = [[command argumentAtIndex:0 withDefault:@NO] boolValue];
    dispatch_async(dispatch_get_main_queue(), ^{
        LivePipPlayer *a = [self activePlayer];
        if (!a) return;
        a.wantMuted = muted;
        [self applyStateToPlayer:a];
    });
}

- (void)startPip:(CDVInvokedUrlCommand *)command {
    dispatch_async(dispatch_get_main_queue(), ^{
        CDVPluginResult *r;
        if (self.pip && self.pip.isPictureInPicturePossible) {
            [self.pip startPictureInPicture];
            r = [CDVPluginResult resultWithStatus:CDVCommandStatus_OK];
        } else {
            r = [CDVPluginResult resultWithStatus:CDVCommandStatus_ERROR messageAsString:@"PiP pas encore possible"];
        }
        [self.commandDelegate sendPluginResult:r callbackId:command.callbackId];
    });
}

// setPipAllowed(on) (1.5.3) : NO = PiP debranche (plus de PiP auto en quittant l'app), ex. couverture
// d'un live dans le fil. YES = rebranche sur le lecteur actif. Un PiP deja affiche n'est pas coupe.
- (void)setPipAllowed:(CDVInvokedUrlCommand *)command {
    BOOL on = [[command argumentAtIndex:0 withDefault:@YES] boolValue];
    dispatch_async(dispatch_get_main_queue(), ^{
        self.pipBlocked = !on;
        if (!on) {
            if (!self.pip.isPictureInPictureActive) [self detachPip];
        } else {
            LivePipPlayer *a = [self activePlayer];
            if (a) [self attachPipToPlayer:a];
        }
        [self sendOk:command];
    });
}

// setGuestMode(on) (1.6.0) : YES = lecteur actif muet dans l'app, son seulement en PiP
- (void)setGuestMode:(CDVInvokedUrlCommand *)command {
    BOOL on = [[command argumentAtIndex:0 withDefault:@NO] boolValue];
    dispatch_async(dispatch_get_main_queue(), ^{
        self.guestModeOn = on;
        if (on) [self applyGuestAudioSession];
        else {                                             // fin de l'appel : retour à la lecture seule
            self.guestModeOn = NO;
            [self reactivateAudioSession];
        }
        [self resumeAllPlayers];
        [self sendOk:command];
    });
}

// Invité (1.8.1) : la WebView capture caméra + micro pour l'appel. En Playback, iOS coupe cette
// capture ("muet" côté page : micro sans son, caméra noire à 1 image/s). PlayAndRecord mélangeable
// garde la capture ET le lecteur du live (PiP au swipe).
- (void)applyGuestAudioSession {
    AVAudioSession *s = AVAudioSession.sharedInstance;
    AVAudioSessionCategoryOptions opts = AVAudioSessionCategoryOptionDefaultToSpeaker | AVAudioSessionCategoryOptionMixWithOthers
                                       | AVAudioSessionCategoryOptionAllowBluetooth;
    NSError *err = nil;
    if (![s.category isEqualToString:AVAudioSessionCategoryPlayAndRecord] || (s.categoryOptions & opts) != opts) {
        [s setCategory:AVAudioSessionCategoryPlayAndRecord mode:AVAudioSessionModeVideoChat options:opts error:&err];
    }
    if (!err) [s setActive:YES error:&err];
    [self emit:@"session" pid:self.activeId extra:@{ @"message": err
        ? [@"invité : session audio refusée : " stringByAppendingString:err.localizedDescription ?: @"?"]
        : [NSString stringWithFormat:@"invité : %@ / %@", s.category, s.mode] }];
}

// Diagnostic (1.8.1) : qui change la session audio pendant l'appel de l'invité
- (void)audioSessionChanged:(NSNotification *)n {
    if (!self.guestModeOn) return;
    AVAudioSession *s = AVAudioSession.sharedInstance;
    NSString *what = [n.name isEqualToString:AVAudioSessionInterruptionNotification]
        ? ([n.userInfo[AVAudioSessionInterruptionTypeKey] unsignedIntegerValue] == AVAudioSessionInterruptionTypeBegan ? @"interruption" : @"fin d'interruption")
        : [NSString stringWithFormat:@"route (raison %@)", n.userInfo[AVAudioSessionRouteChangeReasonKey]];
    NSString *msg = [NSString stringWithFormat:@"%@ : %@ / %@", what, s.category, s.mode];
    dispatch_async(dispatch_get_main_queue(), ^{ [self emit:@"session" pid:self.activeId extra:@{ @"message": msg }]; });
}

- (void)stopPip:(CDVInvokedUrlCommand *)command {
    dispatch_async(dispatch_get_main_queue(), ^{
        if (self.pip.isPictureInPictureActive) { self.pipStopByApp = YES; [self.pip stopPictureInPicture]; }
    });
}

- (void)stop:(CDVInvokedUrlCommand *)command {
    dispatch_async(dispatch_get_main_queue(), ^{
        [self releaseAllPlayers];
        [self sendOk:command];
    });
}

#pragma mark - Lecteurs

- (LivePipPlayer *)activePlayer {
    return self.activeId ? self.players[self.activeId] : nil;
}

- (LivePipPlayer *)createPlayerWithId:(NSString *)pid url:(NSURL *)url rect:(NSDictionary *)rect muted:(BOOL)muted {
    LivePipPlayer *p = [LivePipPlayer new];
    p.pid = pid;
    p.url = url.absoluteString;
    p.wantMuted = muted;

    p.item = [AVPlayerItem playerItemWithURL:url];
    p.item.preferredForwardBufferDuration = 2;
    if (@available(iOS 13.0, *)) {
        p.item.automaticallyPreservesTimeOffsetFromLive = YES;
        p.item.configuredTimeOffsetFromLive = CMTimeMakeWithSeconds(3, 600);
    }
    [p.item addObserver:self
             forKeyPath:@"status"
                options:NSKeyValueObservingOptionNew
                context:kLivePipStatusCtx];
    [NSNotificationCenter.defaultCenter addObserver:self selector:@selector(itemDidPlayToEnd:)
                                               name:AVPlayerItemDidPlayToEndTimeNotification object:p.item];

    p.player = [AVPlayer playerWithPlayerItem:p.item];
    p.player.muted = YES;   // applyStateToPlayer decide ensuite

    // --- Vue native SOUS la WebView, à l'emplacement du conteneur HTML ---
    CGRect frame = [rect isKindOfClass:NSDictionary.class] ? [self frameFromRect:rect] : self.webView.frame;
    p.container = [[LivePipPassthroughView alloc] initWithFrame:frame];
    // Transparent (et non noir) : tant que la 1re image n'est pas affichee, c'est l'overlay
    // de chargement HTML qui est visible, jamais un rectangle noir
    p.container.backgroundColor = UIColor.clearColor;
    p.container.clipsToBounds = YES;
    // Toujours visible : un voisin est place a la position de sa slide (hors ecran) et
    // suit le swipe via setFrames, pour qu'on voie deja sa video pendant le geste
    p.container.hidden = NO;

    p.playerLayer = [AVPlayerLayer playerLayerWithPlayer:p.player];
    p.playerLayer.frame = p.container.bounds;
    p.playerLayer.videoGravity = AVLayerVideoGravityResizeAspectFill;
    [p.playerLayer addObserver:self
                    forKeyPath:@"readyForDisplay"
                       options:NSKeyValueObservingOptionNew
                       context:kLivePipDisplayCtx];
    [p.container.layer addSublayer:p.playerLayer];

    [self.webView.superview insertSubview:p.container belowSubview:self.webView];
    [self setWebViewTransparent:YES];

    self.players[pid] = p;
    [p.player play];
    return p;
}

// Actif = son voulu + debit libre ; les autres = muets + debit plafonne.
// Tous restent visibles : leur position (slide hors ecran ou en cours de swipe) decide.
- (void)applyStateToPlayer:(LivePipPlayer *)p {
    BOOL isActive = self.activeId && [p.pid isEqualToString:self.activeId];
    p.player.muted = !isActive || p.wantMuted;
    // Invité (1.7.1) : volume 0 au lieu de muted. iOS ne lance pas le PiP auto d'une vidéo muette ;
    // à volume 0 elle reste "avec son" pour lui, sans qu'on l'entende par-dessus l'appel.
    p.player.volume = (self.guestModeOn && !self.inPip) ? 0 : 1;
    p.item.preferredPeakBitRate = isActive ? 0 : kLivePipPreloadPeakBitRate;
    // Voisin d'une video a la demande (duree connue) : il se charge sans avancer ; un direct joue (muet) pour rester au direct
    BOOL vodNeighbor = !isActive && CMTIME_IS_NUMERIC(p.item.duration);
    if (p.wantPaused || vodNeighbor) { if (p.player.rate != 0) [p.player pause]; }
    else if (p.player.rate == 0) [p.player play];
}

- (void)applyRect:(NSDictionary *)rect toPlayer:(LivePipPlayer *)p {
    [CATransaction begin];
    [CATransaction setDisableActions:YES];
    p.container.frame = [self frameFromRect:rect];
    p.playerLayer.frame = p.container.bounds;
    [self layoutTilesForPlayer:p];
    [CATransaction commit];
}

// setTiles(id, [{ s, d }]) (2.5.0) : viewer qui met une personne en grand. La video du live contient toute la
// grille ; chaque case s est montree a la place d (repere 480x854, meme "cover" que le lecteur). [] = normal.
// Une AVPlayerLayer par case sur le MEME AVPlayer (une seule lecture, un seul son). Le PiP garde la video entiere.
- (void)setTiles:(CDVInvokedUrlCommand *)command {
    NSString *pid = [self idArgument:command index:0];
    NSArray *list = [command argumentAtIndex:1 withDefault:@[]];
    dispatch_async(dispatch_get_main_queue(), ^{
        LivePipPlayer *p = self.players[pid];
        if (!p) return;
        NSMutableArray *tiles = [NSMutableArray new];
        if ([list isKindOfClass:NSArray.class]) {
            for (NSDictionary *t in list) {
                if (![t isKindOfClass:NSDictionary.class]) continue;
                NSArray *s = t[@"s"], *d = t[@"d"];
                if (![s isKindOfClass:NSArray.class] || ![d isKindOfClass:NSArray.class] || s.count < 4 || d.count < 4) continue;
                if ([s[2] doubleValue] <= 0 || [s[3] doubleValue] <= 0 || [d[2] doubleValue] <= 0 || [d[3] doubleValue] <= 0) continue;
                [tiles addObject:@{ @"s": s, @"d": d }];
                if (tiles.count >= 12) break;
            }
        }
        [CATransaction begin];
        [CATransaction setDisableActions:YES];
        [p.tilesLayer removeFromSuperlayer];
        p.tilesLayer = nil;
        p.tiles = tiles.count ? tiles : nil;
        if (p.tiles) {
            // 2.5.1 : fond transparent -> la video du live reste dessous (fond, places "+ Join" : rien ne disparait)
            p.tilesLayer = [CALayer layer];
            for (NSUInteger i = 0; i < p.tiles.count; i++) {           // dans l'ordre recu : case 0 dessous, miniatures dessus
                CALayer *clip = [CALayer layer];
                clip.masksToBounds = YES;
                clip.backgroundColor = [UIColor colorWithRed:0x10 / 255.0 green:0x0b / 255.0 blue:0x2a / 255.0 alpha:1].CGColor;
                AVPlayerLayer *pl = [AVPlayerLayer playerLayerWithPlayer:p.player];
                pl.videoGravity = AVLayerVideoGravityResize;            // cadre deja au format de la video
                [clip addSublayer:pl];
                [p.tilesLayer addSublayer:clip];
            }
            [p.container.layer insertSublayer:p.tilesLayer above:p.playerLayer];   // sous les boutons du mini-lecteur
            [self layoutTilesForPlayer:p];
        }
        [CATransaction commit];
    });
}

// Place les cases dans le cadre du lecteur (appele a chaque deplacement : elles suivent le swipe)
- (void)layoutTilesForPlayer:(LivePipPlayer *)p {
    if (!p.tilesLayer || !p.tiles.count) return;
    CGRect b = p.container.bounds;
    p.tilesLayer.frame = b;
    const CGFloat VW = 480, VH = 854;
    CGFloat sc = MAX(b.size.width / VW, b.size.height / VH);       // "cover", comme la page (FM_LIVE_GUESTS.fit)
    CGFloat ox = (b.size.width - VW * sc) / 2, oy = (b.size.height - VH * sc) / 2;
    NSArray<CALayer *> *clips = p.tilesLayer.sublayers;
    for (NSUInteger i = 0; i < p.tiles.count && i < clips.count; i++) {
        NSArray *s = p.tiles[i][@"s"], *d = p.tiles[i][@"d"];
        CGFloat sx = [s[0] doubleValue], sy = [s[1] doubleValue], sw = [s[2] doubleValue], sh = [s[3] doubleValue];
        CGFloat dx = [d[0] doubleValue], dy = [d[1] doubleValue], dw = [d[2] doubleValue], dh = [d[3] doubleValue];
        CALayer *clip = clips[i];
        clip.frame = CGRectMake(ox + dx * sc, oy + dy * sc, dw * sc, dh * sc);
        BOOL full = dx <= 1 && dy <= 1 && dw >= VW - 2 && dh >= VH - 2;
        clip.cornerRadius = full ? 0 : 6 * sc;                       // coins arrondis comme les places "+ Join"
        // la case s remplit d (cover) en gardant son centre : video entiere agrandie de k, decalee
        CGFloat k = MAX(dw / sw, dh / sh) * sc;
        CGFloat x = dw * sc / 2 - (sx + sw / 2) * k, y = dh * sc / 2 - (sy + sh / 2) * k;
        clip.sublayers.firstObject.frame = CGRectMake(x, y, VW * k, VH * k);
    }
}

- (void)releasePlayerWithId:(NSString *)pid {
    LivePipPlayer *p = self.players[pid];
    if (!p) return;
    [NSObject cancelPreviousPerformRequestsWithTarget:self selector:@selector(autoHideControls:) object:pid];

    if (self.pipOwner == p) {
        if (self.pip.isPictureInPictureActive) { self.pipStopByApp = YES; [self.pip stopPictureInPicture]; }
        [self detachPip];
    }

    if (p.item) {
        [NSNotificationCenter.defaultCenter removeObserver:self name:AVPlayerItemDidPlayToEndTimeNotification object:p.item];
        [p.item removeObserver:self forKeyPath:@"status" context:kLivePipStatusCtx];
        p.item = nil;
    }
    [p.player pause];
    p.player = nil;

    [p.tilesLayer removeFromSuperlayer];
    p.tilesLayer = nil;
    p.tiles = nil;
    [p.playerLayer removeObserver:self forKeyPath:@"readyForDisplay" context:kLivePipDisplayCtx];
    [p.playerLayer removeFromSuperlayer];
    p.playerLayer = nil;
    [p.container removeFromSuperview];
    p.container = nil;

    [self.players removeObjectForKey:pid];
    if ([pid isEqualToString:self.activeId]) self.activeId = nil;
    // La WebView reste transparente : le fond noir vient du CSS, et l'aperçu
    // natif du streamer (LiveHost) doit rester visible dessous.
}

- (void)releaseAllPlayers {
    for (NSString *pid in self.players.allKeys) [self releasePlayerWithId:pid];
    [self detachPip];
    self.activeId = nil;
}

#pragma mark - PiP (un seul controleur, branche sur le lecteur actif)

- (void)attachPipToPlayer:(LivePipPlayer *)p {
    if (self.pipBlocked) return;   // 1.5.3 : PiP interdit (couverture du fil)
    if (self.pipOwner == p && self.pip) return;
    // On ne debranche pas un PiP en cours d'affichage
    if (self.pip.isPictureInPictureActive) return;

    [self detachPip];

    if (![AVPictureInPictureController isPictureInPictureSupported]) {
        [self emit:@"pipUnsupported" pid:p.pid extra:nil];
        return;
    }
    self.pip = [[AVPictureInPictureController alloc] initWithPlayerLayer:p.playerLayer];
    self.pip.delegate = self;
    [self.pip addObserver:self forKeyPath:@"pictureInPicturePossible"
                  options:NSKeyValueObservingOptionNew context:kLivePipPossibleCtx];
    if (@available(iOS 14.2, *)) {
        self.pip.canStartPictureInPictureAutomaticallyFromInline = YES;
    }
    self.pipOwner = p;
}

- (void)detachPip {
    if (!self.pip) return;
    [self.pip removeObserver:self forKeyPath:@"pictureInPicturePossible" context:kLivePipPossibleCtx];
    self.pip.delegate = nil;
    self.pip = nil;
    self.pipOwner = nil;
}

#pragma mark - Helpers

- (NSString *)idArgument:(CDVInvokedUrlCommand *)command index:(NSUInteger)index {
    id v = [command argumentAtIndex:index];
    if (!v || v == [NSNull null]) return kLivePipDefaultId;
    return [NSString stringWithFormat:@"%@", v];
}

- (CGRect)frameFromRect:(NSDictionary *)r {
    // getBoundingClientRect() est en points CSS = points UIKit (pas de zoom)
    CGFloat x = [r[@"x"] doubleValue];
    CGFloat y = [r[@"y"] doubleValue];
    CGFloat w = [r[@"width"] doubleValue];
    CGFloat h = [r[@"height"] doubleValue];
    CGPoint o = self.webView.frame.origin;
    return CGRectMake(o.x + x, o.y + y, w, h);
}

- (void)setWebViewTransparent:(BOOL)transparent {
    UIColor *bg = transparent ? UIColor.clearColor : UIColor.blackColor;
    self.webView.opaque = !transparent;
    self.webView.backgroundColor = bg;
    if ([self.webView isKindOfClass:[WKWebView class]]) {
        UIScrollView *sv = ((WKWebView *)self.webView).scrollView;
        sv.opaque = !transparent;
        sv.backgroundColor = bg;
    }
}

- (void)sendOk:(CDVInvokedUrlCommand *)command {
    [self.commandDelegate sendPluginResult:[CDVPluginResult resultWithStatus:CDVCommandStatus_OK]
                                callbackId:command.callbackId];
}

- (void)sendError:(NSString *)message command:(CDVInvokedUrlCommand *)command {
    [self.commandDelegate sendPluginResult:[CDVPluginResult resultWithStatus:CDVCommandStatus_ERROR
                                                             messageAsString:message]
                                callbackId:command.callbackId];
}

// Chaque evenement porte l'id du lecteur concerne
- (void)emit:(NSString *)type pid:(NSString *)pid extra:(NSDictionary *)extra {
    if (!self.eventsCallbackId) return;
    NSMutableDictionary *d = [NSMutableDictionary dictionaryWithObject:type forKey:@"type"];
    if (pid) d[@"id"] = pid;
    if (extra) [d addEntriesFromDictionary:extra];
    CDVPluginResult *r = [CDVPluginResult resultWithStatus:CDVCommandStatus_OK messageAsDictionary:d];
    [r setKeepCallbackAsBool:YES];
    [self.commandDelegate sendPluginResult:r callbackId:self.eventsCallbackId];
}

#pragma mark - KVO

- (void)observeValueForKeyPath:(NSString *)keyPath
                      ofObject:(id)object
                        change:(NSDictionary *)change
                      context:(void *)context {
    if (context == kLivePipPossibleCtx) {
        BOOL possible = [change[NSKeyValueChangeNewKey] boolValue];
        dispatch_async(dispatch_get_main_queue(), ^{
            [self emit:@"pipPossible" pid:self.pipOwner.pid extra:@{ @"message": possible ? @"oui" : @"non" }];
        });
        return;
    }
    // Image affichee par l'AVPlayerLayer (firstFrame : le JS retire l'overlay de chargement)
    // ou perdue (displayLost : lecteur relance / recale sur le direct -> le JS remet l'overlay,
    // sinon la slide transparente laisse voir le fond blanc derriere la WebView)
    if (context == kLivePipDisplayCtx) {
        BOOL shown = [change[NSKeyValueChangeNewKey] boolValue];
        dispatch_async(dispatch_get_main_queue(), ^{
            for (LivePipPlayer *p in self.players.allValues) {
                if (p.playerLayer == object) {
                    p.shown = shown;
                    [self updateBackgroundForPlayer:p];
                    [self emit:(shown ? @"firstFrame" : @"displayLost") pid:p.pid
                         extra:@{ @"active": @([p.pid isEqualToString:self.activeId]) }];
                    break;
                }
            }
        });
        return;
    }
    if (context != kLivePipStatusCtx) {
        [super observeValueForKeyPath:keyPath ofObject:object change:change context:context];
        return;
    }
    dispatch_async(dispatch_get_main_queue(), ^{
        AVPlayerItem *item = (AVPlayerItem *)object;
        LivePipPlayer *owner = nil;
        for (LivePipPlayer *p in self.players.allValues) {
            if (p.item == item) { owner = p; break; }
        }
        if (!owner) return;   // lecteur libere entre-temps

        if (item.status == AVPlayerItemStatusReadyToPlay) {
            owner.ready = YES;
            [self applyStateToPlayer:owner];        // duree connue : un voisin "video a la demande" se met en attente
            [self emit:@"playing" pid:owner.pid extra:@{ @"active": @([owner.pid isEqualToString:self.activeId]) }];
        } else if (item.status == AVPlayerItemStatusFailed) {
            owner.ready = NO;
            [self emit:@"error" pid:owner.pid extra:@{ @"message": item.error.localizedDescription ?: @"unknown",
                                                     @"active": @([owner.pid isEqualToString:self.activeId]) }];
        }
    });
}

#pragma mark - AVPictureInPictureControllerDelegate

- (void)pictureInPictureControllerWillStartPictureInPicture:(AVPictureInPictureController *)controller {
    self.inPip = YES;
    if (self.guestModeOn) [self resumeAllPlayers];   // invité : on entend le live dans la fenêtre
}

- (void)pictureInPictureControllerDidStartPictureInPicture:(AVPictureInPictureController *)controller {
    [self emit:@"pipStarted" pid:self.pipOwner.pid extra:nil];
}

- (void)pictureInPictureControllerDidStopPictureInPicture:(AVPictureInPictureController *)controller {
    self.inPip = NO;
    // Retour plein ecran : les voisins mis en pause pendant le PiP reprennent
    [self reactivateAudioSession];
    [self resumeAllPlayers];
    [self scheduleResumeChecks:@"fin du PiP"];
    // 2.11.0 : croix de la fenetre PiP = ni "agrandir", ni arret par l'app, et l'app n'est pas a l'ecran
    BOOL closed = !self.pipRestoring && !self.pipStopByApp &&
                  UIApplication.sharedApplication.applicationState != UIApplicationStateActive;
    self.pipRestoring = NO;
    self.pipStopByApp = NO;
    [self emit:@"pipStopped" pid:self.pipOwner.pid extra:nil];
    if (closed) [self emit:@"pipClosed" pid:self.pipOwner.pid extra:nil];   // la page quitte le live
}

- (void)pictureInPictureController:(AVPictureInPictureController *)controller
failedToStartPictureInPictureWithError:(NSError *)error {
    self.inPip = NO;
    if (self.guestModeOn) [self resumeAllPlayers];
    [self emit:@"pipError" pid:self.pipOwner.pid extra:@{ @"message": error.localizedDescription ?: @"unknown" }];
}

- (void)pictureInPictureController:(AVPictureInPictureController *)controller
restoreUserInterfaceForPictureInPictureStopWithCompletionHandler:(void (^)(BOOL))completionHandler {
    // Retour dans l'app depuis la fenêtre PiP : le player inline est toujours là
    self.pipRestoring = YES;
    completionHandler(YES);
}

@end
