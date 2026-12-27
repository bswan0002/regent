"""The developer scripts in a copy of the checkout, with a scripted Blood, npm and typechecker."""
import json
import os
from pathlib import Path
import shutil
import subprocess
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
  "pkg fetch") mkdir -p .blood/pkgs; [ -z "$REWRITES" ] || echo changed >> package.lock ;;
  build*) touch build/regent ;;
  "lint --dead")
    echo "  toml.parse  .blood/pkgs/0/value.blood:1 (5 lines)"; echo "$DEAD"
    echo "only tests use it (1 definitions, 7 lines):"; echo "  regent.helper  src/palette.blood:1 (7 lines)"
    echo "dead: 1 definitions with no live caller"; exit 1 ;;
  lint) echo "x: advice lint[y]"; [ -z "$LINT" ] || {{ echo "$LINT"; exit 1; }} ;;
esac
""",
    npm="""
echo "npm $1" >> "$RAN"
rm -rf node_modules; mkdir -p node_modules/.bin node_modules/@anthropic-ai/claude-agent-sdk
touch node_modules/@anthropic-ai/claude-agent-sdk/LICENSE.md
printf '#!/bin/sh\\n[ -z "$TYPES" ] || { echo "$TYPES"; exit 1; }\\n' > node_modules/.bin/tsc; chmod +x node_modules/.bin/tsc
""")
for name, body in fakes.items():
    (tools / name).write_text("#!/bin/sh" + body)
    (tools / name).chmod(0o755)
env = dict(os.environ, PATH=f"{tools}:{os.environ['PATH']}", RAN=str(log), REWRITES="", DEAD="", LINT="", TYPES="")


def ran(*command, code=0, **more):
    """What the command ran, and what it printed."""
    log.write_text("")
    done = subprocess.run(command, cwd=copy, env=dict(env, **more), text=True, stdout=subprocess.PIPE,
                          stderr=subprocess.STDOUT, timeout=30)
    assert done.returncode == code, (command, more, done.returncode, done.stdout)
    return log.read_text().splitlines(), done.stdout


# The first build fetches, and only a changed lock makes a later one fetch again.
ran("scripts/build.sh", "--fast", code=2)
lock = (copy / "package.lock").read_text()
ran("scripts/build.sh", code=1, REWRITES="1")
(copy / "package.lock").write_text(lock)
fetches = ["blood pkg fetch", "blood pkg fetch --frozen"]
assert ran("scripts/build.sh")[0] == [*fetches, "npm ci", "blood build -o build/regent"]
assert (copy / "build/regent.version").read_text().startswith("0.0.0-local.")
assert ran("scripts/build.sh", "--dev")[0] == ["blood build --dev -o build/regent"]
(copy / "package.lock").write_text(lock + "\n")
assert ran("scripts/build.sh")[0][:2] == fetches
(copy / "package.lock").write_text(lock)
ran("scripts/build.sh")

# The quick check. Dead code of a package, or that tests use, is not ours to remove.
quick = "scripts/check.sh", "quick"
assert "advice" not in ran(*quick)[1]
assert "src/a.blood:3" in ran(*quick, code=1, DEAD="  regent.old  src/a.blood:3 (2 lines)")[1]
said = ran(*quick, code=1, LINT="src/a.blood:3: warning lint[z]")[1]
assert "warning lint[z]" in said and "advice" not in said
assert "TS2339" in ran(*quick, code=1, TYPES="adapters/a.mjs: error TS2339")[1]
(copy / "src/some.blood").write_text("fn a() {} \n")
assert "trailing whitespace" in ran(*quick, code=1)[1]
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
notices.write_text(notices.read_text() + "\n## @some/library\n")
ran(*check)
(copy / "package.lock").write_text(lock + '\n      name: "elsewhere"\n      url: "https://example.invalid/x.git"\n')
assert "elsewhere from" in ran(*check, code=1)[1]
(copy / "package.lock").write_text(lock)

# One command finds the tests, wherever they are.
assert ran("scripts/test.sh")[0] == ["blood test"]
assert ran("scripts/test.sh", "some_flow", "src/some.blood", "a name")[0] == [
    "blood test src/some.blood", "blood test -k a name", "npm ci", "blood build --dev -o build/regent",
    "e2e build/regent some_flow"]
