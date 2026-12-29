#!/usr/bin/env bash
# Morning check, one command: asks GitHub to fetch a fresh sealed copy (workflow "Bank sync health"), downloads it,
# and opens the app headless on it (tools/surveillance.mjs). Prints the health answer, then what the home screen shows.
#   bash tools/surveillance.sh <private key .pem> [--bilan AAAA-MM]   (monthly review: adds the month's figures)
set -euo pipefail
KEY="${1:?chemin de la clé privée}"; EXTRA=("${@:2}"); R=odyssead/budget; W=health.yml; D="$(mktemp -d)"
cd "$(dirname "$0")/.."
before=$(gh api "repos/$R/actions/workflows/$W/runs?per_page=1" -q '.workflow_runs[0].id // 0')
gh api -X POST "repos/$R/actions/workflows/$W/dispatches" -f ref=main
for _ in $(seq 1 40); do sleep 6
  run=$(gh api "repos/$R/actions/workflows/$W/runs?per_page=1" -q '.workflow_runs[0] | "\(.id) \(.status) \(.conclusion)"')
  set -- $run; [ "$1" != "$before" ] && [ "$2" = completed ] && break; done
[ "${2:-}" = completed ] || { echo "Le workflow n'a pas fini à temps (run $1)"; exit 1; }
echo "== Réponse « health » (run $1, $3) =="
job=$(gh api "repos/$R/actions/runs/$1/jobs" -q '.jobs[0].id')
gh api "repos/$R/actions/jobs/$job/logs" | sed -n '/"now"/{s/^[^{]*//;p;}' | sed -n 1p
# the sealed copy is printed in the log on one line (the artifact download host is not reachable from every machine)
gh api "repos/$R/actions/jobs/$job/logs" > "$D/log.txt"
sed -n 's/^.*COPIE-SCELLEE //p' "$D/log.txt" | sed -n 1p > "$D/copie.json"
[ -s "$D/copie.json" ] || { echo "Pas de copie scellée dans ce run (fonction pas encore mise à jour ?)"; exit 1; }
echo "== Ce que l'appli affiche =="
node tools/surveillance.mjs "$D/copie.json" "$KEY" "${EXTRA[@]}"
rm -rf "$D"
