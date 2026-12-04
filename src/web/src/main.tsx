import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "@fontsource/barlow/400.css";
import "@fontsource/barlow/500.css";
import "@fontsource/barlow/600.css";
import "@fontsource/barlow/700.css";
import "./styles.css";
import { App } from "./App.tsx";

// 主题：跟随系统 / 浅色 / 深色，存在本机
const saved = localStorage.getItem("yq_theme");
if (saved === "light" || saved === "dark") document.documentElement.dataset.theme = saved;

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
