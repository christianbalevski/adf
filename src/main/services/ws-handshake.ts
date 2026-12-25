/**
 * The WebSocket authentication handshake, version 2 (ALF_SPEC_v0.1.md,
 * WebSocket Authentication Handshake): message shapes and the signed bytes.
 * Pure: WsConnectionManager holds the state.
 *
 * What a side may conclude: the holder of the other DID's key took part in
 * opening this connection, now, and signed for this side's DID. It may not
 * conclude who sends the messages that follow. Only the signature in a
 * message says that (alf-pipeline, `message_verified`).
 */

import { randomBytes } from 'crypto'
import { didToPublicKey, rawPublicKeyToSpki, signEd25519, verifyEd25519 } from '../crypto/identity-crypto'

export const WS_AUTH_VERSION = 2
/** The first line of the signed text: a signature for nothing else. */
const WS_AUTH_DOMAIN = 'alf-ws-auth-v2'
const NONCE = /^[0-9a-f]{64}$/

/**
 * Both sides of one handshake. Each signs all of it, under its own role. The
 * nonces make a signature good for this handshake only, so it holds no time:
 * the clocks of the two computers do not have to agree.
 */
export interface WsAuthTranscript {
  clientDid: string
  serverDid: string
  clientNonce: string
  serverNonce: string
}

export function newAuthNonce(): string {
  return randomBytes(32).toString('hex')
}

export const isAuthNonce = (value: unknown): value is string => typeof value === 'string' && NONCE.test(value)

/** A did:key this runtime can check a signature against. Its alphabet has no line break. */
export const isKeyDid = (value: unknown): value is string => typeof value === 'string' && value.length < 200 && didToPublicKey(value) !== null

/** One value per line; no value can hold a line break (isKeyDid, isAuthNonce). */
function transcriptBytes(role: 'client' | 'server', t: WsAuthTranscript): Buffer {
  return Buffer.from([WS_AUTH_DOMAIN, role, t.clientDid, t.serverDid, t.clientNonce, t.serverNonce].join('\n'), 'utf-8')
}

export function signTranscript(role: 'client' | 'server', transcript: WsAuthTranscript, privateKey: Buffer): string {
  return `ed25519:${signEd25519(transcriptBytes(role, transcript), privateKey)}`
}

/** True when the side named by `role` signed exactly this handshake with the key of its DID. */
export function verifyTranscript(role: 'client' | 'server', transcript: WsAuthTranscript, signature: unknown): boolean {
  if (typeof signature !== 'string' || !signature.startsWith('ed25519:')) return false
  if (!isAuthNonce(transcript.clientNonce) || !isAuthNonce(transcript.serverNonce)) return false
  if (!isKeyDid(transcript.clientDid) || !isKeyDid(transcript.serverDid)) return false
  const rawKey = didToPublicKey(role === 'client' ? transcript.clientDid : transcript.serverDid)
  return rawKey !== null && verifyEd25519(transcriptBytes(role, transcript), signature.slice('ed25519:'.length), rawPublicKeyToSpki(rawKey))
}
