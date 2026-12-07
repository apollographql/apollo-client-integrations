import type {
  DataTransportContext,
  QueryEvent,
} from "@apollo/client-react-streaming";

import { createSerializationAdapter } from "@tanstack/router-core";
import type { Observable } from "rxjs";
import React from "react";

interface ValueEvent {
  type: "value";
  value: unknown;
  id: string;
}

type Transported = ReadableStream<QueryEvent | ValueEvent>;

type DataTransportAbstraction =
  typeof DataTransportContext extends React.Context<infer T>
    ? NonNullable<T>
    : never;

export const transportSerializationAdapter = createSerializationAdapter<
  ServerTransport | ClientTransport,
  Transported
>({
  key: "apollo-transport",
  test(value): value is ServerTransport {
    return value instanceof ServerTransport;
  },
  toSerializable(value) {
    // TS is a bit too strict about serializability here - some values are just `unknown`, but definitely serializable
    return (value as ServerTransport).stream satisfies Transported as any;
  },
  fromSerializable(value) {
    return new ClientTransport(value);
  },
});

export class ServerTransport implements DataTransportAbstraction {
  stream: Transported;
  private controller!: ReadableStreamDefaultController<QueryEvent | ValueEvent>;
  private ongoingStreams = new Set<Extract<QueryEvent, { type: "started" }>>();

  constructor() {
    this.stream = new ReadableStream<QueryEvent | ValueEvent>({
      start: (controller) => {
        this.controller = controller;
      },
    });
  }

  private shouldClose = false;
  closeOnceFinished() {
    this.shouldClose = true;
    this.closeIfFinished();
  }
  private closed = false;
  private closeIfFinished() {
    if (this.shouldClose && this.ongoingStreams.size === 0 && !this.closed) {
      this.controller.close();
      this.closed = true;
    }
  }

  dispatchRequestStarted = ({
    event,
    observable,
  }: {
    event: Extract<QueryEvent, { type: "started" }>;
    observable: Observable<Exclude<QueryEvent, { type: "started" }>>;
  }): void => {
    this.controller.enqueue(event);
    this.ongoingStreams.add(event);
    const finalize = () => {
      this.ongoingStreams.delete(event);
      this.closeIfFinished();
    };
    observable.subscribe({
      next: (event) => {
        if (!this.closed) this.controller.enqueue(event);
      },
      error: finalize,
      complete: finalize,
    });
  };

  streamValue(id: string, value: unknown) {
    this.controller.enqueue({ type: "value", id, value });
  }

  useStaticValueRef = <T>(value: T): React.RefObject<T> => {
    const id = React.useId();
    this.streamValue(id, value);
    return React.useRef(value);
  };
}

const subscribeToNothing = () => () => {};
const getFalse = () => false;

export class ClientTransport implements DataTransportAbstraction {
  private bufferedEvents: QueryEvent[] = [];
  private receivedValues: Record<string, unknown> = {};
  /**
   * Values that hydrating hooks wait for, by their `useId`.
   * React requires a hook that suspended on a promise to call `use` with the
   * same promise on every retry, so an entry stays until that hook commits.
   */
  private pendingValues = new Map<
    string,
    { promise: Promise<void>; resolve: () => void }
  >();
  private isWaitingForValues = true;
  constructor(incomingStream: Transported) {
    this.consume(incomingStream);
    // Every value the server streamed is in an inline script of the document,
    // so none can arrive after the document is parsed, even if the stream
    // is still open.
    if (typeof document !== "undefined" && document.readyState === "loading") {
      document.addEventListener(
        "DOMContentLoaded",
        () => this.stopWaitingForValues(),
        { once: true }
      );
    } else {
      this.isWaitingForValues = false;
    }
  }

  private async consume(stream: ReadableStream<QueryEvent | ValueEvent>) {
    // Some supported browsers have ReadableStream readers but no async iterator.
    const reader = stream.getReader();
    try {
      for (
        let result = await reader.read();
        !result.done;
        result = await reader.read()
      ) {
        const event = result.value;
        if (event.type === "value") {
          this.receivedValues[event.id] = event.value;
          this.pendingValues.get(event.id)?.resolve();
        } else {
          this.bufferedEvents.push(event);
        }
      }
    } catch (error) {
      // Match async iteration's cancellation on an abrupt exit, preserving the
      // original error even if cancelling the stream also fails.
      await reader.cancel().catch(() => {});
      throw error;
    } finally {
      reader.releaseLock();
      this.stopWaitingForValues();
    }
    this.rerunSimulatedQueries?.();
  }

  // this will be set from the `WrapApolloProvider` data transport
  public set onQueryEvent(callback: (event: QueryEvent) => void) {
    let event: QueryEvent | undefined;
    while ((event = this.bufferedEvents.shift())) {
      callback(event);
    }
    this.bufferedEvents.push = (...events: QueryEvent[]) => {
      for (const event of events) {
        callback(event);
      }
      return 0;
    };
  }
  // this will be set from the `WrapApolloProvider` data transport
  public rerunSimulatedQueries?: () => void;

  public getStreamedValue<T>(id: string): T | undefined {
    return this.receivedValues[id] as T | undefined;
  }
  public deleteStreamedValue(id: string) {
    delete this.receivedValues[id];
  }

  private stopWaitingForValues() {
    this.isWaitingForValues = false;
    for (const pendingValue of this.pendingValues.values()) {
      pendingValue.resolve();
    }
  }

  private waitForStreamedValue(id: string) {
    let pendingValue = this.pendingValues.get(id);
    if (!pendingValue) {
      // Not `Promise.withResolvers`, which some supported browsers lack.
      let resolve!: () => void;
      const promise = new Promise<void>((resolvePromise) => {
        resolve = resolvePromise;
      });
      pendingValue = { promise, resolve };
      this.pendingValues.set(id, pendingValue);
    }
    return pendingValue.promise;
  }

  useStaticValueRef = <T>(value: T): React.RefObject<T> => {
    const id = React.useId();
    // The browser can start hydrating before the stream has delivered the
    // value the server rendered with. Hydrating without it would mismatch the
    // server HTML, so suspend until it arrives, keeping the server HTML in the
    // meantime.
    // The server snapshot is only read while hydrating. It is `true` only while
    // the value is missing: a snapshot that differed from the client one after
    // the value arrived would make React render the hook again after hydration.
    const isHydratingWithoutValue = React.useSyncExternalStore(
      subscribeToNothing,
      getFalse,
      () => this.isWaitingForValues && !(id in this.receivedValues)
    );
    if (isHydratingWithoutValue || this.pendingValues.has(id)) {
      React.use(this.waitForStreamedValue(id));
    }
    const streamedValue = this.getStreamedValue<T>(id);
    const dataValue = streamedValue !== undefined ? streamedValue : value;
    React.useEffect(() => {
      this.deleteStreamedValue(id);
      this.pendingValues.delete(id);
    }, [id]);
    return React.useRef(dataValue);
  };
}
