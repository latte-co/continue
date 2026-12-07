#!/usr/bin/env python3
"""Verify macOS external-application URL resolution, app binding, >8 KiB bounds and 302 redirects."""
import http.server
from pathlib import Path
import subprocess
import tempfile
import threading

root = Path(__file__).resolve().parent.parent


class RedirectHandler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_GET(self):
        if self.path == '/sso-redirect':
            self.send_response(302)
            self.send_header('Location', 'latte-unregistered-9cff5fa3://sso?ticket=redirect302')
            self.end_headers()
            return
        self.send_response(404)
        self.end_headers()


server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), RedirectHandler)
threading.Thread(target=server.serve_forever, daemon=True).start()
try:
    with tempfile.TemporaryDirectory(prefix='latte-external-app-') as directory:
        binary = str(Path(directory) / 'test-external-app')
        subprocess.run(['xcrun', 'clang', '-fobjc-arc', '-Wall', '-Wextra', '-Werror',
                        '-Wno-unused-parameter', '-framework', 'WebKit', '-framework', 'AppKit',
                        str(root / 'apps/desktop/src-tauri/tests/macos_external_app.m'), '-o', binary], check=True)
        subprocess.run([binary, f'http://127.0.0.1:{server.server_port}'], check=True, timeout=30)
finally:
    server.shutdown()
    server.server_close()
