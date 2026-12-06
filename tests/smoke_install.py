"""Optional end-to-end install on Apple silicon (downloads up to ~420 MB)."""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import pty
import re
import select
import struct
import subprocess
import tempfile
import termios
import time


ROOT = Path(os.environ.get("PI_OUT_LOUD_PACKAGE", Path(__file__).resolve().parents[1]))
PI = os.environ.get("PI_BIN", "pi")
DOWN = b"\x1b[B"
ENTER = b"\r"
ESC = b"\x1b[27u"


def fixture(path, cwd):
    stamp = "2026-01-01T00:00:00.000Z"
    usage = dict(input=0, output=0, cacheRead=0, cacheWrite=0, totalTokens=0, cost=dict(input=0, output=0, cacheRead=0, cacheWrite=0, total=0))
    rows = [
        dict(type="session", version=3, id="a695a384-36ec-4757-8a80-ee036a42f45b", timestamp=stamp, cwd=str(cwd)),
        dict(type="message", id="11111111", parentId=None, timestamp=stamp, message=dict(role="user", content="Fictional example", timestamp=1767225600000)),
        dict(type="message", id="22222222", parentId="11111111", timestamp=stamp, message=dict(role="assistant", api="anthropic-messages", provider="anthropic", model="claude-sonnet-4-5", usage=usage, stopReason="stop", content=[dict(type="text", text="Kube CTL opens the door. The rest of this sentence tests playback and highlights every word.")], timestamp=1767225600000)),
    ]
    path.write_text("".join(json.dumps(row) + "\n" for row in rows))


