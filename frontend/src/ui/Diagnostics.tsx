/**
 * Voice-only system: diagnostics have no keyboard trigger. The component stays
 * mounted so the UI contract is unchanged, but it never listens for a key and
 * is never shown. All interaction — wake, conversation, sleep — is by voice.
 */
export function Diagnostics() {
  return null
}
