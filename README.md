<p align="center">
  <img src="public/icons/euler.svg" alt="Euler icon" width="96">
</p>

<h1 align="center">Euler</h1>

A local-first agent runtime with a chat UI in the browser and a native iPhone
app. Run local models through [Ollama](https://ollama.com/), remote models
through [OpenRouter](https://openrouter.ai/) or
[Vercel AI Gateway](https://vercel.com/ai-gateway), or connect your ChatGPT plan.

Each chat runs one agent, which can hand work to subagents. Its shell and file
tools run in a sandbox or in a local directory you pick. You can add skills and
remote MCP servers, and set allow, ask, and deny rules for tool calls.

## Requirements

- [Bun](https://bun.sh/)
- A model provider: Ollama, an OpenRouter or Vercel AI Gateway API key, or a ChatGPT plan
- Optional features: Linux with procfs (workspace files), [Bubblewrap](https://github.com/containers/bubblewrap) (shell sandbox; on Ubuntu 24.04 install `config/apparmor/euler-bwrap`), Brave Search API key (web search).

## Quick start

```bash
bun install
cp .env.example .env
bun run dev
```

Open `http://localhost:5174`. See [.env.example](.env.example) for environment
variables.
