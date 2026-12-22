import en from "./en.json";
import { DEFAULT_LOCALE, locales } from "./locales";
import type { Locale, Messages, PluralKey, TranslationKey } from "./types";

export { DEFAULT_LOCALE } from "./locales";
export const LOCALE_COOKIE = "mailflare-locale";
export const LOCALE_COOKIE_MAX_AGE = 60 * 60 * 24 * 365;

export function resolveLocale(value: unknown): Locale {
	return typeof value === "string" && Object.hasOwn(locales, value) ? value as Locale : DEFAULT_LOCALE;
}

export function getDirection(locale: Locale): "ltr" | "rtl" {
	return (locales[locale] as { dir?: "rtl" }).dir ?? "ltr";
}

/** Reads a static asset by path. The browser uses `fetch`; server code passes the `ASSETS` binding. */
export type AssetReader = (path: string) => Promise<Response>;

/** Fetches the catalog for a locale; English is already bundled, others load on demand from `public/locales`. */
export async function loadMessages(locale: Locale, read: AssetReader = (path) => fetch(path)): Promise<Partial<Messages>> {
	if (locale === DEFAULT_LOCALE) return en;
	const response = await read(`/locales/${locale}.json`);
	if (!response.ok) throw new Error(`Catalog for ${locale} is unavailable (${response.status})`);
	return response.json();
}

export type TranslationVars = Record<string, string | number | null | undefined>;
export type Translator = (key: TranslationKey | PluralKey, vars?: TranslationVars) => string;

function interpolate(template: string, vars?: TranslationVars): string {
	if (!vars) return template;
	return template.replace(/\{(\w+)\}/g, (match, name: string) => (Object.hasOwn(vars, name) ? String(vars[name] ?? "") : match));
}

export function translate(messages: Partial<Messages>, key: TranslationKey, vars?: TranslationVars): string {
	return interpolate(messages[key] ?? en[key] ?? key, vars);
}

const englishPluralRules = new Intl.PluralRules(DEFAULT_LOCALE);

// A translated plural uses its own locale's rules. English fallback uses English rules.
export function createTranslator(locale: Locale, messages: Partial<Messages> = {}): Translator {
	const rules = locale === DEFAULT_LOCALE ? englishPluralRules : new Intl.PluralRules(locale);
	return (key, vars) => {
		const count = vars?.count;
		if (typeof count === "number") {
			const other = `${key}.other` as TranslationKey;
			const localVariant = `${key}.${rules.select(count)}` as TranslationKey;
			const englishVariant = `${key}.${englishPluralRules.select(count)}` as TranslationKey;
			const plural = messages[localVariant] ?? messages[other] ?? en[englishVariant] ?? en[other];
			if (plural !== undefined) return interpolate(plural, vars);
		}
		return translate(messages, key as TranslationKey, vars);
	};
}

export function serializeLocaleCookie(locale: Locale, secure: boolean): string {
	return `${LOCALE_COOKIE}=${resolveLocale(locale)}; Path=/; Max-Age=${LOCALE_COOKIE_MAX_AGE}; SameSite=Lax${secure ? "; Secure" : ""}`;
}

/** Default for pure helpers that take an optional translator, so callers without one (and tests) get English. */
export const defaultTranslator: Translator = createTranslator(DEFAULT_LOCALE, en);
