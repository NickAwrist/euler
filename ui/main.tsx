import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import App from "./App";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { UserPreferencesGate } from "./components/UserPreferencesGate";
import { initializeNavigation } from "./lib/navigation";

initializeNavigation();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ErrorBoundary>
      <UserPreferencesGate>
        <App />
      </UserPreferencesGate>
    </ErrorBoundary>
  </StrictMode>,
);
