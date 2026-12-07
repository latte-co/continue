// WKWebView-only tools. The bridge accepts single-use request nonces, never
// paths or commands from web pages. Request files are created by the main UI's
// Rust commands in a private, per-process directory and bound to one WebView.
#import <AppKit/AppKit.h>
#import <WebKit/WebKit.h>
#import <objc/runtime.h>
#import <unistd.h>
extern void latteBrowserSiteInfo(WKWebView *view, NSString *directory, BOOL includeIcon);
extern void latteBrowserSiteData(WKWebView *view, NSString *directory, NSString *query);

@interface LatteBrowserTools : NSObject <WKScriptMessageHandler>
@end

static NSString *toolsRoot(void) {
    return [NSTemporaryDirectory() stringByAppendingPathComponent:
        [NSString stringWithFormat:@"latte-work-browser-tools-%d", getpid()]];
}
// Use Foundation's version query instead of Clang's availability runtime,
// which Rust's release linker does not implicitly link for Objective-C objects.
static BOOL macOSAtLeast(NSInteger major) {
    NSOperatingSystemVersion version = {major, 0, 0};
    return [NSProcessInfo.processInfo isOperatingSystemAtLeastVersion:version];
}
static NSString *browserApplicationName(void) {
    // WKWebView's default macOS UA omits Version/Safari and freezes the
    // AppleWebKit token. Use the installed system Safari's compatibility
    // version rather than inventing a Chromium version or changing page APIs.
    NSURL *url = [NSWorkspace.sharedWorkspace URLForApplicationWithBundleIdentifier:@"com.apple.Safari"];
    NSString *version = url ? [[NSBundle bundleWithURL:url] objectForInfoDictionaryKey:@"CFBundleShortVersionString"] : nil;
    if (![version isKindOfClass:NSString.class] || version.length > 32 ||
        ![version rangeOfString:@"^[0-9]+(\\.[0-9]+){0,3}$" options:NSRegularExpressionSearch].length) {
        return nil;
    }
    return [NSString stringWithFormat:@"Version/%@ Safari/605.1.15", version];
}
static void finishTool(NSString *directory, NSDictionary *result) {
    NSData *data = [NSJSONSerialization dataWithJSONObject:result options:0 error:nil];
    [data writeToFile:[directory stringByAppendingPathComponent:@"result.json"] atomically:YES];
}
static char toolsInstalledKey;

