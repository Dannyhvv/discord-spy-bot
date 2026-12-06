# Discord Spy Bot

Discord Spy Bot uses an OpenAI-compatible Chat Completions API to generate in-character Discord messages from server writing profiles. Both the bot host and a server administrator must enable impersonation.

## Start checklist

- [ ] Install Node.js 22 or later, then run `npm ci` from the repository root.
- [ ] Create and invite a Discord bot with **Message Content Intent** and permission to read message history and send messages. Legacy impersonation also needs **Server Members Intent** and permission to manage webhooks.
- [ ] Copy `config.example.json` to `src/config.json` and enter your Discord token. Set `OPENAI_API_KEY`, `OPENAI_MODEL`, and optionally `OPENAI_BASE_URL` in `.env`, or use the corresponding fields in the config.
- [ ] Run `npm start`. The bot stays idle until impersonation is enabled.

## Extra settings at your own risk:

1. **Bot host** — Set `"enableLegacyImpersonation": true` in `src/config.json` and restart the bot.
2. **Server administrator** — Run `/server-profiles enabled:True` in each server where you want to enable impersonation. Run `/server-profiles enabled:False` to turn it off for that server.

Both opt-ins are required for random impersonation and `/impersonate`. The bot builds writing profiles from Discord messages, stores them in `data/<server-id>/`, and sends writing samples and conversation context to the configured AI provider. The profile dashboard is available at `http://127.0.0.1:3847`. Review the [Discord Developer Policy](https://support-dev.discord.com/hc/en-us/articles/8563934450327-Discord-Developer-Policy) before enabling this feature.
