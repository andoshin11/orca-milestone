// What an agent in an Orca chat last said, whole. Orca's agent list keeps only its first 200 or so
// characters, which cuts off the next block at its end. `orca agent read` (Orca 1.4.287 and later)
// gives the chat's own history by its Orca session id, so a bot's runs in the same folder never get
// mixed in; an older Orca falls back to finding the reply among the folder's Claude transcripts.

// Enough to see past a few slash commands typed after the reply, such as /compact then /context.
const ENTRIES = '6'

// A slash command alone, such as `/compact` or `/model opus`: Claude Code runs it itself, with no
// reply, and the conversation goes on. /clear starts it anew, so what was proposed before is gone.
const COMMAND = /^\/(?!clear\b)[\w:.-]+(\s.*)?$/s

// What an Orca without a command answers: an older CLI, or an older host behind a newer one.
const MISSING = new Set(['incompatible_runtime', 'method_not_found'])

/** Whether the Orca CLI does not have the command it was asked to run. */
export function lacksCommand(error) {
  return MISSING.has(error?.orcaCode) || (error?.orcaCode === 'invalid_argument' && /unknown command/i.test(error.message ?? ''))
}

function isCommand(entry) {
  return entry?.kind === 'message' && entry.role === 'user' && typeof entry.text === 'string' && COMMAND.test(entry.text.trim())
}

/**
 * The text of the agent's reply when it is the chat's last entry, or is followed only by slash
 * commands such as /compact, which leave it the last thing said; null once anything else follows it.
 */
export function lastReplyOf(entries) {
  if (!Array.isArray(entries)) return null
  let end = entries.length
  while (end > 0 && isCommand(entries[end - 1])) end -= 1
  const last = entries[end - 1]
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
