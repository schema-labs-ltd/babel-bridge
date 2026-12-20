"""Only the standard library is needed to exercise the Parameter Store logic."""

import contextlib
import io
import sys
import unittest
from unittest.mock import patch

from scripts import setup_apns as setup


class Store:
    def __init__(self, desired):
        self.values = {k: "unset" for k in desired}
        self.versions = {k: 1 for k in desired}
        self.writes = []
        self.after_write = lambda: None
        self.kind = "SecureString"

    def get_parameters(self, *, Names, WithDecryption):
        if not WithDecryption:
            raise AssertionError("A placeholder cannot be recognised without decryption")
        return {
            "Parameters": [
                {
                    "Name": k,
                    "Value": self.values[k],
                    "Version": self.versions[k],
                    "Type": self.kind,
                }
                for k in Names
                if k in self.values
            ]
        }

    def put_parameter(self, *, Name, Value, Type, Overwrite):
        if Type != "SecureString" or not Overwrite or Name not in self.values:
            raise AssertionError("Only update existing SecureStrings")
        self.writes.append(Name)
        self.values[Name] = Value
        self.versions[Name] += 1
        self.after_write()
        return {"Version": self.versions[Name]}


class SetupTests(unittest.TestCase):
    def setUp(self):
        self.desired = {k: "sample-" + k for k in ("key", "team", "bundle", "private")}
        self.store = Store(self.desired)

    def test_read_only_by_default(self):
        self.assertEqual(setup.initialise(self.store, self.desired, False), 4)
        self.assertEqual(self.store.writes, [])

    def test_only_fills_placeholders_and_can_repeat(self):
        self.store.values["key"] = self.desired["key"]
        self.assertEqual(setup.initialise(self.store, self.desired, True), 3)
        self.assertEqual(self.store.values, self.desired)
        self.assertEqual(setup.initialise(self.store, self.desired, True), 0)
        self.assertEqual(self.store.writes, ["team", "bundle", "private"])

    def test_conflict_prevents_any_write(self):
        self.store.values["private"] = "already-set"
        with self.assertRaisesRegex(setup.SetupError, "different"):
            setup.initialise(self.store, self.desired, True)
        self.assertEqual(self.store.writes, [])

    def test_missing_or_plain_parameter_prevents_writes(self):
        self.store.kind = "String"
        with self.assertRaisesRegex(setup.SetupError, "SecureString"):
            setup.initialise(self.store, self.desired, True)
        self.store.kind = "SecureString"
        del self.store.values["bundle"]
        with self.assertRaisesRegex(setup.SetupError, "SecureString"):
            setup.initialise(self.store, self.desired, True)
        self.assertEqual(self.store.writes, [])

    def test_timeout_after_commit_restores_only_new_writes(self):
        def fail():
            if len(self.store.writes) == 2:
                raise TimeoutError("private detail")

        self.store.values["key"] = self.desired["key"]
        before = self.store.values.copy()
        self.store.after_write = fail
        with self.assertRaisesRegex(setup.SetupError, "Verified the previous"):
            setup.initialise(self.store, self.desired, True)
        self.assertEqual(self.store.values, before)
        self.assertNotIn("key", self.store.writes)

    def test_intervening_change_stops_remaining_writes(self):
        def edit():
            self.store.values["team"] = "edited by operator"
            self.store.versions["team"] += 1

        self.store.after_write = edit
        with self.assertRaisesRegex(setup.SetupError, "incomplete"):
            setup.initialise(self.store, self.desired, True)
        self.assertEqual(self.store.values["team"], "edited by operator")
        self.assertEqual(self.store.values["key"], "unset")
        self.assertEqual(self.store.writes, ["key", "key"])

    def test_rollback_leaves_superseded_version_alone(self):
        def interrupt():
            if len(self.store.writes) == 2:
                self.store.versions["key"] += 1
                raise KeyboardInterrupt()

        self.store.after_write = interrupt
        with self.assertRaisesRegex(setup.SetupError, "incomplete"):
            setup.initialise(self.store, self.desired, True)
        self.assertEqual(self.store.values["key"], self.desired["key"])
        self.assertEqual(self.store.values["team"], "unset")

    def test_version_jump_stops_writing_even_if_value_matches(self):
        def concurrent_edit():
            self.store.versions["key"] += 1

        self.store.after_write = concurrent_edit
        with self.assertRaisesRegex(setup.SetupError, "incomplete"):
            setup.initialise(self.store, self.desired, True)
        self.assertEqual(self.store.writes, ["key"])

    def test_uncertain_write_that_never_appears_is_not_verified(self):
        with (
            patch.object(self.store, "put_parameter", side_effect=TimeoutError),
            patch.object(setup.time, "sleep"),
            self.assertRaisesRegex(setup.SetupError, "incomplete"),
        ):
            setup.initialise(self.store, self.desired, True)

    def test_delayed_commit_after_timeout_is_recovered(self):
        real_put = self.store.put_parameter

        def commit_later(*, Name, Value, **kwargs):
            if Value == "unset":
                return real_put(Name=Name, Value=Value, **kwargs)
            raise TimeoutError()

        def complete(delay):
            if delay == 1:
                real_put(
                    Name="key", Value=self.desired["key"], Type="SecureString", Overwrite=True
                )

        with (
            patch.object(self.store, "put_parameter", side_effect=commit_later),
            patch.object(setup.time, "sleep", side_effect=complete),
            self.assertRaisesRegex(setup.SetupError, "Verified the previous"),
        ):
            setup.initialise(self.store, self.desired, True)
        self.assertEqual(self.store.values["key"], "unset")
        self.assertEqual(self.store.versions["key"], 3)

    def test_cli_does_not_echo_exceptions(self):
        output = io.StringIO()
        with (
            patch.object(sys, "argv", ["setup_apns.py"]),
            patch.object(setup, "run", side_effect=RuntimeError("private detail")) as run,
            contextlib.redirect_stdout(output),
            contextlib.redirect_stderr(output),
        ):
            self.assertEqual(setup.main(), 1)
            run.assert_called_once_with(False)
        self.assertNotIn("private detail", output.getvalue())
