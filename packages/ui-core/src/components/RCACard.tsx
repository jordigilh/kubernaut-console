import type { RCAData } from "../hooks/useChat";

interface Props {
  rca: RCAData;
}

interface ParsedSummary {
  intro: string;
  steps: string[];
  conclusion: string;
}

function parseSummary(text: string): ParsedSummary {
  const stepPattern = /\s(?=\d+\.\s)/;
  const firstStepMatch = text.match(/\s(1\.\s)/);

  if (!firstStepMatch || firstStepMatch.index === undefined) {
    return { intro: text, steps: [], conclusion: "" };
  }

  const intro = text.slice(0, firstStepMatch.index + 1).trim();
  const rest = text.slice(firstStepMatch.index + 1);

  const parts = rest.split(stepPattern).filter(Boolean);
  const steps: string[] = [];
  let conclusion = "";

  for (const part of parts) {
    const stepMatch = part.match(/^(\d+)\.\s(.+)/s);
    if (stepMatch) {
      steps.push(stepMatch[2].trim());
    } else {
      conclusion = part.trim();
    }
  }

  if (steps.length > 0) {
    const lastStep = steps[steps.length - 1];
    const sentenceEnd = lastStep.match(/\.\s+(?=[A-Z](?![a-z]*\/))/);
    if (sentenceEnd && sentenceEnd.index !== undefined) {
      const boundary = sentenceEnd.index + 1;
      conclusion = lastStep.slice(boundary).trim();
      steps[steps.length - 1] = lastStep.slice(0, boundary).trim();
    }
  }

  return { intro, steps, conclusion };
}

const SEVERITY_COLOR: Record<string, "red" | "orange" | "yellow" | "green" | "grey"> = {
  critical: "red",
  high: "orange",
  medium: "yellow",
  low: "green",
};

function parseCausalEntry(entry: string): { label: string; text: string } {
  const colonIdx = entry.indexOf(":");
  if (colonIdx > 0 && colonIdx < 15) {
    return { label: entry.slice(0, colonIdx + 1), text: entry.slice(colonIdx + 1).trim() };
  }
  return { label: "", text: entry };
}

function MetricSkeleton({ label }: { label: string }) {
  return <span className="kn-inline-metric-skeleton" role="status" aria-label={`${label} not yet available`} />;
}

function formatMetric(value: number): string {
  return value.toLocaleString("en-US");
}

export function RCACard({ rca }: Props) {
  const severityColor = SEVERITY_COLOR[rca.severity] ?? "grey";
  const hasExplicitChain = rca.causalChain.length > 0;
  const parsed = hasExplicitChain ? null : parseSummary(rca.summary);
  const chainSteps = hasExplicitChain ? rca.causalChain : (parsed?.steps ?? []);
  const confidence = rca.metricsPending && rca.confidence === 0
    ? <MetricSkeleton label="Confidence" />
    : rca.confidence;
  const toolCalls = rca.metricsPending
    ? <MetricSkeleton label="Tool call count" />
    : rca.toolCallsCount;
  const llmTurns = rca.metricsPending
    ? <MetricSkeleton label="LLM turn count" />
    : rca.llmTurns;
  const tokenUsage = rca.tokenMetricsAvailable && !rca.metricsPending
    ? <> | Tokens: {formatMetric(rca.totalTokens ?? 0)} ({formatMetric(rca.promptTokens ?? 0)} in / {formatMetric(rca.completionTokens ?? 0)} out)</>
    : null;

  return (
    <div className="kn-card" data-testid="severity-accent" data-severity={severityColor}>
      <div className="kn-card-title">
        Root Cause Analysis{" "}
        <span className={`kn-badge kn-badge--${severityColor}`}>
          {rca.severity}
        </span>
      </div>
      <div className="kn-card-body">
        <p>
          {hasExplicitChain ? rca.summary : (parsed?.intro || rca.summary)}
        </p>

        {chainSteps.length > 0 && (
          <>
            <small>Causal chain:</small>
            {/* #373 cutover (axe scrollable-region-focusable, serious): the
             * chain scrolls at its 180px cap in the narrower popover body
             * (the dock pane never overflowed it) — a scrollable region
             * needs keyboard access (WCAG 2.1.1): tabindex 0 + a name. */}
            <ol className="kn-scrollable-list" data-testid="causal-chain" tabIndex={0} aria-label="Causal chain" style={{ maxHeight: "180px", overflowY: "auto" }}>
              {chainSteps.map((entry, idx) => {
                const { label, text } = parseCausalEntry(entry);
                return (
                  <li key={idx}>
                    {label && <strong>{label} </strong>}
                    {text}
                  </li>
                );
              })}
            </ol>
          </>
        )}

        {parsed?.conclusion && (
          <p>
            <strong>{parsed.conclusion}</strong>
          </p>
        )}

        <hr className="kn-divider" />

        <small data-testid="rca-metadata">
          {rca.target ? <>Target: {rca.target} | </> : null}Confidence: {confidence} | Tool calls: {toolCalls} | LLM Turns: {llmTurns}{tokenUsage}
        </small>
      </div>
    </div>
  );
}
