import { getEnv } from "@/lib/cloudflare";
import { serveMailAutoconfig } from "@/lib/imap/autoconfig";
import { isNodeRuntime } from "@/lib/runtime";

/** Thunderbird-style mail autoconfiguration for the IMAP and submission listeners (docs/usage/mail-apps.md). */
export function GET(request: Request) {
	return serveMailAutoconfig(request, process.env, isNodeRuntime(getEnv()));
}
export const dynamic = "force-dynamic";
