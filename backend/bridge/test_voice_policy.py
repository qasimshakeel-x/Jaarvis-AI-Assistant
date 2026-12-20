import os
import tempfile
import unittest
from pathlib import Path

_TEMP_DIR = tempfile.TemporaryDirectory()
_PREVIOUS_DB_PATH = os.environ.get("JARVIS_DB_PATH")
os.environ["JARVIS_DB_PATH"] = str(Path(_TEMP_DIR.name) / "voice.sqlite3")

from bridge import python_server as server  # noqa: E402


class VoicePolicyTests(unittest.TestCase):
    def test_language_is_only_english_or_roman_urdu(self) -> None:
        for text in (
            "hello jarvis",
            "jarvis kholo chrome",
            "aap kaise ho",
            "جارویس",
        ):
            self.assertIn(server.local_language(text), {"en", "ru"})
        self.assertEqual(server.local_language("hello jarvis"), "en")
        self.assertEqual(server.local_language("jarvis kholo chrome"), "ru")

    def test_roman_urdu_instruction_never_forces_urdu_script(self) -> None:
        instruction = server.response_language_instruction("ru")
        self.assertIn("Roman Urdu", instruction)
        self.assertNotIn("proper Urdu script", instruction)
        self.assertEqual(server.response_language_instruction("en"), "")

    def test_prompt_forbids_urdu_script(self) -> None:
        self.assertIn("Roman Urdu", server.SYSTEM_PROMPT)
        self.assertIn("Never reply in Urdu script", server.SYSTEM_PROMPT)

    def test_tts_never_selects_the_urdu_voice(self) -> None:
        expected = os.environ.get("JARVIS_EN_VOICE", "en-GB-RyanNeural")
        self.assertEqual(server._voice_for("کچھ بھی"), expected)
        self.assertEqual(server._voice_for("kuch bhi"), expected)

    def test_stt_prompt_biases_roman_urdu_commands(self) -> None:
        self.assertIn("Jarvis", server.STT_PROMPT)
        self.assertIn("kholo", server.STT_PROMPT)
        self.assertIn("bajao", server.STT_PROMPT)
