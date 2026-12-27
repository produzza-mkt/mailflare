import { chmodSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { clearScreenDown, cursorTo, emitKeypressEvents, moveCursor } from "node:readline";
import { isDeepStrictEqual } from "node:util";
import { parseListFile, pluginDownloads, PluginVersionMismatch } from "./resolve-plugins-utils.mjs";

export async function planPluginDownloads({ entries, checkouts, configText, required }) {
	const local = new Map([...checkouts].map(([id, checkout]) => [id, checkout.version]));
	const checkoutOverrides = new Map();
	const interactive = process.stdin.isTTY && process.stderr.isTTY && !process.env.CI;
	for (;;) {
		try {
			const pins = pluginDownloads(entries, local, undefined, undefined, required);
			return { pins, configText, checkoutOverrides };
		} catch (error) {
			if (!interactive || !(error instanceof PluginVersionMismatch) || !entries.includes(error.entry)) throw error;
			const { entry, checkout } = error;
			const config = JSON.parse(configText);
			if (config.plugins[entry.key] !== entry.version) throw error;
			const folder = checkouts.get(entry.id);
			const choice = await choose(`Plugin ${entry.id} has different versions in your checkout and mailflare.config.json.`, [
				"Do nothing",
				`Use v${checkout} (as installed version)`,
				`Update to v${entry.version} (as configured in mailflare.config.json)`,
			]);
			if (choice === 0) throw error;
			if (choice === 1) {
				configText = updatePin(configText, config, entry.key, checkout);
				entries = parseListFile(configText).entries;
				continue;
			}
			if (choice !== 2 || await choose(`Replace packages/${folder.directory} with ${entry.id} ${entry.version}? The current checkout will be backed up.`, [
				"Cancel",
				"Confirm replacement",
			]) !== 1) throw new Error("Plugin version selection cancelled.");
			checkoutOverrides.set(entry.id, folder);
			local.delete(entry.id);
		}
	}
}

/** Replace only the version token whose change produces the requested config. */
function updatePin(text, config, key, version) {
	const expected = { ...config, plugins: { ...config.plugins, [key]: version } };
	for (const token of text.matchAll(/"(?:[^"\\]|\\.)*"/g)) {
		if (JSON.parse(token[0]) !== key) continue;
		const offset = token.index + token[0].length;
		const property = /^\s*:\s*("(?:[^"\\]|\\.)*")/.exec(text.slice(offset));
		if (!property) continue;
		const end = offset + property[0].length;
		const updated = text.slice(0, end - property[1].length) + JSON.stringify(version) + text.slice(end);
		if (isDeepStrictEqual(JSON.parse(updated), expected)) return updated;
	}
	throw new Error(`Could not update the ${key} version in mailflare.config.json.`);
}

export function savePluginPinChoices(listPath, original, updated) {
	const file = realpathSync(listPath);
	if (readFileSync(file, "utf8") !== original) throw new Error("mailflare.config.json changed during plugin selection. Run the command again.");
	if (original === updated) return;
	const staging = mkdtempSync(join(dirname(file), ".mailflare-config-"));
	try {
		const next = join(staging, "config.json");
		writeFileSync(next, updated);
		chmodSync(next, statSync(file).mode & 0o777);
		if (readFileSync(file, "utf8") !== original) throw new Error("mailflare.config.json changed during plugin selection. Run the command again.");
		renameSync(next, file);
	} finally {
		rmSync(staging, { recursive: true, force: true });
	}
}

function choose(question, options) {
	const input = process.stdin;
	const output = process.stderr;
	const wasRaw = input.isRaw;
	const wasFlowing = input.readableFlowing === true;
	const useColor = output.hasColors();
	let selected = 0;
	return new Promise((resolve) => {
		const draw = () => output.write(options.map((option, index) => {
			if (index !== selected) return `  ${option}\n`;
			const row = `> ${option}`;
			return useColor ? `\x1b[32m${row}\x1b[0m\n` : `${row}\n`;
		}).join(""));
		const cancel = () => finish(-1);
		function finish(result) {
			input.off("keypress", onKeypress);
			input.off("end", cancel);
			input.setRawMode(wasRaw);
			if (!wasFlowing) input.pause();
			resolve(result);
		}
		function onKeypress(_, key) {
			if (key?.name === "escape" || (key?.ctrl && ["c", "d"].includes(key.name))) return cancel();
			if (key?.name === "return" || key?.name === "enter") return finish(selected);
			if (key?.name !== "up" && key?.name !== "down") return;
			selected = (selected + (key.name === "up" ? -1 : 1) + options.length) % options.length;
			moveCursor(output, 0, -options.length);
			cursorTo(output, 0);
			clearScreenDown(output);
			draw();
		}
		output.write(`\n${question}\nUse ↑/↓ to choose, Enter to select, or Esc to cancel.\n`);
		draw();
		emitKeypressEvents(input);
		input.setRawMode(true);
		input.on("keypress", onKeypress);
		input.once("end", cancel);
		input.resume();
	});
}
