<script setup lang="ts">
// The landing page's centrepiece: a Rex window that plays one loop of Regent's
// headline experience. Run: a Claude Thread works headless. Delegate: it hands
// a review to a Codex Child and gets the Reply. Attach: its native TUI opens in
// a new Rex tab. Detach: the TUI closes and the Thread carries on headless.
// The panes copy the shape of `regent tui` and `regent peek` as the guides show
// them. Keep them in step when that output changes.
import { onBeforeUnmount, onMounted, reactive, ref } from "vue";

type Mode = "headless" | "attached";
type State = "working" | "waiting" | "idle";
interface Row {
  name: string;
  depth: number;
  role: string;
  harness: "claude" | "codex" | "pi";
  mode: Mode;
  state: State;
  serving: string;
}
interface FeedLine {
  time?: string;
  text: string;
  kind?: "reply" | "done" | "turn";
}
interface TuiLine {
  text: string;
  kind: "user" | "tool" | "result" | "say";
}

const emit = defineEmits<{ step: [n: number] }>();

const s = reactive({
  step: 0,
  rows: [] as Row[],
  feed: [] as FeedLine[],
  tab: false,
  view: "fleet" as "fleet" | "tui",
  tui: [] as TuiLine[],
  typing: "",
  status: "",
  selectPulse: false,
});
const paused = ref(false);
const reduced = ref(false);

const LEAD_HISTORY: TuiLine[] = [
  {
    kind: "user",
    text: "Add Apple Pay to the checkout sheet. Keep the card form as the fallback.",
  },
  { kind: "tool", text: "Read(src/checkout/CheckoutSheet.tsx)" },
  { kind: "result", text: "Read 214 lines" },
  { kind: "tool", text: "Write(src/checkout/ApplePayButton.tsx)" },
  { kind: "result", text: "Wrote 58 lines" },
  { kind: "tool", text: "Bash(pnpm vitest run checkout)" },
  { kind: "result", text: "12 passed (1.38s)" },
  { kind: "tool", text: 'Bash(regent delegate --harness codex --role reviewer "Review…")' },
  { kind: "result", text: "Created storefront/reviewer-1" },
  { kind: "say", text: "reviewer-1 approves, with two nits. Fixing both." },
  { kind: "tool", text: "Update(src/checkout/ApplePayButton.tsx)" },
  { kind: "result", text: "Updated with 4 additions and 2 removals" },
];

function row(name: string) {
  return s.rows.find((r) => r.name === name)!;
}

function reset() {
  s.step = 0;
  s.rows = [
    {
      name: "lead",
      depth: 0,
      role: "general",
      harness: "claude",
      mode: "headless",
      state: "working",
      serving: "Add Apple Pay to the checkout sheet · 6m",
    },
    {
      name: "pi-1",
      depth: 0,
      role: "general",
      harness: "pi",
      mode: "headless",
      state: "working",
      serving: "Fix the flaky cart test · 11m",
    },
  ];
  s.feed = [];
  s.tab = false;
  s.view = "fleet";
  s.tui = [];
  s.typing = "";
  s.status = "";
  s.selectPulse = false;
}

const feed =
  (text: string, extra: Partial<FeedLine> = {}) =>
  () => {
    s.feed.push({ text, ...extra });
    if (s.feed.length > 9) s.feed.shift();
  };

const PROMPT = "Looks good. Open a PR.";

