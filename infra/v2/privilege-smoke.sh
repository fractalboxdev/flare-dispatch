#!/bin/sh
# One smoke command of the gate image (specs/executors.md FD-EXEC-105): starts the image's entry as a Container pool
# does, as root with no argument and `MAMEKO_EXECUTOR_ID` set, and exits 0 only when
#
# - the device executor runs as `node`, with `no_new_privs` set and every capability set empty (FD-EXEC-104), and
# - a process of the job user `fd-job`, started with every privilege dropped, can neither signal the device executor,
#   read its environment, nor list or create a file in its work directory.
#
# Usage: privilege-smoke.sh, as root.
set -eu

entry=/usr/local/bin/fd-runner
work_dir=/tmp/fd-executor
log=$(mktemp)

fail() {
  echo "privilege-smoke: $*" >&2
  cat "$log" >&2
  exit 1
}

if [ "$(id -u)" != 0 ]; then
  echo "privilege-smoke: run as root, as the Container runtime starts the entry" >&2
  exit 2
fi

MAMEKO_EXECUTOR_ID=privilege-smoke "$entry" 2> "$log" &
executor=$!
trap 'kill "$executor" 2> /dev/null || true; rm -f "$log"' EXIT

# The entry reaches the device executor through `exec` alone, so the executor keeps the pid; it is ready once it
# listens on 0.0.0.0:8080.
tries=0
until grep -q ' 00000000:1F90 00000000:0000 0A ' /proc/net/tcp; do
  kill -0 "$executor" 2> /dev/null || fail "the device executor exited before it listened"
  tries=$((tries + 1))
  [ "$tries" -le 600 ] || fail "the device executor did not listen within 60 s"
  sleep 0.1
done

# One field of the executor's /proc status, its values joined by single spaces.
field() {
  awk -v key="$1:" '$1 == key { $1 = ""; sub(/^ /, ""); print }' "/proc/$executor/status"
}

uid=$(id -u node)
gid=$(id -g node)
[ "$(field Uid)" = "$uid $uid $uid $uid" ] || fail "the device executor runs with uids $(field Uid), not node's"
[ "$(field Gid)" = "$gid $gid $gid $gid" ] || fail "the device executor runs with gids $(field Gid), not node's"
[ "$(field NoNewPrivs)" = 1 ] || fail "the device executor runs without no_new_privs"
for set in CapInh CapPrm CapEff CapBnd CapAmb; do
  [ "$(field "$set")" = 0000000000000000 ] || fail "the device executor's $set is $(field "$set")"
done

# A command run as `fd-job` with every privilege dropped; it succeeds only where the attempt does.
as_job() {
  setpriv --reuid=fd-job --regid=fd-job --clear-groups --no-new-privs --bounding-set=-all --inh-caps=-all \
    --ambient-caps=-all -- sh -c "$1" > /dev/null 2>&1
}

job_uid=$(id -u fd-job)
as_job "[ \"\$(id -u)\" = $job_uid ] && [ \"\$(id -G)\" = $(id -g fd-job) ]" || fail "no process starts as fd-job"
if as_job "kill -0 $executor"; then fail "fd-job signalled the device executor"; fi
if as_job "cat /proc/$executor/environ"; then fail "fd-job read the device executor's environment"; fi
if as_job "ls $work_dir"; then fail "fd-job listed the device executor's work directory"; fi
if as_job "touch $work_dir/fd-job"; then fail "fd-job created a file in the device executor's work directory"; fi

echo "privilege-smoke: the device executor runs as node with no privilege, and fd-job reaches none of it"
