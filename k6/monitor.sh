#!/usr/bin/env bash
# Collect docker stats (CPU + memory) for Kong containers while k6 runs.
# Usage: bash k6/monitor.sh [output_file]
set -euo pipefail

OUTPUT="${1:-k6/results/stats-$(date +%Y%m%d-%H%M%S).csv}"
INTERVAL=2   # seconds between samples
CONTAINERS="kong kong-app-1 kong-app-2 kong-postgres"

mkdir -p "$(dirname "$OUTPUT")"

echo "Collecting stats → $OUTPUT  (Ctrl+C to stop)"
echo "timestamp,container,cpu_pct,mem_usage,mem_limit,mem_pct,net_in,net_out,block_in,block_out" \
  > "$OUTPUT"

cleanup() {
  echo ""
  echo "Saved to $OUTPUT"
  echo ""
  echo "=== Peak usage summary ==="
  # Print max CPU and max memory per container
  awk -F',' 'NR>1 {
    gsub(/%/,"",$3); gsub(/ MiB| GiB| B/,"",$4)
    if ($3+0 > max_cpu[$2]+0) max_cpu[$2]=$3
    if ($4+0 > max_mem[$2]+0) max_mem[$2]=$4" "$5
  }
  END {
    print "Container\t\tPeak CPU\tPeak Mem"
    for (c in max_cpu) printf "%-20s\t%s%%\t\t%s\n", c, max_cpu[c], max_mem[c]
  }' "$OUTPUT"
}
trap cleanup INT TERM EXIT

while true; do
  TS=$(date +%Y-%m-%dT%H:%M:%S)
  # --no-stream gives one snapshot; we loop ourselves for the interval
  docker stats --no-stream --format \
    "{{.Name}},{{.CPUPerc}},{{.MemUsage}},{{.MemPerc}},{{.NetIO}},{{.BlockIO}}" \
    $CONTAINERS 2>/dev/null \
  | while IFS=',' read -r name cpu mem_usage mem_pct net block; do
      # split "X / Y" fields into in/out
      net_in=$(echo "$net"   | awk '{print $1}')
      net_out=$(echo "$net"  | awk '{print $3}')
      blk_in=$(echo "$block" | awk '{print $1}')
      blk_out=$(echo "$block"| awk '{print $3}')
      mem_use=$(echo "$mem_usage" | awk '{print $1}')
      mem_lim=$(echo "$mem_usage" | awk '{print $3}')
      echo "$TS,$name,$cpu,$mem_use,$mem_lim,$mem_pct,$net_in,$net_out,$blk_in,$blk_out"
    done >> "$OUTPUT"
  sleep "$INTERVAL"
done
