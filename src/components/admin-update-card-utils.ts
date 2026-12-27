import type { MigrationStatusResponse, UpdateStatusResponse, UpdateWorkflowResponse } from "./admin-update-card-types";

export async function getApplicationUpdateStatus(): Promise<UpdateStatusResponse> {
	const response = await fetch("/api/admin/update", { cache: "no-store" });
	const data = (await response.json()) as UpdateStatusResponse;

	if (!response.ok) {
		throw new Error(data.error ?? "Could not check for updates");
	}

	return data;
}

export async function triggerApplicationUpdate(): Promise<UpdateWorkflowResponse> {
	const response = await fetch("/api/admin/update", { method: "POST" });
	const data = (await response.json()) as UpdateWorkflowResponse;

	if (!response.ok) {
		throw new Error(data.error ?? "Could not start the update");
	}

	return data;
}

export async function getMigrationStatus(): Promise<MigrationStatusResponse> {
	const response = await fetch("/api/admin/migrations", { cache: "no-store" });
	const data = (await response.json()) as MigrationStatusResponse;
	if (!response.ok) throw new Error(data.error ?? "Could not check database migrations");
	return data;
}

export async function applyDatabaseMigrations(): Promise<MigrationStatusResponse> {
	const response = await fetch("/api/admin/migrations", { method: "POST" });
	const data = (await response.json()) as MigrationStatusResponse;
	if (!response.ok) throw new Error(data.error ?? "Could not apply database migrations");
	return data;
}

export async function saveUpdateSettings(values: { autoUpdate?: boolean; channel?: "release" | "commit" }): Promise<void> {
	const response = await fetch("/api/admin/update", {
		method: "PATCH",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(values),
	});
	if (!response.ok) {
		const data = (await response.json().catch(() => ({}))) as { error?: string };
		throw new Error(data.error ?? "Could not save the update settings");
	}
}

/**
 * The variable (or name) and one short sentence for each row of the setup block, keyed by variable or check id.
 * English only, like the setup check messages from the server.
 */
export const SETUP_ROWS: Record<string, { name?: string; description: string }> = {
	GITHUB_UPDATE_TOKEN: { description: "GitHub token that lets Mailflare start updates in your repository." },
	GITHUB_UPDATE_REPO: { description: "Your Mailflare repository on GitHub, written as owner/name." },
	"setup:Cloudflare API credentials": { name: "CF_TOKEN", description: "Cloudflare API token for domains and mail routing; CF_API_KEY with CF_EMAIL also works." },
	"setup:D1 database": { name: "DB", description: "The Worker's D1 database binding, set in wrangler.jsonc." },
	"setup:Database": { name: "DATABASE_URL", description: "Address of the database where Mailflare stores its data." },
	"setup:Object storage": { name: "S3_BUCKET", description: "Storage for mail and files; Vercel Blob or B2 variables also work." },
	"setup:Outbound mail": { name: "SMTP_URL", description: "Server used to send mail; CF_ACCOUNT_ID with CF_TOKEN also works." },
	"system-mail": { name: "SYSTEM_EMAIL_FROM", description: "Sender address for password reset mail, on a domain that can send." },
	"account-cleanup": { description: "Some cleanup failed after an account change; check the app's logs." },
	"app-addresses": { description: "An app cannot be installed because another app uses its address." },
};
