import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPair, SignJWT, exportJWK, createLocalJWKSet } from 'jose';
import {
  extractBearerToken,
  verifyFirebaseRequestAuth
} from './firebaseAuth.ts';

const TEST_PROJECT_ID = 'test-marketpulse-project';
const AUTHORIZED_EMAIL = 'owner@example.com';

async function createTestKeySet() {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const publicJwk = await exportJWK(publicKey);
  publicJwk.kid = 'test-key-1';
  publicJwk.alg = 'RS256';
  publicJwk.use = 'sig';
  const jwks = createLocalJWKSet({ keys: [publicJwk] });
  return { privateKey, jwks };
}

async function signTestIdToken(
  privateKey: CryptoKey,
  overrides: Record<string, unknown> = {},
  kid = 'test-key-1'
): Promise<string> {
  const nowSec = Math.floor(Date.now() / 1000);
  const claims: Record<string, unknown> = {
    email: AUTHORIZED_EMAIL,
    email_verified: true,
    auth_time: nowSec - 60,
    firebase: {
      sign_in_provider: 'google.com'
    },
    name: 'MarketPulse Owner',
    ...overrides
  };

  let jwt = new SignJWT(claims)
    .setProtectedHeader({ alg: 'RS256', kid })
    .setIssuedAt(typeof overrides.iat === 'number' ? overrides.iat : nowSec - 60)
    .setExpirationTime(typeof overrides.exp === 'number' ? overrides.exp : nowSec + 3600);

  if (!('iss' in overrides)) {
    jwt = jwt.setIssuer(`https://securetoken.google.com/${TEST_PROJECT_ID}`);
  } else if (typeof overrides.iss === 'string') {
    jwt = jwt.setIssuer(overrides.iss);
  }

  if (!('aud' in overrides)) {
    jwt = jwt.setAudience(TEST_PROJECT_ID);
  } else if (typeof overrides.aud === 'string') {
    jwt = jwt.setAudience(overrides.aud);
  }

  if (!('sub' in overrides)) {
    jwt = jwt.setSubject('firebase_uid_owner_001');
  } else if (typeof overrides.sub === 'string') {
    jwt = jwt.setSubject(overrides.sub);
  }

  return jwt.sign(privateKey);
}

test('extractBearerToken parses valid Bearer headers and rejects malformed values', () => {
  assert.equal(extractBearerToken('Bearer abc.def.ghi'), 'abc.def.ghi');
  assert.equal(extractBearerToken('bearer token123'), 'token123');
  assert.equal(extractBearerToken(null), null);
  assert.equal(extractBearerToken(''), null);
  assert.equal(extractBearerToken('Basic abc123'), null);
  assert.equal(extractBearerToken('Bearer '), null);
  assert.equal(extractBearerToken('Bearer two tokens'), null);
});

test('verifyFirebaseRequestAuth fails closed with 503 when AUTHORIZED_EMAIL is missing or invalid', async () => {
  const { privateKey, jwks } = await createTestKeySet();
  const token = await signTestIdToken(privateKey);

  const missing = await verifyFirebaseRequestAuth(`Bearer ${token}`, {
    FIREBASE_PROJECT_ID: TEST_PROJECT_ID
  }, { jwks });
  assert.equal(missing.ok, false);
  if (!missing.ok) {
    assert.equal(missing.status, 503);
    assert.equal(missing.code, 'AUTH_CONFIG_MISSING');
  }

  const invalid = await verifyFirebaseRequestAuth(`Bearer ${token}`, {
    AUTHORIZED_EMAIL: 'not-an-email',
    FIREBASE_PROJECT_ID: TEST_PROJECT_ID
  }, { jwks });
  assert.equal(invalid.ok, false);
  if (!invalid.ok) {
    assert.equal(invalid.status, 503);
    assert.equal(invalid.code, 'AUTH_CONFIG_MISSING');
  }
});

test('verifyFirebaseRequestAuth returns 401 for missing, malformed, or forged tokens', async () => {
  const { jwks } = await createTestKeySet();
  const { privateKey: wrongPrivateKey } = await generateKeyPair('RS256');
  const env = {
    AUTHORIZED_EMAIL,
    FIREBASE_PROJECT_ID: TEST_PROJECT_ID
  };

  const missing = await verifyFirebaseRequestAuth(undefined, env, { jwks });
  assert.equal(missing.ok, false);
  if (!missing.ok) {
    assert.equal(missing.status, 401);
    assert.equal(missing.code, 'MISSING_AUTH_TOKEN');
  }

  const malformed = await verifyFirebaseRequestAuth('Bearer not-a-jwt', env, { jwks });
  assert.equal(malformed.ok, false);
  if (!malformed.ok) {
    assert.equal(malformed.status, 401);
    assert.equal(malformed.code, 'INVALID_AUTH_TOKEN');
  }

  const forgedToken = await signTestIdToken(wrongPrivateKey);
  const forged = await verifyFirebaseRequestAuth(`Bearer ${forgedToken}`, env, { jwks });
  assert.equal(forged.ok, false);
  if (!forged.ok) {
    assert.equal(forged.status, 401);
    assert.equal(forged.code, 'INVALID_AUTH_TOKEN');
  }
});

