import React, { useState } from 'react';
import { Lock, ShieldCheck, AlertCircle, LogOut, RefreshCw, Loader2 } from 'lucide-react';
import { signInWithGoogle, signOutUser, type AppUser } from '../../services/authService.ts';

export type AuthGateStatus =
  | 'initializing'
  | 'signed_out'
  | 'verifying'
  | 'authorized'
  | 'unauthorized'
  | 'error';

interface LoginGateProps {
  status: AuthGateStatus;
  errorMessage: string | null;
  currentUser: AppUser | null;
  onRetryVerification: () => void;
}

export const LoginGate: React.FC<LoginGateProps> = ({
  status,
  errorMessage,
  currentUser,
  onRetryVerification
}) => {
  const [isBusy, setIsBusy] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  const handleGoogleSignIn = async () => {
    setIsBusy(true);
    setLocalError(null);
    try {
      await signInWithGoogle();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Google Sign-In failed. Please try again.';
      setLocalError(msg);
    } finally {
      setIsBusy(false);
    }
  };

  const handleSignOut = async () => {
    setIsBusy(true);
    setLocalError(null);
    try {
      await signOutUser();
    } finally {
      setIsBusy(false);
    }
  };

  const activeError = localError || errorMessage;
  const isLoading = isBusy || status === 'initializing' || status === 'verifying';

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 flex items-center justify-center p-4 font-sans">
      <div className="w-full max-w-md bg-slate-900 border border-slate-800 rounded-2xl shadow-2xl overflow-hidden">
        <div className="p-8 space-y-6">
          {/* Brand Header */}
          <div className="flex flex-col items-center text-center space-y-3">
            <div className="w-12 h-12 rounded-xl bg-sky-500/15 border border-sky-400/30 flex items-center justify-center font-bold text-sky-400 text-lg font-mono">
              MP
            </div>
            <div>
              <h1 className="text-xl font-bold tracking-tight text-white">
                MarketPulse India
              </h1>
              <p className="text-xs text-slate-400 mt-1 flex items-center justify-center gap-1.5">
                <Lock className="w-3.5 h-3.5 text-emerald-400" />
                Private Owner Access Required
              </p>
            </div>
          </div>

          {/* Status States */}
          {(status === 'initializing' || status === 'verifying') && (
            <div className="py-6 flex flex-col items-center justify-center gap-3 text-slate-300">
              <Loader2 className="w-6 h-6 animate-spin text-sky-400" />
              <p className="text-xs font-medium">
                {status === 'initializing'
                  ? 'Checking secure session...'
                  : 'Verifying Google account authorization with server...'}
              </p>
            </div>
          )}

          {status === 'signed_out' && (
            <div className="space-y-4">
              <p className="text-xs text-slate-400 text-center leading-relaxed">
                Sign in with your authorized, verified Google account to access market data, analytics, watchlists, and trading journal records.
              </p>

              {activeError && (
                <div className="p-3 rounded-lg bg-red-950/40 border border-red-800/60 text-red-300 text-xs flex items-start gap-2">
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>{activeError}</span>
                </div>
              )}

              <button
                type="button"
                disabled={isLoading}
                onClick={handleGoogleSignIn}
                className="w-full flex items-center justify-center gap-3 py-3 px-4 rounded-xl bg-white hover:bg-slate-100 text-slate-900 text-sm font-semibold transition shadow-sm disabled:opacity-60 cursor-pointer"
              >
                <svg className="w-4 h-4" viewBox="0 0 24 24" aria-hidden="true">
                  <path
                    fill="#4285F4"
                    d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"
                  />
                  <path
                    fill="#34A853"
                    d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"
                  />
                  <path
                    fill="#FBBC05"
                    d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.06H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.94l2.85-2.22.81-.63z"
                  />
                  <path
                    fill="#EA4335"
                    d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.06l3.66 2.84c.87-2.6 3.3-4.52 6.16-4.52z"
                  />
                </svg>
                {isBusy ? 'Opening Google Sign-In...' : 'Sign in with Google'}
              </button>
            </div>
          )}

          {(status === 'unauthorized' || status === 'error') && (
            <div className="space-y-4">
              <div className="p-4 rounded-xl bg-red-950/40 border border-red-800/60 text-red-200 text-xs space-y-2">
                <div className="flex items-center gap-2 font-semibold text-red-300">
                  <AlertCircle className="w-4 h-4 shrink-0" />
                  <span>{status === 'unauthorized' ? 'Access Denied' : 'Verification Unavailable'}</span>
                </div>
                <p className="leading-relaxed">
                  {activeError || 'Your Google account is not authorized to access this application.'}
                </p>
                {currentUser?.email && (
                  <p className="text-[11px] text-red-300/80 pt-1 border-t border-red-800/40">
                    Signed in as: <span className="font-mono">{currentUser.email}</span>
                  </p>
                )}
              </div>

              <div className="flex flex-col gap-2.5">
                {status === 'error' && (
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={onRetryVerification}
                    className="w-full flex items-center justify-center gap-2 py-2.5 px-4 rounded-xl bg-sky-600 hover:bg-sky-500 text-white text-xs font-semibold transition cursor-pointer disabled:opacity-60"
                  >
                    <RefreshCw className="w-3.5 h-3.5" />
                    Retry Verification
                  </button>
                )}
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={handleSignOut}
                  className="w-full flex items-center justify-center gap-2 py-2.5 px-4 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 text-xs font-semibold transition cursor-pointer disabled:opacity-60"
                >
                  <LogOut className="w-3.5 h-3.5" />
                  Sign Out &amp; Switch Google Account
                </button>
              </div>
            </div>
          )}

          {/* Security Assurance Footer */}
          <div className="pt-4 border-t border-slate-800/80 flex items-start gap-2.5 text-[11px] text-slate-400">
            <ShieldCheck className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
            <p className="leading-relaxed">
              Every API request requires a server-verified Firebase Google ID token. No market data or broker credentials are accessible prior to authorization.
            </p>
          </div>
        </div>
      </div>
    </div>
  );
};
