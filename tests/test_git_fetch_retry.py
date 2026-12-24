"""`git_fetch` retries the ref-lock race that sibling worktrees' fetches cause, and nothing else."""

import unittest
from unittest.mock import patch

from tools import repo_release, repo_versions

RACE = "! 1111111..2222222  main -> origin/main  (cannot lock ref 'refs/remotes/origin/main': incorrect old value provided)"


def scripted(*results):
    calls = []

    def run(argv, root):
        calls.append(argv)
        return results[min(len(calls), len(results)) - 1]

    return run, calls


class GitFetchRetry(unittest.TestCase):
    def fetch(self, *results):
        run, calls = scripted(*results)
        with patch.object(repo_versions.time, "sleep") as sleep:
            try:
                out = repo_versions.git_fetch(".", run, "--quiet", "origin", "main")
            except ValueError as error:
                out = error
        return out, len(calls), sleep.call_count

    def test_the_lock_race_is_retried_until_the_fetch_succeeds(self):
        out, calls, sleeps = self.fetch((1, RACE), (1, RACE), (0, "ok"))
        self.assertEqual((out, calls, sleeps), ("ok", 3, 2))

    def test_the_race_is_found_on_any_output_line(self):
        loud = "From example.com:team/repo\n * branch  main -> FETCH_HEAD\n! 1111111..2222222  main -> origin/main\nerror: cannot lock ref 'refs/remotes/origin/main': incorrect old value provided"
        out, calls, sleeps = self.fetch((1, loud), (0, "ok"))
        self.assertEqual((out, calls, sleeps), ("ok", 2, 1))

    def test_the_race_is_reported_after_four_attempts(self):
        out, calls, sleeps = self.fetch((1, RACE))
        self.assertIn("incorrect old value provided", str(out))
        self.assertEqual((calls, sleeps), (4, 3))

    def test_any_other_failure_is_not_retried(self):
        out, calls, sleeps = self.fetch((1, "fatal: could not read from remote repository"), (0, "ok"))
        self.assertIn("could not read from remote repository", str(out))
        self.assertEqual((calls, sleeps), (1, 0))

    def test_the_release_tools_fetch_through_it(self):
        run, calls = scripted((1, RACE), (0, ""), (0, "abc\n"))
        with patch.object(repo_versions.time, "sleep"):
            self.assertEqual(repo_release.fetch_release_base(".", run, "main"), "abc")
        self.assertEqual(calls[0][:3], ["git", "fetch", "--quiet"])
        self.assertEqual(calls[1][:3], ["git", "fetch", "--quiet"])


if __name__ == "__main__":
    unittest.main()