// Each event fires at `t` ms into the loop. `step` marks where a chapter starts.
const timeline: { t: number; step?: number; run: () => void }[] = [
  { t: 0, step: 0, run: reset },
  { t: 500, run: feed('tool Read {"file_path":"src/checkout/CheckoutSheet.tsx"}') },
  { t: 1100, run: feed("tool Read done", { kind: "done" }) },
  {
    t: 1700,
    run: feed(
      'tool Write {"file_path":"src/checkout/ApplePayButton.tsx","content":"export function ApplePayButton…',
    ),
  },
  { t: 2300, run: feed("tool Write done", { kind: "done" }) },
  { t: 2900, run: feed('tool Bash {"command":"pnpm vitest run checkout"}') },
  { t: 3800, run: feed("tool Bash done", { kind: "done" }) },
  {
    t: 4600,
    step: 1,
    run: feed(
      'tool Bash {"command":"regent delegate --harness codex --role reviewer \\"Review the Apple Pay button\\""}',
    ),
  },
  {
    t: 5300,
    run: () => {
      s.rows.splice(1, 0, {
        name: "reviewer-1",
        depth: 1,
        role: "reviewer",
        harness: "codex",
        mode: "headless",
        state: "working",
        serving: "Review the Apple Pay button · now from lead",
      });
      row("lead").state = "waiting";
      feed("tool Bash done", { kind: "done" })();
    },
  },
  {
    t: 6600,
    run: () => {
      row("pi-1").state = "idle";
      row("pi-1").serving = "";
    },
  },
  {
    t: 7600,
    run: () => {
      row("reviewer-1").state = "idle";
      row("lead").state = "working";
      feed("Reply from reviewer-1: approve, with two nits in ApplePayButton.tsx", {
        time: "14:06:12",
        kind: "reply",
      })();
    },
  },
  { t: 8300, run: feed('tool Edit {"file_path":"src/checkout/ApplePayButton.tsx"}') },
  { t: 8900, run: feed("tool Edit done", { kind: "done" }) },
  {
    t: 9800,
    step: 2,
    run: () => {
      s.selectPulse = true;
    },
  },
  {
    t: 10400,
    run: () => {
      s.selectPulse = false;
      s.tab = true;
      s.view = "tui";
      s.tui = [...LEAD_HISTORY];
      const lead = row("lead");
      lead.mode = "attached";
      lead.state = "idle";
      s.status = "Opened storefront/lead in a new tab.";
    },
  },
  ...Array.from(PROMPT).map((_, i) => ({
    t: 11400 + i * 55,
    run: () => {
      s.typing = PROMPT.slice(0, i + 1);
    },
  })),
  {
    t: 13000,
    run: () => {
      s.tui.push({ kind: "user", text: PROMPT });
      s.typing = "";
      row("lead").state = "working";
    },
  },
  {
    t: 13700,
    run: () => {
      s.tui.push({ kind: "tool", text: 'Bash(gh pr create --title "Add Apple Pay to checkout")' });
    },
  },
  {
    t: 14800,
    step: 3,
    run: () => {
      s.tab = false;
      s.view = "fleet";
      row("lead").mode = "headless";
      s.status = "storefront/lead detached. It carries on headless.";
      feed('tool Bash {"command":"gh pr create --title \\"Add Apple Pay to checkout\\""}')();
    },
  },
  { t: 16000, run: feed("tool Bash done", { kind: "done" }) },
  {
    t: 17000,
    run: () => {
      row("lead").state = "idle";
      row("lead").serving = "";
      feed("turn completed: Opened PR #318, Add Apple Pay to checkout.", {
        time: "14:07:40",
        kind: "turn",
      })();
    },
  },
  { t: 19800, run: () => {} },
];
const LOOP = 19800;
const STEP_STARTS = [0, 4600, 9800, 14800];

let clock = 0; // ms into the loop
let next = 0; // index of the next event to fire
let last = 0;
let raf = 0;

function fireUntil(t: number) {
  while (next < timeline.length && timeline[next].t <= t) {
    const e = timeline[next++];
    e.run();
    if (e.step !== undefined) {
      s.step = e.step;
      emit("step", e.step);
    }
  }
}

function frame(now: number) {
  const dt = last ? now - last : 0;
  last = now;
  if (!paused.value) {
    clock += Math.min(dt, 100);
    fireUntil(clock);
    if (clock >= LOOP) {
      clock = 0;
      next = 0;
      fireUntil(0);
    }
  }
  raf = requestAnimationFrame(frame);
}

function seek(step: number) {
  clock = STEP_STARTS[step];
  next = 0;
  fireUntil(clock);
  s.step = step;
  emit("step", step);
}

function togglePause() {
  paused.value = !paused.value;
}

defineExpose({ seek, togglePause, paused });

onMounted(() => {
  reduced.value = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (reduced.value) {
    // A still frame: the native TUI open over the fleet.
    seek(2);
    clock = 13800;
    fireUntil(clock);
    paused.value = true;
  } else fireUntil(0);
  raf = requestAnimationFrame(frame);
});
onBeforeUnmount(() => cancelAnimationFrame(raf));

