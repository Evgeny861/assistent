#!/usr/bin/env bash
# Synthetic only. Run at repository root after npm ci + build.
set -euo pipefail
base=871b6f968538ebdd38273f1da06336e3ec4bddd0
sha=$(git rev-parse HEAD)
test "$sha" = "${GITHUB_SHA:-$sha}"
git merge-base --is-ancestor "$base" "$sha"
tmp=$(mktemp -d "$PWD/.rehearsal.XXXXXXXX")
trap 'rm -rf -- "$tmp"' EXIT
# Resolve tsx and SQLite from this checkout. Execute only the pinned v11 DB module.
git archive "$base" apps/api/src/db.ts apps/api/src/categories.ts | tar -x -C "$tmp"
DB_PATH="$tmp/v11.db" node --import tsx --input-type=module - "$tmp" <<'JS'
import {pathToFileURL} from 'node:url';
const {db, closeDb}=await import(pathToFileURL(process.argv[2]+'/apps/api/src/db.ts'));
db.exec(`
  INSERT INTO entries(id,owner_id,original_text,title,created_at,updated_at)
    VALUES ('fixture','11','sample','sample','2026-01-01','2026-01-01');
  INSERT INTO reminders(entry_id,owner_id,chat_id,due_at,time_zone,next_attempt_at)
    VALUES ('fixture','11',11,2000000000000,'UTC',2000000000000);
  INSERT INTO tg_updates VALUES (42,'2026-01-01');
  INSERT INTO agent_conversation_log(id,owner_id,direction,message,created_at)
    VALUES ('old','11','user','sample','2026-01-01');
`);
closeDb();
JS
probe=$(cat scripts/probe-release.mjs)
node --input-type=module -e "$probe" < "$tmp/v11.db"
# Only committed build inputs. No runner credentials, workspace DB, .git or env.
git archive "$sha" Dockerfile .dockerignore package.json package-lock.json apps |
  docker build --iidfile "$tmp/image" --label "org.opencontainers.image.revision=$sha" -
image=$(cat "$tmp/image")
docker image inspect --format 'id={{.Id}} arch={{.Architecture}} bytes={{.Size}}' "$image"
# Lab floor, not authorization to deploy. Count no shared-layer savings.
size=$(docker image inspect --format '{{.Size}}' "$image")
archive=$(docker image save "$image" | wc -c)
database=$(stat -c %s "$tmp/v11.db")
available=$(df -B1 --output=avail "$tmp" | tail -1 | tr -d ' ')
for value in "$size" "$archive" "$database" "$available"; do
  [[ "$value" =~ ^[1-9][0-9]{0,14}$ ]]
done
floor=$((2*size + archive + 8*database + 1024*1024*1024))
echo "archive_bytes=$archive lab_floor_bytes=$floor runner_free_bytes=$available"
(( available >= floor )) || { echo 'Insufficient rehearsal disk space' >&2; exit 1; }
docker run --rm --network none --read-only --tmpfs /tmp:rw,nosuid,nodev,size=64m -i \
  "$image" node --input-type=module -e "$probe" < "$tmp/v11.db"
