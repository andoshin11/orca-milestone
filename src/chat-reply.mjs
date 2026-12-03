// What an agent in an Orca chat last said, whole. Orca's agent list keeps only its first 200 or so
// characters, which cuts off the next block at its end. `orca agent read` (Orca 1.4.287 and later)
// gives the chat's own history by its Orca session id, so a bot's runs in the same folder never get
// mixed in; an older Orca falls back to finding the reply among the folder's Claude transcripts.

const ENTRIES = '3'

// What an Orca without a command answers: an older CLI, or an older host behind a newer one.
const MISSING = new Set(['incompatible_runtime', 'method_not_found'])

/** Whether the Orca CLI does not have the command it was asked to run. */
export function lacksCommand(error) {
  return MISSING.has(error?.orcaCode) || (error?.orcaCode === 'invalid_argument' && /unknown command/i.test(error.message ?? ''))
}

/** The text of the chat's last entry when it is the agent's reply; null once anything follows it. */
export function lastReplyOf(entries) {
  const last = Array.isArray(entries) ? entries.at(-1) : null
  return last?.kind === 'message' && last.role === 'assistant' && typeof last.text === 'string' && last.text ? last.text : null
}

/**
 * @param run       runs the Orca CLI with arguments and resolves to its JSON reply
 * @param fallback  resolves a workspace path and the start Orca keeps to a Claude reply read from
 *   its transcripts, for an Orca without `agent read`
 * @returns a function of `{ path, said, address, agent }` that resolves to the whole reply or null
 */
export function createChatReader({ run, fallback = async () => null }) {
  let readable = true
  return async function readChatReply({ path, said, address, agent }) {
    if (readable && address) {
      try {
        const { result } = await run(['agent', 'read', '--id', address, '--limit', ENTRIES, '--json'])
        // A turn still running has not given its reply yet.
        return result?.state === 'working' ? null : lastReplyOf(result?.entries)
      } catch (error) {
        if (lacksCommand(error)) readable = false
      }
    }
    return agent === 'claude' ? fallback(path, said) : null
  }
}
