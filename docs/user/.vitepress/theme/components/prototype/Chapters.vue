<script setup lang="ts">
// PROTOTYPE (landing hero): the three pillars as the loop's chapter markers.
// The one that is playing is lit; a click jumps the loop to it.
import { withBase } from "vitepress";

defineProps<{ step: number; layout: "row" | "column" }>();
defineEmits<{ seek: [n: number] }>();

const chapters = [
  {
    steps: [0],
    title: "Keeps running",
    body: "A Thread works with no window open and keeps its conversation across restarts.",
    link: "/concepts/threads-and-modes",
  },
  {
    steps: [1],
    title: "Delegates across harnesses",
    body: "A Claude Thread hands a review to Codex and gets the Reply back.",
    link: "/concepts/messages-and-delegation",
  },
  {
    steps: [2, 3],
    title: "Opens in its native TUI",
    body: "Attach opens Claude Code, pi, or Codex in Rex with the whole conversation. Close it, and the Thread carries on Headless.",
    link: "/concepts/harnesses",
  },
];
</script>

<template>
  <ol class="ch" :class="'ch-' + layout">
    <li
      v-for="c in chapters"
      :key="c.title"
      :class="{ on: c.steps.includes(step), attach: c.steps.includes(2) }"
    >
      <button type="button" class="ch-title" @click="$emit('seek', c.steps[0])">
        {{ c.title }}
      </button>
      <p v-if="layout === 'column'" class="ch-body">
        {{ c.body }} <a :href="withBase(c.link)">Read more</a>
      </p>
      <span class="ch-track" aria-hidden="true" />
    </li>
  </ol>
</template>

<style scoped>
.ch {
  list-style: none;
  margin: 0;
  padding: 0;
  --paper: #ece8dd;
  --mute: #8e929a;
  --seal: #8cc0a5;
  --brass: #d6b25e;
}
.ch li {
  position: relative;
  margin: 0;
}
.ch-title {
  font: inherit;
  font-family: var(--rg-text, serif);
  color: var(--mute);
  background: none;
  border: 0;
  padding: 0;
  cursor: pointer;
  text-align: left;
  transition: color 0.3s;
}
.ch li.on .ch-title {
  color: var(--paper);
}
.ch-title:focus-visible {
  outline: 2px solid var(--brass);
  outline-offset: 4px;
  border-radius: 2px;
}
.ch-track {
  position: absolute;
  background: rgba(236, 232, 221, 0.14);
  transition: background 0.3s;
}
.ch li.on .ch-track {
  background: var(--seal);
}
.ch li.on.attach .ch-track {
  background: var(--brass);
}

/* Row: three captions under the window, each over a hairline that lights. */
.ch-row {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 20px;
}
.ch-row li {
  padding-top: 12px;
}
.ch-row .ch-title {
  font-size: 15px;
}
.ch-row .ch-track {
  top: 0;
  left: 0;
  right: 0;
  height: 2px;
}

/* Column: a chapter list beside the window, with a rule down its left. */
.ch-column {
  display: flex;
  flex-direction: column;
  gap: 28px;
}
.ch-column li {
  padding-left: 20px;
}
.ch-column .ch-title {
  font-family: var(--rg-display, serif);
  font-size: 20px;
  line-height: 1.3;
}
.ch-column .ch-track {
  top: 4px;
  bottom: 4px;
  left: 0;
  width: 2px;
}
.ch-body {
  margin: 6px 0 0;
  color: var(--mute);
  font-family: var(--rg-text, serif);
  font-size: 15px;
  line-height: 1.55;
  max-width: 34ch;
}
.ch li.on .ch-body {
  color: #c2beb2;
}
.ch-body a {
  color: var(--paper);
  text-decoration: underline;
  text-underline-offset: 3px;
  text-decoration-color: rgba(236, 232, 221, 0.35);
}

@media (max-width: 720px) {
  .ch-row {
    grid-template-columns: 1fr;
    gap: 10px;
  }
}
</style>
