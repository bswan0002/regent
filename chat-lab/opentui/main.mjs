import { createCliRenderer } from "@opentui/core";
import { mount } from "./view.mjs";

const renderer = await createCliRenderer({
  screenMode: "alternate-screen",
  consoleMode: "disabled",
  exitOnCtrlC: false,
  targetFps: 60,
  maxFps: 60,
  debounceDelay: 1,
  useMouse: true,
});
mount(renderer);
await renderer.closed;
