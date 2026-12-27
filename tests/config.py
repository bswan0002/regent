"""Configuration isolation, hierarchy, reload, git roots and project identity."""
import os
from scratch import config, git, home, read, repo, run, until

project = repo(home / "a root")
inner = project / "deep" / "inner"
inner.mkdir(parents=True)
elsewhere = home / "elsewhere"
elsewhere.mkdir()
linked = home / "linked"
git(project, "worktree", "add", "-b", "side", str(linked))
assert read("project", "add", "--name", "demo", "--harness", "claude", "--model", "base", cwd=linked)["root"] == str(project)
run("project", "add", "--name", "again", cwd=inner, fail=True)
run("project", "add", "--name", "demo", str(elsewhere), fail=True)
run("project", "add", "/", fail=True)
run("project", "add", "--name", "../outside", str(elsewhere), fail=True)
run("project", "add", str(inner))
assert [p["name"] for p in read("project", "list")] == ["demo", "inner"]
assert read("create", "--name", "same", "-H", "none", cwd=elsewhere)["id"] == "thread-1"
for where, expected in ((inner, "inner"), (project / "deep", "demo")):
    one = read("create", "--name", "same", "-H", "none", cwd=where)
    a = read("show", "same", cwd=where)
    assert a["project"] == expected and a["id"] == one["id"]
    assert [s["id"] for s in read("list", cwd=where)] == [one["id"]]
assert read("show", ":same", cwd=inner)["id"] == "thread-1"
assert read("show", "demo:same", cwd=inner)["dir"] == str(project)
run("project", "rm", "inner", fail=True)
run("archive", "inner:same")
run("project", "rename", "inner", "new")
assert read("show", "thread-2")["project"] == "new"
run("project", "rm", "new")
assert (config / "projects/new.toml.removed").exists()
run("project", "add", str(inner), "--name", "new")
run("unarchive", "thread-2")
(config / "projects/new.toml").rename(config / "projects/renamed.toml")
run("project", "rename", "new", "renamed")
assert read("show", "renamed:same")["id"] == "thread-2"
bad = config / "projects/disabled.toml"
bad.write_text('root = "/no/such/path"\nunknown = 1\n')
listed = read("project", "list")
assert "unknown" in listed[1]["error"] and str(bad) in listed[1]["error"]
run("create", "--project", "disabled", fail=True)
assert read("list", "--project", "demo")
settings = config / "config.toml"
settings.write_text('wake_budget=2\n[tui]\nbad=true\n')
assert ".tui" in run("list", fail=True)
settings.write_text("max_live_children=1\nwake_budget=2\nheadless_idle_timeout_seconds=0\n")
roles = config / "roles"
roles.mkdir()
(roles / "bad.toml").write_text("overridable = true\n")
(roles / "danger.toml").write_text("[launch.env]\nREGENT_RUN='x'\n")
(roles / "collision.toml").write_text("harness='claude'\n[launch]\nargs=['--resume','oops']\n")
r = roles / "build.toml"
r.write_text("""description = "Builds"
model = "global"
instructions = "first"
parent = "none"
reply = ["creator", "human"]
[launch.env]
EXAMPLE = "changed"
PATH = "/extra"
""")
p = config / "projects/demo.toml"
p.write_text('default_role="build"\n' + p.read_text() + '\n[roles.build]\nmodel="local"\npermission_mode="manual"\n')
items = {r["name"]: r for r in read("roles", "--project", "demo")}
assert "general" in items and items["build"]["model"] == "local"
assert "changed" not in str(items)
for disabled in ["bad", "danger", "collision"]:
    assert items[disabled]["error"]
    run("create", "--role", disabled, fail=True)
assert any("demo.toml" in s for s in items["build"]["sources"])
text = run("roles", "--project", "demo")
rows = {tuple(line.split()[:2]): line for line in text.splitlines() if line.startswith("  ")}
assert "Roles in project demo:" in text and "\nbuild (default): Builds\n" in text, text
assert rows["model", "local"].endswith(f"project ({p})") and rows["instructions", "first"].endswith(f"global ({r})"), text
assert "env EXAMPLE PATH" in rows["launch", "args"] and "changed" not in text and "/extra" not in text, text
assert "(the creator's when it is the parent, else the project's)" in text and "(the project's)" in text
assert text.index("Disabled:") < text.index("  bad: ") and "bad.toml" in text and "--resume" in text
# The global file and the project's table each change only the keys they set. A file can hold the instructions.
review = roles / "review.toml"
review.write_text("""description = "Reviews"
harness = "pi"
model = "base"
workspace = "make-one"
instructions_file = "text/review.md"
[launch]
args = ["--x", "1"]
""")
text_file = config / "text/review.md"
text_file.parent.mkdir()
text_file.write_text("---\nharness: codex\n---\nReview it.\n\nWell.\n")
def role(name="review"):
    return next(x for x in read("roles", "--project", "demo") if x["name"] == name)
