export const MODEL_POLICY = {
  text: ['openai/gpt-5.4-nano', 'openai/gpt-5.3-codex', 'openai/gpt-6-luna', 'openai/gpt-6.1-sol'],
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