const MARK: Record<State, string> = { working: "●", waiting: "◐", idle: "○" };
const GLYPH = { claude: "✳", codex: "◎", pi: "π" } as const;
</script>

<template>
  <figure
    class="rx"
    :class="{ 'is-attached': s.view === 'tui' }"
    aria-label="A Rex window running Regent"
  >
    <div class="rx-chrome">
      <span class="rx-lights" aria-hidden="true"><i /><i /><i /></span>
      <span class="rx-session">storefront</span>
      <div class="rx-tabs">
        <span class="rx-tab" :class="{ on: s.view === 'fleet' }">regent tui</span>
        <Transition name="rx-tab">
          <span v-if="s.tab" class="rx-tab rx-tab-claude" :class="{ on: s.view === 'tui' }"
            ><b class="g-claude">✳</b> Claude Code</span
          >
        </Transition>
      </div>
      <button class="rx-pause" type="button" :aria-pressed="paused" @click="togglePause">
        {{ paused ? "Play" : "Pause" }}
      </button>
    </div>

    <div class="rx-body">
      <Transition name="rx-view" mode="out-in">
        <div v-if="s.view === 'fleet'" key="fleet" class="rx-fleet">
          <section class="rx-block rx-tree">
            <header class="rx-block-title">regent tui <span>~/code/storefront</span></header>
            <div class="rx-term">
              <div class="t-dim">Regent fleet · Project storefront</div>
              <div class="rx-grid t-dim">
                <span>THREAD</span><span>ROLE</span><span>HARNESS</span><span>MODE</span
                ><span>STATE</span><span>SERVING</span>
              </div>
              <div class="t-dim">▾ storefront ({{ s.rows.length }})</div>
              <TransitionGroup name="rx-row">
                <div
                  v-for="r in s.rows"
                  :key="r.name"
                  class="rx-grid rx-row"
                  :class="{ sel: r.name === 'lead', pulse: r.name === 'lead' && s.selectPulse }"
                >
                  <span
                    ><i class="t-dim">{{ r.name === "lead" ? "› " : "  " }}</i
                    ><i>{{ "  ".repeat(r.depth) }}</i>{{ r.name }}</span
                  >
                  <span class="t-dim">{{ r.role }}</span>
                  <span
                    ><b :class="'g-' + r.harness">{{ GLYPH[r.harness] }}</b> {{ r.harness }}</span
                  >
                  <span :class="r.mode === 'attached' ? 't-brass' : 't-seal'">{{ r.mode }}</span>
                  <span :class="'st-' + r.state">{{ MARK[r.state] }} {{ r.state }}</span>
                  <span class="t-dim rx-serving">{{ r.serving }}</span>
                </div>
              </TransitionGroup>
              <div class="rx-foot t-dim">Attention: 0 open · ↑↓ move ⏎ open v peek q quit</div>
              <div class="rx-status">{{ s.status }}</div>
            </div>
          </section>
          <section class="rx-block rx-peek">
            <header class="rx-block-title">regent peek lead <span>~/code/storefront</span></header>
            <div class="rx-term">
              <div class="t-dim">
                Peeking at storefront/lead: {{ s.rows[0]?.state }}, pid 48213, 0 in inbox. Ctrl-C
                stops.
              </div>
              <TransitionGroup name="rx-line" tag="div" class="rx-feed">
                <div v-for="(l, i) in s.feed" :key="l.text + i" class="rx-feedline" :class="l.kind">
                  <span class="t-dim rx-time">{{ l.time ?? "" }}</span
                  ><span class="rx-feedtext">{{ l.text }}</span>
                </div>
              </TransitionGroup>
            </div>
          </section>
        </div>

        <section v-else key="tui" class="rx-block rx-tui">
          <header class="rx-block-title">
            <b class="g-claude">✳</b> Claude Code <span>~/code/storefront</span>
          </header>
          <div class="rx-term rx-cc">
            <div v-for="(l, i) in s.tui" :key="i" class="cc-line" :class="'cc-' + l.kind">
              <template v-if="l.kind === 'user'">&gt; {{ l.text }}</template>
              <template v-else-if="l.kind === 'tool'"><b>●</b> {{ l.text }}</template>
              <template v-else-if="l.kind === 'result'">⎿ {{ l.text }}</template>
              <template v-else><b class="t-paper">●</b> {{ l.text }}</template>
            </div>
            <div class="cc-input">&gt; {{ s.typing }}<span class="cc-caret" /></div>
            <div class="cc-hint t-dim">⏵⏵ auto mode on · ? for shortcuts</div>
          </div>
        </section>
      </Transition>
    </div>
  </figure>
