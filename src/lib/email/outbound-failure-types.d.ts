export type OutboundFailureKind = "preparation" | "rejected" | "temporary" | "unconfirmed";

export type OutboundFailure = {
	kind: OutboundFailureKind;
	reference?: string;
	outcomeUnknown?: boolean;
	retryVersion?: string;
};

export type StoredOutboundFailure = {
	kind: OutboundFailureKind;
	reference?: string;
	retrySafe: boolean;
	version: string;
	detail: string;
};
