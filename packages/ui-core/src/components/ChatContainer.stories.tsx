import type { Meta, StoryObj } from "@storybook/react-vite";
import { ChatPresenter, PageLifetimeChatOwnerProvider } from "./ChatContainer";

// #294 (ADR-011): the stories present the production page-lifetime
// owner/presenter pair, not the retired standalone ChatContainer entry.
function ChatOwnerFixture() {
  return (
    <PageLifetimeChatOwnerProvider>
      <ChatPresenter />
    </PageLifetimeChatOwnerProvider>
  );
}

const meta: Meta<typeof ChatOwnerFixture> = {
  component: ChatOwnerFixture,
  parameters: { layout: "fullscreen" },
  decorators: [
    (Story) => (
      <div style={{ height: "100vh", width: "100%", display: "flex" }}>
        <Story />
      </div>
    ),
  ],
  beforeEach: async () => {
    const originalFetch = window.fetch;
    window.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : (input as Request).url;
      if (url.includes("/oauth2/userinfo")) {
        return new Response(JSON.stringify({ preferredUsername: "jgil", email: "jgil@redhat.com" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/api/") || url.includes("/a2a")) {
        return new Response(JSON.stringify({}), { status: 200 });
      }
      return originalFetch(input, init);
    };
  },
};
export default meta;

type Story = StoryObj<typeof ChatOwnerFixture>;

export const Empty: Story = {};

export const WithError: Story = {
  beforeEach: async () => {
    window.fetch = async (input) => {
      const url = typeof input === "string" ? input : (input as Request).url;
      if (url.includes("/oauth2/userinfo")) {
        return new Response(JSON.stringify({ preferredUsername: "jgil", email: "jgil@redhat.com" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("Internal Server Error", { status: 500 });
    };
  },
};
