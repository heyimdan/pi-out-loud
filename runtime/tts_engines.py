"""Local Kokoro synthesis with word cues derived from timed phonemes."""
from difflib import SequenceMatcher
import json
import os
from pathlib import Path

import numpy as np

KOKORO_MODEL = os.environ["PI_OUT_LOUD_MODEL"]
KOKORO_VOICES = os.environ["PI_OUT_LOUD_VOICES"]
# Voice-name prefix -> (display name, eSpeak language), from the list setup offers.
KOKORO_LANGUAGES = {
    prefix: tuple(names)
    for row in json.loads((Path(__file__).resolve().parent / "languages.json").read_text())
    for prefix, names in row["voices"].items()
}
PREVIEW_TEXT = {
    "e": "Esta es una muestra de mi voz. Las palabras se resaltan mientras hablo.",
    "f": "Voici un aperçu de ma voix. Les mots sont surlignés pendant la lecture.",
    "h": "यह मेरी आवाज़ का नमूना है। बोलते समय शब्द दिखाई देते हैं।",
    "i": "Ecco una mia anteprima. Le parole vengono evidenziate mentre parlo.",
    "p": "Esta é uma amostra da minha voz. As palavras são destacadas enquanto falo.",
}
ENGLISH_PREVIEW = "The raccoon has approved your pull request. It left one comment: more snacks, fewer meetings."


def preview_words(profile):
    _, _, voice = profile.partition(":")
    return PREVIEW_TEXT.get(voice[:1], ENGLISH_PREVIEW).split()


def voice_catalog():
    with np.load(KOKORO_VOICES, allow_pickle=False) as bundle:
        return [
            {"id": f"kokoro:{voice}", "label": f"{voice[3:].title()} ({KOKORO_LANGUAGES[voice[0]][0]})"}
            for voice in sorted(bundle.files) if voice[0] in KOKORO_LANGUAGES
        ]


def word_starts(phonemize, words, timings):
    reference, spans = [], []
    for word in words:
        start = len(reference)
        reference.extend(p for p in phonemize(word) if not p.isspace())
        spans.append((start, len(reference)))
    spoken = [t for t in timings if not t.phoneme.isspace()]
    actual = [t.phoneme for t in spoken]
    aligned = {}
    matcher = SequenceMatcher(None, reference, actual, autojunk=False)
    for op, left, right, start, end in matcher.get_opcodes():
        if op == "equal":
            aligned.update(zip(range(left, right), range(start, end)))
        elif op == "replace":
            for i in range(left, right):
                aligned[i] = start + (i - left) * (end - start) // (right - left)
    for index, (left, right) in enumerate(spans):
        first = next((aligned[i] for i in range(left, right) if i in aligned), None)
        if first is not None:
            yield index, spoken[first].start


class KokoroEngine:
    def __init__(self, voice):
        from kokoro_onnx import Kokoro

        self.model = Kokoro(KOKORO_MODEL, KOKORO_VOICES)
        if not self.model.has_timings:
            raise RuntimeError("Installed Kokoro model does not support word highlighting")
        self.set_voice(voice)

    def set_voice(self, voice):
        with np.load(KOKORO_VOICES, allow_pickle=False) as bundle:
            if voice not in bundle.files or voice[0] not in KOKORO_LANGUAGES:
                raise ValueError("Unsupported Kokoro voice")
        self.voice = voice
        self.lang = KOKORO_LANGUAGES[voice[0]][1]

    def synthesize(self, words, speed):
        def phonemize(text):
            return self.model.tokenizer.phonemize(text, self.lang)

        text = " ".join(words)
        if not phonemize(text):
            return None
        audio, rate, timings = self.model.create_timed(text, voice=self.voice, lang=self.lang, speed=speed)
        return audio, rate, list(word_starts(phonemize, words, timings))


def open_engine(profile):
    engine, _, voice = profile.partition(":")
    if engine != "kokoro":
        raise ValueError("Unknown local speech engine")
    return KokoroEngine(voice)
