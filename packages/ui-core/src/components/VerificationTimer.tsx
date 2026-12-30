import { useState, useEffect, useRef } from "react";
import type { VerificationStep, VerificationStepName } from "../hooks/useChat";
import { KnCheckCircleIcon, KnExclamationCircleIcon, KnInProgressIcon } from "./chat-icons";

interface Props {
  stabilizationWindow: number;
  startedAt?: number;
  steps?: VerificationStep[];
}

// Keyed loosely ON PURPOSE: persisted history can predate the
// ingestion-time membership gate, and restored legacy step names must
// render (the raw-name fallback below) rather than blank — the total
// Record<VerificationStepName, string> spelling made that fallback
// type-dead while remaining runtime-load-bearing.
const STEP_LABELS: Record<string, string> = {
  stabilization_elapsed: "Stabilization window",
  spec_hash_computed: "Spec hash verification",
  alert_check: "Alert decay check",
  health_check: "Health assessment",
  metrics_check: "Metrics comparison",
  phase_transition: "Assessment phase",
};

function StepIcon({ status }: { status: string }) {
  if (status === "completed") return <KnCheckCircleIcon className="kn-icon--success" />;
  if (status === "failed") return <KnExclamationCircleIcon className="kn-icon--danger" />;
  return <KnInProgressIcon className="kn-icon--info" />;
}

export function VerificationTimer({ stabilizationWindow, startedAt, steps }: Props) {
  const startRef = useRef<number>(0);
  const [remaining, setRemaining] = useState(stabilizationWindow);

  useEffect(() => {
    startRef.current = startedAt ?? Date.now();
    // #271 CodeRabbit F2: a local clock that moves backwards makes the delta
    // negative. Clamp it at zero (PhaseIndicator.tsx does the same) and cap
    // `remaining` at the window, so the announced countdown, `aria-valuenow`
    // and the bar width all stay inside their declared range.
    const elapsed = Math.max(0, Math.floor((Date.now() - startRef.current) / 1000));
    setRemaining(Math.min(stabilizationWindow, Math.max(0, stabilizationWindow - elapsed)));
  }, [startedAt, stabilizationWindow]);

  useEffect(() => {
    const interval = setInterval(() => {
      const elapsed = Math.max(0, Math.floor((Date.now() - startRef.current) / 1000));
      setRemaining(Math.min(stabilizationWindow, Math.max(0, stabilizationWindow - elapsed)));
    }, 1000);
    return () => clearInterval(interval);
  }, [stabilizationWindow]);

  const progress = stabilizationWindow > 0
    ? ((stabilizationWindow - remaining) / stabilizationWindow) * 100
    : 100;

  function formatTime(seconds: number): string {
    if (seconds <= 0) return "completing...";
    const m = Math.floor(seconds / 60);
    const s = seconds % 60;
    if (m > 0) return `${m}m ${s}s remaining`;
    return `${s}s remaining`;
  }

  return (
    <div className="kn-card" data-testid="verification-timer" aria-label="Verification progress">
      <div className="kn-card-body">
        <div className="kn-row">
          <span className="kn-badge kn-badge--blue">
            <KnInProgressIcon className="kn-icon--inline" /> Verifying stability
          </span>
          <small className="kn-push-end">{formatTime(remaining)}</small>
        </div>

        <div
          className="kn-progress"
          role="progressbar"
          aria-valuenow={Math.round(progress)}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-label={`Verification progress: ${formatTime(remaining)}`}
        >
          <div className="kn-progress__bar" style={{ width: `${Math.round(progress)}%` }} />
        </div>

        {steps && steps.length > 0 && (
          <ul className="kn-plain-list" data-testid="verification-steps">
            {steps.map((s) => (
              <li key={s.step}>
                <span className="kn-row">
                  <StepIcon status={s.status} />
                  <small>
                    {STEP_LABELS[s.step] ?? s.step}
                  </small>
                  {s.retryCount && s.retryCount > 1 && (
                    <span className="kn-badge kn-badge--yellow">retry {s.retryCount}</span>
                  )}
                  {s.elapsedSeconds !== undefined && (
                    <small className="kn-push-end">+{s.elapsedSeconds}s</small>
                  )}
                </span>
                {s.detail && (
                  <small>{s.detail}</small>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
