/**
 * Unified cross-platform terminal monospace font stack shared by xterm.js canvases,
 * DOM terminal blocks, session replay player, and PTY glyph-metric probes.
 *
 * Precedence:
 * 1. Bundled JetBrainsMonoNL Nerd Font Mono (ASCII, box-drawing, Powerline & Nerd icons)
 * 2. Popular installed programmer/Nerd fonts
 * 3. Native OS Simplified Chinese fonts (macOS, Windows, Linux)
 * 4. Bundled SIL OFL Noto Sans SC WOFF2 fallback ('AITerminal CJK Fallback') for minimal
 *    Linux installations that ship without system CJK fonts
 * 5. Emoji/symbol and generic monospace fallback
 */
export const TERMINAL_FONT_FAMILY = [
  '"JetBrainsMonoNL NFM"',
  '"JetBrainsMonoNL NFM Regular"',
  '"JetBrainsMonoNL Nerd Font Mono"',
  '"JetBrainsMonoNL Nerd Font"',
  '"JetBrainsMono NFM"',
  '"JetBrainsMono Nerd Font"',
  '"CaskaydiaCove Nerd Font"',
  '"Cascadia Code NF"',
  '"Cascadia Mono NF"',
  '"MesloLGS NF"',
  '"FiraCode Nerd Font"',
  '"Hack Nerd Font"',
  '"Cascadia Code"',
  '"Cascadia Mono"',
  '"JetBrains Mono"',
  'Menlo',
  'Consolas',
  '"Courier New"',
  '"PingFang SC"',
  '"Hiragino Sans GB"',
  '"Microsoft YaHei"',
  '"Noto Sans CJK SC"',
  '"Source Han Sans SC"',
  '"WenQuanYi Micro Hei"',
  '"AITerminal CJK Fallback"',
  '"Segoe UI Emoji"',
  '"Segoe UI Symbol"',
  'monospace',
].join(', ');
