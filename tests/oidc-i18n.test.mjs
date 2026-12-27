import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

const KEYS = [
	"auth.continueWith",
	"authError.oidcFailed",
	"authError.passwordLoginDisabled",
	"settings.password.disabledNotice",
	"oidc.settingsTitle",
	"oidc.settingsDescription",
	"oidc.notLinked",
	"oidc.linkedSince",
	"oidc.link",
	"oidc.unlink",
	"oidc.linkStepUpTitle",
	"oidc.linkStepUpDescription",
	"oidc.unlinkStepUpTitle",
	"oidc.unlinkStepUpDescription",
	"oidc.linkedNotice",
	"oidc.unlinkedNotice",
	"oidc.unlinkFailed",
	...Object.keys(JSON.parse(readFileSync(new URL("../src/lib/i18n/en.json", import.meta.url), "utf8"))).filter((key) => key.startsWith("oidc.reason.")),
];

const english = JSON.parse(readFileSync(new URL("../src/lib/i18n/en.json", import.meta.url), "utf8"));

test("English has every single sign-on key", () => {
	for (const key of KEYS) {
		assert.equal(typeof english[key], "string", `${key} is missing`);
		assert.ok(english[key].trim().length > 0, `${key} is empty`);
		assert.ok(!english[key].includes("…"), `${key} contains an ellipsis character`);
	}
});
