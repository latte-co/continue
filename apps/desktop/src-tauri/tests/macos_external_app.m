// Native external-application URL parsing, LaunchServices resolution, target-app binding,
// self-exclusion, >8 KiB nonce-bridge limits, and WKWebView 302 redirect behavior without
// opening windows or launching applications.
#import "../src/macos_browser.m"
#import <assert.h>

void latteBrowserSiteInfo(WKWebView *view, NSString *directory, BOOL includeIcon) {}
void latteBrowserSiteData(WKWebView *view, NSString *directory, NSString *query) {}

@interface ExternalAppTestMessage : NSObject
@property(nonatomic, copy) id body;
@property(nonatomic, strong) WKWebView *webView;
@end
@implementation ExternalAppTestMessage
@end

@interface RedirectNavigationProbe : NSObject <WKNavigationDelegate>
@property(nonatomic, strong) NSMutableArray<NSString *> *observedURLs;
@property(nonatomic) BOOL cancelledExternalRedirect;
@end
@implementation RedirectNavigationProbe
- (instancetype)init {
    if ((self = [super init])) {
        _observedURLs = [NSMutableArray new];
    }
    return self;
}
- (void)webView:(WKWebView *)webView
    decidePolicyForNavigationAction:(WKNavigationAction *)navigationAction
                    decisionHandler:(void (^)(WKNavigationActionPolicy))decisionHandler {
    (void)webView;
    NSURL *url = navigationAction.request.URL;
    [self.observedURLs addObject:url.absoluteString ?: @""];
    if ([url.scheme isEqualToString:@"http"] || [url.scheme isEqualToString:@"https"]) {
        decisionHandler(WKNavigationActionPolicyAllow);
    } else {
        self.cancelledExternalRedirect = YES;
        decisionHandler(WKNavigationActionPolicyCancel);
    }
}
@end

static NSDictionary *runBridge(LatteBrowserTools *tools, id view, NSString *operation, NSString *query) {
    NSString *nonce = NSUUID.UUID.UUIDString.lowercaseString;
    NSString *directory = [toolsRoot() stringByAppendingPathComponent:nonce];
    [NSFileManager.defaultManager createDirectoryAtPath:directory withIntermediateDirectories:YES attributes:nil error:nil];
    NSString *viewId = [NSString stringWithFormat:@"%llu", (unsigned long long)(uintptr_t)(__bridge void *)view];
    NSDictionary *packet = @{
        @"view": viewId,
        @"operation": operation,
        @"query": query,
        @"backwards": @NO,
    };
    NSData *packetBytes = [NSJSONSerialization dataWithJSONObject:packet options:0 error:nil];
    NSString *requestPath = [directory stringByAppendingPathComponent:@"request.json"];
    NSString *resultPath = [directory stringByAppendingPathComponent:@"result.json"];
    assert([packetBytes writeToFile:requestPath atomically:YES]);

    ExternalAppTestMessage *msg = [ExternalAppTestMessage new];
    msg.body = nonce;
    msg.webView = (WKWebView *)view;
    [tools userContentController:[WKUserContentController new] didReceiveScriptMessage:(WKScriptMessage *)msg];

    assert(![NSFileManager.defaultManager fileExistsAtPath:requestPath]);
    assert([NSFileManager.defaultManager fileExistsAtPath:resultPath]);
    NSDictionary *reply = [NSJSONSerialization JSONObjectWithData:[NSData dataWithContentsOfFile:resultPath] options:0 error:nil];

    // Replaying the consumed nonce must do nothing.
    [NSFileManager.defaultManager removeItemAtPath:resultPath error:nil];
    [tools userContentController:[WKUserContentController new] didReceiveScriptMessage:(WKScriptMessage *)msg];
    assert(![NSFileManager.defaultManager fileExistsAtPath:resultPath]);

    [NSFileManager.defaultManager removeItemAtPath:directory error:nil];
    return reply;
}

