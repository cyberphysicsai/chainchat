"""Verify the host-local fixture certificate with portable Python's default TLS policy."""
import json
import os
from pathlib import Path
import ssl
import urllib.error
import urllib.parse
import urllib.request

VERIFY_CATEGORIES = {
    20: "missing-local-issuer",
    18: "untrusted-self-signed-leaf",
    19: "untrusted-self-signed-chain",
    26: "invalid-certificate-purpose",
    62: "hostname-mismatch",
    85: "missing-authority-key-identifier",
    86: "missing-subject-key-identifier",
    92: "missing-ca-key-usage",
}


class NoRedirects(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, request, fp, code, message, headers, newurl):
        return None


def main():
    location = urllib.parse.urlsplit(os.environ["HTTPS_PROXY"])
    assert location.scheme == "http" and location.hostname == "127.0.0.1" and location.port
    assert not (location.username or location.password or location.path or location.query or location.fragment)
    assert set(os.environ["NO_PROXY"].split(",")) == {"127.0.0.1", "::1", "localhost"}
    ca = Path(os.environ["SSL_CERT_FILE"])
    assert ca == Path.cwd() / "fixture-ca.pem" and ca.resolve(strict=True) == ca
    assert Path(ssl.get_default_verify_paths().cafile or "") == ca
    context = ssl.create_default_context()
    assert context.check_hostname and context.verify_mode == ssl.CERT_REQUIRED
    assert context.verify_flags & ssl.VERIFY_X509_STRICT
    opener = urllib.request.build_opener(
        NoRedirects(), urllib.request.ProxyHandler({"https": os.environ["HTTPS_PROXY"]}),
        urllib.request.HTTPSHandler(context=context),
    )
    request = urllib.request.Request(
        "https://api.github.com/repos/cyberphysicsai/chainchat/releases/latest",
        headers={"Accept": "application/vnd.github+json", "User-Agent": "ChainChat-Native"},
    )
    result = {"phase": "fixture-https-preflight", "strictX509": True,
              "certificateRequired": True, "hostnameChecked": True, "fixtureCaLoaded": True}
    try:
        with opener.open(request, timeout=10) as response:
            contents = response.read(16 * 1024)
        metadata = json.loads(contents)
        if not isinstance(metadata, dict) or metadata.get("tag_name") != "v2.0.4":
            result["outcome"] = "unexpected-metadata"
        else:
            result["outcome"] = "verified"
    except urllib.error.HTTPError:
        result["outcome"] = "http-rejected"
    except urllib.error.URLError as error:
        reason = error.reason
        if isinstance(reason, ssl.SSLCertVerificationError):
            code = reason.verify_code
            result.update(outcome="certificate-verification-failed",
                          verifyCategory=VERIFY_CATEGORIES.get(code, "other"))
            if code in VERIFY_CATEGORIES:
                result["verifyCode"] = code
        elif isinstance(reason, ssl.SSLError):
            result["outcome"] = "tls-handshake-failed"
        else:
            result["outcome"] = "transport-failed"
    except (ValueError, RecursionError):
        result["outcome"] = "unexpected-metadata"
    except (OSError, TimeoutError):
        result["outcome"] = "transport-failed"
    print(json.dumps(result), flush=True)
    return 0 if result["outcome"] == "verified" else 1


if __name__ == "__main__":
    raise SystemExit(main())
