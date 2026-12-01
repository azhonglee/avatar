import { act, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { eventTags, useServerEvents } from "./events.ts";
import { useQuery } from "./query.ts";

class MockEventSource {
  static instances: MockEventSource[] = [];
  url: string;
  readyState = 0;
  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  closed = false;

  constructor(url: string) {
    this.url = url;
    MockEventSource.instances.push(this);
  }

  emitOpen() {
    this.readyState = 1;
    this.onopen?.(new Event("open"));
  }

  emitData(data: unknown) {
    this.onmessage?.(new MessageEvent("message", { data: JSON.stringify(data) }));
  }

  emitError(readyState = 0) {
    this.readyState = readyState;
    this.onerror?.(new Event("error"));
  }

  close() {
    this.closed = true;
    this.readyState = 2;
  }
}

const origEventSource = globalThis.EventSource;

afterEach(() => {
  MockEventSource.instances = [];
  globalThis.EventSource = origEventSource;
});

describe("eventTags", () => {
  it("maps ServerEvent variants to affected query tags", () => {
    expect(eventTags({ type: "work", id: "dispatch:1", kind: "dispatch", ref: "ctx:i1", state: "executing", terminal: false })).toEqual([
      "context",
      "usage",
    ]);
    expect(eventTags({ type: "work", id: "job:1", kind: "job", ref: "kb", state: "done", terminal: true })).toEqual(["jobs", "health"]);
    expect(eventTags({ type: "work", id: "ctx:1", kind: "context", ref: "cycle", state: "done", terminal: true })).toEqual(["context", "setup"]);
    expect(eventTags({ type: "command", name: "context.item_done", ok: true, target: "itm_1" })).toEqual(["context", "audit"]);
    expect(eventTags({ type: "command", name: "setup.verify_card", ok: true, target: "hs_1" })).toEqual(["setup", "audit"]);
    expect(eventTags({ type: "work", id: "fx:1", kind: "effect", ref: "card:setup:hs_1", state: "done", terminal: true })).toEqual(["setup", "health"]);
    expect(eventTags({ type: "refresh" })).toBe("all");
    expect(eventTags({ type: "ping", at: 1 })).toEqual([]);
  });
});

describe("useServerEvents + useQuery integration", () => {
  function Harness() {
    const live = useServerEvents(true);
    const context = useQuery<{ count: number }>("/api/context/today", { tags: ["context"], debounceMs: 10 });
    const jobs = useQuery<{ count: number }>("/api/jobs", { tags: ["jobs"], debounceMs: 10 });
    return (
      <div>
        <div data-testid="live">{live}</div>
        <div data-testid="context">{context.data?.count ?? "loading"}</div>
        <div data-testid="jobs">{jobs.data?.count ?? "loading"}</div>
      </div>
    );
  }

  it("refetches only matching queries on work event and all queries on refresh", async () => {
    globalThis.EventSource = MockEventSource as unknown as typeof EventSource;
    const calls: Record<string, number> = { context: 0, jobs: 0 };
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url === "/api/context/today") {
        calls.context++;
        return new Response(JSON.stringify({ count: calls.context }), { status: 200 });
      }
      if (url === "/api/jobs") {
        calls.jobs++;
        return new Response(JSON.stringify({ count: calls.jobs }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    });

    render(<Harness />);
    await waitFor(() => {
      expect(screen.getByTestId("context").textContent).toBe("1");
      expect(screen.getByTestId("jobs").textContent).toBe("1");
    });

    expect(MockEventSource.instances).toHaveLength(1);
    const es = MockEventSource.instances[0];
    expect(es.url).toBe("/api/events");

    act(() => es.emitOpen());
    expect(screen.getByTestId("live").textContent).toBe("open");

    // Matching context event -> refetches context only
    act(() => {
      es.emitData({ type: "work", id: "ctx:1", kind: "context", ref: "cycle", state: "done", terminal: true });
    });
    await waitFor(() => {
      expect(screen.getByTestId("context").textContent).toBe("2");
    });
    expect(screen.getByTestId("jobs").textContent).toBe("1");

    // Refresh event -> refetches all mounted queries
    act(() => {
      es.emitData({ type: "refresh" });
    });
    await waitFor(() => {
      expect(screen.getByTestId("context").textContent).toBe("3");
      expect(screen.getByTestId("jobs").textContent).toBe("2");
    });

    // Disconnect and reconnect -> triggers full refresh
    act(() => es.emitError(0));
    expect(screen.getByTestId("live").textContent).toBe("reconnecting");
    act(() => es.emitOpen());
    expect(screen.getByTestId("live").textContent).toBe("open");
    await waitFor(() => {
      expect(screen.getByTestId("context").textContent).toBe("4");
      expect(screen.getByTestId("jobs").textContent).toBe("3");
    });
  });
});
