# ADR 0001: TypeScript/Node.js as the primary runtime

- **Status:** Accepted
- **Date:** 2026-12-16
- **Milestone:** M1 (core runtime foundation)

## Context

The initial architecture proposal (`ARCHITECTURE.md`, first revision) described a Python
primary runtime with Rust native extensions and a thin npm/TypeScript shim. That proposal
predated any implementation.

Skimroom's primary audience is developers working with AI agents: Claude Code, Codex, and
other Node.js/TypeScript agent frameworks. Distribution, installation, and the SDK surface
are all npm-native. A Python-first runtime would mean:

- npm users install a wrapper that shells out to a separate Python environment managed
  with `uv`/`pipx`, adding a second package manager, a second runtime, and a process
  boundary to every optimization call.
- Every optimization contract must be duplicated or bridged: typed TypeScript inputs cross
  a loopback HTTP boundary into a Python engine, and typed results cross back.
- Operating-system coverage of native Python wheels and Maturin builds must be maintained
  before the engine has any proven performance need.
- CLI, SDK, MCP, and proxy surfaces split across two ecosystems before any of them exist.

None of the capabilities Skimroom needs at this stage - JSON parsing, string processing,
later HTTP proxying or tokenization heuristics - require Python's ML ecosystem. The ML
capabilities the original proposal anticipated (ONNX prose compression, sentence-transformer
embeddings) are optional, unimplemented, and not on the critical path.

## Decision

1. **TypeScript/Node.js is the primary runtime and the single implementation of the
   optimization engine.** The CLI, SDK, and every future surface (proxy, MCP server,
   dashboard backend) call the same library code.
2. **npm is the primary distribution mechanism.** The package ships compiled ESM with type
   declarations and a `skimroom` binary.
3. **Node.js built-ins are preferred** for I/O, hashing, JSON handling, and process
   management. Dependencies are adopted only when they measurably beat the standard library
   for a concrete requirement.
4. **Rust is deferred and only introduced when profiling shows a real bottleneck**, at which
   point it enters as an optional native addon behind a TypeScript interface - not as a
   second runtime.
5. **Python is deferred** and only reintroduced if a concrete ML or integration requirement
   justifies a second runtime and distribution channel.
6. **No premature monorepo.** A single npm package with internal module boundaries is used
   until an independent publication or build boundary actually exists.

## Consequences

Positive:

- One install (`npm install skimroom` or `npx skimroom`) with no secondary runtime.
- One set of typed contracts shared by SDK, CLI, and future interfaces.
- In-process optimization: no IPC or HTTP hop for SDK users.
- CI and release tooling run in one language.
- Native hot paths remain reachable later through Node-API addons without restructuring.

Negative:

- If local ML inference becomes a first-class requirement, Node.js bindings to ONNX/PyTorch
  are less mature than Python's; a Python sidecar or a Node native addon would be needed.
- CPU-bound strategies initially run on the Node.js main thread unless offloaded to
  `worker_threads`; this must be measured before optimizing.
- The Rust/Tree-sitter plans from the original proposal are deferred rather than delivered,
  so grammar-based source-code compression is not available in early milestones.

## Alternatives considered

- **Python primary + npm shim (original proposal):** rejected for M1. Two runtimes and a
  network boundary for every call, with no current capability requiring Python.
- **Rust core + TypeScript bindings:** rejected for M1. Real Rust/Tree-sitter expertise and
  cross-platform binary distribution are a large fixed cost with no benchmark evidence that
  TypeScript string processing is insufficient.
- **Hybrid monorepo (TS + Python from day one):** rejected. Multi-ecosystem scaffolding
  without implemented behavior is the exact complexity this decision exists to avoid.

## Evidence and review

There is no benchmark evidence that justifies Python or Rust for the M1 scope (JSON
re-serialization). This decision should be revisited only when profiling of an implemented
strategy demonstrates a bottleneck that the Node.js runtime cannot absorb.
