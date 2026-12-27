import { permanentRedirect } from "next/navigation";
import type { PluginUpdateRedirectProps } from "./types";

export default async function PluginUpdateRedirect({ params }: PluginUpdateRedirectProps) {
	const { slug } = await params;
	permanentRedirect(`/updates/${encodeURIComponent(slug)}`);
}
