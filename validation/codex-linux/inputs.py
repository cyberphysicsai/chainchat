"""Admit signed-distribution commitments and prepare a synthetic local catalog."""

from datetime import datetime, timezone
from hashlib import file_digest
from importlib import util
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import sys
import tarfile
from uuid import UUID
from zipfile import ZipFile


SOURCE = "823e60fcb418a5edbb139d0f3b54ae087a865ac4"
TREE = "a2c96ada950c17413e00288c92b99230e95a2362"
PREVIEW = "Owned synthetic Codex catalog preview"
FORK_FILES = {
    "openclaw-2026.11.13.tgz": "d0fa84688c1ffa98e00c7c61792199b3a6c5ca8965e6e0bc2e93de449fc666bc",
    "openclaw-official.tgz": "2fae5b891a0bafa93fcd9b293d1ea09eaf282b099a44c2cfdbf0587ac169ce84",
}
PACKAGE_PINS = {
    "codex-2026.11.13.tgz": (
        "2b328d9a638bb6bbef6646fde355a8be5903801d04c4d38f9e2c863f2ac3eb3a395aa7b751375703757b71cb63f77f7fac8a679a7cd10e920d5a606b56a43207",
        202, 4409969,
    ),
    "smol-toml-1.9.1.tgz": (
        "8fb5b23dd7f4089a2eb4cccca0f2c5fdb5571ed299213f516f87867846d6c3c5f6b79a22ae33e0a4bf8ea5a10d66b20b61a5ea6309d51feaa053055b97ea5425",
        19, 140039,
    ),
}
CODEX_ARCHIVE = "a2342a8f7f68f088be30620ccfe9cb84162c93a6b56177855961cda3ed6be392"
CODEX_MEMBER = "codex-x86_64-unknown-linux-musl"


def verify(condition, label):
    if not condition:
        raise ValueError(label)


def hash_file(path, method="sha256"):
    with path.open("rb") as stream:
        return file_digest(stream, method).hexdigest()


def admit_fork_archive(path, output):
    verify(path.stat().st_size == 222665958 and
           hash_file(path) == "b115bfc750d5c56415e6bcc0b661beddfae7cd611cc352f1ac9f844eff099cab", "fork-artifact-pin")
    output.mkdir()
    with ZipFile(path) as archive:
        names = {*FORK_FILES, "combined-archive-receipt.json"}
        verify(len(archive.infolist()) == len(names) and set(archive.namelist()) == names, "fork-artifact-members")
        for name in names:
            member = archive.getinfo(name)
            verify(0 < member.file_size <= 225_000_000, "fork-member-size")
            with archive.open(member) as source, (output / name).open("xb") as target:
                shutil.copyfileobj(source, target)
    for name, expected in FORK_FILES.items():
        verify(hash_file(output / name) == expected, "fork-member-digest")
    receipt = json.loads((output / "combined-archive-receipt.json").read_text(encoding="utf-8"))
    verify(receipt["candidateSource"] == SOURCE and receipt["candidateTree"] == TREE and
           receipt["candidateSha256"] == FORK_FILES["openclaw-2026.11.13.tgz"] and
           receipt["officialReferenceSha256"] == FORK_FILES["openclaw-official.tgz"] and
           receipt["packagingChecksPassed"] is True, "fork-member-attestation")


def unpack_plugin(archive, destination):
    integrity, count, size = PACKAGE_PINS[archive.name]
    verify(hash_file(archive, "sha512") == integrity, "codex-plugin-package-digest")
    with tarfile.open(archive, "r:gz") as bundle:
        members = bundle.getmembers()
        verify(len(members) == count and sum(member.size for member in members) == size, "codex-plugin-package-size")
        for member in members:
            parts = PurePosixPath(member.name).parts
            verify(member.isfile() and len(parts) >= 2 and parts[0] == "package" and
                   "/".join(parts) == member.name and all(re.fullmatch(r"[\w@.-]+", part, re.ASCII) and
                   part not in (".", "..") for part in parts), "codex-plugin-package-member")
            target = destination.joinpath(*parts[1:])
            target.parent.mkdir(parents=True, exist_ok=True)
            with bundle.extractfile(member) as source, target.open("xb") as output:
                shutil.copyfileobj(source, output)


def unpack_codex(archive, binary):
    verify(archive.stat().st_size == 125369335 and hash_file(archive) == CODEX_ARCHIVE, "codex-linux-asset-pin")
    with tarfile.open(archive, "r:gz") as bundle:
        members = bundle.getmembers()
        verify(len(members) == 1 and members[0].name in {CODEX_MEMBER, f"./{CODEX_MEMBER}"} and
               members[0].isfile() and 0 < members[0].size <= 440_000_000, "codex-linux-binary-member")
        with bundle.extractfile(members[0]) as source, binary.open("xb") as output:
            shutil.copyfileobj(source, output)
        verify(binary.stat().st_size == members[0].size, "codex-linux-binary-size")
    with binary.open("rb") as stream:
        elf = stream.read(20)
    verify(elf[:6] == b"\x7fELF\x02\x01" and elf[18:20] == b"\x3e\x00", "codex-linux-elf")
    binary.chmod(0o555)
    return hash_file(binary)


