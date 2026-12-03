"""Download or attest the public Windows 2.0.2 Setup and its runtime cache."""

import argparse
import hashlib
import json
from mmap import ACCESS_READ, mmap
import os
from pathlib import Path
import struct
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener
from zipfile import ZipFile


SOURCE = "5e770ac7461276369d7e21d907409c60f3382202"
VERSION = "2.0.2"
RUNTIME_VERSION = "2026.11.13"
FORK = "d9a64da1b77585b257c3ba514320ebdc3ca77d2003de4b8f062d73dd5fcd0897"
PAYLOAD = "df7dc4a1abf25b8856cdf673c68c60e3238e1b5a48411faf523627ae4edea6e9"
MANIFEST = "f3b05f504af7a1a97cdc2eb8221c57458ee74279067a46d0afc18adad09e46e7"
PINS = "e48bf8f359f7ed91f6d0f0eca2cb9060b2faaff850ce5407ce117c3aa6b8349e"
RELEASE_BASE = "https://github.com/cyberphysicsai/chainchat/releases/download/v2.0.2/"
SETUP_NAME = "CypherTempre-ChainChat-Setup-2.0.2-windows-x64.exe"
SETUP_HASH = "a3122391d0b146821168edde3d5838ee38d06cbafe1cc6f8bc576cc7655bd0e7"
INSTALLER_MANIFEST_HASH = "7841f86833bc9c2bcc566c13ed70ebb0eb7f12ae7362d624138ebed582ead95c"

# Each URL, size and digest is pinned independently of retrieval and Setup.
INSTALLER_INPUTS = {
    SETUP_NAME: (RELEASE_BASE + SETUP_NAME, 148486656, SETUP_HASH),
    "installers-manifest.json": (RELEASE_BASE + "installers-manifest.json", 1506, INSTALLER_MANIFEST_HASH),
}
CACHE_INPUTS = {
    "node-v26.13.1-win-x64.zip": (
        "https://nodejs.org/dist/v26.13.1/node-v26.13.1-win-x64.zip",
        41166246, "e2edda75bfb089654705cf65a13b58933bfd5f57148e8ebda916f58a2474f1f7",
    ),
    "python-3.15.2-embed-amd64.zip": (
        "https://www.python.org/ftp/python/3.15.2/python-3.15.2-embed-amd64.zip",
        13740486, "d012f3aa29cf07436dae8aea1fec0fd195c2612a0b059b1f915ae0afb9ad1f62",
    ),
    "npm-12.2.2-07fecbf753e2c3bc10ebeb3e9ed8738f6a0cc1292998b79e2e9f1dd2a5525e0c.tgz": (
        "https://registry.npmjs.org/npm/-/npm-12.2.2.tgz",
        3069597, "07fecbf753e2c3bc10ebeb3e9ed8738f6a0cc1292998b79e2e9f1dd2a5525e0c",
    ),
    "ip-address-10.7.6-d593a65a5ffa85e704ffd4b2c7220d2c5c3ff879264416f694b2a15d124be7ca.tgz": (
        "https://registry.npmjs.org/ip-address/-/ip-address-10.7.6.tgz",
        85558, "d593a65a5ffa85e704ffd4b2c7220d2c5c3ff879264416f694b2a15d124be7ca",
    ),
}
ALLOWED_REDIRECTS = {"github.com", "release-assets.githubusercontent.com", "objects.githubusercontent.com"}


def require(condition, message):
    if not condition:
        raise ValueError(message)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def file_digest(path):
    with path.open("rb") as reader:
        return hashlib.file_digest(reader, "sha256").hexdigest()


def ensure_https(url, hosts):
    parsed = urlsplit(url)
    require(parsed.scheme == "https" and parsed.hostname in hosts and parsed.port in (None, 443)
            and parsed.username is None and parsed.password is None and not parsed.fragment,
            "Unexpected download origin.")


def fetch_one(destination, record):
    url, size, expected = record
    initial_host = urlsplit(url).hostname
    allowed_hosts = ALLOWED_REDIRECTS if initial_host == "github.com" else {initial_host}
    ensure_https(url, allowed_hosts)

    class PinnedRedirects(HTTPRedirectHandler):
        max_redirections = 3

        def redirect_request(self, req, fp, code, msg, headers, newurl):
            ensure_https(newurl, allowed_hosts)
            return super().redirect_request(req, fp, code, msg, headers, newurl)

    opener = build_opener(ProxyHandler({}), PinnedRedirects())
    written = 0
    checksum = hashlib.sha256()
    with opener.open(Request(url, headers={"User-Agent": "ChainChat release qualification"}), timeout=90) as body:
        ensure_https(body.geturl(), allowed_hosts)
        with destination.open("xb") as output:
            while data := body.read(1024 * 1024):
                written += len(data)
                require(written <= size, "Download exceeds pinned byte count.")
                checksum.update(data)
                output.write(data)
    require(written == size and checksum.hexdigest() == expected, "Downloaded bytes failed the pinned digest.")


