#!/bin/sh
# Variant C of docs/user/examples/hooks/follow-parent.sh: rex do Lua reads the payload with
# --args - and runs regent itself (rex.exec, in this process's environment). Attach and detach
# have no native Rex call: Regent owns that state, so the nested regent CLI call stays.
exec rex do --autostart=false --args - -e '
local r = rex.args
local id, argv = r.thread.id, nil
local function running_block(a) return a and a.status == "running" and a.block or nil end
if r.event == "pre-start" then
  local b = r.parent and running_block(r.parent.attach)
  if b then argv = { "regent", "attach", id, "--rex-block", b } end
elseif r.event == "post-parent-attach" then
  if r.thread.servedRequest and r.attach and r.attach.block then
    argv = { "regent", "attach", id, "--rex-block", r.attach.block }
  end
elseif r.event == "post-parent-detach" or r.event == "post-request-end" then
  argv = { "regent", "detach", id }
end
if not argv then return end
local res = rex.exec(argv)
if not res.ok and not (argv[2] == "detach" and res.code == 2) then
  error((res.stderr or "") .. " (exit " .. tostring(res.code) .. ")", 0)
end
'
