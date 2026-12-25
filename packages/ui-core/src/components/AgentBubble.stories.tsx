import type { Meta, StoryObj } from "@storybook/react-vite";
import { fn } from "@storybook/test";
import { AgentBubble } from "./AgentBubble";
import type { ChatMessage } from "../hooks/useChat";

const meta: Meta<typeof AgentBubble> = {
  component: AgentBubble,
  decorators: [(Story) => <div className="kn-chat" style={{ maxWidth: 820, padding: 16 }}><Story /></div>],
  args: {
    onExecuteWorkflow: fn(),
    onDismiss: fn(),
    onEscalate: fn(),
  },
};
export default meta;

type Story = StoryObj<typeof AgentBubble>;

const baseMessage: ChatMessage = {
  id: "msg-1",
  role: "agent",
  text: "",
  timestamp: Date.now() - 30000,
};

export const TextOnly: Story = {
  args: {
    message: {
      ...baseMessage,
      text: "I'm analyzing the pod restart patterns in the **production** namespace. The `api-gateway-xyz` pod has restarted 4 times in the last hour with exit code 137 (OOM killed).",
    },
  },
};

export const WithRCA: Story = {
  args: {
    message: {
      ...baseMessage,
      text: "",
      rca: {
        severity: "critical",
        confidence: 92,
        summary: "Pod OOM-killed due to memory leak in connection pool handler.",
        causalChain: [
          "Alert: KubePodCrashLooping fired",
          "Exit code 137 (OOM kill)",
          "Memory exceeded 512Mi limit",
          "Connection pool leak in /src/pool.ts:142",
        ],
        target: "deployment/api-gateway",
        toolCallsCount: 8,
        llmTurns: 3,
        rrId: "rr-abc123",
        signalName: "KubePodCrashLooping",
        namespace: "production",
      },
      // An empty list means workflow discovery completed with no matches,
      // so the escape-hatch actions should be available.
      workflowOptions: [],
    },
  },
};

export const WithWorkflows: Story = {
  args: {
    message: {
      ...baseMessage,
      text: "",
      workflowOptions: [
        {
          workflowId: "48dec870-cb96-5dd2-a29c-f518735ab23d",
          name: "Rolling Restart",
          description: "Performs a rolling restart of the deployment.",
          recommended: true,
          parameters: { strategy: "RollingUpdate" },
        },
        {
          workflowId: "a1b2c3d4-0000-0000-0000-000000000000",
          name: "Scale and Restart",
          description: "Scales down then up. Causes brief downtime.",
          recommended: false,
          ruledOutReason: "Causes service interruption",
        },
      ],
    },
  },
};

export const RCAWithPendingWorkflowDiscovery: Story = {
  args: {
    message: {
      ...baseMessage,
      text: "",
      isStreaming: true,
      rca: {
        severity: "critical",
        confidence: 0.95,
        summary: "Deployment worker has a broken startup command.",
        causalChain: [
          "Pod worker entered CrashLoopBackOff",
          "Container exits with code 1 on startup",
          "Deployment revision contains a failing command override",
        ],
        target: "deployment/worker",
        toolCallsCount: 12,
        llmTurns: 6,
      },
      workflowOptions: [],
      thinking: [{ id: "t1", type: "tool_call", text: "list_available_actions" }],
      thinkingLabel: "Discovering remediation options",
    },
  },
};

export const RCAWithDiscoveredWorkflows: Story = {
  args: {
    message: {
      ...baseMessage,
      text: "",
      isStreaming: false,
      rca: {
        severity: "critical",
        confidence: 0.95,
        summary: "Deployment worker has a broken startup command.",
        causalChain: [
          "Pod worker entered CrashLoopBackOff",
          "Container exits with code 1 on startup",
          "Deployment revision contains a failing command override",
        ],
        target: "deployment/worker",
        toolCallsCount: 12,
        llmTurns: 6,
      },
      workflowOptions: [
        {
          workflowId: "rollback-deployment-v1",
          name: "Rollback deployment",
          description: "Restores the previous known-good deployment revision.",
          recommended: true,
        },
        {
          workflowId: "restart-deployment-v1",
          name: "Restart deployment",
          description: "Restarts the current deployment without changing its revision.",
          recommended: false,
          ruledOutReason: "Does not address the broken startup command.",
        },
      ],
    },
  },
};

export const RCAWithMetricsLoading: Story = {
  args: {
    message: {
      ...baseMessage,
      text: "",
      rca: {
        severity: "critical",
        confidence: 0.95,
        summary: "Deployment worker has a broken startup command.",
        causalChain: [
          "Pod worker entered CrashLoopBackOff",
          "Container exits with code 1 on startup",
          "Deployment revision contains a failing command override",
        ],
        target: "Deployment/worker in demo-checkout",
        toolCallsCount: 0,
        llmTurns: 0,
        metricsPending: true,
        rrId: "rr-b0cc6c7d543e-30bff791",
      },
    },
  },
};

export const Streaming: Story = {
  args: {
    message: {
      ...baseMessage,
      text: "Investigating the alert",
      isStreaming: true,
      thinking: [
        { id: "t1", type: "reasoning", text: "Checking pod status..." },
        { id: "t2", type: "tool_call", text: "kubectl get pods -n production" },
      ],
      thinkingLabel: "Investigating",
    },
  },
};

// #406: the transcript's ONLY approval surface — the durable lightweight
// reference marker (inert; the action surface is the permission-gated
// panel side card, never the transcript).
export const WithApprovalRefMarker: Story = {
  args: {
    message: {
      ...baseMessage,
      text: "The recommended remediation requires human approval before execution.",
      approvalRef: { ref: "kubernaut-system/rar-checkout-0f1a", source: "live-rar" },
    },
  },
};

export const WithApprovalRefMarkerResolved: Story = {
  args: {
    message: {
      ...baseMessage,
      text: "The recommended remediation requires human approval before execution.",
      approvalRef: { ref: "kubernaut-system/rar-checkout-0f1a", source: "live-rar" },
      approvalResolution: { name: "kubernaut-system/rar-checkout-0f1a", decision: "Approved", decidedBy: "jane.doe@acme.com" },
    },
  },
};

// The orphaned-resolution boundary (OCR round-3): the resolution's
// convergence fallback can land it on a message that carries no marker —
// the note must still surface, self-identifying.
export const WithOrphanedApprovalResolution: Story = {
  args: {
    message: {
      ...baseMessage,
      text: "The recommended remediation requires human approval before execution.",
      approvalResolution: { name: "kubernaut-system/rar-checkout-0f1a", decision: "Approved", decidedBy: "jane.doe@acme.com" },
    },
  },
};
