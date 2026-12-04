# AITerminal Agent Development & Architectural Guidelines

This document serves as the supreme development and architectural specification for the **AITerminal** project. All AI assistants and human developers contributing, refactoring, or debugging code in this repository must strictly adhere to the following standards.

---

## 1. Internationalization & Localization (i18n & Localization)

1. **Zero Hardcoded User-Facing Text**:
   - All user-facing text in frontend components (including dialog titles, buttons, placeholders, form labels, error messages, menus, tooltips, etc.) **must never** be written as hardcoded Chinese or English strings.
   - All text must be retrieved using `t('key')` from `useI18n` or `useLanguageStore`.
2. **Synchronized Bilingual Dictionary Updates**:
   - Any new translation keys must be added in pairs to both `zh-CN` and `en-US` dictionaries in `src/utils/i18n.ts`, ensuring identical keys and semantic alignment.
3. **Dynamic AI Module Localization**:
   - When invoking Rust backend commands (`ask_ai`, `review_command_execution`), the current frontend language setting (`zh-CN` or `en-US`) must be passed as the `language` argument.
   - Prompt generation logic in Rust must dynamically assemble prompts according to the `language` parameter:
     - For `en-US` (or languages starting with `en`), the system prompt, analysis explanations, and metrics table headers (`["Category / Item", "Total", "Used", "Free / Available", "Usage"]`) must use pure English.
     - For `zh-CN`, use Chinese system instructions and output format.
     - Never hardcode a single natural language in prompt templates.
4. **Code Comments, Log Messages, and Project Files**:
   - Log text in code (errors, warnings, info, debug messages), source code comments, and project documentation must uniformly use English. Chinese is reserved exclusively for bilingual UI localization.

---

## 2. UI & Theming Consistency

1. **Color & Theme Baseline**:
   - Dark theme foundation: `#0c1220` (`slate-950` / `slate-900` / `zinc-950`).
   - Borders & Dividers: `border-slate-800/80` or `border-white/10`, transitioning on hover to `border-indigo-500/50` or `border-white/20`.
   - Accent & Primary Palette: Indigo (`indigo-500` / `indigo-600`) and Sky/Cyan gradient (`from-indigo-500 to-sky-500`).
   - Theme Adaptability: UI designs must remain compatible with all built-in theme presets.
2. **Modal Layout Standards**:
   - Complex configuration dialogs (Settings, Shortcuts, Session Logs, Snippets, etc.) must consistently employ a **modern two-column layout**:
     - Left column: Tab / category navigation (semi-transparent background, icons, active accent indicators).
     - Right column: Content detail panel (standardized title, subtitle description, action toolbars, smooth scrollable container).
   - Modal wrapper: Unified backdrop `bg-black/70 backdrop-blur-md` and rounded card `rounded-2xl border border-slate-800/90 shadow-2xl`.
3. **Z-Index & Interaction Layering**:
   - Dropdown menus, selection popovers, and context menus must explicitly specify high z-index layers (`z-50` or higher) and prevent click events from penetrating into underlying elements (e.g. split bars or terminal buffers).
   - Avoid excessive opacity that could compromise legibility or induce accidental clicks.
4. **Iconography**:
   - Exclusively use `lucide-react` icons with uniform sizing (regular 16px/18px, large 20px/24px) and stroke weights.

---

## 3. Cross-Platform Compatibility

1. **Path Handling**:
   - Path construction and display across frontend and backend must accommodate Windows, macOS, and Linux.
   - Display paths should favor forward slashes or platform-standard APIs.
   - In Rust, use `std::path::PathBuf` and `canonicalize` for safe, canonical path manipulation.
2. **Terminal & Shell Differentiation**:
   - Windows defaults to `powershell.exe` / `cmd.exe` / WSL.
   - macOS / Linux default to `bash` / `zsh`.
   - Command probing and script execution must avoid implicit single-platform assumptions.
3. **File Encoding & Line Endings**:
   - All text, configuration, and log files must be encoded in **UTF-8 (without BOM)** to prevent character corruption across Windows PowerShell and Unix terminals.

---

## 4. Storage & State Management

1. **LocalStorage Namespace**:
   - Storage keys must follow the standardized prefix `aiterminal_*` (e.g. `aiterminal_session_groups`, `aiterminal_auto_log_ai`).
2. **Backward Compatibility & Null Safety**:
   - Reading JSON from local storage must be wrapped in `try...catch` blocks with safe fallback default values.
   - When evolving data schemas (e.g., adding `parentId` to session groups), migrations must remain backward-compatible with legacy flat data structures.
3. **Cascading Completeness**:
   - Deletion of hierarchical structures (such as nested session groups) must recursively purge descendant nodes while safely reassigning associated sessions to root or parent groups to prevent orphaned entities.

---

## 5. Security, Privacy & Logging

1. **Sensitive Credential Sanitization (Privacy First)**:
   - Before forwarding terminal context, commands, or execution history to external AI models, all sensitive credentials (API keys, tokens, passwords, private IPs) must be filtered and masked.
2. **Terminal & AI Audit Log Isolation**:
   - Session logs must be stored per individual session or under explicit rotation schemes; cross-session pollution is forbidden.
   - AI interactions (prompts, plans, review diagnostics) must carry distinct prefixes (`[AI PROMPT]`, `[AI PLAN]`, `[AI REVIEW]`).
   - User privacy settings (such as the `isAutoLogAiEnabled()` toggle) must be strictly respected.

---

## 6. Verification & Build Gateways

Before submitting any code changes, the following checks must succeed with zero errors:
1. **Frontend Build Check**: `npm run build` (`tsc && vite build`), ensuring zero TypeScript compilation or bundling errors.
2. **Rust Backend Check**: `cargo check --manifest-path src-tauri/Cargo.toml` (and relevant unit tests), ensuring strict type matching and macro safety.

---

## 7. Code Standards
1. Before modifying any code, strictly verify that the changes will not break existing functionality. If you are unsure, you must investigate the code and examine the relevant functions and function calls.
2. When fixing or resolving an issue, do not rely on patchwork solutions. Identify the root cause and address it at its source, while also considering the dependencies and potential impact of related changes.

---

