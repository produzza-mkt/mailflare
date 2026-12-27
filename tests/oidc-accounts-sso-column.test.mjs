import assert from "node:assert/strict";
import test from "node:test";
import { loadFixture } from "./helpers/fixtures.mjs";

const fixture = await loadFixture({ name: "oidc-sso-state", entryPoint: "src/app/(admin)/accounts/sso-setup-utils.ts", mocks: {} });
const { ssoState, countResults, linksAsText } = await fixture.import();

const on = (passwordLoginEnabled) => ({ label: "Acme", linkedUserIds: new Set(["a"]), passwordLoginEnabled });

test("single sign-on off: the column shows nothing", () => {
	assert.equal(ssoState(null, { id: "a" }), "none");
});

test("a linked account gets the green check, whatever the password setting", () => {
	assert.equal(ssoState(on(true), { id: "a" }), "linked");
	assert.equal(ssoState(on(false), { id: "a" }), "linked");
});

test("an unlinked account shows nothing while passwords work, and the red warning once they are off", () => {
	assert.equal(ssoState(on(true), { id: "b" }), "none");
	assert.equal(ssoState(on(false), { id: "b" }), "locked_out");
});

test("disabled and deleted accounts show nothing", () => {
	assert.equal(ssoState(on(false), { id: "b", disabled: true }), "none");
	assert.equal(ssoState(on(false), { id: "b", deletedAt: "2026-01-01" }), "none");
});

test("results are counted per outcome and links become one line each", () => {
	assert.deepEqual(countResults([{ status: "sent" }, { status: "sent" }, { status: "no_recovery_email" }]), { sent: 2, no_recovery_email: 1, no_sender: 0, failed: 0 });
	assert.equal(linksAsText([{ email: "a@b.test", link: "https://x/y" }, { email: "c@d.test", link: "https://x/z" }]), "a@b.test: https://x/y\nc@d.test: https://x/z");
});
