#!/usr/bin/env python3
"""Verify production desktop CSP + continue-sandbox:// isolation in real macOS WKWebView."""
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile

root = Path(__file__).resolve().parent.parent
tauri_conf = json.loads((root / 'apps/desktop/src-tauri/tauri.conf.json').read_text(encoding='utf-8'))
parent_csp = tauri_conf['app']['security']['csp']

# Assert production desktop CSP stays strict (no unsafe-inline scripts) while allowing continue-sandbox: frames.
assert "script-src 'self'" in parent_csp, f'Expected strict script-src in tauri.conf.json: {parent_csp}'
assert 'unsafe-inline' not in parent_csp.split('script-src')[1].split(';')[0], (
    f'Main WebView script-src must not permit unsafe-inline: {parent_csp}'
)
assert 'continue-sandbox:' in parent_csp, f'Expected continue-sandbox: in frame-src: {parent_csp}'

# Extract the exact SANDBOX_RESPONSE_CSP constant from Rust so the test tracks production headers.
rust_src = (root / 'apps/desktop/src-tauri/src/prototype_sandbox.rs').read_text(encoding='utf-8')
match = re.search(r'pub const SANDBOX_RESPONSE_CSP:\s*&str\s*=\s*"([^"]+)"', rust_src)
assert match, 'Could not locate SANDBOX_RESPONSE_CSP in prototype_sandbox.rs'
sandbox_csp = match.group(1)

# Build the real wrapped prototype HTML via the actual frontend buildSandboxedPrototypeDocument() helper.
nonce = 'wkwebview-test-nonce-1234'
builder_script = r"""
import { buildSandboxedPrototypeDocument } from './apps/desktop/src/prototypeSandbox.ts';
const html = `<!doctype html><html><head><title>WKWebView Sandbox Test</title><style>
:root { --accent: #d97757; }
body { margin: 0; padding: 16px; }
#target-btn { width: 140px; height: 40px; background: var(--accent); color: #fff; border: 0; }
</style></head><body>
<button id="target-btn" data-design-id="cta-primary">Click me</button>
<script>
const btn = document.getElementById('target-btn');
let clicks = 0;
btn.addEventListener('click', () => {
  clicks += 1;
  btn.textContent = 'Clicked ' + clicks;
});
btn.click();
async function probeFetch(url) {
  try {
    await fetch(url);
    return false;
  } catch {
    return true;
  }
}
(async () => {
  let parentBlocked = false;
  try {
    void window.parent.document.body;
  } catch {
    parentBlocked = true;
  }
  let localStorageBlocked = false;
  try {
    window.localStorage.setItem('k', 'v');
  } catch {
    localStorageBlocked = true;
  }
  const probe = {
    originIsNull: window.origin === 'null',
    parentAccessBlocked: parentBlocked,
    tauriAccessBlocked: typeof window.__TAURI_INTERNALS__ === 'undefined',
    localStorageBlocked,
    clickInteractiveWorked: btn.textContent === 'Clicked 1',
    externalFetchBlocked: await probeFetch('https://example.com/'),
    sandboxFetchBlocked: await probeFetch('continue-sandbox://localhost/11111111-2222-4333-8444-555555555555'),
    ipcFetchBlocked: await probeFetch('http://ipc.localhost/test'),
  };
  window.parent.postMessage({ type: 'security-probe', probe }, '*');
  window.continuePreview.sendDecision('Switch to card density B');
})();
</script>
</body></html>`;
const doc = buildSandboxedPrototypeDocument({
  html,
  nonce: process.env.SANDBOX_NONCE,
  theme: { theme: 'dark', vars: { '--color-canvas': '#141414' } },
  mode: 'workspace',
});
process.stdout.write(doc);
"""

