/*
 * Minimal CDP harness for the canary.
 *
 * Connects to an Obsidian launched with `--remote-debugging-port=9222`, opened on
 * test/fixture-vault/, and evaluates expressions in its main renderer.
 *
 * Dependency-light on purpose: it speaks the DevTools Protocol over a raw WebSocket (Node 20+
 * has a global WebSocket), so running the canary needs nothing installed beyond this package's
 * own devDependencies. Exposes `connect()` → { evaluate, close }.
 */

const DEBUG_PORT = process.env.OBSIDIAN_CDP_PORT || "9222";

async function listTargets() {
	const res = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`);
	if (!res.ok) throw new Error(`CDP /json/list HTTP ${res.status}`);
	return res.json();
}

async function openSocket(url) {
	const ws = new WebSocket(url);
	await new Promise((resolve, reject) => {
		ws.addEventListener("open", resolve, { once: true });
		ws.addEventListener("error", () => reject(new Error("CDP WebSocket error")), {
			once: true,
		});
	});
	return ws;
}

/** One expression on a socket of its own, before the session's handlers are attached. */
function evaluateOn(ws, expression) {
	return new Promise((resolve) => {
		const onMessage = (event) => {
			const msg = JSON.parse(event.data);
			if (msg.id !== 0) return;
			ws.removeEventListener("message", onMessage);
			resolve(msg.result?.result?.value ?? null);
		};
		ws.addEventListener("message", onMessage);
		ws.send(JSON.stringify({ id: 0, method: "Runtime.evaluate", params: { expression, returnByValue: true } }));
	});
}

/**
 * Opens a CDP session against the Obsidian renderer page — the one open on a vault whose path
 * ends with `vaultSuffix` when given.
 * @throws a helpful error when nothing is listening on the debug port.
 */
export async function connect(vaultSuffix) {
	let targets;
	try {
		targets = await listTargets();
	} catch (err) {
		throw new Error(
			`Cannot reach Obsidian DevTools on port ${DEBUG_PORT}.\n` +
				`Launch a dev Obsidian on the fixture vault with remote debugging, e.g.:\n` +
				`  open -na Obsidian --args --remote-debugging-port=${DEBUG_PORT}\n` +
				`then open the vault at test/fixture-vault/ (no plugin needed — core Bases is enough).\n` +
				`Underlying error: ${err.message}`
		);
	}

	const pages = targets.filter(
		(t) => t.type === "page" && String(t.url).startsWith("app://obsidian.md")
	);
	if (pages.length === 0) throw new Error("No Obsidian renderer page found on the debug port.");

	// Several vaults can be open in the same Obsidian: take the window whose vault is `vaultSuffix`,
	// so the canary never evaluates anything in another vault. Without it, the first window.
	let ws = null;
	for (const page of pages) {
		const candidate = await openSocket(page.webSocketDebuggerUrl);
		if (!vaultSuffix) {
			ws = candidate;
			break;
		}
		const path = await evaluateOn(candidate, "window.app?.vault?.adapter?.getBasePath?.() ?? null");
		if (typeof path === "string" && path.endsWith(vaultSuffix)) {
			ws = candidate;
			break;
		}
		candidate.close();
	}
	if (ws === null) throw new Error(`No Obsidian window is open on a vault ending in ${vaultSuffix}.`);
	let nextId = 1;
	const pending = new Map();
	ws.addEventListener("message", (event) => {
		const msg = JSON.parse(event.data);
		if (msg.id && pending.has(msg.id)) {
			const { resolve, reject } = pending.get(msg.id);
			pending.delete(msg.id);
			if (msg.error) reject(new Error(msg.error.message));
			else resolve(msg.result);
		}
	});

	const send = (method, params) =>
		new Promise((resolve, reject) => {
			const id = nextId++;
			pending.set(id, { resolve, reject });
			ws.send(JSON.stringify({ id, method, params }));
		});

	await send("Runtime.enable", {});

	/**
	 * Evaluates `fn` (a function) inside Obsidian with the given JSON-serializable
	 * args, awaiting any returned promise, and returns its value by value.
	 */
	const evaluate = async (fn, ...args) => {
		const expression = `(${fn.toString()})(${args
			.map((a) => JSON.stringify(a))
			.join(",")})`;
		const result = await send("Runtime.evaluate", {
			expression,
			returnByValue: true,
			awaitPromise: true,
		});
		if (result.exceptionDetails) {
			const d = result.exceptionDetails;
			throw new Error(
				`Obsidian evaluation error: ${
					(d.exception && d.exception.description) || d.text
				}`
			);
		}
		return result.result.value;
	};

	return { evaluate, close: () => ws.close() };
}
