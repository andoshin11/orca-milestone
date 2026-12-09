import assert from 'node:assert/strict'
import { test } from 'node:test'
import { lastReply, turnEnded } from '../src/claude-sessions.mjs'
import { offersOf } from '../src/next-actions.mjs'

const line = (entry) => JSON.stringify(entry)
const reply = 'できました\n\n```next\n[{"label":"PR を作る","prompt":"PR を作ってください","reason":"確認が済んだため"}]\n```'
const said = line({ type: 'assistant', message: { content: [{ type: 'text', text: reply }] } })
const ended = line({ type: 'system', subtype: 'turn_duration', timestamp: '2026-12-08T10:00:00.000Z' })
// What Claude Code writes when /compact is typed while it waits.
const compacted = [
  line({ type: 'system', subtype: 'compact_boundary' }),
  line({ type: 'user', isCompactSummary: true, message: { content: 'This session is being continued…' } }),
  line({ type: 'user', isMeta: true, message: { content: '<local-command-caveat>Caveat…</local-command-caveat>' } }),
  line({ type: 'user', message: { content: '<command-name>/compact</command-name>\n            <command-message>compact</command-message>\n            <command-args></command-args>' } }),
  line({ type: 'user', message: { content: '<local-command-stdout>Compacted</local-command-stdout>' } }),
  line({ type: 'attachment' }),
  line({ type: 'last-prompt' })
]
// A skill typed as a command prompts Claude: no output of its own follows it.
const skill = line({ type: 'user', message: { content: '<command-message>review</command-message>\n<command-name>/review</command-name>' } })

test('the reply before /compact is still the last thing said', () => {
  assert.equal(lastReply([said, ended, ...compacted].join('\n')), reply)
  assert.equal(lastReply([said, ended, ...compacted, line({ type: 'user', message: { content: '次へ' } })].join('\n')), null)
  assert.equal(lastReply([said, ended, skill].join('\n')), null)
})

test('a turn is still over after /compact, but not once a skill command starts one', () => {
  assert.equal(turnEnded([said, ended, ...compacted].join('\n')), Date.parse('2026-12-08T10:00:00.000Z'))
  assert.equal(turnEnded([said, ended, skill].join('\n')), null)
  // A command's output alone does not make the command before it local.
  assert.equal(turnEnded([said, ended, line({ type: 'user', message: { content: '<local-command-stdout>x</local-command-stdout>' } }), line({ type: 'assistant', message: { content: [{ type: 'text', text: 'y' }] } })].join('\n')), null)
})

const claude = (extra = {}) => ({ agentType: 'claude', state: 'done', paneKey: 'tab:leaf', hasLivePty: true, stateStartedAt: 9, ...extra })
const workspace = (agent, extra = {}) => ({ path: '/w', displayName: 'w', isActive: true, agents: [agent], ...extra })

test('a Claude Orca forgot the reply of, as after /compact, offers it from its transcript', async () => {
  const paths = []
  const readLastReply = async (path) => {
    paths.push(path)
    return reply
  }
  const [offer] = await offersOf([workspace(claude())], { readLastReply })
  assert.deepEqual(offer.suggestions.map((s) => s.label), ['PR を作る'])
  assert.deepEqual(paths, ['/w'])

  // Orca's own reply is enough when it has one, and a workspace off screen or a working agent is not read.
  paths.length = 0
  assert.equal((await offersOf([workspace(claude({ lastAssistantMessage: 'まだです' }))], { readLastReply })).length, 0)
  assert.equal((await offersOf([workspace(claude(), { isActive: false })], { readLastReply })).length, 0)
  assert.equal((await offersOf([workspace(claude({ state: 'working' }))], { readLastReply })).length, 0)
  assert.deepEqual(paths, [])

  // A transcript that cannot be read offers nothing.
  assert.equal((await offersOf([workspace(claude())], { readLastReply: async () => { throw new Error('gone') } })).length, 0)
})
