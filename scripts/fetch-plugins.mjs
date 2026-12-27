#!/usr/bin/env node
/**
 * Downloads the plugins `mailflare.config.json` names (the starter set when it names none), each at its exact version, into
 * `packages/plugin-<id>` (gitignored). `<id>` comes from the main organization's `plugin-<id>`, `owner/name` from that
 * GitHub account. Run before the resolver. A mismatched pin can be resolved interactively.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { fetchPinnedPlugins, linkPlugins } from "./fetch-plugins-utils.mjs";
import { planPluginDownloads, savePluginPinChoices } from "./plugin-version-prompt-utils.mjs";
import { parseListFile, requiredDownloads } from "./resolve-plugins-utils.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const listPath = join(root, "mailflare.config.json");
let entries = [];
let configText;
if (existsSync(listPath)) {
	try {
		const text = readFileSync(listPath, "utf8");
		entries = parseListFile(text).entries;
		configText = text;
	} catch (error) {
		console.warn(`mailflare.config.json is unreadable, downloading no plugins: ${error.message}`);
	}
}
const packagesDir = join(root, "packages");
const checkouts = new Map();
for (const directory of existsSync(packagesDir) ? readdirSync(packagesDir) : []) {
	const manifest = join(packagesDir, directory, "package.json");
	if (!existsSync(manifest) || !existsSync(join(packagesDir, directory, ".git"))) continue;
	const pkg = JSON.parse(readFileSync(manifest, "utf8"));
	if (pkg.mailflare?.id) checkouts.set(pkg.mailflare.id, { directory, version: pkg.version });
}
let plan;
try {
	plan = await planPluginDownloads({ entries, checkouts, configText, required: requiredDownloads(process.env) });
	if (plan.configText !== configText || plan.checkoutOverrides.size) savePluginPinChoices(listPath, configText, plan.configText);
} catch (error) {
	console.error(error.message);
	process.exit(1);
}
const { pins, checkoutOverrides } = plan;
let changed;
try {
	changed = fetchPinnedPlugins({ root, pins, checkoutOverrides });
} catch (error) {
	// The source is down, or the release is not there: the build stops rather than going on without the plugin.
	const wanted = Object.entries(pins).map(([id, pin]) => `${id} ${pin.version} (${pin.repo})`).join(", ");
	console.error(`Could not download the plugins mailflare.config.json lists: ${wanted}. ${error.message.split("\n")[0]}`);
	process.exit(1);
}
for (const [what, ids] of Object.entries(changed)) if (ids.length) console.log(`Plugins ${what}: ${ids.join(", ")}`);
// Plugins' npm dependencies: the default ones are in Mailflare's own package.json, so `npm ci` installed them; anything
// else is installed here. `--no-save` keeps package.json and the lock file.
const missing = Object.keys(pins).flatMap((id) => {
	const manifest = join(packagesDir, `plugin-${id}`, "package.json");
	if (!existsSync(manifest)) return [];
	return Object.entries(JSON.parse(readFileSync(manifest, "utf8")).dependencies ?? {}).filter(([name]) => !name.startsWith("@mailflare/") && !existsSync(join(root, "node_modules", name))).map(([name, range]) => `${name}@${range}`);
});
if (missing.length) {
	console.log(`Installing what the downloaded plugins need: ${missing.join(", ")}`);
	execFileSync(process.platform === "win32" ? "npm.cmd" : "npm", ["install", "--no-save", "--ignore-scripts", "--no-audit", "--no-fund", ...new Set(missing)], { cwd: root, stdio: "inherit" });
}
// After the install, which removes links it does not know about.
linkPlugins(root);
