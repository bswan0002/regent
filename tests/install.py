"""scripts/install.sh from a throw-away checkout, on a new machine and over the Node Regent's managed install."""
import json
import os
from pathlib import Path
import shutil
import subprocess
from scratch import cli, git, home, package_script, read, repo

profile = Path(os.environ["HOME"])
managed = Path(os.environ["XDG_DATA_HOME"]) / "regent"
live = managed / "current"
source = repo(home / "checkout")
scripts = source / "scripts"
scripts.mkdir()
shutil.copy(Path(__file__).resolve().parents[1] / "scripts/install.sh", scripts)
(scripts / "dependencies.sh").write_text("#!/bin/sh\n")
(scripts / "build.sh").write_text(f"#!/bin/sh\nmkdir -p build && cp '{cli}' build/regent && touch built\n")
(scripts / "package.sh").write_text(package_script())
for script in scripts.iterdir():
    script.chmod(0o755)
(source / ".gitignore").write_text("build\nbuilt\n")
git(source, "add", ".")
git(source, "commit", "-m", "installer")
commit = git(source, "rev-parse", "HEAD")
assert profile.parent == home.parent and home in managed.parents


def install(*args, fail=False):
    # The agent that installs may belong to the Regent that is replaced.
    env = dict(os.environ, REGENT_THREAD_ID="0123", REGENT_RUN="4567", REGENT_AGENT="lead")
    done = subprocess.run([scripts / "install.sh", *args], cwd=home, env=env, text=True, capture_output=True, timeout=30)
    assert bool(done.returncode) == fail, done
    return done.stderr if fail else done.stdout


def installed(link):
    assert link.is_symlink() and Path(os.readlink(link)) == live / "regent", os.readlink(link)
    assert live.resolve() == managed.resolve() / "versions" / commit
    assert subprocess.check_output([link, "--version"], text=True, cwd=home).startswith("regent ")


def health(program, check):
    done = subprocess.run([program, "doctor", "--json"], cwd=home, text=True, stdout=subprocess.PIPE, timeout=30)
    return next(c for c in json.loads(done.stdout)["checks"] if c["id"] == check)


# A new machine, with the default directory for the command. A second run changes nothing.
link = profile / ".local/bin/regent"
install()
installed(link)
assert health(link, "install")["status"] == "ok"
install()
installed(link)
# The program does not need the checkout.
source.rename(home / "moved")
assert str(live.resolve()) in health(link, "claude-host")["summary"]
(home / "moved").rename(source)
subprocess.run([link, "daemon", "stop"], cwd=home, check=True, stdout=subprocess.DEVNULL)

# Another program with that name stays, and nothing is built first.
(source / "built").unlink()
for path in (home / "other", home / "linked"):
    path.mkdir()
(home / "other/regent").write_text("mine")
(home / "linked/regent").symlink_to(home / "other/regent")
for path in ("other", "linked"):
    assert "refusing" in install(str(home / path), fail=True)
assert (home / "other/regent").read_text() == "mine" and not (source / "built").exists()
shutil.rmtree(managed)
link.unlink()

# The Node Regent's managed install, as `regent upgrade` of version 0.12 left it.
node = "versions/83eeed60ff73/lib/node_modules/regent"
old = managed / node
(old / "bin").mkdir(parents=True)
(old / "bin/regent.js").write_text("node")
(managed / "versions/83eeed60ff73/.install-complete").write_text("8"*40 + "\n")
(managed / "source.git").mkdir()
shutil.copytree(Path(__file__).resolve().parents[1] / ".claude-plugin", old / ".claude-plugin")
(old / "plugins/regent/hooks").mkdir(parents=True)
(old / "plugins/regent/hooks/launch.sh").write_text("exec node channel")
live.symlink_to(node)
link.symlink_to(live / "bin/regent.js")
claude = Path(os.environ["CLAUDE_CONFIG_DIR"])
(claude / "plugins").mkdir(parents=True)
(claude / "settings.json").write_text(json.dumps(dict(enabledPlugins={"regent@regent": True})))
(claude / "plugins/installed_plugins.json").write_text(json.dumps(dict(plugins={"regent@regent": [
    dict(scope="user", installPath=str(claude / "plugins/cache"))]})))
(claude / "plugins/known_marketplaces.json").write_text(json.dumps(dict(regent=dict(
    source=dict(source="directory", path=str(live)), installLocation=str(live)))))
stale = health(cli, "claude-plugin")
assert stale["status"] == "warn" and "band.tsx" not in stale["summary"] and str(live) in stale["summary"], stale
assert "earlier Regent" in health(cli, "install")["summary"], health(cli, "install")

# A build that cannot start puts the Node one back.
(scripts / "package.sh").write_text(package_script() + "printf '#!/bin/sh\\nexit 2\\n' > \"$1/regent\"\n")
git(source, "commit", "-am", "cannot start")
broken = read("upgrade", "main", "--repo", str(source), fail=True)
assert broken["reverted"] and broken["from"] == "83eeed60ff73" and os.readlink(live) == node, broken
git(source, "reset", "--hard", commit)

said = install()
installed(link)
assert f"ln -sfn {node} {managed}/current" in said, said
# Claude followed the link: its plugin is this build's, and Regent ran no Claude command.
assert health(link, "claude-plugin")["status"] == "ok", health(link, "claude-plugin")
subprocess.run([link, "daemon", "stop"], cwd=home, check=True, stdout=subprocess.DEVNULL)
# Only builds of this Regent are its own to remove.
live.unlink()
live.symlink_to(node)
assert read("uninstall", "--yes")["removed"]
assert os.readlink(live) == node and (old / "bin/regent.js").exists() and (managed / "source.git").is_dir()
