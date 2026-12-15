// Test-only inspection of the actual AppKit hierarchy and its presentation
// tree.
#import <AppKit/AppKit.h>
#import <QuartzCore/QuartzCore.h>
#include <cmath>
#include <node_api.h>

static napi_value inspect(napi_env env, napi_callback_info info) {
  size_t argc = 1, size = 0;
  napi_value handle, result;
  void *bytes = nullptr;
  napi_get_cb_info(env, info, &argc, &handle, nullptr, nullptr);
  if (argc != 1 ||
      napi_get_buffer_info(env, handle, &bytes, &size) != napi_ok ||
      size != sizeof(void *))
    return nullptr;
  NSView *root = (__bridge NSView *)(*(void **)bytes);
  NSMutableArray *layers = [NSMutableArray array];
  for (NSView *view in root.subviews) {
    // A hidden view keeps its layers for the next scene but shows nothing.
    if (![NSStringFromClass(view.class) isEqual:@"FormicandMotionView"] ||
        view.hidden)
      continue;
    for (CALayer *layer in view.layer.sublayers) {
      CALayer *shown = layer.presentationLayer;
      if (!shown)
        continue;
      CATransform3D matrix = shown.transform;
      NSRect pos = [root convertRect:layer.frame fromView:view];
      NSMutableArray *balls = [NSMutableArray array];
      for (CALayer *part in layer.sublayers) {
        CALayer *live = part.presentationLayer;
        if (!live || !part.contents || ![part animationForKey:@"position"])
          continue;
        [balls addObject:@{
          @"tile" : @(part.contentsRect.origin.x * 4),
          @"x" : @(live.position.x),
          @"y" : @(NSHeight(layer.bounds) - live.position.y),
          @"w" : @(live.transform.m11 * NSWidth(part.bounds)),
          @"h" : @(live.transform.m22 * NSHeight(part.bounds)),
          @"period" : @([part animationForKey:@"position"].duration)
        }];
      }
      [layers addObject:@{
        @"x" : @(NSMinX(pos)),
        @"y" :
            @(root.flipped ? NSMinY(pos) : NSHeight(root.bounds) - NSMaxY(pos)),
        @"size" : @(NSWidth(pos)),
        @"angle" : @(atan2(matrix.m12, matrix.m11)),
        @"spin" : @([layer animationForKey:@"spin"] != nil),
        @"balls" : balls
      }];
    }
  }
  NSData *data = [NSJSONSerialization dataWithJSONObject:layers
                                                 options:0
                                                   error:nil];
  napi_create_string_utf8(env, (const char *)data.bytes, data.length, &result);
  return result;
}
NAPI_MODULE_INIT() {
  napi_value fn;
  napi_create_function(env, "inspect", NAPI_AUTO_LENGTH, inspect, nullptr, &fn);
  return fn;
}
