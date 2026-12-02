#!/bin/sh
# The gate image's privilege smoke (specs/executors.md FD-EXEC-105), run as a build step and as a `sandbox-image` smoke
# command: starts the image's entry as a Container pool does, as root with no argument and `MAMEKO_EXECUTOR_ID` set,
# and exits 0 only when
#
# - the device executor runs as `node` with `no_new_privs` set and the capability sets FD-EXEC-104 gives its mode:
#   with `--job-user` on its command line (FD-EXEC-106), exactly CAP_CHOWN, CAP_DAC_OVERRIDE, CAP_FOWNER, CAP_KILL,
#   CAP_SETGID, CAP_SETUID and CAP_SETPCAP in every set; without it, none; and
# - a process of the job user `fd-job`, started with every privilege dropped, can neither signal the device executor,
#   read its environment, nor list or create a file in its work directory.
#
# Usage: privilege-smoke.sh, as root.
set -eu

entry=/usr/local/bin/fd-runner
work_dir=/tmp/fd-executor
log=$(mktemp)
created=
[ -e "$work_dir" ] || created=1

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
# The executor's work directory goes with it where this smoke created it, so a build step leaves none in the image.
cleanup() {
  status=$?
  if kill "$executor" 2> /dev/null; then wait "$executor" 2> /dev/null || true; fi
  rm -f "$log"
  if [ -n "$created" ]; then rm -rf "$work_dir"; fi
  exit "$status"
}
trap cleanup EXIT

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

# The capability mask of every set: the seven capabilities of the job-user mode, or none.
if tr '\0' '\n' < "/proc/$executor/cmdline" | grep -qx -- --job-user; then
  mode="runs jobs as fd-job"
  held=00000000000001eb
else
  mode="runs jobs as node"
  held=0000000000000000
fi

uid=$(id -u node)
gid=$(id -g node)
[ "$(field Uid)" = "$uid $uid $uid $uid" ] || fail "the device executor runs with uids $(field Uid), not node's"
[ "$(field Gid)" = "$gid $gid $gid $gid" ] || fail "the device executor runs with gids $(field Gid), not node's"
[ "$(field NoNewPrivs)" = 1 ] || fail "the device executor runs without no_new_privs"
for set in CapInh CapPrm CapEff CapBnd CapAmb; do
  [ "$(field "$set")" = "$held" ] || fail "the device executor $mode, and its $set is $(field "$set"), not $held"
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

echo "privilege-smoke: the device executor $mode with capability mask $held, and fd-job reaches none of it"
