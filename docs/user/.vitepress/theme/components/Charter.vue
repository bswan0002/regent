<script setup lang="ts">
// The landing page's opening, laid out like letters patent: a large first
// line, the terms, and the seal pressed over the rule that closes it.
// Copy comes from `charter` in index.md's frontmatter.
import { computed } from "vue";
import { useData, withBase } from "vitepress";
import Seal from "./Seal.vue";

interface Action {
  text: string;
  link: string;
  theme?: "brand" | "alt";
}

const { frontmatter } = useData();
const charter = computed(
  () =>
    frontmatter.value.charter as {
      title: string;
      lede: string;
      actions?: Action[];
    },
);
</script>

<template>
  <header class="rg-charter">
    <div class="rg-charter-body">
      <h1 class="rg-charter-title">{{ charter.title }}</h1>
      <p class="rg-charter-lede">{{ charter.lede }}</p>
      <div v-if="charter.actions" class="rg-charter-actions">
        <a
          v-for="action in charter.actions"
          :key="action.link"
          class="rg-action"
          :class="action.theme === 'brand' ? 'rg-action-brand' : 'rg-action-alt'"
          :href="withBase(action.link)"
          >{{ action.text }}</a
        >
      </div>
    </div>
    <div class="rg-charter-close">
      <span class="rg-rule" />
      <Seal />
      <span class="rg-rule rg-rule-tail" />
    </div>
  </header>
</template>
