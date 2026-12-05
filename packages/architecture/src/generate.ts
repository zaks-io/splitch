import { writeOutputs } from "./generators";

const written = await writeOutputs();
console.log(
  written.length === 0 ? "Generated model files are current." : `Wrote ${written.join(", ")}.`,
);