int main(int argc, const char *argv[]) {
    @autoreleasepool {
        [NSApplication sharedApplication];
        assert(parseExternalAppURL(nil) == nil);
        assert(parseExternalAppURL(@"") == nil);
        assert(parseExternalAppURL(@"/Applications/Calculator.app") == nil);
        NSMutableString *oversized = [@"lark://applink.feishu.cn/open?" mutableCopy];
        while (oversized.length <= 8192) [oversized appendString:@"aaaaaaaa"];
        assert(parseExternalAppURL(oversized) == nil);

        NSURL *lark = parseExternalAppURL(@"lark://applink.feishu.cn/client/op/open?ticket=123");
        assert(lark != nil && [lark.scheme isEqualToString:@"lark"]);
        if (macOSAtLeast(14)) {
            NSURL *brackets = parseExternalAppURL(@"lark://client/open?extra=[1,2]&mode=a|b");
            assert(brackets != nil && [brackets.scheme isEqualToString:@"lark"]);
        }

        NSURL *unregistered = parseExternalAppURL(@"latte-unregistered-9cff5fa3://probe/path");
        assert(externalApplicationURL(unregistered, nil, nil) == nil);

        LatteBrowserTools *tools = sharedBrowserTools();
        NSObject *fakeView = [NSObject new];

        NSURL *httpsProbe = [NSURL URLWithString:@"https://example.com"];
        NSURL *browserApp = externalApplicationURL(httpsProbe, nil, nil);
        if (browserApp) {
            assert(externalApplicationURL(httpsProbe, browserApp, nil) == nil);
            NSString *browserPath = canonicalApplicationPath(browserApp);
            NSString *browserBundleId = applicationBundleIdentifier(browserApp);
            assert(browserPath.length > 0);
            if (browserBundleId.length) {
                assert(externalApplicationURL(httpsProbe, nil, browserBundleId) == nil);
            }
            NSString *resolvedName = externalApplicationName(browserApp, @"https");
            assert(resolvedName.length > 0 && ![resolvedName.lowercaseString hasSuffix:@".app"]);

            assert(verifyExternalApplicationTarget(browserApp, browserPath, browserBundleId, nil, nil));
            assert(!verifyExternalApplicationTarget(browserApp, @"/Applications/DifferentApp.app", browserBundleId, nil, nil));
            assert(!verifyExternalApplicationTarget(browserApp, browserPath, @"com.different.bundle", nil, nil));
            assert(!verifyExternalApplicationTarget(browserApp, @"", browserBundleId, nil, nil));
            assert(!verifyExternalApplicationTarget(browserApp, browserPath, browserBundleId, browserApp, nil));
            if (browserBundleId.length) {
                assert(!verifyExternalApplicationTarget(browserApp, browserPath, browserBundleId, nil, browserBundleId));
            }

            // resolve-app returns exact appPath and bundleId, and open-app rejects any mismatched handler before launching.
            NSDictionary *resolved = runBridge(tools, fakeView, @"resolve-app", @"https://example.com");
            assert([resolved[@"installed"] isEqual:@YES]);
            assert([resolved[@"appPath"] isEqualToString:browserPath]);
            assert([resolved[@"bundleId"] isEqualToString:browserBundleId]);

            NSData *mismatchedPathPayload = [NSJSONSerialization dataWithJSONObject:@{
                @"url": @"https://example.com",
                @"appPath": @"/Applications/TamperedHandler.app",
                @"bundleId": browserBundleId,
            } options:0 error:nil];
            NSDictionary *rejectedPath = runBridge(
                tools,
                fakeView,
                @"open-app",
                [[NSString alloc] initWithData:mismatchedPathPayload encoding:NSUTF8StringEncoding]
            );
            assert([rejectedPath[@"error"] isKindOfClass:NSString.class]);

            NSData *mismatchedBundlePayload = [NSJSONSerialization dataWithJSONObject:@{
                @"url": @"https://example.com",
                @"appPath": browserPath,
                @"bundleId": @"com.tampered.bundle",
            } options:0 error:nil];
            NSDictionary *rejectedBundle = runBridge(
                tools,
                fakeView,
                @"open-app",
                [[NSString alloc] initWithData:mismatchedBundlePayload encoding:NSUTF8StringEncoding]
            );
            assert([rejectedBundle[@"error"] isKindOfClass:NSString.class]);
        }

        NSURL *versionedBundle = [NSURL fileURLWithPath:@"/tmp/Demo Client 2.0.app"];
        assert([externalApplicationName(versionedBundle, @"demo") isEqualToString:@"Demo Client 2.0"]);

        // Persistent workbench WebViews must reject browser-data mutations while supporting external-app resolution.
        WKWebViewConfiguration *persistentConfig = [WKWebViewConfiguration new];
        persistentConfig.websiteDataStore = WKWebsiteDataStore.defaultDataStore;
        WKWebView *persistentView = [[WKWebView alloc] initWithFrame:NSMakeRect(0, 0, 16, 16) configuration:persistentConfig];
        assert(persistentView.configuration.websiteDataStore.persistent);
        NSDictionary *rejectedClear = runBridge(tools, persistentView, @"clear", @"");
        assert([rejectedClear[@"error"] isEqualToString:@"浏览器操作无效"]);

        // Verify LatteBrowserTools strictly crosses the legacy 8192-byte request.json limit (up to 32768 bytes).
        NSMutableString *longQuery = [@"latte-unregistered-9cff5fa3://sso/callback?payload=" mutableCopy];
        while (longQuery.length + 16 <= 8160) [longQuery appendString:@"0123456789abcdef"];
        assert(longQuery.length >= 8140 && longQuery.length <= 8192);
        NSString *viewId = [NSString stringWithFormat:@"%llu", (unsigned long long)(uintptr_t)(__bridge void *)persistentView];
        NSData *largePacketBytes = [NSJSONSerialization dataWithJSONObject:@{
            @"view": viewId,
            @"operation": @"resolve-app",
            @"query": longQuery,
            @"backwards": @NO,
        } options:0 error:nil];
        assert(largePacketBytes.length > 8192 && largePacketBytes.length <= 32768);
        NSDictionary *largeReply = runBridge(tools, persistentView, @"resolve-app", longQuery);
        assert([largeReply[@"installed"] isEqual:@NO]);

        // Exercise a real WKWebView against a localhost HTTP 302 -> custom-scheme redirect.
        if (argc > 1) {
            NSString *redirectOrigin = [NSString stringWithUTF8String:argv[1]];
            NSURL *redirectURL = [NSURL URLWithString:[redirectOrigin stringByAppendingString:@"/sso-redirect"]];
            WKWebViewConfiguration *browserConfig = [WKWebViewConfiguration new];
            browserConfig.websiteDataStore = WKWebsiteDataStore.nonPersistentDataStore;
            WKWebView *browserView = [[WKWebView alloc] initWithFrame:NSMakeRect(0, 0, 64, 64) configuration:browserConfig];
            RedirectNavigationProbe *probe = [RedirectNavigationProbe new];
            browserView.navigationDelegate = probe;
            [browserView loadRequest:[NSURLRequest requestWithURL:redirectURL]];
            NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:10.0];
            while (!probe.cancelledExternalRedirect && deadline.timeIntervalSinceNow > 0) {
                [NSRunLoop.currentRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.02]];
            }
            assert(probe.cancelledExternalRedirect);
            assert(probe.observedURLs.count == 2);
            assert([probe.observedURLs[0] hasPrefix:redirectOrigin]);
            assert([probe.observedURLs[1] hasPrefix:@"latte-unregistered-9cff5fa3://sso"]);
        }

        printf("PASS: external app URL parsing, app-target binding, >8KiB bridge bounds, persistent-store isolation and WKWebView 302 redirect\n");
    }
    return 0;
}
