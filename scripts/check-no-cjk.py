#!/usr/bin/env python3
"""Fail if console sources contain CJK characters outside the locale catalog.

The console is the only part of this repository that ships localized copy.
Source, comments, test data and configuration stay English/ASCII; localized
strings live in `apps/console/app/locales/`. Write non-ASCII test input as
escapes (`"\\u96ea"` in TypeScript/JavaScript), so the policy can be checked
byte-for-byte.

Checked range: U+3000-U+9FFF and U+FF00-U+FFEF.
"""
import os
import re
import subprocess
import sys

PATTERN = re.compile("[\u3000-\u9fff\uff00-\uffef]")
CHECK_PREFIXES = ("apps/console/",)
SKIP_PREFIXES = ("apps/console/app/locales/",)


def repo_root():
    out = subprocess.run(
        ["git", "rev-parse", "--show-toplevel"], check=True, stdout=subprocess.PIPE
    ).stdout
    return out.decode("utf-8").strip()


def tracked_files():
    out = subprocess.run(
        ["git", "ls-files", "-z"], check=True, stdout=subprocess.PIPE
    ).stdout
    return [p for p in out.decode("utf-8", "surrogateescape").split("\0") if p]


def main():
    os.chdir(repo_root())
    hits = 0
    for path in tracked_files():
        if not path.startswith(CHECK_PREFIXES):
            continue
        if path.startswith(SKIP_PREFIXES):
            continue
        try:
            with open(path, "rb") as fh:
                data = fh.read()
        except OSError:
            continue  # Deleted in the working tree, or a submodule path.
        if b"\0" in data:
            continue  # Binary.
        text = data.decode("utf-8", "replace")
        for lineno, line in enumerate(text.split("\n"), 1):
            if PATTERN.search(line):
                hits += 1
                print("%s:%d: contains CJK characters" % (path, lineno))
    if hits:
        print(
            "\n%d line(s) contain CJK outside apps/console/app/locales/. Keep "
            "console source English/ASCII and write non-ASCII test input as "
            "escapes; put localized copy in a locale catalog." % hits,
            file=sys.stderr,
        )
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
