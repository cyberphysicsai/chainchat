"""Generate only the owned isolated GPT-Live TLS fixture material."""

import os
from pathlib import Path
import re
import subprocess


def main():
    assert os.environ.get("GITHUB_ACTIONS") == "true"
    assert os.environ.get("RUNNER_ENVIRONMENT") == "github-hosted" and os.environ.get("RUNNER_OS") == "Windows"
    scratch = Path.cwd().resolve(strict=True)
    assert scratch.name == "tls"
    assert scratch.parent.name == "gpt-live-renderer"
    assert scratch.parent.parent.name == "fixture-code"
    assert re.fullmatch(r"cc-l31-renderer-[a-f0-9]{32}", scratch.parent.parent.parent.name)
    assert scratch.parent.parent.parent.parent == Path(os.environ["RUNNER_TEMP"]).resolve(strict=True)
    assert not any(scratch.iterdir())
    openssl = Path("C:/Program Files/Git/usr/bin/openssl.exe").resolve(strict=True)
    assert openssl == Path("C:/Program Files/Git/usr/bin/openssl.exe")
    ca, ca_key = scratch / "ca.pem", scratch / "fixture-ca.key"
    cert, key = scratch / "server.pem", scratch / "server-key.pem"
    csr = scratch / "fixture.csr"
    ca_config = scratch / "fixture-ca.cnf"
    ca_config.write_text(
        "[req]\nprompt=no\ndistinguished_name=dn\nx509_extensions=fixture_ca\n"
        "[dn]\nCN=ChainChat GPT Live qualification CA\n"
        "[fixture_ca]\nbasicConstraints=critical,CA:TRUE,pathlen:0\n"
        "keyUsage=critical,keyCertSign,cRLSign\n"
        "subjectKeyIdentifier=hash\nauthorityKeyIdentifier=keyid:always\n",
        encoding="ascii",
    )
    leaf_config = scratch / "fixture-leaf.cnf"
    leaf_config.write_text(
        "[req]\nprompt=no\ndistinguished_name=dn\n"
        "[dn]\nCN=api.openai.com\n"
        "[fixture_server]\nbasicConstraints=critical,CA:FALSE\n"
        "keyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n"
        "subjectKeyIdentifier=hash\nauthorityKeyIdentifier=keyid:always,issuer\n"
        "subjectAltName=DNS:api.openai.com\n",
        encoding="ascii",
    )

    def run(*args):
        subprocess.run([str(openssl), *map(str, args)], cwd=scratch,
                       stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                       check=True, timeout=20, creationflags=subprocess.CREATE_NO_WINDOW)

    run("req", "-x509", "-nodes", "-newkey", "rsa:2048", "-sha256", "-days", "1",
        "-config", ca_config, "-keyout", ca_key, "-out", ca)
    run("req", "-nodes", "-newkey", "rsa:2048", "-config", leaf_config, "-keyout", key, "-out", csr)
    run("x509", "-req", "-in", csr, "-CA", ca, "-CAkey", ca_key, "-set_serial", "1",
        "-days", "1", "-sha256", "-extfile", leaf_config, "-extensions", "fixture_server", "-out", cert)
    run("verify", "-x509_strict", "-purpose", "sslserver", "-verify_hostname", "api.openai.com", "-CAfile", ca, cert)
    for file in (ca_key, csr, ca_config, leaf_config):
        file.unlink()
    assert sorted(entry.name for entry in scratch.iterdir()) == ["ca.pem", "server-key.pem", "server.pem"]
    print('{"ownedTlsFixture":true,"onlyExpectedHostname":true,"caPrivateKeyRetired":true}', flush=True)


if __name__ == "__main__":
    try:
        main()
    except (AssertionError, OSError, ValueError, subprocess.SubprocessError):
        raise SystemExit("Owned TLS fixture generation or certificate verification failed.")
