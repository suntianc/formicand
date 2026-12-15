#import <AppKit/AppKit.h>
#import <QuartzCore/QuartzCore.h>
#include <cmath>
#include <node_api.h>
#include <string>
#include "gravity-paths.h"

@interface FormicandMotionView : NSView
@property(nonatomic, strong) NSMutableDictionary<NSNumber *, CALayer *> *items;
@property(nonatomic, strong)
    NSMutableDictionary<NSNumber *, NSArray *> *appearances;
@end

@implementation FormicandMotionView
- (NSView *)hitTest:(NSPoint)point {
  return nil;
}
- (BOOL)isAccessibilityElement {
  return NO;
}
@end

static NSColor *color(NSNumber *packed) {
  uint32_t rgba = packed.unsignedIntValue;
  return [NSColor colorWithSRGBRed:(rgba >> 24) / 255.0
                             green:((rgba >> 16) & 255) / 255.0
                              blue:((rgba >> 8) & 255) / 255.0
                             alpha:(rgba & 255) / 255.0];
}

static void animate(CALayer *layer, NSString *key, CAAnimation *animation,
                    NSDictionary *item) {
  animation.duration = [item[@"duration"] doubleValue];
  animation.repeatCount = HUGE_VALF;
  animation.beginTime = [layer convertTime:CACurrentMediaTime() fromLayer:nil] -
                        animation.duration * [item[@"phase"] doubleValue];
  [layer addAnimation:animation forKey:key];
}

static void rotate(CALayer *layer, NSDictionary *item) {
  CABasicAnimation *spin =
      [CABasicAnimation animationWithKeyPath:@"transform.rotation.z"];
  spin.fromValue = @0;
  spin.toValue = @(-2 * M_PI);
  spin.timingFunction =
      [CAMediaTimingFunction functionWithName:kCAMediaTimingFunctionLinear];
  animate(layer, @"spin", spin, item);
}

static void pulse(CALayer *layer, NSString *key, NSArray *values,
                  NSDictionary *item, NSString *curve) {
  CAKeyframeAnimation *animation =
      [CAKeyframeAnimation animationWithKeyPath:key];
  animation.values = values;
  CAMediaTimingFunction *ease = [CAMediaTimingFunction functionWithName:curve];
  animation.timingFunctions = @[ ease, ease ];
  animate(layer, key, animation, item);
}

static CAShapeLayer *arc(CGRect bounds, CGFloat radius, CGFloat stroke,
                         CGFloat start, CGFloat end, NSColor *ink,
                         CGFloat scale) {
  CAShapeLayer *layer = [CAShapeLayer layer];
  layer.frame = bounds;
  layer.contentsScale = scale;
  layer.fillColor = nil;
  layer.strokeColor = ink.CGColor;
  layer.lineWidth = stroke;
  CGMutablePathRef path = CGPathCreateMutable();
  CGFloat yRadius =
      radius - (CGRectGetWidth(bounds) - CGRectGetHeight(bounds)) / 2;
  CGAffineTransform ellipse = CGAffineTransformMake(
      radius, 0, 0, yRadius, CGRectGetMidX(bounds), CGRectGetMidY(bounds));
  CGPathAddArc(path, &ellipse, 0, 0, 1, start, end, false);
  layer.path = path;
  CGPathRelease(path);
  return layer;
}

