import { format } from "./format.mjs";

if (process.argv.length !== 3) process.exit(2);
console.log(format(process.argv[2]));
