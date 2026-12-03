"""Exercise the next exact packaged Claude Windows catalog in scratch only."""

import hashlib
import json
import os
import re
import stat
import subprocess
import sys
import tarfile
from pathlib import Path


PLUGIN = "Claude_pzs8sxrjxfjjc"
FIXTURE = Path(__file__).resolve(strict=True).parent
WRAPPER = "dist/extensions/anthropic/session-catalog-listing.js"
BUILD_INFO = "dist/build-info.json"
NODE_SHA256 = "f5109dc868ec38703ad8f305e0aceece717cb60d4889873f434017af4e96cccb"
MEMBER = re.compile(r"dist/session-catalog-(desktop|listing|discovery|scan|tree-watch)-[A-Za-z0-9_-]+\.mjs")


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def plain(file):
    info = file.lstat()
    require(file.resolve(strict=True) == file and not stat.S_ISLNK(info.st_mode)
            and not (getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT),
            "redirected fixture input")
    return info


def sha(file):
    with file.open("rb") as handle:
        return hashlib.file_digest(handle, "sha256").hexdigest()


def verify_release(release, source, expected):
    for directory in (release, *release.parents[:3]):
        plain(directory)
    require(release.parent.name == "releases" and release.parent.parent.name == "native"
            and re.fullmatch(r"cc-claude-profile-install-[a-f0-9]{12,32}", release.parents[2].name),
            "use only the task-owned physical Windows install")
    manifest_path = release / "release-manifest.json"
    plain(manifest_path)
    require(sha(manifest_path) == expected, "release manifest digest differs")
    manifest = json.loads(manifest_path.read_bytes())
    require(manifest["source"] == source and manifest["version"] == release.name,
            "release source or version differs")
    runtime = release / "openclaw-fork.tgz"
    plain(runtime)
    require(sha(runtime) == manifest["files"]["openclaw-fork.tgz"], "runtime archive differs")
    node = release / "node" / "node.exe"
    plain(node)
    require(sha(node) == NODE_SHA256, "packaged Node differs")
    installed = release / "node_modules" / "openclaw"
    build = json.loads((installed / "dist" / "build-info.json").read_bytes())
    require(build["commit"] == source and build["version"] == manifest["openclaw"], "runtime identity differs")
    matched = set()
    with tarfile.open(runtime, "r|gz") as archive:
        for member in archive:
            if not member.name.startswith("package/"):
                continue
            relative = member.name[len("package/"):]
            owner = MEMBER.fullmatch(relative)
            if relative not in (WRAPPER, BUILD_INFO) and not owner:
                continue
            file = installed / relative
            plain(file)
            require(member.isfile() and member.size <= 1024 * 1024, "invalid catalog member")
            with archive.extractfile(member) as handle:
                require(handle.read() == file.read_bytes(), "compiled catalog owner differs")
            matched.add(owner[1] if owner else relative)
    require(matched == {WRAPPER, BUILD_INFO, "desktop", "listing", "discovery", "scan", "tree-watch"},
            "missing catalog member")
    return node


def write_json(file, value):
    file.write_text(json.dumps(value, ensure_ascii=True) + "\n", encoding="utf-8")


def seed(home, marker, era):
    workspace = home / "workspace"
    projects = home / ".claude" / "projects" / "fixture"
    workspace.mkdir(parents=True)
    projects.mkdir(parents=True)
    entries = []
    for kind in ("desktop", "unrelated", "cli"):
        session = marker + "-" + kind
        file = projects / (session + ".jsonl")
        write_json(file, {"type": "user", "sessionId": session, "uuid": session + "-1",
                          "timestamp": "2026-11-20T00:00:00.000Z", "isSidechain": False,
                          "message": {"role": "user", "content": [{"type": "text", "text": "Fixture"}]}})
        entries.append({"sessionId": session, "fullPath": str(file), "projectPath": str(workspace), "isSidechain": False})
    write_json(projects / "sessions-index.json", {"version": 1, "entries": entries})
    local = home / "AppData" / "Local"
    roaming = home / "AppData" / "Roaming"
    layouts = [roaming / "Claude", local / "Packages" / PLUGIN / "LocalCache" / "Roaming" / "Claude",
               local / "Claude-Data" / PLUGIN.lower()]
    for index, desktop in enumerate(layouts[:era + 1]):
        sessions = desktop / "claude-code-sessions" / "account" / "workspace"
        groups = desktop / "Local Storage" / "leveldb"
        sessions.mkdir(parents=True)
        groups.mkdir(parents=True)
        group = f"Windows group {index}"
        (groups / "000001.log").write_bytes(f'{{"id":"cg-1","name":"{group}"}}{{"code:local_a1":"cg-1"}}'.encode())
        for kind, local_id in (("desktop", "local_a1"), ("unrelated", "local_a2")):
            write_json(sessions / f"{local_id}.json", {"sessionId": local_id, "cliSessionId": marker + "-" + kind,
                                                     "cwd": str(workspace), "title": f"Windows {kind}"})
    return f"Windows group {era}"


