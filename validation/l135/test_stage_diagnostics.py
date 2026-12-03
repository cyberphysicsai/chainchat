import contextlib
import io
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from fixture_https import PROXY_LIFECYCLE, read_tunneled_get
from prepare import CURRENT, SETUP_TEMPLATE, SOURCE, SUCCESSOR
from stage_diagnostics import classify, NATIVE_MESSAGES, stage_command


class StageDiagnosticsTest(unittest.TestCase):
    def stage(self, run, outcome):
        setup = SETUP_TEMPLATE.format(SUCCESSOR)
        counters = dict.fromkeys(("metadata", "denied", setup, setup + ".sha256", "installers-manifest.json",
                                  *PROXY_LIFECYCLE), 0)
        transcript = io.StringIO()
        with tempfile.TemporaryDirectory() as directory, contextlib.redirect_stdout(transcript):
            root = Path(directory)
            (root / "install.log").write_bytes(b"Previous install EACCES must not count.\n")
            with patch("stage_diagnostics.subprocess.run", side_effect=run):
                if outcome == "staged":
                    self.assertIs(stage_command(["fixture"], root, {}, counters, setup, 30)["staged"], True)
                else:
                    with self.assertRaisesRegex(RuntimeError, "did not produce a verified receipt"):
                        stage_command(["fixture"], root, {}, counters, setup, 30)
        receipt = json.loads(transcript.getvalue())
        self.assertEqual(receipt["outcome"], outcome)
        self.assertNotIn("private-canary", transcript.getvalue())
        self.assertNotIn(directory, transcript.getvalue())
        return receipt

    def test_native_failure_classifies_only_delta_and_fixed_labels(self):
        def failed(*_, **kwargs):
            kwargs["stderr"].write(b"The verified installer could not stage the ChainChat update. private-canary")
            with (kwargs["cwd"] / "install.log").open("ab") as stream:
                stream.write(b"npm ERR! EAI_AGAIN https://private-canary@example.invalid/private-canary")
            return subprocess.CompletedProcess(["fixture"], 1)

        result = self.stage(failed, "failed")
        self.assertEqual(result["exitCode"], 1)
        self.assertEqual(result["nativeCategories"], ["native-installer"])
        self.assertEqual(result["installLog"]["appendCategories"], ["dependency-transport"])
        self.assertEqual(result["proxy"]["metadataResponses"], 0)

    def test_unknown_stderr_is_present_without_printing_text(self):
        def failed(*_, **kwargs):
            kwargs["stderr"].write(b"arbitrary private-canary")
            return subprocess.CompletedProcess(["fixture"], 1)

        result = self.stage(failed, "failed")
        self.assertEqual(result["nativeCategories"], [])
        self.assertTrue(result["nativeStderrPresent"])

    def test_timeout_hides_child_arguments(self):
        def timeout(*_, **kwargs):
            raise subprocess.TimeoutExpired(["private-canary"], 30)

        result = self.stage(timeout, "timeout")
        self.assertIsNone(result["exitCode"])

    def test_exact_success_receipt(self):
        def staged(*_, **kwargs):
            release = kwargs["cwd"] / "releases" / SUCCESSOR
            kwargs["stdout"].write(json.dumps({
                "staged": True, "version": SUCCESSOR, "source": SOURCE,
                "expectedCurrent": CURRENT, "release": str(release),
            }).encode())
            return subprocess.CompletedProcess(["fixture"], 0)

        self.assertEqual(self.stage(staged, "staged")["exitCode"], 0)

    def test_wrong_success_receipt_is_rejected(self):
        def wrong(*_, **kwargs):
            kwargs["stdout"].write(b'{"staged":true,"version":"private-canary"}')
            return subprocess.CompletedProcess(["fixture"], 0)

        self.assertEqual(self.stage(wrong, "invalid-receipt")["exitCode"], 0)

    def test_metadata_transport_and_asset_verification_are_distinct(self):
        self.assertEqual(classify(b"Could not reach the official ChainChat release service", NATIVE_MESSAGES),
                         ["release-metadata-transport"])
        self.assertEqual(classify(b"The official ChainChat asset failed its SHA-256", NATIVE_MESSAGES),
                         ["asset-verification"])

    def test_proxy_request_parser_preserves_the_owned_http_scope(self):
        prelude = b"GET /known HTTP/1.1\r\nHost: github.com"
        self.assertEqual(read_tunneled_get(io.BytesIO(prelude + b":443\r\n\r\n"), "github.com"), "/known")
        self.assertEqual(read_tunneled_get(io.BytesIO(prelude + b"\r\n\r\n"), "github.com"), "/known")
        for headers in (b"Authorization: Bearer private-canary\r\n", b"Cookie: private-canary\r\n",
                        b"Content-Length: 1\r\n", b"Transfer-Encoding: chunked\r\n",
                        b"Host: other.invalid\r\n"):
            self.assertIsNone(read_tunneled_get(io.BytesIO(prelude + b"\r\n" + headers + b"\r\n"), "github.com"))
        self.assertIsNone(read_tunneled_get(io.BytesIO(prelude), "github.com"))


if __name__ == "__main__":
    unittest.main()
