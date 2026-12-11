import "./utils/browserPolyfill";
import ReactDOM from "react-dom/client";
import { invoke } from "@tauri-apps/api/core";
import App from "./App";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { ignoreNonFatal } from './utils/errorHandling';
import { installBrowserShortcutGuard } from './utils/browserShortcutGuard';

installBrowserShortcutGuard();

invoke('log_debug', { msg: '[FRONTEND STARTUP] React main.tsx executed successfully!' }).catch(ignoreNonFatal('main'));

// Global error handlers to capture unhandled JS errors and promise rejections into debug log
window.addEventListener('error', (event) => {
  const msg = `[FRONTEND GLOBAL ERROR] ${event.message} at ${event.filename}:${event.lineno}:${event.colno}\nError: ${event.error?.stack || event.error}`;
  console.error(msg);
  invoke('log_debug', { msg }).catch(ignoreNonFatal('main'));
});

window.addEventListener('unhandledrejection', (event) => {
  const msg = `[FRONTEND UNHANDLED REJECTION] Reason: ${event.reason?.stack || event.reason}`;
  console.error(msg);
  invoke('log_debug', { msg }).catch(ignoreNonFatal('main'));
});

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <ErrorBoundary>
    <App />
  </ErrorBoundary>
);
