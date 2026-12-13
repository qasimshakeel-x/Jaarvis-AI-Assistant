import * as bridge from './bridge'
import type { AskHandlers } from './types'
import type { Blade, Panel } from '../store'

export type { AskHandlers, Msg } from './types'
export type { ConnectionState } from './bridge'

/** The local bridge is the only brain. It owns the provider chain and tools. */
export const usingBridge = true

export async function ask(
  prompt: string,
  handlers: AskHandlers,
): Promise<{ text: string; tools: string[] }> {
  return bridge.ask(prompt, handlers)
}

export async function warm(): Promise<void> {
  await bridge.warmBridge()
}

export function watchServers(fn: (servers: string[]) => void): void {
  bridge.watchServers(fn)
}

export function watchPanels(fn: (panel: Panel) => void): void {
  bridge.watchPanels(fn)
}

export function watchBlades(fn: (blade: Blade) => void): void {
  bridge.watchBlades(fn)
}

export function watchUi(fn: (op: string, args: any) => void): void {
  bridge.watchUi(fn)
}

export function watchCapture(
  fn: (req: bridge.CaptureRequest) => Promise<bridge.CaptureResult>,
): void {
  bridge.watchCapture(fn)
}

export function cancel(): void {
  bridge.cancel()
}

export function interrupt(): void {
  cancel()
}

export function isConnected(): boolean {
  return bridge.isConnected()
}

export function watchConnection(fn: (state: bridge.ConnectionState) => void): void {
  bridge.watchConnection(fn)
}

/** The bridge rejected this page because its face session is gone. */
export function watchSessionLost(fn: () => void): void {
  bridge.watchSessionLost(fn)
}

export function connectedLabels(): string[] {
  return bridge.bridgeServers()
}

/** Read-only live voice/TTS snapshot, pushed to the bridge for diagnostics. */
export function sendDiag(payload: unknown): void {
  bridge.sendDiag(payload)
}
