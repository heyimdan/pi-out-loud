"""Explicit, local-user runtime setup. This program never receives conversation text."""

import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import shutil
import signal
import subprocess
import sys
import tempfile

HERE = Path(__file__).resolve().parent
LANGUAGES = json.loads((HERE / "languages.json").read_text())
# The model and voice pins live in one file so the extension can tell when an install predates them.
ASSETS = json.loads((HERE / "assets.json").read_text())
UPSTREAM = ASSETS["upstream"]
MODEL, MODEL_HASH = ASSETS["model"]["file"], ASSETS["model"]["sha256"]
VOICES, VOICES_HASH = ASSETS["voices"]["file"], ASSETS["voices"]["sha256"]
SANDBOX = ["/usr/bin/sandbox-exec", "-p", "(version 1) (allow default) (deny network*)"]
DOWNLOAD_ATTEMPTS = 5


def say(message):
    print(message, flush=True)


def sha256(path):
    with path.open("rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest()


def download(asset, digest, path):
    # No overall time limit, so a slow connection can finish. A stalled transfer
    # (under 10 KB/s for 30 seconds) stops, and the next attempt resumes the partial file.
    for attempt in range(DOWNLOAD_ATTEMPTS):
        try:
            subprocess.run([
                "/usr/bin/curl", "-q", "--fail", "--silent", "--show-error", "--location",
                "--proto", "=https", "--proto-redir", "=https", "--connect-timeout", "15",
                "--speed-limit", "10240", "--speed-time", "30", "--continue-at", "-",
                "--output", str(path), UPSTREAM + asset,
            ], check=True)
            break
        except subprocess.CalledProcessError:
            if attempt == DOWNLOAD_ATTEMPTS - 1:
                raise
    if sha256(path) != digest:
        raise ValueError(f"Checksum mismatch: {asset}. Nothing unverified was activated.")


def read_manifest(data):
    try:
        value = json.loads((data / "install.json").read_text())
        return value if isinstance(value, dict) else {}
    except (OSError, ValueError):
        return {}


def selected_prefixes(languages):
    return "".join(prefix for row in LANGUAGES if row["id"] in languages for prefix in row["voices"])


def venv_base(runtime):
    try:
        for line in (runtime / "venv/pyvenv.cfg").read_text().splitlines():
            key, _, value = line.partition("=")
            if key.strip() == "home":
                return Path(value.strip()).resolve()
    except OSError:
        pass
    return None


def prune(data, manifest, private_python=None):
    # Setup holds the lock, so anything the manifest doesn't name is left from an earlier or interrupted setup.
    keep = {manifest["runtime"], manifest["voices"], manifest["model"], private_python}
    # A private Python stays while the environment is built from it or this setup runs on it.
    base = venv_base(data / manifest["runtime"])
    interpreters = [base, Path(sys.executable).resolve()] if base else None
    for pattern in ("runtime-*", "voices-*.bin", "setup-*", "python-*", "*.onnx"):
        for path in data.glob(pattern):
            if path.name in keep:
                continue
            if pattern == "python-*" and (not interpreters or any(path.resolve() in file.parents for file in interpreters)):
                continue
            if path.is_dir():
                shutil.rmtree(path, ignore_errors=True)
            else:
                path.unlink(missing_ok=True)


def setup(data, languages, repair=False, private_python=None):
    old = read_manifest(data)
    requirements_hash = sha256(HERE / "requirements.txt")
    # Repair rebuilds the environment even when the installed one looks current.
    reusable = not repair and old.get("schema") == 1 and old.get("requirements") == requirements_hash
    previous = old.get("runtime") if reusable else None
    if not isinstance(previous, str) or not re.fullmatch(r"runtime-[a-z0-9_]{8}", previous):
        previous = None
    python = data / previous / "venv/bin/python" if previous else None
    if python and not python.is_file():
        python = None
    model = data / MODEL
    prefixes = selected_prefixes(languages)
    # A fixed name per upstream bundle and language set avoids accumulating copies on reinstall.
    voice_key = hashlib.sha256(f"{VOICES_HASH}:{prefixes}".encode()).hexdigest()[:32]
    voice_id = f"voices-{voice_key}.bin"
    installed_voices = data / voice_id
    runtime = None
    try:
        with tempfile.TemporaryDirectory(prefix="setup-", dir=data) as tmp:
            scratch = Path(tmp)
            if not python:
                say("Installing verified Python wheels from PyPI…")
                runtime = Path(tempfile.mkdtemp(prefix="runtime-", dir=data))
                subprocess.run([sys.executable, "-I", "-m", "venv", str(runtime / "venv")], check=True)
                python = runtime / "venv/bin/python"
                subprocess.run([
                    str(python), "-I", "-m", "pip", "--isolated", "--disable-pip-version-check", "--no-input",
                    "install", "--quiet", "--no-cache-dir", "--index-url", "https://pypi.org/simple", "--only-binary=:all:",
                    "--require-hashes", "-r", str(HERE / "requirements.txt"),
                ], check=True, env={**os.environ, "PIP_CONFIG_FILE": os.devnull})
            if not model.is_file() or sha256(model) != MODEL_HASH:
                say("Downloading and verifying the 326 MB Kokoro model from GitHub…")
                download(MODEL, MODEL_HASH, scratch / MODEL)
                (scratch / MODEL).replace(model)
            say("Downloading the 28 MB voice bundle and keeping selected languages only…")
            download(VOICES, VOICES_HASH, scratch / VOICES)
            env = {**os.environ, "PI_OUT_LOUD_MODEL": str(model), "PI_OUT_LOUD_VOICES": str(scratch / voice_id)}
            # Model loading, synthesis, and audio library checks run without network, even during setup.
            subprocess.run([
                *SANDBOX, str(python), "-I", "-B", str(HERE / "verify.py"),
                str(scratch / VOICES), prefixes, str(scratch / "profiles.json"),
            ], check=True, env=env)
            say("Activating the verified local runtime…")
            manifest = {"schema": 1, "runtime": runtime.name if runtime else previous,
                        "voices": voice_id, "languages": languages, "model": MODEL,
                        # The extension compares these with the files it ships and asks for an update when they differ.
                        "requirements": requirements_hash, "assets": sha256(HERE / "assets.json"),
                        "profiles": json.loads((scratch / "profiles.json").read_text())}
            staged = scratch / "install.json"
            staged.write_text(json.dumps(manifest, indent=2) + "\n")
            (scratch / voice_id).replace(installed_voices)
            staged.replace(data / "install.json")
        prune(data, manifest, private_python)
    finally:
        if runtime and read_manifest(data).get("runtime") != runtime.name:
            shutil.rmtree(runtime)


def check_platform():
    if (sys.platform != "darwin" or platform.machine() != "arm64" or sys.version_info[:2] != (3, 12)
            or int(platform.mac_ver()[0].split(".")[0]) < 14):
        raise ValueError("Setup needs native Python 3.12 on Apple silicon with macOS 14 or newer.")
    subprocess.run([*SANDBOX, "/usr/bin/true"], check=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data", required=True, type=Path)
    parser.add_argument("--repair", action="store_true", help="rebuild the Python environment instead of reusing it")
    parser.add_argument("--private-python", help="directory name of the current private Python, kept when pruning")
    parser.add_argument("languages", nargs="+", choices=[row["id"] for row in LANGUAGES])
    args = parser.parse_args()
    os.umask(0o077)
    check_platform()
    data = args.data.resolve()
    data.mkdir(parents=True, exist_ok=True, mode=0o700)
    with (data / "setup.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as error:
            raise ValueError("Setup is already running in another Pi session.") from error
        setup(data, list(dict.fromkeys(args.languages)), args.repair, args.private_python)
    say("Local voice setup complete.")


def interrupt(_signum, _frame):
    raise KeyboardInterrupt


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, interrupt)
    try:
        main()
    except KeyboardInterrupt:
        sys.exit("Setup cancelled.")
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        sys.exit(str(error))
