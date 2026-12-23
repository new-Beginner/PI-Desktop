/** Only the exact outstanding Host call may cross the plugin/MCP bridge. */
type Dispatch = {
  sessionId: string; turnId: string; toolCallId: string; toolName: string;
  ptcBinding: string; signal: AbortSignal; check: () => void;
};
const pending = new Map<string, Dispatch>();

export function bindRunTool(call: Dispatch) {
  pending.set(call.sessionId, call);
  return () => {
    if (pending.get(call.sessionId) === call) pending.delete(call.sessionId);
  };
}

export function runToolSignal(query: {
  sessionId?: string; turnId?: string; toolCallId?: string; toolName: string; ptcBinding?: string | null;
}): AbortSignal | undefined {
  const call = query.sessionId && pending.get(query.sessionId);
  if (!call || call.signal.aborted || call.turnId !== query.turnId || call.toolCallId !== query.toolCallId ||
      call.toolName !== query.toolName || call.ptcBinding !== query.ptcBinding) return;
  try { call.check(); } catch { return; }
  return call.signal;
}
