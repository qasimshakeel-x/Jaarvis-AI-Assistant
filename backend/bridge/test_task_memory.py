import tempfile
import unittest
from pathlib import Path

from bridge.task_memory import (
    MemoryStore,
    TaskStore,
    add_intent_is_explicit,
    completion_is_explicit,
)


class TaskStoreTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp_dir = tempfile.TemporaryDirectory()
        self.database = Path(self.temp_dir.name) / "jarvis.sqlite3"
        self.store = TaskStore(self.database)

    def tearDown(self) -> None:
        self.temp_dir.cleanup()

    def test_tasks_persist_and_complete_removes_them_permanently(self) -> None:
        created = self.store.add(
            "  Submit project report ",
            notes="Include final charts",
            due_at="2026-12-01",
            priority="high",
        )

        reopened = TaskStore(self.database)
        self.assertEqual(reopened.list(), [created])
        self.assertEqual(reopened.complete(created["id"]), {
            "id": created["id"],
            "title": "Submit project report",
        })
        self.assertEqual(reopened.list(), [])

    def test_search_treats_wildcards_as_literal_text(self) -> None:
        self.store.add("Review 100% complete report")
        self.store.add("Review another report")

        matches = self.store.list("100%")

        self.assertEqual([task["title"] for task in matches], ["Review 100% complete report"])

    def test_invalid_task_values_are_rejected(self) -> None:
        with self.assertRaisesRegex(ValueError, "title is required"):
            self.store.add("   ")
        with self.assertRaisesRegex(ValueError, "ISO date"):
            self.store.add("Prepare notes", due_at="next week")

    def test_completion_requires_an_affirmative_statement(self) -> None:
        self.assertTrue(completion_is_explicit("Done, I submitted the report."))
        self.assertTrue(completion_is_explicit("Kaam ho gaya."))
        self.assertFalse(completion_is_explicit("Is the task done?"))
        self.assertFalse(completion_is_explicit("The task is not done."))
        self.assertFalse(completion_is_explicit("I will finish it tomorrow."))

    def test_tasks_are_saved_only_on_an_explicit_remember_request(self) -> None:
        self.assertTrue(add_intent_is_explicit("Remember to submit the report."))
        self.assertTrue(add_intent_is_explicit("Add this to my task list."))
        self.assertTrue(add_intent_is_explicit("Yeh kaam yaad rakhna."))
        self.assertFalse(add_intent_is_explicit("I remember our conversation."))


class MemoryStoreTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp_dir = tempfile.TemporaryDirectory()
        self.database = Path(self.temp_dir.name) / "jarvis.sqlite3"
        self.store = MemoryStore(self.database)

    def tearDown(self) -> None:
        self.temp_dir.cleanup()

    def test_memories_persist_search_and_delete(self) -> None:
        memory = self.store.remember("  My favourite colour is blue.  ", "preference")

        reopened = MemoryStore(self.database)
        self.assertEqual(reopened.list(), [memory])
        self.assertEqual([item["id"] for item in reopened.list("blue")], [memory["id"]])
        self.assertEqual(reopened.get(memory["id"]), memory)
        self.assertEqual(reopened.forget(memory["id"])["content"], memory["content"])
        self.assertEqual(reopened.list(), [])

    def test_duplicate_memories_are_not_stored_twice(self) -> None:
        first = self.store.remember("The user lives in Lahore.", "profile")
        second = self.store.remember("  The user lives in Lahore.  ", "profile")

        self.assertEqual(first["id"], second["id"])
        self.assertEqual(len(self.store.list()), 1)

    def test_memory_values_are_validated(self) -> None:
        with self.assertRaisesRegex(ValueError, "content is required"):
            self.store.remember("   ")
        with self.assertRaisesRegex(ValueError, "kind must be"):
            self.store.remember("Something", "wrong")

    def test_conversation_history_returns_in_order_and_is_capped(self) -> None:
        self.store.MAX_CONVERSATION_ROWS = 3
        self.store.add_message("user", "one")
        self.store.add_message("assistant", "two")
        self.store.add_message("user", "three")
        self.store.add_message("assistant", "four")

        self.assertEqual(
            self.store.recent_messages(10),
            [
                {"role": "assistant", "content": "two"},
                {"role": "user", "content": "three"},
                {"role": "assistant", "content": "four"},
            ],
        )


if __name__ == "__main__":
    unittest.main()
