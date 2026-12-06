import hashlib
import importlib.util
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

SOURCE = Path(__file__).resolve().parents[1] / "runtime" / "setup.py"
SPEC = importlib.util.spec_from_file_location("reader_setup", SOURCE)
setup = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(setup)


class InstallerTests(unittest.TestCase):
    def test_language_prefixes_are_ordered_and_english_keeps_both_accents(self):
        self.assertEqual(setup.selected_prefixes(["en"]), "ab")
        self.assertEqual(setup.selected_prefixes(["fr", "en", "en"]), "abf")

    def test_rejects_mismatched_asset(self):
        with tempfile.TemporaryDirectory() as temp:
            output = Path(temp) / "download"
            with patch.object(setup.subprocess, "run", side_effect=lambda *a, **k: output.write_bytes(b"bad")):
                with self.assertRaisesRegex(ValueError, "Checksum mismatch"):
                    setup.download(setup.MODEL, setup.MODEL_HASH, output)

    def test_download_resumes_after_a_stalled_attempt(self):
        with tempfile.TemporaryDirectory() as temp:
            output = Path(temp) / "download"
            commands = []

            def curl(command, **_):
                commands.append(command)
                if len(commands) == 1:
                    raise subprocess.CalledProcessError(28, command)
                output.write_bytes(b"model")

            with patch.object(setup.subprocess, "run", side_effect=curl):
                setup.download(setup.MODEL, hashlib.sha256(b"model").hexdigest(), output)
            self.assertEqual(len(commands), 2)
            self.assertIn("--continue-at", commands[1])
            self.assertNotIn("--max-time", commands[1])  # A wall-clock limit fails slow connections.

    def install(self, data):
        python = data / "runtime-abcdefgh/venv/bin/python"
        python.parent.mkdir(parents=True)
        python.touch()
        manifest = {"schema": 1, "runtime": "runtime-abcdefgh", "voices": "existing.bin", "languages": ["en"],
                    "requirements": setup.sha256(setup.HERE / "requirements.txt")}
        (data / "install.json").write_text(json.dumps(manifest))
        (data / setup.MODEL).touch()
        (data / "existing.bin").write_bytes(b"existing voices")
        return manifest

    def failing_setup(self, data, manifest, languages, **options):
        commands = []

        def run(command, **_):
            commands.append(command)
            raise subprocess.CalledProcessError(1, command)

        with patch.object(setup, "sha256", side_effect=lambda path: setup.MODEL_HASH if path.name == setup.MODEL else manifest["requirements"]), \
                patch.object(setup, "download"), patch.object(setup, "say"), patch.object(setup.subprocess, "run", side_effect=run):
            with self.assertRaises(subprocess.CalledProcessError):
                setup.setup(data, languages, **options)
        return commands

    def test_failed_voice_setup_preserves_active_install(self):
        with tempfile.TemporaryDirectory() as temp:
            data = Path(temp)
            manifest = self.install(data)
            commands = self.failing_setup(data, manifest, ["es"])
            self.assertEqual(commands[0][:1], setup.SANDBOX[:1])  # The current environment is reused; only verification ran.
            self.assertEqual(setup.read_manifest(data), manifest)
            self.assertEqual((data / "existing.bin").read_bytes(), b"existing voices")
            self.assertFalse(list(data.glob("setup-*")))

    def test_repair_rebuilds_the_environment_and_a_failed_rebuild_leaves_no_trace(self):
        with tempfile.TemporaryDirectory() as temp:
            data = Path(temp)
            manifest = self.install(data)
            commands = self.failing_setup(data, manifest, ["en"], repair=True)
            self.assertEqual(commands[0][:4], [sys.executable, "-I", "-m", "venv"])
            self.assertEqual([path.name for path in data.glob("runtime-*")], ["runtime-abcdefgh"])
            self.assertEqual(setup.read_manifest(data), manifest)

    def test_prune_removes_leftovers_and_keeps_the_active_install_and_user_data(self):
        with tempfile.TemporaryDirectory() as temp:
            data = Path(temp)
            for directory in ("runtime-old00000/venv", "runtime-new00000/venv", "setup-crashed",
                              "python-outdated/bin", "python-under-venv/bin", "python-pinned/bin"):
                (data / directory).mkdir(parents=True)
            (data / "runtime-new00000/venv/pyvenv.cfg").write_text(f"home = {data / 'python-under-venv/bin'}\nversion = 3.12.16\n")
            for file in ("voices-old.bin", "voices-new.bin", "kokoro-v0.9.onnx", setup.MODEL,
                         "setup.lock", "install.json", "pronunciations.sqlite3", "hotkeys.json"):
                (data / file).touch()
            setup.prune(data, {"runtime": "runtime-new00000", "voices": "voices-new.bin", "model": setup.MODEL}, "python-pinned")
            self.assertEqual(sorted(path.name for path in data.iterdir()), sorted([
                "runtime-new00000", "voices-new.bin", "python-under-venv", "python-pinned",
                "setup.lock", "install.json", setup.MODEL, "pronunciations.sqlite3", "hotkeys.json",
            ]))


if __name__ == "__main__":
    unittest.main()
