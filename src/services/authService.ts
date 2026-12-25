import {
  auth,
  googleProvider,
  signInWithPopup,
  firebaseSignOut,
  onIdTokenChanged,
  type User
} from './firebase.ts';

export interface AppUser {
  uid: string;
  email: string;
  emailVerified: boolean;
  displayName: string;
  photoURL?: string;
  provider: 'firebase-google' | 'secure-local' | 'guest';
  createdAt: string;
}

const LEGACY_LOCAL_SESSION_KEY = 'marketpulse_auth_session';
const LOCAL_USERS_VAULT_KEY = 'marketpulse_users_vault_secure';

type AuthListener = (user: AppUser | null, isReady: boolean) => void;
const listeners: Set<AuthListener> = new Set();
let currentUserState: AppUser | null = null;
let authReady = false;

/**
 * Returns true when running in a Vite production build or Node production mode.
 * Custom local accounts and demonstration account switching are disabled in production.
 */
export function isProductionEnvironment(): boolean {
  try {
    const metaEnv = (import.meta as unknown as { env?: { PROD?: boolean } }).env;
    if (metaEnv && typeof metaEnv.PROD === 'boolean') {
      return metaEnv.PROD;
    }
  } catch {
    // Fallback to process.env below
  }
  return typeof process !== 'undefined' && process.env?.NODE_ENV === 'production';
}

/**
 * Cryptographic hash helper preserved for unit test coverage and non-production local utilities.
 * Custom local auth itself is disabled in production builds.
 */
export async function hashPassword(password: string, salt: string): Promise<string> {
  const encoder = new TextEncoder();
  const data = encoder.encode(password + salt + '_marketpulse_secure_salt_2026');
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
}

function isGoogleProviderUser(firebaseUser: User): boolean {
  return firebaseUser.providerData.some(p => p.providerId === 'google.com');
}

function mapFirebaseUser(firebaseUser: User): AppUser {
  return {
    uid: firebaseUser.uid,
    email: firebaseUser.email || '',
    emailVerified: firebaseUser.emailVerified === true,
    displayName: firebaseUser.displayName || firebaseUser.email?.split('@')[0] || 'Authorized Owner',
    photoURL: firebaseUser.photoURL || undefined,
    provider: 'firebase-google',
    createdAt: firebaseUser.metadata.creationTime || new Date().toISOString()
  };
}

function notifyListeners() {
  listeners.forEach(cb => cb(currentUserState, authReady));
}

/**
 * Initializes Firebase Auth listener.
 * Never trusts localStorage session state or unverified local accounts.
 */
export function initializeAuth(): () => void {
  // Remove any legacy trusted-session entry from previous versions
  try {
    localStorage.removeItem(LEGACY_LOCAL_SESSION_KEY);
  } catch {
    // Ignore storage errors
  }

  const unsubscribeFirebase = onIdTokenChanged(auth, (firebaseUser: User | null) => {
    authReady = true;
    if (firebaseUser && isGoogleProviderUser(firebaseUser)) {
      currentUserState = mapFirebaseUser(firebaseUser);
    } else {
      currentUserState = null;
    }
    notifyListeners();
  });

  return () => {
    unsubscribeFirebase();
  };
}

export function subscribeAuth(listener: AuthListener): () => void {
  listeners.add(listener);
  listener(currentUserState, authReady);
  return () => {
    listeners.delete(listener);
  };
}

export function getCurrentUser(): AppUser | null {
  return currentUserState;
}

/**
 * Returns a fresh Firebase ID token for the currently signed-in Google user.
 * Never persists the token to localStorage or sessionStorage.
 */
export async function getFirebaseIdToken(forceRefresh = false): Promise<string | null> {
  const firebaseUser = auth.currentUser;
  if (!firebaseUser || !isGoogleProviderUser(firebaseUser)) {
    return null;
  }
  return firebaseUser.getIdToken(forceRefresh);
}

/**
 * Sign in using Firebase Google Authentication.
 * Backend authorization (AUTHORIZED_EMAIL + verified Google email + RS256 token verification)
 * is enforced on every /api/market/* request immediately after sign-in.
 */
export async function signInWithGoogle(): Promise<AppUser> {
  const result = await signInWithPopup(auth, googleProvider);
  const firebaseUser = result.user;

  if (!isGoogleProviderUser(firebaseUser)) {
    await firebaseSignOut(auth);
    throw new Error('Google Sign-In is required to access MarketPulse India.');
  }

  const user = mapFirebaseUser(firebaseUser);
  currentUserState = user;
  authReady = true;
  notifyListeners();
  return user;
}

/**
 * Disabled in production. Owner-only Firebase Google Sign-In is enforced.
 */
export async function registerSecureAccount(
  email: string,
  passwordClear: string,
  displayName: string
): Promise<AppUser> {
  if (isProductionEnvironment()) {
    throw new Error('Local account registration is disabled in production. Use Google Sign-In.');
  }
  if (!email || !email.includes('@')) {
    throw new Error('Please enter a valid email address.');
  }
  if (!passwordClear || passwordClear.length < 6) {
    throw new Error('Password must be at least 6 characters long.');
  }

  const salt = crypto.randomUUID();
  const passwordHash = await hashPassword(passwordClear, salt);
  const vaultRaw = localStorage.getItem(LOCAL_USERS_VAULT_KEY);
  const vault: Record<string, { uid: string; email: string; displayName: string; salt: string; passwordHash: string; createdAt: string }> =
    vaultRaw ? JSON.parse(vaultRaw) : {};

  const normalizedEmail = email.trim().toLowerCase();
  if (vault[normalizedEmail]) {
    throw new Error('An account with this email already exists. Please sign in.');
  }

  const uid = 'usr_' + crypto.randomUUID().slice(0, 12);
  const now = new Date().toISOString();
  vault[normalizedEmail] = {
    uid,
    email: normalizedEmail,
    displayName: displayName.trim() || normalizedEmail.split('@')[0],
    salt,
    passwordHash,
    createdAt: now
  };
  localStorage.setItem(LOCAL_USERS_VAULT_KEY, JSON.stringify(vault));
  throw new Error('Local accounts cannot access protected APIs. Please sign in with your authorized Google account.');
}

/**
 * Disabled in production. Owner-only Firebase Google Sign-In is enforced.
 */
export async function loginSecureAccount(
  _email: string,
  _passwordClear: string
): Promise<AppUser> {
  throw new Error('Local password login is disabled. Please sign in with your authorized Google account.');
}

/**
 * Disabled in production. Demonstration account switching is disabled for owner-only access.
 */
export async function switchTestTrader(_name: 'Alice' | 'Bob'): Promise<AppUser> {
  throw new Error('Demonstration account switching is disabled. Please sign in with your authorized Google account.');
}

/**
 * Signs out of Firebase Auth and clears in-memory session state.
 */
export async function signOutUser(): Promise<void> {
  try {
    await firebaseSignOut(auth);
  } catch (e) {
    console.warn('Firebase signout warning:', e);
  }
  try {
    localStorage.removeItem(LEGACY_LOCAL_SESSION_KEY);
  } catch {
    // Ignore storage errors
  }
  currentUserState = null;
  notifyListeners();
}
