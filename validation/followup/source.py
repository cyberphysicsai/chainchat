"""Reconstruct and verify the pinned renderer deltas."""

import hashlib
import json
from pathlib import Path
import subprocess
import sys


HERE = Path(__file__).resolve().parent
BASE = "61e1e2f259fd7c00ff0bb1c0f7040308303f6b52"
RENDERER = "1786089a9342a54e95a0a313693e9cc37d254312"
FOLLOWUP = "2dfbcf23b38307041798cffba634f629fd7076c0"
THREADS = "b1fa0cab2947dcb6ebf4f76475d51d5439819bdf"
CANDIDATE = "bc1585beec02a55ec8fa0090ea976da0060c4c7d"
SETTINGS = "dfc2a0a76193454e5bbaffc55086554f68360e61"
LINKS = "83ee78450b9022ecfa7f5a6c26f30d4d3cac18dc"
LABS = "823e60fcb418a5edbb139d0f3b54ae087a865ac4"
CHECKOUT_REFRESH = "707c374812113d973a6a60bc1c535aed5e97f196"
SIDE_CHECKOUT = "ef7b6eda21fa6aa47f78bbdbf36938f9817fe1d9"
MODEL_DISCOVERY = "c8fb7d547db1af6a2669e4ff816e52f1915c64d6"


def file_digest(name):
    return hashlib.sha256((HERE / name).read_bytes()).hexdigest()