test('verifyFirebaseRequestAuth returns 401 for expired token, wrong issuer, wrong audience, or missing sub', async () => {
  const { privateKey, jwks } = await createTestKeySet();
  const nowSec = Math.floor(Date.now() / 1000);
  const env = {
    AUTHORIZED_EMAIL,
    FIREBASE_PROJECT_ID: TEST_PROJECT_ID
  };

  const expiredToken = await signTestIdToken(privateKey, {
    iat: nowSec - 7200,
    exp: nowSec - 3600
  });
  const expired = await verifyFirebaseRequestAuth(`Bearer ${expiredToken}`, env, { jwks });
  assert.equal(expired.ok, false);
  if (!expired.ok) {
    assert.equal(expired.status, 401);
    assert.equal(expired.code, 'TOKEN_EXPIRED');
  }

  const badIssuerToken = await signTestIdToken(privateKey, {
    iss: 'https://securetoken.google.com/other-project'
  });
  const badIssuer = await verifyFirebaseRequestAuth(`Bearer ${badIssuerToken}`, env, { jwks });
  assert.equal(badIssuer.ok, false);
  if (!badIssuer.ok) {
    assert.equal(badIssuer.status, 401);
  }

  const badAudToken = await signTestIdToken(privateKey, {
    aud: 'other-project'
  });
  const badAud = await verifyFirebaseRequestAuth(`Bearer ${badAudToken}`, env, { jwks });
  assert.equal(badAud.ok, false);
  if (!badAud.ok) {
    assert.equal(badAud.status, 401);
  }

  const emptySubToken = await signTestIdToken(privateKey, {
    sub: ''
  });
  const emptySub = await verifyFirebaseRequestAuth(`Bearer ${emptySubToken}`, env, { jwks });
  assert.equal(emptySub.ok, false);
  if (!emptySub.ok) {
    assert.equal(emptySub.status, 401);
  }
});

test('verifyFirebaseRequestAuth returns 403 for non-Google provider, unverified email, or wrong email', async () => {
  const { privateKey, jwks } = await createTestKeySet();
  const env = {
    AUTHORIZED_EMAIL,
    FIREBASE_PROJECT_ID: TEST_PROJECT_ID
  };

  const passwordToken = await signTestIdToken(privateKey, {
    firebase: { sign_in_provider: 'password' }
  });
  const passwordRes = await verifyFirebaseRequestAuth(`Bearer ${passwordToken}`, env, { jwks });
  assert.equal(passwordRes.ok, false);
  if (!passwordRes.ok) {
    assert.equal(passwordRes.status, 403);
    assert.equal(passwordRes.code, 'INVALID_PROVIDER');
  }

  const unverifiedToken = await signTestIdToken(privateKey, {
    email_verified: false
  });
  const unverifiedRes = await verifyFirebaseRequestAuth(`Bearer ${unverifiedToken}`, env, { jwks });
  assert.equal(unverifiedRes.ok, false);
  if (!unverifiedRes.ok) {
    assert.equal(unverifiedRes.status, 403);
    assert.equal(unverifiedRes.code, 'EMAIL_NOT_VERIFIED');
  }

  const wrongEmailToken = await signTestIdToken(privateKey, {
    email: 'intruder@example.com'
  });
  const wrongEmailRes = await verifyFirebaseRequestAuth(`Bearer ${wrongEmailToken}`, env, { jwks });
  assert.equal(wrongEmailRes.ok, false);
  if (!wrongEmailRes.ok) {
    assert.equal(wrongEmailRes.status, 403);
    assert.equal(wrongEmailRes.code, 'UNAUTHORIZED_USER');
    assert.ok(!wrongEmailRes.error.includes(AUTHORIZED_EMAIL));
  }
});

test('verifyFirebaseRequestAuth authorizes valid verified Google account (case-insensitive)', async () => {
  const { privateKey, jwks } = await createTestKeySet();
  const token = await signTestIdToken(privateKey, {
    email: 'Owner@Example.COM'
  });

  const res = await verifyFirebaseRequestAuth(`Bearer ${token}`, {
    AUTHORIZED_EMAIL: `  ${AUTHORIZED_EMAIL}  `,
    FIREBASE_PROJECT_ID: TEST_PROJECT_ID
  }, { jwks });

  assert.equal(res.ok, true);
  if (res.ok) {
    assert.equal(res.user.uid, 'firebase_uid_owner_001');
    assert.equal(res.user.email, AUTHORIZED_EMAIL);
    assert.equal(res.user.emailVerified, true);
    assert.equal(res.user.provider, 'google.com');
  }
});
