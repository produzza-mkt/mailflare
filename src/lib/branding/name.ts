/** The name shown wherever the installation has not set its own. The "Powered by Mailflare" credit stays as it is. */
export const DEFAULT_APP_NAME = "Mail";

/** The `app_name` column default: a row saved only to store an icon carries it, and it is not a chosen name. */
const UNSET_APP_NAME = "Mailflare";

export const resolveAppName = (stored: string | null | undefined) => (stored && stored !== UNSET_APP_NAME ? stored : DEFAULT_APP_NAME);