static WKWebsiteDataStore *browserDataStore(void) {
    static WKWebsiteDataStore *store;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wunguarded-availability-new"
        if (macOSAtLeast(14)) store = [WKWebsiteDataStore dataStoreForIdentifier:
            [[NSUUID alloc] initWithUUIDString:@"9CFF5FA3-9459-4D90-94DB-EE907D324FB8"]];
#pragma clang diagnostic pop
        else store = WKWebsiteDataStore.nonPersistentDataStore;
    });
    return store;
}
static LatteBrowserTools *sharedBrowserTools(void) {
    static LatteBrowserTools *tools;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ tools = [LatteBrowserTools new]; });
    return tools;
}
static NSURL *parseExternalAppURL(NSString *raw) {
    if (![raw isKindOfClass:NSString.class] || !raw.length || raw.length > 8192) return nil;
    NSURL *url = [NSURL URLWithString:raw];
    if (!url && macOSAtLeast(14)) {
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wunguarded-availability-new"
        url = [NSURL URLWithString:raw encodingInvalidCharacters:YES];
#pragma clang diagnostic pop
    }
    return url.scheme.length ? url : nil;
}
static NSString *canonicalApplicationPath(NSURL *appURL) {
    if (!appURL) return nil;
    return appURL.filePathURL.standardizedURL.path ?: appURL.standardizedURL.path;
}
static NSString *applicationBundleIdentifier(NSURL *appURL) {
    if (!appURL) return @"";
    return [NSBundle bundleWithURL:appURL].bundleIdentifier ?: @"";
}
static NSURL *externalApplicationURL(NSURL *target, NSURL *selfBundleURL, NSString *selfBundleId) {
    if (!target) return nil;
    NSURL *appURL = [NSWorkspace.sharedWorkspace URLForApplicationToOpenURL:target];
    if (!appURL) return nil;
    NSString *appPath = canonicalApplicationPath(appURL);
    NSString *selfPath = canonicalApplicationPath(selfBundleURL);
    if (!appPath.length || (selfPath.length && [appPath isEqualToString:selfPath])) {
        return nil;
    }
    NSString *bundleId = applicationBundleIdentifier(appURL);
    if (bundleId.length && selfBundleId.length && [bundleId isEqualToString:selfBundleId]) {
        return nil;
    }
    return appURL;
}
static BOOL verifyExternalApplicationTarget(
    NSURL *resolvedAppURL,
    NSString *expectedPath,
    NSString *expectedBundleId,
    NSURL *selfBundleURL,
    NSString *selfBundleId
) {
    if (!resolvedAppURL ||
        ![expectedPath isKindOfClass:NSString.class] || !expectedPath.length ||
        ![expectedBundleId isKindOfClass:NSString.class]) {
        return NO;
    }
    NSString *selfPath = canonicalApplicationPath(selfBundleURL);
    if (selfPath.length && [expectedPath isEqualToString:selfPath]) return NO;
    if (selfBundleId.length && expectedBundleId.length && [expectedBundleId isEqualToString:selfBundleId]) return NO;
    NSString *resolvedPath = canonicalApplicationPath(resolvedAppURL);
    NSString *resolvedBundleId = applicationBundleIdentifier(resolvedAppURL);
    return resolvedPath.length &&
        [resolvedPath isEqualToString:expectedPath] &&
        [resolvedBundleId isEqualToString:expectedBundleId];
}
static NSString *externalApplicationName(NSURL *appURL, NSString *fallback) {
    NSString *display = appURL.path.length ? [NSFileManager.defaultManager displayNameAtPath:appURL.path] : nil;
    if ([display.lowercaseString hasSuffix:@".app"]) {
        display = [display substringToIndex:display.length - 4];
    }
    NSBundle *bundle = appURL ? [NSBundle bundleWithURL:appURL] : nil;
    NSString *name = display.length ? display
        : ([bundle.localizedInfoDictionary objectForKey:@"CFBundleDisplayName"]
        ?: [bundle objectForInfoDictionaryKey:@"CFBundleDisplayName"]
        ?: [bundle.localizedInfoDictionary objectForKey:@"CFBundleName"]
        ?: [bundle objectForInfoDictionaryKey:@"CFBundleName"]
        ?: [appURL.lastPathComponent stringByDeletingPathExtension]);
    if (![name isKindOfClass:NSString.class] || !name.length) name = fallback ?: @"";
    return name.length > 128 ? [name substringToIndex:128] : name;
}
@implementation LatteBrowserTools
- (void)userContentController:(WKUserContentController *)controller didReceiveScriptMessage:(WKScriptMessage *)message {
    (void)controller;
    if (![message.body isKindOfClass:NSString.class]) return;
    NSUUID *nonce = [[NSUUID alloc] initWithUUIDString:message.body];
    if (!nonce) return;
    NSString *directory = [toolsRoot() stringByAppendingPathComponent:nonce.UUIDString.lowercaseString];
    NSString *file = [directory stringByAppendingPathComponent:@"request.json"];
    NSDictionary *attrs = [NSFileManager.defaultManager attributesOfItemAtPath:file error:nil];
    if (!attrs || [attrs[NSFileSize] unsignedLongLongValue] > 32768) return;
    NSData *data = [NSData dataWithContentsOfFile:file];
    NSDictionary *request = data ? [NSJSONSerialization JSONObjectWithData:data options:0 error:nil] : nil;
    if (![request isKindOfClass:NSDictionary.class] ||
        ![request[@"view"] isEqualToString:[NSString stringWithFormat:@"%llu", (unsigned long long)(uintptr_t)(__bridge void *)message.webView]]) return;
    // Consume before any asynchronous operation. A web page cannot replay it.
    [NSFileManager.defaultManager removeItemAtPath:file error:nil];
    WKWebView *view = message.webView;
    NSString *operation = request[@"operation"];
    BOOL isExternalAppOp = [operation isEqualToString:@"resolve-app"] || [operation isEqualToString:@"open-app"];
    if (!isExternalAppOp && view.configuration.websiteDataStore != browserDataStore()) {
        finishTool(directory, @{@"error": @"浏览器操作无效"}); return;
    }
    if ([operation isEqualToString:@"site-data"]) {
        latteBrowserSiteData(view, directory, request[@"query"]);
    } else if ([operation isEqualToString:@"site-info"]) {
        latteBrowserSiteInfo(view, directory, [request[@"query"] isEqual:@"icon"]);
    } else if ([operation isEqualToString:@"find"]) {
        NSString *query = request[@"query"];
        if (![query isKindOfClass:NSString.class] || query.length > 512) {
            finishTool(directory, @{@"error": @"查找内容过长"}); return;
        }
        if (macOSAtLeast(11)) {
            // Clang cannot infer availability from the Foundation query above.
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wunguarded-availability-new"
            WKFindConfiguration *config = [WKFindConfiguration new];
            config.backwards = [request[@"backwards"] boolValue];
            config.wraps = YES;
            config.caseSensitive = NO;
            [view findString:query withConfiguration:config completionHandler:^(WKFindResult *result) {
                finishTool(directory, @{@"found": @(result.matchFound)});
            }];
#pragma clang diagnostic pop
        } else finishTool(directory, @{@"error": @"页面查找需要 macOS 11 或更新版本"});
    } else if ([operation isEqualToString:@"clear"]) {
        [view.configuration.websiteDataStore removeDataOfTypes:WKWebsiteDataStore.allWebsiteDataTypes
            modifiedSince:[NSDate dateWithTimeIntervalSince1970:0] completionHandler:^{
                finishTool(directory, @{@"ok": @YES});
            }];
    } else if ([operation isEqualToString:@"capture"] || [operation isEqualToString:@"preview"]) {
        BOOL preview = [operation isEqualToString:@"preview"];
        if (view.bounds.size.width <= 0 || view.bounds.size.height <= 0 ||
            view.bounds.size.width > 4096 || view.bounds.size.height > 4096) {
            finishTool(directory, @{@"error": @"截图区域过大或不可见"}); return;
        }
        WKSnapshotConfiguration *config = [WKSnapshotConfiguration new];
        config.rect = view.bounds;
        config.snapshotWidth = @(preview ? MIN(view.bounds.size.width,
            2048 * MIN(1, view.bounds.size.width / view.bounds.size.height)) : view.bounds.size.width);
        [view takeSnapshotWithConfiguration:config completionHandler:^(NSImage *image, NSError *error) {
            if (error || !image) { finishTool(directory, @{@"error": @"网页截图失败"}); return; }
            CGImageRef cg = [image CGImageForProposedRect:NULL context:nil hints:nil];
            NSBitmapImageRep *bitmap = cg ? [[NSBitmapImageRep alloc] initWithCGImage:cg] : nil;
            NSData *imageData = [bitmap representationUsingType:preview ? NSBitmapImageFileTypeJPEG : NSBitmapImageFileTypePNG
                properties:preview ? @{NSImageCompressionFactor:@0.9} : @{}];
            if (!imageData || imageData.length > (preview ? 8 : 64) * 1024 * 1024 ||
                ![imageData writeToFile:[directory stringByAppendingPathComponent:preview ? @"preview.jpg" : @"capture.png"] atomically:YES]) {
                finishTool(directory, @{@"error": @"无法保存网页截图"}); return;
            }
            finishTool(directory, @{@"ok": @YES});
        }];
    } else if ([operation isEqualToString:@"resolve-app"]) {
        NSURL *target = parseExternalAppURL(request[@"query"]);
        if (!target) {
            finishTool(directory, @{@"error": @"外部应用链接无效"}); return;
        }
        NSURL *appURL = externalApplicationURL(target, NSBundle.mainBundle.bundleURL, NSBundle.mainBundle.bundleIdentifier);
        NSString *appPath = canonicalApplicationPath(appURL);
        if (!appURL || !appPath.length) {
            finishTool(directory, @{@"installed": @NO}); return;
        }
        NSString *name = externalApplicationName(appURL, target.scheme);
        NSString *bundleId = applicationBundleIdentifier(appURL);
        finishTool(directory, @{
            @"installed": @YES,
            @"appName": name,
            @"appPath": appPath,
            @"bundleId": bundleId,
        });
    } else if ([operation isEqualToString:@"open-app"]) {
        NSString *rawQuery = request[@"query"];
        NSDictionary *payload = [rawQuery isKindOfClass:NSString.class]
            ? [NSJSONSerialization JSONObjectWithData:[rawQuery dataUsingEncoding:NSUTF8StringEncoding] options:0 error:nil]
            : nil;
        if (![payload isKindOfClass:NSDictionary.class]) {
            finishTool(directory, @{@"error": @"外部应用确认参数无效"}); return;
        }
        NSURL *target = parseExternalAppURL(payload[@"url"]);
        if (!target) {
            finishTool(directory, @{@"error": @"外部应用链接无效"}); return;
        }
        NSURL *appURL = externalApplicationURL(target, NSBundle.mainBundle.bundleURL, NSBundle.mainBundle.bundleIdentifier);
        if (!appURL) {
            finishTool(directory, @{@"error": @"未安装可打开此链接的外部应用"}); return;
        }
        if (!verifyExternalApplicationTarget(
                appURL,
                payload[@"appPath"],
                payload[@"bundleId"],
                NSBundle.mainBundle.bundleURL,
                NSBundle.mainBundle.bundleIdentifier)) {
            finishTool(directory, @{@"error": @"外部应用处理程序已变化，请在页面中重新操作"}); return;
        }
        NSString *name = externalApplicationName(appURL, target.scheme);
        NSWorkspaceOpenConfiguration *openConfig = [NSWorkspaceOpenConfiguration configuration];
        openConfig.allowsRunningApplicationSubstitution = NO;
        [NSWorkspace.sharedWorkspace openURLs:@[target]
                         withApplicationAtURL:appURL
                                configuration:openConfig
                            completionHandler:^(NSRunningApplication *app, NSError *error) {
            dispatch_async(dispatch_get_main_queue(), ^{
                if (error || !app) {
                    finishTool(directory, @{@"error": @"无法打开外部应用"});
                } else {
                    finishTool(directory, @{@"opened": @YES, @"appName": name});
                }
            });
        }];
    } else finishTool(directory, @{@"error": @"浏览器操作无效"});
}
@end

