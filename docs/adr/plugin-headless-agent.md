# ADR: Isolated plugin agent runs

## Status

Proposed

## Context

A one-shot completion has no tools. A normal temporary conversation has tools but also application instructions, persistent history and a sidebar entry. Filtering that entry would still expose its messages to search, recovery and other plugins.

## Decision

Use a separate high-risk grant and an explicit allowlist. Main resolves the model, not an ordinary launch. Agent Runtime shares the completion transport but owns a private transcript and bounded tool loop. Rust resolves tool permissions and workspaces using ephemeral state. Only the exact active tool call and current registration may enter the existing plugin/MCP dispatcher. No project is inherited. Unloading the caller cancels its outstanding runs.

## Consequences

This preserves old grants and avoids a profile migration. A private scratch directory is not a shell sandbox. An authorized command or external tool can have durable effects. Interactive actions cannot assume a visible conversation; a run needing approval must fail closed instead of promoting itself to Auto.
