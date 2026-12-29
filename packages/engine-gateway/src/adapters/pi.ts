import type { DriverLaunch, DriverToolPort, EngineCapabilities, EngineSession, WorkerDriverV2 } from "@holt/contracts";

export interface PiHostPort {
  /** Trusted host must route every reachable tool, including nested calls, through tools. */
  probe(): Promise<{ allToolsBrokered: boolean; version: string | null; supportsCacheUsage?: boolean }>;
  open(input: DriverLaunch, tools: DriverToolPort): Promise<EngineSession>;
}

export class PiAdapter implements WorkerDriverV2 {
  readonly engine = "pi";
  constructor(private readonly host?: PiHostPort) {}
  async probe(): Promise<EngineCapabilities> {
    const info = await this.host?.probe().catch(() => undefined);
    const available = info?.allToolsBrokered === true;
    return {
      engine: this.engine, available, version: info?.version ?? null,
      sessionReuse: available ? "in_process" : "none", toolControl: available ? "host_brokered" : "unavailable",
      supportsCacheUsage: available && !!info?.supportsCacheUsage, supportsGracefulStop: available,
      ...(!available && { unavailableReason: "Verified Pi host required" }),
    };
  }
  async open(input: DriverLaunch, tools: DriverToolPort) {
    if (!this.host || !(await this.probe()).available) throw new Error("Pi unavailable");
    return this.host.open(input, tools);
  }
}
