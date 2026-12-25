# `discord-bot`

Allow アイリ to talk to you and many other users in Discord voice channels.

## Channel sessions

Text messages and voice transcriptions both bind to `discord:channel:<id>`. Without a binding, a reply would join the owner's private session.

## Getting started

```shell
git clone git@github.com:moeru-ai/airi.git
pnpm i
```

In [Discord Developer Portal](https://discord.com/developers/home), create a new application and this will be the bot
you will add to your server.

In the **"Bot"** tab, find "Privileged Gateway Intents" section, toggle on the following intents:

- **"Server Members Intent"**
- **"Message Content Intent"**

Now look above the "Privileged Gateway Intents" section, you will find the "Token" section,
for newly created bots, click "Reset Token" to generate a new token, and copy the token for later use.

> [!NOTE]
> If you ever forgot the token or lost it, you can always click "Reset Token" to generate a new token,
> but remember to update the token in your `.env.local` file, or configure through the UI as well.

Create a `.env.local` file:

```shell
cd integrations/discord-bot
cp .env .env.local
```

Fill-in the following credentials as configurations:

```shell
DISCORD_TOKEN=''
DISCORD_BOT_CLIENT_ID=''

OPENAI_MODEL=''
OPENAI_API_KEY=''
OPENAI_API_BASE_URL=''

ELEVENLABS_API_KEY=''
ELEVENLABS_API_BASE_URL=''
```

```shell
pnpm run -F @proj-airi/discord-bot start
```

## Voice replies

After `/summon`, the bot can speak its replies to that voice channel. It also sends each reply as text.
A reply in another channel is text only.

Voice replies are off by default. To turn them on, set an OpenAI-compatible speech server in `.env.local`.
This example uses a local [Kokoro-FastAPI](https://github.com/remsky/Kokoro-FastAPI) server:

```shell
OPENAI_TTS_API_BASE_URL='http://localhost:8880/v1'
OPENAI_TTS_API_KEY=''
OPENAI_TTS_MODEL='kokoro'
OPENAI_TTS_VOICE='af_heart'
```

The server must support `response_format: "opus"` on `/audio/speech` and send Ogg Opus.

- A newer reply replaces the reply that plays. The bot has one player for all servers.
- When a user speaks over the bot, the bot stops.
- The bot ignores quieter speech while it speaks.

## Other similar projects

- [pladisdev/Discord-AI-With-STT](https://github.com/pladisdev/Discord-AI-With-STT)

## Acknowledgements

- Implementation of Audio handling and processing https://github.com/TheTrueSCP/CharacterAIVoice/blob/54d6a41b4e0eba9ad996c5f9ddcc6230277af2f8/src/VoiceHandler.js
- Example of usage https://github.com/discordjs/voice-examples/blob/da0c3b419107d41053501a4dddf3826ad53c03f7/radio-bot/src/bot.ts
- Excellent library https://github.com/discordjs/discord.js
