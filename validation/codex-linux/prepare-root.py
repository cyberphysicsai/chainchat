#!/usr/bin/env python3
"""Stage a minimal, independently attestable Ubuntu chroot."""

import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys

BRANCH = "refs/heads/codex-validation-native-l43-codex-linux-normal-823e60fc"
LOADER = "/lib64/ld-linux-x86-64.so.2"
FS_SAFE_ADDON = "fs-safe-native.node"
FS_SAFE_SHA256 = "c369c9dee394d38820605f7fc4012a70b10260065b93c7a4d9879cc9e3df7199"
GLIBC = {
    "ld-linux-x86-64.so.2", "libc.so.6", "libm.so.6", "libpthread.so.0",
    "libdl.so.2", "librt.so.1", "libresolv.so.2", "libutil.so.1",
}
PACKAGE_OWNERS = dict.fromkeys(GLIBC, "libc6") | {
    "libatomic.so.1": "libatomic1", "libgcc_s.so.1": "libgcc-s1", "libstdc++.so.6": "libstdc++6",
    "libcap-ng.so.0": "libcap-ng0", "libselinux.so.1": "libselinux1", "libpcre2-8.so.0": "libpcre2-8-0",
}
LIB_DIR = Path("/usr/lib/x86_64-linux-gnu")
HOST_ENV = {"PATH": "/usr/sbin:/usr/bin:/sbin:/bin", "LC_ALL": "C"}
SAFE_HOST_LIB = re.compile(r"/usr/lib/x86_64-linux-gnu/[A-Za-z0-9._+-]+")
SYNTHETIC_MACHINE = "65d21c1bcba0490484957575db942996"
SYNTHETIC_BOOT = "291b128f-20bd-43af-b32e-84f02a5c0989"
ELF_ROLES = {"node", "codex", "setpriv", "native-addon", "lib", "probe-guard"}


class ElfSourceOwnershipError(RuntimeError):
    def __init__(self, role, metadata, symlink):
        super().__init__("elf-source-owner")
        self.facts = {
            "role": role if role in ELF_ROLES else "unclassified",
            "regular": stat.S_ISREG(metadata.st_mode),
            "rootOwned": metadata.st_uid == 0,
            "setId": bool(metadata.st_mode & 0o6000),
            "groupWritable": bool(metadata.st_mode & 0o020),
            "otherWritable": bool(metadata.st_mode & 0o002),
            "symlink": symlink,
        }


def require(condition, stage):
    if not condition:
        raise RuntimeError(stage)


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def regular_root_file(path, stage, *, role=None):
    metadata = path.stat()
    acceptable = stat.S_ISREG(metadata.st_mode) and metadata.st_uid == 0 and metadata.st_mode & 0o6022 == 0
    if not acceptable and role is not None:
        raise ElfSourceOwnershipError(role, metadata, path.is_symlink())
    require(acceptable, stage)
    return metadata


def admit_scratch_addon(release):
    addon = release / "node_modules/@openclaw/fs-safe-linux-x64-gnu" / FS_SAFE_ADDON
    require(addon.resolve(strict=True) == addon, "native-addon-canonical-path")
    path_info = addon.lstat()
    require(stat.S_ISREG(path_info.st_mode) and path_info.st_uid == 0 and path_info.st_nlink == 1
            and path_info.st_mode & 0o6000 == 0, "native-addon-path-identity")
    descriptor = os.open(addon, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK)
    with os.fdopen(descriptor, "rb") as stream:
        opened = os.fstat(descriptor)
        require(os.path.samestat(path_info, opened) and opened.st_mode == path_info.st_mode
                and opened.st_uid == path_info.st_uid and opened.st_nlink == 1, "native-addon-descriptor-identity")
        require(hashlib.file_digest(stream, "sha256").hexdigest() == FS_SAFE_SHA256, "native-addon-member-digest")
        current = addon.lstat()
        require(os.path.samestat(opened, current) and current.st_mode == opened.st_mode
                and current.st_uid == 0 and current.st_nlink == 1, "native-addon-path-before-mode")
        old_mode = stat.S_IMODE(opened.st_mode)
        new_mode = old_mode & ~0o022
        if new_mode != old_mode:
            os.fchmod(descriptor, new_mode)
        stream.seek(0)
        require(hashlib.file_digest(stream, "sha256").hexdigest() == FS_SAFE_SHA256, "native-addon-mode-digest")
        updated = os.fstat(descriptor)
        require(os.path.samestat(opened, updated) and stat.S_ISREG(updated.st_mode)
                and updated.st_uid == 0 and updated.st_nlink == 1 and stat.S_IMODE(updated.st_mode) == new_mode,
                "native-addon-mode-identity")
        require(addon.resolve(strict=True) == addon, "native-addon-canonical-path-after-mode")
        strict = regular_root_file(addon, "elf-source-owner", role="native-addon")
        require(os.path.samestat(updated, strict) and os.path.samestat(updated, addon.lstat())
                and strict.st_mode == updated.st_mode and strict.st_nlink == 1,
                "native-addon-path-after-mode")
    print(json.dumps({"nativeAddonScratchModeNormalized": new_mode != old_mode, "nativeAddonStrictAdmission": True}))
    return addon


