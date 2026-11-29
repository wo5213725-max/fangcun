import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, HashRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import App, { DesktopBootstrapRecovery } from "./App";
import { bootTheme } from "./lib/appearance";
import { initializeDesktopBootstrap } from "./lib/desktop";
import "./styles/themes.css";
import "./styles.css";
import "./styles/mobile-v2.css";

bootTheme();

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 15_000,
      retry: 1,
      refetchOnWindowFocus: true,
    },
    mutations: { retry: false },
  },
});

const Router = window.location.protocol === "file:" ? HashRouter : BrowserRouter;
const root = createRoot(document.getElementById("root")!);

async function start(): Promise<void> {
  const bootstrap = await initializeDesktopBootstrap();
  if (bootstrap.state === "failed") {
    root.render(<StrictMode><DesktopBootstrapRecovery failure={bootstrap} /></StrictMode>);
    return;
  }
  if ("serviceWorker" in navigator && import.meta.env.PROD && window.location.protocol !== "file:") {
    const registerServiceWorker = () => {
      void navigator.serviceWorker.register("/sw.js").then((reg) => {
        void reg.update().catch(() => undefined);
      }).catch(() => undefined);
    };
    if (document.readyState === "complete") registerServiceWorker();
    else window.addEventListener("load", registerServiceWorker, { once: true });
  }
  root.render(
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <Router>
          <App />
        </Router>
      </QueryClientProvider>
    </StrictMode>,
  );
}

void start();
