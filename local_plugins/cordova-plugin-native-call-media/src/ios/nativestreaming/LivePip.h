#import <Cordova/CDVPlugin.h>
#import <AVKit/AVKit.h>

@interface LivePip : CDVPlugin <AVPictureInPictureControllerDelegate>

// --- API multi-lecteurs (0.3.0) : chaque lecteur est identifie par un id (ex : LiveID) ---
- (void)load:(CDVInvokedUrlCommand *)command;
- (void)setActive:(CDVInvokedUrlCommand *)command;
- (void)setFrame:(CDVInvokedUrlCommand *)command;
- (void)setFrames:(CDVInvokedUrlCommand *)command;
- (void)setPlayerMuted:(CDVInvokedUrlCommand *)command;
- (void)setPaused:(CDVInvokedUrlCommand *)command;       // 2.9.0 : pause voulue par la page (video a la demande)
- (void)getTime:(CDVInvokedUrlCommand *)command;         // 2.9.0 : { position, duration, live, playing }
- (void)seek:(CDVInvokedUrlCommand *)command;            // 2.9.0 : aller a une seconde
- (void)getInfo:(CDVInvokedUrlCommand *)command;         // 2.10.0 : ce que ce lecteur sait faire (meme forme qu'Android)
- (void)releasePlayer:(CDVInvokedUrlCommand *)command;
- (void)releaseAll:(CDVInvokedUrlCommand *)command;

// --- Mini-lecteur interne (1.2.0 / 1.3.0) ---
- (void)setFloating:(CDVInvokedUrlCommand *)command;
- (void)setFloatingControls:(CDVInvokedUrlCommand *)command;

// --- PiP autorise ou non (1.5.3) : couverture du fil = pas de PiP ---
- (void)setPipAllowed:(CDVInvokedUrlCommand *)command;

// --- Viewer devenu invité (1.6.0) : live muet dans l'app, avec le son en PiP ---
- (void)setGuestMode:(CDVInvokedUrlCommand *)command;

// --- API historique (un seul lecteur, id "default") : toujours supportee ---
- (void)play:(CDVInvokedUrlCommand *)command;
- (void)updateFrame:(CDVInvokedUrlCommand *)command;
- (void)setMuted:(CDVInvokedUrlCommand *)command;
- (void)startPip:(CDVInvokedUrlCommand *)command;
- (void)stopPip:(CDVInvokedUrlCommand *)command;
- (void)stop:(CDVInvokedUrlCommand *)command;
- (void)events:(CDVInvokedUrlCommand *)command;

@end
