<script setup lang="ts">
import DefaultTheme from "vitepress/theme-without-fonts";
import Hero from "./components/Hero.vue";
import Seal from "./components/Seal.vue";

const { Layout } = DefaultTheme;
</script>

<template>
  <Layout>
    <template #home-hero-before>
      <Hero />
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
