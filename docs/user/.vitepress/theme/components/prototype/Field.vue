<script setup lang="ts">
// PROTOTYPE (landing hero): the green field the Rex window sits on, engraved
// with guilloche lines like a charter or a banknote. The seal's identity lives
// here, behind the product, instead of as an ornament on the page.
function wave(i: number, n: number, flip: boolean) {
  const pts: string[] = [];
  for (let x = -20; x <= 1220; x += 10) {
    const k = i - n / 2;
    const y =
      400 +
      k * 13 +
      70 * Math.sin(x / 190 + i * 0.21 + (flip ? 2.1 : 0)) +
      22 * Math.sin(x / 61 - i * 0.37) * (flip ? -1 : 1);
    pts.push(`${x},${y.toFixed(1)}`);
  }
  return "M" + pts.join("L");
}
const N = 44;
const a = Array.from({ length: N }, (_, i) => wave(i, N, false));
const b = Array.from({ length: N }, (_, i) => wave(i, N, true));
</script>

<template>
  <div class="field" aria-hidden="true">
    <svg viewBox="0 0 1200 800" preserveAspectRatio="xMidYMid slice">
      <g class="field-a">
        <path v-for="(d, i) in a" :key="'a' + i" :d="d" />
      </g>
      <g class="field-b">
        <path v-for="(d, i) in b" :key="'b' + i" :d="d" />
      </g>
    </svg>
  </div>
</template>

<style scoped>
.field {
  position: absolute;
  inset: 0;
  background:
    radial-gradient(120% 90% at 20% 0%, #2a5546 0%, rgba(42, 85, 70, 0) 60%),
    radial-gradient(90% 80% at 100% 100%, #1b3c33 0%, rgba(27, 60, 51, 0) 70%), #0e2b24;
  overflow: hidden;
}
svg {
  width: 100%;
  height: 100%;
  -webkit-mask-image: radial-gradient(90% 80% at 55% 45%, #000 30%, transparent 100%);
  mask-image: radial-gradient(90% 80% at 55% 45%, #000 30%, transparent 100%);
}
path {
  fill: none;
  stroke-width: 0.6;
  vector-effect: non-scaling-stroke;
}
.field-a path {
  stroke: rgba(236, 232, 221, 0.13);
}
.field-b path {
  stroke: rgba(140, 192, 165, 0.13);
}
</style>
