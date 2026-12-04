<script setup lang="ts">
// PROTOTYPE (landing hero). Three structurally different heroes around one
// live Rex window, switchable with ?variant=A|B|C and the bar at the bottom.
//   A  Split: copy in a dark column, the window on the engraved field.
//   B  Stage: copy inside the field, the window bleeding off its bottom edge.
//   C  Chapters: plain headline, the window beside a list of the three pillars.
// Throwaway: the winner is rebuilt properly in Charter.vue; the rest stays on
// the prototype/landing-hero branch.
import { computed, onMounted, ref } from "vue";
import { useData, withBase } from "vitepress";
import RexLoop from "./RexLoop.vue";
import Field from "./Field.vue";
import Chapters from "./Chapters.vue";
import PrototypeSwitcher from "./PrototypeSwitcher.vue";

const { frontmatter } = useData();
const charter = computed(
  () =>
    frontmatter.value.charter as {
      title: string;
      lede: string;
      actions?: { text: string; link: string; theme?: string }[];
    },
);

const VARIANTS = [
  { key: "A", name: "Split" },
  { key: "B", name: "Stage" },
  { key: "C", name: "Chapters" },
];
const variant = ref("A");
onMounted(() => {
  const v = new URLSearchParams(location.search).get("variant");
  if (v && VARIANTS.some((x) => x.key === v)) variant.value = v;
});

const step = ref(0);
const loop = ref<InstanceType<typeof RexLoop> | null>(null);
const seek = (n: number) => loop.value?.seek(n);
</script>

<template>
  <div class="ph" :class="'ph-' + variant">
    <!-- A: Split -->
    <section v-if="variant === 'A'" class="a">
      <div class="a-copy">
        <img class="seal" :src="withBase('/favicon.svg')" alt="" />
        <div>
          <h1 class="headline">{{ charter.title }}</h1>
          <p class="lede">{{ charter.lede }}</p>
          <div class="actions">
            <a
              v-for="x in charter.actions"
              :key="x.link"
              :class="x.theme === 'brand' ? 'btn' : 'btn-alt'"
              :href="withBase(x.link)"
              >{{ x.text }}</a
            >
          </div>
        </div>
      </div>
      <div class="a-stage">
        <Field />
        <div class="a-window">
          <RexLoop ref="loop" @step="step = $event" />
          <Chapters :step="step" layout="row" @seek="seek" />
        </div>
      </div>
    </section>

    <!-- B: Stage -->
    <section v-else-if="variant === 'B'" class="b">
      <div class="b-stage">
        <Field />
        <div class="b-copy">
          <h1 class="headline">{{ charter.title }}</h1>
          <p class="lede">{{ charter.lede }}</p>
          <div class="actions">
            <a
              v-for="x in charter.actions"
              :key="x.link"
              :class="x.theme === 'brand' ? 'btn' : 'btn-alt'"
              :href="withBase(x.link)"
              >{{ x.text }}</a
            >
          </div>
        </div>
        <div class="b-window">
          <RexLoop ref="loop" @step="step = $event" />
        </div>
      </div>
      <div class="b-chapters">
        <Chapters :step="step" layout="row" @seek="seek" />
      </div>
    </section>

    <!-- C: Chapters -->
    <section v-else class="c">
      <div class="c-copy">
        <h1 class="headline">{{ charter.title }}</h1>
        <p class="lede">{{ charter.lede }}</p>
        <div class="actions">
          <a
            v-for="x in charter.actions"
            :key="x.link"
            :class="x.theme === 'brand' ? 'btn' : 'btn-alt'"
            :href="withBase(x.link)"
            >{{ x.text }}</a
          >
        </div>
      </div>
      <div class="c-grid">
        <div class="c-stage">
          <Field />
          <div class="c-window"><RexLoop ref="loop" @step="step = $event" /></div>
        </div>
        <Chapters :step="step" layout="column" @seek="seek" />
      </div>
    </section>

    <PrototypeSwitcher v-model="variant" :variants="VARIANTS" />
  </div>
</template>

