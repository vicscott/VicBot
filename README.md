# VicBot

VicBot is a personal research assistant that helps you pick up a project where you left off. It keeps your decisions, sources, and unfinished tasks together so you spend less time repeating background or chasing updates.

## Try asking

- **“Why did we drop the second dataset?”** Look back through project notes and conversations for the decision and its rationale.
- **“Which paper reported that result?”** Find the original source in your library and check what the authors actually measured.
- **“My lab meeting is tomorrow. What changed this week?”** Pull together results, open questions, and next steps from your project history.

## Quick start

Install [Bun](https://bun.sh) 1.3+ and set up `pi` for persistent sessions. For task execution, configure [Codex or DeepSeek Harness](docs/guide.md#setup). From the repository root, run

```sh
bun install
bun start
```

Open [VicBot](http://127.0.0.1:7420) and paste a paper link or start a project conversation. Data is stored in `~/.vicbot/` by default. Keep the server on a trusted network.

[User guide](docs/guide.md) · [What's new](CHANGELOG.md) · [Paper library](docs/library.md) · [Memory](docs/memory.md) · [Autonomous task steps](docs/autonomy.md) · [Plugin protocol](docs/plugin-protocol.md) · [Plugin capabilities](docs/plugin-capabilities.md) · [Runtime isolation](docs/isolation.md) · [Contributing](CONTRIBUTING.md) · [License (FSL-1.1-MIT)](LICENSE)
