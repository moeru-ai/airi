import { tool } from '@xsai/text'
import { z } from 'zod'

const tools = [
  tool({
    name: 'builtIn_debugRandomNumber',
    description: 'Generate a random number between 0 and 1',
    execute: async () => {
      return new Promise<string>((resolve) => {
        setTimeout(() => {
          resolve(Math.random().toString())
        }, 1000)
      })
    },
    inputSchema: z.object({}),
  }),
]

export const debug = async () => tools
