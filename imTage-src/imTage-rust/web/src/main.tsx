import { Component, StrictMode, type ErrorInfo, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { LazyMotion, MotionConfig, domMax } from 'motion/react'
import { TooltipGlassProvider } from '@/components/glass'
import { App } from './App'
import './styles/index.css'

class AppErrorBoundary extends Component<
  { children: ReactNode },
  { error: Error | null }
> {
  state: { error: Error | null } = { error: null }

  static getDerivedStateFromError(error: Error) {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('[imTage] Uncaught render error:', error, info.componentStack)
  }

  render() {
    if (this.state.error) {
      return (
        <div className="flex size-full items-center justify-center bg-[#f5f6f9] p-6 text-slate-900">
          <div className="glass-panel max-w-md space-y-3 rounded-2xl p-5">
            <div className="text-sm font-semibold text-slate-950">界面渲染遇到意外异常</div>
            <pre className="im-scroll max-h-36 overflow-auto rounded-lg bg-slate-900/[0.05] p-2.5 text-[11px] whitespace-pre-wrap text-slate-700">
              {this.state.error.message || String(this.state.error)}
            </pre>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => window.location.reload()}
                className="rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-slate-800"
              >
                重新加载界面
              </button>
            </div>
          </div>
        </div>
      )
    }
    return this.props.children
  }
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <AppErrorBoundary>
      <MotionConfig reducedMotion="user">
        <LazyMotion features={domMax}>
          <TooltipGlassProvider delayDuration={360} skipDelayDuration={180} disableHoverableContent>
            <App />
          </TooltipGlassProvider>
        </LazyMotion>
      </MotionConfig>
    </AppErrorBoundary>
  </StrictMode>
)
