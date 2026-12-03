"""Report finite stage failure categories without emitting subprocess output."""
import json
import subprocess
import tempfile

from prepare import CURRENT, SOURCE, SUCCESSOR


MAX_DIAGNOSTIC_BYTES = 16 * 1024


class StageQualificationError(RuntimeError):
    pass


NATIVE_MESSAGES = {
    "release-metadata-transport": (
        b"Could not reach the official ChainChat release service",
    ),
    "release-metadata-verification": (
        b"official ChainChat release metadata", b"official ChainChat release page could not be verified",
        b"official ChainChat installer listing", b"official ChainChat update lacks an asset digest",
        b"official release lacks a verified installer",
    ),
    "asset-download": (b"Could not download the official ChainChat update asset",),
    "asset-verification": (
        b"asset URL or size is invalid", b"asset length does not match", b"asset exceeded its size",
        b"asset failed its SHA-256", b"installer checksum does not match", b"installers manifest is invalid",
        b"installer does not declare the expected", b"installer lacks a valid fork or payload commitment",
        b"manifest lacks a unique installer",
    ),
    "native-installer": (b"verified installer could not stage",),
    "stage-receipt": (
        b"staging receipt", b"staged ChainChat release does not match",
    ),
    "selected-release-verification": (
        b"selected ChainChat release", b"requested version is not", b"update helper failed verification",
        b"update cache is outside",
    ),
}
INSTALL_LOG_MESSAGES = {
    "cache-miss": (b"ENOTCACHED", b"cache miss"),
    "dependency-transport": (b"ECONNREFUSED", b"ECONNRESET", b"EAI_AGAIN", b"ETIMEDOUT", b"E403"),
    "dependency-certificate": (b"SELF_SIGNED_CERT_IN_CHAIN", b"UNABLE_TO_VERIFY_LEAF_SIGNATURE", b"CERT_"),
    "dependency-integrity": (b"EINTEGRITY",),
    "filesystem": (b"EACCES", b"EPERM", b"ENOSPC", b"ENAMETOOLONG"),
}


def classify(payload, signatures):
    return [label for label, options in signatures.items() if any(part in payload for part in options)]


def stage_traffic(traffic, setup):
    labels = {
        "metadataResponses": "metadata", "installerResponses": setup,
        "checksumResponses": setup + ".sha256", "installerManifestResponses": "installers-manifest.json",
        "metadataTunnels": "metadata-tunnel", "assetTunnels": "asset-tunnel",
        "denied": "denied", "tunnelPolicyDenials": "tunnel-policy",
        "requestPolicyDenials": "request-policy", "tlsHandshakeFailures": "tls-handshake",
        "responseTransferFailures": "response-transfer", "proxyProtocolErrors": "proxy-protocol",
    }
    return {name: traffic[source] for name, source in labels.items()}


def owned_log(root, before):
    path = root / "install.log"
    if not path.exists():
        return {"appendState": "absent", "appendCategories": []}
    if not path.is_file() or path.resolve(strict=True) != path or path.is_symlink() or path.stat().st_nlink != 1:
        return {"appendState": "unexpected-file", "appendCategories": []}
    length = path.stat().st_size
    if length <= before:
        return {"appendState": "unchanged" if length == before else "shortened", "appendCategories": []}
    with path.open("rb") as stream:
        stream.seek(max(before, length - MAX_DIAGNOSTIC_BYTES))
        delta = stream.read(MAX_DIAGNOSTIC_BYTES)
    return {"appendState": "appended", "appendCategories": classify(delta, INSTALL_LOG_MESSAGES)}


def stage_command(command, root, env, traffic, setup, timeout):
    """Run the exact launcher and expose only pre-defined categories and counts."""
    log = root / "install.log"
    before = log.stat().st_size if log.is_file() else 0
    before_proxy = stage_traffic(traffic, setup)
    report = {"phase": "native-stage-update", "exitCode": None, "outcome": "failed"}
    with tempfile.TemporaryFile(dir=root) as stdout, tempfile.TemporaryFile(dir=root) as stderr:
        try:
            child = subprocess.run(list(map(str, command)), cwd=root, env=env, stdin=subprocess.DEVNULL,
                                   stdout=stdout, stderr=stderr, timeout=timeout)
            report["exitCode"] = child.returncode
        except subprocess.TimeoutExpired:
            report["outcome"] = "timeout"
        except OSError:
            report["outcome"] = "process-launch-failed"
        stderr.seek(0)
        error = stderr.read(MAX_DIAGNOSTIC_BYTES)
        report["nativeCategories"] = classify(error, NATIVE_MESSAGES)
        report["nativeStderrPresent"] = bool(error)
        report["proxy"] = {key: count - before_proxy[key] for key, count in stage_traffic(traffic, setup).items()}
        report["installLog"] = owned_log(root, before)
        release = root / "releases" / SUCCESSOR
        report["successorManifestPresent"] = (release / "release-manifest.json").is_file()
        report["stagedReceiptPresent"] = (root / "staged-updates" / f"{CURRENT}-to-{SUCCESSOR}.json").is_file()
        if report["exitCode"] == 0:
            stdout.seek(0)
            raw = stdout.read(MAX_DIAGNOSTIC_BYTES + 1)
            try:
                receipt = json.loads(raw) if len(raw) <= MAX_DIAGNOSTIC_BYTES else None
            except (ValueError, RecursionError):
                receipt = None
            expected = {"staged": True, "version": SUCCESSOR, "source": SOURCE,
                        "expectedCurrent": CURRENT, "release": str(release)}
            if receipt == expected and receipt["staged"] is True:
                report["outcome"] = "staged"
                print(json.dumps(report), flush=True)
                return receipt
            report["outcome"] = "invalid-receipt"
        print(json.dumps(report), flush=True)
    raise StageQualificationError("Native update staging did not produce a verified receipt.")
