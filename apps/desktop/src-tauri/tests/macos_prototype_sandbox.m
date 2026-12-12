// Real macOS WKWebView CSP isolation & bridge verification for Agentic Design Canvas.
//
// Proves that:
// 1. Main app document carrying production tauri.conf.json CSP (`script-src 'self'`) blocks
//    inline scripts in the host page (XSS protection preserved) and blocks scripts inside
//    CSP-inheriting `blob:` / `srcdoc` iframes.
// 2. Loading the wrapped prototype document through the custom `continue-sandbox://` URI
//    scheme with its standalone offline CSP header allows interactive prototype scripts and
//    the authenticated `continue-canvas` postMessage bridge (`ready`, `inspect-at` ->
//    `inspect-result`, `tokens`, `decision`) inside `<iframe sandbox="allow-scripts">`.
// 3. The sandboxed prototype runs with opaque `null` origin, cannot access parent DOM or
//    `__TAURI_INTERNALS__`, cannot use `localStorage`, and cannot exfiltrate via `fetch()`
//    (external URL, `continue-sandbox://`, or `http://ipc.localhost/`).
#import <AppKit/AppKit.h>
#import <WebKit/WebKit.h>
#import <assert.h>
#import <stdio.h>

@interface SandboxFixtureHandler : NSObject <WKURLSchemeHandler>
@property(nonatomic, copy) NSString *parentCsp;
@property(nonatomic, copy) NSString *sandboxCsp;
@property(nonatomic, copy) NSString *parentScript;
@property(nonatomic, copy) NSString *sandboxDoc;
@property(nonatomic, copy) NSString *docId;
@property(nonatomic, assign) NSInteger sandboxRequests;
@end

@implementation SandboxFixtureHandler
- (void)webView:(WKWebView *)webView startURLSchemeTask:(id<WKURLSchemeTask>)urlSchemeTask {
    NSURL *url = urlSchemeTask.request.URL;
    NSString *scheme = url.scheme ?: @"";
    NSString *path = url.path ?: @"/";

    NSData *body = nil;
    NSInteger status = 200;
    NSMutableDictionary<NSString *, NSString *> *headers = [NSMutableDictionary dictionary];
    headers[@"Cache-Control"] = @"no-store";

    if ([scheme isEqualToString:@"tauri"]) {
        if ([path isEqualToString:@"/app.js"]) {
            body = [self.parentScript dataUsingEncoding:NSUTF8StringEncoding];
            headers[@"Content-Type"] = @"application/javascript; charset=utf-8";
        } else {
            NSString *html = @"<!doctype html><html><head><meta charset='utf-8'></head>"
                             @"<body>"
                             @"<script>window.__inlineXssRan = true;</script>"
                             @"<script src='/app.js'></script>"
                             @"</body></html>";
            body = [html dataUsingEncoding:NSUTF8StringEncoding];
            headers[@"Content-Type"] = @"text/html; charset=utf-8";
            headers[@"Content-Security-Policy"] = self.parentCsp;
        }
    } else if ([scheme isEqualToString:@"continue-sandbox"]) {
        self.sandboxRequests += 1;
        NSString *expectedPath = [@"/" stringByAppendingString:self.docId];
        if ([path isEqualToString:expectedPath]) {
            body = [self.sandboxDoc dataUsingEncoding:NSUTF8StringEncoding];
            headers[@"Content-Type"] = @"text/html; charset=utf-8";
            headers[@"Content-Security-Policy"] = self.sandboxCsp;
            headers[@"X-Content-Type-Options"] = @"nosniff";
            headers[@"Referrer-Policy"] = @"no-referrer";
        } else {
            status = 404;
            body = [@"Not Found" dataUsingEncoding:NSUTF8StringEncoding];
            headers[@"Content-Type"] = @"text/plain; charset=utf-8";
            headers[@"Content-Security-Policy"] = self.sandboxCsp;
        }
    } else {
        status = 404;
        body = [@"Not Found" dataUsingEncoding:NSUTF8StringEncoding];
        headers[@"Content-Type"] = @"text/plain; charset=utf-8";
    }

    headers[@"Content-Length"] = [NSString stringWithFormat:@"%lu", (unsigned long)body.length];
    NSHTTPURLResponse *resp = [[NSHTTPURLResponse alloc] initWithURL:url
                                                          statusCode:status
                                                         HTTPVersion:@"HTTP/1.1"
                                                        headerFields:headers];
    [urlSchemeTask didReceiveResponse:resp];
    [urlSchemeTask didReceiveData:body];
    [urlSchemeTask didFinish];
}

- (void)webView:(WKWebView *)webView stopURLSchemeTask:(id<WKURLSchemeTask>)urlSchemeTask {
    (void)webView;
    (void)urlSchemeTask;
}
@end

