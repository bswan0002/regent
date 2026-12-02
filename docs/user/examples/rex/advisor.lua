-- The Regent Advisor: Cmd-Shift-A floats an Advisor over the tab you're in.
-- An action's commands get no REX_BLOCK and a bare PATH. So pass the focused
-- block, call regent by its absolute path, and give it a PATH that holds node,
-- rex, jq, regent, and regent-advisor: `command -v regent` and `echo "$PATH"`
-- in a Rex tab print both values.
local regent = "/absolute/path/to/regent"
local path = "/your/PATH"

rex.action{
  name = "regent_advisor", title = "Regent Advisor",
  run = function(ctx)
    if not ctx.block_id then error("Focus a pane first", 0) end
    local result = rex.exec({ regent, "advisor", "--rex-block", ctx.block_id }, { env = { PATH = path } })
    if not (result and result.ok) then error(result and result.stderr or "regent advisor failed", 0) end
  end,
}
rex.bind("cmd+shift+a", "regent_advisor")
