import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { mayBeNativePython, readRuntime } from "../extensions/pi-out-loud-ui/local-runtime.ts";

const shipped = (name: string) => createHash("sha256").update(readFileSync(new URL(`../runtime/${name}`, import.meta.url))).digest("hex");
const onSupportedMac = process.platform === "darwin" && process.arch === "arm64";

function inTempDir(run: (directory: string) => void) {
	const directory = mkdtempSync(join(tmpdir(), "pi-out-loud-test-"));
	try { run(directory); }
	finally { rmSync(directory, { recursive: true, force: true }); }
}

test("an install made from older pins still plays and is flagged for update", { skip: !onSupportedMac }, () => inTempDir((data) => {
	const voices = `voices-${"0".repeat(32)}.bin`;
	mkdirSync(join(data, "runtime-abcdefgh/venv/bin"), { recursive: true });
	for (const file of ["runtime-abcdefgh/venv/bin/python", "kokoro-v1.0.onnx", voices]) writeFileSync(join(data, file), "");
	const install = (record: Record<string, string>) => writeFileSync(join(data, "install.json"), JSON.stringify({
		schema: 1, runtime: "runtime-abcdefgh", voices, model: "kokoro-v1.0.onnx", languages: ["en"], profiles: ["kokoro:af_heart"],
		requirements: shipped("requirements.txt"), assets: shipped("assets.json"), ...record,
	}));

	install({});
	assert.deepEqual(readRuntime(data)?.languages, ["en"]);
	assert.equal(readRuntime(data)?.stale, undefined);
	install({ requirements: "hash of an older requirements.txt" });
	assert.deepEqual(readRuntime(data)?.stale, { packages: true, assets: false });
	install({ assets: "hash of older model and voice pins" });
	assert.deepEqual(readRuntime(data)?.stale, { packages: false, assets: true });
}));

test("a Python candidate is judged by its file header, without running it", () => inTempDir((directory) => {
	const file = (name: string, content: string | number[]) => {
		const path = join(directory, name);
		writeFileSync(path, typeof content === "string" ? content : Buffer.from([...content, ...Array(64).fill(0)]));
		return path;
	};
	const arm64 = [0x01, 0x00, 0x00, 0x0c];
	const intel = [0x01, 0x00, 0x00, 0x07];
	const thin = (cpu: number[]) => [0xcf, 0xfa, 0xed, 0xfe, ...cpu.toReversed()];
	const universal = [0xca, 0xfe, 0xba, 0xbe, 0, 0, 0, 2, ...intel, ...Array(16).fill(0), ...arm64, ...Array(16).fill(0)];

	assert.equal(mayBeNativePython(file("native", thin(arm64))), true);
	assert.equal(mayBeNativePython(file("universal", universal)), true);
	assert.equal(mayBeNativePython(file("shim", "#!/usr/bin/env bash\nexec pyenv exec python3.12\n")), true);
	assert.equal(mayBeNativePython(file("intel", thin(intel))), false);
	assert.equal(mayBeNativePython(file("notes", "not a program")), false);
	assert.equal(mayBeNativePython(join(directory, "missing")), false);
}));
