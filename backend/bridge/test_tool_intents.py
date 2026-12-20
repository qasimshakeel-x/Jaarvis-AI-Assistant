import os
import re
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock, patch


_TEMP_DIR = tempfile.TemporaryDirectory()
os.environ["JARVIS_DB_PATH"] = str(Path(_TEMP_DIR.name) / "assistant.sqlite3")

import bridge.python_server as server
from bridge.python_server import (
    browser_intent,
    local_language,
    local_turn,
    run_turn,
    select_browser_page,
    Turn,
)


class LanguageIntentTests(unittest.TestCase):
    def test_detects_common_roman_urdu_command_forms(self) -> None:
        for phrase in (
            "tab open karo",
            "isi tab ma youtube likho search bar mein",
            "youtube tab band krdo",
            "youtube mein gaane search karo",
            "salam Jarvis",
            "YouTube pe gaana bajao",
        ):
            with self.subTest(phrase=phrase):
                self.assertEqual(local_language(phrase), "ru")

    def test_only_two_latin_script_modes_exist(self) -> None:
        self.assertEqual(local_language("Open a new tab and search YouTube"), "en")
        self.assertEqual(local_language("اردو میں یوٹیوب کھولو"), "ru")


class LocalLanguageTests(unittest.IsolatedAsyncioTestCase):
    async def test_local_brain_answers_roman_urdu_without_language_lookup_error(self) -> None:
        async def collect(_text: str) -> None:
            return None

        answer, tools = await local_turn("kya haal hai", collect)

        self.assertIn("Main poori tarah", answer)
        self.assertFalse(re.search(r"[\u0600-\u06ff]", answer))
        self.assertEqual(tools, [])


class BrowserIntentTests(unittest.TestCase):
    def test_search_bar_requests_stay_in_the_current_tab(self) -> None:
        cases = (
            ("type YouTube in the search bar in this tab", "YouTube"),
            ("isi tab ma youtube likho search bar mein", "youtube"),
            ("search bar mein YouTube likho", "YouTube"),
        )
        for phrase, query in cases:
            with self.subTest(phrase=phrase):
                self.assertEqual(
                    browser_intent(phrase),
                    [{"action": "search", "text": query, "submit": "false"}],
                )

    def test_explicit_search_requests_still_submit(self) -> None:
        cases = (
            ("search YouTube in this tab", "YouTube"),
            ("youtube search karo", "youtube"),
        )
        for phrase, query in cases:
            with self.subTest(phrase=phrase):
                self.assertEqual(
                    browser_intent(phrase),
                    [{"action": "search", "text": query}],
                )

    def test_only_explicit_new_tab_requests_create_tabs(self) -> None:
        self.assertEqual(
            browser_intent("open a new tab"),
            [{"action": "new_tab", "url": "about:blank"}],
        )
        self.assertIsNone(browser_intent("open YouTube in this tab"))
        self.assertEqual(
            browser_intent("open a new tab and type YouTube in the search bar"),
            [
                {"action": "new_tab", "url": "about:blank"},
                {"action": "search", "text": "YouTube", "submit": "false"},
            ],
        )

    def test_close_tab_requests_can_target_current_or_named_tab(self) -> None:
        self.assertEqual(
            browser_intent("close this tab"),
            [{"action": "close_tab"}],
        )
        self.assertEqual(
            browser_intent("youtube tab band karo"),
            [{"action": "close_tab", "match": "youtube"}],
        )
        self.assertIsNone(browser_intent("do not close this tab"))


class BrowserTargetTests(unittest.TestCase):
    def setUp(self) -> None:
        self.pages = [
            {"id": "jarvis", "title": "JARVIS", "url": "http://localhost:5173/"},
            {"id": "youtube", "title": "YouTube", "url": "https://www.youtube.com/"},
            {"id": "google", "title": "Google", "url": "https://www.google.com/"},
        ]

    def test_current_target_prefers_foreground_and_avoids_jarvis_ui(self) -> None:
        self.assertEqual(
            select_browser_page(
                self.pages,
                preferred_id="jarvis",
                foreground_title="Google - Google Chrome",
            )["id"],
            "google",
        )

    def test_unmatched_and_ambiguous_matches_never_fall_back_to_another_tab(self) -> None:
        with self.assertRaisesRegex(RuntimeError, "No Chrome tab matched"):
            select_browser_page(self.pages, match="missing")

        duplicates = [
            {"id": "one", "title": "New Tab", "url": "chrome://newtab/"},
            {"id": "two", "title": "New Tab", "url": "chrome://newtab/"},
        ]
        with self.assertRaisesRegex(RuntimeError, "Multiple Chrome tabs match"):
            select_browser_page(duplicates, match="New Tab")


