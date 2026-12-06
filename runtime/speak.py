"""Stream local audio; stdin carries the reply then controls, stdout carries captions (JSONL)."""

import asyncio
from bisect import bisect_right
from contextlib import closing
from dataclasses import dataclass
import json
from pathlib import Path
import re
import sqlite3
import sys
import unicodedata

# Python -I excludes the script directory; only add this installed runtime.
sys.path.append(str(Path(__file__).resolve().parent))
from tts_engines import open_engine, preview_words, voice_catalog
BOUNDARY = frozenset("\"'“”‘’()[]{}<>.,!?:;…–—")
POSSESSIVE = re.compile(r"['’]s$", re.IGNORECASE)
MAX_PHRASE_WORDS = 16
MAX_SPELLING_CHARS = 200


def open_dictionary(path):
    db = sqlite3.connect(path, timeout=2)
    try:
        db.execute("CREATE TABLE IF NOT EXISTS pronunciations (key TEXT PRIMARY KEY, original TEXT NOT NULL, spoken TEXT NOT NULL)")
        return db
    except BaseException:
        db.close()
        raise


def read_lexicon(db):
    return {tuple(key.split()): spoken for key, spoken in db.execute("SELECT key, spoken FROM pronunciations")}


def clean_spoken(spoken):
    if not isinstance(spoken, str) or not (spoken := " ".join(spoken.split())) or len(spoken) > MAX_SPELLING_CHARS:
        raise ValueError("Enter a spoken spelling of 1–200 characters.")
    return spoken


def manage_pronunciations(path):
    request = json.loads(sys.stdin.read())
    operation = request.get("operation")
    try:
        with closing(open_dictionary(path)) as db:
            if operation in ("edit", "delete"):
                key = request.get("key")
                if not isinstance(key, str) or not isinstance(previous := request.get("previous"), str):
                    raise ValueError("Choose an entry to change.")
                with db:
                    if operation == "edit":
                        result = db.execute("UPDATE pronunciations SET spoken=? WHERE key=? AND spoken=?", (clean_spoken(request.get("spoken")), key, previous))
                    else:
                        result = db.execute("DELETE FROM pronunciations WHERE key=? AND spoken=?", (key, previous))
                    if not result.rowcount:
                        raise ValueError("That entry changed in another pane. Reopen the dictionary to refresh.")
            elif operation != "list":
                raise ValueError("Unknown dictionary operation.")
            caption({"entries": [
                {"key": key, "original": original, "spoken": spoken}
                for key, original, spoken in db.execute("SELECT key, original, spoken FROM pronunciations ORDER BY key")
            ]})
    except ValueError as error:
        caption({"error": str(error)})
    except sqlite3.Error:
        caption({"error": "Could not access the local pronunciation database."})


@dataclass(frozen=True)
class Unit:
    start: int
    end: int  # Exclusive source-word offset.
    spoken: str


@dataclass(frozen=True)
class Segment:
    start: int
    end: int
    units: tuple[Unit, ...]


@dataclass(frozen=True)
class WordParts:
    prefix: str
    stem: str
    possessive: str
    suffix: str

    @property
    def key(self):
        return unicodedata.normalize("NFC", self.stem).casefold()


def word_parts(word):
    def edge(char):
        # Don’t remove code symbols such as +, #, or the ASCII hyphen in --flags.
        return char in BOUNDARY or unicodedata.category(char) in {"Ps", "Pe", "Pi", "Pf"}

    start, end = 0, len(word)
    while start < end and edge(word[start]):
        start += 1
    while end > start and edge(word[end - 1]):
        end -= 1
    stem_end = end
    if end - start > 2 and POSSESSIVE.search(word, end - 2, end):
        stem_end -= 2
    return WordParts(word[:start], word[start:stem_end], word[stem_end:end], word[end:])


def pronunciation_units(words, lexicon):
    if not lexicon:
        yield from (Unit(i, i + 1, word) for i, word in enumerate(words))
        return
    parts = [word_parts(word) for word in words]
    keys = [part.key for part in parts]
    longest = max(map(len, lexicon))
    i = 0
    while i < len(words):
        for end in range(min(len(words), i + longest), i, -1):
            replacement = lexicon.get(tuple(keys[i:end]))
            # Keep the possessive audible; don't apply a phrase rule if it would drop one inside the phrase.
            if replacement is not None and not any(part.possessive for part in parts[i:end - 1]):
                first, last = parts[i], parts[end - 1]
                yield Unit(i, end, first.prefix + replacement + last.possessive + last.suffix)
                i = end
                break
        else:
            yield Unit(i, i + 1, words[i])
            i += 1


