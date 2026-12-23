import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./app/index.ts";
import { ErrorBoundary } from "./ui-kit/index.ts";
import "./ui-kit/index.ts";

// main.tsx 仅负责挂载；界面组合在 app/App.tsx。
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </StrictMode>,
);
