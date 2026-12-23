#!/usr/bin/env bash
# 仅为当前用户安装。服务复用已保存的配对，发布包与 systemd 配置均不含令牌。
set -Eeuo pipefail
umask 077
export LC_ALL=C
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
src=$(pwd -P)
name=livis-maus.service
tag='# Managed by livis-maus installer v1'
base="$HOME/.local/share/livis-maus"
units="$HOME/.config/systemd/user"
unit="$units/$name"
user=$(id -un)
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"

fail() { printf '[DEPLOY] ERROR %s\n' "$1" >&2; exit "${2:-1}"; }
ctl() { systemctl --user "$@"; }
prop() { ctl show "$name" --property="$1" --value 2>/dev/null || :; }
active() { ctl is-active "$name" 2>/dev/null || :; }
enabled() { ctl is-enabled "$name" 2>/dev/null || :; }
linger() { loginctl show-user "$user" --property=Linger --value 2>/dev/null || :; }
is_managed() {
  [[ -f $1 && ! -L $1 && -O $1 ]] && grep -Fqx -- "$tag" "$1"
}
# 避免向 unit 注入控制符、systemd 说明符和环境变量。路径用绝对值，适配 nvm。
safe_path() { [[ $1 == /* && $1 =~ ^/[a-zA-Z0-9_@./+,\ -]+$ ]]; }
for bin in node openmausbot systemctl loginctl flock sha256sum; do
  type -P "$bin" >/dev/null || fail "缺少 $bin，请使用已完成登录和配对的账号。"
done
node=$(type -P node)
cli=$(type -P openmausbot)
safe_path "$HOME" && safe_path "$node" && safe_path "$cli" || fail '请检查 HOME、node 和 openmausbot 的绝对路径。'
[[ -d $HOME/.livis-maus && -O $HOME/.livis-maus && ! -L $HOME/.livis-maus ]] ||
  fail '找不到安全的 ~/.livis-maus 目录。请先按 README 完成登录和配对。'
[[ -f service.mjs && -d src && -f vendor/ws/LICENSE && -f LICENSE && -f THIRD_PARTY_NOTICES.md && -f uninstall.sh ]] ||
  fail '部署包不完整，请核对项目文件。'
[[ -f config/cli.json && ! -L config/cli.json && ! -L config ]] ||
  fail '请先按 README 创建本地 config/cli.json 文件。'
# Jev 会把最近两次提问的短文本发送给第三方，须在安装时显式启用。
use_jev=${LIVIS_USE_JEV:-0}
[[ $use_jev == 0 || $use_jev == 1 ]] || fail 'LIVIS_USE_JEV 只接受 0 或 1。'
mkdir -p -- "$base" "$units"
[[ -d $base && ! -L $base && -O $base && -d $units && -O $units ]] || fail '部署目录不属于当前用户。'
[[ ! -L $base/deploy.lock ]] || fail '部署锁路径异常。'
exec 9>>"$base/deploy.lock"
flock -n 9 || fail '其他部署或停用操作正在运行。'
if [[ -e $base/uninstall.sh || -L $base/uninstall.sh ]]; then
  is_managed "$base/uninstall.sh" || fail '发现非本项目的停用脚本，未覆盖。'
fi
[[ ! -L $base/releases && ! -L $base/backups ]] || fail '版本目录或备份目录异常。'
mkdir -p -- "$base/releases" "$base/backups"
# 不覆盖同名单元、手工扩展配置、别名、失效软链接或其他服务路径。
before=0
if [[ -e $unit || -L $unit ]]; then
  is_managed "$unit" || fail '已存在同名手工服务，请先核对，未覆盖。'
  before=1
fi
loaded=$(prop LoadState)
fragment=$(prop FragmentPath)
if [[ $loaded == not-found ]]; then
  [[ -z $fragment ]] || fail '用户服务路径冲突。'
elif [[ $loaded == loaded && $fragment == "$unit" && $before == 1 ]]; then
  :
elif [[ -z $loaded ]]; then
  fail '无法访问 systemd 用户会话。请登录同一用户后重试。'
else
  fail '发现冲突的 systemd 单元，请先核对。'
fi
[[ -z $(prop DropInPaths) && ! -e $unit.d ]] || fail '同名服务存在额外设置，未覆盖。'
previous_active=$(active)
previous_enabled=$(enabled)
stage= tmpunit= helper= backup=
switched=0
stopped=0
rollback() {
  local result=$?
  trap - EXIT INT TERM HUP
  set +e
  if (( result != 0 && (switched || stopped) )); then
    local ok=1
    if (( switched )); then
      if [[ $(prop FragmentPath) == "$unit" ]]; then
        ctl stop "$name" >/dev/null 2>&1 || ok=0
        if [[ $previous_enabled != enabled ]]; then ctl disable "$name" >/dev/null 2>&1 || ok=0; fi
      fi
      if (( before )); then
        cp -- "$backup" "$unit" || ok=0
      elif is_managed "$unit"; then
        rm -- "$unit" || ok=0
      fi
      ctl daemon-reload || ok=0
      if [[ $previous_enabled == enabled ]]; then ctl enable "$name" >/dev/null 2>&1 || ok=0; fi
    fi
    if [[ $previous_active == active || $previous_active == activating ]]; then ctl start "$name" || ok=0; fi
    if (( ok )); then echo '[DEPLOY] ROLLBACK 已恢复原服务状态，未删除登录和配对。' >&2
    else echo '[DEPLOY] ROLLBACK-INCOMPLETE 请核对用户服务和本地备份。' >&2; fi
  fi
  if [[ -n $stage && $stage == "$base/releases/.build."* ]]; then rm -rf -- "$stage"; fi
  if [[ -n $tmpunit ]]; then rm -f -- "$tmpunit"; fi
  if [[ -n $helper ]]; then rm -f -- "$helper"; fi
  exit "$result"
}
trap rollback EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP

stage=$(mktemp -d "$base/releases/.build.XXXXXXXX")
mkdir "$stage/config" "$stage/src" "$stage/vendor"
cp -- "$src/service.mjs" "$src/LICENSE" "$src/THIRD_PARTY_NOTICES.md" "$src/uninstall.sh" "$stage/"
cp -- "$src"/src/{auth,bridge,config,conversations,engine,jev,maus,state}.mjs "$stage/src/"
cp -R -- "$src/vendor/ws" "$stage/vendor/"
cp -- "$src/config/cli.json" "$stage/config/"
chmod 600 "$stage/config/cli.json"
[[ -z $(find "$stage" -type l -print -quit) ]] || fail '发布包中含有软链接。'
chmod 700 "$stage/uninstall.sh"
"$node" --check "$stage/service.mjs" || fail 'Node 语法检查失败。'
# 文件清单相同即复用版本。正在工作的同一版本不会被重复停止。
digest=$(cd "$stage" && find . -type f -print0 | sort -z | xargs -0 sha256sum | sha256sum)
release="$base/releases/${digest%% *}"
if [[ -e $release || -L $release ]]; then
  [[ -O $release && -d $release && ! -L $release ]] && diff -qr --no-dereference "$release" "$stage" >/dev/null ||
    fail '已安装的同一版本内容发生变化，未覆盖。'
else
  mv -T -- "$stage" "$release"
  stage=
fi
# 只提供运行所需目录，不导入交互会话的令牌或凭据。
runpath="${node%/*}:${cli%/*}:/usr/local/bin:/usr/bin:/bin"
tmpunit=$(mktemp "$units/.livis-maus.XXXXXXXX")
cat >"$tmpunit" <<UNIT
$tag
[Unit]
Description=Livis to OpenMausBot
After=network-online.target
StartLimitIntervalSec=0

[Service]
Type=exec
WorkingDirectory=$release
Environment="PATH=$runpath"
Environment="HOME=$HOME"
Environment="LIVIS_USE_JEV=$use_jev"
ExecStart="$node" "$release/service.mjs" start "$cli"
UMask=0077
NoNewPrivileges=yes
LimitCORE=0
Restart=always
RestartSec=10s
RestartPreventExitStatus=78
KillMode=mixed
TimeoutStopSec=35s
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=default.target
UNIT

same=0
if (( before )) && cmp -s "$tmpunit" "$unit" && [[ $previous_active == active ]]; then
  same=1
fi
if (( ! same )); then
  if (( before )); then
    backup=$(mktemp "$base/backups/livis-maus.XXXXXXXX")
    cp -- "$unit" "$backup"
    if [[ $previous_active == active || $previous_active == activating ]]; then
      stopped=1
      ctl stop "$name" || fail '原有服务暂时无法正常停止。'
    fi
  fi
  # SQLite 互斥检查由预检负责。绝不终止仍在运行的前台进程。
  PATH="$runpath" LIVIS_USE_JEV="$use_jev" "$node" "$release/service.mjs" preflight "$cli" ||
    fail '预检未通过。请检查授权、配对和路由配置，确认已关闭同一用户的前台进程。'
else
  echo '[DEPLOY] SAME 现有同版本进程保持运行。'
fi

case "$(linger)" in
  yes) ;;
  no)
    echo '[DEPLOY] 正在为当前账号启用开机用户服务。系统可能要求管理员授权。'
    if ! loginctl enable-linger "$user"; then
      [[ -t 0 && -x /usr/bin/sudo && -x /usr/bin/loginctl ]] || fail '未获得开启 linger 的权限。'
      /usr/bin/sudo /usr/bin/loginctl enable-linger "$user" || fail '未能开启 linger。'
    fi
    ;;
  *) fail '无法核实当前账号的 systemd linger 状态。' ;;
esac
[[ $(linger) == yes ]] || fail '未能确认用户服务可在开机时运行。'
if (( ! same )); then
  mv -fT -- "$tmpunit" "$unit"
  tmpunit=
  switched=1
  ctl daemon-reload || fail '用户服务配置重载失败。'
  [[ $(prop FragmentPath) == "$unit" && $(prop LoadState) == loaded && -z $(prop DropInPaths) ]] ||
    fail '实际加载的服务文件与当前版本不一致。'
fi
ctl enable --now "$name" >/dev/null || fail '用户服务启动失败。'
[[ $(enabled) == enabled ]] || fail '无法确认已启用持久自启。'
deadline=$((SECONDS+45))
health=WAITING
while :; do
  state=$(active)
  if [[ $state == active ]]; then
    pid=$(prop MainPID)
    if [[ $pid =~ ^[1-9][0-9]*$ ]] && "$node" "$release/service.mjs" online "$pid" >/dev/null 2>&1 &&
        [[ $(prop MainPID) == "$pid" ]]; then
      health=READY
      break
    fi
  elif [[ $(prop ExecMainStatus) == 78 ]]; then
    fail '授权、配对或配置异常，已停止自动重试。' 78
  elif [[ $state == failed ]]; then
    fail '用户服务启动失败。'
  fi
  (( SECONDS < deadline )) || break
  sleep 1
done
[[ $(active) == active && $(enabled) == enabled && $(linger) == yes ]] || fail '未通过用户服务存活和自启复核。'
helper=$(mktemp "$base/.uninstall.XXXXXXXX")
cp -- "$release/uninstall.sh" "$helper"
chmod 700 "$helper"
mv -fT -- "$helper" "$base/uninstall.sh"
helper=
echo '[DEPLOY] systemd=active enabled=yes linger=yes'
if [[ $health == READY ]]; then
  echo '[DEPLOY] READY 理想中继已连接，配置的机器人核对通过。'
else
  echo '[DEPLOY] WAITING 进程已运行，尚未确认双端连接。服务会自动重试。'
  "$node" "$release/service.mjs" status
fi
