export const MODEL_POLICY = {
  // Every bundled text model in crates/crumb-cli/assets/default-agent.json,
  // so the connector's key allows each pack role and fallback.
  text: [
    'openai/gpt-5.4-nano',
    'openai/gpt-5.3-codex',
    'openai/gpt-6-luna',
    'openai/gpt-6.1-sol',
    'openai/gpt-6.1-terra',
    'openai/gpt-6.2-sol',
    'openai/gpt-6.3-astra',
    'moonshotai/kimi-k3.1-pro',
    'z-ai/glm-5.3',
    'z-ai/glm-5.3-flash',
    'x-ai/grok-4.7',
    'deepseek/deepseek-v4.1-flash-1017',
    'mistralai/mistral-large-4',
    'minimax/minimax-m3',
  ],
  webSearch: ['perplexity'],
  image: ['flux', 'klein'],
  video: ['wan-fast'],
  audio: ['elevenflash'],
  threeD: ['trellis-2'],
  transcription: ['whisper'],
  embedding: ['openai-3-small'],
  decision: ['typesafe/jev-1.13'],
} as const

export const CONNECTOR_MODELS = Object.values(MODEL_POLICY).flat()