def scan_elf(image, role):
    regular_root_file(image, "elf-source-owner", role=role)
    check = subprocess.run(
        ["/usr/bin/readelf", "--wide", "--file-header", "--program-headers", "--dynamic", str(image)],
        env=HOST_ENV, capture_output=True, check=True, text=True, timeout=10,
    ).stdout
    return parse_elf(check)


def parse_elf(check):
    require(re.search(r"^\s*Class:\s+ELF64\s*$", check, re.M), "elf-width")
    require(re.search(r"^\s*Machine:\s+Advanced Micro Devices X86-64\s*$", check, re.M), "elf-machine")
    interpreter = re.findall(r"\[Requesting program interpreter: ([^\]]+)\]", check)
    require(interpreter in ([], [LOADER]), "elf-interpreter")
    require(len(interpreter) == len(re.findall(r"^\s*INTERP\s+0x", check, re.M)), "elf-interpreter-record")
    require(not re.search(r"\((?:AUDIT|DEPAUDIT|FILTER|AUXILIARY|RPATH|RUNPATH)\)", check),
            "dynamic-loader-override")
    libs = set(re.findall(r"\(NEEDED\).*?\[([^\]]+)\]", check))
    require(libs <= PACKAGE_OWNERS.keys(), "unrecognized-library")
    if interpreter:
        libs.add("ld-linux-x86-64.so.2")
    return libs


def install_file(source, target, stage, *, executable=False):
    regular_root_file(source, stage)
    require(not target.exists() and not target.is_symlink(), "duplicate-jail-file")
    target.parent.mkdir(mode=0o755, parents=True, exist_ok=True)
    with source.open("rb") as original, target.open("xb") as copy:
        shutil.copyfileobj(original, copy)
    target.chmod(0o555 if executable else 0o444)
    checksum = digest(target)
    require(checksum == digest(source), "jail-copy-digest")
    return checksum


def file_bytes(path, content):
    with path.open("xb") as stream:
        stream.write(content.encode("ascii"))
    path.chmod(0o444)


def package_owned(path, expected):
    aliases = [str(path)]
    if str(path).startswith("/usr/lib/"):
        aliases.append(str(path).removeprefix("/usr"))
    result = subprocess.run(
        ["/usr/bin/dpkg-query", "--search", *aliases],
        env=HOST_ENV, capture_output=True, text=True, timeout=10,
    )
    owners = set()
    for line in result.stdout.splitlines():
        owner, separator, member = line.partition(": ")
        if separator and member in aliases:
            require(Path(member).resolve(strict=True) == path, "package-path-alias")
            owners.add(owner.removesuffix(":amd64"))
    require(owners == {expected}, "host-package-owner")


def package_image(path):
    physical = path.resolve(strict=True)
    require(SAFE_HOST_LIB.fullmatch(str(physical)), "host-library-source")
    package_owned(physical, PACKAGE_OWNERS[path.name])
    # Exact Ubuntu libraries only. No host library directories, loader cache,
    # other host files or mount paths are copied into the jail.
    return physical


def stage_libs(jail, payloads):
    pending = set().union(*(scan_elf(image, role) for image, role in payloads))
    known = {}
    while pending:
        name = pending.pop()
        if name in known:
            continue
        image = package_image(LIB_DIR / name)
        known[name] = install_file(image, jail / "usr/lib/x86_64-linux-gnu" / name, "host-library-owner",
                                   executable=name == "ld-linux-x86-64.so.2")
        pending |= scan_elf(image, "lib") - known.keys()
    require("ld-linux-x86-64.so.2" in known, "glibc-loader-missing")
    (jail / "lib").symlink_to("usr/lib")
    (jail / "lib64").mkdir(mode=0o755)
    (jail / LOADER.removeprefix("/")).symlink_to("../usr/lib/x86_64-linux-gnu/ld-linux-x86-64.so.2")
    return known


def verify_existing_fixture(root, uid, gid):
    match = re.fullmatch(r"/opt/cc-l43-codex\.[A-Za-z0-9]{8}", str(root))
    require(match and root.resolve(strict=True) == root and root.stat().st_uid == 0, "fixture-root")
    require(1000 <= uid < 65535 and 1000 <= gid < 65535, "fixture-identity")
    own_state = root / "state"
    require(own_state.resolve(strict=True) == own_state and own_state.stat().st_uid == uid
            and own_state.stat().st_gid == gid and own_state.stat().st_mode & 0o077 == 0, "fixture-state")
    for immutable in (root / "install", root / "probe"):
        require(immutable.resolve(strict=True) == immutable and immutable.stat().st_uid == 0
                and immutable.stat().st_mode & 0o022 == 0, "fixture-tree-owner")
    release = root / "install/releases/2.0.3"
    plan = json.loads((root / "probe/plan.json").read_bytes())
    require(digest(release / "release-manifest.json") == plan["releaseManifestSha256"], "release-identity")
    require(digest(root / "probe/codex") == plan["codexSha256"], "codex-identity")
    return release


