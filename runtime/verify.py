"""Write a selected-voice bundle and verify one timed sample per language group."""
import json
import os
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
import numpy as np
import sounddevice  # Ensure the local PortAudio library loads.

from tts_engines import KokoroEngine, preview_words


def main(upstream, prefixes, profiles_path):
    with np.load(upstream, allow_pickle=False) as bundle:
        selected = {key: bundle[key] for key in bundle.files if key[0] in prefixes}
    with Path(os.environ["PI_OUT_LOUD_VOICES"]).open("xb") as target:
        np.savez_compressed(target, **selected)
    print("Checking local synthesis and word timings…", flush=True)
    engine = None
    for prefix in prefixes:
        voice = next((key for key in sorted(selected) if key.startswith(prefix)), None)
        if not voice:
            raise ValueError(f"No voice available for language prefix {prefix}.")
        if engine is None:
            engine = KokoroEngine(voice)
        else:
            engine.set_voice(voice)
        result = engine.synthesize(preview_words(f"kokoro:{voice}"), 1.5)
        if result is None or not result[2]:
            raise RuntimeError(f"Kokoro returned no word timings for {voice}.")
    Path(profiles_path).write_text(json.dumps([f"kokoro:{voice}" for voice in sorted(selected)]))


if __name__ == "__main__":
    main(*sys.argv[1:])