static NSString *readUtf8File(const char *path) {
    NSError *err = nil;
    NSString *text = [NSString stringWithContentsOfFile:[NSString stringWithUTF8String:path]
                                               encoding:NSUTF8StringEncoding
                                                  error:&err];
    if (!text || err) {
        fprintf(stderr, "Failed to read fixture file %s: %s\n", path, err.localizedDescription.UTF8String);
        exit(2);
    }
    return text;
}

int main(int argc, const char *argv[]) {
    @autoreleasepool {
        if (argc < 5) {
            fprintf(stderr, "Usage: %s <parent_csp_file> <sandbox_csp_file> <parent_js_file> <sandbox_doc_file>\n", argv[0]);
            return 2;
        }
        [NSApplication sharedApplication];

        SandboxFixtureHandler *handler = [SandboxFixtureHandler new];
        handler.parentCsp = [readUtf8File(argv[1]) stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
        handler.sandboxCsp = [readUtf8File(argv[2]) stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
        handler.parentScript = readUtf8File(argv[3]);
        handler.sandboxDoc = readUtf8File(argv[4]);
        handler.docId = @"11111111-2222-4333-8444-555555555555";

        WKWebViewConfiguration *cfg = [WKWebViewConfiguration new];
        cfg.websiteDataStore = WKWebsiteDataStore.nonPersistentDataStore;
        [cfg setURLSchemeHandler:handler forURLScheme:@"tauri"];
        [cfg setURLSchemeHandler:handler forURLScheme:@"continue-sandbox"];

        NSWindow *win = [[NSWindow alloc] initWithContentRect:NSMakeRect(0, 0, 720, 560)
                                                    styleMask:NSWindowStyleMaskTitled
                                                      backing:NSBackingStoreBuffered
                                                        defer:NO];
        WKWebView *wv = [[WKWebView alloc] initWithFrame:NSMakeRect(0, 0, 720, 560) configuration:cfg];
        [win setContentView:wv];
        [wv loadRequest:[NSURLRequest requestWithURL:[NSURL URLWithString:@"tauri://localhost/index.html"]]];

        __block NSDictionary *report = nil;
        NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:12.0];
        while (!report && [deadline timeIntervalSinceNow] > 0) {
            [[NSRunLoop currentRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.05]];
            __block BOOL done = NO;
            [wv evaluateJavaScript:@"window.__sandboxReport ? JSON.stringify(window.__sandboxReport) : ''"
                 completionHandler:^(id result, NSError *error) {
                     (void)error;
                     if ([result isKindOfClass:[NSString class]] && [(NSString *)result length] > 0) {
                         NSData *data = [(NSString *)result dataUsingEncoding:NSUTF8StringEncoding];
                         id parsed = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
                         if ([parsed isKindOfClass:[NSDictionary class]]) {
                             report = parsed;
                         }
                     }
                     done = YES;
                 }];
            NSDate *evalEnd = [NSDate dateWithTimeIntervalSinceNow:1.0];
            while (!done && [evalEnd timeIntervalSinceNow] > 0) {
                [[NSRunLoop currentRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.01]];
            }
        }

        if (!report) {
            fprintf(stderr, "Timed out waiting for WKWebView sandbox report (requests=%ld)\n", (long)handler.sandboxRequests);
            return 1;
        }

        NSData *pretty = [NSJSONSerialization dataWithJSONObject:report options:0 error:nil];
        printf("%.*s\n", (int)pretty.length, (const char *)pretty.bytes);
        fflush(stdout);

        assert(handler.sandboxRequests >= 1);
        assert(![report[@"parentInlineXssRan"] boolValue]);
        assert([report[@"blobBlockedByParentCsp"] boolValue]);
        assert([report[@"readyReceived"] boolValue]);
        assert([report[@"readyTitle"] isEqualToString:@"WKWebView Sandbox Test"]);
        assert([report[@"readyAccent"] isEqualToString:@"#d97757"]);
        assert([report[@"clickInteractiveWorked"] boolValue]);
        assert([report[@"inspectMatchedTarget"] boolValue]);
        assert([report[@"tokenOverrideApplied"] boolValue]);
        assert([report[@"decisionReceived"] isEqualToString:@"Switch to card density B"]);
        assert([report[@"originIsNull"] boolValue]);
        assert([report[@"parentAccessBlocked"] boolValue]);
        assert([report[@"tauriAccessBlocked"] boolValue]);
        assert([report[@"localStorageBlocked"] boolValue]);
        assert([report[@"externalFetchBlocked"] boolValue]);
        assert([report[@"sandboxFetchBlocked"] boolValue]);
        assert([report[@"ipcFetchBlocked"] boolValue]);
        return 0;
    }
}
