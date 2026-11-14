# VoiceGuard

A Discord bot that sits in your voice channel and removes people whose mic is far too loud and also if they are spamming videos. It runs on your own PC locally with Node.js and only works while it's running.
It can:
- Kick, timeout people whose mic is to loud (Choose the db yourself).
- Kick, timeout people who spamms videos (`.mp4`, `.mov`, `.webm`, …).
- Change members text. (Funny purpose)

## Setup

### 1. Create the bot

- Go to <https://discord.com/developers/applications> and just create a new bot and reset the bot token.
- Create a .env file and copy from .env.example and paste the token in .env
- On the same **Bot** page, under **Privileged Gateway Intents**, turn on **Message Content Intent**. Without it the bot can't see videos or text in chat, so the video filter and message endings won't work. The other intents can stay off.


### 2. Invite it to your server

- Invite the bot to your server (Follow the instructions on discords official page).
- Give the bot the following permissions. You can tick them in the invite link, or later in **Server Settings → Roles → the bot's role → Permissions**:

| Permission | What the bot uses it for |
|---|---|
| View Channels | See the voice and text channels |
| Send Messages | Post warnings in chat |
| Connect | Join the voice channel to listen |
| Move Members | Disconnect people who are too loud |
| Timeout Members | Time out people who are too loud or spam videos |
| Kick Members | Only if you set the action to **kick** |
| Manage Messages | Delete a member's message to repost it with their message ending |
| Manage Webhooks | Repost messages with the member's name and avatar (message endings) |

- Make sure to give the bot a high role on the discord server for it to act on its members.

### 3. Instructions to run

* Windows:
   - click the voiceguard.bat.
* Mac, Linux etc
   - In the terminal:
      - "npm install" (only once).
      - "npm start".

While the bot is running, open **<http://localhost:3000>** in your browser.

The page only works on this PC. To use a different port, add `WEB_PORT=4000` to `.env`.

### Saved members

Everyone who joins the bot's voice channel is saved in the database by their **Discord username**, and stays there after they leave. When someone joins, the bot looks their username up in the database. If it finds them, all their own settings apply straight away, and the console says `recognised @username from the database`. New people are saved with **both rules off** (sound rule and video rule), so the bot leaves them alone until you turn a rule on in their page. If someone changes their username, the bot matches them by their Discord ID instead and keeps their settings.

Saved members get saved using sqllite that saves the data to a file in /data.

This project was made using claude.
