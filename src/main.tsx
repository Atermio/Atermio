import ReactDOM from "react-dom/client";
import { invoke } from "@tauri-apps/api/core";
import App from "./App";

invoke('log_debug', { msg: '[FRONTEND STARTUP] React main.tsx executed successfully!' }).catch(() => {});

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <App />
);