def seed_rollout(home, workspace, day):
    thread = str(UUID(int=day, version=4))
    instant = datetime(2026, 11, day, 12, tzinfo=timezone.utc)
    timestamp = instant.isoformat(timespec="seconds").replace("+00:00", "Z")
    directory = home / "sessions" / instant.strftime("%Y/%m/%d")
    directory.mkdir(parents=True)
    path = directory / f"rollout-{instant:%Y-%m-%dT%H-%M-%S}-{thread}.jsonl"
    records = [
        ("session_meta", {"id": thread, "session_id": thread, "timestamp": timestamp, "cwd": str(workspace),
                          "originator": "codex", "cli_version": "0.172.0", "account_scoped": False,
                          "attached_thread": False, "source": "cli", "selected_capability_roots": [], "model_provider": "openai"}),
        ("response_item", {"type": "message", "role": "user", "content": [{"type": "input_text", "text": PREVIEW}]}),
        ("event_msg", {"type": "user_message", "message": PREVIEW, "kind": "plain"}),
    ]
    with path.open("x", encoding="utf-8", newline="\n") as output:
        for kind, payload in records:
            output.write(json.dumps({"timestamp": timestamp, "type": kind, "payload": payload}) + "\n")
    os.utime(path, (instant.timestamp(), instant.timestamp()))
    return {"id": thread, "path": str(path), "sha256": hash_file(path)}


def prepare(root, archives, host_pid):
    pid = str(host_pid)
    verify(pid.isascii() and pid.isdecimal() and int(pid) > 64 and Path(f"/proc/{pid}").is_dir(), "fixture-host-pid")
    writable = root / "state"
    probe = root / "probe"
    release = root / "install" / "releases" / "2.0.3"
    verify((root / "install" / "current").read_text(encoding="ascii").strip() == "2.0.3", "installed-release-identity")
    manifest_path = release / "release-manifest.json"
    manifest = json.loads(manifest_path.read_bytes())
    verify(manifest["source"] == SOURCE and manifest["openclaw"] == "2026.11.13", "installed-runtime-identity")
    verifier = release / "install.py"
    verify(hash_file(verifier) == manifest["files"]["install.py"], "stock-installer-verifier-identity")
    spec = util.spec_from_file_location("stock_installer", verifier)
    module = util.module_from_spec(spec)
    spec.loader.exec_module(module)
    module.verify_installed_openclaw(release, manifest)
    verify(hash_file(probe / "plugin-files.json") == "4c1f2417b340c2e54bad2be348884d2b101c4e01bdc95869feb8b1b53a56c028",
           "plugin-file-attestation-pin")
    native_archives = probe / "node_modules"
    unpack_plugin(archives / "codex-2026.11.13.tgz", native_archives / "@openclaw" / "codex")
    unpack_plugin(archives / "smol-toml-1.9.1.tgz", native_archives / "smol-toml")
    binary_sha = unpack_codex(archives / "codex-x86_64-unknown-linux-musl.tar.gz", probe / "codex")
    for name in ("codex-home", "home", "openclaw", "temp", "workspace", "xdg-config", "xdg-data", "xdg-cache"):
        (writable / name).mkdir()
    home, workspace = writable / "codex-home", writable / "workspace"
    config = home / "config.toml"
    config.write_text('approval_policy = "never"\nsandbox_mode = "read-only"\ncheck_for_update_on_startup = false\n'
                      'cli_auth_credentials_store = "file"\nmcp_oauth_credentials_store = "file"\n'
                      '\n[features]\ntool_suggest = false\nrecommended_plugins = false\n'
                      '\n[analytics]\nenabled = false\n\n[otel]\nexporter = "none"\nmetrics_exporter = "none"\n'
                      'trace_exporter = "none"\n', encoding="ascii")
    managed = home / "managed_config.toml"
    managed.write_bytes(b"")
    expected = [seed_rollout(home, workspace, day) for day in (22, 21)]
    native_env = {"LANG": "C.UTF-8", "PATH": "/usr/bin:/bin", "HOME": str(writable / "home"),
                  "XDG_CONFIG_HOME": str(writable / "xdg-config"), "XDG_DATA_HOME": str(writable / "xdg-data"),
                  "XDG_CACHE_HOME": str(writable / "xdg-cache"), "TMPDIR": str(writable / "temp"), "RUST_LOG": "warn",
                  "CODEX_HOME": str(home), "CODEX_APP_SERVER_MANAGED_CONFIG_PATH": str(managed),
                  "OPENCLAW_HOME": str(writable / "openclaw"), "OPENCLAW_STATE_DIR": str(writable / "openclaw")}
    node_env = {**native_env, "NO_COLOR": "1", "NODE_DISABLE_COMPILE_CACHE": "1", "OPENCLAW_NO_AUTO_UPDATE": "1",
                "OPENCLAW_CONFIG_PATH": str(writable / "openclaw" / "absent-config.json")}
    payload = {"nodeEnv": node_env, "nativeEnv": native_env, "preview": PREVIEW, "expected": expected,
               "releaseManifestSha256": hash_file(manifest_path), "codexSha256": binary_sha,
               "hostNamespaces": {name: os.readlink(f"/proc/self/ns/{name}")
                                  for name in ("net", "mnt", "pid", "ipc", "uts")},
               "hostPid": int(pid)}
    (probe / "plan.json").write_text(json.dumps(payload), encoding="utf-8")


