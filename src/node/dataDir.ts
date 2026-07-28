import path from "node:path";

// Where the FMA archives were extracted; overridable since dataset location varies per machine.
export function resolveFmaDataDir(): string {
  const configured = process.env["FMA_DATA_DIR"];
  return configured && configured.length > 0
    ? configured
    : path.join(process.cwd(), "..", "shazam-data");
}
