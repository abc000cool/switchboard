import assert from 'node:assert/strict'
import { test } from 'node:test'

import { getSessionDraft, setSessionDraft } from '../src/session.ts'

test('session drafts persist per session and clear cleanly when emptied', () => {
  const drafts = new Map<string, string>()
  assert.equal(getSessionDraft(drafts, 's1'), '')

  setSessionDraft(drafts, 's1', 'half written prompt')
  setSessionDraft(drafts, 's2', 'another session draft')
  assert.equal(getSessionDraft(drafts, 's1'), 'half written prompt')
  assert.equal(getSessionDraft(drafts, 's2'), 'another session draft')

  setSessionDraft(drafts, 's1', '')
  assert.equal(getSessionDraft(drafts, 's1'), '')
  assert.equal(drafts.has('s1'), false)
  assert.equal(getSessionDraft(drafts, 's2'), 'another session draft')
})
