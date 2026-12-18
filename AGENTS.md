# Project Instructions (Codex + Claude Code)

`CLAUDE.md` is a symlink to this file. Prefer edits in `AGENTS.md`.

## Project Map

Start with `docs/PROJECT.md` for the short project guide.

Architecture references live in `README.md`, `docs/PROJECT.md`, and the source
packages listed below. Maintained references live in `docs/`; completed implementation plans live in
`docs/archive/` as historical records. Untracked legacy drafts are not a source
of truth. Start from `docs/README.md` for the maintained documentation index.

## Source Boundaries

- User-level storage, SQLite WAL SSOT (`~/.ufoo/state.db`), workspace path
  resolution (`~/.ufoo/workspaces/<slug>-<8hex>/`, `~/.ufoo/controller/`), and
  repositories live in `src/storage/` (bottom-layer package with zero runtime,
  coding, or UI imports). Optional project-local `<project>/.ufoo/` directories
  are strictly read-only declarative overrides (skills, templates, config).
- Chat client code lives in `src/app/chat/`; CLI command groups live in
  `src/app/cli/`; Rust TUI hosts live in `src/ui/` (`rustChatHost`,
  `rustUcodeHost`, `tuiLauncher`); pure formatting helpers live in
  `src/ui/format/`. The terminal renderer is `crates/ufoo-tui` (no Ink).
- The project daemon, project registry, terminal adapters, and IPC contracts
  live in `src/runtime/`; routing/group/solo orchestration lives in
  `src/orchestration/`.
- Agent launchers, internal runners, provider seams, activity tracking,
  controller loop code, and prompt/bootstrap code live in `src/agents/`.
- Shared native model/tool loops, capability composition, protocol helpers,
  durable requests/commands, scheduling, and namespaced session storage live in
  `src/agents/runtime/`; business
  adapters live in `src/agents/capabilities/`, and agent combinations live in
  `src/agents/profiles/`. The shared core must not import coding, daemon, or UI
  implementations. Provider configuration and transports live in
  `src/agents/providers/`.
- Native `ucode` host/context/tool code lives in `src/code/`; wrapper launch,
  bootstrap, doctor, build, and runtime-config helpers live in
  `src/code/launcher/`.
- Shared controller/worker tools live in `src/tools/`; native `ucode` file and
  shell tools live in `src/code/tools/`.
- Event bus, decisions, memory, history, reports, and status live in
  `src/coordination/`.
- Group templates, prompt profiles, and solo role helpers live in
  `src/orchestration/groups/`, `src/orchestration/solo/`, and
  `templates/groups/`.
When moving packages, update `docs/PROJECT.md` or `README.md` if the public source
map changes.

## Prompt And Tool Changes

Before changing agent prompts, bootstrap text, prompt profiles, router schemas,
or tool-call definitions, read the relevant source packages below.

Keep these sources in sync:

- `src/agents/prompts/`
- `src/agents/providers/`
- `src/agents/internal/`
- `src/agents/launch/`
- `src/agents/activity/`
- `src/agents/controller/`
- `src/agents/runtime/`, `src/agents/capabilities/`, and `src/agents/profiles/`
- `src/agents/prompts/native/` and
  `src/agents/prompts/native/toolDescriptions/`
- `src/code/launcher/`
- `src/orchestration/controller/`
- `src/orchestration/groups/`
- `src/orchestration/solo/`
- `src/storage/`
- `src/coordination/bus/`
- `src/coordination/context/`
- `src/coordination/memory/`
- `src/coordination/history/`
- `src/coordination/report/`
- `src/coordination/status/`
- `src/runtime/daemon/`
- `src/runtime/projects/`
- `src/runtime/terminal/`
- `src/runtime/contracts/`
- `src/app/chat/`
- `src/app/cli/`
- `src/ui/` (`rustChatHost.js`, `rustUcodeHost.js`, `tuiLauncher.js`, `format/`)
- `crates/ufoo-tui/`
- `src/tools/schemaFixtures.js` and `src/tools/registry.js`
- `src/code/nativeRunner.js` and `src/code/tools/`

The old compatibility directories have been removed. Do not reintroduce
`src/agent/`, `src/chat/`, `src/cli/`, `src/daemon/`, `src/bus/`, or similar
top-level compatibility packages; add implementation directly to the current
source-of-truth package.

## Verification

Useful focused checks:

```sh
npm test -- --runTestsByPath test/unit/code/ucodeTui.test.js
npm test -- --runTestsByPath test/unit/ui/tuiLauncher.test.js
npm test -- --runTestsByPath test/unit/tools/registry.test.js
npm test -- --runTestsByPath test/unit/agent/internalRunner.test.js
npm test -- --runTestsByPath test/unit/agent/durableRuntime.test.js test/unit/agent/resourceLease.test.js
npm test -- --runTestsByPath test/unit/daemon/agentHost.test.js test/unit/daemon/promptRequest.test.js test/unit/daemon/multiProjectRuntimeHost.test.js
node -e "require('./src/app/chat'); require('./src/ui/rustChatHost'); require('./src/code/tui'); console.log('ok')"
```

Run full `npm test` for broad agent, daemon, prompt, or package-move changes.
