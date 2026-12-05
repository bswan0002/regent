/**
 * A Unix socket between an adapter's process and the daemon, which can drop the connection under
 * it (#650): the daemon writes a frame, and the adapter's side closes with it unread, or read.
 * While cut, it holds the adapter's reconnects until the test releases them, so the test decides
 * what waits by the time the adapter comes back. Closed with the scope.
 */
// @effect-diagnostics nodeBuiltinImport:off -- A real Unix socket server, between two processes.
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";

export interface SocketProxy {
  /** Where the adapter connects, in place of the daemon's socket. */
  readonly path: string;
  /**
   * Closes the adapter's connection at the next bytes the daemon sends it. `forward`: they reach
   * the adapter first; otherwise they are lost. New connections are held until `release`.
   */
  readonly cutAtNext: (options: { readonly forward: boolean }) => void;
  /** The connection was cut. */
  readonly cut: () => boolean;
  /** Lets the held reconnects through to the daemon. */
  readonly release: () => void;
}

export const socketProxy = (daemonSocket: string) =>
  Effect.acquireRelease(
    Effect.callback<{
      readonly proxy: SocketProxy;
      readonly server: NodeNet.Server;
      readonly sockets: Set<NodeNet.Socket>;
    }>((resume) => {
      const path = NodePath.join(NodePath.dirname(daemonSocket), "proxy.sock");
      let armed: { readonly forward: boolean } | undefined;
      let cut = false;
      let holding = false;
      const held: Array<() => void> = [];
      const sockets = new Set<NodeNet.Socket>();

      const pipe = (client: NodeNet.Socket) => {
        const upstream = NodeNet.createConnection(daemonSocket);
        sockets.add(upstream);
        client.on("data", (chunk) => upstream.write(chunk));
        upstream.on("data", (chunk) => {
          const at = armed;
          if (at === undefined) {
            client.write(chunk);
            return;
          }
          armed = undefined;
          cut = true;
          holding = true;
          const close = () => {
            upstream.destroy();
            client.destroy();
          };
          if (at.forward) client.write(chunk, close);
          else close();
        });
        const end = () => {
          upstream.destroy();
          client.destroy();
        };
        client.on("close", end);
        upstream.on("close", end);
        client.on("error", end);
        upstream.on("error", end);
        client.resume();
      };

      const server = NodeNet.createServer({ pauseOnConnect: true }, (client) => {
        sockets.add(client);
        if (holding) held.push(() => pipe(client));
        else pipe(client);
      });
      server.listen(path, () =>
        resume(
          Effect.succeed({
            server,
            sockets,
            proxy: {
              path,
              cutAtNext: (options) => {
                armed = options;
              },
              cut: () => cut,
              release: () => {
                holding = false;
                for (const go of held.splice(0)) go();
              },
            },
          }),
        ),
      );
    }),
    ({ server, sockets }) =>
      Effect.callback<void>((resume) => {
        server.close(() => resume(Effect.void));
        for (const socket of sockets) socket.destroy();
      }),
  ).pipe(Effect.map(({ proxy }) => proxy));
