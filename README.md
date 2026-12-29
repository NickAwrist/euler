<p align="center">
  <img src="public/icons/euler.svg" alt="Euler icon" width="96">
</p>

<h1 align="center">Euler</h1>

<p align="center">
  Self-hosted agent chat with a web UI and a native iPhone app.
</p>

![A chat where the agent fixed a backup script while two subagents keep working](docs/screenshot.png)

Euler runs on your own workstation or home server, and you chat with it from a
browser or your iPhone. Use local models through [Ollama](https://ollama.com/),
remote models through [OpenRouter](https://openrouter.ai/) or
[Vercel AI Gateway](https://vercel.com/ai-gateway), or the models included with
your ChatGPT plan.

## What it can do

Each chat has one agent. It can hand work to subagents that run in the
background and report back while you keep talking.

The agent can read, search, and edit files, and run shell commands inside a
[Bubblewrap](https://github.com/containers/bubblewrap) sandbox. Long commands
can run as background jobs. It can also search the web with a Brave Search API
key, and generate images through OpenRouter or Vercel AI Gateway. To extend it,
write skills that the agent loads for specialized tasks, or connect remote MCP
servers.

Every chat starts in its own private workspace. You can point it at a folder on
the server instead, or share another chat's workspace. For throwaway questions,
ephemeral chats delete themselves after 24 hours.

You can open any reply to see the steps the agent took, and the usage page
tracks tokens and spend by model. Permission rules allow, ask about, or deny
specific tool calls. A call that matches no rule runs without asking.

## Getting started

You need [Bun](https://bun.sh/) and access to at least one model provider.

```bash
bun install
cp .env.example .env
bun run dev
```

Open `http://localhost:5174`. The first launch walks you through connecting a
provider and picking a default model. You can enter API keys there, so most
people won't need to edit `.env`. The options are described in
[.env.example](.env.example).

For everyday use, build the UI and let the server host it at
`http://localhost:3000`:

```bash
bun run build
bun run start
```

Chat works on macOS and Linux. The file and shell tools need Linux, and the
shell also needs Bubblewrap. On Ubuntu 24.04, install the
[AppArmor profile](config/apparmor/euler-bwrap) so Bubblewrap can create its
sandbox.

## iPhone app

The app needs iOS 26 or later and a phone that can reach your server. It isn't
on the App Store, so you build it on a Mac with Xcode,
[XcodeGen](https://github.com/yonaskolb/XcodeGen), and an Apple developer team.

Set `EULER_IOS_TEAM_ID` and `EULER_IOS_BUNDLE_PREFIX` in `.env`, then generate
the project and open it in Xcode:

```bash
bun run ios:project
open ios/Euler.xcodeproj
```

To see the same chats on both devices, open **Settings > General > Show QR** in
the web app and scan the code from your phone.

## Privacy and access

Chats, settings, and files stay on your server. If you pick a remote model, your
prompts go to that provider.

Euler has no login. Anyone who can reach the server can use it, including its
tools, so keep it on a private network such as a tailnet and never expose it to
the internet. The server only accepts local connections by default, but
`bun run dev` also opens the UI to your local network.

## Development

```bash
bun run check           # Everything a pull request must pass except the Linux and browser tests
bun run format          # Fix formatting, import order, and safe lint issues
bun run proto:generate  # Regenerate TypeScript and Swift after editing proto/
bun run test            # Unit and API tests
bun run test:linux      # Sandbox and workspace tests, Linux only
bun run test:browser    # Browser tests
```

`bun run check` never changes tracked files. It runs the proto and repo
convention checks, lint, type check, unit and API tests, and the UI build, and
reports every failure in one pass.

CI runs `check`, the Linux tests, and the browser tests on pull requests and on
`main`. A nightly workflow repeats the unit and API tests to catch flakes and
checks the performance budget (`bun run perf:check`).

Put the test for a bug fix in `tests/<category>/regression/`, where the category
is `unit`, `api`, `linux`, or `browser`. Start the file with a comment that says
what broke, why, and what the test protects.

## License

[MIT](LICENSE)
