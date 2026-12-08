#!/usr/bin/env python3
"""Sirve Bodegas por HTTPS (SSL/TLS) para probar la PWA en un contexto seguro.

Uso:
    python3 serve.py                  # https://localhost:8443
    python3 serve.py --http           # http://localhost:8080
    python3 serve.py --host 0.0.0.0   # accesible desde la red local

La primera vez genera un certificado autofirmado en .certs/. El navegador
mostrará una advertencia que hay que aceptar una sola vez.
"""
import argparse
import http.server
import ssl
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
CERT_DIR = ROOT / ".certs"
DEFAULT_CERT = CERT_DIR / "localhost.crt"
DEFAULT_KEY = CERT_DIR / "localhost.key"


def ensure_cert(cert: Path, key: Path) -> None:
    if cert.exists() and key.exists():
        return
    CERT_DIR.mkdir(exist_ok=True)
    print("Generando certificado autofirmado en %s ..." % CERT_DIR, flush=True)
    result = subprocess.run(
        [
            "openssl", "req", "-x509", "-newkey", "rsa:2048", "-sha256",
            "-days", "825", "-nodes",
            "-keyout", str(key), "-out", str(cert),
            "-subj", "/CN=localhost",
            "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1,IP:::1",
        ],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
    )
    if result.returncode != 0:
        sys.exit("No se pudo generar el certificado:\n" + result.stderr.decode(errors="replace"))
    key.chmod(0o600)


class Handler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(ROOT), **kwargs)

    def do_GET(self):
        if self.path.startswith("/.certs"):
            self.send_error(404)
            return
        super().do_GET()

    def do_HEAD(self):
        if self.path.startswith("/.certs"):
            self.send_error(404)
            return
        super().do_HEAD()

    def end_headers(self):
        # En desarrollo conviene no cachear: evita pelear con el service worker.
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        super().end_headers()

    def log_message(self, fmt, *args):
        sys.stderr.write("%s - %s\n" % (self.address_string(), fmt % args))


def main() -> None:
    parser = argparse.ArgumentParser(description="Servidor local de Bodegas")
    parser.add_argument("--port", type=int, default=8443)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--http", action="store_true", help="desactivar SSL/TLS")
    parser.add_argument("--cert", type=Path, default=DEFAULT_CERT)
    parser.add_argument("--key", type=Path, default=DEFAULT_KEY)
    args = parser.parse_args()

    try:
        httpd = http.server.ThreadingHTTPServer((args.host, args.port), Handler)
    except OSError as exc:
        sys.exit("No se pudo abrir %s:%s (%s)" % (args.host, args.port, exc))

    scheme = "http"
    if not args.http:
        ensure_cert(args.cert, args.key)
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.minimum_version = ssl.TLSVersion.TLSv1_2
        context.load_cert_chain(str(args.cert), str(args.key))
        httpd.socket = context.wrap_socket(httpd.socket, server_side=True)
        scheme = "https"

    host = "localhost" if args.host in ("127.0.0.1", "::1", "0.0.0.0", "::") else args.host
    print("Bodegas en %s://%s:%s" % (scheme, host, args.port), flush=True)
    if args.host in ("0.0.0.0", "::"):
        print("Accesible desde la red local en la IP de este equipo.", flush=True)
    if scheme == "https" and args.cert == DEFAULT_CERT:
        print("Certificado autofirmado: acepta la advertencia del navegador una vez.", flush=True)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\nServidor detenido.", flush=True)
    finally:
        httpd.server_close()


if __name__ == "__main__":
    main()
