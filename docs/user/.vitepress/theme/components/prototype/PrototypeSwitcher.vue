<script setup lang="ts">
// PROTOTYPE: the floating variant switcher. Arrows or ←/→ cycle variants and
// keep ?variant= in the URL. Shown only in `vitepress dev`.
import { computed, onBeforeUnmount, onMounted } from "vue";

const props = defineProps<{ variants: { key: string; name: string }[] }>();
const model = defineModel<string>({ required: true });
const dev = import.meta.env.DEV;

const index = computed(() => props.variants.findIndex((v) => v.key === model.value));
const current = computed(() => props.variants[index.value]);

function go(delta: number) {
  const n = props.variants.length;
  const v = props.variants[(index.value + delta + n) % n];
  model.value = v.key;
  const url = new URL(location.href);
  url.searchParams.set("variant", v.key);
  history.replaceState(history.state, "", url);
}
function onKey(e: KeyboardEvent) {
  const t = e.target as HTMLElement;
  if (t.closest("input, textarea, [contenteditable]")) return;
  if (e.key === "ArrowLeft") go(-1);
  if (e.key === "ArrowRight") go(1);
}
onMounted(() => window.addEventListener("keydown", onKey));
onBeforeUnmount(() => window.removeEventListener("keydown", onKey));
</script>

<template>
  <div v-if="dev" class="sw" role="toolbar" aria-label="Prototype variant">
    <button type="button" aria-label="Previous variant" @click="go(-1)">‹</button>
    <span>{{ current?.key }} ({{ current?.name }})</span>
    <button type="button" aria-label="Next variant" @click="go(1)">›</button>
  </div>
</template>

<style scoped>
.sw {
  position: fixed;
  bottom: 20px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 100;
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 6px 8px;
  border-radius: 999px;
  background: #ff3d7f;
  color: #fff;
  font:
    600 13px/1 system-ui,
    sans-serif;
  box-shadow: 0 6px 24px rgba(0, 0, 0, 0.4);
}
button {
  all: unset;
  cursor: pointer;
  width: 26px;
  height: 26px;
  display: grid;
  place-items: center;
  border-radius: 50%;
  background: rgba(255, 255, 255, 0.2);
  font-size: 18px;
}
button:focus-visible {
  outline: 2px solid #fff;
}
</style>
