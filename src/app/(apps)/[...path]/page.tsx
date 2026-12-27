import { AppCatchAll } from "@/plugins/app-catch-all";
import type { AppRoutePageProps } from "./types";

/**
 * The one page entry every app can use. An address that no file in src/app answers ends here, and the app that
 * claims it (`mailflare.app` in its package.json) shows its own screen. A new app needs no file in Mailflare.
 */
export default async function Page({ params }: AppRoutePageProps) {
	const { path } = await params;
	// Keep the path with its page when browser history restores the route.
	return <AppCatchAll pathname={`/${path.join("/")}`} />;
}