<style scoped>
.ph {
  --ink: #151a21;
  --paper: #ece8dd;
  --mute: #8e929a;
  --seal: #8cc0a5;
  --brass: #d6b25e;
  background: var(--ink);
  color: var(--paper);
  padding: 16px;
}

.headline {
  margin: 0;
  font-family: var(--rg-display, serif);
  font-weight: 400;
  font-size: clamp(2.3rem, 3.9vw, 3.5rem);
  line-height: 1.08;
  letter-spacing: -0.015em;
  color: var(--paper);
  text-wrap: balance;
}
.lede {
  margin: 20px 0 0;
  font-family: var(--rg-text, serif);
  font-size: clamp(1.1rem, 1.4vw, 1.3rem);
  line-height: 1.5;
  color: var(--mute);
  max-width: 38ch;
  text-wrap: pretty;
}
.actions {
  display: flex;
  gap: 10px;
  margin-top: 32px;
}
.btn,
.btn-alt {
  font-family: var(--rg-text, serif);
  font-size: 16px;
  padding: 10px 20px;
  border-radius: 999px;
  text-decoration: none;
  transition:
    background 0.2s,
    color 0.2s;
}
.btn {
  background: var(--paper);
  color: var(--ink);
}
.btn:hover {
  background: #fff;
}
.btn-alt {
  color: var(--paper);
  background: rgba(236, 232, 221, 0.08);
}
.btn-alt:hover {
  background: rgba(236, 232, 221, 0.14);
}
.btn:focus-visible,
.btn-alt:focus-visible {
  outline: 2px solid var(--brass);
  outline-offset: 3px;
}

/* A: Split */
.a {
  display: grid;
  grid-template-columns: minmax(380px, 0.85fr) 2fr;
  gap: 12px;
  min-height: min(86vh, 860px);
}
.a-copy {
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  padding: 40px 36px 44px;
  border-radius: 20px;
  background: #1a1f27;
}
.a-copy .headline {
  font-size: clamp(2.2rem, 3.1vw, 2.9rem);
}
.seal {
  width: 56px;
  height: 56px;
}
.a-stage {
  position: relative;
  border-radius: 20px;
  overflow: hidden;
  display: grid;
  place-items: center;
  padding: 48px;
}
.a-window {
  position: relative;
  width: min(100%, 880px);
  display: grid;
  gap: 22px;
}

/* B: Stage */
.b-stage {
  position: relative;
  border-radius: 24px;
  overflow: hidden;
  padding: 56px 64px 0;
  display: grid;
  grid-template-columns: minmax(0, 1fr);
}
.b-copy {
  position: relative;
  max-width: 760px;
}
.b-copy .lede {
  color: #b9c2bb;
  max-width: 46ch;
}
.b-copy .headline {
  font-size: clamp(2.6rem, 5vw, 4.4rem);
}
.b-window {
  position: relative;
  width: min(100%, 1000px);
  margin: 36px 0 -60px auto;
}
.b-chapters {
  max-width: 1000px;
  margin: 0 64px 0 auto;
  padding: 88px 0 24px;
}

/* C: Chapters */
.c {
  max-width: 1200px;
  margin: 0 auto;
  padding: 56px 16px 24px;
}
.c-copy {
  max-width: 820px;
}
.c-copy .lede {
  max-width: 52ch;
}
.c-grid {
  margin-top: 56px;
  display: grid;
  grid-template-columns: minmax(0, 2.3fr) minmax(240px, 1fr);
  gap: 48px;
  align-items: center;
}
.c-stage {
  position: relative;
  border-radius: 18px;
  overflow: hidden;
  padding: 40px;
}
.c-window {
  position: relative;
}

@media (max-width: 960px) {
  .a {
    grid-template-columns: 1fr;
  }
  .a-copy {
    gap: 40px;
  }
  .a-stage,
  .c-stage {
    padding: 16px;
  }
  .b-stage {
    padding: 40px 20px 0;
  }
  .b-chapters {
    margin: 0 20px;
  }
  .c-grid {
    grid-template-columns: 1fr;
  }
}
</style>
