# Sapphire Round Table

Multi-persona group discussions for [Sapphire AI](https://gitlab.com/Wolfreaper85). Select personas, assign roles, and watch them debate topics together.

## Features

- **Drag-and-drop roster** — Add personas from your collection, reorder by dragging, assign roles
- **8 preset roles** — Leader, Advisor, Devil's Advocate, Observer, Creative Thinker, Analyst, Mediator, Critic
- **Role Dictionary** — Built-in reference explaining what each role does
- **Per-persona or Single LLM mode** — Use each persona's configured provider, or run everything through one local LLM
- **TTS playback** — Speaker button on every chat bubble to hear responses read aloud
- **User interjection** — Jump into the discussion at any time to steer the conversation
- **Discussion persistence** — Save, load, and manage past discussions via SQLite
- **Auto-advancing rounds** — Personas take turns automatically with pause/resume/next-round controls

## Installation

Drop the `round-table` folder into your Sapphire `plugins/` directory and restart. The plugin auto-registers a nav button on the sidebar.

## Requirements

- [Sapphire AI](https://gitlab.com/Wolfreaper85) with the persona system enabled
- At least one configured LLM provider
- At least two personas in your collection

## License

MIT
