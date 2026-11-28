// V8 replay: only process.env (and exit) are replaced; everything else is real Node.
import processShim from "./process.cjs";
export const process = processShim;
