import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { LazyMotion, MotionConfig, domMax } from 'motion/react'
import { TooltipGlassProvider } from '@/components/glass'
import { App } from './App'
import './styles/index.css'

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <MotionConfig reducedMotion="user">
      <LazyMotion features={domMax}>
        <TooltipGlassProvider delayDuration={380}>
          <App />
        </TooltipGlassProvider>
      </LazyMotion>
    </MotionConfig>
  </StrictMode>
)
