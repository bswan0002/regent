<script setup lang="ts">
import DefaultTheme from "vitepress/theme-without-fonts";
import Articles from "./components/Articles.vue";
import Charter from "./components/Charter.vue";
import Seal from "./components/Seal.vue";

const { Layout } = DefaultTheme;
</script>

<template>
  <Layout>
    <template #home-hero-before>
      <Charter />
    </template>
    <template #home-features-before>
      <Articles />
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
