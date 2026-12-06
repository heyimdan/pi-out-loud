# Changelog
## [0.1.1]
- Ask about this submits the question and highlighted text to the current Pi session without adding surrounding text. Ask follow-up questions in the reader and resume from the same spot.
- `/out-loud update` refreshes local voices after a Pi Out Loud update. It keeps your languages and shows one confirmation, without setup’s other screens. Older voices keep playing, with one notice per session, until you run it.
- `/out-loud update` also offers a rebuild when nothing needs refreshing. It replaces `/out-loud setup repair`.
- Setup no longer runs any Python before you confirm, and the confirmation names the Python it will use.
## [0.1.0]
First public release.
- Read the latest reply, or pick an earlier one, with an offline Kokoro voice and word-by-word highlighting. Playback and previews run behind a network-deny sandbox.
- One slash command, `/out-loud`: it opens setup on first use and reads the latest reply once voices are installed. Other actions are arguments.
- Setup installs English, Spanish, French, Hindi, Italian, or Brazilian Portuguese voices from hash-verified downloads, and offers a private Python 3.12 when none is available. Slow downloads finish and stalled ones resume.
- `/out-loud setup repair` rebuilds the Python environment. Setup removes the environment and voice files it replaces.
- Pause to move by word, fix a pronunciation, or ask about a highlighted word or phrase.
- A failed playback or preview saves the speech worker’s output to `last-error.log`.