// Share a single 64 x 16 texture. Each sphere follows a projected path in
// the same 14pt coordinate system as the page, with AppKit's y axis flipped.
static void gravityLayers(CALayer *parent, NSDictionary *item, NSImage *atlas) {
  NSString *variant = item[@"variant"];
  const auto &path = [variant isEqual:@"skip"] ? gravity::skip
                     : [variant isEqual:@"chase"] ? gravity::chase
                                                  : gravity::skim;
  CGFloat unit = CGRectGetWidth(parent.bounds) / 14;
  CGImageRef image = [atlas CGImageForProposedRect:nil context:nil hints:nil];
  CFTimeInterval start = CACurrentMediaTime() -
                         [item[@"duration"] doubleValue] * [item[@"phase"] doubleValue];
  for (int index : {1, 0, 2}) {
    CALayer *ball = [CALayer layer];
    ball.bounds = CGRectMake(0, 0, 8 * unit, 8 * unit);
    ball.contents = (__bridge id)image;
    int tile = index == 0 && [item[@"dark"] boolValue] ? 3 : index;
    ball.contentsRect = CGRectMake(tile * .25, 0, .25, 1);
    [parent addSublayer:ball];
    NSMutableArray *positions = [NSMutableArray array];
    NSMutableArray *widths = [NSMutableArray array];
    NSMutableArray *heights = [NSMutableArray array];
    for (const auto &point : path[index]) {
      NSPoint center = NSMakePoint(point.x * unit / 1000, (14 - point.y / 1000.0) * unit);
      [positions addObject:[NSValue valueWithPoint:center]];
      [widths addObject:@(point.width / 8000.0)];
      [heights addObject:@(point.height / 8000.0)];
    }
    NSDictionary *tracks = @{@"position": positions, @"transform.scale.x": widths,
                             @"transform.scale.y": heights};
    for (NSString *key in tracks) {
      CAKeyframeAnimation *motion = [CAKeyframeAnimation animationWithKeyPath:key];
      motion.values = tracks[key];
      motion.duration = [item[@"duration"] doubleValue];
      motion.repeatCount = HUGE_VALF;
      // At 14pt even the fastest pass advances about one point in 1/30s.
      // Let Core Animation align with faster nearby effects or a zoomed page.
      motion.preferredFrameRateRange = CAFrameRateRangeMake(30, 60, unit > 1 ? 60 : 30);
      motion.beginTime = [ball convertTime:start fromLayer:nil];
      [ball addAnimation:motion forKey:key];
    }
  }
}

static CALayer *drawing(NSDictionary *item, CGFloat scale, NSImage *atlas) {
  CGFloat size = [item[@"size"] doubleValue],
          stroke = [item[@"stroke"] doubleValue];
  CALayer *layer = [CALayer layer];
  layer.bounds =
      CGRectMake(0, 0, size, [item[@"height"] ?: item[@"size"] doubleValue]);
  NSString *kind = item[@"kind"];
  NSColor *ink = color(item[@"color"]);
  if ([kind isEqual:@"ring"] || [kind isEqual:@"loader"] ||
      [kind isEqual:@"copied"] || [kind isEqual:@"checked"]) {
    // Chromium transforms the already painted icon, including its antialiased
    // edges.
    layer.shouldRasterize = YES;
    layer.rasterizationScale = scale;
  }
  if ([kind isEqual:@"ring"] || [kind isEqual:@"loader"]) {
    BOOL loader = [kind isEqual:@"loader"];
    CGFloat radius = loader ? size * 9 / 24 : (size - stroke) / 2;
    CGFloat start =
        loader ? M_PI / 2 : ([item[@"top"] boolValue] ? M_PI / 4 : -M_PI / 4);
    CGFloat end = loader ? 2 * M_PI : start + M_PI / 2;
    if (!loader)
      [layer addSublayer:arc(layer.bounds, radius, stroke, end,
                             start + 2 * M_PI, ink, scale)];
    CAShapeLayer *accent = arc(layer.bounds, radius, stroke, start, end,
                               loader ? ink : color(item[@"accent"]), scale);
    if (loader)
      accent.lineCap = kCALineCapRound;
    [layer addSublayer:accent];
    if (loader) {
      // i-loader's detached dot, with AppKit's y axis pointing up.
      CGFloat unit = size / 24;
      CALayer *dot = [CALayer layer];
      dot.frame = CGRectMake(16.35 * unit, 16.35 * unit, 4 * unit, 4 * unit);
      dot.cornerRadius = 2 * unit;
      dot.backgroundColor = ink.CGColor;
      [layer addSublayer:dot];
    }
    rotate(layer, item);
  } else if ([kind isEqual:@"checked"] || [kind isEqual:@"copied"]) {
    // The shared i-check glyph has a 24-unit viewBox and rounded strokes.
    CAShapeLayer *glyph = [CAShapeLayer layer];
    glyph.frame = layer.bounds;
    glyph.contentsScale = scale;
    CGFloat unit = size / 24;
    CGMutablePathRef path = CGPathCreateMutable();
    CGPathMoveToPoint(path, nil, 3.5 * unit, 11.75 * unit);
    CGPathAddLineToPoint(path, nil, 9.25 * unit, 6 * unit);
    CGPathAddLineToPoint(path, nil, 20.5 * unit, 17.75 * unit);
    glyph.path = path;
    CGPathRelease(path);
    glyph.fillColor = nil;
    glyph.strokeColor = ink.CGColor;
    glyph.lineWidth = stroke;
    glyph.lineCap = kCALineCapRound;
    glyph.lineJoin = kCALineJoinRound;
    [layer addSublayer:glyph];
    BOOL copy = [kind isEqual:@"copied"];
    CAKeyframeAnimation *pop =
        [CAKeyframeAnimation animationWithKeyPath:@"transform.scale"];
    pop.keyTimes = @[ @0, @.6, @1 ];
    pop.values = @[ copy ? @.6 : @.5, copy ? @1.12 : @1.15, @1 ];
    CAKeyframeAnimation *fade =
        [CAKeyframeAnimation animationWithKeyPath:@"opacity"];
    fade.keyTimes = pop.keyTimes;
    fade.values = @[ copy ? @.4 : @.3, @1, @1 ];
    CAAnimationGroup *group = [CAAnimationGroup animation];
    group.duration = pop.duration = fade.duration =
        [item[@"duration"] doubleValue];
    group.animations = @[ pop, fade ];
    group.timingFunction =
        [CAMediaTimingFunction functionWithName:kCAMediaTimingFunctionEaseOut];
    group.beginTime = [layer convertTime:CACurrentMediaTime() fromLayer:nil] -
                      group.duration * [item[@"phase"] doubleValue];
    [layer addAnimation:group forKey:@"check"];
  } else if ([kind isEqual:@"gravity"]) {
    gravityLayers(layer, item, atlas);
  } else if ([kind isEqual:@"head"]) {
    layer.backgroundColor = ink.CGColor;
    layer.cornerRadius = size / 2;
    pulse(layer, @"transform.scale", @[ @.82, @1.12, @.82 ], item,
          kCAMediaTimingFunctionEaseInEaseOut);
    pulse(layer, @"opacity", @[ @.55, @1, @.55 ], item,
          kCAMediaTimingFunctionEaseInEaseOut);
  }
  return layer;
}

