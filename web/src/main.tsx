import ReactDOM from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import App from "./App";
import { WalletProvider } from "./lib/WalletContext";
import "./index.css";

window.addEventListener("vite:preloadError", () => {
  // A tab can still be running a bundle whose lazy chunks disappeared after a deploy.
  const reloadKey = "igit:preload-reload";
  try {
    if (sessionStorage.getItem(reloadKey) === import.meta.url) return;
    sessionStorage.setItem(reloadKey, import.meta.url);
  } catch {
    return;
  }
  window.location.reload();
});

// no StrictMode: its double-mounted effects race lightning-fs' file locks
// during pack indexing (AbortError: Lock broken by another request)
const app = (
  <BrowserRouter>
    <WalletProvider>
      <App />
    </WalletProvider>
  </BrowserRouter>
);
const root = document.getElementById("root")!;
if (root.hasAttribute("data-prerendered") && location.pathname === "/") {
  ReactDOM.hydrateRoot(root, app);
} else {
  root.replaceChildren();
  ReactDOM.createRoot(root).render(app);
  root.removeAttribute("data-prerendered");
}
