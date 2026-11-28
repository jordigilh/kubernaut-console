import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { ApprovalReadStatePanel } from "./ApprovalReadState";
import type { ApprovalReadState } from "../lib/approval-review";

// The read-state panel is the console's honest-data contract: every
// non-success backend read must render an explicit state instead of
// fabricated content (SI-10 / ASVS V5.5 adjacent, console #167 contract).

function state<T>(status: ApprovalReadState<T>["status"], extra = {}): ApprovalReadState<T> {
  return { status, ...extra } as ApprovalReadState<T>;
}

describe("ApprovalReadStatePanel", () => {
  it("renders the loading state with an accessible status role", () => {
    render(<ApprovalReadStatePanel state={state("loading")} label="approvals" />);
    expect(screen.getByRole("status", { name: "Loading approvals" })).toBeInTheDocument();
  });

  it("renders the confirmed-empty state", () => {
    render(<ApprovalReadStatePanel state={state("empty")} label="approvals" />);
    expect(screen.getByText("No approvals returned")).toBeInTheDocument();
    expect(screen.getByText(/confirmed empty read/)).toBeInTheDocument();
  });

  it("renders the unavailable state with a retry affordance", () => {
    const onRetry = vi.fn();
    render(<ApprovalReadStatePanel state={state("unavailable", { message: "AF unreachable" })} label="history" onRetry={onRetry} />);
    expect(screen.getByRole("alert")).toHaveTextContent("history is unavailable");
    fireEvent.click(screen.getByRole("button", { name: "Retry history" }));
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it("renders the forbidden state as an authorization message", () => {
    render(<ApprovalReadStatePanel state={state("forbidden", { message: "403" })} label="audit" />);
    expect(screen.getByRole("alert")).toHaveTextContent("audit access is not authorized");
  });

  it("renders the missing state as not-found", () => {
    render(<ApprovalReadStatePanel state={state("missing", { message: "404" })} label="request" />);
    expect(screen.getByRole("alert")).toHaveTextContent("request was not found");
  });

  it("omits the retry button when no onRetry is provided", () => {
    render(<ApprovalReadStatePanel state={state("unavailable", { message: "x" })} label="history" />);
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("renders the partial state with missing fields and still shows children", () => {
    render(
      <ApprovalReadStatePanel state={state("partial", { missingFields: ["rationale", "deadline"] })} label="request">
        <p>child content</p>
      </ApprovalReadStatePanel>
    );
    expect(screen.getByText("request is partial")).toBeInTheDocument();
    expect(screen.getByText(/rationale, deadline/)).toBeInTheDocument();
    expect(screen.getByText("child content")).toBeInTheDocument();
  });

  it("renders the stale state with observation timestamps and still shows children", () => {
    render(
      <ApprovalReadStatePanel
        state={state("stale", { observedAt: "12:00", staleSince: "12:05" })}
        label="request"
      >
        <p>child content</p>
      </ApprovalReadStatePanel>
    );
    expect(screen.getByText("request is stale")).toBeInTheDocument();
    expect(screen.getByText(/Observed at 12:00; stale since 12:05/)).toBeInTheDocument();
    expect(screen.getByText("child content")).toBeInTheDocument();
  });

  it("renders children unchanged on success", () => {
    render(
      <ApprovalReadStatePanel state={state("ready", { data: null, observedAt: "12:00" })} label="request">
        <p>child content</p>
      </ApprovalReadStatePanel>
    );
    expect(screen.getByText("child content")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});
