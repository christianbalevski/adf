interface DeliveryLog {
  insertLog(level: string, origin: string | null, event: string | null, target: string | null, message: string, data?: unknown): void
}

/**
 * Runs the steps that follow a message once it is stored or sent: its trigger,
 * its events, its status in the outbox. The message is there whatever they do,
 * so a throw becomes one after_delivery_failed row in the log of the agent and
 * the step returns undefined. Reported as a failed delivery, it would make the
 * sender send the message again.
 */
export function afterDelivery(log: DeliveryLog, messageId: string): <T>(step: string, run: () => T) => T | undefined {
  return (step, run) => {
    try {
      return run()
    } catch (error) {
      console.error(`[Delivery] ${step} failed after message ${messageId} was delivered:`, error)
      const reason = error instanceof Error ? error.message : String(error)
      try {
        log.insertLog('error', 'runtime', 'after_delivery_failed', step, `Message ${messageId} was delivered, but this failed: ${reason.slice(0, 500)}`,
          { message_id: messageId, ...(error instanceof Error && error.stack ? { stack: error.stack.slice(0, 4000) } : {}) })
      } catch { /* the console has it */ }
      return undefined
    }
  }
}
