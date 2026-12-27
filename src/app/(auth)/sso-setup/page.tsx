import { notFound } from "next/navigation";
import { AuthGuard } from "@/components/auth/auth-guard";
import { getOidcConfig } from "@/lib/auth/oidc/config";
import { getEnv } from "@/lib/cloudflare";
import { authPageMetadata } from "../auth-metadata";
import { SsoSetupClient } from "./sso-setup-client";

export const dynamic = "force-dynamic";

export const generateMetadata = () => authPageMetadata("oidc.setup.title");

/** Where a setup link lands: the account is linked to the provider's identity, then signed in. */
export default function SsoSetupPage() {
	const config = getOidcConfig(getEnv());
	if (!config) notFound();
	return (
		<AuthGuard mode="public" allowAuthenticated>
			<SsoSetupClient label={config.label} />
		</AuthGuard>
	);
}