def plan_segments(words, boundaries, lexicon):
    units = list(pronunciation_units(words, lexicon))
    first = next_unit = 0
    for boundary in boundaries:
        while next_unit < len(units) and units[next_unit].start < boundary:
            next_unit += 1
        if first < next_unit:
            # A phrase can cross the original chunk boundary. Keep it together.
            yield Segment(units[first].start, units[next_unit - 1].end, tuple(units[first:next_unit]))
            first = next_unit


def save_pronunciation(db, words, start, end, spoken):
    if type(start) is not int or type(end) is not int or not 0 <= start < end <= len(words):
        raise ValueError("Select a word or phrase first.")
    parts = [word_parts(word) for word in words[start:end]]
    key = tuple(part.key for part in parts)
    if len(key) > MAX_PHRASE_WORDS or not all(key) or any(part.possessive for part in parts[:-1]):
        raise ValueError("Select up to 16 words; omit standalone punctuation and put any possessive at the end.")
    spoken = clean_spoken(spoken)
    # The rule is saved under the base word and playback re-adds the ending, so drop a typed one.
    if parts[-1].possessive and len(spoken) > 2 and POSSESSIVE.search(spoken):
        spoken = spoken[:-2].rstrip()
    with db:
        db.execute(
            "INSERT INTO pronunciations (key, original, spoken) VALUES (?, ?, ?) "
            "ON CONFLICT(key) DO UPDATE SET original=excluded.original, spoken=excluded.spoken",
            (" ".join(key), " ".join(part.stem for part in parts), spoken),
        )
    return key, spoken


def chunks(words):
    # Start speaking without waiting to synthesize the full reply. Prefer to
    # cut at a sentence boundary so the voice keeps some surrounding context.
    while len(words) > 35:
        end = next((i for i in range(35, 10, -1) if words[i - 1].rstrip('\"”’)]').endswith((".", "?", "!"))), 35)
        yield words[:end]
        words = words[end:]
    if words:
        yield words


def synthesize(engine, units, speed):
    result = engine.synthesize([unit.spoken for unit in units], speed)
    if result is None:
        return None
    samples, rate, timings = result
    return samples, rate, [(units[i].start, units[i].end, at) for i, at in timings]


def caption(event):
    print(json.dumps(event), flush=True)


async def play(samples, rate, starts, cursor, segment_start, on_start=None):
    import sounddevice as sd

    cues = [(start, end, at) for start, end, at in starts if end > cursor]
    seeking = cursor > segment_start
    if not len(samples) or (seeking and not cues):
        return
    begin = min(len(samples) - 1, int(cues[0][2] * rate)) if seeking else 0
    offset = begin
    loop = asyncio.get_running_loop()
    started, finished = loop.create_future(), loop.create_future()

    def resolve(future, value):
        if not future.done():
            future.set_result(value)

    def fill(out, frames, clock, _status):
        nonlocal offset
        if offset == begin:
            loop.call_soon_threadsafe(resolve, started, clock.outputBufferDacTime)
        n = min(frames, len(samples) - offset)
        out[:n, 0] = samples[offset : offset + n]
        out[n:].fill(0)
        offset += n
        if offset == len(samples):
            raise sd.CallbackStop  # The last buffer still plays out.

    def drained():
        loop.call_soon_threadsafe(resolve, finished, None)

    with sd.OutputStream(samplerate=rate, channels=1, dtype="float32", callback=fill, finished_callback=drained) as stream:
        try:
            origin = await asyncio.wait_for(started, timeout=5) - begin / rate
            if on_start is not None:
                on_start()
            for start, end, at in cues:
                await asyncio.sleep(max(0, origin + at - stream.time))
                caption({"word": start, "end": end})
            await finished
        finally:
            if stream.active:
                stream.abort()  # Discard buffered audio on pause, rather than draining it.


