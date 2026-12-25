/**
 * The WebSocket authentication handshake, version 2 (ALF_SPEC_v0.1.md,
 * WebSocket Authentication Handshake): message shapes and the signed bytes.
 * Pure: WsConnectionManager holds the state.
 */

import { randomBytes } from 'crypto'
import { didToPublicKey, rawPublicKeyToSpki, signEd25519, verifyEd25519 } from '../crypto/identity-crypto'

export const WS_AUTH_VERSION = 2
/** The first line of the signed text: a signature for nothing else. */
const WS_AUTH_DOMAIN = 'alf-ws-auth-v2'
const NONCE = /^[0-9a-f]{64}$/

/**
 * The largest message a socket accepts. A 25 MB ALF message is 45 MB on the
 * wire when it is encrypted: base64 inside base64.
 */
export const MAX_WS_PAYLOAD_BYTES = 64 * 1024 * 1024
/** Handshake messages are far smaller; a longer frame is not parsed as one. */
export const MAX_AUTH_FRAME_BYTES = 4096

/** Both sides of one handshake. Each signs all of it, under its own role. */
export interface WsAuthTranscript {
  clientDid: string
  serverDid: string
  clientNonce: string
  serverNonce: string
  /** ms since epoch, the client's clock. */
  timestamp: number
}

export function newAuthNonce(): string {
  return randomBytes(32).toString('hex')
}

export const isAuthNonce = (value: unknown): value is string => typeof value === 'string' && NONCE.test(value)

/** A did:key this runtime can check a signature against. Its alphabet has no line break. */
export const isKeyDid = (value: unknown): value is string => typeof value === 'string' && value.length < 200 && didToPublicKey(value) !== null

/** One value per line; no value can hold a line break (isKeyDid, isAuthNonce, a safe integer). */
function transcriptBytes(role: 'client' | 'server', t: WsAuthTranscript): Buffer {
  return Buffer.from([WS_AUTH_DOMAIN, role, t.clientDid, t.serverDid, t.clientNonce, t.serverNonce, String(t.timestamp)].join('\n'), 'utf-8')
}

export function signTranscript(role: 'client' | 'server', transcript: WsAuthTranscript, privateKey: Buffer): string {
  return `ed25519:${signEd25519(transcriptBytes(role, transcript), privateKey)}`
}

/** True when the side named by `role` signed exactly this handshake with the key of its DID. */
export function verifyTranscript(role: 'client' | 'server', transcript: WsAuthTranscript, signature: unknown): boolean {
  if (typeof signature !== 'string' || !signature.startsWith('ed25519:')) return false
  if (!isAuthNonce(transcript.clientNonce) || !isAuthNonce(transcript.serverNonce) || !Number.isSafeInteger(transcript.timestamp)) return false
  if (!isKeyDid(transcript.clientDid) || !isKeyDid(transcript.serverDid)) return false
  const rawKey = didToPublicKey(role === 'client' ? transcript.clientDid : transcript.serverDid)
  return rawKey !== null && verifyEd25519(transcriptBytes(role, transcript), signature.slice('ed25519:'.length), rawPublicKeyToSpki(rawKey))
}
