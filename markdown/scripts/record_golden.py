"""Records github.com's rendering of each golden corpus input in golden.json.

It stores github.com's HTML unchanged; the test normalizes it. When a re-recording changes a
case's HTML, treat the change as a finding, not as a test update.
"""

import datetime
import json
import pathlib
import re
import subprocess
import sys

INPUTS = "markdown/tests/data/golden"


def run(*args):
    return subprocess.run(args, check=True, capture_output=True, text=True).stdout


root = pathlib.Path(run("git", "rev-parse", "--show-toplevel").strip())
corpus_path = root / "markdown/tests/data/golden.json"
commit = run("git", "-C", str(root), "rev-parse", "HEAD").strip()
if run("git", "-C", str(root), "status", "--porcelain", "--", INPUTS):
    sys.exit(f"{INPUTS} has uncommitted changes; commit and push them first")
if not run("git", "-C", str(root), "branch", "-r", "--contains", commit).strip():
    sys.exit(f"{commit} is on no remote branch; push it first")
origin = run("git", "-C", str(root), "remote", "get-url", "origin").strip()
repo = re.search(r"github\.com[:/](.+?)(?:\.git)?$", origin)
if not repo:
    sys.exit(f"origin {origin} is not on github.com")

corpus = json.loads(corpus_path.read_text())
files = {p.name for p in (root / INPUTS).glob("*.md") if not p.name.startswith(".")}
listed = [case["file"] for case in corpus["cases"]]
if files != set(listed) or len(listed) != len(files):
    sys.exit(
        f"golden.json and {INPUTS} disagree: "
        f"unlisted {sorted(files - set(listed))}, missing {sorted(set(listed) - files)}"
    )

cases = []
for case in corpus["cases"]:
    name = case["file"]
    path = f"repos/{repo.group(1)}/contents/{INPUTS}/{name}?ref={commit}"
    rendered = {k: case[k] for k in ("file", "about", "differs", "dialect") if k in case}
    blob = subprocess.run(
        ["git", "-C", str(root), "show", f"{commit}:{INPUTS}/{name}"],
        check=True,
        capture_output=True,
    ).stdout
    rendered["input"] = blob.decode()
    rendered["github"] = run("gh", "api", "-H", "Accept: application/vnd.github.html", path)
    cases.append(rendered)
    print(name, file=sys.stderr)
corpus = {
    "recorded": datetime.datetime.now(datetime.timezone.utc).date().isoformat(),
    "repo": repo.group(1),
    "commit": commit,
    "cases": cases,
}
corpus_path.write_text(json.dumps(corpus, indent=2, ensure_ascii=False) + "\n")
