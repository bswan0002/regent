<script setup lang="ts">
// The landing page, all of it: the copy in a column on the left, and on the
// engraved field a Rex window that plays what the copy says. It fills a laptop
// screen below the nav. Copy comes from `landing` in index.md's frontmatter.
import { computed, ref } from "vue";
import { useData, withBase } from "vitepress";
import EngravedField from "./EngravedField.vue";
import LoopChapters from "./LoopChapters.vue";
import RexLoop from "./RexLoop.vue";
import Seal from "./Seal.vue";

interface Action {
  text: string;
  link: string;
  theme?: "brand" | "alt";
}

const { frontmatter } = useData();
const hero = computed(
  () => frontmatter.value.landing as { title: string; lede: string; actions?: Action[] },
);

const step = ref(0);
const loop = ref<InstanceType<typeof RexLoop> | null>(null);
</script>

<template>
  <section class="rg-hero">
    <div class="rg-hero-copy">
      <Seal />
      <div>
        <h1 class="rg-hero-title">{{ hero.title }}</h1>
        <p class="rg-hero-lede">{{ hero.lede }}</p>
        <div v-if="hero.actions" class="rg-hero-actions">
          <a
            v-for="action in hero.actions"
            :key="action.link"
            class="rg-pill"
            :class="{ 'rg-pill-brand': action.theme === 'brand' }"
            :href="withBase(action.link)"
            >{{ action.text }}</a
          >
        </div>
      </div>
    </div>
    <div class="rg-hero-stage">
      <EngravedField />
      <div class="rg-hero-window">
        <RexLoop ref="loop" @step="step = $event" />
        <LoopChapters :step="step" @seek="loop?.seek($event)" />
      </div>
    </div>
  </section>
</template>

<style scoped>
.rg-hero {
  box-sizing: border-box;
  display: grid;
  grid-template-columns: minmax(380px, 0.85fr) 2fr;
  gap: 12px;
  height: calc(100svh - var(--vp-nav-height));
  min-height: 660px;
  max-height: 980px;
  padding: 16px;
}

.rg-hero-copy {
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  padding: 40px 36px 44px;
  border-radius: 20px;
  background: var(--rg-folio);
}
.rg-hero-copy :deep(.rg-seal) {
  width: 56px;
  height: 56px;
}

.rg-hero-title {
  margin: 0;
  font-family: var(--rg-display);
  font-size: clamp(2.2rem, 3.1vw, 2.9rem);
  font-weight: 400;
  line-height: 1.08;
  letter-spacing: -0.015em;
  color: var(--rg-ink);
  text-wrap: balance;
}
.rg-hero-lede {
  max-width: 38ch;
  margin: 20px 0 0;
  font-size: clamp(1.1rem, 1.4vw, 1.3rem);
  line-height: 1.5;
  color: var(--rg-ink-3);
  text-wrap: pretty;
}
.rg-hero-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  margin-top: 32px;
}
.rg-pill {
  padding: 10px 20px;
  font-size: 16px;
  color: var(--rg-ink);
  text-decoration: none;
  background: color-mix(in srgb, var(--rg-ink) 8%, transparent);
  border-radius: 999px;
  transition: background 0.2s;
}
.rg-pill:hover {
  background: color-mix(in srgb, var(--rg-ink) 14%, transparent);
}
.rg-pill-brand {
  color: var(--rg-paper);
  background: var(--rg-ink);
}
.rg-pill-brand:hover {
  background: color-mix(in srgb, var(--rg-ink) 86%, var(--rg-paper));
}
.rg-pill:focus-visible {
  outline: 2px solid var(--rg-seal);
  outline-offset: 3px;
}

.rg-hero-stage {
  position: relative;
  display: grid;
  place-items: center;
  padding: 40px 48px;
  overflow: hidden;
  border-radius: 20px;
}
.rg-hero-window {
  position: relative;
  display: grid;
  gap: 22px;
  width: min(100%, 880px);
}

@media (max-width: 960px) {
  .rg-hero {
    grid-template-columns: 1fr;
    height: auto;
    min-height: 0;
    max-height: none;
  }
  .rg-hero-copy {
    gap: 40px;
    padding: 32px 24px 36px;
  }
  .rg-hero-stage {
    padding: 16px;
  }
}
</style>