</template>

<style scoped>
.rx {
  --rx-bg: #10141a;
  --rx-block: #141920;
  --rx-line: rgba(236, 232, 221, 0.08);
  --paper: #ece8dd;
  --mute: #8e929a;
  --seal: #8cc0a5;
  --brass: #d6b25e;
  margin: 0;
  width: 100%;
  border-radius: 12px;
  background: var(--rx-bg);
  border: 1px solid rgba(236, 232, 221, 0.1);
  box-shadow:
    0 1px 0 rgba(255, 255, 255, 0.04) inset,
    0 30px 80px -20px rgba(0, 0, 0, 0.65),
    0 8px 24px -8px rgba(0, 0, 0, 0.5);
  color: var(--paper);
  font-family: "DM Mono", ui-monospace, Menlo, monospace;
  font-size: 11.5px;
  line-height: 1.6;
  overflow: hidden;
  text-align: left;
}
.rx-chrome {
  display: flex;
  align-items: center;
  gap: 14px;
  height: 38px;
  padding: 0 12px;
  border-bottom: 1px solid var(--rx-line);
}
.rx-lights {
  display: flex;
  gap: 7px;
}
.rx-lights i {
  width: 11px;
  height: 11px;
  border-radius: 50%;
  background: #ff5f57;
}
.rx-lights i:nth-child(2) {
  background: #febc2e;
}
.rx-lights i:nth-child(3) {
  background: #28c840;
}
.rx-session {
  font-family: var(--rg-text, serif);
  color: var(--mute);
  font-size: 12px;
}
.rx-tabs {
  display: flex;
  gap: 4px;
  flex: 1;
  min-width: 0;
}
.rx-tab {
  padding: 3px 12px;
  border-radius: 6px;
  color: var(--mute);
  white-space: nowrap;
  transition:
    background 0.3s,
    color 0.3s;
}
.rx-tab.on {
  background: rgba(236, 232, 221, 0.08);
  color: var(--paper);
}
.rx-tab-claude.on {
  box-shadow: inset 0 -1.5px 0 var(--brass);
}
.rx-pause {
  font: inherit;
  color: var(--mute);
  background: none;
  border: 1px solid var(--rx-line);
  border-radius: 6px;
  padding: 1px 8px;
  cursor: pointer;
}
.rx-pause:hover {
  color: var(--paper);
}
.rx-pause:focus-visible {
  outline: 2px solid var(--brass);
  outline-offset: 2px;
}

.rx-body {
  height: 430px;
  padding: 8px;
}
.rx-fleet {
  display: grid;
  grid-template-rows: auto 1fr;
  gap: 8px;
  height: 100%;
}
.rx-block {
  background: var(--rx-block);
  border: 1px solid var(--rx-line);
  border-radius: 8px;
  overflow: hidden;
  min-height: 0;
}
.rx-tui {
  height: 100%;
}
.rx-block-title {
  padding: 5px 12px;
  border-bottom: 1px solid var(--rx-line);
  color: var(--paper);
  font-family: var(--rg-text, serif);
  font-size: 12px;
}
.rx-block-title span {
  color: var(--mute);
  margin-left: 4px;
}
.rx-term {
  padding: 8px 12px;
  white-space: pre;
  overflow: hidden;
}
.rx-grid {
  display: grid;
  grid-template-columns: 16ch 9ch 10ch 10ch 11ch minmax(0, 1fr);
  white-space: pre;
}
.rx-grid > span {
  overflow: hidden;
  text-overflow: ellipsis;
}
.rx-grid > span:first-child {
  padding-left: 2ch;
}
.rx-row > span:first-child {
  padding-left: 0;
}
.rx-row i {
  font-style: normal;
}
.rx-row.sel {
  background: rgba(236, 232, 221, 0.05);
}
.rx-row.pulse {
  animation: rx-pulse 0.6s ease-out;
}
@keyframes rx-pulse {
  0% {
    background: rgba(214, 178, 94, 0.35);
  }
  100% {
    background: rgba(236, 232, 221, 0.05);
  }
}
.rx-foot {
  margin-top: 6px;
}
.rx-status {
  min-height: 1.6em;
  color: var(--paper);
}
.rx-feed {
  display: flex;
  flex-direction: column;
}
.rx-feedline {
  display: grid;
  grid-template-columns: 9ch minmax(0, 1fr);
}
.rx-feedtext {
  overflow: hidden;
  text-overflow: ellipsis;
}
.rx-feedline.done .rx-feedtext {
  color: var(--mute);
}
.rx-feedline.reply .rx-feedtext {
  color: var(--seal);
}
.rx-feedline.turn .rx-feedtext {
  color: var(--paper);
}