one = role()
# The file is text for the agent. Settings in it mean nothing to Regent.
assert (one["harness"], one["workspace"], one["args"]) == ("pi", "make-one", ["--x", "1"]), one
assert one["instructions"] == "---\nharness: codex\n---\nReview it.\n\nWell.", one
before = p.read_text()
p.write_text(before + '\n[roles.review]\nmodel = "local"\nworkspace = ""\n')
one = role()
assert (one["description"], one["model"], one["workspace"]) == ("Reviews", "local", "") and "Well." in one["instructions"], one
assert f"instructions_file={review}" in one["sources"] and f"model={p}.roles.review" in one["sources"], one
text = run("roles", "--project", "demo")
assert any(line.split()[:2] == ["instructions_file", str(text_file)] and line.endswith(f"global ({review})") for line in text.splitlines()), text
p.write_text(before + '\n[roles.review]\ninstructions = "Mine."\n')
one = role()
assert (one["instructions"], one["instructions_file"]) == ("Mine.", "") and not any(s.startswith("instructions_file=") for s in one["sources"]), one
p.write_text(before + f'\n[roles.other]\ninstructions_file = "{text_file}"\n')
assert "Well." in role("other")["instructions"]
p.write_text(before)
review.write_text('instructions = "a"\ninstructions_file = "text/review.md"\n')
assert "not both" in role()["error"], role()
review.write_text('instructions_file = "text/none.md"\n')
assert str(config / "text/none.md") in role()["error"] and "review" in role()["error"], role()
text_file.write_bytes(b"\xff\xfe")
review.write_text('instructions_file = "text/review.md"\n')
assert "UTF-8" in role()["error"], role()
text_file.unlink()
os.mkfifo(text_file)
assert "not a file" in role()["error"], role()
text_file.unlink()
review.unlink()
# Markdown files are not roles, wherever they are.
for place in (roles, home / "roles", project / ".regent/roles"):
    place.mkdir(parents=True, exist_ok=True)
    (place / "stray.md").write_text("---\nworkspace: pwd\n---\nHi.\n")
assert "stray" not in run("roles", "--project", "demo")
assert "no role named stray" in run("create", "--role", "stray", "--project", "demo", fail=True)
assert "no role named nope" in run("create", "--role", "nope", "--project", "demo", fail=True)
task = read("create", "--name", "build", "--project", "demo", "--model", "flag")
info = read("show", task["id"])
assert (info["model"], info["instructions"], info["permission"], info["budget"]) == ("flag", "first", "manual", 2)
value = run("send", task["id"], "--wait", 'sh: echo "$EXAMPLE ${PATH%%:*}"')
assert value == "changed /extra", value[:160]
r.write_text(r.read_text().replace("changed", "again").replace("first", "second"))
until(lambda: read("show", task["id"])["host"] == 0)
assert run("send", task["id"], "--wait", 'sh: echo "$EXAMPLE"') == "again"
assert read("show", task["id"])["instructions"] == "second"
parent = read("create", "-H", "none", "--name", "parent", "--project", "demo")
child = read("create", "-H", "none", "--name", "root", actor=parent["id"])
assert read("show", child["id"])["parent"] == ""
# It still takes its creator's room.
run("create", "-H", "none", "--role", "general", actor=parent["id"], fail=True)
settings.write_text(settings.read_text().replace("max_live_children=1", "max_live_children=2"))
child = read("create", "-H", "none", "--name", "child", "--role", "general", actor=parent["id"])
assert read("show", child["id"])["parent"] == parent["id"]
run("create", "-H", "none", "--role", "general", actor=parent["id"], fail=True)
run("create", "-H", "none", "--parent", parent["id"])  # human exempt
here = read("create", "--name", "missing", cwd=elsewhere)
elsewhere.rename(home / "gone")
m = run("send", here["id"], "--ask", "sh: echo found")
until(lambda: read("show", here["id"])["blocked"])
assert not elsewhere.exists()
(home / "gone").rename(elsewhere)
assert run("wait", m, "--timeout", "5s") == "found"
