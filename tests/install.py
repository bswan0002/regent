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


def install(*args, directory="", fail=False):
    # The agent that installs may belong to the Regent that is replaced.
    env = dict(os.environ, REGENT_THREAD_ID="0123", REGENT_RUN="4567", REGENT_AGENT="lead", REGENT_INSTALL_DIR=directory)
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

# A home-relative directory means the same to the script as to the program, spaces and all.
where = home / "elsewhere"
install(str(where), directory="~/my builds")
assert Path(os.readlink(where / "regent")) == profile / "my builds/current/regent"
assert subprocess.check_output([where / "regent", "--version"], text=True, cwd=home).startswith("regent ")

# A command that somebody else installs during the build stays too.
building = (scripts / "build.sh").read_text()
(scripts / "build.sh").write_text(building + f"mkdir -p '{home}/raced' && echo mine > '{home}/raced/regent'\n")
assert "refusing" in install(str(home / "raced"), fail=True)
assert (home / "raced/regent").read_text() == "mine\n"
(scripts / "build.sh").write_text(building)

# A directory of something else that also keeps versions is not Regent's.
foreign = home / "foreign"
(foreign / "versions").mkdir(parents=True)
(foreign / "restart.json").write_text("mine")
foreign.chmod(0o700)
assert "not Regent's" in install(str(home / "unused"), directory=str(foreign), fail=True)
assert (foreign / "restart.json").read_text() == "mine" and not (home / "unused/regent").exists()

# Claude at one build's own directory works today, and the next upgrade would not reach it.
claude = Path(os.environ["CLAUDE_CONFIG_DIR"])
(claude / "plugins").mkdir(parents=True)
(claude / "settings.json").write_text(json.dumps(dict(enabledPlugins={"regent@regent": True})))
(claude / "plugins/installed_plugins.json").write_text(json.dumps(dict(plugins={"regent@regent": [
    dict(scope="user", installPath=str(claude / "plugins/cache"))]})))


def marketplace(path):
    (claude / "plugins/known_marketplaces.json").write_text(json.dumps(dict(regent=dict(
        source=dict(source="directory", path=str(path)), installLocation=str(path)))))


# So does a link of the same name that an upgrade does not move.
alias = home / "alias/current"
alias.parent.mkdir()
alias.symlink_to(live.resolve())
for path in (live.resolve(), alias):
    marketplace(path)
    pinned = health(link, "claude-plugin")
    assert pinned["status"] == "warn" and f"{live}'" in pinned["fix"], (path, pinned)
marketplace(live)
assert health(link, "claude-plugin")["status"] == "ok"
for name in (".mcp.json", ".claude-plugin/plugin.json"):
    part = live / "plugins/regent" / name
    part.rename(home / "part")
    assert name in health(link, "claude-plugin")["summary"], name
    (home / "part").rename(part)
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
(old / "bin/regent.js").write_text("#!/bin/sh\necho node\n")
(managed / "versions/83eeed60ff73/.install-complete").write_text("8"*40 + "\n")
(managed / "source.git").mkdir()
shutil.copytree(Path(__file__).resolve().parents[1] / ".claude-plugin", old / ".claude-plugin")
(old / "plugins/regent/hooks").mkdir(parents=True)
(old / "plugins/regent/hooks/launch.sh").write_text("exec node channel")
live.symlink_to(node)
link.symlink_to(live / "bin/regent.js")
stale = health(cli, "claude-plugin")
assert stale["status"] == "warn" and "band.tsx" not in stale["summary"] and str(live) in stale["summary"], stale
assert "earlier Regent" in health(cli, "install")["summary"], health(cli, "install")

# An upgrade of the Node Regent creates this file, and then writes its pid. This one does the same.
lock = managed / "upgrade.lock"
for held in ("", f"{os.getpid()}\n"):
    lock.write_text(held)
    assert "another upgrade" in install(fail=True) and os.readlink(live) == node
    assert lock.read_text() == held
lock.write_text("99999999\n")

# A build that cannot start puts the Node one back.
(scripts / "package.sh").write_text(package_script() + "printf '#!/bin/sh\\nexit 2\\n' > \"$1/regent\"\n")
git(source, "commit", "-am", "cannot start")
broken = read("upgrade", "main", "--repo", str(source), fail=True)
assert broken["reverted"] and broken["from"] == "83eeed60ff73" and os.readlink(live) == node, broken
git(source, "reset", "--hard", commit)

said = install()
installed(link)
assert not lock.exists()
# The way back that it prints works, and so does coming here again.
back = said.split("Go back with:\n")[1].split("\nInstalled")[0]
subprocess.run(["sh", "-ec", back], cwd=home, check=True, env=dict(os.environ, PATH=f"{link.parent}:{os.environ['PATH']}"))
assert link.read_text() == "#!/bin/sh\necho node\n" and os.readlink(live) == node
install()
installed(link)
# Claude followed the link: its plugin is this build's, and Regent ran no Claude command.
assert health(link, "claude-plugin")["status"] == "ok", health(link, "claude-plugin")
subprocess.run([link, "daemon", "stop"], cwd=home, check=True, stdout=subprocess.DEVNULL)
# Only builds of this Regent are its own to remove.
live.unlink()
live.symlink_to(node)
assert read("uninstall", "--yes")["removed"]
assert os.readlink(live) == node and (old / "bin/regent.js").exists() and (managed / "source.git").is_dir()
