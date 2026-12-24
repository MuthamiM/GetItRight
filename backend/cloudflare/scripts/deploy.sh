#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

export NO_PROXY='*'
export no_proxy='*'
unset HTTP_PROXY HTTPS_PROXY http_proxy https_proxy || true

if [ -n "${WRANGLER_BIN:-}" ]; then
  WCMD=("$WRANGLER_BIN")
elif [ -x "./node_modules/.bin/wrangler" ]; then
  export WRANGLER_BIN="./node_modules/.bin/wrangler"
  WCMD=("$WRANGLER_BIN")
elif command -v wrangler >/dev/null 2>&1; then
  export WRANGLER_BIN="$(command -v wrangler)"
  WCMD=("$WRANGLER_BIN")
elif [ -x "/home/cantroll/.npm/_npx/32026684e21afda6/node_modules/.bin/wrangler" ]; then
  export WRANGLER_BIN="/home/cantroll/.npm/_npx/32026684e21afda6/node_modules/.bin/wrangler"
  WCMD=("$WRANGLER_BIN")
else
  WCMD=(npx -y wrangler@4.141.0)
fi

if [ ! -d "node_modules/bcryptjs" ]; then
  npm install --no-audit --no-fund
fi

echo "Checking Cloudflare Wrangler auth..."
if ! "${WCMD[@]}" whoami >/dev/null 2>&1; then
  echo "Not logged in yet — opening Cloudflare login..."
  "${WCMD[@]}" login
fi
"${WCMD[@]}" whoami

echo "Running iCapsQ Worker tests..."
node --test test/worker.test.mjs

echo "Ensuring Cloudflare D1 database icapsq-db exists..."
DB_ID="$(node -e '
const fs = require("node:fs");
const { execFileSync } = require("node:child_process");
const bin = process.env.WRANGLER_BIN || "npx";
const pre = bin === "npx" ? ["-y", "wrangler@4.141.0"] : [];
const raw = execFileSync(bin, [...pre, "d1", "list", "--json"], { encoding: "utf8" });
const list = JSON.parse(raw);
const found = list.find((d) => d.name === "icapsq-db");
if (found) process.stdout.write(found.uuid);
')"

if [ -z "$DB_ID" ]; then
  "${WCMD[@]}" d1 create icapsq-db --location weur >/tmp/icapsq-d1-create.txt
  DB_ID="$(node -e '
const fs = require("node:fs");
const { execFileSync } = require("node:child_process");
const bin = process.env.WRANGLER_BIN || "npx";
const pre = bin === "npx" ? ["-y", "wrangler@4.141.0"] : [];
const list = JSON.parse(execFileSync(bin, [...pre, "d1", "list", "--json"], { encoding: "utf8" }));
const found = list.find((d) => d.name === "icapsq-db");
if (!found) process.exit(1);
process.stdout.write(found.uuid);
')"
  rm -f /tmp/icapsq-d1-create.txt
fi

node -e '
const fs = require("node:fs");
const id = process.argv[1];
const p = "wrangler.jsonc";
const next = fs.readFileSync(p, "utf8").replace(/"database_id":\s*"[^"]*"/, `"database_id": "${id}"`);
fs.writeFileSync(p, next);
' "$DB_ID"

echo "Ensuring Cloudflare R2 bucket icapsq-storage exists..."
if ! "${WCMD[@]}" r2 bucket info icapsq-storage >/dev/null 2>&1; then
  "${WCMD[@]}" r2 bucket create icapsq-storage --location weur
fi

echo "Migrating D1 data, APK to R2, and Worker secrets..."
node scripts/migrate-from-docker.mjs "$@"

echo "Deploying icapsq-worker + Static Assets + LiveHub Durable Object..."
"${WCMD[@]}" deploy

echo "Done! Verify https://icapsq.mftechnologies.org/health and https://icapsq.mftechnologies.org/api/polls"
