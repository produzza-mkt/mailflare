import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { createFixture, loadModules, root, scriptedProvider, until } from "./rc2-drain-fixture.mjs";

// Lote DRAIN: the SIGTERM/SIGINT handler of the self-hosted server (server/runtime/shutdown.ts). It stops everything
// from starting new work, waits up to OUTBOUND_DRAIN_SECONDS for what is running, then exits. A claimed send that
// finishes in time ends `sent`; one that does not is left to its lease and the delivery sweep (`unconfirmed`).

const modules = await loadModules({ shutdown: join(root, "server/runtime/shutdown.ts") });
const { send, sweep, shutdown: shutdownModule } = modules;
const { createShutdown, drainMsFrom } = shutdownModule;

/** The handler as server/index.ts wires it, with the exit recorded instead of performed. */
function handler({ drainMs, closeGraceMs = 0, stop }) {
	const exits = [];
	const started = Date.now();
	const signal = createShutdown({ drainMs, closeGraceMs, stop, exit: (code) => exits.push({ code, at: Date.now() - started }) });
	return { signal, exits };
}

test("OUTBOUND_DRAIN_SECONDS: padrão 25 s; valor inválido volta ao padrão; 0 não espera", () => {
	assert.equal(drainMsFrom(undefined), 25_000);
	assert.equal(drainMsFrom(""), 25_000);
	assert.equal(drainMsFrom("40"), 40_000);
	assert.equal(drainMsFrom("2.5"), 2_500);
	assert.equal(drainMsFrom("0"), 0);
	assert.equal(drainMsFrom("abc"), 25_000);
	assert.equal(drainMsFrom("-3"), 25_000);
});

test("o processo sai em no máximo prazo + folga, mesmo com algo que nunca termina; um segundo sinal sai na hora", async () => {
	const never = new Promise(() => {});
	const { signal, exits } = handler({ drainMs: 300, stop: () => ({ draining: [never], closing: [Promise.resolve()] }) });
	signal();
	await until(() => exits.length > 0, 5000);
	assert.equal(exits[0].code, 0);
	assert.ok(exits[0].at >= 280, `left before the drain time (${exits[0].at} ms)`);
	assert.ok(exits[0].at <= 300 + 1000, `exit after ${exits[0].at} ms, over drain + margin`);

	const second = handler({ drainMs: 10_000, stop: () => ({ draining: [never], closing: [] }) });
	second.signal();
	second.signal();
	assert.equal(second.exits.length, 1, "a second signal exits at once");
	assert.ok(second.exits[0].at < 1000);
});

test("um WebSocket aberto (servidor HTTP que não fecha) não estica a saída até o prazo do dreno: fica nos 8 s de antes", async () => {
	const never = new Promise(() => {});
	// Nothing to drain, the HTTP server never closes: out at the close grace, not at the 30 s drain.
	const idle = handler({ drainMs: 30_000, closeGraceMs: 400, stop: () => ({ draining: [Promise.resolve()], closing: [never] }) });
	idle.signal();
	await until(() => idle.exits.length > 0, 5000);
	assert.ok(idle.exits[0].at >= 380 && idle.exits[0].at <= 400 + 1000, `exit at ${idle.exits[0].at} ms`);
	// A drain longer than the close grace: out shortly after the drain settles (the answer tail), not before it.
	let finish;
	const busy = handler({ drainMs: 30_000, closeGraceMs: 100, stop: () => ({ draining: [new Promise((resolve) => { finish = resolve; })], closing: [never] }) });
	busy.signal();
	setTimeout(() => finish(), 500);
	await until(() => busy.exits.length > 0, 5000);
	assert.ok(busy.exits[0].at >= 480 && busy.exits[0].at <= 500 + 1000 + 1000, `exit at ${busy.exits[0].at} ms`);
});

test("job em voo que termina dentro do prazo fica sent, e o processo sai logo depois dele (sem esperar o prazo)", async (t) => {
	const provider = scriptedProvider();
	const f = await createFixture(t, modules, provider);
	const due = f.insertDueJob();
	await f.env.OUTBOUND_QUEUE.send(due.wake);
	const immediate = send.sendEmail(f.env, f.input());
	await until(() => provider.calls.length === 2);
	assert.equal(f.job(due.jobId).status, "sending");

	const { signal, exits } = handler({ drainMs: 5000, stop: () => ({ draining: [f.outboundQueue.stop()], closing: [] }) });
	signal();
	setTimeout(() => provider.release(), 200);
	await until(() => exits.length > 0, 5000);
	await immediate;
	assert.ok(exits[0].at >= 150 && exits[0].at < 5000, `exit at ${exits[0].at} ms`);
	assert.equal(f.job(due.jobId).status, "sent");
	assert.equal(f.job().status, "sent");
	assert.equal(f.row(due.jobId).state, "sent");
	assert.equal(provider.calls.length, 2, "nothing sent twice");
});

test("job que estoura o prazo segue o caminho do lease: fica sending, e o sweep o fecha unconfirmed sem reenviar", async (t) => {
	const provider = scriptedProvider(); // never released: the provider call outlives the drain
	const f = await createFixture(t, modules, provider);
	void send.sendEmail(f.env, f.input()).catch(() => {});
	await until(() => provider.calls.length === 1);

	const { signal, exits } = handler({ drainMs: 200, stop: () => ({ draining: [f.outboundQueue.stop()], closing: [] }) });
	signal();
	await until(() => exits.length > 0, 5000);
	assert.ok(exits[0].at <= 200 + 1000 + 1000, `exit at ${exits[0].at} ms`);
	const { id } = f.job();
	assert.equal(f.job(id).status, "sending");
	const lease = f.row(id);
	assert.ok(lease.lease_owner, "the lease is still held");
	assert.ok(lease.call_started_at, "the provider call is on record");

	// After the restart, once the 15 min lease runs out, the sweep takes the job: the provider was called, the
	// Cloudflare binding has no idempotency, so it ends unconfirmed and is never sent again.
	await sweep.sweepOutboundDeliveries(f.env, new Date(Date.now() + 16 * 60_000));
	assert.equal(f.row(id).state, "unconfirmed");
	assert.equal(f.job(id).status, "failed");
	assert.equal(provider.calls.length, 1);
});
