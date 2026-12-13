import { useEffect, useRef, useState, type ReactNode } from 'react'
import { cameraStream, holdCamera, releaseCamera } from '../lib/camera'

type FaceStatus = {
  available?: boolean
  authenticated: boolean
  enrolled: boolean
  samples: number
}

type FaceResponse = {
  ok: boolean
  authenticated?: boolean
  enrolled?: boolean
  samples?: number
  saved?: number
  error?: string
  reason?: string
  faces?: number
}

type FaceDetectorLike = {
  detect: (source: HTMLVideoElement) => Promise<Array<{ boundingBox: DOMRectReadOnly }>>
}
type FaceDetectorCtor = new (options?: { fastMode?: boolean; maxDetectedFaces?: number }) => FaceDetectorLike

type Phase = 'checking' | 'enroll' | 'auth' | 'blocked'

async function requestJson<T>(url: string, body?: unknown): Promise<T> {
  const response = await fetch(url, {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    cache: 'no-store',
  })
  const text = await response.text()
  let data: (T & FaceResponse) | null = null
  try {
    data = JSON.parse(text) as T & FaceResponse
  } catch {
    data = null
  }
  if (!response.ok) {
    const message = data?.error
      || (data?.reason === 'low_similarity' ? 'Face does not match the enrolled owner.' : '')
      || (data?.reason === 'not_enough_faces' ? 'No clear face in frame.' : '')
      || text
      || `Face authentication failed (${response.status}).`
    throw new Error(message)
  }
  if (!data) throw new Error('The local face service returned an invalid response.')
  return data as T
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * The face lock.
 *
 * This gate is intentionally absolute. JARVIS does not mount until a face has
 * been verified in THIS page load, so neither the microphone nor the bridge
 * socket is ever opened without the owner in front of the camera.
 *
 * The camera opens once and stays open. The gate keeps scanning on its own:
 * a face leaves, the owner walks in, a second person appears — the loop just
 * keeps looking and only unlocks when the enrolled owner is recognized. There
 * is no "Scan again" button and no fail-open timer. If the camera or the face
 * service is broken, the gate says so and keeps retrying the camera; it never
 * falls through to the assistant. The only override is deliberate and outside
 * the UI: set JARVIS_FACE_LOCK=0 in backend\.env and restart the bridge.
 *
 * Multiple people in frame are all detected. The backend compares every
 * detected face against the owner profile and authenticates only if the owner
 * is the one present; the strict 2-of-3-frame match still applies.
 *
 * A fresh profile can be enrolled right here, so a first run or a reset never
 * leaves the assistant unusable.
 */
export function FaceAuthGate({ children }: { children: ReactNode }) {
  const previewRef = useRef<HTMLVideoElement>(null)
  const heldCamera = useRef(false)
  const alive = useRef(true)
  const looping = useRef(false)
  const detectorRef = useRef<FaceDetectorLike | null | undefined>(undefined)
  const [verified, setVerified] = useState(false)
  const [phase, setPhase] = useState<Phase>('checking')
  const [cameraOpen, setCameraOpen] = useState(false)
  const [faces, setFaces] = useState<number>(-1)
  const [message, setMessage] = useState('Checking face lock...')
  const [unauthorized, setUnauthorized] = useState(false)
  const [error, setError] = useState('')

  const stopCamera = () => {
    const preview = previewRef.current
    if (preview) {
      preview.pause()
      preview.srcObject = null
    }
    if (heldCamera.current) {
      heldCamera.current = false
      releaseCamera()
    }
    setCameraOpen(false)
  }

  const openCamera = async (): Promise<boolean> => {
    if (heldCamera.current) return true
    try {
      await holdCamera()
      heldCamera.current = true
      const stream = cameraStream()
      if (!stream) throw new Error('The camera stream is unavailable.')
      const preview = previewRef.current
      if (!preview) throw new Error('The camera preview is unavailable.')
      preview.srcObject = stream
      await preview.play()
      setCameraOpen(true)
      setError('')
      return true
    } catch (err) {
      setCameraOpen(false)
      if (heldCamera.current) {
        heldCamera.current = false
        releaseCamera()
      }
      setError(
        err instanceof Error
          ? `${err.message} Allow camera access for localhost and retry.`
          : 'Could not open the camera.',
      )
      return false
    }
  }

  const captureFrames = async (count: number, interval: number): Promise<string[]> => {
    const video = previewRef.current
    if (!video || !video.videoWidth || !video.videoHeight) {
      throw new Error('Camera is not ready yet.')
    }
    const scale = Math.min(1, 640 / video.videoWidth)
    const canvas = document.createElement('canvas')
    canvas.width = Math.round(video.videoWidth * scale)
    canvas.height = Math.round(video.videoHeight * scale)
    const context = canvas.getContext('2d')
    if (!context) throw new Error('Could not prepare a local camera frame.')

    const frames: string[] = []
    for (let index = 0; index < count; index++) {
      if (video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) await wait(200)
      context.drawImage(video, 0, 0, canvas.width, canvas.height)
      frames.push(canvas.toDataURL('image/jpeg', 0.72))
      if (index < count - 1) await wait(interval)
    }
    return frames
  }

  const ensureDetector = (): FaceDetectorLike | null => {
    if (detectorRef.current !== undefined) return detectorRef.current
    const Detector = (window as unknown as { FaceDetector?: FaceDetectorCtor }).FaceDetector
    if (!Detector) {
      detectorRef.current = null
      return null
    }
    try {
      detectorRef.current = new Detector({ fastMode: true, maxDetectedFaces: 10 })
    } catch {
      detectorRef.current = null
    }
    return detectorRef.current
  }

  /** How many faces are in frame, or -1 when the browser has no detector.
   *  The backend still enforces the real check either way. */
  const countFaces = async (detector: FaceDetectorLike | null): Promise<number> => {
    const video = previewRef.current
    if (!detector || !video || video.readyState < 2 || !video.videoWidth) return -1
    try {
      const found = await detector.detect(video)
      return found.length
    } catch {
      return -1
    }
  }

  /** Runs until the owner is verified. Camera and scanning never stop on a
   *  failed attempt — only on success or unmount. */
  const authLoop = async () => {
    if (looping.current) return
    looping.current = true
    try {
      while (alive.current && !verified) {
        setPhase('auth')
        setMessage('Starting camera...')
        const opened = await openCamera()
        if (!alive.current) return
        if (!opened) {
          setMessage('Camera unavailable. Retrying...')
          await wait(3000)
          continue
        }
        await wait(350)

        const detector = ensureDetector()
        const found = await countFaces(detector)
        if (!alive.current) return
        setFaces(found)

        if (found === 0) {
          setUnauthorized(false)
          setMessage('Looking for a face in the camera...')
          await wait(600)
          continue
        }

        if (found > 1) {
          setMessage(`Multiple faces detected (${found}). Matching the owner...`)
        } else if (found === 1) {
          setMessage('Verifying the owner...')
        } else {
          setMessage('Verifying...')
        }

        try {
          const frames = await captureFrames(3, 220)
          if (!alive.current) return
          await requestJson<FaceResponse>('/face/auth', { frames })
          if (!alive.current) return
          setUnauthorized(false)
          setMessage('Owner verified. Unlocking JARVIS...')
          setVerified(true)
          stopCamera()
          return
        } catch (err) {
          if (!alive.current) return
          const reason = err instanceof Error ? err.message : 'Face authentication failed.'
          // A 401 match failure means a real face that is not the owner. Any
          // other error (bad frame, service hiccup) is a scan problem, not an
          // unauthorized person, so it is shown as a plain error instead.
          const denied = reason.toLowerCase().includes('does not match')
          setUnauthorized(denied)
          setMessage(denied ? 'Still scanning. Camera stays live.' : '')
          setError(denied ? '' : reason)
          await wait(1200)
        }
      }
    } finally {
      looping.current = false
    }
  }

  const check = async () => {
    setPhase('checking')
    setMessage('Checking face lock...')
    setError('')
    try {
      const result = await requestJson<FaceStatus>('/face/status')
      if (!alive.current) return
      if (!result.available) {
        setError('Face recognition is unavailable. Install OpenCV (pip install opencv-python) and restart the bridge.')
        setPhase('blocked')
        return
      }
      if (!result.enrolled) {
        setPhase('enroll')
        setMessage('No face profile yet. Enroll once to lock JARVIS to you.')
        return
      }
      void authLoop()
    } catch (err) {
      if (!alive.current) return
      setError(
        `Could not reach the face service. ${err instanceof Error ? err.message : ''} Is the bridge running?`,
      )
      setPhase('blocked')
    }
  }

  useEffect(() => {
    alive.current = true
    void check()
    return () => {
      alive.current = false
      stopCamera()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const enroll = async () => {
    if (looping.current) return
    looping.current = true
    try {
      setPhase('enroll')
      setError('')
      setUnauthorized(false)
      setMessage('Starting camera...')
      const opened = await openCamera()
      if (!opened) {
        setMessage('Camera unavailable. Retrying...')
        return
      }
      await wait(500)
      setMessage('Capturing your face from a few angles...')
      const frames = await captureFrames(8, 260)
      await requestJson<FaceResponse>('/face/enroll', { frames, replace: true })
      if (!alive.current) return
      setMessage('Face enrolled. Unlocking...')
      setVerified(true)
      stopCamera()
    } catch (err) {
      if (!alive.current) return
      setError(err instanceof Error ? err.message : 'Face enrollment failed.')
      setPhase('enroll')
      stopCamera()
    } finally {
      looping.current = false
    }
  }

  if (verified) return <>{children}</>

  const faceLabel =
    faces < 0 ? '' : faces === 0 ? 'NO FACE' : faces === 1 ? '1 FACE' : `${faces} FACES`

  return (
    <main className="auth-gate">
      <section className="auth-card" aria-live="polite">
        <div className="auth-kicker">JARVIS LOCAL SECURITY</div>
        <h1>J.A.R.V.I.S.</h1>
        <p>
          {phase === 'enroll'
            ? 'Set up the owner face profile.'
            : 'Face verification is required. JARVIS stays locked until you are recognized.'}
        </p>
        <div className={`auth-preview${cameraOpen ? ' is-live' : ''}`}>
          <video ref={previewRef} autoPlay muted playsInline />
          {!cameraOpen && <span>CAMERA CLOSED</span>}
          {cameraOpen && (
            <div className={`auth-badge${unauthorized ? ' is-denied' : ''}`}>
              <span>{unauthorized ? 'UNAUTHORIZED PERSON' : 'SCANNING'}</span>
              {faceLabel && <em>{faceLabel}</em>}
            </div>
          )}
        </div>
        {unauthorized && (
          <div className="auth-error" role="alert">
            UNAUTHORIZED PERSON — face does not match the enrolled owner.
          </div>
        )}
        {error && !unauthorized && <div className="auth-error" role="alert">{error}</div>}
        {message && <div className="auth-progress">{message}</div>}
        <p className="auth-note">
          {phase === 'enroll'
            ? 'Look straight at the camera in good light. The profile stays on this machine.'
            : 'The camera stays live and scans on its own. There is no voice-only unlock.'}
        </p>
        {phase === 'enroll' && (
          <button
            type="button"
            className="auth-bypass"
            onClick={() => void enroll()}
            disabled={looping.current}
          >
            Enroll my face
          </button>
        )}
      </section>
    </main>
  )
}
