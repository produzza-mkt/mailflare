import type { TranslationKey } from "@/lib/i18n/types";

export type AccountField = "name" | "username" | "password" | "email";

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Translation key of what is wrong with a typed value, or null when it is fine or still empty. */
export function accountFieldError(field: AccountField, value: string): TranslationKey | null {
	if (!value.trim() && field !== "password") return null;
	if (field === "name") return value.trim().length > 100 ? "accounts.errors.nameLong" : null;
	if (field === "username") return value.trim().length > 64 ? "accounts.errors.usernameLong" : /^[a-zA-Z0-9._%-]+$/.test(value.trim()) ? null : "accounts.errors.usernamePattern";
	if (field === "password") return value && value.length < 8 ? "accounts.errors.passwordShort" : null;
	return EMAIL.test(value.trim()) ? null : "accounts.errors.email";
}