@interface WKWebView (LatteBrowserConfiguration)
- (instancetype)latte_initWithFrame:(NSRect)frame configuration:(WKWebViewConfiguration *)configuration;
@end
@implementation WKWebView (LatteBrowserConfiguration)
+ (void)load {
    method_exchangeImplementations(class_getInstanceMethod(self, @selector(initWithFrame:configuration:)),
        class_getInstanceMethod(self, @selector(latte_initWithFrame:configuration:)));
}
- (instancetype)latte_initWithFrame:(NSRect)frame configuration:(WKWebViewConfiguration *)configuration {
    // Only browser surfaces request incognito during construction. Keep the
    // workbench's default persistent data store completely separate.
    if (!configuration.websiteDataStore.persistent) {
        configuration.websiteDataStore = browserDataStore();
        NSString *applicationName = browserApplicationName();
        if (applicationName) configuration.applicationNameForUserAgent = applicationName;
    }
    if (configuration.userContentController &&
        !objc_getAssociatedObject(configuration.userContentController, &toolsInstalledKey)) {
        objc_setAssociatedObject(configuration.userContentController, &toolsInstalledKey, @YES, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
        [configuration.userContentController addScriptMessageHandler:sharedBrowserTools() name:@"latteBrowserTools"];
    }
    return [self latte_initWithFrame:frame configuration:configuration];
}
@end
