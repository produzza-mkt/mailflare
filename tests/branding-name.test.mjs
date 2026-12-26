import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { DEFAULT_APP_NAME, resolveAppName } from "../src/lib/branding/name.ts";

test("an installation that chose no name shows Mail, and a chosen name stays", () => {
	assert.equal(DEFAULT_APP_NAME, "Mail");
	assert.equal(resolveAppName(undefined), "Mail");
	assert.equal(resolveAppName(""), "Mail");
	// The column default, written when only the icon was saved.
	assert.equal(resolveAppName("Mailflare"), "Mail");
	assert.equal(resolveAppName("Correio da Acme"), "Correio da Acme");
});

test("the credit to the original project stays in the sidebar footer", () => {
	assert.match(readFileSync(new URL("../src/components/sidebar-footer.tsx", import.meta.url), "utf8"), /Mailflare v\{/);
});
