import type { Theme } from "vitepress";
import DefaultTheme from "vitepress/theme-without-fonts";

import "@fontsource/libre-baskerville/400.css";
import "@fontsource/libre-baskerville/600.css";
import "@fontsource-variable/source-serif-4/opsz.css";
import "@fontsource-variable/source-serif-4/opsz-italic.css";
import "@fontsource/dm-mono/400.css";
import "@fontsource/dm-mono/500.css";
import "./style.css";

import Layout from "./Layout.vue";

export default {
  extends: DefaultTheme,
  Layout,
} satisfies Theme;
