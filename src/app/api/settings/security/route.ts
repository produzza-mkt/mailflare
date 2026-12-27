import { NextResponse } from "next/server";
import { getEnv } from "@/lib/cloudflare";
import { requireSessionUser } from "@/lib/api/auth";
import { hasPasswordHash } from "@/lib/auth/password";
import { countUnusedRecoveryCodes } from "@/lib/auth/recovery-codes";
import { listPasskeys } from "@/lib/auth/webauthn/credentials";
import { isPasswordLoginEnabled } from "@/lib/auth/password-policy";
import { getOidcConfig } from "@/lib/auth/oidc/config";
import { getLinkedIdentity } from "@/lib/auth/oidc/identities";

export async function GET(request: Request) {
	const env = getEnv();
	const auth = await requireSessionUser(env, request);
	if (auth.error) return auth.error;
	const oidcConfig = getOidcConfig(env);
	const [passkeys, recoveryCodesLeft, identity] = await Promise.all([
		listPasskeys(env, auth.user.id),
		countUnusedRecoveryCodes(env, auth.user.id),
		oidcConfig ? getLinkedIdentity(env, auth.user.id, oidcConfig.issuer) : null,
	]);
	const passwordLoginEnabled = isPasswordLoginEnabled(env);
	return NextResponse.json({
		// A password that can be used here, so no step-up dialog offers one while password sign-in is off.
		passwordSet: hasPasswordHash(auth.user.passwordHash) && passwordLoginEnabled,
		passwordLoginEnabled,
		oidc: oidcConfig
			? { label: oidcConfig.label, linked: !!identity, linkedAt: identity?.createdAt.toISOString() ?? null }
			: null,
		requireSecondFactor: auth.user.requireSecondFactor,
		totpEnabled: auth.user.totpEnabled,
		recoveryCodesLeft,
		passkeys: passkeys
			.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
			.map((passkey) => ({
				id: passkey.id,
				name: passkey.name,
				createdAt: passkey.createdAt.toISOString(),
				lastUsedAt: passkey.lastUsedAt?.toISOString() ?? null,
				backedUp: passkey.backedUp,
				deviceType: passkey.deviceType,
				aaguid: passkey.aaguid,
			})),
	}, { headers: { "Cache-Control": "no-store" } });
}
