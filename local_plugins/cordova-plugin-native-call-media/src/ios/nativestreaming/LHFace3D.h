#import <Foundation/Foundation.h>
#import <CoreVideo/CoreVideo.h>

// Accessoires 3D maison (www/face3d/<nom>.glb) poses sur le visage : meme moteur que LHFace3D.java (Android).
// Suivi MediaPipe Face Landmarker (matrice de pose 3D), rendu Metal dans l'image camera.
// setModel, newProcessed et stop : appeles sur LiveHost.videoQueue uniquement.
@interface LHFace3D : NSObject
// type "step" ou "error", comme le Host Android ; appele sur n'importe quel fil
@property (nonatomic, copy) void (^onMessage)(NSString *type, NSString *message);
- (BOOL)setModel:(NSString *)model error:(NSError **)error;
// Nouvelle image BGRA avec l'accessoire, ou NULL (pas de visage, pas de modele) : garder l'image d'origine
- (CVPixelBufferRef)newProcessed:(CVPixelBufferRef)pixelBuffer CF_RETURNS_RETAINED;
- (void)stop;
@end
