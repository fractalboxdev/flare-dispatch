#!/bin/sh
# The gate image's real lease and job-user checks (FD-EXEC-105, FD-EXEC-109 to FD-EXEC-111).
set -eu
exec node /opt/flare-dispatch/privilege-smoke.mjs "$@"
