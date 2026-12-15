import { initializeApp, type FirebaseApp } from 'firebase/app';
import {
  browserLocalPersistence,
  getAuth,
  GoogleAuthProvider,
  onAuthStateChanged,
  setPersistence,
  signInWithPopup,
  type Auth,
  type User,
} from 'firebase/auth';
import firebaseConfig from '../../firebase-applet-config.json';

const SCOPES = ['https://www.googleapis.com/auth/drive'];

interface AuthContext {
  app: FirebaseApp;
  auth: Auth;
  provider: GoogleAuthProvider;
}

let cachedContext: AuthContext | null = null;
let initError: Error | null = null;

function getAuthContext(): AuthContext | null {
  if (cachedContext) return cachedContext;
  if (initError) return null;
  try {
    const app = initializeApp(firebaseConfig);
    const auth = getAuth(app);
    setPersistence(auth, browserLocalPersistence).catch(() => {
      // fallback to Firebase default persistence
    });
    const provider = new GoogleAuthProvider();
    for (const scope of SCOPES) {
      provider.addScope(scope);
    }
    cachedContext = { app, auth, provider };
    return cachedContext;
  } catch (err) {
    initError = err instanceof Error ? err : new Error('Failed to initialize Firebase Auth.');
    console.error('Firebase Auth initialization failed:', initError);
    return null;
  }
}

// Keep OAuth access token strictly in memory (never localStorage/sessionStorage)
let cachedAccessToken: string | null = null;

async function establishServerSession(accessToken: string): Promise<void> {
  await fetch('/api/auth/session', {
    method: 'POST',
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      'X-Requested-With': 'ColabControl',
    },
    body: JSON.stringify({ accessToken }),
  }).catch(() => {
    // Keep working with in-memory token even if session cookie call fails
  });
}

export async function hasActiveServerDriveSession(): Promise<boolean> {
  try {
    const res = await fetch('/api/auth/session', { credentials: 'include' });
    if (!res.ok) return false;
    const data = (await res.json()) as { active?: boolean };
    return Boolean(data.active);
  } catch {
    return false;
  }
}

export const initAuth = (
  onUserSignedIn: (user: User, hasDriveSession: boolean) => void,
  onUserSignedOut: () => void
) => {
  const ctx = getAuthContext();
  if (!ctx) {
    onUserSignedOut();
    return () => {};
  }
  return onAuthStateChanged(ctx.auth, async (user: User | null) => {
    if (user) {
      if (cachedAccessToken) {
        onUserSignedIn(user, true);
      } else {
        const active = await hasActiveServerDriveSession();
        onUserSignedIn(user, active);
      }
    } else {
      cachedAccessToken = null;
      onUserSignedOut();
    }
  });
};

export const googleSignIn = async (): Promise<{
  user: User;
  accessToken: string;
} | null> => {
  const ctx = getAuthContext();
  if (!ctx) {
    throw initError ?? new Error('Firebase Auth is not configured.');
  }
  try {
    const result = await signInWithPopup(ctx.auth, ctx.provider);
    const credential = GoogleAuthProvider.credentialFromResult(result);
    if (!credential?.accessToken) {
      throw new Error('Failed to retrieve Google access token.');
    }
    cachedAccessToken = credential.accessToken;
    await establishServerSession(cachedAccessToken);
    return { user: result.user, accessToken: cachedAccessToken };
  } catch (err) {
    const code =
      err && typeof err === 'object' && 'code' in err
        ? String((err as { code?: unknown }).code)
        : '';
    if (code === 'auth/unauthorized-domain') {
      const host = typeof window !== 'undefined' ? window.location.hostname : 'this domain';
      throw new Error(
        `Domain "${host}" is not authorized in Firebase Auth. Add it in Firebase Console → Authentication → Settings → Authorized domains.`
      );
    }
    if (code === 'auth/popup-blocked') {
      throw new Error('Sign-in popup was blocked by your browser. Allow popups for this site and try again.');
    }
    if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') {
      throw new Error('Google Sign-In popup was closed before completing.');
    }
    if (code === 'auth/api-key-not-valid.-please-pass-a-valid-api-key.' || code === 'auth/invalid-api-key') {
      throw new Error('Invalid Firebase API key in firebase-applet-config.json.');
    }
    throw err;
  }
};

export const getAccessToken = (): string | null => cachedAccessToken;

export const logout = async (): Promise<void> => {
  cachedAccessToken = null;
  await fetch('/api/auth/logout', {
    method: 'POST',
    credentials: 'include',
    headers: { 'X-Requested-With': 'ColabControl' },
  }).catch(() => {});
  const ctx = getAuthContext();
  if (ctx) {
    await ctx.auth.signOut();
  }
};
