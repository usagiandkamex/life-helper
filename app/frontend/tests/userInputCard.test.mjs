import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createServer } from 'vite'

test('restored voice answer appears in the clarification freeform field', async () => {
  const server = await createServer({ server: { middlewareMode: true }, appType: 'custom' })
  try {
    const { UserInputCard } = await server.ssrLoadModule('/src/components/UserInputCard.tsx')
    const item = {
      kind: 'input', id: 'input', turnId: 'turn', question: 'Question?',
      choices: ['yes'], allowFreeform: true, status: 'pending', voiceDraft: { text: 'answer', sequence: 1 },
    }
    const html = renderToStaticMarkup(createElement(UserInputCard, { item }))
    assert.match(html, /<textarea[^>]*>answer<\/textarea>/)
    assert.match(html, /<input(?=[^>]*value="__custom__")(?=[^>]*checked="")[^>]*>/)
  } finally {
    await server.close()
  }
})
