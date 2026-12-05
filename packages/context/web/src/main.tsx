import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import { ContextApp } from "./ContextApp.tsx";
import { ToastProvider } from "./lib/toast.tsx";
import "./styles.css";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <BrowserRouter>
      <ToastProvider>
        <ContextApp />
      </ToastProvider>
    </BrowserRouter>
  </StrictMode>,
);
