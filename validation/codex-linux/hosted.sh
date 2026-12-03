#!/bin/bash
# Disposable GitHub-hosted scope only. Build, install and proof are separate steps.
set -euo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin LANG=C.UTF-8
umask 077
branch=refs/heads/codex-validation-native-l43-codex-linux-normal-823e60fc

check_root() {
  [[ $root =~ ^/opt/cc-l43-codex\.[[:alnum:]]{8}$ && -d $root && ! -L $root &&
     $(stat -c '%u:%g' "$root") == 0:0 && $(realpath -e "$root") == "$root" ]]
}

root_owned_path() {
  [[ $(realpath -e -- "$1") == "$1" && $(stat -c '%u' -- "$1") == 0 && ! -L $1 ]]
}

bind_private() {
  local source=$1 target=$2 options=$3
  [[ $target == "$jail/"* && $(realpath -e -- "$target") == "$target" && ! -L $target ]]
  /usr/bin/mount --bind -- "$source" "$target"
  /usr/bin/mount -o "remount,bind,$options" -- "$target"
}

if [[ ${1:-} == --mount-root || ${1:-} == --namespace ]]; then
  stage=namespace-arguments
  trap 'printf "{\"normalNamespaceFailed\":\"%s\"}\n" "$stage" >&2' ERR
  [[ $# == 11 && $(id -u) == 0 ]]
  root=$2 unit=$3 uid=$4 gid=$5
  check_root
  [[ $unit == "cc-codex-${root##*.}-probe" && $uid =~ ^[1-9][0-9]{3,4}$ && $gid =~ ^[1-9][0-9]{3,4}$ &&
     $uid -lt 65535 && $gid -lt 65535 && $(stat -c '%u:%g:%a' -- "$root/state") == "$uid:$gid:700" ]]
  jail="$root/normal-node-jail"
  release="$root/install/releases/2.0.3"
  for item in "$jail" "$release" "$root/probe"; do
    [[ -d $item ]]
    root_owned_path "$item"
  done
  stage=namespace-identities
  expected=("${@:6:5}")
  outside_pid=${11}
  [[ $outside_pid =~ ^[0-9]+$ && $outside_pid -gt 64 && -d /proc/$outside_pid ]]
  index=0
  for kind in net mnt pid ipc uts; do
    [[ ${expected[index]} =~ ^$kind:\[[0-9]+\]$ &&
       $(readlink -- "/proc/$outside_pid/ns/$kind") == "${expected[index]}" ]]
    local_namespace=$(readlink -- "/proc/self/ns/$kind")
    [[ $local_namespace =~ ^$kind:\[[0-9]+\]$ ]]
    if [[ $1 == --mount-root && $kind == pid ]]; then
      [[ $local_namespace == "${expected[index]}" ]]
    else
      [[ $local_namespace != "${expected[index]}" ]]
    fi
    index=$((index + 1))
  done
  stage=cgroup-limits
  [[ $(awk -F: '$1==0 {print $3}' /proc/self/cgroup) == "/system.slice/$unit.service" ]]
  group_path="/sys/fs/cgroup/system.slice/$unit.service"
  [[ $(< "$group_path/memory.max") == 1073741824 && $(< "$group_path/memory.swap.max") == 0 &&
     $(< "$group_path/pids.max") == 64 ]]
  if [[ $1 == --mount-root ]]; then
    stage=network-disconnected
    [[ $(ip -o link show | awk -F ': ' '{print $2}') == lo ]]
    ip link set lo down
    [[ -z $(ip -o link show up) && -z $(ip route show default) && -z $(ip -6 route show default) ]]
    /usr/bin/hostname chainchat-fixture
    stage=mount-root
    [[ $(findmnt --target "$jail" --noheadings --output PROPAGATION) == private &&
       -z $(findmnt --list --noheadings --output TARGET | awk -v p="$jail/" 'index($0,p)==1') ]]
    /usr/bin/mount --bind -- "$jail" "$jail"
    /usr/bin/mount -o remount,bind,ro,nosuid,nodev -- "$jail"
    # Mount proc after the root bind so the bind cannot hide the new procfs.
    exec /usr/bin/unshare --mount --propagation private --pid --fork --kill-child --mount-proc="$jail/proc" \
      /bin/bash "$root/probe/hosted.sh" --namespace "${@:2}"
  fi
  stage=proc-isolation
  [[ $$ == 1 && $(readlink -- "$jail/proc/1/ns/pid") == "$(readlink -- /proc/self/ns/pid)" &&
     $(findmnt --target "$jail/proc" --noheadings --output PROPAGATION) == private &&
     $(findmnt --target "$jail/proc" --noheadings --output FSTYPE) == proc ]]
  /usr/bin/mount -o remount,bind,ro,nosuid,nodev,noexec -- "$jail/proc"
  root_owned_path "$jail/fixture/proc-sys"
  root_owned_path "$jail/fixture/empty"
  bind_private "$jail/fixture/proc-sys" "$jail/proc/sys" ro,nosuid,nodev,noexec
  for file in kcore keys timer_list sysrq-trigger kallsyms iomem ioports; do
    bind_private "$jail/fixture/empty" "$jail/proc/$file" ro,nosuid,nodev,noexec
  done
  stage=owned-mounts
  for source in "$release" "$root/probe" "$root/state"; do
    [[ $(realpath -e -- "$source") == "$source" ]]
    [[ -z $(findmnt --list --noheadings --output TARGET | awk -v p="$source/" 'index($0,p)==1') ]]
  done
  bind_private "$release" "$jail$release" ro,nosuid,nodev
  bind_private "$root/probe" "$jail$root/probe" ro,nosuid,nodev
  bind_private "$root/state" "$jail$root/state" rw,nosuid,nodev,noexec
  stage=pseudo-devices
  for pair in null:3 zero:5 random:8 urandom:9; do
    endpoint=/dev/${pair%:*}
    [[ -c $endpoint && ! -L $endpoint && $(stat -c '%t:%T' -- "$endpoint") == "1:${pair#*:}" ]]
    bind_private "$endpoint" "$jail$endpoint" ro,nosuid,dev,noexec
  done
  stage=normal-exec
  printf '%s\n' '{"privateNetwork":true,"externalInterfaces":0,"loopbackUp":false,"privatePidNamespace":true,"privateRuntimeEmpty":true,"installedAndProbeBytesReadOnly":true,"memoryLimitMiB":1024,"processLimit":64}'
  exec /usr/bin/python3 -I -B "$root/probe/inputs.py" execute "$root"
fi

[[ $# == 3 && ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted &&
   ${RUNNER_OS:-} == Linux && ${RUNNER_ARCH:-} == X64 && ${GITHUB_REPOSITORY:-} == cyberphysicsai/chainchat &&
   ${GITHUB_REF:-} == "$branch" && $(id -u) -ge 1000 ]]
[[ $(uname -m) == x86_64 && $(stat -fc %T /sys/fs/cgroup) == cgroup2fs && $(cat /proc/1/comm) == systemd ]]
grep -qx 'VERSION_ID="24.04"' /usr/lib/os-release
for bin in sudo ip setpriv unshare systemd-run findmnt tar gcc readelf dpkg-query; do command -v "$bin" > /dev/null; done
sudo -n true
installer_dir=$(realpath -e "$1")
downloads=$(realpath -e "$2")
fixture=$(realpath -e "$3")
runner_temp=$(realpath -e "${RUNNER_TEMP:?}")
[[ $installer_dir == "$runner_temp/cc-l43-linux-installer" && $downloads == "$runner_temp/cc-l43-linux-downloads" &&
   $fixture == "$(realpath -e "${GITHUB_WORKSPACE:?}")/distribution/validation/codex-linux" &&
   $(realpath -e "$0") == "$fixture/hosted.sh" && $$ -gt 64 ]]
host_namespaces=()
for kind in net mnt pid ipc uts; do
  initial=$(readlink -- "/proc/$$/ns/$kind")
  [[ $initial =~ ^$kind:\[[0-9]+\]$ ]]
  host_namespaces+=("$initial")
done

root=$(sudo -n mktemp -d /opt/cc-l43-codex.XXXXXXXX)
check_root
account=cccdx${root##*.}
account=${account,,}
prefix=cc-codex-${root##*.}
created=false
guard_build=

cleanup() {
  local outcome=$? teardown=0 phase members
  trap - EXIT
  for phase in install probe; do
    sudo -n systemctl stop "$prefix-$phase.service" > /dev/null 2>&1 || true
    members=/sys/fs/cgroup/system.slice/$prefix-$phase.service/cgroup.events
    if [[ -r $members ]] && grep -Fxq 'populated 1' "$members"; then teardown=1; fi
  done
  if $created; then
    sudo -n userdel "$account" || teardown=1
    if getent group "$account" >/dev/null; then sudo -n groupdel "$account" || teardown=1; fi
  fi
  if check_root; then sudo -n rm -rf --one-file-system -- "$root" || teardown=1; fi
  if [[ -n $guard_build && $guard_build == "$runner_temp/"cc-l43-normal-guard.* &&
        $(realpath -e -- "$guard_build") == "$guard_build" ]]; then
    rm -f -- "$guard_build/normal-probe-guard" || teardown=1
    rmdir -- "$guard_build" || teardown=1
  fi
  [[ ! -e $root ]] || teardown=1
  if getent passwd "$account" >/dev/null; then teardown=1; fi
  printf 'Hosted Linux cleanup status=%s\n' "$teardown"
  if [[ $teardown != 0 ]]; then exit 1; fi
  exit "$outcome"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
guard_build=$(mktemp -d "$runner_temp/cc-l43-normal-guard.XXXXXXXX")
/usr/bin/gcc -std=c11 -O2 -static -Wall -Wextra -Werror -o "$guard_build/normal-probe-guard" "$fixture/probe-guard.c"
if getent passwd "$account" >/dev/null || getent group "$account" >/dev/null; then exit 1; fi
sudo -n chmod 0755 "$root"
sudo -n useradd --user-group --no-create-home --home-dir "$root/install-home" --shell /usr/sbin/nologin "$account"
created=true
sudo -n install -d -m 0755 "$root/probe" "$root/assets"
sudo -n install -d -m 0700 -o "$account" -g "$account" "$root/install" "$root/install-home" "$root/install-cache"
sudo -n install -d -m 0755 "$root/state"
for file in catalog.mjs inputs.py plugin-files.json prepare-root.py preflight.mjs; do
  sudo -n install -m 0644 "$fixture/$file" "$root/probe/$file"
done
sudo -n install -m 0555 "$guard_build/normal-probe-guard" "$root/probe/normal-probe-guard"
sudo -n install -m 0644 "$fixture/hosted.sh" "$root/probe/hosted.sh"
installer=CypherTempre-ChainChat-Setup-2.0.3-linux.tar.gz
(cd "$installer_dir" && sha256sum --check SHA256SUMS)
sudo -n tar -xzf "$installer_dir/$installer" --no-same-owner -C "$root/assets"
setup="$root/assets/Install ChainChat.sh"
[[ -f $setup && ! -L $setup ]]
sudo -n systemd-run --unit="$prefix-install" --wait --pipe --collect --service-type=exec \
  -p "User=$account" -p NoNewPrivileges=yes -p PrivateTmp=yes -p MemoryMax=2048M -p MemorySwapMax=0 \
  -p TasksMax=256 -p RuntimeMaxSec=18min -p TimeoutStopSec=10s -p KillMode=control-group \
  /usr/bin/env -i PATH=/usr/sbin:/usr/bin:/sbin:/bin LANG=C.UTF-8 HOME="$root/install-home" \
  /bin/bash "$setup" --quiet --no-launch --install-root "$root/install" --cache-dir "$root/install-cache"

# Immutable package data after install. Prepare only synthetic writable state.
sudo -n /usr/bin/python3 -I -B "$root/probe/inputs.py" prepare "$root" "$downloads" "$$"
sudo -n chown -Rh "root:$account" "$root/install" "$root/probe"
sudo -n chmod -R g+rX "$root/install" "$root/probe"
sudo -n rm -rf --one-file-system -- "$root/install-home" "$root/install-cache"
sudo -n chown -R "$account:$account" "$root/state"
sudo -n chmod 0700 "$root/state"
uid=$(id -u "$account")
gid=$(id -g "$account")
sudo -n /usr/bin/python3 -I -B "$root/probe/prepare-root.py" "$root" "$uid" "$gid" "$branch"

/usr/bin/python3 -I -B "$fixture/collect-native.py" "$root" "$uid" "$gid" "${host_namespaces[@]}" "$$"
sudo -n /usr/bin/python3 -I -B "$root/probe/inputs.py" verify "$root"