class BrowserOperationTests(unittest.IsolatedAsyncioTestCase):
    async def test_search_without_a_search_field_navigates_the_existing_target(self) -> None:
        connection = MagicMock()
        connection.send = AsyncMock(
            side_effect=[
                {},
                {"result": {"value": "NO_SEARCH_FIELD"}},
                {},
            ]
        )
        connection.close = AsyncMock()
        with patch.object(server.CDPConnection, "open", return_value=connection) as open_target:
            result = await server.browser_tool({"action": "search", "text": "YouTube"})

        self.assertIn("current tab", result)
        open_target.assert_awaited_once_with("")
        calls = [
            call for call in connection.send.await_args_list
            if call.args[0] != "Page.bringToFront"
        ]
        self.assertEqual(calls[1].args[0], "Page.navigate")
        self.assertIn("www.google.com/search?q=YouTube", calls[1].args[1]["url"])
        connection.close.assert_awaited_once()

    async def test_type_only_search_does_not_submit_or_navigate(self) -> None:
        connection = MagicMock()
        connection.send = AsyncMock(
            return_value={"result": {"value": "TYPED"}}
        )
        connection.close = AsyncMock()
        with patch.object(server.CDPConnection, "open", return_value=connection):
            result = await server.browser_tool(
                {"action": "search", "text": "YouTube", "submit": "false"}
            )

        self.assertIn("Typed", result)
        self.assertEqual(
            [
                call.args[0]
                for call in connection.send.await_args_list
                if call.args[0] != "Page.bringToFront"
            ],
            ["Runtime.evaluate"],
        )
        connection.close.assert_awaited_once()

    async def test_type_only_without_a_field_reports_failure(self) -> None:
        connection = MagicMock()
        connection.send = AsyncMock(
            return_value={"result": {"value": "NO_SEARCH_FIELD"}}
        )
        connection.close = AsyncMock()
        with patch.object(server.CDPConnection, "open", return_value=connection):
            result = await server.browser_tool(
                {"action": "search", "text": "YouTube", "submit": "false"}
            )

        self.assertTrue(result.startswith("Browser error:"))
        self.assertEqual(
            [
                call.args[0]
                for call in connection.send.await_args_list
                if call.args[0] != "Page.bringToFront"
            ],
            ["Runtime.evaluate"],
        )
        connection.close.assert_awaited_once()

    async def test_type_refuses_when_the_active_element_is_not_editable(self) -> None:
        connection = MagicMock()
        connection.send = AsyncMock(
            return_value={"result": {"value": "NO_FIELD"}}
        )
        connection.close = AsyncMock()
        with patch.object(server.CDPConnection, "open", return_value=connection):
            result = await server.browser_tool({"action": "type", "text": "YouTube"})

        self.assertIn("No editable field", result)
        self.assertNotIn(
            "Input.insertText",
            [call.args[0] for call in connection.send.await_args_list],
        )

    async def test_close_without_match_uses_the_known_active_browser_tab(self) -> None:
        page = {
            "id": "youtube",
            "title": "YouTube",
            "url": "https://www.youtube.com/",
        }
        response = MagicMock()
        response.__aenter__ = AsyncMock(return_value=response)
        response.__aexit__ = AsyncMock(return_value=None)
        response.raise_for_status = MagicMock()
        session = MagicMock()
        session.__aenter__ = AsyncMock(return_value=session)
        session.__aexit__ = AsyncMock(return_value=None)
        session.get = MagicMock(return_value=response)
        with (
            patch.object(server, "_active_browser_target_id", "youtube"),
            patch.object(server, "cdp_tabs", new=AsyncMock(return_value=[page])),
            patch.object(server, "_foreground_chrome_title", return_value=""),
            patch.object(server, "ClientSession", return_value=session),
        ):
            result = await server.browser_tool({"action": "close_tab"})

        self.assertEqual(result, "Closed tab: YouTube")
        session.get.assert_called_once_with("http://127.0.0.1:9222/json/close/youtube")

    async def test_search_in_a_fresh_chrome_opens_a_new_tab(self) -> None:
        with (
            patch.object(
                server.CDPConnection,
                "open",
                side_effect=RuntimeError(
                    "No browser tab is available. The JARVIS interface tab is not a browser target."
                ),
            ),
            patch.object(
                server,
                "_create_browser_tab",
                new=AsyncMock(return_value={"url": "https://www.google.com/search?q=YouTube"}),
            ) as create,
        ):
            result = await server.browser_tool({"action": "search", "text": "YouTube"})

        self.assertIn("new tab", result)
        create.assert_awaited_once_with("https://www.google.com/search?q=YouTube")


class DirectBrowserCommandTests(unittest.IsolatedAsyncioTestCase):
    async def test_roman_urdu_search_executes_without_waiting_for_a_provider(self) -> None:
        class FakeWebSocket:
            closed = False

            def __init__(self) -> None:
                self.frames = []

            async def send_json(self, frame) -> None:
                self.frames.append(frame)

        websocket = FakeWebSocket()
        with (
            patch.object(
                server,
                "browser_tool",
                new=AsyncMock(return_value="Searched for YouTube in the current tab."),
            ) as browser,
            patch.object(server, "chat_turn", new=AsyncMock()) as chat,
        ):
            await run_turn(
                websocket,
                Turn(ask_id="test"),
                "isi tab ma youtube likho search bar mein",
            )

        browser.assert_awaited_once_with(
            {"action": "search", "text": "youtube", "submit": "false"}
        )
        chat.assert_not_awaited()
        self.assertIn("Mojooda tab", websocket.frames[0]["delta"])
        self.assertEqual(websocket.frames[-1]["type"], "done")

    async def test_failed_direct_browser_action_falls_back_to_the_brain(self) -> None:
        class FakeWebSocket:
            closed = False

            def __init__(self) -> None:
                self.frames = []

            async def send_json(self, frame) -> None:
                self.frames.append(frame)

        async def fake_chat(_client, _messages, on_delta):
            await on_delta("یہاں تازہ خبریں ہیں۔")
            return "یہاں تازہ خبریں ہیں۔", []

        websocket = FakeWebSocket()
        with (
            patch.object(
                server,
                "browser_tool",
                new=AsyncMock(
                    return_value="Browser error: No browser tab is available."
                ),
            ),
            patch.object(server, "chat_turn", side_effect=fake_chat) as chat,
            patch.object(server, "current_client", return_value={"local": True}),
        ):
            await run_turn(websocket, Turn(ask_id="test"), "youtube search karo")

        chat.assert_awaited_once()
        self.assertIn(
            "تازہ خبریں", "".join(f.get("delta", "") for f in websocket.frames)
        )
        self.assertEqual(websocket.frames[-1]["type"], "done")


if __name__ == "__main__":
    unittest.main()