def fingerprint(home):
    result = {}
    for file in home.rglob("*"):
        info = plain(file)
        result[file.relative_to(home).as_posix()] = (
            "dir" if stat.S_ISDIR(info.st_mode) else (sha(file), info.st_size, info.st_mtime_ns)
        )
    return result


def exercise(node, home, release, marker, era):
    group = seed(home, marker, era)
    original = fingerprint(home)
    system = os.environ["SystemRoot"]
    env = dict.fromkeys(("HOME", "USERPROFILE", "TEMP", "TMP", "TMPDIR", "OPENCLAW_HOME", "OPENCLAW_STATE_DIR"),
                        str(home))
    env.update(SystemRoot=system, WINDIR=system, PATH=str(node.parent),
               APPDATA=str(home / "AppData" / "Roaming"), LOCALAPPDATA=str(home / "AppData" / "Local"),
               OPENCLAW_CONFIG_PATH=str(home / "unused-config.json"), NODE_DISABLE_COMPILE_CACHE="1",
               OPENCLAW_NO_RESPAWN="1", NO_COLOR="1", CI="1")
    script = FIXTURE / "read.mjs"
    print(json.dumps({"stage": "read-synthetic-windows-profile", "layout": marker}), flush=True)
    result = subprocess.run([str(node), "--permission", "--max-old-space-size=256", "--no-warnings",
                             f"--allow-fs-read={release}", f"--allow-fs-read={home}", f"--allow-fs-read={script}",
                             str(script), str(release), str(home), marker, group], cwd=home, env=env,
                            stdin=subprocess.DEVNULL, timeout=25, capture_output=True, check=False,
                            creationflags=subprocess.CREATE_NO_WINDOW)
    require(fingerprint(home) == original, "catalog changed the synthetic profiles")
    require(result.returncode == 0, "packaged reader rejected the synthetic layout")
    proof = json.loads(result.stdout)
    require(proof.get("exactLocalClaudeCatalog") is True and proof.get("group") == group, "catalog evidence differs")
    print(json.dumps({**proof, "readonlyLayout": marker, "profileContentsAndTimesUnchanged": True}), flush=True)


def main():
    require(os.name == "nt" and FIXTURE.name == "native-claude-windows-profile-packaged-fixture",
            "unexpected fixture platform or location")
    release_arg, source, manifest = sys.argv[1:]
    require(re.fullmatch(r"[a-f0-9]{40}", source) and re.fullmatch(r"[a-f0-9]{64}", manifest), "invalid source pins")
    release = Path(release_arg)
    scratch = Path.cwd().resolve(strict=True)
    require(re.fullmatch(r"cc-claude-win-fixture-[a-f0-9]{32}", scratch.name) and not any(scratch.iterdir()),
            "use a fresh bounded fixture profile")
    plain(scratch)
    node = verify_release(release, source, manifest)
    for era, marker in enumerate(("roaming", "legacy-msix", "current-msix")):
        exercise(node, scratch / marker, release, marker, era)
    print(json.dumps({"exactWindowsClaudeProfileCatalog": True, "source": source, "layouts": 3,
                      "realProfilesOpened": 0, "nativeClientProcesses": 0, "externalRequests": 0}), flush=True)


if __name__ == "__main__":
    try:
        main()
    except (KeyError, OSError, TypeError, ValueError, tarfile.TarError, subprocess.TimeoutExpired) as error:
        print(f"Packaged Windows Claude profile check failed ({type(error).__name__}): {error.args[0] if type(error) is ValueError else 'inspect the stage'}",
              file=sys.stderr, flush=True)
        sys.exit(1)
