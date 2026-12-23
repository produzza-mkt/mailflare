import { notFound } from "next/navigation";
import { getOidcConfig } from "@/lib/auth/oidc/config";
import { getEnv } from "@/lib/cloudflare";
import { authPageMetadata } from "../auth-metadata";
import { SsoConfirmedClient } from "./sso-confirmed-client";

export const dynamic = "force-dynamic";

export const generateMetadata = () => authPageMetadata("oidc.stepUp.pageTitle");

/** Where the provider's window ends after a step-up: it hands the answer to the waiting tab and closes. */
export default function SsoConfirmedPage() {
	const config = getOidcConfig(getEnv());
	if (!config) notFound();
	return <SsoConfirmedClient label={config.label} />;
}
