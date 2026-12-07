import * as assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import React, { Suspense, useEffect } from "react";
import { outsideOf } from "@internal/test-utils/runInConditions.js";
import { ClientTransport, ServerTransport } from "./Transport.js";

type TransportEvent =
  ConstructorParameters<typeof ClientTransport>[0] extends ReadableStream<
    infer Event
  >
    ? Event
    : never;

function Value({
  transport,
  value,
  onCommit,
}: {
  transport: ServerTransport | ClientTransport;
  value: string;
  onCommit?: () => void;
}) {
  const valueRef = transport.useStaticValueRef(value);
  useEffect(() => {
    onCommit?.();
  }, [onCommit]);
  return <p>{valueRef.current}</p>;
}

describe(
  "ClientTransport during hydration",
  { skip: outsideOf("browser") },
  async () => {
    const { browserEnv } = await import("@internal/test-utils/react.js");
    let env: Awaited<ReturnType<typeof browserEnv>>;
    before(async () => {
      env = await browserEnv();
    });
    after(() => env[Symbol.asyncDispose]());

    async function renderOnServer(value: string) {
      const { renderToString } = await import("react-dom/server");
      const transport = new ServerTransport();
      const html = renderToString(
        <Suspense fallback="Loading">
          <Value transport={transport} value={value} />
        </Suspense>
      );
      transport.closeOnceFinished();
      const events: TransportEvent[] = [];
      const reader = transport.stream.getReader();
      for (let r = await reader.read(); !r.done; r = await reader.read()) {
        events.push(r.value);
      }
      return { html, events };
    }

    /** Creates a transport the way a browser does while parsing the document. */
    function createTransportWhileLoading() {
      const { readable, writable } = new TransformStream<TransportEvent>();
      Object.defineProperty(document, "readyState", {
        configurable: true,
        value: "loading",
      });
      try {
        return { transport: new ClientTransport(readable), writable };
      } finally {
        // @ts-expect-error restores the getter of `Document.prototype`
        delete document.readyState;
      }
    }

    test("waits for the value the server streamed for a hydrating hook", async () => {
      const { hydrateRoot } = await import("react-dom/client");
      const { act } = await import("react");
      const { html, events } = await renderOnServer("server");
      assert.ok(events.some((event) => event.type === "value"));
      const { transport, writable } = createTransportWhileLoading();

      document.body.innerHTML = html;
      const recoverableErrors: unknown[] = [];
      let committed = false;
      const root = await act(async () =>
        hydrateRoot(
          document.body,
          <Suspense fallback="Loading">
            <Value
              transport={transport}
              value="client"
              onCommit={() => (committed = true)}
            />
          </Suspense>,
          { onRecoverableError: (error) => recoverableErrors.push(error) }
        )
      );

      // The value has not arrived yet: the server HTML stays as it is.
      assert.equal(committed, false);
      assert.equal(document.body.innerHTML, html);

      const writer = writable.getWriter();
      await act(async () => {
        for (const event of events) await writer.write(event);
        await writer.close();
        await new Promise((resolve) => setTimeout(resolve, 10));
      });

      assert.equal(committed, true);
      assert.deepEqual(recoverableErrors, []);
      assert.equal(document.querySelector("p")?.textContent, "server");
      await act(async () => root.unmount());
    });

    test("stops waiting once the document is parsed", async () => {
      const { hydrateRoot } = await import("react-dom/client");
      const { act } = await import("react");
      const { html } = await renderOnServer("value");
      const { transport } = createTransportWhileLoading();

      document.body.innerHTML = html;
      const recoverableErrors: unknown[] = [];
      let committed = false;
      const root = await act(async () =>
        hydrateRoot(
          document.body,
          <Suspense fallback="Loading">
            <Value
              transport={transport}
              value="value"
              onCommit={() => (committed = true)}
            />
          </Suspense>,
          { onRecoverableError: (error) => recoverableErrors.push(error) }
        )
      );
      assert.equal(committed, false);

      // The stream never delivered the value, so the hook goes on with its own.
      await act(async () => {
        document.dispatchEvent(new window.Event("DOMContentLoaded"));
      });

      assert.equal(committed, true);
      assert.deepEqual(recoverableErrors, []);
      assert.equal(document.querySelector("p")?.textContent, "value");
      await act(async () => root.unmount());
    });

    test("does not wait in a render that is not hydrating", async () => {
      const { createRoot } = await import("react-dom/client");
      const { act } = await import("react");
      const { transport } = createTransportWhileLoading();

      document.body.innerHTML = "";
      const root = createRoot(document.body);
      await act(async () =>
        root.render(<Value transport={transport} value="client" />)
      );

      assert.equal(document.querySelector("p")?.textContent, "client");
      await act(async () => root.unmount());
    });
  }
);
