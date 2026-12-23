import { authFetch } from "@/lib/auth/client";
import type { OidcReason } from "@/lib/auth/oidc/reasons";
import { requestError } from "@/lib/http/client-error";
import type { StepUpResponse } from "./passkey-settings-types";

const CHANNEL = "mailflare-sso-step-up";

/** `flow` is the attempt's state, so a tab only takes the answer to its own question. */
export type StepUpAnswer = { flow: string; ticket: string } | { flow: string; reason: OidcReason };

/** The provider's window cannot reach its opener (COOP), so the answer goes through a same-origin channel. */
export function publishStepUpAnswer(answer: StepUpAnswer): void {
	const channel = new BroadcastChannel(CHANNEL);
	channel.postMessage(answer);
	channel.close();
}

export class SsoStepUpError extends Error {
	constructor(readonly reason: OidcReason | "popup_blocked") {
		super(reason);
		this.name = "SsoStepUpError";
	}
}

function waitForTicket(flow: string, signal: AbortSignal): Promise<string> {
	return new Promise((resolve, reject) => {
		const channel = new BroadcastChannel(CHANNEL);
		const settle = (finish: () => void) => {
			channel.close();
			signal.removeEventListener("abort", onAbort);
			finish();
		};
		const onAbort = () => settle(() => reject(signal.reason));
		channel.onmessage = (event: MessageEvent<StepUpAnswer>) => {
			const answer = event.data;
			if (answer?.flow !== flow) return;
			settle(() => ("ticket" in answer ? resolve(answer.ticket) : reject(new SsoStepUpError(answer.reason))));
		};
		signal.addEventListener("abort", onAbort, { once: true });
	});
}

/**
 * Sends the person to the provider in a window of its own and resolves with the ticket it brings back.
 * Call it straight from the click: a window opened after an await is blocked. Nothing tells a closed window from
 * one still at the provider, so the caller aborts through `signal` when the person starts over or gives up.
 */
export async function askProvider(signal: AbortSignal): Promise<string> {
	const popup = window.open("", "_blank", "popup,width=520,height=720");
	if (!popup) throw new SsoStepUpError("popup_blocked");
	try {
		const res = await authFetch("/api/auth/oidc/start", {
			method: "POST",
			redirectOnUnauthorized: false,
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ purpose: "step_up" }),
		});
		const data = (await res.json()) as { url?: string; error?: string; code?: string };
		if (!res.ok || !data.url) throw requestError(data, "Verification failed");
		signal.throwIfAborted();
		const answer = waitForTicket(new URL(data.url).searchParams.get("state") ?? "", signal);
		popup.location.replace(data.url);
		return await answer;
	} catch (error) {
		popup.close();
		throw error;
	}
}

export async function stepUpWithTicket(ticket: string, code: string | undefined, action: string, targetUserId?: string): Promise<string> {
	const res = await authFetch("/api/auth/oidc/step-up", {
		method: "POST",
		redirectOnUnauthorized: false,
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ ticket, code, action, targetUserId }),
	});
	const data = (await res.json()) as StepUpResponse;
	if (!res.ok || !data.stepUpToken) throw requestError(data, "Verification failed");
	return data.stepUpToken;
}
