#import <Cordova/CDVPlugin.h>
#import <AVFoundation/AVFoundation.h>
#import <AVKit/AVKit.h>

@interface LiveHost : CDVPlugin <AVCaptureVideoDataOutputSampleBufferDelegate,
                                 AVAssetWriterDelegate,
                                 NSURLSessionWebSocketDelegate,
                                 AVPictureInPictureControllerDelegate>

- (void)events:(CDVInvokedUrlCommand *)command;
- (void)getInfo:(CDVInvokedUrlCommand *)command;   // 2.11.0 : meme forme qu'Android
- (void)startPreview:(CDVInvokedUrlCommand *)command;
- (void)flip:(CDVInvokedUrlCommand *)command;
- (void)setPreviewHidden:(CDVInvokedUrlCommand *)command;
- (void)startLive:(CDVInvokedUrlCommand *)command;
- (void)stopLive:(CDVInvokedUrlCommand *)command;
- (void)setMicEnabled:(CDVInvokedUrlCommand *)command;
- (void)setCameraEnabled:(CDVInvokedUrlCommand *)command;
- (void)startPip:(CDVInvokedUrlCommand *)command;
// 1.4.0 : live piloté par la page
- (void)configure:(CDVInvokedUrlCommand *)command;
- (void)sendText:(CDVInvokedUrlCommand *)command;
- (void)startEncoding:(CDVInvokedUrlCommand *)command;
- (void)stopEncoding:(CDVInvokedUrlCommand *)command;   // 2.0.0 : grille faite par le serveur
- (void)reconnect:(CDVInvokedUrlCommand *)command;
- (void)stopPreview:(CDVInvokedUrlCommand *)command;
// 1.4.2 : mini-lecteur interne
- (void)setFloating:(CDVInvokedUrlCommand *)command;
- (void)setFrame:(CDVInvokedUrlCommand *)command;
// 1.5.0 : effets (filtre couleur + flou, Core Image)
- (void)setEffect:(CDVInvokedUrlCommand *)command;
- (void)deepar:(CDVInvokedUrlCommand *)command;
- (void)facebetter:(CDVInvokedUrlCommand *)command;
- (void)face3d:(CDVInvokedUrlCommand *)command;
- (void)setBeauty:(CDVInvokedUrlCommand *)command;
// 1.5.1 : fond (détourage Vision, iOS 15+)
- (void)setBackground:(CDVInvokedUrlCommand *)command;
// 1.5.4 : image caméra coupée (photo de profil) à la place du noir
- (void)setCameraOffImage:(CDVInvokedUrlCommand *)command;
// 1.6.0 : invités (appel direct WebRTC, mélangés dans l'image et le son du live, PiP compris)
- (void)guestAdd:(CDVInvokedUrlCommand *)command;
- (void)guestSignal:(CDVInvokedUrlCommand *)command;
- (void)guestRemove:(CDVInvokedUrlCommand *)command;
- (void)guestSetCam:(CDVInvokedUrlCommand *)command;
- (void)guestSetMic:(CDVInvokedUrlCommand *)command;
// 1.7.0 : salle mediasoup (connexions natives pilotées par mediasoup-client dans la page)
- (void)ms:(CDVInvokedUrlCommand *)command;
// 1.9.0 : invité iOS natif (caméra, micro, appel et grille natifs : continue en PiP)
- (void)callStart:(CDVInvokedUrlCommand *)command;
- (void)callStop:(CDVInvokedUrlCommand *)command;
- (void)callRoom:(CDVInvokedUrlCommand *)command;
- (void)setGrid:(CDVInvokedUrlCommand *)command;
// 2.4.0 : musique mélangée au micro (guests + viewers l'entendent)
- (void)music:(CDVInvokedUrlCommand *)command;
- (void)setGridBackground:(CDVInvokedUrlCommand *)command;   // 2.8.0 : fond du live derriere la grille

@end
