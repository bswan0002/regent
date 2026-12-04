<script setup lang="ts">
import DefaultTheme from "vitepress/theme-without-fonts";
import HeroPrototype from "./components/prototype/HeroPrototype.vue";
import Seal from "./components/Seal.vue";

const { Layout } = DefaultTheme;
</script>

<template>
  <Layout>
    <template #home-hero-before>
      <HeroPrototype />
    </template>
    <template #doc-footer-before>
      <div class="rg-signoff">
        <span class="rg-rule" />
        <Seal />
        <span class="rg-rule" />
      </div>
    </template>
  </Layout>
</template>
