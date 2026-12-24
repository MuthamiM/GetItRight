import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cfDir = path.resolve(__dirname, '..');
const repoRoot = path.resolve(cfDir, '..', '..');
const wranglerBin = process.env.WRANGLER_BIN || 'npx';

function runWrangler(args, opts = {}) {
  const fullArgs = wranglerBin === 'npx' ? ['-y', 'wrangler@4.141.0', ...args] : args;
  return execFileSync(wranglerBin, fullArgs, {
    cwd: cfDir,
    stdio: opts.capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    env: { ...process.env, CI: '1', NO_PROXY: '*', no_proxy: '*', HTTP_PROXY: '', HTTPS_PROXY: '', http_proxy: '', https_proxy: '' },
    ...opts,
  });
}

function parseEnvFile(filePath) {
  const map = {};
  if (!fs.existsSync(filePath)) return map;
  for (const rawLine of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const k = line.slice(0, eq).trim();
    let v = line.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    map[k] = v;
  }
  return map;
}

const sqlVal = (v) => {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : 'NULL';
  if (typeof v === 'boolean') return v ? '1' : '0';
  return `'${String(v).replaceAll("'", "''")}'`;
};

function exportSqliteData() {
  const pyScript = `
import json, sqlite3
conn = sqlite3.connect('/app/backend/csharp/GetItRight.Api/getitright.db')
conn.row_factory = sqlite3.Row
tables = [
  'Users', 'Polls', 'PollOptions', 'VoteTransactions', 'Surveys', 'SurveyQuestions', 'SurveyResponses',
  'Stations', 'Anomalies', 'Disputes', 'Checkpoints', 'Observers', 'LedgerBlocks', 'AuditLogs', 'Stats',
  'PlatformNotifications', 'UserNotificationReads', 'PasswordRecoveryCodes', 'BallotIdentityClaims',
  'BrowserStorageSnapshots', 'GoogleProfileConsents', 'PaymentIntents'
]
out = {}
for t in tables:
  cols = [r['name'] for r in conn.execute(f'PRAGMA table_info("{t}")').fetchall()]
  rows = [dict(r) for r in conn.execute(f'SELECT * FROM "{t}"').fetchall()]
  out[t] = {'cols': cols, 'rows': rows}
print(json.dumps(out))
`;
  const raw = execFileSync('docker', ['exec', 'poll_backend', 'python', '-c', pyScript], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  return JSON.parse(raw);
}

const forceMigrate = process.argv.includes('--force-migrate');
const workDir = fs.mkdtempSync('/tmp/icapsq-cf-sync-');

try {
  console.log('1/4 Applying D1 migrations to icapsq-db...');
  runWrangler(['d1', 'migrations', 'apply', 'icapsq-db', '--remote']);

  let existingUsers = 0;
  try {
    const out = runWrangler(['d1', 'execute', 'icapsq-db', '--remote', '--yes', '--json', '--command=SELECT COUNT(*) AS cnt FROM "Users"'], { capture: true }).toString('utf8');
    existingUsers = Number(JSON.parse(out)?.[0]?.results?.[0]?.cnt || 0);
  } catch {
    existingUsers = 0;
  }

  let hasDocker = false;
  try {
    const names = execFileSync('docker', ['ps', '--format', '{{.Names}}'], { encoding: 'utf8' });
    hasDocker = names.split(/\r?\n/).includes('poll_backend');
  } catch {
    hasDocker = false;
  }

  if (hasDocker && (existingUsers === 0 || forceMigrate)) {
    console.log('2/4 Exporting live SQLite data from poll_backend...');
    const dump = exportSqliteData();
    const stmts = [];
    for (const [table, { cols, rows }] of Object.entries(dump)) {
      if (!rows.length) continue;
      const quotedCols = cols.map((c) => `"${c}"`).join(',');
      for (const r of rows) {
        const vals = cols.map((c) => sqlVal(r[c])).join(',');
        stmts.push(`INSERT OR REPLACE INTO "${table}" (${quotedCols}) VALUES (${vals});`);
      }
    }
    const sqlPath = path.join(workDir, 'migrate.sql');
    fs.writeFileSync(sqlPath, stmts.join('\n'));
    console.log(`Importing ${stmts.length} rows into Cloudflare D1 icapsq-db...`);
    runWrangler(['d1', 'execute', 'icapsq-db', '--remote', '--yes', `--file=${sqlPath}`]);
  } else {
    console.log(`2/4 Skipping SQLite import (D1 already has ${existingUsers} users; pass --force-migrate to overwrite).`);
  }

  const apkPath = path.join(repoRoot, 'web/downloads/app-release.apk');
  if (fs.existsSync(apkPath)) {
    console.log('3/4 Uploading web/downloads/app-release.apk to R2 icapsq-storage...');
    runWrangler(['r2', 'object', 'put', 'icapsq-storage/downloads/app-release.apk', `--file=${apkPath}`, '--content-type=application/vnd.android.package-archive', '--remote']);
  }

  console.log('4/4 Syncing .env secrets to icapsq-worker without printing values...');
  const envMap = parseEnvFile(path.join(repoRoot, '.env'));
  const secretKeys = [
    'SECRET_KEY',
    'BROWSER_STORAGE_ENCRYPTION_KEY',
    'GOOGLE_OAUTH_CLIENT_ID',
    'PAYMENT_PROVIDER',
    'IPAY_VENDOR_ID',
    'IPAY_HASH_KEY',
    'IPAY_LIVE',
    'FLW_SECRET_KEY',
    'FLW_SECRET_HASH',
    'RESEND_API_KEY',
    'RESEND_FROM_EMAIL',
    'RESEND_TEST_RECIPIENT',
  ];
  const secrets = {};
  for (const k of secretKeys) {
    if (envMap[k] !== undefined && envMap[k] !== '') secrets[k] = envMap[k];
  }
  const secretFile = path.join(workDir, 'secrets.json');
  fs.writeFileSync(secretFile, JSON.stringify(secrets), { mode: 0o600 });
  const res = spawnSync(wranglerBin === 'npx' ? 'npx' : wranglerBin, [
    ...(wranglerBin === 'npx' ? ['-y', 'wrangler@4.141.0'] : []),
    'secret', 'bulk', secretFile,
  ], {
    cwd: cfDir,
    stdio: 'inherit',
    env: { ...process.env, NO_PROXY: '*', no_proxy: '*', HTTP_PROXY: '', HTTPS_PROXY: '', http_proxy: '', https_proxy: '' },
  });
  if (res.status !== 0) process.exit(res.status || 1);
  console.log('iCapsQ D1 + R2 + Secrets migration complete.');
} finally {
  fs.rmSync(workDir, { recursive: true, force: true });
}
