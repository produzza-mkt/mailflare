// Expected failures that stay visible: the test passes while the known defect is present, and FAILS as soon as the
// defect is gone ("unexpected pass"), so the marker gets removed and the check becomes a normal regression test.
import { record } from "./stack.mjs";

export async function xfail(ref, scenario, fn) {
	let error;
	try {
		await fn();
	} catch (e) {
		error = e;
	}
	if (error) {
		record(scenario, "expected-fail", { ref, error: String(error.message ?? error).slice(0, 1500) });
		return error;
	}
	record(scenario, "unexpected-pass", { ref });
	throw new Error(`unexpected pass: ${ref} no longer reproduces; remove the xfail marker`);
}
