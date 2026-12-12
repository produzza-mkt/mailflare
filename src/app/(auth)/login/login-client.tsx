"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import {
	browserSupportsWebAuthn,
	browserSupportsWebAuthnAutofill,
	startAuthentication,
	WebAuthnAbortService,
} from "@simplewebauthn/browser";
import { KeyRound, Mail, ShieldCheck } from "@/components/icons";
import { useLanguage } from "@/components/language-provider";
import { AuthShell } from "@/components/auth/auth-shell";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { TurnstileField } from "@/components/auth/turnstile";
import { Alert } from "@/design-system";
import { SsoSignIn, useSsoReturn } from "@/components/auth/sso-sign-in";
import type { SsoLoginOptions } from "@/lib/auth/oidc/client-types";
import { authErrorText } from "@/lib/auth/error-messages";
import { retryAfterSeconds } from "@/lib/auth/retry-after";
import { isPasskeyCancellation } from "@/lib/auth/webauthn/browser-errors";
import {
	finishPasskeyLogin,
	requestPasskeyLoginOptions,
	submitLogin,
	submitMfaCode,
	submitPasskeyLogin,
	submitPasskeyMfa,
	submitSsoLink,
} from "./utils";

export function LoginClient({ adding = false, sso = null }: { adding?: boolean; sso?: SsoLoginOptions | null }) {
  const { t } = useLanguage();
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [turnstileReset, setTurnstileReset] = useState(0);
  // Set once the password is accepted for an account with a second factor.
  const [challengeToken, setChallengeToken] = useState<string | null>(null);
  const [methods, setMethods] = useState<string[]>([]);
  const [code, setCode] = useState("");
  // Fork (rc2 L3): an SSO sign-in that waits for this account's password before binding it.
  const [linkPending, setLinkPending] = useState<{ linkToken: string; email: string } | null>(null);
  const [linkPassword, setLinkPassword] = useState("");
  const runningRef = useRef(false);

  // Where an SSO sign-in that stopped for the second step continues afterwards.
  const ssoNextRef = useRef<string | null>(null);
  const [showPasswordLogin, setShowPasswordLogin] = useState(!sso?.passwordDisabled);

  const finish = useCallback((redirect?: string) => {
    router.replace(ssoNextRef.current ?? redirect ?? "/inbox");
    router.refresh();
  }, [router]);

  // Back from the provider: an error to show, or an SSO sign-in waiting for this account's second step.
  useSsoReturn({
    onError: setError,
    onSecondStep: (next) => {
      ssoNextRef.current = next.redirect ?? null;
      setChallengeToken(next.challengeToken);
      setMethods(next.methods);
    },
    onLinkRequired: (next) => {
      ssoNextRef.current = next.redirect ?? null;
      setLinkPending({ linkToken: next.linkToken, email: next.email });
    },
  });

  async function onSubmitLink(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!linkPending) return;
    setLoading(true);
    setError(null);
    try {
      const { ok, status, retryAfter, data } = await submitSsoLink(linkPending.linkToken, linkPassword, new FormData(e.currentTarget).get("turnstileToken"));
      // A failed Turnstile check (400) leaves the link token unspent (rc2 F1): try again on this screen.
      if (!ok && status === 400 && data.code === "verification_failed") {
        setError(authErrorText(data.code, t, "auth.loginFailed"));
        setTurnstileReset((value) => value + 1);
        return;
      }
      // Too many attempts (429) is answered before the link token is spent: stay on this screen and show the wait.
      if (!ok && status === 429) {
        const wait = retryAfterSeconds(retryAfter);
        setError(wait ? t("authError.rateLimitedWait", { seconds: String(wait) }) : authErrorText(data.code, t, "auth.loginFailed"));
        setTurnstileReset((value) => value + 1);
        return;
      }
      // The link token is single use: whatever else the answer, a new attempt starts at the provider.
      setLinkPending(null);
      setLinkPassword("");
      if (!ok) {
        setError(data.code === "password_incorrect" || data.code === "session_expired" ? t("sso.link.expired") : authErrorText(data.code, t, "auth.loginFailed"));
        return;
      }
      if (data.mfaRequired && data.challengeToken) {
        setChallengeToken(data.challengeToken);
        setMethods(data.methods ?? []);
        return;
      }
      finish(data.redirect);
    } catch {
      setLinkPending(null);
      setError(t("auth.loginUnreachable"));
    } finally {
      setLoading(false);
    }
  }

  // Offer saved passkeys through the browser's credential picker. This is
  // conditional mediation: it never opens a modal on its own.
  useEffect(() => {
    let cancelled = false;
    if (!browserSupportsWebAuthn()) return;
    void (async () => {
      try {
        if (!(await browserSupportsWebAuthnAutofill())) return;
        const options = await requestPasskeyLoginOptions();
        if (cancelled || !options.options || !options.ceremonyToken) return;
        const response = await startAuthentication({
          optionsJSON: options.options as Parameters<typeof startAuthentication>[0]["optionsJSON"],
          useBrowserAutofill: true,
        });
        if (cancelled || runningRef.current) return;
        runningRef.current = true;
        setLoading(true);
        const { ok, data } = await finishPasskeyLogin(options, response);
        if (ok) finish(data.redirect);
      } catch {
        // No credential chosen, a cancelled prompt, or an unavailable
        // autofill surface is not an error on page load.
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
      WebAuthnAbortService.cancelCeremony();
    };
  }, [finish]);

  async function onPasskey() {
    if (!browserSupportsWebAuthn()) {
      setError(t("passkey.browserUnsupported"));
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const { ok, data } = await submitPasskeyLogin();
      if (!ok) {
        setError(authErrorText(data.code, t, "passkey.loginFailed"));
        return;
      }
      finish(data.redirect);
    } catch (err) {
      setError(isPasskeyCancellation(err) ? t("authError.passkeyCancelled") : t("authError.passkeyUnavailable"));
    } finally {
      setLoading(false);
    }
  }

  async function onPasskeyMfa() {
    if (!challengeToken) return;
    setLoading(true);
    setError(null);
    try {
      const { ok, data } = await submitPasskeyMfa(challengeToken);
      if (!ok) {
        if (data.code === "passkey_expired") {
          setChallengeToken(null);
          setMethods([]);
        }
        setError(authErrorText(data.code, t, "passkey.loginFailed"));
        return;
      }
      finish(data.redirect);
    } catch (err) {
      setError(isPasskeyCancellation(err) ? t("authError.passkeyCancelled") : t("authError.passkeyUnavailable"));
    } finally {
      setLoading(false);
    }
  }

  async function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setLoading(true);
    setError(null);

    try {
      const { ok, data } = await submitLogin(new FormData(e.currentTarget));
      if (!ok) {
        setError(authErrorText(data.code, t, "auth.loginFailed"));
        setTurnstileReset((value) => value + 1);
        return;
      }
      if (data.mfaRequired && data.challengeToken) {
        setChallengeToken(data.challengeToken);
        setMethods(data.methods ?? []);
        return;
      }
      finish(data.redirect);
    } catch (error) {
      setError(
        error instanceof DOMException && error.name === "TimeoutError"
          ? t("auth.loginTimeout")
          : t("auth.loginUnreachable"),
      );
      setTurnstileReset((value) => value + 1);
    } finally {
      setLoading(false);
    }
  }

  async function onSubmitCode(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!challengeToken) return;
    setLoading(true);
    setError(null);
    try {
      const { ok, data } = await submitMfaCode(challengeToken, code);
      if (!ok) {
        if (data.code === "passkey_expired") {
          setChallengeToken(null);
          setMethods([]);
          setCode("");
        }
        setError(authErrorText(data.code, t, "auth.codeMismatch"));
        return;
      }
      finish(data.redirect);
    } catch {
      setError(t("auth.loginUnreachable"));
    } finally {
      setLoading(false);
    }
  }

  if (linkPending && !challengeToken) {
    return (
      <AuthShell icon={Mail} title={t("sso.link.title")} description={t("sso.link.description", { email: linkPending.email })}>
        <form method="post" onSubmit={onSubmitLink} className="space-y-5" data-testid="sso-link-form">
          <input type="email" name="email" autoComplete="username" value={linkPending.email} readOnly hidden />
          <div className="space-y-2">
            <Label htmlFor="sso-link-password">{t("auth.password")}</Label>
            <Input
              id="sso-link-password"
              name="password"
              type="password"
              autoComplete="current-password"
              autoFocus
              value={linkPassword}
              onChange={(event) => setLinkPassword(event.target.value)}
              required
            />
          </div>
          <TurnstileField resetSignal={turnstileReset} />
          <Button type="submit" className="h-11 w-full rounded-full px-6 active:scale-[0.98]" disabled={loading || !linkPassword}>
            {loading ? t("auth.signingIn") : t("sso.link.confirm")}
          </Button>
          <button
            type="button"
            className="w-full text-center text-sm text-neutral-500 hover:text-neutral-800"
            onClick={() => {
              setLinkPending(null);
              setLinkPassword("");
              setError(null);
            }}
          >
            {t("auth.backToSignIn")}
          </button>
        </form>
      </AuthShell>
    );
  }

  if (challengeToken) {
    // An empty method list means the server did not say, so keep the code
    // field: it is the only method that can still work.
    const hasCodeMethods = methods.length === 0 || methods.includes("totp") || methods.includes("recovery");
    const canUsePasskey = methods.includes("passkey");
    const description = canUsePasskey
      ? hasCodeMethods
        ? t("auth.mfaPasskeyOrCodeDescription")
        : t("auth.mfaPasskeyDescription")
      : methods.length === 0 || methods.includes("recovery")
        ? t("auth.mfaDescription")
        : t("auth.mfaCodeDescription");
    const codeLabel = methods.includes("recovery") ? t("auth.codeOrRecovery") : t("auth.codeLabel");
    return (
      <AuthShell
        icon={ShieldCheck}
        title={t("auth.mfaTitle")}
        description={description}
      >
        <form onSubmit={onSubmitCode} className="space-y-5">
          {canUsePasskey && (
            <div className="space-y-4">
              <Button
                type="button"
                className="h-11 w-full rounded-full"
                disabled={loading}
                onClick={() => void onPasskeyMfa()}
              >
                <KeyRound className="h-4 w-4" />
                {t("passkey.usePasskey")}
              </Button>
              {hasCodeMethods && (
                <p className="text-center text-xs uppercase tracking-wide text-neutral-400">{t("passkey.orCode")}</p>
              )}
            </div>
          )}
          {hasCodeMethods && (
            <>
              <div className="space-y-2">
                <Label htmlFor="code">{codeLabel}</Label>
                <Input
                  id="code"
                  name="code"
                  value={code}
                  onChange={(event) => setCode(event.target.value)}
                  inputMode="text"
                  autoComplete="one-time-code"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  autoFocus
                  placeholder={t("auth.codePlaceholder")}
                  aria-invalid={error ? true : undefined}
                  aria-describedby={error ? "mfa-error" : undefined}
                  required={hasCodeMethods}
                />
              </div>
              <Button type="submit" className="h-11 w-full rounded-full px-6 active:scale-[0.98]" disabled={loading}>
                {loading ? t("auth.verifying") : t("auth.verify")}
              </Button>
            </>
          )}
          {error && (
            <p id="mfa-error" role="alert" className="rounded-2xl border border-red-100 bg-red-50 px-4 py-3 text-sm font-medium text-red-700">
              {error}
            </p>
          )}
          {!hasCodeMethods && (
            <p className="text-xs leading-5 text-neutral-500">{t("passkey.lostAllHint")}</p>
          )}
          <button
            type="button"
            className="w-full text-center text-sm text-neutral-500 hover:text-neutral-800"
            onClick={() => {
              setChallengeToken(null);
              setMethods([]);
              setCode("");
              setError(null);
            }}
          >
            {t("auth.backToSignIn")}
          </button>
        </form>
      </AuthShell>
    );
  }

  return (
    <AuthShell
      icon={Mail}
      title={adding ? t("auth.addAnother") : t("auth.signIn")}
      description={
        adding
          ? t("auth.addDescription")
          : t("auth.signInDescription")
      }
    >
      {sso && <SsoSignIn options={sso} adding={adding} disabled={loading} showSeparator={showPasswordLogin} />}
      {sso && !showPasswordLogin && error && (
        <Alert id="login-error" tone="danger" role="alert" className="mt-5">{error}</Alert>
      )}
      {sso && !showPasswordLogin && (
        <div className="mt-6 text-center">
          <Button type="button" variant="ghost" size="sm" className="text-xs text-fg-muted" onClick={() => setShowPasswordLogin(true)}>
            {t("sso.adminSignIn")}
          </Button>
        </div>
      )}
      {showPasswordLogin && <form method="post" onSubmit={onSubmit} className="space-y-5">
        <div className="space-y-2">
          <Label htmlFor="email">{t("auth.email")}</Label>
          <Input
            id="email"
            name="email"
            type="email"
            autoComplete="username webauthn"
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? "login-error" : undefined}
            required
          />
        </div>
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <Label htmlFor="password">{t("auth.password")}</Label>
            <Link href="/forgot-password" className="text-xs font-medium text-blue-600 hover:underline">
              {t("auth.forgotPassword")}
            </Link>
          </div>
          <Input
            id="password"
            name="password"
            type="password"
            autoComplete="current-password"
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? "login-error" : undefined}
            required
          />
        </div>
        {error && (
          <p id="login-error" role="alert" className="rounded-2xl border border-red-100 bg-red-50 px-4 py-3 text-sm font-medium text-red-700">
            {error}
          </p>
        )}
        <TurnstileField resetSignal={turnstileReset} />
        <Button
          type="submit"
          className="h-11 w-full rounded-full px-6 active:scale-[0.98]"
          disabled={loading}
        >
          {loading ? t("auth.signingIn") : t("auth.signIn")}
        </Button>
        <p className="text-center text-xs uppercase tracking-wide text-neutral-400">{t("passkey.or")}</p>
        <Button
          type="button"
          variant="outline"
          className="h-11 w-full rounded-full"
          disabled={loading}
          onClick={() => void onPasskey()}
        >
          <KeyRound className="h-4 w-4" />
          {t("passkey.signIn")}
        </Button>
        <details className="text-center">
          <summary className="cursor-pointer list-none text-xs font-medium text-neutral-500 underline decoration-neutral-300 underline-offset-2 hover:text-neutral-800 [&::-webkit-details-marker]:hidden">
            {t("passkey.cantUse")}
          </summary>
          <p className="mt-2 rounded-2xl border border-neutral-100 bg-neutral-50/60 px-4 py-3 text-left text-xs leading-5 text-neutral-500">
            {t("passkey.lostAllHint")}
          </p>
        </details>
      </form>}
    </AuthShell>
  );
}
