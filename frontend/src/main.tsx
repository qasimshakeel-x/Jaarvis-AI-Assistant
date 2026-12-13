import { Component, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'
import { FaceAuthGate } from './ui/FaceAuthGate'

/** A render error should not leave a black screen with no way back. */
class Boundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  render() {
    if (this.state.failed) {
      return (
        <div style={{ padding: 32, color: '#dff7ff', fontFamily: 'inherit' }}>
          <p>JARVIS hit a display error. The bridge may still be running.</p>
          <button onClick={() => location.reload()}>Reload interface</button>
        </div>
      )
    }
    return this.props.children
  }
}

// Deliberately no StrictMode: its double-invoked effects would open the
// microphone and arm the wake-word engine twice, and the second subscription
// steals the audio stream from the first.
createRoot(document.getElementById('root')!).render(
  <Boundary>
    <FaceAuthGate>
      <App />
    </FaceAuthGate>
  </Boundary>,
)
