"""python3 tests/docs.py build/regent     Checks docs/commands.md against the binary's own help.

Every command and option in the help needs its place in the reference, and the reverse. Links in the
docs, AGENTS.md and our own skills must lead somewhere, and Claude Code must see every skill. Help never
opens a home or starts a daemon."""
import glob, os, re, subprocess, sys

root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
binary = os.path.abspath(sys.argv[1])
# Options the command takes and its help leaves out, and sections that take another's options.
UNLISTED = {"create": {"--join"}, "run": {"--dir", "--name", "--summary", "--parent", "--no-parent", "--project"}}
SHARED = {"new": "create", "set": "create", "project": "init"}
problems = []


def regent(*words):
    return subprocess.run([binary, *words], capture_output=True, text=True, check=True, timeout=20).stdout


def text(path):
    with open(os.path.join(root, path), encoding="utf-8") as f:
        return f.read()


def options(s):
    return set(re.findall(r"(?<![\w-])--?[a-z][\w-]*", s))


sections = dict(re.findall(r"^### regent (\S+)\n(.*?)(?=^##|\Z)", text("docs/commands.md"), re.M | re.S))
commands = re.search(r"'([^']+)'", regent("--completions", "bash")).group(1).split()
commands = [c for c in commands if not c.startswith("-")]
problems += [f"{c}: no section" for c in commands if c not in sections]
problems += [f"{c}: a section for no command" for c in sections if c not in commands]
for c in commands:
    listed = options(regent(c, "--help").split("\n--json ")[0])
    own = sections.get(c, "")
    covered = options(own) | options(sections.get(SHARED.get(c), ""))
    problems += [f"{c}: {o} is not in the reference" for o in sorted(listed - covered)]
    named = {o for o in re.findall(r"`(--[a-z][\w-]*)", own)} - {"--json"}
    problems += [f"{c}: {o} is not in the help" for o in sorted(named - listed - UNLISTED.get(c, set()))]


def anchors(path):
    return {re.sub(r"[^\w\- ]", "", h.lower()).replace(" ", "-") for h in re.findall(r"^#+ (.*)$", text(path), re.M)}


pages = ["README.md"] + sorted(f"docs/{p}" for p in os.listdir(os.path.join(root, "docs")) if p.endswith(".md"))
# Claude Code reads .claude/skills, which must be links to ours.
ours, theirs = ({os.path.basename(os.path.dirname(f)): os.path.realpath(f) for f in glob.glob(os.path.join(root, d, "skills/*/SKILL.md"))}
                for d in (".agents", ".claude"))
problems += [f"{s}: .claude/skills must link each skill in .agents/skills" for s in sorted({*ours, *theirs}) if ours.get(s) != theirs.get(s)]
# Blood's skill is a copy, and names files of its own repository.
pages += ["AGENTS.md"] + [f".agents/skills/{s}/SKILL.md" for s in sorted(ours) if s != "blood"]
for page in pages:
    for link in re.findall(r"\]\(([^)\s]+)\)", text(page)):
        if re.match(r"\w+:", link):
            continue
        path, _, anchor = link.partition("#")
        target = os.path.normpath(os.path.join(os.path.dirname(page), path)) if path else page
        if not os.path.exists(os.path.join(root, target)) or anchor and anchor not in anchors(target):
            problems.append(f"{page}: {link} leads nowhere")

print("\n".join(problems) or f"{len(commands)} commands and {len(pages)} pages agree with {regent('--version').strip()}")
sys.exit(bool(problems))
