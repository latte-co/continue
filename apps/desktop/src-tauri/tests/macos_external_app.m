// Native external-application URL parsing, LaunchServices resolution, self-exclusion,
// and nonce-bound bridge limits without opening windows or launching applications.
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

int main(void) {
    @autoreleasepool {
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

        NSURL *httpsProbe = [NSURL URLWithString:@"https://example.com"];
        NSURL *browserApp = externalApplicationURL(httpsProbe, nil, nil);
        if (browserApp) {
            assert(externalApplicationURL(httpsProbe, browserApp, nil) == nil);
            NSString *browserBundleId = [NSBundle bundleWithURL:browserApp].bundleIdentifier;
            if (browserBundleId.length) {
                assert(externalApplicationURL(httpsProbe, nil, browserBundleId) == nil);
            }
            NSString *resolvedName = externalApplicationName(browserApp, @"https");
            assert(resolvedName.length > 0 && ![resolvedName.lowercaseString hasSuffix:@".app"]);
        }

        NSURL *versionedBundle = [NSURL fileURLWithPath:@"/tmp/Demo Client 2.0.app"];
        assert([externalApplicationName(versionedBundle, @"demo") isEqualToString:@"Demo Client 2.0"]);

        // Verify LatteBrowserTools accepts >8 KiB request packets (up to 32 KiB) and consumes nonces once.
        NSString *nonce = NSUUID.UUID.UUIDString.lowercaseString;
        NSString *root = toolsRoot();
        NSString *directory = [root stringByAppendingPathComponent:nonce];
        [NSFileManager.defaultManager createDirectoryAtPath:directory withIntermediateDirectories:YES attributes:nil error:nil];

        NSObject *fakeView = [NSObject new];
        NSString *viewId = [NSString stringWithFormat:@"%llu", (unsigned long long)(uintptr_t)(__bridge void *)fakeView];
        NSMutableString *longQuery = [@"latte-unregistered-9cff5fa3://sso/callback?payload=" mutableCopy];
        while (longQuery.length < 7800) [longQuery appendString:@"0123456789abcdef"];
        NSDictionary *packet = @{
            @"view": viewId,
            @"operation": @"resolve-app",
            @"query": longQuery,
            @"backwards": @NO,
        };
        NSData *packetBytes = [NSJSONSerialization dataWithJSONObject:packet options:0 error:nil];
        assert(packetBytes.length > 7800 && packetBytes.length <= 32768);
        NSString *requestPath = [directory stringByAppendingPathComponent:@"request.json"];
        NSString *resultPath = [directory stringByAppendingPathComponent:@"result.json"];
        assert([packetBytes writeToFile:requestPath atomically:YES]);

        LatteBrowserTools *tools = [LatteBrowserTools new];
        ExternalAppTestMessage *msg = [ExternalAppTestMessage new];
        msg.body = nonce;
        msg.webView = (WKWebView *)fakeView;
        [tools userContentController:[WKUserContentController new] didReceiveScriptMessage:(WKScriptMessage *)msg];

        assert(![NSFileManager.defaultManager fileExistsAtPath:requestPath]);
        assert([NSFileManager.defaultManager fileExistsAtPath:resultPath]);
        NSDictionary *reply = [NSJSONSerialization JSONObjectWithData:[NSData dataWithContentsOfFile:resultPath] options:0 error:nil];
        assert([reply[@"installed"] isEqual:@NO]);

        // Replaying the consumed nonce must do nothing.
        [NSFileManager.defaultManager removeItemAtPath:resultPath error:nil];
        [tools userContentController:[WKUserContentController new] didReceiveScriptMessage:(WKScriptMessage *)msg];
        assert(![NSFileManager.defaultManager fileExistsAtPath:resultPath]);

        [NSFileManager.defaultManager removeItemAtPath:directory error:nil];
        printf("PASS: external app URL parsing, self-exclusion, display name formatting and single-use >8KiB bridge bounds\n");
    }
    return 0;
}
