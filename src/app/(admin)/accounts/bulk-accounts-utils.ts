export type BulkRow = { line: number; name: string; email: string; personalEmail: string; password: string };
export type BulkInvalid = { line: number; email: string; reason: "missingEmail" | "badEmail" | "missingPersonal" | "badPersonal" | "shortPassword" | "duplicate" };
export type BulkParsed = { rows: BulkRow[]; invalid: BulkInvalid[] };

/** Rows sent to the server per request. Keep equal to the limit in api/accounts/bulk. */
export const BULK_CHUNK = 10;
export const BULK_MAX_ROWS = 500;

export const BULK_TEMPLATE = "name,email,personal email,password\nAda Lovelace,ada@example.com,ada@personal.example,\n";

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const HEADERS: Record<keyof Omit<BulkRow, "line">, string[]> = {
	name: ["name", "fullname", "displayname"],
	email: ["email", "emailaddress", "address", "workemail", "mailbox"],
	personalEmail: ["personalemail", "personal", "recoveryemail", "resetemail", "privateemail", "contactemail", "otheremail"],
	password: ["password", "pass", "initialpassword"],
};

/** Splits CSV text into rows of cells: quotes, doubled quotes, line breaks inside quotes, `,` `;` or tab. */
export function parseCsv(text: string): string[][] {
	const source = text.replace(/^\uFEFF/, "");
	const firstLine = source.split(/\r?\n/, 1)[0] ?? "";
	const delimiter = [",", ";", "\t"].map((d) => ({ d, n: firstLine.split(d).length })).sort((a, b) => b.n - a.n)[0].d;
	const rows: string[][] = [];
	let row: string[] = [];
	let cell = "";
	let quoted = false;
	for (let i = 0; i < source.length; i += 1) {
		const char = source[i];
		if (quoted) {
			if (char === '"' && source[i + 1] === '"') { cell += '"'; i += 1; }
			else if (char === '"') quoted = false;
			else cell += char;
		} else if (char === '"') quoted = true;
		else if (char === delimiter) { row.push(cell); cell = ""; }
		else if (char === "\n" || char === "\r") {
			if (char === "\r" && source[i + 1] === "\n") i += 1;
			row.push(cell); cell = "";
			rows.push(row); row = [];
		} else cell += char;
	}
	if (cell || row.length) { row.push(cell); rows.push(row); }
	return rows.filter((cells) => cells.some((value) => value.trim()));
}

const normalize = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, "");

/** Reads the CSV the admin picked. A header row is optional; without one the columns are name, email, personal email, password. */
export function parseBulkAccounts(text: string): BulkParsed {
	const table = parseCsv(text);
	const columns = { name: 0, email: 1, personalEmail: 2, password: 3 } as Record<keyof Omit<BulkRow, "line">, number>;
	let start = 0;
	const header = (table[0] ?? []).map(normalize);
	const found = (Object.keys(HEADERS) as (keyof typeof HEADERS)[]).map((key) => [key, header.findIndex((cell) => HEADERS[key].includes(cell))] as const);
	if (found.find(([key]) => key === "email")?.[1] !== -1 && header.length) {
		start = 1;
		for (const [key, index] of found) columns[key] = index;
	}
	const rows: BulkRow[] = [];
	const invalid: BulkInvalid[] = [];
	const seen = new Set<string>();
	for (let index = start; index < table.length; index += 1) {
		const cells = table[index];
		const read = (key: keyof typeof HEADERS) => (columns[key] >= 0 ? (cells[columns[key]] ?? "").trim() : "");
		const row = { line: index + 1, name: read("name"), email: read("email").toLowerCase(), personalEmail: read("personalEmail"), password: read("password") };
		const problem = !row.email ? "missingEmail"
			: !EMAIL.test(row.email) ? "badEmail"
			: !row.personalEmail ? "missingPersonal"
			: !EMAIL.test(row.personalEmail) ? "badPersonal"
			: row.password && row.password.length < 8 ? "shortPassword"
			: seen.has(row.email) ? "duplicate"
			: null;
		if (problem) invalid.push({ line: row.line, email: row.email, reason: problem });
		else { seen.add(row.email); rows.push(row); }
	}
	return { rows, invalid };
}
