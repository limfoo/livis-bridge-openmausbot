#!/usr/bin/env bash
# Managed by livis-maus installer v1
# 停用专属用户单元。保留登录、设备配对、历史版本及账户级 linger。
set -Eeuo pipefail
umask 077
name=livis-maus.service
unit="$HOME/.config/systemd/user/$name"
base="$HOME/.local/share/livis-maus"
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
if [[ ! -e $unit && ! -L $unit ]]; then echo '[DEPLOY] STOPPED 未安装本用户服务。'; exit 0; fi
[[ -d $base && -O $base && ! -L $base && ! -L $base/deploy.lock ]] || exit 1
exec 9>>"$base/deploy.lock"
flock -n 9 || { echo '部署锁被占用，请稍后重试。' >&2; exit 1; }
[[ -f $unit && -O $unit && ! -L $unit ]] &&
  grep -Fqx '# Managed by livis-maus installer v1' "$unit" &&
  [[ $(systemctl --user show "$name" --property=FragmentPath --value) == "$unit" ]] &&
  [[ -z $(systemctl --user show "$name" --property=DropInPaths --value) ]] ||
  { echo '同名服务不属于本项目或有额外设置，未进行更改。' >&2; exit 1; }
systemctl --user disable --now "$name"
if systemctl --user is-active --quiet "$name"; then echo '服务仍在运行。' >&2; exit 1; fi
rm -- "$unit"
systemctl --user daemon-reload
echo '[DEPLOY] STOPPED 已停用，保留登录、配对、历史版本及账户级 linger。'
