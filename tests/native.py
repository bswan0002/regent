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
path.unlink()
assert read("history","claude","--native")["warning"] and not path.exists()
run("new","guest","-H","none")
assert read("history","claude","--native",actor="guest")["warning"]
assert "no live thread" in run("history","claude","--native",actor="absent",fail=True)
