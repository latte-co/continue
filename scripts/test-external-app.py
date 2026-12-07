#!/usr/bin/env python3
"""Verify macOS external-application URL resolution boundaries without launching apps."""
from pathlib import Path
import subprocess
import tempfile

root = Path(__file__).resolve().parent.parent
with tempfile.TemporaryDirectory(prefix='latte-external-app-') as directory:
    binary = str(Path(directory) / 'test-external-app')
    subprocess.run(['xcrun', 'clang', '-fobjc-arc', '-Wall', '-Wextra', '-Werror',
                    '-Wno-unused-parameter', '-framework', 'WebKit', '-framework', 'AppKit',
                    str(root / 'apps/desktop/src-tauri/tests/macos_external_app.m'), '-o', binary], check=True)
    subprocess.run([binary], check=True, timeout=30)
