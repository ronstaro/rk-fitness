import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './styles/global.css'
import './styles/apple.css'
import AppFullMigration from './AppFullMigration.jsx'
import AuthGate from './components/AuthGate.jsx'
import { registerServiceWorker } from './lib/pushNotifications.js'
import { capturePendingReview } from './lib/reviewLink.js'
import { captureGoogleOAuthCallback } from './lib/googleOAuthCallback.js'

captureGoogleOAuthCallback()
capturePendingReview()
registerServiceWorker()

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <AuthGate>
      <AppFullMigration />
    </AuthGate>
  </StrictMode>,
)
