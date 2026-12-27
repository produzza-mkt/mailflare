import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import ts from "typescript";

/**
 * Finds module-level mutable state in the app's source (src/, server/): top-level `let`/`var`, top-level `const`
 * initialised with `new X(...)` (any class but a few immutable ones), with a factory call whose name says cache,
 * store, map, set, registry, limiter, pool or memo, and assignments to `globalThis`. With multi-tenancy (one process,
 * many tenants) such state is shared by every tenant unless it is keyed by tenant, so each one must be classified in
 * server/tenancy/module-state.tsv (tests/tenancy-module-state.test.mjs).
 */
const IMMUTABLE_CLASSES = new Set(["TextEncoder", "TextDecoder", "RegExp", "URL", "Error", "TypeError", "Intl.Collator", "Intl.DateTimeFormat", "Intl.NumberFormat", "Intl.PluralRules", "Intl.Segmenter", "Intl.RelativeTimeFormat", "Intl.ListFormat", "Intl.DisplayNames"]);
const FACTORY_NAME = /cache|store|registry|limiter|pool|memo|^create(?:Map|Set)|(?:^|[a-z])(?:Map|Set)$/i;
const SKIP_DIRS = new Set(["node_modules", ".next", ".next-node", "dist", "vendor"]);

function walk(dir, out) {
	for (const name of readdirSync(dir)) {
		if (SKIP_DIRS.has(name)) continue;
		const path = join(dir, name);
		if (statSync(path).isDirectory()) walk(path, out);
		else if (/\.(ts|tsx)$/.test(name) && !/\.d\.ts$/.test(name)) out.push(path);
	}
	return out;
}

function calleeName(expression) {
	if (ts.isIdentifier(expression)) return expression.text;
	if (ts.isPropertyAccessExpression(expression)) {
		const left = calleeName(expression.expression);
		return left ? `${left}.${expression.name.text}` : expression.name.text;
	}
	return null;
}

function unwrap(node) {
	while (node && (ts.isAsExpression(node) || ts.isSatisfiesExpression?.(node) || ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node) || ts.isTypeAssertionExpression(node))) node = node.expression;
	return node;
}

/** Why a top-level declaration counts as module state, or null. */
function stateKind(declarationList, declaration) {
	const flags = declarationList.flags;
	const init = unwrap(declaration.initializer);
	if (!(flags & ts.NodeFlags.Const)) return flags & ts.NodeFlags.Let ? "let" : "var";
	if (!init) return null;
	if (ts.isNewExpression(init)) {
		const name = calleeName(init.expression) ?? "?";
		return IMMUTABLE_CLASSES.has(name) ? null : `new ${name}`;
	}
	if (ts.isCallExpression(init)) {
		const name = calleeName(init.expression);
		const last = name?.split(".").at(-1) ?? "";
		if (name && FACTORY_NAME.test(last)) return `call ${name}`;
	}
	return null;
}

/** Every module-level state declaration as { file, name, kind, text }. Paths use forward slashes, relative to `root`. */
export function scanModuleState(root, dirs = ["src", "server"]) {
	const found = [];
	for (const dir of dirs) {
		for (const path of walk(join(root, dir), [])) {
			const text = readFileSync(path, "utf8");
			const file = relative(root, path).split(sep).join("/");
			const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, path.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
			for (const statement of source.statements) {
				if (ts.isVariableStatement(statement)) {
					for (const declaration of statement.declarationList.declarations) {
						const kind = stateKind(statement.declarationList, declaration);
						if (!kind) continue;
						const names = ts.isIdentifier(declaration.name) ? [declaration.name.text] : declaration.name.elements?.map((element) => element.name?.getText(source)).filter(Boolean) ?? [];
						for (const name of names) found.push({ file, name, kind, text: declaration.getText(source).slice(0, 200) });
					}
				} else if (ts.isExpressionStatement(statement) && ts.isBinaryExpression(statement.expression) && statement.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
					const left = statement.expression.left.getText(source);
					if (left.startsWith("globalThis.")) found.push({ file, name: left, kind: "global", text: statement.getText(source).slice(0, 200) });
				}
			}
		}
	}
	return found.sort((a, b) => (a.file + a.name).localeCompare(b.file + b.name));
}

/** True for a `"use client"` module: it runs in the browser only. */
export function isBrowserFile(root, file) {
	const head = readFileSync(join(root, file), "utf8").slice(0, 200);
	return /^\s*["']use client["']/.test(head);
}