parent_js = r"""
(() => {
  const CH = 'continue-canvas';
  const VER = 1;
  const NONCE = 'wkwebview-test-nonce-1234';
  const state = {
    parentInlineXssRan: Boolean(window.__inlineXssRan),
    blobBlockedByParentCsp: true,
    readyReceived: false,
    readyTitle: '',
    readyAccent: '',
    inspectMatchedTarget: false,
    tokenOverrideApplied: false,
    decisionReceived: '',
    probe: null,
  };

  // First confirm that a CSP-inheriting blob: iframe cannot execute inline scripts under production CSP.
  const blobUrl = URL.createObjectURL(new Blob([
    '<!doctype html><script>window.parent.postMessage({type:"blob-ran"},"*");</script>'
  ], { type: 'text/html' }));
  const blobFrame = document.createElement('iframe');
  blobFrame.setAttribute('sandbox', 'allow-scripts');
  blobFrame.src = blobUrl;
  blobFrame.style.width = '100px';
  blobFrame.style.height = '40px';
  document.body.appendChild(blobFrame);

  // Mount the real wrapped prototype through continue-sandbox://.
  const frame = document.createElement('iframe');
  frame.setAttribute('sandbox', 'allow-scripts');
  frame.setAttribute('referrerpolicy', 'no-referrer');
  frame.style.width = '400px';
  frame.style.height = '300px';
  frame.src = 'continue-sandbox://localhost/11111111-2222-4333-8444-555555555555';
  document.body.appendChild(frame);

  let inspectStage = 0;
  function maybeFinalize() {
    if (
      state.readyReceived &&
      state.inspectMatchedTarget &&
      state.tokenOverrideApplied &&
      state.decisionReceived &&
      state.probe
    ) {
      window.__sandboxReport = {
        parentInlineXssRan: state.parentInlineXssRan,
        blobBlockedByParentCsp: state.blobBlockedByParentCsp,
        readyReceived: state.readyReceived,
        readyTitle: state.readyTitle,
        readyAccent: state.readyAccent,
        inspectMatchedTarget: state.inspectMatchedTarget,
        tokenOverrideApplied: state.tokenOverrideApplied,
        decisionReceived: state.decisionReceived,
        ...state.probe,
      };
    }
  }

  window.addEventListener('message', (event) => {
    const data = event.data;
    if (!data || typeof data !== 'object') return;
    if (data.type === 'blob-ran') {
      state.blobBlockedByParentCsp = false;
      return;
    }
    if (data.type === 'security-probe' && event.source === frame.contentWindow) {
      state.probe = data.probe;
      maybeFinalize();
      return;
    }
    if (
      event.source !== frame.contentWindow ||
      data.channel !== CH ||
      data.version !== VER ||
      data.nonce !== NONCE
    ) {
      return;
    }
    if (data.type === 'ready') {
      state.readyReceived = true;
      state.readyTitle = data.title || '';
      state.readyAccent = (data.tokens && data.tokens['--accent']) || '';
      inspectStage = 1;
      frame.contentWindow.postMessage({
        channel: CH,
        version: VER,
        nonce: NONCE,
        type: 'inspect-at',
        requestId: 1,
        x: 40,
        y: 30,
      }, '*');
    } else if (data.type === 'decision') {
      state.decisionReceived = data.text || '';
      maybeFinalize();
    } else if (data.type === 'inspect-result') {
      if (inspectStage === 1 && data.requestId === 1) {
        const el = data.element;
        if (el && el.designId === 'cta-primary' && el.selector === '[data-design-id="cta-primary"]') {
          state.inspectMatchedTarget = true;
          inspectStage = 2;
          frame.contentWindow.postMessage({
            channel: CH,
            version: VER,
            nonce: NONCE,
            type: 'tokens',
            tokens: { '--accent': '#22cc88' },
          }, '*');
          setTimeout(() => {
            frame.contentWindow.postMessage({
              channel: CH,
              version: VER,
              nonce: NONCE,
              type: 'inspect-at',
              requestId: 2,
              x: 40,
              y: 30,
            }, '*');
          }, 50);
        }
      } else if (inspectStage === 2 && data.requestId === 2) {
        const bg = (data.element && data.element.styles && data.element.styles.backgroundColor) || '';
        if (bg === 'rgb(34, 204, 136)') {
          state.tokenOverrideApplied = true;
          maybeFinalize();
        }
      }
    }
  });
})();
"""

with tempfile.TemporaryDirectory(prefix='latte-prototype-sandbox-') as directory:
    tmp = Path(directory)
    sandbox_doc = subprocess.check_output(
        ['node', '--experimental-strip-types', '--input-type=module', '-e', builder_script],
        cwd=str(root),
        env={**os.environ, 'SANDBOX_NONCE': nonce},
        text=True,
    )
    parent_csp_file = tmp / 'parent_csp.txt'
    sandbox_csp_file = tmp / 'sandbox_csp.txt'
    parent_js_file = tmp / 'parent.js'
    sandbox_doc_file = tmp / 'sandbox.html'
    parent_csp_file.write_text(parent_csp, encoding='utf-8')
    sandbox_csp_file.write_text(sandbox_csp, encoding='utf-8')
    parent_js_file.write_text(parent_js, encoding='utf-8')
    sandbox_doc_file.write_text(sandbox_doc, encoding='utf-8')

    binary = str(tmp / 'test-prototype-sandbox')
    subprocess.run(
        [
            'xcrun', 'clang', '-fobjc-arc', '-Wall', '-Wextra', '-Werror',
            '-Wno-unused-parameter', '-framework', 'WebKit', '-framework', 'AppKit',
            str(root / 'apps/desktop/src-tauri/tests/macos_prototype_sandbox.m'),
            '-o', binary,
        ],
        check=True,
    )
    subprocess.run(
        [
            binary,
            str(parent_csp_file),
            str(sandbox_csp_file),
            str(parent_js_file),
            str(sandbox_doc_file),
        ],
        check=True,
        timeout=30,
    )
