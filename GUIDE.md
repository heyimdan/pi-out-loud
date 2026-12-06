# Pi Out Loud guide
## Install
Requires an **Apple silicon Mac, macOS 14+**, and **Pi 1.7** (tested on 1.7.0). No Homebrew, administrator access, or system Python change is needed. Setup uses a native Python 3.12 if it finds one; otherwise it offers to download a verified private copy just for Pi Out Loud. To use a specific native Python 3.12, launch Pi with `PI_OUT_LOUD_PYTHON` set to its absolute path.
1. Run `pi install npm:pi-out-loud`. To try it for one session without changing your Pi settings, run `pi -e npm:pi-out-loud` instead. To install from source, run `pi install git:github.com/heyimdan/pi-out-loud`.
2. In Pi, run `/out-loud`. If local voices aren’t installed, it opens setup; otherwise it reads the latest reply. English (US and UK) is selected by default. Use **↑/↓** to move, **Space** to check or uncheck a language, and **Enter** to continue. The confirmation lists your choices and names the Python it will use. Nothing downloads or runs before you confirm.
3. Preview voices with **Space**, choose one with **Enter**, and keep **Control–Shift–R** or record your own shortcut. A custom shortcut takes effect after `/reload`.
4. Choose **Play practice reply** for the 30-second tour, or skip and press your shortcut on a completed reply. `/out-loud` works if the terminal intercepts your shortcut.

Setup and the practice reply open in a centered panel. On small terminal windows they stay inline. The practice reply stays open after the audio ends: press **Space** to replay or **Esc** to close it. Normal replies still play above the prompt.

Allow roughly **400–420 MB of downloads** from PyPI and GitHub and **750 MB of free disk space** for first setup. Downloads have no time limit, so a slow connection can finish; a stalled model download resumes where it stopped. English, Spanish, French, Hindi, Italian, and Brazilian Portuguese are available. They share one Kokoro model; setup downloads a single upstream voice bundle and activates a trimmed copy with just your chosen languages. Run `/out-loud setup` to change languages. It reuses the verified model and existing Python environment when possible.

A new version of Pi Out Loud can need newer Python packages or a newer model. Your installed voices keep playing, and a notice asks you once per session to run `/out-loud update`. It keeps your languages, shows one confirmation that says what will download, and skips the rest of setup.
## Controls
| When | Keys |
| --- | --- |
| Ready | **Control–Shift–R** latest reply; **Control–Shift–L** earlier reply on this branch |
| Reading | **Space** pause; **↑/↓** playback speed; **Esc** stop |
| Paused | **←/→** move by word; **↑/↓** by visual line; **Shift+arrows** select |
| Paused or selected | **P** fix a pronunciation; **M** open settings; **Space** resume |
| Ask about this | Pause and highlight a section with **Shift+arrows**, then press **?**. Press **?** after each answer to keep asking follow-up questions. Press **Esc** to return to the highlight and **Space** to resume. |

**`/out-loud` is the only slash command.** Type a space after it to see actions. Use `/out-loud pick` to browse past replies, `/out-loud voice` to choose or preview a voice, `/out-loud pronunciations` to manage the dictionary, `/out-loud hotkeys` to change shortcuts, or `/out-loud update` to refresh or rebuild local voices. Run `/reload` after changing a shortcut. `/out-loud tutorial` replays the offline practice reply with a sample answer and a temporary dictionary.

Pronunciations are saved under the base word or phrase. A rule for `kubectl` also matches `“kubectl,”`, `kubectl—`, and `kubectl’s`, without removing the punctuation or possessive ending from what the voice reads. Code symbols such as the `++` in `C++` still count as part of the word.
## Privacy
- **Playback and previews are offline.** The extension runs both behind a macOS network-deny sandbox. There is no cloud TTS fallback. Setup fetches hash-verified assets and pinned Python wheels, and never receives reply text.
- **The sandbox is `sandbox-exec`.** Apple marks it deprecated but still ships it. If it is ever missing, Pi Out Loud refuses to play rather than run without it.
- **Ask about this uses your current Pi session.** Opening the question doesn’t send anything. Submitting it starts a normal turn using the session’s model and conversation. The reader adds your question and the highlighted text, not the surrounding text. Follow-ups do not resend the highlight. You can read the answer without losing your place. The exchange is saved to chat and shown at the end of the session when you exit the reader. The tutorial uses a canned answer and never calls a model or changes your chat.
- **Reader data is stored locally.** Settings, model files, pronunciations, and `last-error.log` live in `pi-out-loud/` under Pi’s agent directory (usually `~/.pi/agent/pi-out-loud/`). Back up `pronunciations.sqlite3` and your preferences if you want to keep them.
## Troubleshooting
- **No reaction to the shortcut:** try `/out-loud`. If that works, set another combo with `/out-loud hotkeys`; terminal shortcuts can intercept keystrokes before Pi sees them.
- **Playback or a preview fails:** the notice names `last-error.log`, which holds the speech worker’s last output. Review the log and remove private details before sharing it in a bug report. On an audio failure, the reader does not route text elsewhere.
- **Setup fails behind a proxy:** launch Pi with `HTTPS_PROXY` set. Setup also honors `SSL_CERT_FILE`, `CURL_CA_BUNDLE`, and `REQUESTS_CA_BUNDLE` for a custom certificate authority.
- **Private Python setup fails:** retry `/out-loud setup`, or set `PI_OUT_LOUD_PYTHON` to the path of an existing native Python 3.12. Pi running under Rosetta is not supported.
- **Interrupted setup:** run `/out-loud setup` again. It activates the new voice collection only after verifying synthesis and word timing in the sandbox, then removes the files it replaced. If another Pi window is reading aloud at that moment, its playback can stop; start it again.
- **Audio stopped working, or Python was moved or upgraded:** run `/out-loud update` and choose **Rebuild anyway**. It rebuilds the Python environment from a working Python 3.12, downloading the private copy again if needed, and downloads the model again if it fails verification.
## Uninstall
Run `pi remove npm:pi-out-loud` (or `pi remove git:github.com/heyimdan/pi-out-loud`), then delete `~/.pi/agent/pi-out-loud/`. Removing the package alone leaves the voices, model, and your pronunciations on disk.
## Development
Run `npm install`, then `npm test` for the unit tests and `npm run typecheck` for the extension. The tests need Python 3.11+ and Node 22.18+. No install-time scripts run when Pi installs the package.

On a supported Mac, run `python3 tests/smoke_install.py` for an isolated real install and playback test. It downloads the upstream runtime and assets into a temporary Pi profile and plays audio. Set `PI_BIN` to test a specific Pi executable, `PI_OUT_LOUD_PACKAGE` to test an extracted npm tarball, or `PI_OUT_LOUD_TEST_UPDATE=1` to also test language changes. On a Mac without Python 3.12 installed, set `PI_OUT_LOUD_TEST_PRIVATE_PYTHON=1` to verify the bootstrap.
## License
[MIT](LICENSE). See [third-party sources](THIRD-PARTY.md) for the dependencies and model that setup downloads.
