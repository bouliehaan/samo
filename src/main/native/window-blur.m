// Blurs what is behind a window and adds nothing to it. Apple's own materials also lay a
// grey film over the desktop, which turns a dark window grey. macOS has no public call for
// this; terminals use the same private one. If it ever goes away, blur() returns false and
// the window keeps the material it was made with.
//
// Built into resources/bin/darwin/<arch>/window-blur.node, on a Mac with Node's headers:
//   clang -bundle -undefined dynamic_lookup -fobjc-arc -O2 -mmacosx-version-min=12.0 \
//     -arch arm64 -I <node>/include/node -framework AppKit window-blur.m -o window-blur.node

#import <AppKit/AppKit.h>
#import <dlfcn.h>
#define NAPI_VERSION 8
#include <node_api.h>

typedef int (*Connection)(void);
typedef int (*SetRadius)(int connection, int window, int radius);

static bool blurBehind(NSWindow *window, int radius) {
    Connection connection = (Connection)dlsym(RTLD_DEFAULT, "CGSDefaultConnectionForThread");
    SetRadius setRadius = (SetRadius)dlsym(RTLD_DEFAULT, "CGSSetWindowBackgroundBlurRadius");
    if (!connection || !setRadius || !window || window.windowNumber <= 0) return false;
    if (setRadius(connection(), (int)window.windowNumber, radius) != 0) return false;

    window.opaque = NO;
    window.backgroundColor = NSColor.clearColor;
    for (NSView *view in window.contentView.subviews) {
        if ([view isKindOfClass:NSVisualEffectView.class]) view.hidden = YES;
    }
    return true;
}

// blur(nativeWindowHandle: Buffer, radius: number): boolean
static napi_value Blur(napi_env env, napi_callback_info info) {
    size_t argc = 2, length = 0;
    napi_value argv[2], result;
    void *handle = NULL;
    int32_t radius = 0;
    bool done = false;

    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) == napi_ok && argc == 2 &&
        napi_get_buffer_info(env, argv[0], &handle, &length) == napi_ok &&
        length == sizeof(void *) && napi_get_value_int32(env, argv[1], &radius) == napi_ok &&
        NSThread.isMainThread) {
        NSView *view = (__bridge NSView *)*(void **)handle;
        done = blurBehind(view.window, radius);
    }

    napi_get_boolean(env, done, &result);
    return result;
}

NAPI_MODULE_INIT() {
    napi_value blur;
    napi_create_function(env, "blur", NAPI_AUTO_LENGTH, Blur, NULL, &blur);
    napi_set_named_property(env, exports, "blur", blur);
    return exports;
}
