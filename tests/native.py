"""Only synthetic transcript bytes and profiles under the test's REGENT_HOME."""
import json
from pathlib import Path
from scratch import config, home, read, run, until

(config/"config.toml").write_text("headless_idle_timeout_seconds=1\n")
for driver in ["claude","pi"]:
    run("new",driver,"-H",driver)
    run("send",driver,"fixture","--wait")


def session(name):
    until(lambda:not read("show",name)["host"])
    a = read("show",name)
    path = Path(a["transcript"])
    assert home in path.resolve().parents
    path.parent.mkdir(exist_ok=True,parents=True)
    return path,a


def write(path, rows):
    path.write_text("".join(json.dumps(row,ensure_ascii=False)+"\n" for row in rows))


pi, state = session("pi")
header = dict(type="session",version=3,cwd=state["dir"],id="demo")


def message(n,parent,text,role="user"):
    return dict(id=f"m{n}",parentId=f"m{parent}" if parent else None,type="message",
                message=dict(role=role,content=text),timestamp="2026-01-01T00:00:00.000Z")


rows = [header, message(1,None,"typed"),message(2,1,"discarded fork"),
        message(3,1,'<skill name="review" location="/secret">\nprivate\n</skill>\n\none'),
        message(4,3,[dict(type="thinking",thinking="private"),dict(type="text",text="visible")],"assistant")]
for i in range(5,155):
    rows.append(message(i,i-1,"item-"+str(i)))
write(pi,rows)
first = read("history","pi","--native")
assert first["before"] and first["parent"]
write(pi,rows+[message(155,154,"after")])
second = read("history","pi","--native","--before",str(first["before"]),"--branch",first["parent"])
all_text = [e["text"] for e in second["rows"]+first["rows"]]
assert all_text == ["typed","/skill:review one","visible"] + ["item-"+str(i) for i in range(5,155)],all_text[:14]
for invalid in [dict(header,version=1),dict(header,cwd="/")]:
    write(pi,[invalid,rows[1]])
    assert read("history","pi","--native")["warning"]
pi.unlink()
pi.symlink_to(home/"another")
write(home/"another",rows)
assert read("history","pi","--native")["warning"]

# Rows of several MB, and an answer after more calls than one page holds.
pi.unlink()
calls = [dict(type="toolCall",id=f"c{i}",name="read",arguments=dict(path="private")) for i in range(90)]
rows = [header, message(1,None,"start"),
        message(2,1,[dict(type="text",text="Before"),dict(type="text",text="reading"),*calls[:1]],"assistant"),
        message(3,2,[dict(type="text",text="x"*3_000_000)],"toolResult"),
        message(4,3,[*calls,dict(type="text",text="Done.")],"assistant"),
        dict(message(5,4,"/skill:x [regent m9 from ann]\nprivate")),
        dict(message(6,5,"<regent-context>\nprivate\n</regent-context>")),
        message(7,6,"last")]
write(pi,rows)
with pi.open("a") as stream:
    stream.write('{"type":"message"')


def pages(name):
    page = read("history",name,"--native")
    out, turns = page["rows"], 1
    while page["before"]:
        page = read("history",name,"--native","--before",str(page["before"]),"--branch",page["parent"])
        out, turns = page["rows"]+out, turns+1
        assert turns < 40 and page["source"]
    return [e["text"] for e in out], page


shown, page = pages("pi")
assert shown == ["start","Before\n\nreading","read","Done.",*["read"]*90,"last"], [t[:20] for t in shown]
assert not page["warning"]
cursor = first["before"], first["parent"]
assert "changed" in read("history","pi","--native","--before",str(cursor[0]),"--branch",cursor[1])["warning"]
assert "changed" in read("history","pi","--native","--before","40")["warning"]
write(pi,[header,message(1,"gone","orphan")])
assert read("history","pi","--native")["warning"].startswith("Part of")

path, state = session("claude")
session_id = state["session"]
def claude(n,parent,text,**flags):
    return dict(type="assistant",message=dict(role="assistant",content=text),
                uuid=f"u{n}",sessionId=session_id,parentUuid=f"u{parent}" if parent else None,**flags)


write(path,[claude(1,None,"base"),claude(2,1,"not active"),claude(3,1,"reply"),
            claude(4,3,"hidden",isMeta=True),claude(5,3,"side",isSidechain=True)])
shown = read("history","claude","--native")
assert [e["text"] for e in shown["rows"]]==["base","reply"],shown
write(path,[dict(claude(1,None,"other session"),sessionId="wrong")])
shown = read("history","claude","--native")
assert shown["rows"]==[] and shown["warning"] and str(home) not in shown["warning"]
typed = lambda n,parent,text,**flags: dict(claude(n,parent,text,**flags),type="user",message=dict(role="user",content=text))
known = "00000000-0000-5000-a000-000000000001"
rows = [typed(1,None,"typed",turnOrigin="human"),
        dict(type="progress",uuid="u2",parentUuid="u1",sessionId=session_id),
        claude(3,2,[dict(type="text",text="one"),dict(type="tool_use",id="t1",name="Read"),dict(type="tool_use",id="t2",name="Hidden"),dict(type="text",text="two")],hostHiddenToolUseIds=["t2"]),
        typed(4,3,[dict(type="tool_result",content="y"*400_000)]),
        dict(type="system",subtype="compact_boundary",uuid="u5",parentUuid=None,logicalParentUuid="u4",sessionId=session_id),
        typed(6,5,"summary",isCompactSummary=True),
        dict(typed(7,6,"/x delivered"),uuid=known),
        dict(typed(8,7,"from a peer",turnOrigin="peer"),parentUuid=known),
        typed(9,8,"<task-notification>private"),
        dict(type="attachment",uuid="u10",parentUuid="u9",sessionId=session_id,
             attachment=dict(type="queued_command",prompt="steered",source_uuid="s1",origin=dict(kind="human"))),
        typed(11,10,"[Request interrupted by user]"),
        claude(12,11,"No response requested.",closesQuietTurn=True),
        dict(typed(13,12,"steered"),uuid="s1"),
        dict(claude(14,13,"final"),parentUuid="s1"),
        dict(type="last-prompt",uuid="meta",lastPrompt="private")]
write(path,rows)
shown, page = pages("claude")
assert shown == ["typed","one","Read","two","Context compacted","steered","Interrupted","final"], (shown, page)
assert not page["warning"], page["warning"]
path.unlink()
assert read("history","claude","--native")["warning"] and not path.exists()
run("new","guest","-H","none")
assert read("history","claude","--native",actor="guest")["warning"]
assert "no live thread" in run("history","claude","--native",actor="absent",fail=True)
