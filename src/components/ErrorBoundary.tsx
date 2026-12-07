import { Component, ErrorInfo, ReactNode } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { AlertTriangle, RefreshCw, Copy, Check, RotateCcw } from 'lucide-react';
import { t } from '../utils/i18n';
import { ignoreNonFatal, reportNonFatalError } from '../utils/errorHandling';
import { Z_LAYER } from '../utils/zIndex';

interface Props {
  children: ReactNode;
  /** Isolation scope: `'pane'` and `'modal'` allow in-place recovery without killing other sessions */
  scope?: 'app' | 'pane' | 'modal';
  scopeLabel?: string;
  onRecover?: () => void;
}

interface State {
  hasError: boolean;
  error: Error | null;
  errorInfo: ErrorInfo | null;
  copied: boolean;
}

export class ErrorBoundary extends Component<Props, State> {
  public state: State = {
    hasError: false,
    error: null,
    errorInfo: null,
    copied: false,
  };

  public static getDerivedStateFromError(error: Error): State {
    return { hasError: true, error, errorInfo: null, copied: false };
  }

  public componentDidCatch(error: Error, errorInfo: ErrorInfo) {
    this.setState({ errorInfo });
    const scopeTag = this.props.scopeLabel
      ? `${this.props.scope || 'app'}:${this.props.scopeLabel}`
      : this.props.scope || 'app';
    const errorDetails = `[REACT UNCAUGHT ERROR (${scopeTag})] ${error.name}: ${error.message}\nStack: ${error.stack || 'no stack'}\nComponentStack: ${errorInfo.componentStack || 'no componentStack'}`;
    console.error(errorDetails);
    invoke('log_debug', { msg: errorDetails }).catch(ignoreNonFatal('ErrorBoundary'));
  }

  private handleRecover = () => {
    this.setState({ hasError: false, error: null, errorInfo: null, copied: false });
    this.props.onRecover?.();
  };

  private handleReload = () => {
    window.location.reload();
  };

  private handleCopy = async () => {
    const { error, errorInfo } = this.state;
    const text = `Error: ${error?.name}: ${error?.message}\n\nStack:\n${error?.stack || ''}\n\nComponent Stack:\n${errorInfo?.componentStack || ''}`;
    try {
      await navigator.clipboard.writeText(text);
      this.setState({ copied: true });
      setTimeout(() => this.setState({ copied: false }), 2000);
    } catch (_e) {
      reportNonFatalError('ErrorBoundary', _e);
    }
  };

  public render() {
    if (this.state.hasError) {
      const { error, errorInfo, copied } = this.state;
      const scope = this.props.scope || 'app';
      const isIsolated = scope !== 'app';
      const isModalScope = scope === 'modal';

      return (
        <div
          className={
            isModalScope
              ? `fixed inset-0 ${Z_LAYER.POPOVER} bg-black/70 backdrop-blur-md p-4 text-slate-100 flex items-center justify-center font-mono select-text overflow-auto`
              : `w-full h-full ${
                  isIsolated ? 'p-4' : 'min-h-screen p-6'
                } bg-[#0c1220] text-slate-100 flex items-center justify-center font-mono select-text overflow-auto`
          }
          onClick={isModalScope ? (e) => e.stopPropagation() : undefined}
        >
          <div className="max-w-2xl w-full bg-slate-900/90 border border-rose-500/40 rounded-2xl p-6 shadow-2xl backdrop-blur-md">
            <div className="flex items-center gap-3 mb-4">
              <div className="w-10 h-10 rounded-xl bg-rose-500/20 border border-rose-500/50 flex items-center justify-center flex-shrink-0">
                <AlertTriangle className="w-5 h-5 text-rose-400" />
              </div>
              <div className="min-w-0">
                <h1 className="text-base font-semibold text-rose-300 truncate">
                  {t('error_boundary_title')}
                  {this.props.scopeLabel ? ` · ${this.props.scopeLabel}` : ''}
                </h1>
                <p className="text-xs text-slate-400 mt-0.5">
                  {isIsolated ? t('error_boundary_pane_desc') : t('error_boundary_desc')}
                </p>
              </div>
            </div>

            <div className="bg-slate-950/80 border border-slate-800 rounded-xl p-3 text-xs overflow-auto max-h-60 mb-5 font-mono text-rose-200/90 space-y-2">
              <div className="font-semibold text-rose-400">
                {error?.name}: {error?.message}
              </div>
              {error?.stack && (
                <div className="text-[11px] text-slate-400 whitespace-pre-wrap break-all border-t border-slate-800/80 pt-2">
                  {error.stack}
                </div>
              )}
              {errorInfo?.componentStack && (
                <div className="text-[11px] text-slate-500 whitespace-pre-wrap break-all border-t border-slate-800/80 pt-2">
                  {errorInfo.componentStack}
                </div>
              )}
            </div>

            <div className="flex items-center justify-between gap-3 flex-wrap">
              <button
                type="button"
                onClick={this.handleCopy}
                className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs flex items-center gap-1.5 transition-colors cursor-pointer border border-slate-700"
              >
                {copied ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                <span>{copied ? t('error_boundary_copied') : t('error_boundary_copy')}</span>
              </button>
              <div className="flex items-center gap-2">
                {isIsolated && (
                  <button
                    type="button"
                    onClick={this.handleRecover}
                    className="px-4 py-1.5 rounded-lg bg-gradient-to-r from-indigo-500 to-sky-500 hover:from-indigo-400 hover:to-sky-400 text-white text-xs font-medium flex items-center gap-1.5 transition-all cursor-pointer shadow-lg shadow-indigo-500/25"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    <span>{t('error_boundary_recover')}</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={this.handleReload}
                  className={`px-3.5 py-1.5 rounded-lg text-xs font-medium flex items-center gap-1.5 transition-colors cursor-pointer ${
                    isIsolated
                      ? 'bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700'
                      : 'bg-indigo-600 hover:bg-indigo-500 text-white shadow-lg shadow-indigo-600/30'
                  }`}
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  <span>{t('error_boundary_reload')}</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}
