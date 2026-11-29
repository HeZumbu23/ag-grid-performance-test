#!/usr/bin/env python3
"""Lokaler Entwicklungsserver, der das Appgarden-Routing nachbildet.

  /ag-grid-perf/            -> frontend/
  /ag-grid-perf/cgi-bin/x   -> backend/cgi-bin/x (als CGI ausgefuehrt)

Aufruf:  python3 tools/devserver.py [port]   (Daten in ./.data)
"""
import os
import subprocess
import sys
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit

APP = "ag-grid-perf"
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FRONTEND = os.path.join(ROOT, "frontend")
CGI_DIR = os.path.join(ROOT, "backend", "cgi-bin")
DATA = os.path.join(ROOT, ".data")


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=FRONTEND, **kw)

    def translate_path(self, path):
        p = urlsplit(path).path
        if p.startswith(f"/{APP}/"):
            p = p[len(APP) + 1:]
        return super().translate_path(p)

    def _cgi(self):
        u = urlsplit(self.path)
        script = os.path.join(CGI_DIR, os.path.basename(u.path))
        if not os.path.isfile(script):
            self.send_error(404)
            return
        n = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(n) if n else b""
        env = dict(os.environ, REQUEST_METHOD=self.command, QUERY_STRING=u.query,
                   CONTENT_LENGTH=str(len(body)), CONTENT_TYPE=self.headers.get("Content-Type", ""),
                   APP_DATA_DIR=DATA)
        p = subprocess.run([sys.executable, script], input=body, env=env, capture_output=True)
        sys.stderr.write(p.stderr.decode(errors="replace"))
        head, _, payload = p.stdout.partition(b"\r\n\r\n")
        status = 200
        headers = []
        for line in head.decode().split("\r\n"):
            k, _, v = line.partition(":")
            if k.lower() == "status":
                status = int(v.strip().split()[0])
            elif k:
                headers.append((k, v.strip()))
        self.send_response(status)
        for k, v in headers:
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(payload)

    def do_GET(self):
        if f"/{APP}/cgi-bin/" in self.path:
            return self._cgi()
        if self.path in ("/", f"/{APP}"):
            self.send_response(302)
            self.send_header("Location", f"/{APP}/")
            self.end_headers()
            return
        return super().do_GET()

    def do_POST(self):
        if f"/{APP}/cgi-bin/" in self.path:
            return self._cgi()
        self.send_error(405)

    def log_message(self, fmt, *args):
        pass


if __name__ == "__main__":
    os.makedirs(DATA, exist_ok=True)
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8000
    print(f"http://localhost:{port}/{APP}/")
    ThreadingHTTPServer(("", port), Handler).serve_forever()
