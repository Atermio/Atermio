import React from 'react';
import { useTheme } from '../utils/theme';
import {
  useAppearance,
  useTerminalBackgroundUrl,
  type BackgroundFitMode,
} from '../utils/appearance';

export interface TerminalBackgroundLayerProps {
  /** Optional explicit overrides for isolated previews (e.g. Appearance Settings live preview). */
  backgroundColor?: string;
  imageUrl?: string;
  opacity?: number;
  blur?: number;
  fit?: BackgroundFitMode;
  className?: string;
}

/**
 * Renders the terminal-only background canvas:
 * 1. Solid terminal scheme background color (bottom layer).
 * 2. Optional user-chosen background image above it with opacity, blur (overscaled cleanly to
 *    eliminate transparent blur borders), and cover/contain/center fit.
 *
 * Mounted strictly inside terminal viewports (never on sidebars, menus, modals, or remote desktop panes).
 */
export const TerminalBackgroundLayer: React.FC<TerminalBackgroundLayerProps> = ({
  backgroundColor,
  imageUrl,
  opacity,
  blur,
  fit,
  className = '',
}) => {
  const { theme } = useTheme();
  const { appearance } = useAppearance();
  const liveBgUrl = useTerminalBackgroundUrl();

  const effectiveBgColor = backgroundColor ?? theme.terminal.background ?? '#090d16';
  const effectiveUrl = imageUrl !== undefined ? imageUrl : liveBgUrl;
  const effectiveOpacity = opacity !== undefined ? opacity : appearance.terminalBgOpacity;
  const effectiveBlur = blur !== undefined ? blur : appearance.terminalBgBlur;
  const effectiveFit = fit !== undefined ? fit : appearance.terminalBgFit;

  const backgroundSize =
    effectiveFit === 'contain' ? 'contain' : effectiveFit === 'center' ? 'auto' : 'cover';

  return (
    <div
      aria-hidden="true"
      data-testid="terminal-background-layer"
      className={`absolute inset-0 z-0 pointer-events-none overflow-hidden ${className}`}
      style={{ backgroundColor: effectiveBgColor }}
    >
      {effectiveUrl && (
        <div
          data-testid="terminal-background-image"
          className="absolute inset-0 bg-no-repeat bg-center transition-opacity duration-200"
          style={{
            backgroundImage: `url("${effectiveUrl}")`,
            backgroundSize,
            opacity: effectiveOpacity,
            filter: effectiveBlur > 0 ? `blur(${effectiveBlur}px)` : undefined,
            transform: effectiveBlur > 0 ? 'scale(1.06)' : undefined,
          }}
        />
      )}
    </div>
  );
};
