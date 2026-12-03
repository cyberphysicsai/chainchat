"""Admit the observation-only successor of the exact Windows Talk candidate."""

import importlib.util
import json
from pathlib import Path
import sys


HERE = Path(__file__).resolve().parent
BASE = "d2b560e2b26135dfb32f7e7182d6953b988dd2c4"
BASE_TREE = "ebd48f4c77e8d15ce4175c3148f8eaef1366be1c"
OBSERVATION_FILES = {
    "src/agents/sessions/agent-session-base.ts",
    "src/agents/sessions/agent-session-prompting.ts",
    "src/gateway/talk/client-agent-consult.ts",
    "src/infra/native-talk-steering-diagnostics.test.ts",
    "src/infra/native-talk-steering-diagnostics.ts",
    "src/sessions/session-controller.message-injection.ts",
    "src/sessions/session-controller.steer.ts",
}


def main():
    scope = json.loads((HERE / "scope.json").read_bytes())
    assert set(scope["files"]) == OBSERVATION_FILES
    spec = importlib.util.spec_from_file_location(
        "admit_reviewed_overlay", HERE.parent / "advisor-durable" / "source.py"
    )
    assert spec and spec.loader
    reviewed = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(reviewed)
    receipt = reviewed.admit(Path(sys.argv[1]).resolve(strict=True), HERE, BASE, BASE_TREE)
    print(json.dumps({**receipt, "observationOnly": True, "releaseCandidate": False}))


if __name__ == "__main__":
    main()
