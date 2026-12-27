# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Stack

delegated: static HTML and CSS written by a small dependency-free Node build script, hosted on Vercel. No framework, so pages are complete without JavaScript and the npm package gains no dependency.

## Users

Developers who run Claude Code, Codex CLI, or Gemini CLI in a terminal with their own provider API key, in long sessions where test output, logs, and JSON fill the context. They want to see what is being sent and are wary of anything that sits between them and the provider. Secondary: TypeScript developers who want the same engine as a library. (Confirmed by the maintainer: primary audience, and "install and observe" as the first action.)

## Product Purpose

Skimroom runs on the developer's machine between a coding agent and its LLM provider. By default it only observes. When switched on, it shortens large tool results before they are forwarded: JSON loses whitespace, repetitive logs are shortened, and the exact original log stays on disk where the agent can fetch it. Success for the site: a developer understands this, installs the alpha, and runs one observe-only session.

## Positioning

A shortened log always has its exact original on file. If the original cannot be saved, the log is forwarded unchanged.

## Operating Context

A terminal on Windows, macOS, or Linux with Node.js 22 or later. One wrapped agent session at a time, plus a local dashboard in the browser. Readers arrive from GitHub, npm, or a search, often comparing tools, and check claims against the code.

## Capabilities and Constraints

- Agents: Claude Code, Codex CLI, Gemini CLI. APIs: Anthropic Messages, OpenAI Responses, Gemini.
- API-key authentication. Claude subscription login is refused; Codex with ChatGPT sign-in does not work; Gemini needs `GEMINI_API_KEY`.
- Savings are measured in bytes. Bytes are not tokens and not cost.
- Retrieval by a live model has not been tested. Gemini CLI has not been tested with a real install.
- Public alpha, not production ready. MIT license.
- Undecided: the website's own domain.

## Brand Commitments

The name "Skimroom". Plain, exact language that states limits next to claims. No logo exists.

## Evidence on Hand

- Benchmarks on synthetic fixtures: `docs/benchmarks.md`. They do not predict savings in real sessions.
- Design records: `docs/adr/`. Release notes: `CHANGELOG.md`.
- Absent, never to be invented: users, testimonials, download counts, ratings, live-session savings, token or cost savings.

## Product Principles

1. State what was tested, how, and what was not.
2. The safe default comes first: observe before optimizing.
3. Nothing is shortened unless its original is kept.
4. The reader's machine and credentials stay theirs.

## Accessibility & Inclusion

WCAG 2.2 AA. All content readable without JavaScript, on a phone, and with reduced motion.
