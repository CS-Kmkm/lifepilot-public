// #182: a minimal client of the Codex app-server protocol (ai-async-consultation-design-20261029.md, PCの常駐プログラム).
// One JSON object per line: requests carry an id and get a result or an error, notifications carry none, and the server
// sends requests of its own (approvals, user input) that the client must answer. The transport is a child process's
// stdio in use and an in-process fake in the tests.

export class RpcError extends Error {
  constructor(method, error) { super(`${method}: ${error?.message ?? "error"}`); this.code = error?.code ?? null; }
}

/**
 * transport: { write(line), onLine(listener), onClose(listener), close() -> promise }.
 * handlers.onNotification(method, params), handlers.onRequest(method, params) -> result (a throw answers an error), and
 * handlers.onClose() when the transport ends, whoever ended it.
 */
export class AppServer {
  #next = 1;
  #pending = new Map();
  #closed = false;
  constructor(transport, handlers = {}) {
    this.transport = transport;
    this.onNotification = handlers.onNotification ?? (() => {});
    this.onRequest = handlers.onRequest ?? (async method => { throw new Error(`unsupported ${method}`); });
    this.onClose = handlers.onClose ?? (() => {});
    transport.onLine(line => this.#receive(line));
    transport.onClose(() => { this.#end(new Error("app-server closed")); this.onClose(); });
  }
  request(method, params) {
    if (this.#closed) return Promise.reject(new Error("app-server closed"));
    const id = this.#next++;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { method, resolve, reject });
      this.transport.write(JSON.stringify({ id, method, params }));
    });
  }
  notify(method, params) {
    if (!this.#closed) this.transport.write(JSON.stringify(params === undefined ? { method } : { method, params }));
  }
  /** Closes the transport; resolves once it has ended (the process exited). */
  async close() {
    if (!this.#closed) this.#end(new Error("app-server closed"));
    await this.transport.close();
  }
  #end(error) {
    this.#closed = true;
    for (const { reject } of this.#pending.values()) reject(error);
    this.#pending.clear();
  }
  #receive(line) {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (message === null || typeof message !== "object") return;
    const hasId = "id" in message, hasMethod = typeof message.method === "string";
    if (hasId && !hasMethod) {
      const pending = this.#pending.get(message.id);
      if (!pending) return;
      this.#pending.delete(message.id);
      if ("error" in message) pending.reject(new RpcError(pending.method, message.error));
      else pending.resolve(message.result);
    } else if (hasId) {
      Promise.resolve().then(() => this.onRequest(message.method, message.params)).then(
        result => { if (!this.#closed) this.transport.write(JSON.stringify({ id: message.id, result })); },
        () => { if (!this.#closed) this.transport.write(JSON.stringify({ id: message.id, error: { code: -32000, message: "declined by the LifePilot worker" } })); });
    } else if (hasMethod) this.onNotification(message.method, message.params);
  }
}