def main():
    with tempfile.TemporaryDirectory(prefix="pi-out-loud-smoke-") as tmp:
        directory = Path(tmp)
        session = directory / "fixture.jsonl"
        fixture(session, directory)
        config = directory / "agent"
        config.mkdir()
        (config / "settings.json").write_text(json.dumps({"tuiMode": "fullscreen", "packages": [str(ROOT)]}))
        env = {**os.environ, "PI_CODING_AGENT_DIR": str(config), "TERM": "xterm-256color"}
        rpc = subprocess.run([PI, "--mode", "rpc", "--offline", "--no-session", "--no-mcp", "--no-skills"],
                             cwd=directory, env=env, input='{"id":"check","type":"get_commands"}\n',
                             text=True, capture_output=True, timeout=15, check=True)
        reply = next(row for row in map(json.loads, rpc.stdout.splitlines()) if row.get("id") == "check")
        assert [cmd["name"] for cmd in reply["data"]["commands"] if cmd["name"].startswith("out-loud")] == ["out-loud"]
        terminal_rows = int(os.environ.get("PI_OUT_LOUD_TEST_ROWS", "35"))
        floating = terminal_rows >= 22
        master, slave = pty.openpty()
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", terminal_rows, 118, 0, 0))
        process = subprocess.Popen([PI, "--session", str(session), "--offline", "--no-mcp", "--no-skills"], cwd=directory,
                                   env=env,
                                   stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
        os.close(slave)

        def until(fragment, seconds=14):
            target = fragment.encode() if isinstance(fragment, str) else fragment
            output = bytearray()
            end = time.monotonic() + seconds
            while time.monotonic() < end:
                if select.select([master], [], [], .15)[0]:
                    output.extend(os.read(master, 65536))
                    if target in output:
                        return output
            raise AssertionError((target, bytes(output[-6000:])))

        def send(data):
            os.write(master, data)
            time.sleep(.18)

        def drain():
            while select.select([master], [], [], .15)[0]:
                os.read(master, 65536)

        def accept(languages):
            # Download and install is the first item. Keep reading until setup advances.
            send(ENTER)
            until("Installing Pi Out Loud", 15)
            deadline = time.monotonic() + 250
            manifest = config / "pi-out-loud/install.json"
            output = bytearray()
            while time.monotonic() < deadline:
                if select.select([master], [], [], .15)[0]:
                    output.extend(os.read(master, 65536))
                if "Pi Out Loud setup · Choose a voice".encode() in output and manifest.is_file() and json.loads(manifest.read_text())["languages"] == languages:
                    time.sleep(.35)
                    return
                if b"Setup did not finish" in output:
                    break
            raise AssertionError(bytes(output[-6000:]))

        try:
            until("Kube CTL opens")
            send(b"/out-loud voice\r"); until("Run /out-loud to set up")
            send(b"/out-loud\r"); picker_frame = until("[x] English (US and UK)"); send(ESC); drain()
            assert ("╭──".encode() in picker_frame) == floating
            assert not (config / "pi-out-loud").exists()
            send(b"/out-loud\r"); until("[x] English (US and UK)")
            send(b" "); until("[ ] English (US and UK)"); send(ENTER); until("Select at least one language.")
            send(b" "); until("[x] English (US and UK)"); send(ENTER); until("Install local Kokoro voices?")
            send(DOWN); send(ENTER); drain()
            assert not (config / "pi-out-loud").exists()
            send(b"/out-loud\r"); until("[x] English (US and UK)"); send(ENTER); until("Install local Kokoro voices?"); accept(["en"])
            data = config / "pi-out-loud"
            settings = json.loads((data / "install.json").read_text())
            assert settings["languages"] == ["en"]
            if os.environ.get("PI_OUT_LOUD_TEST_PRIVATE_PYTHON") == "1":
                helpers = list(data.glob("python-*/bin/python3.12"))
                assert len(helpers) == 1, helpers
                version = subprocess.check_output([str(helpers[0]), "--version"], text=True).strip()
                assert version.startswith("Python 3.12."), version
                assert not list(data.glob(".python-setup-*"))
                print(f"PASS: setup bootstrapped {version} privately without a system Python 3.12.", flush=True)
            assert len(settings["profiles"]) == 28 and all(voice[7] in "ab" for voice in settings["profiles"])
            send(b" "); until("Loading preview…"); until("♪ Previewing")
            send(b" "); until("/28)")
            send(DOWN); send(ENTER)
            until("Keep Ctrl+Shift+R"); send(DOWN); send(ENTER); until("New hotkey: Read last reply"); send(b"\x1b[15~")
            tour = until("Play practice reply")
            assert b"This is a practice space." in tour
            assert b"Latest reply: F5 or /out-loud." in tour
            assert b"Past replies: Ctrl+Shift+L or /out-loud pick." in tour
            send(ENTER); practice_frame = until("Practice · Space pause")
            assert b"Pi Out Loud" in practice_frame and b"Practice reply" in practice_frame
            assert ("╭──".encode() in practice_frame) == floating
            send(b" "); paused_frame = until("Space resume · Esc quit")
            assert b"Shift+arrows select" in paused_frame
            assert "╭──".encode() not in paused_frame  # Pausing must not move the panel's top border.
            assert (data / "selected-voice").is_file()
            assert json.loads((data / "hotkeys.json").read_text())["latest"] == "f5"
            saved = session.read_bytes()
            send(b"p"); until("Practice only · How should Kokoro say")
            send(b"practice\r"); until("This edit resets when you quit the tour.")
            send(b"?"); single = until("Practice answer · No model request")
            assert re.search(rb'Ask about \xe2\x80\x9c\S+?\xe2\x80\x9d', single)
            send(ENTER); example = until("Space listen")
            assert b"This is a sample answer for the playground." in example
            assert b"at the end of chat." in example
            send(ESC); until("Practice reply")
            send(b"\x1b[1;2C"); time.sleep(.2)
            send(b"?"); phrase = until("Practice answer · No model request")
            assert re.search(rb'Ask about \xe2\x80\x9c\S+ \S+?\xe2\x80\x9d', phrase)
            send(ESC); until("Practice reply")
            send(b" "); until("Space pause")
            for _ in range(4): send(b"\x1b[A")
            until("Practice complete. Press Esc to return to Pi.", seconds=35)
            send(b" "); until("Space pause")
            send(ESC); drain()
            assert session.read_bytes() == saved and not (data / "pronunciations.sqlite3").exists()
            print(f"PASS: {'floating' if floating else 'inline'} setup and practice, including pronunciation and question dialogs; real chat and dictionary are untouched.", flush=True)
            send(b"/out-loud voice kokoro:ef_dora\r"); until("Voice unavailable.")
            send(b"/out-loud voice kokoro:bf_lily\r"); until("Lily (UK English) selected")
            send(b"\x1b[114;6u"); until("Space pause"); send(ESC); time.sleep(.25)
            send(b"/out-loud\r"); normal_frame = until("Space pause"); send(ESC); time.sleep(.25)
            assert "╭──".encode() not in normal_frame
            send(b"/out-loud pick\r"); until("Pick a reply to read"); send(ESC); time.sleep(.25)
            send(b"/reload\r"); until("Reloaded"); send(b"draft stays put"); send(b"\x1b[15~"); until("speed 1×")
            until(b"\x1b[7mCTL\x1b[27m"); send(b" "); paused = until("M menu")
            assert b"? ask about this" in paused
            send(b"m"); menu = until("Hotkeys")
            assert b"Ask about this" not in menu
            for _ in range(4): send(DOWN)
            send(ENTER); until("Read last reply")
            send(ESC); until("Pi Out Loud · Settings")
            send(ESC); until("Space resume"); send(ESC); until("draft stays put")
            print("PASS: question shortcut, simplified settings, local playback, shortcuts, and draft restore.", flush=True)
            send(b"\x15"); send(b"/out-loud setup\r"); until("[x] English (US and UK)"); send(ENTER); until("Pi Out Loud setup · Choose a voice")
            assert json.loads((data / "install.json").read_text()) == settings
            send(ESC); until("Keep F5"); send(ENTER); until("Skip for now"); send(ESC); time.sleep(.35)

            send(b"\x15"); send(b"/out-loud update\r"); until("Pi Out Loud voices are up to date"); send(ESC); time.sleep(.35)
            assert settings["assets"] == hashlib.sha256((ROOT / "runtime/assets.json").read_bytes()).hexdigest()
            # A later release changes the model or voice pins: the old install still plays, says so once, and update refreshes it in place.
            (data / "install.json").write_text(json.dumps({**settings, "assets": "pins from an earlier release"}))
            send(b"/out-loud\r"); stale_frame = until("Space pause"); send(ESC); time.sleep(.25)
            assert b"voices need an update. Run /out-loud update." in stale_frame
            send(b"/out-loud update\r"); consent = until("Download and update")  # The button follows the notes.
            assert b"Update local Kokoro voices?" in consent and b"Python: " in consent and b"Choose languages" not in consent
            send(ENTER); until("Updating Pi Out Loud", 15); until("Pi Out Loud voices updated", 180)
            assert json.loads((data / "install.json").read_text()) == settings  # Same environment and languages; only the record changed.
            print("PASS: an install from older pins keeps playing, asks once for /out-loud update, and refreshes without setup's screens.", flush=True)

            if os.environ.get("PI_OUT_LOUD_TEST_UPDATE") == "1":
                send(b"\x15"); send(b"/out-loud setup\r"); until("[x] English (US and UK)")
                send(b" "); until("[ ] English (US and UK)")
                send(DOWN); send(b" "); until("[x] Spanish")
                send(ENTER); until("Install local Kokoro voices?"); accept(["es"])
                send(ESC); until("Keep F5"); send(ENTER); until("Skip for now"); send(DOWN); send(ENTER); time.sleep(.35)
                updated = json.loads((data / "install.json").read_text())
                assert updated["languages"] == ["es"] and updated["runtime"] == settings["runtime"]
                assert all(voice.startswith("kokoro:e") for voice in updated["profiles"])
                assert [path.name for path in data.glob("voices-*.bin")] == [updated["voices"]]  # The English subset was pruned.
                send(b"/out-loud voice\r"); until("Dora (Spanish) (current)"); send(ESC)
                print("PASS: changing languages reuses the venv and model, and replaces the active voice selection.", flush=True)
        finally:
            if process.poll() is None:
                process.terminate()
                try:
                    process.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait(timeout=3)
            os.close(master)


if __name__ == "__main__":
    main()
