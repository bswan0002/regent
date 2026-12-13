import { runApp } from "tui";
import { scenario } from "../scenario.mjs";
import { renderer } from "./view.ts";

const model = scenario(() => app.redraw());
const app = runApp({ ...renderer(model), onSignal: () => model.stop() });
await app.done();
model.stop();
