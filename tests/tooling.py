"""The developer scripts in a copy of the checkout, with a scripted Blood, npm and typechecker."""
import json
import os
from pathlib import Path
import shlex
import shutil
import subprocess
import sys
from scratch import git, home, repo

root = Path(__file__).resolve().parents[1]
copy, tools, log = repo(home / "a checkout"), home / "tools", home / "ran"
for name in ("scripts", ".githooks"):
    shutil.copytree(root / name, copy / name)
for name in (".blood-version", ".gitignore", "package.blood", "package.lock", "package.json", "package-lock.json",
             "tsconfig.json", "THIRD_PARTY_NOTICES.md"):
    shutil.copy(root / name, copy)
(copy / "tests").mkdir()
(copy / "src").mkdir()
(copy / "src/some.blood").touch()
(copy / "tests/e2e.sh").write_text('#!/bin/sh\necho "e2e $*" >> "$RAN"\ntrue || {\ntest_some_flow() { :; }\n}\n')
(copy / "tests/e2e.sh").chmod(0o755)
git(copy, "add", ".")
git(copy, "commit", "-m", "tools")

tools.mkdir()
version = (root / ".blood-version").read_text().strip()
fakes = dict(
    blood=f"""
[ "$1" != --version ] || {{ echo "blood {version} (fixture)"; exit; }}
echo "blood $*" >> "$RAN"
case "$*" in
  "pkg fetch --frozen") cmp -s package.lock .blood/fetched || exit 1 ;;
  "pkg fetch") mkdir -p .blood; cp package.lock .blood/fetched; [ -z "$REWRITES" ] || echo changed >> package.lock ;;
  build*) touch build/regent; chmod +x build/regent ;;
  "lint --dead")
    echo "  toml.parse  .blood/pkgs/0/value.blood:1 (5 lines)"; echo "$DEAD"
    echo "only tests use it (1 definitions, 7 lines):"; echo "  regent.helper  src/palette.blood:1 (7 lines)"
    echo "total: 1 dead (5 lines), 1 only tests use it (7 lines)"; exit 1 ;;
  lint) echo "x: advice lint[y]"; [ -z "$LINT" ] || {{ echo "$LINT"; exit 1; }} ;;
esac
""",
    npm="""
case "$*" in *--omit=dev*) echo "npm $1" ;; *) echo "npm $1 with tools" ;; esac >> "$RAN"
rm -rf node_modules; mkdir -p node_modules/.bin node_modules/@anthropic-ai/claude-agent-sdk
touch node_modules/@anthropic-ai/claude-agent-sdk/LICENSE.md
case "$*" in *--omit=dev*) exit ;; esac
mkdir -p node_modules/typescript node_modules/@types/node
printf '#!/bin/sh\\n[ -z "$TYPES" ] || { echo "$TYPES"; exit 1; }\\n' > node_modules/.bin/tsc; chmod +x node_modules/.bin/tsc
""")
for name, body in fakes.items():
    (tools / name).write_text("#!/bin/sh" + body)
    (tools / name).chmod(0o755)
env = dict(os.environ, PATH=f"{tools}:{os.environ['PATH']}", RAN=str(log), REWRITES="", DEAD="", LINT="", TYPES="")


def ran(*command, code=0, cwd=copy, **more):
    """What the command ran, and what it printed."""
    log.write_text("")
    done = subprocess.run(command, cwd=cwd, env=dict(env, **more), text=True, stdout=subprocess.PIPE,
                          stderr=subprocess.STDOUT, timeout=30)
    assert done.returncode == code, (command, more, done.returncode, done.stdout)
    return log.read_text().splitlines(), done.stdout


# The first build fetches, and only a changed lock makes a later one fetch again.
ran("scripts/build.sh", "--fast", code=2)
lock = (copy / "package.lock").read_text()
ran("scripts/build.sh", code=1, REWRITES="1")
(copy / "package.lock").write_text(lock)
here = "blood pkg fetch --frozen"
fetches = [here, "blood pkg fetch", here]
(copy / ".blood/fetched").unlink()
assert ran("scripts/build.sh")[0] == [*fetches, "npm ci", "blood build -o build/regent"]
assert (copy / "build/regent.version").read_text().startswith("0.0.0-local.")
assert ran("scripts/build.sh", "--dev")[0] == [here, "blood build --dev -o build/regent"]
(copy / "package.lock").write_text(lock + "\n")
assert ran("scripts/build.sh")[0][:3] == fetches
(copy / "package.lock").write_text(lock)
ran("scripts/build.sh")
(copy / ".blood/fetched").unlink()
assert ran("scripts/build.sh")[0][:3] == fetches

# So does a manifest that the lock may not fit, and a lost package. An upgrade's build has its own.
package = (copy / "package.json").read_text()
(copy / "package.json").write_text(package + "\n")
assert "npm ci" in ran("scripts/build.sh")[0]
(copy / "package.json").write_text(package)
ran("scripts/build.sh")
shutil.rmtree(copy / "node_modules/@anthropic-ai")
assert "npm ci" not in ran("scripts/build.sh", REGENT_BUILD_VERSION="abc@1")[0]
assert "npm ci" in ran("scripts/build.sh")[0]

