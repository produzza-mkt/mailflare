import assert from "node:assert/strict";
import test from "node:test";
import { createFixture, loadModules, scriptedProvider, until } from "./rc2-drain-fixture.mjs";

// Lote DRAIN (docs/outbound-delivery.md, "Draining at shutdown"): once the runtime's outbound queue is stopped (the
// SIGTERM handler stops it first), nothing claims a new outbound job. A job still queued stays queued, with a wake-up
// in queue.sqlite so it goes out right after the restart; a job already claimed is waited for.

const modules = await loadModules();
const { send } = modules;

test("após o sinal, nenhum job novo é reivindicado: envio imediato, consumidor já iniciado e envio agendado ficam queued", async (t) => {
	const provider = scriptedProvider({ auto: true });
	const f = await createFixture(t, modules, provider);
	const due = f.insertDueJob();
	await f.outboundQueue.stop(); // the signal

	// A send that arrives during the drain (a request on an open connection, a submission session, an auto-reply).
	const accepted = await send.sendEmail(f.env, f.input());
	assert.equal(provider.calls.length, 0, "the provider is not called after the signal");
	assert.equal(accepted.retrying, true, "accepted for delivery, not an error (the caller must not send it again)");
	const immediate = f.job();
	assert.equal(immediate.status, "queued");
	assert.equal(f.row(immediate.id), undefined, "no lease taken");

	// A consumer the queue had started just before the signal, reaching the claim after it.
	await send.processOutboundQueue(f.env, due.wake);
	assert.equal(provider.calls.length, 0);
	assert.equal(f.job(due.jobId).status, "queued");
	assert.equal(f.row(due.jobId), undefined);

	// Both have a wake-up waiting in queue.sqlite for the next boot.
	const woken = f.pendingWakeUps().map((body) => body.jobId);
	assert.ok(woken.includes(immediate.id), "the immediate send is queued for the next boot");
	assert.ok(woken.includes(due.jobId), "the started consumer queued its job again for the next boot");
});

test("após o sinal, o próximo boot entrega o que ficou queued, uma vez só", async (t) => {
	const provider = scriptedProvider({ auto: true });
	const f = await createFixture(t, modules, provider);
	await f.outboundQueue.stop();
	await send.sendEmail(f.env, f.input());
	const { id } = f.job();
	assert.equal(f.job(id).status, "queued");
	f.store.close();

	// Next boot: a fresh queue on the same queue.sqlite starts the wake-up.
	const store = modules.queue.openQueueStore(f.dir);
	t.after(() => { if (store.db.open) store.close(); });
	const queue = modules.queue.openQueue("outbound", store);
	const env = { ...f.env, OUTBOUND_QUEUE: queue };
	queue.setConsumer((body) => send.processOutboundQueue(env, body));
	await until(() => f.job(id).status === "sent", 5000);
	await queue.stop();
	store.close();
	assert.equal(provider.calls.length, 1);
});

test("o stop da fila espera o envio imediato já reivindicado (em voo) antes de resolver", async (t) => {
	const provider = scriptedProvider();
	const f = await createFixture(t, modules, provider);
	const sending = send.sendEmail(f.env, f.input());
	await until(() => provider.calls.length === 1);
	assert.equal(f.job().status, "sending");

	let stopped = false;
	const stop = f.outboundQueue.stop().then(() => { stopped = true; });
	await new Promise((resolve) => setTimeout(resolve, 100));
	assert.equal(stopped, false, "stop() waits for the claimed immediate send");
	provider.release();
	await stop;
	await sending;
	assert.equal(f.job().status, "sent");
});
