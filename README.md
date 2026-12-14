# VicBot

VicBot is a personal research assistant that helps you pick up a project where you left off. Ask about a past decision, find the paper behind a claim, or turn last week’s work into a lab meeting update.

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

[User guide](docs/guide.md) · [What's new](CHANGELOG.md) · [Paper library](docs/library.md) · [Memory](docs/memory.md) · [Contributing](CONTRIBUTING.md) · [License (FSL-1.1-MIT)](LICENSE)
