# Test, verify, screenshot, README

Run all of this from the Mailflare folder. Finish the tests and try the plugin, then document it. Include screenshots when the plugin has a user-facing interface.

## 1. Tests

Tests are `node:test` files in the package's `tests/`. Put logic you want to test in plain files next to `index.ts` (for example `src/rules.ts`) so a test can import it without the rest of Mailflare.

Test what can go wrong, not the wiring:

- the plugin is declared with the right id, version and capabilities
- each rule or calculation, including odd inputs
- each hook and route, with a fake `ctx` (storage, settings, `http`, `queue` as plain objects that record calls)
- the case that matters most when the service is down or the input is wrong

```js
import assert from "node:assert/strict";
import test from "node:test";
import { bundle } from "../../../tests/helpers/plugin-bundle.mjs";

const { plugin } = await bundle("email-example", `
	export { default as plugin } from "./packages/plugin-email-example/src/index.ts";
`);

test("is declared", () => {
	assert.equal(plugin.id, "email-example");
	assert.deepEqual(plugin.capabilities, ["storage"]);
});

test("a hook skips spam", async () => {
	const queued = [];
	const ctx = {
		messages: { get: async () => ({ id: "m1", status: "spam", from: "a@b.c", subject: "Hi" }) },
		queue: { enqueue: async (job, payload) => queued.push([job, payload]) },
	};
	await plugin.hooks["message:afterReceive"].handler({ messageId: "m1", mailboxId: "b1" }, ctx);
	assert.deepEqual(queued, []);
});
```

- `bundle(name, source)` compiles the TypeScript for the test. Real examples: `packages/plugin-calls-jitsi/tests/`, `packages/plugin-email-smtp/tests/`.
- Tests must not need a database or the network.
- For a video provider, test `ensureRoom` with a fake `host.fetch`: the same `requestId` gives the same room, and a refused request throws.

## 2. Verify

In order; fix each before the next:

```bash
npm run db:bundle
```

```bash
npx tsc --noEmit
```

```bash
npm run lint
```

```bash
node --test packages/plugin-<id>/tests/*.test.mjs
```

- `db:bundle` applies the build rules. Your id must appear under "Plugins in this build". Report errors in files you did not touch; do not fix them.
- Then `npm run dev` (restart after changing `package.json` or `mailflare.config.json`) and use it the way the person would: open the screen, press the button, send the message.
- Say which part you could not try (a key you do not have, a service you cannot reach).

## 3. Screenshots

Capture the UI in the running app. For an app, capture every distinct screen. For example, capture both the Sheets home and the sheet editor.

- Use a browser or screenshot tool if you have one. If you have none, ask the person to take it and save it.
- Show the part of the interface the plugin adds or changes, such as a settings page, composer button or message panel.
- Use made-up data only. No real mail, addresses, names, keys or tokens in the picture.
- Save a single image as `screenshot.png` in the package folder. For a gallery, use descriptive filenames under `screenshots/`. Keep images at most about 1200 px wide.
- Never invent or edit a picture to look like it works. If you cannot take one, say so.

## 4. README

`README.md` in the package folder. Use short sentences and plain words. Keep it focused on what the extension does and how to use it. Include these in order.

1. **Name** as the title
2. **Version badge**
3. **Description** in one or two sentences
4. **Screenshots** for UI, directly below the description
5. **How to install it**, with the settings it needs

For apps, put screenshots in rows of up to four images. When there are more than two screenshots, put the main screen first as a standalone, full-width Markdown image. Arrange the rest in rows below it. Add more rows until every screenshot is included. Use relative image paths and descriptive alt text. On GitHub, separate rows into HTML paragraphs and size the images to fit each row, for example four `<img>` elements at `width="24%"`.

### App installation

Under **Install**, give both paths in this order.

1. **Install as the only app.** Show how to deploy a fresh Mailflare Core instance from source with a complete `mailflare.config.json` example. Pin the app and its required plugins, include the connectors the deployment needs (including a mail sender), and set `entry` to the app's id. Give the compatible Mailflare version, build and setup steps, and the URL to open. For Docker, clear `MAILFLARE_PLUGINS_PRESET` when building so the image follows the app's plugin list. See `packages/plugin-sheets/README.md` for an example.
2. **Add to an existing Mailflare installation.** Show the exact versioned entry to add and how to rebuild or redeploy and open the app. Keep the existing apps and landing page. If the current list is empty or missing, tell the reader to list the plugins they already use before adding the new entry.

### Feature plugin template

Fill in the GitHub owner, extension id, and release version. Read the owner with `gh api user --jq .login` or ask the person if needed.

````markdown
# Example alerts

[![Version](https://img.shields.io/github/v/release/<owner>/coworkinc-<id>)](https://github.com/<owner>/coworkinc-<id>/releases)

Posts the sender and subject of each new message to your chat channel. A plugin for [Mailflare](https://github.com/coworkinc/mailflare).

## Install

1. In your Mailflare's `mailflare.config.json`, add this line inside `plugins`:

   ```json
   "<owner>/coworkinc-<id>": "<version>"
   ```

2. Rebuild or redeploy Mailflare. The build downloads the plugin.
3. Set what it needs (table below), then check Admin → System for anything missing.

| Setting | What it is |
| --- | --- |
| `COWORKINC_EXAMPLE_WEBHOOK_URL` | Where alerts go. Find it in your chat tool under Integrations |

If `plugins` is empty in that file, every official plugin is built. Add the official ones first, or the new line would leave them out.
````

Add what it does not do, if people might expect it. Keep it short.

## 5. Done

Before publishing, the package folder holds `package.json`, `src/`, `tests/`, `README.md`, `LICENSE`, `.gitignore`, and any screenshots the README uses. Then follow [publish.md](publish.md). The badge follows the GitHub release.
