import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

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

    def test_common_whisper_misspellings_are_roman_urdu(self) -> None:
        for text in ("Colochrome", "Ganana Bajau", "kia", "batau"):
            with self.subTest(text=text):
                self.assertEqual(server.local_language(text), "ru")

    def test_english_kia_brand_is_not_mistaken_for_roman_urdu(self) -> None:
        for text in ("Kia car", "I drive a Kia", "Kia is reliable"):
            with self.subTest(text=text):
                self.assertEqual(server.local_language(text), "en")
        self.assertEqual(server.local_language("Kia ka model"), "ru")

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

    def test_stt_prompt_uses_measured_concise_roman_urdu_variant(self) -> None:
        self.assertEqual(
            server.STT_PROMPT,
            "Roman Urdu in Latin script: kholo Chrome, YouTube pe Karan Aujla ka "
            "gaana bajao, aap kaise ho, kya tum mujhe batao.",
        )


class SttRequestTests(unittest.IsolatedAsyncioTestCase):
    async def test_stt_request_leaves_language_to_provider_auto_detection(self) -> None:
        class FakeResponse:
            status = 200

            async def text(self) -> str:
                return '{"text":"Jarvis, kholo Chrome."}'

        class FakePost:
            async def __aenter__(self) -> FakeResponse:
                return FakeResponse()

            async def __aexit__(self, *_args: object) -> None:
                return None

        class FakeSession:
            body = b""

            def __init__(self, **_kwargs: object) -> None:
                pass

            async def __aenter__(self) -> "FakeSession":
                return self

            async def __aexit__(self, *_args: object) -> None:
                return None

            def post(self, _url: str, *, data: bytes, **_kwargs: object) -> FakePost:
                self.body = data
                return FakePost()

        fake_session = FakeSession()

        class FakeRequest:
            headers = {"Origin": "http://localhost:5173", "Content-Type": "audio/wav"}
            method = "POST"
            remote = "127.0.0.1"

            async def read(self) -> bytes:
                return b"x" * 1000

        request = FakeRequest()
        with (
            patch.object(server, "local_origin", return_value=True),
            patch.object(server, "_groq_client", return_value={"base": "http://provider", "key": "test"}),
            patch.object(server, "ClientSession", return_value=fake_session),
        ):
            response = await server.stt_handler(request)

        self.assertEqual(response.status, 200)
        self.assertIn(b'name="prompt"', fake_session.body)
        self.assertNotIn(b'name="language"', fake_session.body)

    async def test_stt_provider_rate_limit_is_returned_to_the_frontend(self) -> None:
        class FakeResponse:
            status = 429

            async def text(self) -> str:
                return '{"error":{"message":"daily request limit reached"}}'

        class FakePost:
            async def __aenter__(self) -> FakeResponse:
                return FakeResponse()

            async def __aexit__(self, *_args: object) -> None:
                return None

        class FakeSession:
            def __init__(self, **_kwargs: object) -> None:
                pass

            async def __aenter__(self) -> "FakeSession":
                return self

            async def __aexit__(self, *_args: object) -> None:
                return None

            def post(self, _url: str, *, data: bytes, **_kwargs: object) -> FakePost:
                return FakePost()

        class FakeRequest:
            headers = {"Origin": "http://localhost:5173", "Content-Type": "audio/wav"}
            method = "POST"
            remote = "127.0.0.1"

            async def read(self) -> bytes:
                return b"x" * 1000

        with (
            patch.object(server, "local_origin", return_value=True),
            patch.object(server, "_groq_client", return_value={"base": "http://provider", "key": "test"}),
            patch.object(server, "ClientSession", return_value=FakeSession()),
        ):
            response = await server.stt_handler(FakeRequest())

        self.assertEqual(response.status, 429)
