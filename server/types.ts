export interface Step {
  id: string
  name: string
  /** short human line: what the tool was asked to do */
  label: string
  status: 'running' | 'ok' | 'error'
  /** first lines of the result, for the expanded view */
  detail?: string
}

export interface FileRef {
  /** path relative to the conversation's files folder, forward slashes */
  path: string
  size: number
  mtime: number
  change: 'created' | 'updated' | 'uploaded'
}

export interface UiMessage {
  id: string
  role: 'user' | 'assistant'
  text: string
  attachments?: FileRef[]
  /** files already in the chat that the person pointed at in this message */
  tagged?: FileRef[]
  steps?: Step[]
  files?: FileRef[]
  error?: string
  stopped?: boolean
  /** the model that wrote this reply, as the gateway named it */
  model?: string
}

export type LlmContent =
  | string
  | Array<
      | { type: 'text'; text: string; cache_control?: { type: 'ephemeral' } }
      | { type: 'image_url'; image_url: { url: string } }
    >

export interface LlmToolCall {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

export interface LlmMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: LlmContent | null
  tool_calls?: LlmToolCall[]
  tool_call_id?: string
}

export interface Conversation {
  id: string
  /** the account that owns it; absent on conversations made before accounts existed */
  userId?: string
  title: string
  model: string
  /** ids of the tool servers this conversation may use; empty means plain text chat */
  tools: string[]
  /** the person switched mature content on for this chat; it counts only while their account is allowed to (server/mature.ts) */
  mature?: boolean
  createdAt: number
  updatedAt: number
  messages: UiMessage[]
  /** model-side history, without the system prompt and without image payloads */
  llm: LlmMessage[]
  /**
   * Present while a turn is in progress. A conversation saved with this still set was cut off by a crash or
   * restart, and the turn is picked up again from its last saved step.
   */
  turn?: { startedAt: number; resumes: number }
}

export interface ConversationSummary {
  id: string
  userId?: string
  title: string
  updatedAt: number
}

export type StreamEvent =
  | { type: 'snapshot'; message: UiMessage }
  | { type: 'text'; delta: string }
  | { type: 'step'; step: Step }
  | { type: 'files'; files: FileRef[] }
  | { type: 'error'; message: string }
  | { type: 'done'; stopped: boolean }
