import { createRemoteJWKSet, jwtVerify, errors as joseErrors, type JWTVerifyGetKey } from 'jose';
import firebaseConfig from '../../firebase-applet-config.json' with { type: 'json' };

export const FIREBASE_JWKS_URL =
  'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';

export interface FirebaseAuthEnv {
  AUTHORIZED_EMAIL?: string;
  FIREBASE_PROJECT_ID?: string;
}

export interface AuthenticatedOwner {
  uid: string;
  email: string;
  emailVerified: true;
  provider: 'google.com';
  authTime: number;
  issuedAt: number;
  expiresAt: number;
  name?: string;
  picture?: string;
}

export type AuthVerificationResult =
  | {
      ok: true;
      user: AuthenticatedOwner;
    }
  | {
      ok: false;
      status: 401 | 403 | 503;
      code:
        | 'AUTH_CONFIG_MISSING'
        | 'MISSING_AUTH_TOKEN'
        | 'INVALID_AUTH_TOKEN'
        | 'TOKEN_EXPIRED'
        | 'INVALID_PROVIDER'
        | 'MISSING_EMAIL'
        | 'EMAIL_NOT_VERIFIED'
        | 'UNAUTHORIZED_USER';
      error: string;
    };

export interface VerifyAuthOptions {
  jwks?: JWTVerifyGetKey;
  now?: Date;
}

const jwksCache = new Map<string, JWTVerifyGetKey>();

function getRemoteJwks(url: string = FIREBASE_JWKS_URL): JWTVerifyGetKey {
  let cached = jwksCache.get(url);
  if (!cached) {
    cached = createRemoteJWKSet(new URL(url), {
      cooldownDuration: 30_000,
      cacheMaxAge: 3_600_000,
      timeoutDuration: 8_000
    });
    jwksCache.set(url, cached);
  }
  return cached;
}

/**
 * Constant-time string comparison for email checks.
 */
function timingSafeEqualString(a: string, b: string): boolean {
  const encoder = new TextEncoder();
  const aBytes = encoder.encode(a);
  const bBytes = encoder.encode(b);
  if (aBytes.length !== bBytes.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < aBytes.length; i++) {
    diff |= aBytes[i] ^ bBytes[i];
  }
  return diff === 0;
}

/**
 * Strictly extracts a Bearer token from an HTTP Authorization header.
 */
export function extractBearerToken(authHeader: string | null | undefined): string | null {
  if (!authHeader || typeof authHeader !== 'string') {
    return null;
  }
  const match = authHeader.trim().match(/^Bearer\s+([^\s]+)$/i);
  if (!match) {
    return null;
  }
  return match[1];
}

/**
 * Resolves and validates required server-side authentication configuration.
 * Fails closed when AUTHORIZED_EMAIL or Firebase project ID is missing or invalid.
 */
export function getAuthConfig(
  env?: FirebaseAuthEnv
): { ok: true; authorizedEmail: string; projectId: string } | { ok: false; error: string } {
  const rawEmail = env !== undefined
    ? env.AUTHORIZED_EMAIL
    : (typeof process !== 'undefined' ? process.env?.AUTHORIZED_EMAIL : undefined);

  const authorizedEmail = typeof rawEmail === 'string' ? rawEmail.trim().toLowerCase() : '';
  if (!authorizedEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(authorizedEmail)) {
    return {
      ok: false,
      error: 'Authentication configuration missing: AUTHORIZED_EMAIL must be configured on the server.'
    };
  }

  const rawProjectId = (env !== undefined
    ? env.FIREBASE_PROJECT_ID
    : (typeof process !== 'undefined' ? process.env?.FIREBASE_PROJECT_ID : undefined))
    || firebaseConfig.projectId;

  const projectId = typeof rawProjectId === 'string' ? rawProjectId.trim() : '';
  if (!projectId || !/^[a-z0-9-]+$/.test(projectId)) {
    return {
      ok: false,
      error: 'Authentication configuration missing: FIREBASE_PROJECT_ID is invalid or unavailable.'
    };
  }

  return { ok: true, authorizedEmail, projectId };
}

/**
 * Verifies a Firebase ID token using Web Crypto / RS256 (compatible with Cloudflare Workers, Bun, and Node.js 22+).
 * Validates signature, algorithm (RS256), expiration, issued-at, auth_time, issuer, audience, subject,
 * Google sign-in provider, email verification, and exact match against server-side AUTHORIZED_EMAIL.
 *
 * Never trusts any email header, query parameter, or body field supplied by the client.
 */
