// Produzza: gera os ícones dos aplicativos (glifo do Phosphor numa peça da cor da marca). Rodar da raiz: node branding/app-icons/gerar.mjs [pasta] [estilo]
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import sharp from "sharp";

const ICONS = { "app-email": "EnvelopeSimple", "app-calendar": "CalendarBlank", "app-booking": "CalendarCheck", "app-drive": "Folder", "app-contacts": "AddressBook", "app-calls": "VideoCamera" };
const STYLES = {
	marca: { tile: "#0c2740", glyph: "#f6f3ec", weight: "regular" },
	claro: { tile: "#f6f3ec", glyph: "#0c2740", weight: "duotone" },
};
const output = process.argv[2] ?? dirname(fileURLToPath(import.meta.url));
const style = STYLES[process.argv[3] ?? "marca"];
mkdirSync(output, { recursive: true });
for (const [app, name] of Object.entries(ICONS)) {
	const { default: weights } = await import(new URL(`../../node_modules/@phosphor-icons/react/dist/defs/${name}.es.js`, import.meta.url).href);
	const glyph = renderToStaticMarkup(createElement("g", { fill: style.glyph }, weights.get(style.weight)));
	const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256"><rect x="12" y="12" width="232" height="232" rx="52" fill="${style.tile}"/><g transform="translate(56 56) scale(.5625)">${glyph}</g></svg>`;
	await sharp(Buffer.from(svg), { density: 144 }).resize(256, 256).png({ compressionLevel: 9 }).toFile(join(output, `${app}.png`));
}