# The quick check. Dead code of a package, or that tests use, is not ours to remove.
quick = "scripts/check.sh", "quick"
assert "npm ci with tools" in ran(*quick)[0]
assert not [line for line in ran("scripts/build.sh")[0] if "npm" in line]
assert "advice" not in ran(*quick)[1]
assert "src/a.blood:3" in ran(*quick, code=1, DEAD="  regent.old  src/a.blood:3 (2 lines)")[1]
said = ran(*quick, code=1, LINT="src/a.blood:3: warning lint[z]")[1]
assert "warning lint[z]" in said and "advice" not in said
assert "TS2339" in ran(*quick, code=1, TYPES="adapters/a.mjs: error TS2339")[1]
(copy / "src/some.blood").write_text("fn a() {} \n")
assert "src/some.blood:1" in ran(*quick, code=1)[1]
(copy / "src/some.blood").write_text("")

# Git runs the hook from a checkout that chose it.
git(copy, "config", "core.hooksPath", ".githooks")
(copy / "sample").write_text("second\n")
commit = "git", "-c", "user.name=Fixture", "-c", "user.email=fixture@invalid", "commit", "-qam", "second"
ran(*commit, code=1, TYPES="broken")
assert "blood lint --dead" in ran(*commit)[0]

# A release's dependency needs a license, in its package or in the notices.
manifest, notices = copy / "package-lock.json", copy / "THIRD_PARTY_NOTICES.md"
packages = json.loads(manifest.read_text())
packages["packages"]["node_modules/@some/library"] = dict(version="1.0.0")
manifest.write_text(json.dumps(packages))
check = "node", "scripts/licenses.mjs"
assert "@some/library@1.0.0" in ran(*check, code=1)[1]
notices.write_text(notices.read_text() + "\nIt uses @some/library, under a license.\n\n## @some/library\n")
ran(*check, code=1)
notices.write_text(notices.read_text() + "\nMIT License\n")
ran(*check)
(copy / "package.lock").write_text(lock + '\n      name: "elsewhere"\n      url: "https://example.invalid/x.git"\n')
assert "elsewhere from" in ran(*check, code=1)[1]
(copy / "package.lock").write_text(lock)

# One command finds the tests, wherever they are.
assert ran("scripts/test.sh")[0] == [here, "blood test"]
assert ran("scripts/test.sh", "some_flow", "src/some.blood", "a name")[0] == [
    here, "blood test src/some.blood", "blood test -k a name", here, "npm ci", "blood build --dev -o build/regent",
    "e2e build/regent some_flow"]

# Pictures against a commit: its own source built once, and one set of scenes for both programs.
commit = git(copy, "rev-parse", "HEAD")
(copy / "src/some.blood").write_text("not committed")
(copy / "tests/frames.py").write_text("import os, sys\nprint('frames', len(sys.argv) - 2, file=open(os.environ['RAN'], 'a'))\n")
(copy / "tests/e2e.sh").write_text('#!/bin/sh\necho "e2e $*${SHOTS+ $SHOTS}" >> "$RAN"\n')
cache = home / "shots-cache"
# No library is fetched here: pip only makes the directory it is given.
(tools / "python3").write_text(f"""#!/bin/sh
[ "$1 $2" = "-m pip" ] || exec {shlex.quote(sys.executable)} "$@"
while [ "$1" != --target ]; do shift; done
mkdir "$2"
""")
(tools / "python3").chmod(0o755)
shots = dict(XDG_CACHE_HOME=str(cache), cwd=copy / "tests")
base = copy.resolve() / f"build/base/{commit}"
for builds in (2, 1):
    lines = ran("../scripts/shots.sh", "--against", "HEAD", "fleet", "80x24", **shots)[0]
    assert lines.count("blood build --dev -o build/regent") == builds, lines
    assert sorted(lines[-3:-1]) == [f"e2e {base}/build/regent shots fleet 80x24", "e2e build/regent shots fleet 80x24"], lines
    assert lines[-1] == "frames 2", lines
    assert (base / "src/some.blood").read_text() == ""
assert ran("../scripts/shots.sh", **shots)[0][-2:] == ["e2e build/regent shots ", "frames 1"]
for unknown in (["no-such-commit"], []):
    assert "no commit" in ran("../scripts/shots.sh", "--against", *unknown, code=2, **shots)[1]

# All of it, from wherever it is called, fails when one part does.
(copy / "package-lock.json").write_text(json.dumps(packages))
full = dict(cwd=copy / "scripts", XDG_CACHE_HOME=str(home / "cache"))
assert {"blood test", "e2e build/regent", "blood build -o build/regent"} <= set(ran("./check.sh", **full)[0])
ran("./check.sh", code=1, TYPES="broken", **full)
