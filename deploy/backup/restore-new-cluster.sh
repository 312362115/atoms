#!/bin/sh
set -eu

target_dir=${ATOMS_RESTORE_PGDATA:?Set ATOMS_RESTORE_PGDATA to an empty directory on the recovery host}
target_time=${ATOMS_RESTORE_TARGET:?Set ATOMS_RESTORE_TARGET with an explicit UTC offset}
case "$target_dir" in
  /var/lib/postgresql/atoms-recovery/*) ;;
  *) echo '恢复目标必须位于 /var/lib/postgresql/atoms-recovery/ 下' >&2; exit 1 ;;
esac
case "$target_time" in
  *+??:??|*-??:??|*Z) ;;
  *) echo '恢复时间须带显式时区' >&2; exit 1 ;;
esac
umask 077
real_dir=$(realpath -e -- "$target_dir")
case "$real_dir" in
  /var/lib/postgresql/atoms-recovery/*) ;;
  *) echo '恢复目录解析后越界' >&2; exit 1 ;;
esac
[ -d "$real_dir" ] && [ -z "$(ls -A "$real_dir")" ] || { echo '恢复目录必须为空' >&2; exit 1; }
mountpoint -q /mnt/atoms-backup
pgbackrest --stanza=atoms --pg1-path="$real_dir" --type=time --target="$target_time" --target-action=pause restore
