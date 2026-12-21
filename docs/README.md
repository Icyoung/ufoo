# Documentation

Current behavior is documented in the root [README](../README.md) and
[Chinese README](../README.zh-CN.md).

## Maintained references

- [Project guide and source ownership](PROJECT.md)
- [Agent observability, metrics and tracing](OBSERVABILITY.md)
- [Native task completion and history reads](OBSERVABILITY.md#ufoo-和-ucode-任务监控)
- [Coordinated Missions and recovery](PROJECT.md#coordinated-missions)
- [GPT-6.3 Astra and reasoning effort](PROJECT.md#astra-and-reasoning-effort)
- [Long-running agent recovery and working notes (proposal, Chinese)](agent-continuity-plan.md)
- [Native agent tool catalog, discovery and evaluation (Chinese)](tool-catalog.md)
- [Agent tool naming, namespaces and migration plan (Chinese)](agent-tool-redesign-plan.md)
- [Agent coordination and autonomous execution (Chinese)](product-optimization-plan.md)
- [Live coordination benchmark and offline replays (Chinese)](coordination-evaluation.md)
- [Reproducible change review pilot and scoring guide (Chinese)](../test/fixtures/change-review/README.md)
- [Delivery queue developer guide](delivery-queue-developer-guide.md)
- [External MCP client examples](mcp-client-examples.md)
- [MCP bridge implementation and remaining backlog](daemon-mcp-integration-plan.md)
- [Provider-specific prompt caching for native agents (proposal)](provider-prompt-caching-plan.md)
- [Skills discovery, slash menu and skills.sh marketplace (proposal, Chinese)](skills-system-plan.md)
- [Contributor and agent instructions](../AGENTS.md)

## Previous product proposals

- [First proposal, review pilot and initial implementation status (Chinese)](archive/product-optimization-v1.md)

## Archived implementation records

These plans have landed in the current codebase. They are retained as design
history, not as a backlog or a guarantee that every optional proposal shipped.
Current support and limits belong in the maintained references above.

- [Shared agent runtime migration](archive/AGENT_RUNTIME_REFACTOR.md)
- [Agent Runtime V2 and context engine](archive/AGENT_RUNTIME_V2_DESIGN.md)
- [Optional browser extension](archive/BROWSER_EXTENSION_PLAN.md)
- [Grok Build provider V2](archive/GROK_PROVIDER_V2.md)

The browser extension's store publication and Grok OAuth/ACP follow-ups remain
outside those implemented scopes; consult the current README before use.