def execute(root):
    verify(os.getuid() == 0 and re.fullmatch(r"/opt/cc-l43-codex\.[A-Za-z0-9]{8}", str(root)), "normal-exec-root")
    jail = root / "normal-node-jail"
    verify(jail.resolve(strict=True) == jail and jail.stat().st_uid == 0, "normal-exec-jail")
    verify(Path(jail / "proc/self/stat").read_bytes().startswith(b"1 "), "normal-exec-pid-one")
    for point in (jail, jail / "proc", jail / "proc/sys"):
        verify(os.statvfs(point).f_flag & os.ST_RDONLY, "normal-exec-readonly")
    identities = json.loads((jail / "fixture/preparation.json").read_bytes())
    uid, gid = identities["uid"], identities["gid"]
    verify(type(uid) is int and type(gid) is int and 1000 <= uid < 65535 and 1000 <= gid < 65535, "normal-exec-identity")
    plan = json.loads((root / "probe" / "plan.json").read_bytes())
    node_env = plan["nodeEnv"]
    fixed = {"LANG": "C.UTF-8", "PATH": "/usr/bin:/bin", "RUST_LOG": "warn", "NO_COLOR": "1",
             "NODE_DISABLE_COMPILE_CACHE": "1", "OPENCLAW_NO_AUTO_UPDATE": "1"}
    local = {"HOME": "home", "XDG_CONFIG_HOME": "xdg-config", "XDG_DATA_HOME": "xdg-data", "XDG_CACHE_HOME": "xdg-cache",
             "TMPDIR": "temp", "CODEX_HOME": "codex-home", "CODEX_APP_SERVER_MANAGED_CONFIG_PATH": "codex-home/managed_config.toml",
             "OPENCLAW_HOME": "openclaw", "OPENCLAW_STATE_DIR": "openclaw", "OPENCLAW_CONFIG_PATH": "openclaw/absent-config.json"}
    verify(node_env == fixed | {key: str(root / "state" / leaf) for key, leaf in local.items()}, "normal-exec-clean-environment")
    release = root / "install/releases/2.0.3"
    chroot = "/usr/sbin/chroot"
    os.execve(chroot, [chroot, str(jail), "/usr/bin/setpriv", "--reuid", str(uid), "--regid", str(gid), "--clear-groups",
                       "--no-new-privs", "--inh-caps=-all", "--ambient-caps=-all", "--bounding-set=-all",
                       "/fixture/normal-probe-guard", str(release / "node/bin/node"), str(root / "probe/catalog.mjs"),
                       str(release), str(root)], node_env)


def verify_unchanged(root):
    plan = json.loads((root / "probe" / "plan.json").read_bytes())
    verify(all(hash_file(Path(item["path"])) == item["sha256"] for item in plan["expected"]), "synthetic-rollouts-changed")
    verify(not any((root / "state" / "codex-home" / file).exists() for file in ("auth.json", ".credentials.json")),
           "unexpected-auth-file")
    verify(hash_file(root / "probe" / "codex") == plan["codexSha256"], "codex-linux-image-changed")
    print(json.dumps({"unchangedSyntheticRollouts": 2, "credentialFilesCreated": False,
                      "verifiedCodexLinuxX64Sha256": plan["codexSha256"]}))


def main():
    command = sys.argv[1]
    verify(len(sys.argv) == {"fork": 4, "prepare": 5, "execute": 3, "verify": 3}[command], "fixture-arguments")
    args = [Path(item).resolve(strict=command != "fork") for item in sys.argv[2:4]]
    if command == "prepare":
        args.append(sys.argv[4])
    handlers = {"fork": admit_fork_archive, "prepare": prepare, "execute": execute, "verify": verify_unchanged}
    handlers[command](*args)


if __name__ == "__main__":
    if sys.argv[1:2] == ["execute"]:
        try:
            main()
        except Exception:
            print('{"normalNamespaceFailed":"normal-exec"}', file=sys.stderr, flush=True)
            sys.exit(1)
    else:
        main()
