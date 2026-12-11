import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, "node_modules", "mailflare-autoconfig-"));
after(() => rmSync(outDir, { recursive: true, force: true }));
await build({
	entryPoints: { autoconfig: join(root, "src/lib/imap/autoconfig.ts") },
	outdir: outDir,
	outExtension: { ".js": ".mjs" },
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node22",
	alias: { "@": join(root, "src") },
	packages: "external",
	logLevel: "silent",
});
const { autoconfigDomain, buildMailAutoconfig, serveMailAutoconfig } = await import(pathToFileURL(join(outDir, "autoconfig.mjs")).href);

const ON = { MAIL_HOSTNAME: "mail.example.test", SMTP_TLS_KEY: "/k.pem", SMTP_TLS_CERT: "/c.pem", IMAP_ENABLED: "1", SUBMISSION_ENABLED: "1" };

test("both routes exist: the well-known path and the one autoconfig.<domain> is asked for", () => {
	assert.ok(existsSync(join(root, "src/app/.well-known/autoconfig/mail/config-v1.1.xml/route.ts")));
	assert.ok(existsSync(join(root, "src/app/mail/config-v1.1.xml/route.ts")));
});

test("names IMAPS 993 and submission 465 and 587 with the full address as user name", () => {
	const xml = buildMailAutoconfig(ON, "customer.test");
	assert.match(xml, /<emailProvider id="customer\.test">/);
	assert.match(xml, /<incomingServer type="imap">\s*<hostname>mail\.example\.test<\/hostname>\s*<port>993<\/port>\s*<socketType>SSL<\/socketType>/);
	assert.match(xml, /<outgoingServer type="smtp">\s*<hostname>mail\.example\.test<\/hostname>\s*<port>465<\/port>\s*<socketType>SSL<\/socketType>/);
	assert.match(xml, /<port>587<\/port>\s*<socketType>STARTTLS<\/socketType>/);
	assert.doesNotMatch(xml, /<port>143<\/port>/, "the STARTTLS IMAP port is off by default");
	assert.equal((xml.match(/<username>%EMAILADDRESS%<\/username>/g) ?? []).length, 3);
	assert.equal((xml.match(/password-cleartext/g) ?? []).length, 3);
});

test("names only what is actually offered", () => {
	assert.equal(buildMailAutoconfig({ ...ON, IMAP_ENABLED: "0" }, "customer.test"), null, "no incoming server, no document");
	assert.equal(buildMailAutoconfig({ ...ON, MAIL_HOSTNAME: "" }, "customer.test"), null, "no host name to put in it");
	assert.equal(buildMailAutoconfig({ ...ON, SMTP_TLS_KEY: "" }, "customer.test"), null, "no certificate, no listener");
	const imapOnly = buildMailAutoconfig({ ...ON, SUBMISSION_ENABLED: "" }, "customer.test");
	assert.doesNotMatch(imapOnly, /outgoingServer/);
	const custom = buildMailAutoconfig({ ...ON, IMAP_PORT: "0", IMAP_STARTTLS_PORT: "143", SUBMISSIONS_PORT: "0" }, null);
	assert.match(custom, /<port>143<\/port>\s*<socketType>STARTTLS<\/socketType>/);
	assert.doesNotMatch(custom, /<port>993<\/port>|<port>465<\/port>/);
	assert.match(custom, /<emailProvider id="mail\.example\.test">/, "without an address the host name is the id");
});

test("the address's domain is validated before it goes into the XML", () => {
	assert.equal(autoconfigDomain("Me@Customer.Test"), "customer.test");
	for (const bad of [null, "", "nobody", "@x.test", "a@localhost", 'a@x.test"><x', "a@-x.test", "a@x..test"]) assert.equal(autoconfigDomain(bad), null, String(bad));
});

test("the handler answers XML on Node and 404 elsewhere or when nothing is on", async () => {
	const request = new Request("https://autoconfig.customer.test/mail/config-v1.1.xml?emailaddress=me%40customer.test");
	const ok = serveMailAutoconfig(request, ON, true);
	assert.equal(ok.status, 200);
	assert.match(ok.headers.get("content-type"), /application\/xml/);
	assert.match(await ok.text(), /<domain>customer\.test<\/domain>/);
	assert.equal(serveMailAutoconfig(request, ON, false).status, 404);
	assert.equal(serveMailAutoconfig(request, {}, true).status, 404);
});
