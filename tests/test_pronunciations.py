from contextlib import closing, redirect_stdout
import importlib.util
import io
import json
from pathlib import Path
import sys
import tempfile
from types import ModuleType
import unittest
from unittest.mock import patch

SOURCE = Path(__file__).resolve().parents[1] / "runtime" / "speak.py"
SPEC = importlib.util.spec_from_file_location("reader_speak", SOURCE)
speak = importlib.util.module_from_spec(SPEC)
# The dictionary runs without a speech model; keep this test independent of voice setup.
engine = ModuleType("tts_engines")
engine.open_engine = engine.preview_words = engine.voice_catalog = None
with patch.dict(sys.modules, {SPEC.name: speak, engine.__name__: engine}):
    SPEC.loader.exec_module(speak)


class PronunciationTests(unittest.TestCase):
    def test_save_base_word_and_match_punctuation_and_possessives(self):
        with closing(speak.open_dictionary(":memory:")) as db:
            speak.save_pronunciation(db, ["“Kubectl’s,”"], 0, 1, "cube control")
            self.assertEqual(db.execute("SELECT key, original FROM pronunciations").fetchone(), ("kubectl", "Kubectl"))
            lexicon = speak.read_lexicon(db)
        words = ["kubectl", "—KUBECTL,", "kubectl—", "kubectl's", "«kubectl’s!»", "kubectl-ish"]
        actual = [unit.spoken for unit in speak.pronunciation_units(words, lexicon)]
        self.assertEqual(actual, ["cube control", "—cube control,", "cube control—", "cube control's", "«cube control’s!»", "kubectl-ish"])

    def test_phrase_preserves_trailing_possessive_and_source_span(self):
        with closing(speak.open_dictionary(":memory:")) as db:
            speak.save_pronunciation(db, ["‘Kube", "CTL’—"], 0, 2, "cube control")
            self.assertEqual(db.execute("SELECT key, original FROM pronunciations").fetchone(), ("kube ctl", "Kube CTL"))
            lexicon = speak.read_lexicon(db)
        units = list(speak.pronunciation_units(["“Kube", "CTL’s.”"], lexicon))
        self.assertEqual([(unit.start, unit.end, unit.spoken) for unit in units], [(0, 2, "“cube control’s.”")])
        # A phrase substitution must not silently drop an interior possessive.
        self.assertEqual([u.spoken for u in speak.pronunciation_units(["Kube’s", "CTL"], lexicon)], ["Kube’s", "CTL"])

    def test_resaving_replaces_the_rule_and_drops_a_typed_possessive(self):
        with closing(speak.open_dictionary(":memory:")) as db:
            speak.save_pronunciation(db, ["kubectl"], 0, 1, "cube cuddle")
            # The prompt shows the whole word, so people type the ending too. Playback adds it back.
            speak.save_pronunciation(db, ["Kubectl’s"], 0, 1, "cube control’s")
            self.assertEqual(speak.read_lexicon(db), {("kubectl",): "cube control"})

    def test_longest_phrase_wins_and_stays_whole_across_a_chunk_boundary(self):
        lexicon = {("kube",): "cube", ("kube", "ctl"): "cube control"}
        words = ["word"] * 34 + ["kube", "ctl", "end."]
        boundaries = []
        for chunk in speak.chunks(words):
            boundaries.append(len(chunk) + (boundaries[-1] if boundaries else 0))
        self.assertEqual(boundaries, [35, 37])  # The synthesis chunk ends between "kube" and "ctl".
        segments = list(speak.plan_segments(words, boundaries, lexicon))
        self.assertEqual([(segment.start, segment.end) for segment in segments], [(0, 36), (36, 37)])
        self.assertEqual(segments[0].units[-1], speak.Unit(34, 36, "cube control"))

    def test_dictionary_edit_and_delete_reject_a_row_changed_elsewhere(self):
        def request(**fields):
            output = io.StringIO()
            with patch.object(sys, "stdin", io.StringIO(json.dumps(fields))), redirect_stdout(output):
                speak.manage_pronunciations(path)
            return json.loads(output.getvalue())

        with tempfile.TemporaryDirectory() as temp:
            path = str(Path(temp) / "pronunciations.sqlite3")
            with closing(speak.open_dictionary(path)) as db:
                speak.save_pronunciation(db, ["kubectl"], 0, 1, "cube control")
            for operation in ("edit", "delete"):
                stale = request(operation=operation, key="kubectl", previous="another pane's value", spoken="lost update")
                self.assertIn("changed in another pane", stale["error"])
            edited = request(operation="edit", key="kubectl", previous="cube control", spoken="kube cuddle")
            self.assertEqual([row["spoken"] for row in edited["entries"]], ["kube cuddle"])
            self.assertEqual(request(operation="delete", key="kubectl", previous="kube cuddle"), {"entries": []})

    def test_keeps_meaningful_code_symbols_and_rejects_standalone_dash(self):
        with closing(speak.open_dictionary(":memory:")) as db:
            speak.save_pronunciation(db, ["C++"], 0, 1, "see plus plus")
            lexicon = speak.read_lexicon(db)
            with self.assertRaisesRegex(ValueError, "standalone punctuation"):
                speak.save_pronunciation(db, ["—"], 0, 1, "dash")
        self.assertEqual([u.spoken for u in speak.pronunciation_units(["C", "C++", "--C++"], lexicon)], ["C", "see plus plus", "--C++"])