// A drawing kept while the page played it starts again from the page's phase.
static void retime(CALayer *layer, double phase) {
  NSMutableArray *layers = [NSMutableArray arrayWithObject:layer];
  [layers addObjectsFromArray:layer.sublayers ?: @[]];
  for (CALayer *part in layers)
    for (NSString *key in part.animationKeys ?: @[]) {
      CAAnimation *animation = [[part animationForKey:key] copy];
      animation.beginTime = [part convertTime:CACurrentMediaTime() fromLayer:nil] -
                            animation.duration * phase;
      [part addAnimation:animation forKey:key];
    }
}

static NSString *stringArg(napi_env env, napi_value value, size_t limit) {
  size_t size = 0;
  if (napi_get_value_string_utf8(env, value, nullptr, 0, &size) != napi_ok ||
      size > limit)
    return nil;
  std::string buffer(size + 1, '\0');
  if (napi_get_value_string_utf8(env, value, buffer.data(), buffer.size(),
                                 &size) != napi_ok)
    return nil;
  return [[NSString alloc] initWithBytes:buffer.data()
                                  length:size
                                encoding:NSUTF8StringEncoding];
}

static napi_value update(napi_env env, napi_callback_info info) {
  size_t argc = 4, length = 0;
  napi_value args[4], result;
  void *bytes = nullptr;
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 3 || !NSThread.isMainThread ||
      napi_get_buffer_info(env, args[0], &bytes, &length) != napi_ok ||
      length != sizeof(void *)) {
    napi_throw_type_error(
        env, nullptr, "Expected an Electron content view on the main thread");
    return nullptr;
  }
  NSView *root = (__bridge NSView *)(*(void **)bytes);
  NSData *json =
      [stringArg(env, args[1], 65536) dataUsingEncoding:NSUTF8StringEncoding];
  NSArray *scene = json ? [NSJSONSerialization JSONObjectWithData:json
                                                          options:0
                                                            error:nil]
                        : nil;
  bool retainAtlas = false, missingAtlas = false;
  if (argc == 4)
    napi_get_value_bool(env, args[3], &retainAtlas);
  static NSImage *atlas;
  bool ok = root.window && [scene isKindOfClass:NSArray.class];
  if (ok) {
    for (NSDictionary *item in scene) {
      if (![item[@"kind"] isEqual:@"gravity"]) continue;
      if (!atlas) {
        NSImage *image =
            [[NSImage alloc] initWithContentsOfFile:stringArg(env, args[2], 16384)];
        CGImageRef pixels =
            [image CGImageForProposedRect:nil context:nil hints:nil];
        if (pixels && CGImageGetWidth(pixels) == 64 && CGImageGetHeight(pixels) == 16)
          atlas = image;
      }
      missingAtlas = !atlas;
      retainAtlas = !missingAtlas;
      break;
    }
    if (!retainAtlas)
      atlas = nil;
    FormicandMotionView *view = nil;
    for (NSView *child in root.subviews)
      if ([child isKindOfClass:FormicandMotionView.class]) {
        view = (FormicandMotionView *)child;
        break;
      }
    // Preserve layers during a scroll handoff. At the end of a wait release
    // the sprite layers, even if the scene had already been hidden.
    BOOL resumed = view.hidden && scene.count;
    view.hidden = !scene.count;
    if (!scene.count && !retainAtlas) {
      for (NSNumber *key in view.appearances.allKeys) {
        if (![view.appearances[key].firstObject isEqual:@"gravity"])
          continue;
        [view.items[key] removeFromSuperlayer];
        [view.items removeObjectForKey:key];
        [view.appearances removeObjectForKey:key];
      }
    }
    if (scene.count) {
      if (!view) {
        view = [[FormicandMotionView alloc] initWithFrame:root.bounds];
        view.wantsLayer = YES;
        view.items = [NSMutableDictionary dictionary];
        view.appearances = [NSMutableDictionary dictionary];
        [root addSubview:view positioned:NSWindowAbove relativeTo:nil];
      }
      // Pin the layers to the top edge, as the page lays them out, so a window
      // being resized does not drag them with its bottom edge before the page
      // reports the new positions.
      view.autoresizingMask = NSViewWidthSizable |
                              (root.isFlipped ? NSViewMaxYMargin : NSViewMinYMargin);
      if (!NSEqualRects(view.frame, root.bounds))
        view.frame = root.bounds;
      [CATransaction begin];
      [CATransaction setDisableActions:YES];
      NSMutableSet *stale = [NSMutableSet setWithArray:view.items.allKeys];
      CGFloat scale = root.window.backingScaleFactor;
      for (NSDictionary *item in scene) {
        if (missingAtlas && [item[@"kind"] isEqual:@"gravity"])
          continue;
        NSNumber *key = item[@"id"];
        [stale removeObject:key];
        NSArray *appearance = @[
          item[@"kind"], item[@"size"], item[@"stroke"], item[@"duration"],
          item[@"height"] ?: item[@"size"], item[@"color"], item[@"accent"],
          item[@"top"], @(scale), item[@"variant"] ?: @"", item[@"dark"] ?: @NO
        ];
        CALayer *layer = view.items[key];
        if (![appearance isEqual:view.appearances[key]]) {
          [layer removeFromSuperlayer];
          layer = drawing(item, scale, atlas);
          view.appearances[key] = appearance;
          view.items[key] = layer;
          [view.layer addSublayer:layer];
        } else if (resumed)
          retime(layer, [item[@"phase"] doubleValue]);
        CGFloat radius = [item[@"size"] doubleValue] / 2;
        layer.position =
            CGPointMake([item[@"x"] doubleValue] + radius,
                        NSHeight(view.bounds) - [item[@"y"] doubleValue] -
                            CGRectGetHeight(layer.bounds) / 2);
      }
      for (NSNumber *key in stale) {
        [view.items[key] removeFromSuperlayer];
        [view.items removeObjectForKey:key];
        [view.appearances removeObjectForKey:key];
      }
      [CATransaction commit];
    }
  }
  if (missingAtlas)
    napi_create_string_utf8(env, "gravity", NAPI_AUTO_LENGTH, &result);
  else
    napi_get_boolean(env, ok, &result);
  return result;
}

NAPI_MODULE_INIT() {
  napi_value fn;
  napi_create_function(env, "update", NAPI_AUTO_LENGTH, update, nullptr, &fn);
  napi_set_named_property(env, exports, "update", fn);
  return exports;
}