def prepare(root, uid, gid):
    release = verify_existing_fixture(root, uid, gid)
    os.umask(0o022)
    jail = root / "normal-node-jail"
    jail.mkdir(mode=0o755)
    for part in ("etc", "dev", "proc", "tmp", "run", "home", "root", "usr/bin", "fixture/proc-sys/kernel/random",
                 "var/lib"):
        (jail / part).mkdir(mode=0o755, parents=True, exist_ok=True)
    for leaf in ("install/releases/2.0.3", "probe", "state"):
        (jail / str(root).removeprefix("/") / leaf).mkdir(mode=0o755, parents=True, exist_ok=True)
    files = {
        "passwd": f"root:x:0:0:root:/root:/bin/false\nfixture:x:{uid}:{gid}:fixture:{root}/state/home:/bin/false\n",
        "group": f"root:x:0:\nfixture:x:{gid}:\n",
        "nsswitch.conf": "passwd: files\ngroup: files\nshadow: files\nhosts: files\n",
        "hosts": "127.0.0.1 localhost\n::1 localhost\n",
        "machine-id": SYNTHETIC_MACHINE + "\n",
    }
    for name, content in files.items():
        file_bytes(jail / "etc" / name, content)
    file_bytes(jail / "fixture/proc-sys/kernel/random/boot_id", SYNTHETIC_BOOT + "\n")
    file_bytes(jail / "fixture/empty", "")
    for name in ("null", "zero", "random", "urandom"):
        file_bytes(jail / "dev" / name, "")
    setpriv = Path("/usr/bin/setpriv")
    require(setpriv.resolve(strict=True) == setpriv, "setpriv-source")
    package_owned(setpriv, "util-linux")
    setpriv_sha = install_file(setpriv, jail / "usr/bin/setpriv", "setpriv-owner", executable=True)
    node = release / "node/bin/node"
    native = release / "node_modules/@openclaw/fs-safe-linux-x64-gnu"
    require(native.is_dir() and native.resolve(strict=True).is_relative_to(release), "native-addon-package")
    addon_package = json.loads((native / "package.json").read_bytes())
    require(addon_package["name"] == "@openclaw/fs-safe-linux-x64-gnu" and addon_package["version"] == "0.27.1",
            "native-addon-identity")
    addon = admit_scratch_addon(release)
    guard = root / "probe/normal-probe-guard"
    require(guard.resolve(strict=True) == guard and not scan_elf(guard, "probe-guard"), "guard-not-static")
    guard_sha = install_file(guard, jail / "fixture/normal-probe-guard", "guard-owner", executable=True)
    libs = stage_libs(jail, [(node, "node"), (root / "probe/codex", "codex"), (setpriv, "setpriv"), (addon, "native-addon")])
    receipt = {
        "setprivSha256": setpriv_sha, "readOnlyOsLibraries": libs,
        "syntheticEtcFiles": {name: digest(jail / "etc" / name) for name in files},
        "syntheticBootIdFileSha256": digest(jail / "fixture/proc-sys/kernel/random/boot_id"),
        "nativeAddonSha256": FS_SAFE_SHA256, "installedNodeSha256": digest(node),
        "guardSha256": guard_sha, "nativeAddonMember": FS_SAFE_ADDON,
        "rootDevice": str(jail.stat().st_dev), "rootInode": str(jail.stat().st_ino),
        "uid": uid, "gid": gid,
    }
    file_bytes(jail / "fixture/preparation.json", json.dumps(receipt, sort_keys=True) + "\n")
    # The prelaunch mount receipt must independently prove this root and each
    # immutable subtree is read-only. File modes alone are insufficient.
    print(json.dumps({"rootPreparation": True, "libraryCount": len(libs), "syntheticEtcFileCount": len(files)}))


def main():
    # The outer owner validates the protected Actions identity before sudo and
    # passes only the exact fixture ref into this root-owned preparation call.
    require(os.getuid() == 0 and len(sys.argv) == 5 and sys.argv[4] == BRANCH, "hosted-preparation-admission")
    prepare(Path(sys.argv[1]), int(sys.argv[2]), int(sys.argv[3]))


if __name__ == "__main__":
    try:
        main()
    except ElfSourceOwnershipError as error:
        print(json.dumps({"rootPreparation": False, "stage": str(error), "elfSource": error.facts}))
        sys.exit(1)
    except RuntimeError as error:
        print(json.dumps({"rootPreparation": False, "stage": str(error)}))
        sys.exit(1)
    except Exception:
        print('{"rootPreparation":false,"stage":"preparation-error"}')
        sys.exit(1)
