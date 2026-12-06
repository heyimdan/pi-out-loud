import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, createReadStream, existsSync, openSync, readFileSync, readSync } from "node:fs";
import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { release } from "node:os";
import { isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, replaceControlCharacters, SelectList, stripTerminalSequences, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { writePrivateFile } from "./preferences.ts";
import { chooseMenuItem, onboardingOverlay, panelWidth, readerListTheme, readerPanel } from "./settings-panel.ts";

const runtimeFile = (name: string) => fileURLToPath(new URL(`../../runtime/${name}`, import.meta.url));
const languages: { id: string; label: string; voices: Record<string, unknown> }[] = JSON.parse(readFileSync(runtimeFile("languages.json"), "utf8"));
// Kokoro voice names start with a language letter, then f or m: af_heart, bm_george.
const PROFILE = new RegExp(`^kokoro:[${languages.flatMap(({ voices }) => Object.keys(voices)).join("")}][fm]_[a-z_]+$`);
const fileHash = (name: string) => createHash("sha256").update(readFileSync(runtimeFile(name))).digest("hex");
// Setup records these two hashes in install.json. An install whose record differs predates this version's pins.
const PINS = { requirements: fileHash("requirements.txt"), assets: fileHash("assets.json") };
// 0.1.0 installed this model and these asset pins without recording them.
const UNRECORDED = { model: "kokoro-v1.0.onnx", assets: "ddf56adafc46b1c13ca757448a97a3012e8e02106ffec872764faa20ab1aa8a4" };
const SANDBOX = "/usr/bin/sandbox-exec";
const NO_NETWORK = "(version 1) (allow default) (deny network*)";
const BASE_ENV = { PATH: "/usr/bin:/bin", LANG: "en_US.UTF-8" };
// Setup downloads follow the user's proxy and certificate settings. Playback never receives them.
const NETWORK_ENV = ["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy", "SSL_CERT_FILE", "CURL_CA_BUNDLE", "REQUESTS_CA_BUNDLE"];
const unsupported = "Pi Out Loud requires Apple silicon and macOS 14 or newer.";
const PYTHON_RELEASE = "20261124";
const PYTHON_ASSET = `cpython-3.12.16+${PYTHON_RELEASE}-aarch64-apple-darwin-install_only.tar.gz`;
const PYTHON_SHA256 = "431b99a9c2cdd37ad9b06e425be0e520d2dbce0552abe454257abef592fe3634";
const PYTHON_DIR = `python-${PYTHON_SHA256.slice(0, 16)}`;
const PYTHON_BIN = "bin/python3.12";
const run = promisify(execFile);

function setupEnv() {
	const network = NETWORK_ENV.flatMap((name) => process.env[name] ? [[name, process.env[name]]] : []);
	return { ...BASE_ENV, HOME: process.env.HOME, ...Object.fromEntries(network) };
}

function supported() {
	return process.platform === "darwin" && process.arch === "arm64" && Number.parseInt(release(), 10) >= 23;
}

function readManifest(data: string) {
	try {
		const config = JSON.parse(readFileSync(join(data, "install.json"), "utf8"));
		return config && typeof config === "object" && config.schema === 1 ? config : undefined;
	} catch {
		return undefined;
	}
}

/** Languages from the last completed setup, even when that install can no longer start. */
export function installedLanguages(data: string): string[] {
	const recorded: unknown = readManifest(data)?.languages;
	return Array.isArray(recorded) ? languages.map(({ id }) => id).filter((id) => recorded.includes(id)) : [];
}

export function readRuntime(data: string) {
	if (!supported()) return;
	const config = readManifest(data);
	if (!config) return;
	const modelFile = config.model ?? UNRECORDED.model;
	if (typeof config.runtime !== "string" || !/^runtime-[a-z0-9_]{8}$/.test(config.runtime) ||
		typeof config.voices !== "string" || !/^voices-[a-f0-9]{32}\.bin$/.test(config.voices) ||
		typeof modelFile !== "string" || !/^[\w.-]+\.onnx$/.test(modelFile) ||
		!Array.isArray(config.profiles)) return;
	const python = join(data, config.runtime, "venv", "bin", "python");
	const model = join(data, modelFile);
	const voices = join(data, config.voices);
	const profiles: string[] = config.profiles.filter((name: unknown): name is string => typeof name === "string" && PROFILE.test(name));
	if (!profiles.length || ![python, model, voices, SANDBOX].every(existsSync)) return;
	// Playback still works on an older runtime. /out-loud update refreshes what this version changed.
	const stale = {
		packages: config.requirements !== PINS.requirements,
		assets: (config.assets ?? UNRECORDED.assets) !== PINS.assets,
	};
	return {
		profiles,
		languages: installedLanguages(data),
		stale: stale.packages || stale.assets ? stale : undefined,
		command: SANDBOX,
		args: (...args: string[]) => ["-p", NO_NETWORK, python, "-I", "-B", runtimeFile("speak.py"), ...args],
		env: { ...BASE_ENV, PI_OUT_LOUD_MODEL: model, PI_OUT_LOUD_VOICES: voices },
	};
}

export type LocalRuntime = NonNullable<ReturnType<typeof readRuntime>>;

export function requireRuntime(ctx: ExtensionContext, data: string) {
	const runtime = readRuntime(data);
	if (!runtime) ctx.ui.notify(supported() ? "Run /out-loud to set up local voices first." : unsupported, "warning");
	return runtime;
}

/**
 * The screen only says that local speech failed. Keep the worker's last output for bug reports.
 * Call the returned function on failure; it saves the log and returns a pointer to add to the notice.
 */
export function failureLog(data: string, child: ChildProcess, action: string) {
	const path = join(data, "last-error.log");
	let tail = "";
	child.stderr?.setEncoding("utf8").on("data", (chunk: string) => { tail = (tail + chunk).slice(-4000); });
	return () => {
		try {
			writePrivateFile(path, `${new Date().toISOString()} ${action}\n${tail.trim() || "The worker gave no error output."}`);
			return ` Details: ${path}`;
		} catch { return ""; }
	};
}

async function checkPython(python: string, signal: AbortSignal) {
	try {
		await run(python, ["-I", "-B", "-c", "import platform, sys; sys.exit(0 if sys.version_info[:2] == (3, 12) and platform.machine() == 'arm64' else 1)"], {
			signal, env: BASE_ENV, timeout: 5000,
		});
		return true;
	} catch { return false; }
}

/**
 * Could this file be a native Python, judged without running it? Version-manager shims are
 * scripts and cannot be told apart, so they pass. Setup runs the real check after consent.
 */
export function mayBeNativePython(path: string) {
	const ARM64 = 0x0100000c;
	try {
		const file = openSync(path, "r");
		const header = Buffer.alloc(4096);
		const length = readSync(file, header, 0, header.length, 0);
		closeSync(file);
		if (length < 8) return false;
		if (header.toString("latin1", 0, 2) === "#!") return true;
		if (header.readUInt32LE(0) === 0xfeedfacf) return header.readUInt32LE(4) === ARM64;
		// A universal binary lists one entry per architecture.
		const magic = header.readUInt32BE(0);
		const entry = magic === 0xcafebabe ? 20 : magic === 0xcafebabf ? 32 : 0;
		if (!entry) return false;
		const count = Math.min(header.readUInt32BE(4), 16);
		for (let i = 0; i < count && 8 + i * entry + 4 <= length; i++) {
			if (header.readUInt32BE(8 + i * entry) === ARM64) return true;
		}
		return false;
	} catch {
		return false;
	}
}

// Nothing here is executed before the user confirms; the confirmation names the choice.
function pythonCandidate(data: string) {
	const override = process.env.PI_OUT_LOUD_PYTHON;
	const paths = [
		...(override && isAbsolute(override) ? [override] : []),
		join(data, PYTHON_DIR, PYTHON_BIN),
		...new Set([
			"/opt/homebrew/opt/python@3.12/bin", "/opt/homebrew/bin",
			"/Library/Frameworks/Python.framework/Versions/3.12/bin",
			...(process.env.PATH ?? "").split(":"),
		].filter(isAbsolute).map((dir) => join(dir, "python3.12"))),
	];
	return paths.find(mayBeNativePython);
}

async function installPython(data: string, signal: AbortSignal, status: (text: string) => void) {
	const destination = join(data, PYTHON_DIR);
	const python = join(destination, PYTHON_BIN);
	if (existsSync(python) && await checkPython(python, signal)) return python;
	signal.throwIfAborted();
	await mkdir(data, { mode: 0o700, recursive: true });
	const staging = await mkdtemp(join(data, ".python-setup-"));
	try {
		const archive = join(staging, "python.tar.gz");
		const env = setupEnv();
		status("Downloading private Python 3.12 from GitHub (26 MB)…");
		await run("/usr/bin/curl", ["-q", "--fail", "--silent", "--show-error", "--location", "--proto", "=https", "--proto-redir", "=https",
			"--connect-timeout", "15", "--speed-limit", "10240", "--speed-time", "30", "--retry", "2", "--output", archive,
			`https://github.com/astral-sh/python-build-standalone/releases/download/${PYTHON_RELEASE}/${PYTHON_ASSET}`], { signal, env });
		status("Verifying and unpacking private Python…");
		const hash = createHash("sha256");
		for await (const chunk of createReadStream(archive, { signal })) hash.update(chunk);
		if (hash.digest("hex") !== PYTHON_SHA256) throw new Error("Private Python download failed checksum verification. Nothing was installed.");
		await run("/usr/bin/tar", ["-xzf", archive, "-C", staging], { signal, env });
		const extracted = join(staging, "python");
		if (!await checkPython(join(extracted, PYTHON_BIN), signal)) throw new Error("The verified private Python could not start.");
		signal.throwIfAborted();
		try { await rename(extracted, destination); }
		catch {
			// Another installer may have finished the same Python download first.
			if (existsSync(python) && await checkPython(python, signal)) return python;
			// Otherwise the directory holds a copy that cannot start. Replace it.
			await rm(destination, { recursive: true, force: true });
			await rename(extracted, destination);
		}
		return python;
	} finally {
		await rm(staging, { recursive: true, force: true });
	}
}

function chooseLanguages(ctx: ExtensionContext, initial: string[], signal: AbortSignal, floating: boolean) {
	const title = "Pi Out Loud setup · Choose languages";
	return ctx.ui.custom<Set<string> | undefined>((tui, theme, keys, done) => {
		const picked = new Set(initial);
		const cancel = () => done(undefined);
		let list: SelectList | undefined;
		let rowLimit = 0;
		let warning = false;
		signal.addEventListener("abort", cancel, { once: true });
		if (signal.aborted) queueMicrotask(cancel);
		return {
			capturesViewportInput: true,
			render(width) {
				const rows = Math.min(languages.length, Math.max(1, tui.terminal.rows - 15));
				if (!list || rowLimit !== rows) {
					const selected = list?.getSelectedItem()?.value ?? initial[0];
					rowLimit = rows;
					list = new SelectList(languages.map(({ id, label }) => ({ value: id, label })), rows, readerListTheme(theme), {
						truncatePrimary: ({ item, maxWidth }) => truncateToWidth(`[${picked.has(item.value) ? "x" : " "}] ${item.label}`, maxWidth),
					});
					list.setSelectedIndex(Math.max(0, languages.findIndex(({ id }) => id === selected)));
				}
				return readerPanel(theme, width, title, list.render(panelWidth(width, floating)),
					"↑/↓ move · Space toggle · Enter continue · Esc cancel", warning
						? { text: "Select at least one language.", kind: "warning" }
						: { text: `${picked.size} selected`, kind: "muted" }, floating);
			},
			handleInput(data) {
				if (keys.matches(data, "tui.select.cancel") || matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) { cancel(); return; }
				if (matchesKey(data, "enter") || keys.matches(data, "tui.select.confirm")) {
					if (picked.size) { done(picked); return; }
					warning = true;
				} else if (matchesKey(data, "space")) {
					const item = list?.getSelectedItem();
					if (item && !picked.delete(item.value)) picked.add(item.value);
					warning = false;
				} else list?.handleInput(data);
				tui.requestRender();
			},
			invalidate() { list?.invalidate(); },
			dispose() { signal.removeEventListener("abort", cancel); },
		};
	}, { overlay: floating, overlayOptions: onboardingOverlay, blocked: { kind: "question", message: title } });
}

type Install = {
	languages: string[];
	repair: boolean;
	/** "setup" or "update": names the command to retry and the progress screen. */
	noun: "setup" | "update";
	title: string;
	action: string;
	notes: string[];
};

/** One confirmation that says what will download and which Python will run, then the installer. */
async function confirmAndInstall(ctx: ExtensionContext, data: string, signal: AbortSignal, floating: boolean, plan: Install): Promise<boolean | undefined> {
	const candidate = pythonCandidate(data);
	const python = candidate
		? [`Python: ${candidate}`, "If it is not a native Python 3.12, a private copy is downloaded instead (26 MB)."]
		: ["Includes a private Python 3.12 download (26 MB). Your current Python stays unchanged."];
	const agreed = await chooseMenuItem(ctx, signal, plan.title, [
		{ value: "install", label: plan.action },
		{ value: "cancel", label: "Cancel" },
	], { floating, blockedKind: "permission", back: "cancel", intro: [
		languages.filter(({ id }) => plan.languages.includes(id)).map(({ label }) => label).join(", "),
		...plan.notes, ...python, "No reply text is sent. Playback and previews stay offline.",
	] });
	if (agreed !== "install" || signal.aborted) return;
	const setupArgs = ["--data", data, "--private-python", PYTHON_DIR, ...(plan.repair ? ["--repair"] : []), ...plan.languages];
	const heading = plan.noun === "setup" ? "Installing Pi Out Loud" : "Updating Pi Out Loud";
	const unfinished = plan.noun === "setup"
		? "Setup did not finish. Run /out-loud setup again after fixing the error."
		: "Update did not finish. Run /out-loud update again after fixing the error.";

	const result = await ctx.ui.custom<"ok" | "cancel" | "failed">((tui, theme, _keys, done) => {
		let status = `Starting ${plan.noun}…`;
		let error = "";
		const controller = new AbortController();
		let complete = false;
		const cancel = () => {
			if (!complete && !controller.signal.aborted) {
				controller.abort();
				tui.requestRender();
			}
		};
		signal.addEventListener("abort", cancel, { once: true });
		if (signal.aborted) cancel();
		const progress = (line: string) => { status = replaceControlCharacters(stripTerminalSequences(line)); tui.requestRender(); };
		async function install() {
			const python = candidate && await checkPython(candidate, controller.signal)
				? candidate : await installPython(data, controller.signal, progress);
			controller.signal.throwIfAborted();
			await new Promise<void>((resolve, reject) => {
				const child = spawn(python, ["-I", "-B", runtimeFile("setup.py"), ...setupArgs], {
					signal: controller.signal, env: { ...setupEnv(), PIP_CONFIG_FILE: "/dev/null" },
					stdio: ["ignore", "pipe", "pipe"],
				});
				const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
				lines.on("line", progress);
				child.stderr.on("data", (chunk) => { error = (error + String(chunk)).slice(-3000); });
				child.on("error", (reason) => { if (!controller.signal.aborted) error = reason.message; });
				child.once("close", (code) => {
					lines.close();
					if (code === 0) resolve();
					else reject(new Error(error || "The local speech installer stopped before finishing."));
				});
			});
		}
		void install().then(() => {
			complete = true;
			done(controller.signal.aborted ? "cancel" : "ok");
		}, (reason) => {
			complete = true;
			if (controller.signal.aborted) { done("cancel"); return; }
			error = reason instanceof Error ? reason.message : String(reason);
			progress(unfinished);
		});
		return {
			capturesViewportInput: true,
			render(width) {
				const detail = complete && error ? error.trim().split(/\r?\n/).slice(-4).join(" ") : "";
				return readerPanel(theme, width, heading, wrapTextWithAnsi(status, panelWidth(width, floating)),
					complete ? "Esc close" : controller.signal.aborted ? "Cancelling…" : "Esc cancel", detail ? {
						text: replaceControlCharacters(stripTerminalSequences(detail)), kind: "warning",
					} : undefined, floating);
			},
			handleInput(data) {
				if (!matchesKey(data, "escape") && !matchesKey(data, "ctrl+c") && !(complete && matchesKey(data, "enter"))) return;
				if (complete) done("failed");
				else cancel();
			},
			invalidate() {},
			dispose() { signal.removeEventListener("abort", cancel); cancel(); },
		};
	}, { overlay: floating, overlayOptions: onboardingOverlay });
	if (result === "cancel" && !signal.aborted) ctx.ui.notify(`Pi Out Loud ${plan.noun} cancelled.`, "info");
	return result === "ok" && !signal.aborted;
}

// What a refresh downloads beyond the voice bundle, which every install run fetches again.
function refreshNotes(stale: NonNullable<LocalRuntime["stale"]>) {
	return [
		stale.packages ? "Reinstalls the Python packages (about 40 MB) and downloads the 28 MB voice bundle again."
			: "Downloads the 28 MB voice bundle again.",
		...(stale.assets ? ["Downloads the 326 MB model again if this version changed it."] : []),
	];
}

/** First install, or a change of languages. */
export async function setupRuntime(ctx: ExtensionContext, data: string, signal: AbortSignal, floating = false): Promise<boolean | undefined> {
	if (!supported()) { ctx.ui.notify(unsupported, "warning"); return; }
	const installed = readRuntime(data);
	const picked = await chooseLanguages(ctx, installed?.languages ?? ["en"], signal, floating);
	if (!picked || signal.aborted) return;
	const unchanged = installed && picked.size === installed.languages.length && installed.languages.every((id) => picked.has(id));
	if (unchanged && !installed.stale) return true;
	const notes = installed?.stale ? refreshNotes(installed.stale)
		: installed ? ["Language changes download the 28 MB voice bundle again."]
			: [`First setup downloads about ${pythonCandidate(data) ? 400 : 420} MB from PyPI and GitHub. Allow about 750 MB of free disk space.`];
	return confirmAndInstall(ctx, data, signal, floating, {
		languages: [...picked], repair: false, noun: "setup", title: "Install local Kokoro voices?", action: "Download and install", notes,
	});
}

/**
 * Refresh an install after a Pi Out Loud update, keeping its languages. With nothing to refresh,
 * offer a rebuild: the fix when audio stops working or Python was moved.
 */
export async function updateRuntime(ctx: ExtensionContext, data: string, signal: AbortSignal, floating = false): Promise<boolean | undefined> {
	if (!supported()) { ctx.ui.notify(unsupported, "warning"); return; }
	const installed = readRuntime(data);
	const known = installedLanguages(data);
	if (!known.length) { ctx.ui.notify("Run /out-loud to set up local voices first.", "warning"); return; }
	const stale = installed?.stale;
	// An install that can no longer start is rebuilt.
	let rebuild = !installed;
	if (!rebuild && !stale) {
		const choice = await chooseMenuItem(ctx, signal, "Pi Out Loud voices are up to date", [
			{ value: "close", label: "Close" },
			{ value: "rebuild", label: "Rebuild anyway" },
		], { floating, intro: ["Rebuild if audio stopped working, or after Python was moved or upgraded."], back: "close" });
		if (choice !== "rebuild" || signal.aborted) return;
		rebuild = true;
	}
	const notes = rebuild || !stale
		? ["Rebuilds the Python environment (about 40 MB) and downloads the 28 MB voice bundle again.", "The model is reused if it passes verification."]
		: refreshNotes(stale);
	return confirmAndInstall(ctx, data, signal, floating, {
		languages: known, repair: rebuild, noun: "update",
		title: rebuild ? "Rebuild local Kokoro voices?" : "Update local Kokoro voices?",
		action: rebuild ? "Download and rebuild" : "Download and update", notes,
	});
}