.rx-cc {
  display: flex;
  flex-direction: column;
  height: calc(100% - 29px);
  white-space: normal;
}
.cc-line {
  white-space: pre;
  overflow: hidden;
  text-overflow: ellipsis;
}
.cc-tool b {
  color: #6cc28b;
  font-weight: 400;
}
.cc-result {
  color: var(--mute);
  padding-left: 2ch;
}
.cc-user {
  color: var(--mute);
  margin-top: 4px;
}
.cc-say {
  margin-top: 4px;
}
.cc-tool {
  margin-top: 4px;
}
.cc-input {
  margin-top: auto;
  border: 1px solid rgba(236, 232, 221, 0.22);
  border-radius: 6px;
  padding: 4px 10px;
}
.cc-caret {
  display: inline-block;
  width: 0.6em;
  height: 1.1em;
  vertical-align: -0.2em;
  background: var(--paper);
  animation: cc-blink 1s steps(1) infinite;
}
@keyframes cc-blink {
  50% {
    opacity: 0;
  }
}
.cc-hint {
  padding: 2px 10px 0;
}

.t-dim {
  color: var(--mute);
}
.t-paper {
  color: var(--paper);
}
.t-seal {
  color: var(--seal);
}
.t-brass {
  color: var(--brass);
}
.st-working {
  color: var(--paper);
}
.st-waiting {
  color: var(--brass);
}
.st-idle {
  color: var(--mute);
}
.g-claude {
  color: #d97757;
  font-weight: 400;
}
.g-codex {
  color: #a7b4ff;
  font-weight: 400;
}
.g-pi {
  color: #c9a2e8;
  font-weight: 400;
}

.rx-view-enter-active,
.rx-view-leave-active {
  transition:
    opacity 0.28s ease,
    transform 0.28s ease;
}
.rx-view-enter-from {
  opacity: 0;
  transform: translateY(10px) scale(0.99);
}
.rx-view-leave-to {
  opacity: 0;
  transform: translateY(-6px) scale(0.995);
}
.rx-tab-enter-active,
.rx-tab-leave-active {
  transition:
    opacity 0.25s,
    transform 0.25s;
}
.rx-tab-enter-from,
.rx-tab-leave-to {
  opacity: 0;
  transform: translateX(-8px);
}
.rx-row-enter-active {
  transition:
    opacity 0.4s,
    background 1.2s;
}
.rx-row-enter-from {
  opacity: 0;
  background: rgba(140, 192, 165, 0.25);
}
.rx-line-enter-active {
  transition: opacity 0.3s;
}
.rx-line-enter-from {
  opacity: 0;
}
.rx-line-leave-active {
  display: none;
}

@media (max-width: 720px) {
  .rx {
    font-size: 9.5px;
  }
  .rx-body {
    height: 360px;
  }
  .rx-grid {
    grid-template-columns: 14ch 0 9ch 9ch 10ch 0;
  }
}
@media (prefers-reduced-motion: reduce) {
  .rx *,
  .rx *::before {
    animation: none !important;
    transition: none !important;
  }
}
</style>