def verify_directory(directory, expected):
    directory = directory.resolve(strict=True)
    for name, (_, size, checksum) in expected.items():
        file = directory / name
        require(file.resolve(strict=True) == file and file.is_file() and not file.is_symlink(),
                "Expected a physical pinned input.")
        require(file.stat().st_size == size and file_digest(file) == checksum,
                "Cached input bytes failed the pinned digest.")


def verify_inputs(assets, cache):
    verify_directory(assets, INSTALLER_INPUTS)
    verify_directory(cache, CACHE_INPUTS)
    official = json.loads((assets / "installers-manifest.json").read_bytes())
    require(official["source"] == SOURCE and official["version"] == VERSION and
            official["openclaw"] == RUNTIME_VERSION and SETUP_NAME in official["installers"] and
            official["payloadSha256"] == PAYLOAD, "Published installer metadata changed.")
    setup = assets / SETUP_NAME
    with setup.open("rb") as reader, mmap(reader.fileno(), 0, access=ACCESS_READ) as binary:
        start = binary.find(b"PK\x03\x04")
        require(start == 2092, "The pinned Windows resource offset changed.")
        size = struct.unpack_from("<I", binary, start - 4)[0]
        require(size == 148477626 and start + size <= len(binary), "Windows payload bounds changed.")
        with memoryview(binary)[start:start + size] as resource:
            require(digest(resource) == PAYLOAD, "Windows Setup resource failed its digest.")
    with ZipFile(setup) as bundle:
        require(len(bundle.namelist()) == len(set(bundle.namelist())), "Duplicate Setup member.")
        manifest = bundle.read("release-manifest.json")
        require(digest(manifest) == MANIFEST, "Installed manifest bytes are unexpected.")
        installed = json.loads(manifest)
        require(installed["source"] == SOURCE and installed["version"] == VERSION and
                installed["openclaw"] == RUNTIME_VERSION and installed["forkRuntime"] == official["forkRuntime"] and
                installed["files"]["openclaw-fork.tgz"] == FORK,
                "Installed fork metadata differs from published metadata.")
        with bundle.open("openclaw-fork.tgz") as fork:
            require(hashlib.file_digest(fork, "sha256").hexdigest() == FORK, "Embedded fork digest differs.")
        pin_bytes = bundle.read("runtime-pins.json")
        require(digest(pin_bytes) == PINS, "Native runtime pin digest differs.")
        pins = json.loads(pin_bytes)
        for role in ("node", "python"):
            pin = pins["win32-x64"][role]
            url, _, checksum = CACHE_INPUTS[Path(urlsplit(pin["url"]).path).name]
            require((url, checksum) == (pin["url"], pin["sha256"]), "Cache differs from published runtime pin.")
        npm_pins = json.loads(bundle.read("bootstrap/npm-lock.json"))
        for pin in (npm_pins["bootstrapNpm"], *npm_pins["bundledDependencyOverlays"]):
            key = f'{pin["name"]}-{pin["version"]}-{pin["sha256"]}.tgz'
            url, _, checksum = CACHE_INPUTS[key]
            require((url, checksum) == (pin["source"], pin["sha256"]), "Cache differs from published bootstrap lock.")
    print(json.dumps({"verifiedPublishedSetup": True, "source": SOURCE, "setupSha256": SETUP_HASH,
                      "releaseManifestSha256": MANIFEST, "payloadSha256": PAYLOAD,
                      "verifiedRuntimeCacheFiles": len(CACHE_INPUTS)}))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("command", choices=("fetch", "verify"))
    parser.add_argument("assets", type=Path)
    parser.add_argument("cache", type=Path)
    args = parser.parse_args()
    if args.command == "fetch":
        require(os.name == "nt" and os.environ.get("GITHUB_ACTIONS") == "true" and
                os.environ.get("RUNNER_ENVIRONMENT") == "github-hosted" and
                os.environ.get("RUNNER_OS") == "Windows", "Only an isolated Windows hosted runner may fetch.")
        temp = Path(os.environ["RUNNER_TEMP"]).resolve(strict=True)
        parent = args.assets.parent.resolve(strict=True)
        require(parent.parent == temp and args.assets == parent / "assets" and args.cache == parent / "cache" and
                parent.name.startswith("cc-l30-hosted-"), "Download destinations are outside the owned runner root.")
        for path, records in ((args.assets, INSTALLER_INPUTS), (args.cache, CACHE_INPUTS)):
            path.mkdir()
            for name, record in records.items():
                fetch_one(path / name, record)
    verify_inputs(args.assets, args.cache)


if __name__ == "__main__":
    try:
        main()
    except (KeyError, OSError, ValueError) as error:
        raise SystemExit(f"Pinned Setup preparation failed ({type(error).__name__}).") from None
