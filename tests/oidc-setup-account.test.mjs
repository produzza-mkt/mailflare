import assert from "node:assert/strict";
import test from "node:test";
import { loadFixture } from "./helpers/fixtures.mjs";

const fixture = await loadFixture({ name: "oidc-setup-validators", entryPoint: "src/lib/validators.ts", mocks: {} });
const { createUserAccountSchema } = await fixture.import();
const utils = await (await loadFixture({ name: "oidc-setup-utils", entryPoint: "src/lib/auth/oidc/setup-utils.ts", mocks: {} })).import();

const base = { username: "ann", domainId: "d1" };

test("a new account may leave the password out and carry a personal email for the setup link", () => {
	assert.equal(createUserAccountSchema.safeParse(base).success, true);
	const withEmail = createUserAccountSchema.parse({ ...base, resetEmail: " Ann@Home.test " });
	assert.equal(withEmail.resetEmail, "Ann@Home.test");
	assert.equal(createUserAccountSchema.safeParse({ ...base, resetEmail: "not an email" }).success, false);
	assert.equal(createUserAccountSchema.safeParse({ ...base, password: "short" }).success, false);
	assert.equal(createUserAccountSchema.safeParse({ ...base, password: "long enough" }).success, true);
});

test("the setup link keeps its token in the fragment and the email carries it in text and html", () => {
	const link = utils.setupLinkUrl("https://mail.test", "oss_abc12345");
	assert.equal(link, "https://mail.test/sso-setup#oss_abc12345");
	const mail = utils.buildSsoSetupEmail((key, vars) => (vars ? key + JSON.stringify(vars) : key), { email: "a@b.test", appName: "Mailflare", label: "Acme", link, days: 7 });
	assert.ok(mail.text.includes(link));
	assert.ok(mail.html.includes(`href="${link}"`));
	assert.ok(mail.subject.startsWith("oidc.setupMail.subject"));
});
