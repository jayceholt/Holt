import { defaultDrivers, type AdapterOptions } from "./adapters/index.js";
import type { WorkerDriverV2, WorkerEngine } from "@holt/contracts";
import { CheckpointSessionLoop } from "./checkpoint-loop.js";
import type { CheckpointOptions, EngineSessionCreateInput, EngineSessionHandle } from "./ports.js";

export interface EngineGatewayOptions extends CheckpointOptions {
  readonly adapters?: AdapterOptions;
  readonly drivers?: readonly WorkerDriverV2[] | ReadonlyMap<WorkerEngine, WorkerDriverV2>;
}

export class EngineGateway {
  private readonly drivers: ReadonlyMap<WorkerEngine, WorkerDriverV2>;

  constructor(private readonly options: EngineGatewayOptions) {
    const { drivers = defaultDrivers(options.adapters) } = options;
    this.drivers = "get" in drivers ? drivers : new Map(drivers.map(driver => [driver.engine, driver]));
  }

  async probe(engine: WorkerEngine) {
    const driver = this.drivers.get(engine);
    if (!driver) throw new RangeError("No worker driver for " + engine);
    return driver.probe();
  }

  async createSession(input: EngineSessionCreateInput): Promise<EngineSessionHandle> {
    const engine = input.start.dispatch.engine;
    const driver = this.drivers.get(engine);
    if (!driver || driver.engine !== engine) throw new RangeError("No worker driver for " + engine);
    return new CheckpointSessionLoop(input, driver, this.options);
  }
}
