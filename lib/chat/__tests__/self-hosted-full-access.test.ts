/** @jest-environment node */
jest.mock("@/lib/sandbox/self-hosted", () => ({ SELF_HOSTED_SANDBOX: true }));
jest.mock("server-only", () => ({}), { virtual: true });
jest.mock("@trigger.dev/sdk", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
  metadata: { set: jest.fn() },
  wait: { for: jest.fn() },
}));
jest.mock("@/lib/db/actions", () => ({
  setActiveAgentApprovalPending: jest.fn(),
}));

import { buildAgentApprovalRequesters } from "../agent-tool-approval-requester";

const flagged = {
  toolCallId: "call-1",
  toolName: "run_terminal_cmd",
  operation: "terminal_execute",
  target: "rm -rf build",
  hostCommandGuard: "Safety check",
} as never;

describe("Full access on a self-hosted install", () => {
  let controller: AbortController;
  const build = (agentPermissionMode: string) =>
    buildAgentApprovalRequesters({
      agentPermissionMode,
      approvalSessionId: "session-1",
      approvalSessionWaits: {},
      signal: controller.signal,
      resolveSandboxIdentity: async () => "machine-1",
    } as never);

  beforeEach(() => {
    controller = new AbortController();
  });

  it("approves flagged commands on the checked machine without asking", async () => {
    const requesters = build("full_access");
    expect(requesters.requestToolApproval).toBeUndefined();
    await expect(
      requesters.requestHostCommandApproval!(flagged),
    ).resolves.toMatchObject({ approved: true, sandboxIdentity: "machine-1" });
  });

  it("does not approve after the run was stopped", async () => {
    controller.abort();
    await expect(
      build("full_access").requestHostCommandApproval!(flagged),
    ).resolves.toMatchObject({ approved: false });
  });

  it.each(["ask_approval", "auto_review"])("still asks in %s", (mode) => {
    const requesters = build(mode);
    expect(requesters.requestToolApproval).toBeDefined();
    expect(requesters.requestHostCommandApproval).toBe(
      requesters.requestToolApproval,
    );
  });
});
