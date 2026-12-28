import { describe, expect, it } from 'vitest'
import { chatModels } from '../server/models'

describe('chatModels', () => {
  it('keeps chat models once each, Auto first, tool models before text-only ones', () => {
    const list = chatModels([
      { model_name: 'zeta-text', model_info: { mode: null, max_input_tokens: 1000 } },
      { model_name: 'claude-x', model_info: { mode: 'chat', supports_function_calling: true } },
      { model_name: 'claude-x', model_info: { mode: 'chat', supports_function_calling: null } },
      { model_name: 'auto-model', model_info: { mode: null, max_input_tokens: 128000 } },
      { model_name: 'flux-image', model_info: { mode: 'image_generation' } },
      { model_name: 'embed', model_info: { mode: 'embedding', max_input_tokens: 8000 } },
      { model_name: 'classifier', model_info: { mode: null } },
      { model_name: 'research', model_info: { mode: 'responses', supports_function_calling: true } },
    ])
    expect(list).toEqual([
      { id: 'auto-model', label: 'Auto', tools: true },
      { id: 'claude-x', label: 'claude-x', tools: true },
      { id: 'zeta-text', label: 'zeta-text', tools: false },
    ])
  })
})
