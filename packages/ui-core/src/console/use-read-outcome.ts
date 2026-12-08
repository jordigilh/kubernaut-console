// Shared host-read hook for the #173 settings screens and the #171 Overview
// screen. Lives outside the component files so react-refresh boundaries stay
// component-only. Fetch on read-identity or retry change, guard the outcome
// to the read that produced it, and fail closed on a thrown read. The read
// must be referentially stable across renders (host factories are
// constructed once).

import { useEffect, useState } from "react";
import type { ReadStatus } from "./foundation";

export function useReadOutcome<T extends { status: ReadStatus; message?: string }>(read: (() => Promise<T>) | undefined, retryNonce: number): T {
  const [live, setLive] = useState<{ read: () => Promise<T>; nonce: number; outcome: T } | null>(null);
  useEffect(() => {
    if (!read) {
      setLive(null);
      return;
    }
    let cancelled = false;
    setLive({ read, nonce: retryNonce, outcome: { status: "loading" } as T });
    // A synchronous throw from the reader itself is handled by the same
    // fail-closed path as a rejected promise.
    Promise.resolve()
      .then(() => read!())
      .then((outcome) => {
        if (!cancelled) setLive({ read, nonce: retryNonce, outcome });
      })
      .catch(() => {
        if (!cancelled) setLive({ read, nonce: retryNonce, outcome: { status: "unavailable", message: "The read failed." } as T });
      });
    return () => {
      cancelled = true;
    };
  }, [read, retryNonce]);
  return live !== null && live.read === read && live.nonce === retryNonce ? live.outcome : ({ status: "loading" } as T);
}
