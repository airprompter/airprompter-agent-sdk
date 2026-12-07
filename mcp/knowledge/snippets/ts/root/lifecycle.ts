// src/lifecycle.ts — one shutdown path for every entry: stop taking requests, end open runs and write their
// telemetry (`await ap.stop()`), then exit.
import type { Server } from "node:http";

import type { AirPrompterAgent } from "@airprompter/agent-sdk";

export function stopOnSignal(ap: AirPrompterAgent, server: Server): void {
  const shutdown = () => {
    server.close(async () => {
      await ap.stop();
      process.exit(0);
    });
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
}
