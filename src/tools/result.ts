// Tool result shapes shared by every tool.

export function ok(payload: unknown) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(payload, null, 2) }],
  };
}

// Error result. Surface the actionable message, NOT a stack trace. We mark
// isError so MCP-aware clients can distinguish; the LLM still sees the
// text in any case.
export function errResult(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    content: [{ type: 'text' as const, text: `Error: ${message}` }],
  };
}