def verify_source(checkout, should_import):
    prior = json.loads((HERE / "prior-source-scope.json").read_bytes())
    followup = json.loads((HERE / "source-scope.json").read_bytes())
    current = json.loads((HERE / "roster-redaction-source-scope.json").read_bytes())
    settings = json.loads((HERE / "settings-security-device-source-scope.json").read_bytes())
    links = json.loads((HERE / "checkout-source-scope.json").read_bytes())
    labs = json.loads((HERE / "model-labs-source-scope.json").read_bytes())
    refresh = json.loads((HERE / "checkout-refresh-scope.json").read_bytes())
    side = json.loads((HERE / "checkout-side-scope.json").read_bytes())
    discovery = json.loads((HERE / "model-discovery-scope.json").read_bytes())
    assert (discovery["base"], discovery["candidate"], discovery["baseTree"]) == (
        SIDE_CHECKOUT, MODEL_DISCOVERY, side["tree"],
    )
    assert len(discovery["files"]) == 4
    assert file_digest("model-discovery.patch") == discovery["patchSha256"]
    assert (side["base"], side["candidate"], side["baseTree"]) == (
        CHECKOUT_REFRESH, SIDE_CHECKOUT, refresh["tree"],
    )
    assert len(side["files"]) == 4
    assert file_digest("checkout-side.patch") == side["patchSha256"]
    assert (refresh["base"], refresh["candidate"], refresh["baseTree"]) == (
        LABS, CHECKOUT_REFRESH, labs["tree"],
    )
    assert len(refresh["files"]) == 2
    assert file_digest("checkout-refresh.patch") == refresh["patchSha256"]
    assert (prior["baseCommit"], prior["candidateCommit"], followup["base"], followup["candidate"]) == (
        BASE, RENDERER, RENDERER, FOLLOWUP,
    )
    assert len(prior["files"]) == 24 and len(followup["files"]) == 16
    assert (current["base"], current["parent"], current["candidate"]) == (FOLLOWUP, THREADS, CANDIDATE)
    assert len(current["files"]) == 11 and current["baseTree"] == followup["tree"]
    assert (settings["base"], settings["candidate"], settings["baseTree"]) == (
        CANDIDATE, SETTINGS, current["tree"],
    )
    assert len(settings["files"]) == 20
    assert (links["base"], links["candidate"], links["baseTree"]) == (
        SETTINGS, LINKS, settings["tree"],
    )
    assert len(links["files"]) == 21
    assert (labs["base"], labs["candidate"], labs["baseTree"]) == (LINKS, LABS, links["tree"])
    assert len(labs["files"]) == 40
    assert followup["baseTree"] == prior["candidateTree"]
    assert followup["skillTree"] == prior["skillTree"]
    assert followup["lockSha256"] == prior["lockSha256"]
    assert file_digest("renderer.patch") == prior["deltaSha256"]
    assert file_digest("renderer-followup.patch") == followup["patchSha256"]
    assert file_digest("roster-redaction.patch") == current["patchSha256"]
    assert file_digest("settings-security-devices.patch") == settings["patchSha256"]
    assert file_digest("checkout-links.patch") == links["patchSha256"]
    assert file_digest("model-labs.patch") == labs["patchSha256"]

    def git(*args):
        return subprocess.check_output(["git", "--no-optional-locks", "-C", str(checkout), *args])

    def ref(revision):
        return git("rev-parse", "--verify", revision).decode("ascii").strip()

    def import_bundle(name, digest, before, after):
        bundle = HERE / name
        assert bundle.resolve(strict=True) == bundle
        assert file_digest(name) == digest
        assert ref("HEAD") == before
        assert git("bundle", "list-heads", str(bundle)).decode("ascii").strip() == after + " HEAD"
        git("bundle", "verify", str(bundle))
        git("-c", "protocol.file.allow=always", "-c", "fetch.writeCommitGraph=false",
            "fetch", "--no-tags", "--no-write-fetch-head", str(bundle), "HEAD")
        git("-c", "advice.detachedHead=false", "checkout", "--detach", after)

    assert not git("status", "--porcelain", "--untracked-files=all")
    if should_import:
        assert ref("HEAD^{tree}") == prior["baseTree"]
        import_bundle("renderer-1786089.bundle", prior["candidateBundleSha256"], BASE, RENDERER)
        assert ref("HEAD^{tree}") == prior["candidateTree"]
        import_bundle("renderer-2dfbcf23.bundle", followup["bundleSha256"], RENDERER, FOLLOWUP)
        assert ref("HEAD^{tree}") == followup["tree"]
        import_bundle("renderer-bc1585be.bundle", current["bundleSha256"], FOLLOWUP, CANDIDATE)
        assert ref("HEAD^{tree}") == current["tree"]
        import_bundle("renderer-dfc2a0a.bundle", settings["bundleSha256"], CANDIDATE, SETTINGS)
        assert ref("HEAD^{tree}") == settings["tree"]
        import_bundle("renderer-83ee784.bundle", links["bundleSha256"], SETTINGS, LINKS)
        assert ref("HEAD^{tree}") == links["tree"]
        import_bundle("renderer-823e60f.bundle", labs["bundleSha256"], LINKS, LABS)
        assert ref("HEAD^{tree}") == labs["tree"]
        import_bundle("renderer-707c374.bundle", refresh["bundleSha256"], LABS, CHECKOUT_REFRESH)
        assert ref("HEAD^{tree}") == refresh["tree"]
        import_bundle("renderer-ef7b6ed.bundle", side["bundleSha256"], CHECKOUT_REFRESH, SIDE_CHECKOUT)
        assert ref("HEAD^{tree}") == side["tree"]
        import_bundle("renderer-c8fb7d5.bundle", discovery["bundleSha256"], SIDE_CHECKOUT, MODEL_DISCOVERY)

    assert ref("HEAD") == MODEL_DISCOVERY
    assert ref(f"{BASE}^{{tree}}") == prior["baseTree"]
    assert ref(f"{RENDERER}^") == BASE
    assert ref(f"{RENDERER}^{{tree}}") == followup["baseTree"]
    assert ref(f"{FOLLOWUP}^") == followup["parent"]
    assert ref(f"{FOLLOWUP}~2") == RENDERER
    assert ref(f"{FOLLOWUP}^{{tree}}") == followup["tree"]
    assert ref(f"{CANDIDATE}^") == THREADS
    assert ref(f"{CANDIDATE}~2") == FOLLOWUP
    assert ref(f"{CANDIDATE}^{{tree}}") == current["tree"]
    assert ref(f"{SETTINGS}^") == settings["parent"]
    assert ref(f"{SETTINGS}~4") == CANDIDATE
    assert ref(f"{SETTINGS}^{{tree}}") == settings["tree"]
    assert ref(f"{LINKS}^") == SETTINGS
    assert ref(f"{LINKS}^{{tree}}") == links["tree"]
    assert ref(f"{LABS}^") == labs["parent"]
    assert ref(f"{LABS}~2") == LINKS
    assert ref(f"{LABS}^{{tree}}") == labs["tree"]
    assert ref(f"{CHECKOUT_REFRESH}^") == LABS
    assert ref(f"{CHECKOUT_REFRESH}^{{tree}}") == refresh["tree"]
    assert ref(f"{SIDE_CHECKOUT}^") == CHECKOUT_REFRESH
    assert ref(f"{SIDE_CHECKOUT}^{{tree}}") == side["tree"]
    assert ref("HEAD^") == SIDE_CHECKOUT
    assert ref("HEAD^{tree}") == discovery["tree"]
    assert ref("HEAD:pnpm-lock.yaml") == prior["lockBlob"]
    assert hashlib.sha256(git("show", "HEAD:pnpm-lock.yaml")).hexdigest() == followup["lockSha256"]
    assert ref("HEAD:extensions/chainchat/skill/proof-of-interaction") == followup["skillTree"]
    assert not git("status", "--porcelain", "--untracked-files=all")

    for base, candidate, files in (
        (BASE, RENDERER, prior["files"]), (RENDERER, FOLLOWUP, followup["files"]),
        (FOLLOWUP, CANDIDATE, current["files"]),
        (CANDIDATE, SETTINGS, settings["files"]),
        (SETTINGS, LINKS, links["files"]),
        (LINKS, LABS, labs["files"]),
        (LABS, CHECKOUT_REFRESH, refresh["files"]),
        (CHECKOUT_REFRESH, SIDE_CHECKOUT, side["files"]),
        (SIDE_CHECKOUT, MODEL_DISCOVERY, discovery["files"]),
    ):
        names = git("diff", "--name-only", "--no-renames", "-z", base, candidate).decode("utf-8")
        assert names.split("\0")[:-1] == list(files)
        for name, expected in files.items():
            assert ref(f"{candidate}:{name}") == expected["blob"], name
            assert hashlib.sha256(git("show", f"{candidate}:{name}")).hexdigest() == expected["sha256"], name
    return {"source": MODEL_DISCOVERY, "tree": discovery["tree"], "base": SIDE_CHECKOUT,
            "lockSha256": followup["lockSha256"], "deltaSha256": discovery["patchSha256"]}


if __name__ == "__main__":
    assert len(sys.argv) == 3 and sys.argv[1] in {"--import", "--verify"}
    print(json.dumps(verify_source(Path(sys.argv[2]).resolve(strict=True), sys.argv[1] == "--import")))
