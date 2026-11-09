import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { LlmChat } from "../features/llm-chat/LlmChat";
import "./app.css";
import { Homeroom } from "../features/homeroom/Homeroom";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    {new URLSearchParams(window.location.search).get("view") === "demo" ? <App /> :
      new URLSearchParams(window.location.search).get("view") === "llm" ? <LlmChat /> : <Homeroom />}
  </StrictMode>,
);
