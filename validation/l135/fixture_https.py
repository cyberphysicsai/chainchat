"""Serve only qualification-owned GitHub-shaped fixture responses on loopback."""
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import shutil
import ssl
import subprocess
from threading import Lock, Thread
from contextlib import contextmanager

HOSTS = {"api.github.com", "github.com"}
RELEASES = "/cyberphysicsai/chainchat/releases"
LATEST = "/repos" + RELEASES + "/latest"
PROXY_LIFECYCLE = ("metadata-tunnel", "asset-tunnel", "tunnel-policy", "request-policy",
                   "tls-handshake", "response-transfer", "proxy-protocol")


def read_tunneled_get(stream, host):
    words = stream.readline(2048).strip().split()
    headers = []
    for _ in range(32):
        line = stream.readline(2048)
        if line == b"\r\n":
            break
        if not line.endswith(b"\r\n"):
            return None
        headers.append(line.lower())
    else:
        return None
    allowed_hosts = [b"host: " + host.encode("ascii") + suffix for suffix in (b"\r\n", b":443\r\n")]
    hosts = [header for header in headers if header.startswith(b"host:")]
    if (len(words) != 3 or words[0] != b"GET" or words[2] != b"HTTP/1.1" or len(hosts) != 1
            or hosts[0] not in allowed_hosts or any(header.startswith(
                (b"authorization:", b"cookie:", b"proxy-authorization:", b"transfer-encoding:"))
                for header in headers)
            or any(header.startswith(b"content-length:") and header != b"content-length: 0\r\n"
                   for header in headers)):
        return None
    return words[1].decode("ascii", "replace")


def new_certificate(scratch, env):
    openssl = Path("C:/Program Files/Git/usr/bin/openssl.exe")
    assert openssl.is_file()
    ca = scratch / "fixture-ca.pem"
    ca_key = scratch / "fixture-ca.key"
    key = scratch / "fixture-tls.key"
    cert = scratch / "fixture-tls.pem"
    csr = scratch / "fixture.csr"
    ca_config = scratch / "fixture-ca.cnf"
    ca_config.write_text(
        "[req]\nprompt=no\ndistinguished_name=dn\nx509_extensions=fixture_ca\n"
        "[dn]\nCN=ChainChat qualification fixture CA\n"
        "[fixture_ca]\nbasicConstraints=critical,CA:TRUE,pathlen:0\n"
        "keyUsage=critical,keyCertSign,cRLSign\n"
        "subjectKeyIdentifier=hash\nauthorityKeyIdentifier=keyid:always\n",
        encoding="ascii",
    )
    leaf_config = scratch / "fixture-leaf.cnf"
    leaf_config.write_text(
        "[req]\nprompt=no\ndistinguished_name=dn\n"
        "[dn]\nCN=github.com\n"
        "[fixture_server]\nbasicConstraints=critical,CA:FALSE\n"
        "keyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n"
        "subjectKeyIdentifier=hash\nauthorityKeyIdentifier=keyid:always,issuer\n"
        "subjectAltName=DNS:api.github.com,DNS:github.com\n",
        encoding="ascii",
    )

    def command(*args):
        subprocess.run([str(openssl), *map(str, args)], cwd=scratch, env=env,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True, timeout=30)

    command("req", "-x509", "-nodes", "-newkey", "rsa:2048", "-sha256", "-days", "1",
            "-config", ca_config, "-keyout", ca_key, "-out", ca)
    command("req", "-nodes", "-newkey", "rsa:2048", "-config", leaf_config,
            "-keyout", key, "-out", csr)
    command("x509", "-req", "-in", csr, "-CA", ca, "-CAkey", ca_key,
            "-set_serial", "1", "-days", "1", "-sha256", "-extfile", leaf_config,
            "-extensions", "fixture_server", "-out", cert)
    for host in sorted(HOSTS):
        command("verify", "-x509_strict", "-purpose", "sslserver", "-verify_hostname", host, "-CAfile", ca, cert)
    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    tls.minimum_version = ssl.TLSVersion.TLSv1_2
    tls.load_cert_chain(cert, key)
    return ca, tls


