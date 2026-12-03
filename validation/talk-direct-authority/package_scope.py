"""Bind the canonical package helpers to the separate reviewed Talk fix."""

import hashlib
import importlib.util
from pathlib import Path
import subprocess

from admit import BASE, HERE, demand, read_scope


CANDIDATE = "6e8bbb5d4ed19db97543e42fc9d1dcc3002368c0"
TREE = "58c44fdf708f4d6bb7fbb9bc3497cab4187ab687"
BUNDLE_SHA256 = "4705f1094047addb862d89eeaf8a4e089583cb4724a7be84bf21c1ee9a532851"
EXPECTED = {"src/gateway/talk/client-agent-consult.ts", "src/gateway/talk/client-authority.test.ts"}
LOCKS = (
    "pnpm-lock.yaml",
    "package.json",
    "chainchat-installer/package-lock.json",
    "chainchat-installer/runtime-pins.json",
    "extensions/chainchat/skill/provenance.json",
)
SKILL = "extensions/chainchat/skill/proof-of-interaction"
require = demand


def validated_scope():
    scope, _ = read_scope(HERE)
    require(scope["candidate"] == CANDIDATE and scope["tree"] == TREE and scope["bundleSha256"] == BUNDLE_SHA256
            and set(scope["files"]) == EXPECTED, "Wrong exact product-fix package scope.")
    return scope


def git(checkout, *args):
    return subprocess.check_output(["git", "--no-optional-locks", "-C", str(checkout), *args])


def locked_inputs(checkout, scope):
    head = git(checkout, "rev-parse", "HEAD", "HEAD^{tree}").decode("ascii").splitlines()
    require(head == [CANDIDATE, TREE] and scope["candidate"] == CANDIDATE, "Wrong direct-authority package checkout.")
    require(git(checkout, "show", "-s", "--format=%P", "HEAD").decode("ascii").split() == [BASE],
            "The packaged fix is not a single-parent child of the reviewed product base.")
    actual = set(git(checkout, "diff", "--name-only", "-z", BASE, CANDIDATE).decode("utf-8").split("\0")[:-1])
    require(actual == EXPECTED, "The packaged fix contains extra source changes.")
    for path in (*LOCKS, SKILL):
        require(git(checkout, "rev-parse", f"{BASE}:{path}") == git(checkout, "rev-parse", f"HEAD:{path}"),
                "Locked dependencies, installer pins or the canonical skill changed.")
    return {path: hashlib.sha256(git(checkout, "show", f"HEAD:{path}")).hexdigest() for path in LOCKS}


def load_helper(filename, name):
    path = Path(HERE).parent / "advisor-durable" / filename
    spec = importlib.util.spec_from_file_location(name, path)
    require(spec is not None and spec.loader is not None, "Shared installer verifier is missing.")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module
