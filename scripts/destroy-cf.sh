#!/usr/bin/env bash
#
# Tear down an instance created by scripts/provision-cf.sh: deletes the Worker, its
# optional Vectorize index, both KV namespaces (SESSION + STORAGE), and the D1
# database.
#
#   Usage:  scripts/destroy-cf.sh <slug>
#
# ⚠  IRREVERSIBLE — permanently deletes that instance's data (orders, products,
#    images). Deleting the Worker also removes its secrets. Some wrangler commands
#    prompt for their own confirmation; answer them.
set -euo pipefail

SLUG="${1:-}"
[[ -n "$SLUG" ]] || { echo "usage: scripts/destroy-cf.sh <slug>" >&2; exit 1; }

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
W="npx --yes wrangler"
DB_NAME="${SLUG}-db"
INDEX="${SLUG}-products"
SESSION_KV_TITLE="${SLUG}-session"
STORAGE_KV_TITLE="${SLUG}-storage"
META=".instances/${SLUG}.env"
SESSION_KV_ID=""
STORAGE_KV_ID=""
if [[ -f "$META" ]]; then
  SESSION_KV_ID="$(sed -n 's/^SESSION_KV_ID=//p' "$META" | head -1)"
  STORAGE_KV_ID="$(sed -n 's/^STORAGE_KV_ID=//p' "$META" | head -1)"
  recorded_title="$(sed -n 's/^SESSION_KV_TITLE=//p' "$META" | head -1)"
  [[ -n "$recorded_title" ]] && SESSION_KV_TITLE="$recorded_title"
  recorded_title="$(sed -n 's/^STORAGE_KV_TITLE=//p' "$META" | head -1)"
  [[ -n "$recorded_title" ]] && STORAGE_KV_TITLE="$recorded_title"
fi

echo "About to DELETE instance '$SLUG':"
echo "  • Worker          $SLUG"
echo "  • Vectorize index $INDEX"
echo "  • KV namespace    $SESSION_KV_TITLE (SESSION)"
echo "  • KV namespace    $STORAGE_KV_TITLE (STORAGE)"
echo "  • D1 database     $DB_NAME"
read -rp "This is IRREVERSIBLE. Type the slug to confirm: " confirm
[[ "$confirm" == "$SLUG" ]] || { echo "aborted."; exit 0; }

echo "▸ Deleting Worker '$SLUG'…"
$W delete --name "$SLUG" || echo "  (worker not found / already gone)"

echo "▸ Deleting Vectorize index '$INDEX'…"
$W vectorize delete "$INDEX" || echo "  (index not found)"

# Resolve a KV namespace id by title (KV can only be deleted by id).
# node (already required by wrangler) keeps this portable — no jq/python dependency.
kv_id_by_title() {
  $W kv namespace list 2>/dev/null \
    | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{try{const m=d.match(/\[[\s\S]*\]/);const a=m?JSON.parse(m[0]):[];const n=a.find(x=>x.title===process.argv[1]);process.stdout.write(n&&n.id?n.id:"")}catch(e){}})' "$1" 2>/dev/null || true
}

delete_kv() {
  local title="$1" id="$2"
  if [[ -z "$id" ]]; then
    id="$(kv_id_by_title "$title")"
  fi
  if [[ -n "$id" ]]; then
    echo "▸ Deleting KV namespace '$title' ($id)…"
    $W kv namespace delete --namespace-id "$id" || echo "  (KV delete failed / already gone)"
  else
    echo "  (no KV namespace '$title' found — nothing to delete)"
  fi
}

delete_kv "$SESSION_KV_TITLE" "$SESSION_KV_ID"
delete_kv "$STORAGE_KV_TITLE" "$STORAGE_KV_ID"

echo "▸ Deleting D1 database '$DB_NAME'…"
$W d1 delete "$DB_NAME" || echo "  (database not found)"

rm -f "$META"
echo "✓ Teardown of '$SLUG' issued. Check the Cloudflare dashboard to confirm."
