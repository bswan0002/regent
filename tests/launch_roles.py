"""What a Thread keeps of its role, and what it reads again at each launch."""
from scratch import config, home, read, run, until

roles = config / "roles"
roles.mkdir(parents=True, exist_ok=True)
(config / "config.toml").write_text("headless_idle_timeout_seconds=0\n")
role = roles / "crew.toml"


def write(value, instructions="first", extra="", args='["--chrome"]'):
    role.write_text(f"instructions='{instructions}'\n{extra}[launch]\nargs={args}\n[launch.env]\nEXAMPLE='{value}'\n"
                    "TMUX_PANE='role'\nREX_SERVER='role'\n")


def value():
    until(lambda: read("show", "crew")["host"] == 0)
    return run("send", "crew", "--wait", 'sh: echo "$EXAMPLE $TMUX_PANE $REX_SERVER ${REX_BLOCK:-none} $REGENT_CONFIG_DIR"').split()


def show():
    return read("show", "crew")


write("secret-one")
# What an agent's shell in some pane holds, when it starts the daemon.
run("new", "crew", "--role", "crew", env=dict(TMUX_PANE="%1", REX_BLOCK="pane", REX_SERVER="unix:///none",
                                               CLAUDE_CODE_HOST_SESSION_ID="outer", CLAUDE_CODE_DESKTOP_APP_VERSION="1"))
assert value() == ["secret-one", "role", "role", "none", str(config)]
assert run("send", "crew", "--wait", 'sh: env | grep -c -e CLAUDE_CODE_HOST -e CLAUDE_CODE_DESKTOP || :') == "0"
run("new", "quiet", "--role", "crew")
assert "secret-one" not in run("show", "quiet") + run("list", "--json") + run("roles", "--json")

# An edit reaches env and instructions. The arguments are the Thread's.
write("secret-two", "second", args='["--ide"]')
assert value()[0] == "secret-two"
assert show()["instructions"] == "second" and show()["args"] == ["--chrome"]
assert read("show", read("create", "--role", "crew", "--name", "later")["id"])["args"] == ["--ide"]

# A mistake in an edit, or a lost file, strips nothing. Not from a Request either.
role.write_text("instructions='broken\n")
run("create", "--role", "crew", fail=True)
assert value()[0] == "secret-two" and show()["instructions"] == "second"
role.rename(home / "gone.toml")
run("daemon", "restart")
assert value()[0] == "secret-two" and show()["instructions"] == "second"

# The role's harness is a default. Its environment follows the Thread to another.
write("secret-three", extra="harness='pi'\n")
assert value()[0] == "secret-three"
run("new", "plain", "--role", "crew", "-H", "claude")
assert run("send", "plain", "--wait", 'sh: echo "$EXAMPLE"') == "secret-three"
run("new", "words", "--role", "crew", "-H", "exec", "--", "sh", "-c", 'echo "$EXAMPLE $TMUX_PANE"')
assert run("send", "words", "go", "--wait") == "secret-three role"

# An effort has one source.
write("x", args='["--effort", "low"]')
run("new", "flagged", "--role", "crew")
assert "--effort" in run("new", "both", "--role", "crew", "--effort", "high", fail=True)
assert "--effort" in run("set", "flagged", "--effort", "high", fail=True)
role.write_text("[launch.env]\nCLAUDE_CODE_EFFORT_LEVEL='low'\n")
run("new", "eager", "--role", "crew", "--effort", "high")
assert run("send", "eager", "--wait", 'sh: echo "$CLAUDE_CODE_EFFORT_LEVEL"') == "high"
