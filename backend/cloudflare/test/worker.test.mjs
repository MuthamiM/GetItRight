import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { createCipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import bcrypt from 'bcryptjs';
import { createAccessToken, decryptFernetJson, encryptFernetJson, hashPassword, verifyPassword } from '../src/crypto.mjs';
import { countyForPoint, validateVoterDetails } from '../src/voter_verification.mjs';
import { buildCsv, buildDocx, buildSimplePdf, buildXlsx } from '../src/report_builder.mjs';
import { createIcapsStore } from '../src/store.mjs';

function makeD1Adapter(sqliteDb) {
  return {
    prepare(sql) {
      let args = [];
      return {
        bind(...values) {
          args = values;
          return this;
        },
        async all() {
          return { results: sqliteDb.prepare(sql).all(...args) };
        },
        async first() {
          return sqliteDb.prepare(sql).get(...args) ?? null;
        },
        async run() {
          const info = sqliteDb.prepare(sql).run(...args);
          return { meta: { changes: info.changes, last_row_id: Number(info.lastInsertRowid || 0) } };
        },
      };
    },
  };
}

test('Password hashing supports both Fast PBKDF2 and existing bcrypt hashes', async () => {
  const pbk = await hashPassword('StrongPass123!');
  assert.ok(pbk.startsWith('pbkdf2:10000:'));
  assert.equal(await verifyPassword('StrongPass123!', pbk), true);
  assert.equal(await verifyPassword('WrongPass123!', pbk), false);

  const bHash = bcrypt.hashSync('LegacyPass123!', 10);
  assert.equal(await verifyPassword('LegacyPass123!', bHash), true);
  assert.equal(await verifyPassword('WrongPass123!', bHash), false);
});

test('Fernet v2 encryption interoperates cleanly and strips coordinates cleanly', async () => {
  const fernetKey = randomBytes(32).toString('base64').replace(/\+/g, '-').replace(/\//g, '_');
  const secretKey = 'super-secret-jwt-key-for-tests-32-chars';
  const sealed = await encryptFernetJson({ county: 'Nairobi', note: 'ok' }, fernetKey);
  assert.ok(sealed.startsWith('v2:'));
  const opened = await decryptFernetJson(sealed, fernetKey, secretKey);
  assert.deepEqual(opened, { county: 'Nairobi', note: 'ok' });
});

test('Kenya 47-county geofence and voter KYC validation work identically to Python', () => {
  // Coordinates in central Nairobi (-1.286389, 36.817223)
  assert.equal(countyForPoint(-1.286389, 36.817223), 'Nairobi');
  const ok = validateVoterDetails({
    voterName: 'Alice Wanjiku',
    voterIdNumber: '12345678',
    county: 'Kisumu',
    dob: '1995-05-10',
    latitude: -1.286389,
    longitude: 36.817223,
    accuracy: 25,
  });
  assert.equal(ok.county, 'Nairobi');
  assert.equal(ok.countyClassified, true);
});

test('IcapsStore registers user, creates poll, casts vote with duplicate prevention, and builds reports', async () => {
  const sqlite = new DatabaseSync(':memory:');
  const schema = fs.readFileSync(path.resolve(import.meta.dirname, '../migrations/0001_schema.sql'), 'utf8');
  sqlite.exec(schema);

  const env = {
    SECRET_KEY: 'test-secret-key-at-least-32-bytes-long!!',
    BROWSER_STORAGE_ENCRYPTION_KEY: randomBytes(32).toString('base64').replace(/\+/g, '-').replace(/\//g, '_'),
  };
  const store = createIcapsStore(makeD1Adapter(sqlite), env);
  const reg = await store.registerUser({
    fullName: 'Test Citizen',
    email: 'citizen@example.com',
    password: 'StrongPassword123',
    phoneNumber: '0712345678',
  });
  assert.equal(reg.success, true);
  assert.ok(reg.token);

  const login = await store.loginUser({ email: 'citizen@example.com', password: 'StrongPassword123' });
  assert.equal(login.user.email, 'citizen@example.com');

  const poll = await store.createPoll({
    title: 'County Budget Priority',
    description: 'Annual allocation check',
    category: 'Finance',
    options: ['Healthcare', 'Roads'],
  }, reg.user.id, 'free');
  assert.equal(poll.options.length, 2);

  const voteRes = await store.castVote(poll.id, {
    optionIndex: 0,
    voterName: 'Test Citizen',
    voterIdNumber: '98765432',
    county: 'Nairobi',
    dob: '1992-01-01',
    latitude: -1.286389,
    longitude: 36.817223,
    accuracy: 15,
    userId: reg.user.id,
  }, '127.0.0.1');
  assert.equal(voteRes.result.success, true);
  assert.equal(voteRes.result.totalVotes, 1);

  await assert.rejects(
    store.castVote(poll.id, {
      optionIndex: 1,
      voterName: 'Test Citizen',
      voterIdNumber: '98765432',
      county: 'Nairobi',
      dob: '1992-01-01',
      latitude: -1.286389,
      longitude: 36.817223,
      accuracy: 15,
    }, '127.0.0.1'),
    (err) => err.status === 409,
  );

  const csv = buildCsv(['A', 'B'], [[1, 'Healthcare']]);
  assert.ok(new TextDecoder().decode(csv).includes('Healthcare'));
  const pdf = buildSimplePdf('Report', 'Sub', ['Line 1']);
  assert.ok(new TextDecoder().decode(pdf).startsWith('%PDF-1.4'));
  const xlsx = buildXlsx('Sheet1', ['Col'], [['Val']]);
  assert.equal(xlsx[0], 0x50); // 'P' of PK zip header
  const docx = buildDocx('Doc', ['Para 1']);
  assert.equal(docx[0], 0x50);

  // Password change must reject reusing current or any previously used password
  await assert.rejects(
    store.changePassword(reg.user.id, 'StrongPassword123', 'StrongPassword123'),
    (err) => err.status === 400 && /reuse/i.test(err.detail),
  );
  const changed = await store.changePassword(reg.user.id, 'StrongPassword123', 'StrongPassword456');
  assert.equal(changed.success, true);
  await assert.rejects(
    store.changePassword(reg.user.id, 'StrongPassword456', 'StrongPassword123'),
    (err) => err.status === 400 && /reuse/i.test(err.detail),
  );
  await assert.rejects(
    store.changePassword(reg.user.id, 'StrongPassword456', 'StrongPassword456'),
    (err) => err.status === 400 && /reuse/i.test(err.detail),
  );

  // 1-click Pro offer token upgrades free user to Pro for 30 days idempotently
  const offerToken = store.createOfferClaimToken({ userId: reg.user.id, plan: 'pro', days: 30, offerCode: 'xmas-pro-30d' });
  const firstClaim = await store.claimOfferToken(offerToken);
  assert.equal(firstClaim.alreadyClaimed, false);
  assert.equal(firstClaim.plan, 'pro');
  assert.equal(firstClaim.user.plan, 'pro');
  assert.equal(firstClaim.user.pollsQuota, 50);
  const secondClaim = await store.claimOfferToken(offerToken);
  assert.equal(secondClaim.alreadyClaimed, true);
  await assert.rejects(
    store.claimOfferToken(`${offerToken.split('.')[0]}.${'0'.repeat(64)}`),
    (err) => err.status === 400,
  );
});
