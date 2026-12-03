"""Install the pinned Runner-owned Advisor candidate without starting the app."""

import json
import os
from pathlib import Path
import runpy
import subprocess


def main():
    assert os.name == "nt" and os.environ.get("RUNNER_OS") == "Windows"
    assert os.environ.get("GITHUB_ACTIONS") == "true" and os.environ.get("RUNNER_ENVIRONMENT") == "github-hosted"
    assert os.environ.get("GITHUB_REPOSITORY") == "cyberphysicsai/chainchat"
    authority = runpy.run_path(str(Path(__file__).resolve().parents[1] / "run-installed-claude-profile.py"))
    runner = Path(os.environ["RUNNER_TEMP"]).resolve(strict=True)
    assets = runner / "cc-claude-823e60fc-assets"
    assert assets.resolve(strict=True) == assets
    artifact = authority["ARTIFACT"]
    installer, _, receipt = artifact["read_artifact"](assets)
    assert receipt["installerSha256"] == "38dc68b29b743054e179c3c631cd4ef82a16664403e117365807b5927f534a60"
    stage = runner / "cc-advisor-package"
    stage.mkdir()
    assert stage.resolve(strict=True) == stage
    root = stage / "native"
    temporary, profile, cache = (stage / name for name in ("tmp", "home", "cache"))
    assert len(str(root)) <= 100 and len(str(temporary)) <= 54
    for folder in (temporary, profile, cache):
        folder.mkdir()
    subprocess.run(
        [str(installer), "--quiet", "--no-launch", "--install-root", str(root), "--cache-dir", str(cache)],
        cwd=stage, env=authority["isolated_environment"](profile, temporary), stdin=subprocess.DEVNULL,
        check=True, timeout=1000,
    )
    assert (root / "current").read_text(encoding="ascii").strip() == "2.0.3"
    assert not (root / "update-control/owner.json").exists()
    release = root / "releases/2.0.3"
    pins = json.loads(Path(__file__).with_name("packaged-runtime-pins.json").read_bytes())
    for name, key in (("release-manifest.json", "releaseManifestSha256"), ("openclaw-fork.tgz", "desktopForkSha256")):
        assert artifact["sha256"](artifact["plain_file"](release / name)) == pins[key]
    print(json.dumps({"verifiedAdvisorInstall": True, "source": receipt["source"], "appLaunched": False}), flush=True)


if __name__ == "__main__":
    main()
