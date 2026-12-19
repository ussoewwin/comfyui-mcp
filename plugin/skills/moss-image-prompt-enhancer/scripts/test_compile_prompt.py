#!/usr/bin/env python3
"""Tests for compile_prompt: caption, layout centering, and validation errors."""

import json
import subprocess
import sys
import tempfile
from pathlib import Path

SCRIPT = Path(__file__).with_name("compile_prompt.py")


def run(draft):
    with tempfile.TemporaryDirectory() as tmp:
        draft_path = Path(tmp) / "draft.json"
        draft_path.write_text(json.dumps(draft), encoding="utf-8")
        return subprocess.run(
            [sys.executable, str(SCRIPT), str(draft_path)],
            capture_output=True, text=True, encoding="utf-8",
        )


def check(condition, message):
    if not condition:
        raise AssertionError(message)


def main():
    # Caption passes through as plain text.
    result = run({"caption": "A white rabbit in tall grass."})
    check(result.returncode == 0, f"caption failed: {result.stderr}")
    check(result.stdout.strip() == "A white rabbit in tall grass.", "caption text changed")

    # Layout: xyxy pixels become centered yxyx integers.
    layout = {
        "width": 1536, "height": 1024,
        "bbox_coord_space": "abs", "bbox_format": "xyxy",
        "summary": {"caption": "A campaign image.", "canvas": "single"},
        "items": [{"label": "object", "caption": "A cup.", "bbox": [176, 224, 800, 864]}],
    }
    result = run(layout)
    check(result.returncode == 0, f"layout failed: {result.stderr}")
    compiled = json.loads(result.stdout)
    check(compiled["bbox_coord_space"] == "abs_centralized", "coord space not rewritten")
    check(compiled["bbox_format"] == "yxyx", "bbox format not rewritten")
    check(compiled["items"][0]["bbox"] == [-288, -592, 352, 32],
          f"unexpected centered box: {compiled['items'][0]['bbox']}")

    # Out-of-bounds box is rejected, not clipped.
    bad = dict(layout)
    bad["items"] = [{"label": "object", "caption": "A cup.", "bbox": [0, 0, 2000, 100]}]
    result = run(bad)
    check(result.returncode == 2, "out-of-bounds box was accepted")
    check("exceeds" in result.stderr, f"unexpected error: {result.stderr}")

    # Dimension not a multiple of 16 is rejected.
    bad = dict(layout)
    bad["width"] = 1530
    result = run(bad)
    check(result.returncode == 2, "non-multiple-of-16 width was accepted")

    # Text item without literal text is rejected.
    bad = dict(layout)
    bad["items"] = [{"label": "text", "caption": "A title.", "bbox": [0, 0, 100, 100]}]
    result = run(bad)
    check(result.returncode == 2, "text item without text was accepted")

    # Unknown field is rejected.
    result = run({"caption": "x", "extra": 1})
    check(result.returncode == 2, "unknown field was accepted")

    print("all compile_prompt tests passed")


if __name__ == "__main__":
    main()
