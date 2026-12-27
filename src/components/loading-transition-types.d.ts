import type { ReactNode } from "react";

export type LoadingTransitionProps = {
	children?: ReactNode;
	/** False: the splash ends once `ready`, and the page shows its own placeholders for data still loading. */
	waitForData?: boolean;
	ready: boolean;
};

export type PageLoadingContextValue = {
	reportLoading(id: string, loading: boolean, silent?: boolean): void;
};
