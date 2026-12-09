type Level = "log" | "warn" | "error";
type StatusRow = {
  process: string;
  stage: string;
  [key: string]: string | number;
};

const sources: (() => StatusRow[])[] = [];
let bootStage = "Starting";

export function milestone(area: string, message: string, level: Level = "log") {
  console[level](`[backyard:${area}] ${message}`);
}

export function bootStatus(stage: string, level: Level = "log") {
  bootStage = stage;
  milestone("boot", stage, level);
}

/** Register a lazy snapshot; inspecting the app must never start work. */
export function registerStatus(snapshot: () => StatusRow[]) {
  sources.push(snapshot);
}

export function installDiagnostics() {
  Object.assign(window, {
    backyard: {
      status() {
        console.table([
          { process: "startup", stage: bootStage },
          ...sources.flatMap((snapshot) => snapshot()),
        ]);
      },
    },
  });
  milestone("boot", "Run backyard.status() for this tab’s current activity");
}
