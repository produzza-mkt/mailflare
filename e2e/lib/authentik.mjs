// Authentik configured through its REST API (bootstrap token), idempotently, so every run is the same.
import { secrets, web, waitFor } from "./stack.mjs";

export const AK_HOST = "auth.e2e.test";
export const APPS = {
	single: { slug: "mf-single", appHost: "mail.e2e.test" },
	alpha: { slug: "mf-alpha", appHost: "mail.alpha.test" },
	beta: { slug: "mf-beta", appHost: "mail.beta.test" },
};
export const issuerOf = (key) => `https://${AK_HOST}/application/o/${APPS[key].slug}/`;

export async function ak(method, path, body) {
	const res = await web({ host: AK_HOST, method, path: `/api/v3${path}`, body, headers: { Authorization: `Bearer ${secrets().AK_API_TOKEN}`, Accept: "application/json" } });
	if (res.status >= 300) throw new Error(`authentik ${method} ${path} -> ${res.status} ${res.text.slice(0, 800)}`);
	return res.status === 204 ? null : res.json();
}

export async function waitForAuthentik() {
	await waitFor(async () => (await web({ host: AK_HOST, path: "/-/health/ready/" }).catch(() => null))?.status === 200, 600_000, "authentik ready");
	// The bootstrap token is created by the worker's startup tasks; wait until the API accepts it.
	await waitFor(async () => (await ak("GET", "/core/users/me/").catch(() => null))?.user, 600_000, "authentik API token");
	// Default flows and scope mappings come from blueprints the worker applies after start.
	await waitFor(async () => {
		const r = await ak("GET", "/propertymappings/provider/scope/?page_size=100").catch(() => null);
		const managed = new Set((r?.results ?? []).map((m) => m.managed));
		const flows = await ak("GET", "/flows/instances/?slug=default-provider-invalidation-flow").catch(() => null);
		return managed.has("goauthentik.io/providers/oauth2/scope-offline_access") && flows?.results?.length;
	}, 900_000, "authentik default blueprints");
}

async function one(path, query) {
	const res = await ak("GET", `${path}?${new URLSearchParams(query)}`);
	return res.results?.[0] ?? null;
}

async function flowPk(slug) {
	// On a fresh Authentik the default blueprints are applied by the worker after the API is already up: wait for them.
	const deadline = Date.now() + 300_000;
	for (;;) {
		const flow = await one("/flows/instances/", { slug });
		if (flow) return flow.pk;
		if (Date.now() > deadline) throw new Error(`authentik flow ${slug} missing after 5 min`);
		await new Promise((resolve) => setTimeout(resolve, 5000));
	}
}

export async function scopeMapping(managed) {
	const m = await one("/propertymappings/provider/scope/", { managed });
	if (!m) throw new Error(`scope mapping ${managed} missing`);
	return m.pk;
}

/** Creates or updates the custom email mapping, the three providers and applications. */
export async function configureAuthentik({ authorizationFlow = "default-provider-authorization-implicit-consent", refreshThreshold } = {}) {
	const s = secrets();
	const signing = await one("/crypto/certificatekeypairs/", { name: "authentik Self-signed Certificate", has_key: "true" });
	if (!signing) throw new Error("authentik self-signed certificate missing");
	let email = await one("/propertymappings/provider/scope/", { name: "mfe2e email (verified)" });
	const emailBody = {
		name: "mfe2e email (verified)",
		scope_name: "email",
		description: "Email address (verified by administrators)",
		expression: 'return {"email": request.user.email, "email_verified": True}',
	};
	email = email ? await ak("PUT", `/propertymappings/provider/scope/${email.pk}/`, emailBody) : await ak("POST", "/propertymappings/provider/scope/", emailBody);
	const mappings = [
		await scopeMapping("goauthentik.io/providers/oauth2/scope-openid"),
		await scopeMapping("goauthentik.io/providers/oauth2/scope-profile"),
		await scopeMapping("goauthentik.io/providers/oauth2/scope-offline_access"),
		email.pk,
	];
	const authFlow = await flowPk(authorizationFlow);
	const invalidation = await flowPk("default-provider-invalidation-flow");
	const result = {};
	for (const [key, app] of Object.entries(APPS)) {
		const body = {
			name: `mfe2e ${key}`,
			authorization_flow: authFlow,
			invalidation_flow: invalidation,
			client_type: "confidential",
			// 2026.x: an empty list allows no grant at all ("Invalid grant_type for provider").
			grant_types: ["authorization_code", "refresh_token"],
			client_id: s.OIDC[key].clientId,
			client_secret: s.OIDC[key].clientSecret,
			redirect_uris: [{ matching_mode: "strict", url: `https://${app.appHost}/api/auth/oidc/callback` }],
			signing_key: signing.pk,
			property_mappings: mappings,
			include_claims_in_id_token: true,
			sub_mode: "hashed_user_id",
			access_token_validity: "minutes=5",
			refresh_token_validity: "days=30",
			...(refreshThreshold ? { refresh_token_threshold: refreshThreshold } : {}),
			logout_uri: `https://${app.appHost}/api/auth/oidc/backchannel-logout`,
			logout_method: "backchannel",
		};
		const existing = await one("/providers/oauth2/", { name: body.name });
		const provider = existing ? await ak("PUT", `/providers/oauth2/${existing.pk}/`, body) : await ak("POST", "/providers/oauth2/", body);
		const appBody = { name: `mfe2e ${key}`, slug: app.slug, provider: provider.pk, policy_engine_mode: "any" };
		const existingApp = await one("/core/applications/", { slug: app.slug, superuser_full_list: "true" }); // the list hides apps bound to groups the token user is not in
		const application = existingApp ? await ak("PUT", `/core/applications/${app.slug}/`, appBody) : await ak("POST", "/core/applications/", appBody);
		result[key] = { provider, application };
	}
	return result;
}

export async function patchProvider(key, patch) {
	const p = await one("/providers/oauth2/", { name: `mfe2e ${key}` });
	return ak("PATCH", `/providers/oauth2/${p.pk}/`, patch);
}

/** Creates (or resets) an Authentik user with a password; returns `{ pk, username, email }`. */
export async function ensureUser({ username, email, name = username, password, active = true }) {
	let user = await one("/core/users/", { username });
	const body = { username, email, name, is_active: active, path: "users/mfe2e" };
	user = user ? await ak("PATCH", `/core/users/${user.pk}/`, body) : await ak("POST", "/core/users/", body);
	if (password) await ak("POST", `/core/users/${user.pk}/set_password/`, { password });
	return user;
}
export async function setUserActive(pk, active) { return ak("PATCH", `/core/users/${pk}/`, { is_active: active }); }
export async function deleteUser(pk) { return ak("DELETE", `/core/users/${pk}/`); }
/** A user's provider sessions. 2026.8 ignores `?user=` on this endpoint (returns everyone's), so filter here. */
export async function userSessions(pk) {
	const all = [];
	for (let page = 1; page < 50; page += 1) {
		const r = await ak("GET", `/core/authenticated_sessions/?page_size=100&page=${page}`);
		all.push(...(r.results ?? []));
		if (!r.pagination?.next) break;
	}
	return all.filter((s) => (s.user?.pk ?? s.user) === pk);
}
export async function events(query = {}) { return (await ak("GET", `/events/events/?${new URLSearchParams({ ordering: "-created", page_size: "50", ...query })}`)).results ?? []; }
export async function refreshTokens(query = {}) { return (await ak("GET", `/oauth2/refresh_tokens/?${new URLSearchParams(query)}`)).results ?? []; }
