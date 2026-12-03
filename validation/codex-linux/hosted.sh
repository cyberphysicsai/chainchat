#!/bin/bash
# Disposable GitHub-hosted scope only. Build, install and proof are separate steps.
set -euo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin LANG=C.UTF-8
umask 077

check_root() {
  [[ $root =~ ^/opt/cc-l43-codex\.[[:alnum:]]{8}$ && -d $root && ! -L $root &&
     $(stat -c '%u:%g' "$root") == 0:0 && $(realpath -e "$root") == "$root" ]]
}

if [[ ${1:-} == --namespace ]]; then
  stage=namespace-arguments
  trap 'printf "Hosted sandbox check failed at %s\n" "$stage" >&2' ERR
  [[ $# == 6 && $(id -u) == 0 ]]
  root=$2 account=$3 unit=$4 host_net=$5 host_pid=$6
  check_root
  stage=namespace-identities
  [[ $(readlink /proc/self/ns/net) != "$host_net" && $(readlink /proc/self/ns/pid) != "$host_pid" ]]
  stage=cgroup-limits
  [[ $(awk -F: '$1==0 {print $3}' /proc/self/cgroup) == "/system.slice/$unit.service" ]]
  group_path="/sys/fs/cgroup/system.slice/$unit.service"
  [[ $(< "$group_path/memory.max") == 1073741824 && $(< "$group_path/memory.swap.max") == 0 &&
     $(< "$group_path/pids.max") == 64 ]]
  stage=network-disconnected
  [[ $(ip -o link show | awk -F ': ' '{print $2}') == lo ]]
  ip link set lo down
  [[ -z $(ip -o link show up) && -z $(ip route show default) && -z $(ip -6 route show default) ]]
  stage=immutable-mounts
  [[ $(findmnt --mountpoint /run --noheadings --output FSTYPE) == tmpfs &&
     ! -S /run/docker.sock && ! -S /run/dbus/system_bus_socket && ! -S /run/systemd/private ]]
  for immutable in /run "$root/install" "$root/probe"; do
    findmnt --target "$immutable" --noheadings --output options | grep -Eq '(^|,)ro(,|$)'
  done
  stage=unprivileged-identity
  [[ $(id -u "$account") -ge 1000 && $(id -g "$account") -ge 1000 ]]
  printf '%s\n' '{"privateNetwork":true,"externalInterfaces":0,"loopbackUp":false,"privatePidNamespace":true,"privateRuntimeTmpfs":true,"installedAndProbeBytesReadOnly":true,"memoryLimitMiB":1024,"processLimit":64}'
  exec /usr/bin/setpriv --reuid "$account" --regid "$account" --clear-groups --no-new-privs \
    --inh-caps=-all --ambient-caps=-all --bounding-set=-all \
    /usr/bin/python3 -I -B "$root/probe/inputs.py" execute "$root"
fi

[[ $# == 3 && ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted &&
   ${RUNNER_OS:-} == Linux && ${RUNNER_ARCH:-} == X64 && ${GITHUB_REPOSITORY:-} == cyberphysicsai/chainchat &&
   ${GITHUB_REF:-} == refs/heads/codex-validation-native-l43-codex-linux-823e60fc && $(id -u) -ge 1000 ]]
[[ $(uname -m) == x86_64 && $(stat -fc %T /sys/fs/cgroup) == cgroup2fs && $(cat /proc/1/comm) == systemd ]]
grep -qx 'VERSION_ID="24.04"' /etc/os-release
for bin in sudo ip setpriv unshare systemd-run findmnt tar; do command -v "$bin" > /dev/null; done
sudo -n true
installer_dir=$(realpath -e "$1")
downloads=$(realpath -e "$2")
fixture=$(realpath -e "$3")
runner_temp=$(realpath -e "${RUNNER_TEMP:?}")
[[ $installer_dir == "$runner_temp/cc-l43-linux-installer" && $downloads == "$runner_temp/cc-l43-linux-downloads" &&
   $(realpath -e "$0") == "$fixture/hosted.sh" ]]

root=$(sudo -n mktemp -d /opt/cc-l43-codex.XXXXXXXX)
check_root
account=cccdx${root##*.}
account=${account,,}
prefix=cc-codex-${root##*.}
created=false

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
  [[ ! -e $root ]] || teardown=1
  if getent passwd "$account" >/dev/null; then teardown=1; fi
  printf 'Hosted Linux cleanup status=%s\n' "$teardown"
  if [[ $teardown != 0 ]]; then exit 1; fi
  exit "$outcome"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
if getent passwd "$account" >/dev/null || getent group "$account" >/dev/null; then exit 1; fi
sudo -n chmod 0755 "$root"
sudo -n useradd --user-group --no-create-home --home-dir "$root/install-home" --shell /usr/sbin/nologin "$account"
created=true
sudo -n install -d -m 0755 "$root/probe" "$root/assets"
sudo -n install -d -m 0700 -o "$account" -g "$account" "$root/install" "$root/install-home" "$root/install-cache"
sudo -n install -d -m 0755 "$root/state"
for file in hosted.sh catalog.mjs inputs.py plugin-files.json; do
  sudo -n install -m 0644 "$fixture/$file" "$root/probe/$file"
done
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
sudo -n /usr/bin/python3 -I -B "$root/probe/inputs.py" prepare "$root" "$downloads"
sudo -n chown -Rh "root:$account" "$root/install" "$root/probe"
sudo -n chmod -R g+rX "$root/install" "$root/probe"
sudo -n rm -rf --one-file-system -- "$root/install-home" "$root/install-cache"
sudo -n chown -R "$account:$account" "$root/state"
sudo -n chmod 0700 "$root/state"
host_net=$(readlink /proc/self/ns/net)
host_pid=$(readlink /proc/self/ns/pid)

/usr/bin/python3 -I -B "$fixture/collect-native.py" "$root" \
  /usr/bin/sudo -n systemd-run --unit="$prefix-probe" --wait --pipe --collect --service-type=exec \
  -p PrivateNetwork=yes -p PrivateTmp=yes -p PrivateDevices=yes -p ProtectSystem=strict -p ProtectHome=yes \
  -p 'TemporaryFileSystem=/run:ro,nosuid,nodev,noexec,size=8M' -p "ReadWritePaths=$root/state" -p NoNewPrivileges=yes \
  -p 'RestrictAddressFamilies=AF_UNIX AF_NETLINK' -p MemoryMax=1024M -p MemorySwapMax=0 -p TasksMax=64 \
  -p RuntimeMaxSec=150s -p TimeoutStopSec=10s -p KillMode=control-group \
  /usr/bin/env -i PATH=/usr/sbin:/usr/bin:/sbin:/bin LANG=C.UTF-8 \
  /usr/bin/unshare --mount --pid --fork --mount-proc --kill-child \
  /bin/bash "$root/probe/hosted.sh" --namespace "$root" "$account" "$prefix-probe" "$host_net" "$host_pid"
sudo -n /usr/bin/python3 -I -B "$root/probe/inputs.py" verify "$root"
