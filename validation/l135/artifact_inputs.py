"""Download fixed qualification artifacts, or warm the separate Windows test cache."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import subprocess
import tempfile
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener
from zipfile import ZipFile

from prepare import (CURRENT, PYTHON_ARCHIVE_NAME, PYTHON_ARCHIVE_SHA256, PYTHON_ARCHIVE_URL, SETUP,
                     SETUP_TEMPLATE, canonical_assets)

REPOSITORY = "cyberphysicsai/chainchat"
RUN = 47096642393
RUN_BRANCH = "codex-validation-native-integrated-61e1e2f2"
RUN_HEAD = "975000f4c548257cb82a884513b18575417eebfc"
ASSETS = {
    15714411848: ("chainchat-61e1e2f2-qualification-installers", "canonical-installers.zip", 442820119,
                  "9f1ebfbeb34480fd44cc44e212b11fa3f3b57bdbc83a66b70fe1fa15205ec151"),
    15713787193: ("chainchat-61e1e2f2-fork-runtime", "combined-runtime.zip", 222664948,
                  "a0300d6258aaf2272a373ca6b6dd97f38e1d3553ecc8f2e214f3f5c2e628a398"),
}
RUNTIME = {
    "openclaw-2026.11.13.tgz": "152e9fcfdc3cd5b2ebacfb3a850cec9f5a103fa10b0cc89d97df8a06b2a145b5",
    "openclaw-official.tgz": "2fae5b891a0bafa93fcd9b293d1ea09eaf282b099a44c2cfdbf0587ac169ce84",
}


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def verified_stream(source, destination, expected, max_bytes, exact_bytes=None):
    fingerprint = hashlib.sha256()
    count = 0
    with destination.open("xb") as output:
        while chunk := source.read(1024 * 1024):
            count += len(chunk)
            if count > max_bytes:
                raise ValueError("A pinned qualification asset exceeded its size.")
            fingerprint.update(chunk)
            output.write(chunk)
    if fingerprint.hexdigest() != expected or (exact_bytes is not None and count != exact_bytes):
        raise ValueError("A pinned qualification asset differed from its archived bytes.")


def artifact_url(opener, metadata_url, headers):
    try:
        with opener.open(Request(metadata_url + "/zip", headers=headers), timeout=30):
            raise RuntimeError("GitHub did not issue the expected scoped artifact redirect.")
    except HTTPError as redirect:
        with redirect:
            if redirect.code != 302:
                raise RuntimeError("The pinned artifact download is unavailable.") from None
            return redirect.headers.get("Location", "")


def fetch(output):
    temp = Path(os.environ["RUNNER_TEMP"]).resolve(strict=True)
    assert output.parent == temp and output.name == "cc-l135-inputs" and not output.exists()
    output.mkdir()
    headers = {"Accept": "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28",
               "Authorization": "Bearer " + os.environ["GH_TOKEN"]}
    opener = build_opener(ProxyHandler({}), NoRedirect())
    for identifier, (name, filename, size, expected) in ASSETS.items():
        url = f"https://api.github.com/repos/{REPOSITORY}/actions/artifacts/{identifier}"
        try:
            with opener.open(Request(url, headers=headers), timeout=30) as response:
                metadata = json.loads(response.read(64 * 1024))
            origin = metadata["workflow_run"]
            assert metadata["id"] == identifier and metadata["name"] == name and metadata["expired"] is False
            assert origin["id"] == RUN and origin["head_branch"] == RUN_BRANCH and origin["head_sha"] == RUN_HEAD
            assert metadata.get("digest") in (None, "sha256:" + expected)
            signed = artifact_url(opener, url, headers)
            parts = urlsplit(signed)
            host = parts.hostname or ""
            assert parts.scheme == "https" and not (parts.username or parts.password or parts.fragment)
            assert parts.port in (None, 443) and host.endswith((".blob.core.windows.net", ".actions.githubusercontent.com"))
            # The authorization header belongs only to api.github.com. The blob uses its signed URL.
            with opener.open(Request(signed), timeout=90) as response:
                verified_stream(response, output / filename, expected, size, size)
        except (URLError, TimeoutError):
            raise RuntimeError(f"Unable to read verified qualification artifact {identifier} (availability or transport).") from None
        print(json.dumps({"verifiedArtifactId": identifier, "sourceRun": RUN, "sha256": expected}))

    target = output / "runtime"
    target.mkdir()
    with ZipFile(output / "combined-runtime.zip") as archive:
        assert len(archive.namelist()) == len(set(archive.namelist()))
        for filename, expected in RUNTIME.items():
            with archive.open(filename) as source:
                verified_stream(source, target / filename, expected, 120 * 1024 * 1024)


def warm(installer_zip, cache, install_root=None):
    temp = Path(os.environ["RUNNER_TEMP"]).resolve(strict=True)
    assert cache.parent == temp and cache.name == "chainchat-61e1e2f2-runtime-cache"
    assert not cache.exists()
    if install_root is not None:
        assert install_root == temp / "cc-l31-install" and not install_root.exists()
    cache.mkdir()
    # The stock Windows wrapper reuses this exact cache entry if available. A
    # wrapper download on cache miss lives only in the wrapper's temp directory.
    archive = cache / PYTHON_ARCHIVE_NAME
    try:
        with build_opener(ProxyHandler({}), NoRedirect()).open(PYTHON_ARCHIVE_URL, timeout=60) as source:
            verified_stream(source, archive, PYTHON_ARCHIVE_SHA256, 64 * 1024 * 1024)
    except (URLError, TimeoutError):
        raise RuntimeError("Could not warm the verified Windows portable Python archive.") from None
    with tempfile.TemporaryDirectory(prefix="cc-l135-warm-", dir=temp) as folder:
        scratch = Path(folder)
        assert scratch.resolve(strict=True) == scratch and scratch.parent == temp
        root = install_root or (scratch / "native")
        name = SETUP_TEMPLATE.format(CURRENT)
        setup = scratch / name
        with canonical_assets(installer_zip) as assets, assets.open(name) as source:
            verified_stream(source, setup, SETUP, ASSETS[15714411848][2])
        env = {name: value for name, value in os.environ.items() if name.upper() in {
            "SYSTEMROOT", "WINDIR", "SYSTEMDRIVE", "COMSPEC", "PATHEXT", "RUNNER_TRACKING_ID",
        }}
        for key in ("HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "TMPDIR"):
            env[key] = str(scratch)
        env["PATH"] = str(Path(os.environ["SystemRoot"]) / "System32")
        subprocess.run([str(setup), "--quiet", "--no-launch", "--install-root", str(root), "--cache-dir", str(cache)],
                       env=env, cwd=scratch, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                       stderr=subprocess.DEVNULL, check=True, timeout=900)
        assert (root / "current").read_text(encoding="ascii").strip() == CURRENT
        assert (cache / "npm-cache").is_dir() and any((cache / "npm-cache").iterdir())
        assert not (root / "update-control/owner.json").exists()
    print(json.dumps({"verifiedSetupCacheWarm": True, "verifiedPortablePythonArchive": True,
                      "nativeGatewayStarted": False, "fixtureRetired": install_root is None}))


def main():
    assert os.name == "nt" and os.environ.get("GITHUB_ACTIONS") == "true"
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(required=True, dest="operation")
    commands.add_parser("fetch").add_argument("output", type=Path)
    warm_config = commands.add_parser("warm")
    warm_config.add_argument("installers_zip", type=Path)
    warm_config.add_argument("cache", type=Path)
    warm_config.add_argument("--install-root", type=Path)
    args = parser.parse_args()
    if args.operation == "fetch":
        fetch(args.output.absolute())
    else:
        warm(args.installers_zip.resolve(strict=True), args.cache.absolute(), args.install_root)


if __name__ == "__main__":
    main()
