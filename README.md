<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/paco-logo-light.svg">
    <img src="docs/assets/paco-logo-dark.svg" alt="paco" width="140">
  </picture>
</p>

<p align="center">English · <a href="README.zh-CN.md">简体中文</a></p>

# Paco

> Compose your own coding agent.

Paco is a customizable coding agent for the terminal. It has its own full-screen interface and combines Skills, MCP servers, Hooks and isolated subagents. Paco owns the interface, configuration, project trust and which capabilities each run loads.

> **Upgrading from Epi?** Paco was called Epi up to 0.2.10. The command, config directory, Manifest and environment variables are renamed (`epi` → `paco`, `~/.epi` → `~/.paco`, `epi.json` → `paco.json`, `EPI_*` → `PACO_*`). Old data is not migrated automatically: see [Migrating from Epi](docs/guide/install.md#从-epi-迁移) (Chinese).

![Paco in the terminal: conversation, thinking, tool calls and Markdown](docs/assets/paco-ui.png)

*The real interface, with offline demo data. Thinking, file edits and commands in one view.*

<details>
<summary>Startup page</summary>

![Paco startup page](docs/assets/paco-welcome.png)

[How the screenshots are made](docs/assets/README.md)

</details>

## Highlights

- **Its own interface.** A full-screen terminal UI modeled on grok-build, with the conversation, thinking, tool calls and file edits in one view.
- **Configuration that belongs to Paco.** Everything lives in `~/.paco`. Paco reads no other tool's config or environment variables, and a project's config loads only after you trust the project.
- **Explicit assembly.** Rules, Skills and Extensions are declared in a Manifest (`paco.json`). The built-ins (subagents, MCP, Hooks and web search) are on by default, and each can be turned off.
- **Review without leaving the terminal.** `/preview` shows what the agent changed, `/review` walks through changed files and lets you annotate them, and `/trace` shows what actually ran and how long it took.

## Quick start

```bash
curl -fsSL https://github.com/RoacherM/paco/releases/latest/download/install.sh | bash
paco
```

No Node.js or npm needed (macOS and Linux). The installer reuses a Bun you already have, or downloads a checksum-verified private copy to `~/.paco/runtime/bun`. Inside Paco, run `/login` to connect a model provider.

## Configure

Paco reads `~/.paco/paco.json`, and `.paco/paco.json` in a project you trust. Both use the same schema:

```json
{
  "version": 1,
  "rules": ["./RULES.md"],
  "skills": ["./skills"],
  "extensions": ["npm:some-paco-extension@1.2.3"],
  "disable": ["paco:hooks"]
}
```

Relative paths resolve from the file that declares them. Skills in `~/.agents/skills`, `~/.paco/skills` and a trusted project's `.paco/skills` load without being declared. After editing, `/reload` picks up Rules and Skills; changes to extensions need a restart. `paco --help` lists every command and option, and `/paco` shows what the current run loaded.

## Benchmark (FrontierHarness Eval v1.1)

On [FrontierHarness Eval v1.1](https://frontierharness.org) (62 tasks: 45 from TB2.1 and 17 from TB4), `paco 0.2.8` (then named Epi, all built-ins on) ran every task once on each of four open models: 248 scored runs, `infra = 0`. **Paco averaged 64.1% (159/248)** and beat Pi `1.4.0` on all four models (Pi averaged 57.6%; **+6.6pp**).

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/benchmark-frontier-light.png">
    <img src="docs/assets/benchmark-frontier-dark.png" alt="FrontierHarness Eval v1.1, four-model Pareto front (pass rate vs. average cost per task): Paco 0.2.8 at 64.1% · $0.515" width="100%">
  </picture>
</p>

### Four-model comparison

| Harness | Source / runs | 4-model avg | DS-V4.1-Flash | GLM-5.3-Flash | GLM-5.3 | Muse-Spark | Cost / task | Cost / pass |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| **Paco 0.2.8** | Own run `62×1×4` (248) | **64.1%** | **69.4%** | **67.7%** | **64.5%** | **54.8%** | **$0.515** | **$0.804** |
| Hermes Agent | Leaderboard `62×4×4` (992) | 62.7% | 64.5% | 63.7% | 59.7% | 62.9% | $0.571 | $0.911 |
| Dim `v0.1.0-alpha.25` | Self-reported `62×4×4` (992) | 62.0% | 68.5%* | — | — | — | ~$0.48 | ~$0.77 |
| ZCode | Leaderboard `62×4×4` (992) | 61.6% | 69.0% | 60.9% | 58.9% | 57.7% | $0.550 | $0.893 |
| Oh My Pi | Leaderboard `62×4×4` (992) | 61.1% | 62.9% | 59.3% | 57.7% | 64.5% | $0.488 | $0.799 |
| Codex CLI | Leaderboard `62×4×4` (992) | 61.1% | 69.4% | 59.3% | 58.1% | 57.7% | $0.431 | $0.705 |
| KimiCode | Leaderboard `62×4×4` (992) | 60.5% | 66.9% | 60.1% | 58.5% | 56.5% | $0.533 | $0.881 |
| Grok Build | Leaderboard `62×4×4` (992) | 60.0% | 68.1% | 55.6% | 56.5% | 59.7% | $0.607 | $1.011 |
| OpenCode 2.2.7 | Leaderboard `62×4×4` (992) | 59.7% | 67.7% | 55.6% | 52.0% | 63.3% | $0.452 | $0.757 |
| Claude Code | Leaderboard `62×4×4` (992) | 58.6% | 69.0% | 57.3% | 54.8% | 53.2% | $0.829 | $1.416 |
| Pi 1.4.0 | Leaderboard `62×4×4` (992) | 57.6% | 63.7% | 58.1% | 56.5% | 52.0% | $0.456 | $0.792 |

### Paco by model

| Model | Pass rate (62×1) | vs. Pi 1.4.0 | TB2.1 (45) | TB4 (17) | Cache hits | Tool calls | Baseten-equivalent / task |
|---|---:|---:|---:|---:|---:|---:|---:|
| DeepSeek-V4.1-Flash-1017 | **69.4%** (43/62) | **+5.6pp** | 84.4% (38/45) | 29.4% (5/17) | 97.5% | 3,602 | $0.167 |
| GLM-5.3-Flash | **67.7%** (42/62) | **+9.7pp** | 84.4% (38/45) | 23.5% (4/17) | 96.5% | 3,090 | $0.126 |
| GLM-5.3 | **64.5%** (40/62) | **+8.1pp** | 77.8% (35/45) | 29.4% (5/17) | 96.9% | 2,698 | $0.923 |
| Muse-Spark-1.2 | **54.8%** (34/62) | **+2.8pp** | 75.6% (34/45) | 0.0% (0/17) | 97.0% | 2,622 | $0.846 |
| **All four** | **64.1%** (159/248) | **+6.6pp** | **80.6%** (145/180) | **20.6%** (14/68) | **97.0%** | **12,012** | **$0.515** |

<details>
<summary>Method and reproducibility</summary>

- **Sampling and error.** Paco is a single local run (`62×1×4 = 248`; the binomial standard error across the four models is about `±3.0pp`). Leaderboard baselines are FrontierHarness live data from 2026-11-26 (22 harnesses, `62×4×4 = 992`). Dim `v0.1.0-alpha.25` is that project's own published result from 2026-11-25 (`62×4×4 = 992`); `*` its DeepSeek-V4.1-Flash-1017 figure of 68.5% comes from data published on 2026-11-18, and the other three models were not reported separately.
- **Environment and settings.** Paco ran in a local OrbStack Docker container through a local Magpie gateway, with `--thinking max` for DeepSeek-V4.1-Flash-1017, GLM-5.3-Flash and GLM-5.3, and `--thinking xhigh` for Muse-Spark-1.2. The leaderboard runs on Runta + Baseten. Four transient container or npm install errors during the run were rerun (`infra = 0`); all 13 model timeouts were scored as failures and not rerun.
- **Cost.** "Cost / task" and "Cost / pass" use Baseten's public prices, as the leaderboard does, so the numbers are comparable. Across the four models the run used `961.5M` input tokens (`97.0%` cache hits) and `14.50M` output tokens; the actual local Magpie bill was `$152.35`.

</details>

## Documentation

The user guide and design documents are written in Chinese.

- [Changelog](CHANGELOG.md): what changed in each release (latest: `0.3.2`)
- [User guide](docs/guide/README.md): [install and upgrade](docs/guide/install.md) · [command line](docs/guide/cli.md) · [configuration](docs/guide/configuration.md) · [Preview](docs/guide/preview.md) · [Review](docs/guide/review.md) · [Trace](docs/guide/trace.md) · [Task](docs/guide/task.md) · [MCP](docs/guide/mcp.md) · [Hooks](docs/guide/hooks.md)
- [Showcase](docs/showcase/README.md): recordings and screenshots for each release
- Development: [architecture](https://github.com/RoacherM/paco/blob/v0.3.1/docs/architecture.md) · [implementation and contracts](https://github.com/RoacherM/paco/blob/v0.3.1/docs/development.md) · [workflow](https://github.com/RoacherM/paco/blob/v0.3.1/docs/dev-workflow.md) · [design decisions](https://github.com/RoacherM/paco/blob/v0.3.1/docs/decisions.md). Coding agents start at [AGENTS.md](AGENTS.md).
