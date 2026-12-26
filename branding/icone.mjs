// Produzza: gera em public/ os ícones do webmail (aba, app instalado e avisos) a partir da marca do site. Rodar da raiz: node branding/icone.mjs
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";

const output = join(dirname(fileURLToPath(import.meta.url)), "..", "public");
const NAVY = "#0c2740";
// Mesmos traços de produzza-favicon.svg (repo site, docs/design/logo).
const mark = (scale, letter, arrow) => `<g transform="translate(128 128) scale(${scale}) translate(-128 -128)"><path fill="${letter}" d="M48.64 77.77 L177.22 77.77 L177.22 98.87 L137.04 98.87 L78.78 157.13 L207.36 157.13 L207.36 178.23 L48.64 178.23 L48.64 157.13 L106.90 98.87 L48.64 98.87Z"/><path fill="${arrow}" d="M149.10 77.77 L207.36 77.77 L207.36 136.04 L185.76 114.44 L121.97 178.23 L91.84 178.23 L170.69 99.37Z"/></g>`;
const icon = (radius, scale) => `<rect width="256" height="256" rx="${radius}" fill="${NAVY}"/>${mark(scale, "#f6f3ec", "#f7d154")}`;
const png = (body, size) => sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 256 256">${body}</svg>`)).png({ compressionLevel: 9 }).toBuffer();

const rounded = icon(56, 1.32);
for (const size of [48, 96, 192, 512]) writeFileSync(join(output, `icon-${size}.png`), await png(rounded, size));
// iOS arredonda sozinho; Android recorta num círculo, então a marca fica menor (raio de 205 em 512).
writeFileSync(join(output, "apple-touch-icon.png"), await png(icon(0, 1.2), 180));
writeFileSync(join(output, "icon-maskable-512.png"), await png(icon(0, 1.08), 512));
// O Android pinta o selo do aviso só pela transparência: símbolo branco, sem fundo.
writeFileSync(join(output, "badge-96.png"), await png(mark(1.5, "#fff", "#fff"), 96));

const sizes = [16, 32, 48];
const images = await Promise.all(sizes.map((size) => png(rounded, size)));
const header = Buffer.alloc(6 + 16 * sizes.length);
header.writeUInt16LE(1, 2);
header.writeUInt16LE(sizes.length, 4);
let offset = header.length;
sizes.forEach((size, index) => {
	const entry = 6 + 16 * index;
	header.writeUInt8(size, entry);
	header.writeUInt8(size, entry + 1);
	header.writeUInt16LE(1, entry + 4);
	header.writeUInt16LE(32, entry + 6);
	header.writeUInt32LE(images[index].length, entry + 8);
	header.writeUInt32LE(offset, entry + 12);
	offset += images[index].length;
});
writeFileSync(join(output, "favicon.ico"), Buffer.concat([header, ...images]));