async def speak(text, speed, controls, db, profile, practice=False):
    words, boundaries = [], []
    for paragraph in re.split(r"\n\s*\n", text):
        for chunk in chunks(paragraph.split()):
            words.extend(chunk)
            boundaries.append(len(words))
    if not words:
        return
    caption({"document": words})
    lock = asyncio.Lock()
    cache = {}
    engine = None
    engine_profile = None

    async def prepare(units, voice, rate):
        nonlocal engine, engine_profile
        async with lock:
            if engine_profile != voice:
                engine = await asyncio.to_thread(open_engine, voice)
                engine_profile = voice
            return await asyncio.to_thread(synthesize, engine, units, rate)

    async def play_from_cursor(cursor, voice, rate):
        def audio_for(segment):
            key = (segment, voice, rate)
            if key not in cache:
                # Keep nearby audio for pause/seek, not every clip in a long reply.
                for old_key, task in list(cache.items()):
                    if len(cache) < 4:
                        break
                    if task.done():
                        if not task.cancelled():
                            task.exception()
                        del cache[old_key]
                cache[key] = asyncio.create_task(prepare(segment.units, voice, rate))
            return cache[key]

        segments = list(plan_segments(words, boundaries, read_lexicon(db)))
        index = bisect_right([segment.end for segment in segments], cursor)
        while index < len(segments):
            segment = segments[index]
            caption({"offset": segment.start, "limit": segment.end, "word": cursor})
            # Pausing cancels playback, not synthesis already underway.
            audio = await asyncio.shield(audio_for(segment))
            if index + 1 < len(segments):
                audio_for(segments[index + 1])
            if audio is not None:
                await play(*audio, cursor, segment.start)
            index += 1
            cursor = segment.end

    async def cancel(task):
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)

    playback = asyncio.create_task(play_from_cursor(0, profile, speed))
    command = asyncio.create_task(controls.readline())
    try:
        while True:
            pending = {command} if playback is None else {command, playback}
            done, _ = await asyncio.wait(pending, return_when=asyncio.FIRST_COMPLETED)
            if playback in done:
                playback.result()
                if not practice:
                    return
                playback = None
                caption({"practiceComplete": True})
            if command not in done:
                continue
            line = command.result()
            if not line:
                return
            command = asyncio.create_task(controls.readline())
            action = json.loads(line)
            if action == "pause" and playback is not None:
                await cancel(playback)
                playback = None
            elif isinstance(action, dict):
                cursor = action.get("resume" if playback is None else "restart")
                if type(cursor) is int and 0 <= cursor < len(words):
                    next_voice = action.get("voice", profile)
                    next_speed = action.get("speed", speed)
                    if not isinstance(next_voice, str) or type(next_speed) not in (int, float) or not 0.5 <= next_speed <= 2:
                        raise ValueError("Invalid local playback settings")
                    if playback is not None:
                        await cancel(playback)
                    profile, speed = next_voice, next_speed
                    playback = asyncio.create_task(play_from_cursor(cursor, profile, speed))
                elif playback is None and isinstance(entry := action.get("pronunciation"), dict):
                    try:
                        save_pronunciation(db, words, entry.get("start"), entry.get("end"), entry.get("spoken"))
                        caption({"saved": entry["start"]})
                    except ValueError as error:
                        caption({"saveError": str(error)})
                    except sqlite3.Error:
                        caption({"saveError": "Could not write to the local pronunciation database."})
    finally:
        if playback is not None:
            await cancel(playback)
        await cancel(command)
        for task in cache.values():
            task.cancel()
        await asyncio.gather(*cache.values(), return_exceptions=True)


async def main():
    loop = asyncio.get_running_loop()
    controls = asyncio.StreamReader(limit=16 * 1024 * 1024)
    pipe, _ = await loop.connect_read_pipe(lambda: asyncio.StreamReaderProtocol(controls), sys.stdin.buffer)
    try:
        reply = await controls.readline()
        if reply:
            with closing(open_dictionary(sys.argv[2])) as db:
                profile = sys.argv[3] if len(sys.argv) > 3 else "kokoro:af_heart"
                await speak(json.loads(reply), float(sys.argv[1]), controls, db, profile, practice=sys.argv[4:] == ["--practice"])
    finally:
        pipe.close()


async def preview(profile, speed):
    # Fixed sample only; previews never read a reply or touch its dictionary.
    if not 0.5 <= speed <= 2:
        raise ValueError("Invalid preview speed")
    result = open_engine(profile).synthesize(preview_words(profile), speed)
    if result is None or not result[2]:
        raise RuntimeError("Voice preview did not produce word timings")
    samples, rate, _ = result
    await play(samples, rate, [], 0, 0, on_start=lambda: caption({"preview": "playing"}))


if __name__ == "__main__":
    if sys.argv[1:] == ["--voices"]:
        caption(voice_catalog())
    elif len(sys.argv) == 4 and sys.argv[1] == "--preview":
        asyncio.run(preview(sys.argv[2], float(sys.argv[3])))
    elif len(sys.argv) == 3 and sys.argv[1] == "--pronunciations":
        manage_pronunciations(sys.argv[2])
    else:
        asyncio.run(main())
