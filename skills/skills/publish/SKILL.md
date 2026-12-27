---
name: publish
description: Publish a Mailflare extension release and open its listing or version-update pull request on coworkinc/extensions. Also use for requests to list a release already published on GitHub.
---

# Publish a Mailflare extension

The library is `extensions.json` in `coworkinc/extensions`. Admin → System → Library reads it. A pull request adds a new entry or updates an existing one.

## How to talk

- Short, plain words. Say what you will do, then wait for a yes before each public step.
- Public steps include pushing the extension, publishing a release, forking `coworkinc/extensions`, pushing a branch, and opening the pull request. Anyone can see them.

## Choose the release

1. **Find the plugin.** Use the current folder if its `package.json` has a `mailflare` block, else `packages/plugin-*` in the Mailflare folder. If several, ask which.
2. **Check the library.** Read `extensions.json` from `coworkinc/extensions` (`gh api repos/coworkinc/extensions/contents/extensions.json --jq .content | base64 -d`). If another repository already uses the same id, stop and say which repository uses it.
3. **Select the workflow.**
   - **Publish an existing extension.** Follow [A new version](../create/references/publish.md#a-new-version) to choose the next SemVer version and publish its GitHub release. Continue with the library pull request below. If the release was already published for this same update, use it and finish the pull request.
   - **Publish for the first time.** Follow [First release](../create/references/publish.md#first-release), then open a pull request for the new entry.
   - **List an already released version.** Use the requested published release. If that version is already listed, report it and stop.

## Open the library pull request

1. **Confirm the release.** Make sure `mailflare.repository` is set, the repository is public, and `gh release view v<version> --repo <repository>` finds the release. Use `package.json` and `README.md` from that tag. The package version must match the tag.
2. **Find the entry.** Read the library using the command above if you have not already. The same id and repository means an update. Stop if another repository owns the id. If the version is already listed or a pull request for it is open, report that and stop.
3. **Check the version.** For an update, use a version newer than the one listed.
4. **Ask once:** "I will open a pull request on coworkinc/extensions that lists <name> <version>. Anyone can see it. OK?"
5. **Make the entry** from `package.json` and the release. Nothing left out:

```json
{
	"id": "<mailflare.id>",
	"name": "<mailflare.name>",
	"kind": "<app | feature | provider | database>",
	"description": "<mailflare.description, one short sentence>",
	"author": "<mailflare.author, only if set>",
	"icon": "https://raw.githubusercontent.com/<owner>/<repo>/<default branch>/icon.png",
	"content": "<README.md text, trimmed, one JSON string>",
	"repository": "<owner>/<repo>",
	"version": "<version>",
	"publishedAt": "<release publishedAt>",
	"notes": "<release notes>",
	"mailflare": "<mailflare.mailflare range>",
	"sdk": "<mailflare.sdk range>",
	"requires": {}
}
```

   - `icon`: for an app the `app.icon` address if it starts with `https://`, else `icon.png` in the repository if it exists, else `null`.
   - `requires`: copy it; a list of ids becomes an object with `"*"` for each.
   - Add `oldNames` only if the plugin was renamed, and the app address claims (`app`) only for an app, copied as the other app entries show.
   - Take `publishedAt` and `notes` from `gh release view v<version> --repo <repository> --json publishedAt,body`.
6. **Open the pull request.**
   - `gh repo fork coworkinc/extensions --clone` in the scratchpad or a temp folder, never inside the plugin folder. Branch `add-<id>` (update: `update-<id>-<version>`).
   - Put the entry in the `plugins` array, ordered by `id`, tabs for indentation, same layout as the other entries. Do not touch any other entry.
   - Commit `Add <name> <version>` (update: `Update <name> to <version>`), push, `gh pr create --repo coworkinc/extensions`. Description: what it does, repository and release links, what it needs (keys, settings, data that leaves Mailflare).
7. **Report** the GitHub release and pull request links. The new version appears in the Library once a maintainer merges the pull request. Until then they can install it from `mailflare.config.json` (lines in the `create` skill).

## Rules

- Edit only the entry for the extension the person asked you to publish or list.
- Never put keys, addresses or personal data in the entry; look in the README text and release notes first.
- The tag, the `package.json` version and the id must match, or the build refuses the plugin.
