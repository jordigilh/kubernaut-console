import React from "react";
import { createRoot } from "react-dom/client";
import * as Chat from "../components/ChatContainer";
import { GlobalIdentityChip } from "../components/GlobalIdentityChip";
import { ConfigContext } from "../providers/config";
import { AuthContext } from "../providers/auth";
import type { ChatOwnerScopeProp } from "../components/ChatContainer";

/**
 * #167 browser fixture: the scoped owner under a fake but host-shaped
 * AuthContext (verified principalKey + authSession, no lifecycle), with its
 * own request log. The scope is supplied by the spec before each render.
 */
const requests: unknown[] = [];
const fetchFn = async (_url: string, init?: RequestInit): Promise<Response> => {
  requests.push(JSON.parse(String(init?.body)));
  const event = {
    jsonrpc: "2.0", id: "fixture", result: {
      kind: "artifact-update", taskId: "fixture-task", contextId: "fixture-context", lastChunk: false,
      artifact: { artifactId: "fixture-artifact", parts: [{ kind: "text", text: "Synthetic completion" }] },
    },
  };
  return new Response(`data: ${JSON.stringify(event)}\n\n`, { status: 200, headers: { "Content-Type": "text/event-stream" } });
};

const root = createRoot(document.getElementById("root")!);

declare global {
  interface Window {
    chatHistoryFixture: {
      requests: unknown[];
      render: (show: boolean, scope?: { source: string; principal: string; session: string }) => void;
    };
  }
}

window.chatHistoryFixture = {
  requests,
  render(show, scope) {
    root.render(<ChatHistoryFixture key={scope ? `${scope.source}|${scope.principal}|${scope.session}` : "unscoped"} show={show} scope={scope} />);
  },
};

export function ChatHistoryFixture({ show, scope }: { show: boolean; scope?: ChatOwnerScopeProp }) {
  return (
    <ConfigContext.Provider value={{ backendUrl: "", fetchFn }}>
      <AuthContext.Provider value={{
        provider: { getToken: async () => "", getUser: async () => ({ name: "Jane Doe", email: "jane@example.com", initials: "JD", principalKey: scope?.principal ?? "test:jane" }) },
        user: scope ? { name: "Jane Doe", email: "jane@example.com", initials: "JD", principalKey: scope.principal, authSession: scope.session } : null,
        isLoading: false,
        error: null,
      }}>
        <Chat.ScopedChatOwnerProvider scope={scope}>
          {/* #403: the banner chip replaces the retired chat-header avatar —
              the live e2e clicks THIS link for the sweep + tombstone cells.
              Every spec render call passes a scope (open() defaults one), so
              the verified principal is always present when a cell clicks. */}
          <GlobalIdentityChip />
          {show ? <Chat.ChatPresenter /> : null}
        </Chat.ScopedChatOwnerProvider>
      </AuthContext.Provider>
    </ConfigContext.Provider>
  );
}
