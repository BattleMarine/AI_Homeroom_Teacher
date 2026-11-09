import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { LlmChat } from "../features/llm-chat/LlmChat";
import "./app.css";
import { Homeroom } from "../features/homeroom/Homeroom";
import { SourcePlans } from "../features/learning-list/SourcePlans";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    {new URLSearchParams(window.location.search).get("view") === "lists" ? <SourcePlans /> : new URLSearchParams(window.location.search).get("view") === "demo" ? <><p role="status">기존 데모: 사전 정의된 추천 흐름을 보여줍니다. 현재 공통 후보 추천은 직접 목록 계획에서 이용할 수 있습니다.</p><a href="/?view=lists">공통 후보 추천 보기</a><App /></> :
      new URLSearchParams(window.location.search).get("view") === "llm" ? <LlmChat /> : <><nav aria-label="직접 목록"><a href="/?view=lists">직접 목록 계획</a></nav><Homeroom /></>}
  </StrictMode>,
);
