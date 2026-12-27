import type { Account } from "./types";
import type { SsoInfo } from "./sso-setup-utils";

export type AccountsTableProps = {
	accounts: Account[];
	currentUserId?: string;
	isPrimaryAdmin: boolean;
	loading: boolean;
	selected: Set<string>;
	onSelectedChange: (selected: Set<string>) => void;
	onRestore: (account: Account) => void;
	restoringId: string | null;
	/** Set when single sign-on is on: adds the SSO column and the two setup actions. */
	sso?: SsoInfo | null;
};

export type BulkAccountResult = { email: string; ok: boolean; emailed?: boolean; error?: string };

export type BulkAccountsDialogProps = {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	/** Called when the dialog closes after at least one account was created. */
	onDone: () => void;
};

export type AccountsActionsMenuProps = {
	selectedCount: number;
	/** True when single sign-on is on: adds the two setup actions. */
	sso?: boolean;
	onDisableSelected: () => void;
	onDeleteSelected: () => void;
	onSsoEmail?: () => void;
	onSsoLinks?: () => void;
};

export type DeleteAccountsDialogProps = {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	accounts: Account[];
	candidates: Account[];
	onDeleted: () => void;
};
