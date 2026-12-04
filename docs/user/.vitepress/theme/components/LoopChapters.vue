<script setup lang="ts">
// The three things the Rex window's loop shows, as its chapter markers. The
// chapter that is playing is lit: green while the Thread runs on its own, brass
// once you step in. A click jumps the loop to that chapter.
defineProps<{ step: number }>();
defineEmits<{ seek: [step: number] }>();

const chapters = [
  { steps: [0], title: "Keeps running" },
  { steps: [1], title: "Delegates across harnesses" },
  { steps: [2, 3], title: "Opens in its native TUI" },
];
</script>

<template>
  <ol class="rg-chapters">
    <li
      v-for="c in chapters"
      :key="c.title"
      :class="{ on: c.steps.includes(step), attach: c.steps.includes(2) }"
    >
      <button
        type="button"
        :aria-current="c.steps.includes(step) ? 'step' : undefined"
        @click="$emit('seek', c.steps[0])"
      >
        {{ c.title }}
      </button>
    </li>
  </ol>
</template>

<style scoped>
.rg-chapters {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 20px;
  margin: 0;
  padding: 0;
  list-style: none;
}
li {
  margin: 0;
  padding-top: 12px;
  border-top: 2px solid rgba(236, 232, 221, 0.14);
  transition: border-color 0.3s;
}
li.on {
  border-top-color: #8cc0a5;
}
li.on.attach {
  border-top-color: #d6b25e;
}
button {
  padding: 0;
  font-family: var(--rg-text);
  font-size: 15px;
  text-align: left;
  color: #8e929a;
  background: none;
  border: 0;
  cursor: pointer;
  transition: color 0.3s;
}
li.on button,
button:hover {
  color: #ece8dd;
}
button:focus-visible {
  border-radius: 2px;
  outline: 2px solid #d6b25e;
  outline-offset: 4px;
}

@media (max-width: 720px) {
  .rg-chapters {
    grid-template-columns: 1fr;
    gap: 10px;
  }
}
</style>