@contextmanager
def release_fixture(scratch, env, assets, version, setup):
    ca, tls = new_certificate(scratch, env)
    paths = {setup: assets / setup, setup + ".sha256": assets / (setup + ".sha256"),
             "installers-manifest.json": assets / "installers-manifest.json"}
    tag = "v" + version
    prefix = RELEASES + "/download/" + tag + "/"
    records = []
    for name, file in paths.items():
        assert file.is_file() and not file.is_symlink() and file.resolve(strict=True) == file
        with file.open("rb") as stream:
            digest = hashlib.file_digest(stream, "sha256").hexdigest()
        records.append({"name": name, "state": "uploaded", "digest": "sha256:" + digest,
                        "size": file.stat().st_size, "browser_download_url": "https://github.com" + prefix + name})
    metadata = json.dumps({"tag_name": tag, "draft": False, "prerelease": False,
                           "html_url": "https://github.com" + RELEASES + "/tag/" + tag,
                           "assets": records}).encode("ascii")
    counts = {"metadata": 0, "denied": 0, **dict.fromkeys(PROXY_LIFECYCLE, 0), **dict.fromkeys(paths, 0)}
    lock = Lock()

    def increment(category, *, denied=False):
        with lock:
            counts[category] += 1
            if denied:
                counts["denied"] += 1

    class Proxy(BaseHTTPRequestHandler):
        def log_message(self, *_):
            return

        def do_GET(self):
            increment("request-policy", denied=True)
            self.send_error(403)

        def do_CONNECT(self):
            self.close_connection = True
            host, _, port = self.path.partition(":")
            if host not in HOSTS or port != "443" or "Proxy-Authorization" in self.headers:
                increment("tunnel-policy", denied=True)
                self.send_error(403)
                return
            increment("metadata-tunnel" if host == "api.github.com" else "asset-tunnel")
            self.send_response_only(200)
            self.end_headers()
            self.wfile.flush()
            self.connection.settimeout(15)
            try:
                connection = tls.wrap_socket(self.connection, server_side=True)
            except OSError:
                increment("tls-handshake", denied=True)
                return
            with connection:
                try:
                    self.send_tunneled_fixture(connection, host)
                except OSError:
                    increment("response-transfer", denied=True)

        def send_tunneled_fixture(self, connection, host):
            with connection.makefile("rb") as stream:
                resource = read_tunneled_get(stream, host) or ""
            if host == "api.github.com" and resource == LATEST:
                connection.sendall(f"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {len(metadata)}\r\nConnection: close\r\n\r\n".encode("ascii") + metadata)
                increment("metadata")
                return
            name = resource.removeprefix(prefix) if host == "github.com" and resource.startswith(prefix) else ""
            file = paths.get(name)
            if file is None:
                increment("request-policy", denied=True)
                connection.sendall(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                return
            connection.sendall(f"HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: {file.stat().st_size}\r\nConnection: close\r\n\r\n".encode("ascii"))
            with file.open("rb") as source, connection.makefile("wb") as destination:
                shutil.copyfileobj(source, destination, length=128 * 1024)
            increment(name)

    class LocalServer(ThreadingHTTPServer):
        def handle_error(self, request, address):
            increment("proxy-protocol", denied=True)

    with LocalServer(("127.0.0.1", 0), Proxy) as proxy:
        worker = Thread(target=proxy.serve_forever, daemon=True)
        worker.start()
        proxy_url = "http://127.0.0.1:" + str(proxy.server_port)
        isolated = {**env, "HTTPS_PROXY": proxy_url, "HTTP_PROXY": proxy_url,
                    "SSL_CERT_FILE": str(ca), "NO_PROXY": "127.0.0.1,::1,localhost", "NODE_USE_ENV_PROXY": "1"}
        try:
            yield isolated, counts
        finally:
            proxy.shutdown()
            worker.join(timeout=5)
            assert not worker.is_alive()
