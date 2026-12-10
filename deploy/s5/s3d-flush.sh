#!/bin/sh
# Hourly from cron. s3d uploads full slabs by itself; a flush seals whatever is
# left into a slab that is billed as a full 40 MiB, so only flush once objects
# have waited MAX_AGE_HOURS.
#   0 * * * * /root/storage-api/deploy/s5/s3d-flush.sh
MAX_AGE_HOURS=${MAX_AGE_HOURS:-24}
STAMP=${STAMP:-/var/lib/s3d/.pending-since}

pending=$(docker exec s3d s3d status 2>/dev/null | awk '/Pending Objects:/ {print $3}')
[ -n "$pending" ] || { echo "s3d status unreadable" >&2; exit 1; }

if [ "$pending" -eq 0 ]; then
  rm -f "$STAMP"
  exit 0
fi

[ -f "$STAMP" ] || { date +%s > "$STAMP"; exit 0; }

age=$(( $(date +%s) - $(cat "$STAMP") ))
if [ "$age" -ge $((MAX_AGE_HOURS * 3600)) ]; then
  docker exec s3d s3d flush && rm -f "$STAMP"
fi
