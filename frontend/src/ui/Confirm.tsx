import { useEffect, useState } from 'react'
import { AnimatePresence, motion } from 'framer-motion'
import { replyConfirm, watchConfirm, type ConfirmRequest } from '../lib/bridge'

/**
 * Permission gate for actions that touch Windows/system files or are
 * destructive. The bridge holds the tool call open until this answers.
 */
export function Confirm() {
  // The bridge can hold more than one approval for the same turn; answer them
  // in order instead of dropping every request after the first.
  const [queue, setQueue] = useState<ConfirmRequest[]>([])
  const req = queue[0] ?? null

  useEffect(() => {
    watchConfirm((incoming) => {
      setQueue((list) => [...list.filter((r) => r.id !== incoming.id), incoming])
    })
  }, [])

  const answer = (approved: boolean) => {
    if (req) replyConfirm(req.id, approved)
    setQueue((list) => list.slice(1))
  }

  // Spoken approval. App publishes every utterance; while this modal is open a
  // short "yes"/"no" is consumed here instead of becoming a new question.
  useEffect(() => {
    if (!req) return
    const onSpoken = (event: Event) => {
      const detail = (event as CustomEvent<{ text: string; consumed: boolean }>).detail
      if (!detail || detail.consumed) return
      const text = ` ${detail.text.toLowerCase()} `
      const deny = /\b(?:no|nope|deny|denied|reject|cancel|stop|nahi|na|mat\s+karo)\b/
      const approve = /\b(?:yes|yeah|yep|approve|approved|allow|confirm|okay|ok|sure|haan|han|theek|thik|kar\s+do|kardo)\b/
      if (deny.test(text)) {
        detail.consumed = true
        answer(false)
      } else if (approve.test(text)) {
        detail.consumed = true
        answer(true)
      }
    }
    window.addEventListener('jarvis:utterance', onSpoken)
    return () => window.removeEventListener('jarvis:utterance', onSpoken)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [req])

  return (
    <AnimatePresence>
      {req && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          style={{
            position: 'fixed', inset: 0, zIndex: 10000,
            display: 'grid', placeItems: 'center',
            background: 'rgba(2, 8, 14, 0.76)',
            backdropFilter: 'blur(6px)',
          }}
        >
          <motion.div
            initial={{ scale: 0.92, y: 12 }}
            animate={{ scale: 1, y: 0 }}
            exit={{ scale: 0.96, opacity: 0 }}
            transition={{ type: 'spring', stiffness: 300, damping: 26 }}
            style={{
              width: 'min(520px, 90vw)', padding: 28,
              background: 'linear-gradient(160deg, rgba(8,20,30,.97), rgba(3,10,16,.97))',
              border: '1px solid rgba(95, 230, 255, 0.55)',
              borderRadius: 4,
              boxShadow: '0 0 46px rgba(95, 230, 255, 0.16)',
              color: '#dff7ff', fontFamily: 'inherit',
            }}
          >
            <div style={{
              fontSize: 10, letterSpacing: '0.32em', color: '#5fe6ff',
              marginBottom: 12,
            }}>
              PERMISSION REQUIRED
            </div>
            <h3 style={{ margin: '0 0 14px', fontSize: 20, fontWeight: 500 }}>
              {req.title}
            </h3>
            <pre style={{
              margin: 0, whiteSpace: 'pre-wrap', wordBreak: 'break-word',
              fontSize: 13, lineHeight: 1.6, color: '#b9d4de',
              maxHeight: '38vh', overflowY: 'auto',
            }}>
              {req.detail}
            </pre>
            <p style={{ margin: '14px 0 0', fontSize: 12, color: '#7fb7c6' }}>
              Say &quot;approve&quot; or &quot;deny&quot;, or use the buttons.
            </p>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 12, marginTop: 24 }}>
              <button onClick={() => answer(false)} style={{
                padding: '9px 20px', background: 'transparent',
                border: '1px solid rgba(223,247,255,.35)', borderRadius: 3,
                color: '#dff7ff', cursor: 'pointer', fontFamily: 'inherit',
              }}>
                Deny
              </button>
              <button onClick={() => answer(true)} style={{
                padding: '9px 20px', background: 'rgba(95, 230, 255, .16)',
                border: '1px solid #5fe6ff', borderRadius: 3,
                color: '#eaffff', cursor: 'pointer', fontFamily: 'inherit',
              }}>
                Approve
              </button>
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  )
}