export async function verifyFirebaseRequestAuth(
  authHeader: string | null | undefined,
  env: FirebaseAuthEnv,
  options: VerifyAuthOptions = {}
): Promise<AuthVerificationResult> {
  // 1. Fail closed if server auth configuration is missing
  const config = getAuthConfig(env);
  if (!config.ok) {
    return {
      ok: false,
      status: 503,
      code: 'AUTH_CONFIG_MISSING',
      error: config.error
    };
  }

  // 2. Extract Bearer token
  const token = extractBearerToken(authHeader);
  if (!token) {
    return {
      ok: false,
      status: 401,
      code: 'MISSING_AUTH_TOKEN',
      error: 'Authentication required. Please sign in with your authorized Google account.'
    };
  }

  // 3. Structural sanity check before cryptographic verification
  const segments = token.split('.');
  if (token.length > 8192 || segments.length !== 3 || segments.some(s => s.length === 0)) {
    return {
      ok: false,
      status: 401,
      code: 'INVALID_AUTH_TOKEN',
      error: 'Invalid authentication token format.'
    };
  }

  const nowDate = options.now ?? new Date();
  const nowSec = Math.floor(nowDate.getTime() / 1000);
  const clockToleranceSec = 5;

  try {
    const jwks = options.jwks ?? getRemoteJwks();
    const { payload } = await jwtVerify(token, jwks, {
      algorithms: ['RS256'],
      issuer: `https://securetoken.google.com/${config.projectId}`,
      audience: config.projectId,
      clockTolerance: clockToleranceSec,
      currentDate: nowDate
    });

    // 4. Validate required Firebase claims
    const sub = typeof payload.sub === 'string' ? payload.sub.trim() : '';
    if (!sub || sub.length > 128) {
      return {
        ok: false,
        status: 401,
        code: 'INVALID_AUTH_TOKEN',
        error: 'Invalid authentication token: missing or invalid subject.'
      };
    }

    if (typeof payload.iat !== 'number' || !Number.isFinite(payload.iat) || payload.iat > nowSec + clockToleranceSec) {
      return {
        ok: false,
        status: 401,
        code: 'INVALID_AUTH_TOKEN',
        error: 'Invalid authentication token: invalid issued-at timestamp.'
      };
    }

    const authTime = payload.auth_time;
    if (typeof authTime !== 'number' || !Number.isFinite(authTime) || authTime > nowSec + clockToleranceSec) {
      return {
        ok: false,
        status: 401,
        code: 'INVALID_AUTH_TOKEN',
        error: 'Invalid authentication token: invalid auth_time claim.'
      };
    }

    if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) {
      return {
        ok: false,
        status: 401,
        code: 'INVALID_AUTH_TOKEN',
        error: 'Invalid authentication token: missing expiration claim.'
      };
    }

    // 5. Require Google as the Firebase sign-in provider
    const firebaseClaim = payload.firebase as { sign_in_provider?: unknown } | undefined;
    const signInProvider = typeof firebaseClaim?.sign_in_provider === 'string'
      ? firebaseClaim.sign_in_provider
      : '';
    if (signInProvider !== 'google.com') {
      return {
        ok: false,
        status: 403,
        code: 'INVALID_PROVIDER',
        error: 'Access denied: Google Sign-In is required.'
      };
    }

    // 6. Require verified email claim from Google/Firebase
    const rawClaimEmail = typeof payload.email === 'string' ? payload.email.trim().toLowerCase() : '';
    if (!rawClaimEmail) {
      return {
        ok: false,
        status: 403,
        code: 'MISSING_EMAIL',
        error: 'Access denied: Google account email is missing from token.'
      };
    }

    if (payload.email_verified !== true) {
      return {
        ok: false,
        status: 403,
        code: 'EMAIL_NOT_VERIFIED',
        error: 'Access denied: a verified Google email address is required.'
      };
    }

    // 7. Enforce owner-only AUTHORIZED_EMAIL (never echo configured email in error)
    if (!timingSafeEqualString(rawClaimEmail, config.authorizedEmail)) {
      return {
        ok: false,
        status: 403,
        code: 'UNAUTHORIZED_USER',
        error: 'Access denied: this Google account is not authorized to access MarketPulse India.'
      };
    }

    return {
      ok: true,
      user: {
        uid: sub,
        email: rawClaimEmail,
        emailVerified: true,
        provider: 'google.com',
        authTime,
        issuedAt: payload.iat,
        expiresAt: payload.exp,
        name: typeof payload.name === 'string' ? payload.name : undefined,
        picture: typeof payload.picture === 'string' ? payload.picture : undefined
      }
    };
  } catch (error) {
    if (error instanceof joseErrors.JWTExpired) {
      return {
        ok: false,
        status: 401,
        code: 'TOKEN_EXPIRED',
        error: 'Authentication token has expired. Please refresh your session or sign in again.'
      };
    }
    return {
      ok: false,
      status: 401,
      code: 'INVALID_AUTH_TOKEN',
      error: 'Invalid or unverifiable authentication token.'
    };
  }
}
