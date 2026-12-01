<script setup lang="ts">
// The landing page's three points, in the order they happen: you leave,
// the work goes on, you come back. Copy comes from `articles` in index.md.
import { computed } from "vue";
import { useData } from "vitepress";

const { frontmatter } = useData();
const articles = computed(() => frontmatter.value.articles as { title: string; details: string }[]);
</script>

<template>
  <ol class="rg-articles">
    <li v-for="article in articles" :key="article.title" class="rg-article">
      <h2 class="rg-article-title">{{ article.title }}</h2>
      <p class="rg-article-details">{{ article.details }}</p>
    </li>
  </ol>
</template>
